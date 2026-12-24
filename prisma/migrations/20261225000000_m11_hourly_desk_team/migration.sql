-- M11: per-hour pricing with a full-day cap, cleaning buffer, desk flows
-- (walk-ins, staff check-in, ID last 4, Form C, desk payments, notes,
-- activity, handover, day close) and team invites.

-- ── Enums ───────────────────────────────────────────────────────────────────
CREATE TYPE "bookings"."BookingSource" AS ENUM ('app', 'walk_in');
CREATE TYPE "bookings"."GuestIdType" AS ENUM ('aadhaar', 'passport', 'driving_licence', 'voter_id', 'other');
CREATE TYPE "bookings"."FormCStatus" AS ENUM ('not_needed', 'pending', 'filed');
CREATE TYPE "bookings"."ExtensionActor" AS ENUM ('guest', 'desk', 'admin');
CREATE TYPE "finance"."DeskPaymentMethod" AS ENUM ('cash', 'hotel_upi', 'hotel_card');
CREATE TYPE "auth"."TeamInviteStatus" AS ENUM ('pending', 'accepted', 'revoked', 'expired');
ALTER TYPE "finance"."LedgerAccount" ADD VALUE 'hotel_collected';

-- ── Property settings ───────────────────────────────────────────────────────
ALTER TABLE "properties"."properties"
  ADD COLUMN "cleaning_buffer_minutes" INTEGER NOT NULL DEFAULT 30,
  ADD COLUMN "checkin_from" VARCHAR(5) NOT NULL DEFAULT '06:00',
  ADD COLUMN "checkin_to" VARCHAR(5) NOT NULL DEFAULT '22:00',
  ADD COLUMN "night_desk" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "require_guest_id" BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN "managers_see_revenue" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "couples_welcome" BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN "local_id_accepted" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "min_guest_age" INTEGER NOT NULL DEFAULT 18,
  ADD COLUMN "daily_report_email" BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN "whatsapp_alerts" BOOLEAN NOT NULL DEFAULT true;

-- Plan §8: an empty minimum stay becomes 3 hours; values outside 1..3 are clamped.
UPDATE "properties"."properties" SET "min_booking_hours" = 3 WHERE "min_booking_hours" IS NULL OR "min_booking_hours" > 3;
UPDATE "properties"."properties" SET "min_booking_hours" = 1 WHERE "min_booking_hours" < 1;

ALTER TABLE "properties"."room_types"
  ADD COLUMN "out_of_order_count" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "out_of_order_reason" VARCHAR(200),
  ADD COLUMN "is_paused" BOOLEAN NOT NULL DEFAULT false;

-- ── Bookings ────────────────────────────────────────────────────────────────
ALTER TABLE "bookings"."bookings" ALTER COLUMN "guest_id" DROP NOT NULL;
ALTER TABLE "bookings"."bookings"
  ADD COLUMN "source" "bookings"."BookingSource" NOT NULL DEFAULT 'app',
  ADD COLUMN "created_by_user_id" UUID,
  ADD COLUMN "blocked_until" TIMESTAMP(3),
  ADD COLUMN "full_days" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "extra_hours" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "gst_rate_pct" DECIMAL(5,2) NOT NULL DEFAULT 18.00,
  ADD COLUMN "pricing_snapshot" JSONB,
  ADD COLUMN "room_number" VARCHAR(20),
  ADD COLUMN "guest_id_type" "bookings"."GuestIdType",
  ADD COLUMN "guest_id_last4_encrypted" TEXT,
  ADD COLUMN "nationality" VARCHAR(60),
  ADD COLUMN "form_c_status" "bookings"."FormCStatus" NOT NULL DEFAULT 'not_needed',
  ADD COLUMN "form_c_ref" VARCHAR(60),
  ADD COLUMN "checked_in_by_user_id" UUID,
  ADD COLUMN "checked_out_by_user_id" UUID;

-- Plan §8 backfill: no retroactive buffer; split durations into days + hours.
UPDATE "bookings"."bookings"
SET "blocked_until" = "check_out_at",
    "full_days" = "duration_hours" / 24,
    "extra_hours" = "duration_hours" % 24;
ALTER TABLE "bookings"."bookings" ALTER COLUMN "blocked_until" SET NOT NULL;

CREATE INDEX "bookings_room_type_id_status_check_in_at_blocked_until_idx" ON "bookings"."bookings"("room_type_id", "status", "check_in_at", "blocked_until");
CREATE INDEX "bookings_property_id_guest_phone_idx" ON "bookings"."bookings"("property_id", "guest_phone");
CREATE INDEX "bookings_property_id_source_idx" ON "bookings"."bookings"("property_id", "source");

CREATE TABLE "bookings"."booking_extensions" (
    "id" UUID NOT NULL,
    "booking_id" UUID NOT NULL,
    "old_check_out_at" TIMESTAMP(3) NOT NULL,
    "new_check_out_at" TIMESTAMP(3) NOT NULL,
    "hours_added" INTEGER NOT NULL,
    "amount_paise" INTEGER NOT NULL,
    "gst_paise" INTEGER NOT NULL,
    "platform_fee_paise" INTEGER NOT NULL DEFAULT 0,
    "actor" "bookings"."ExtensionActor" NOT NULL,
    "actor_user_id" UUID,
    "payment_ref" TEXT,
    "reason" VARCHAR(300),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "booking_extensions_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "booking_extensions_booking_id_idx" ON "bookings"."booking_extensions"("booking_id");

CREATE TABLE "bookings"."booking_notes" (
    "id" UUID NOT NULL,
    "booking_id" UUID NOT NULL,
    "property_id" UUID NOT NULL,
    "category" VARCHAR(40) NOT NULL,
    "text" VARCHAR(1000) NOT NULL,
    "by_user_id" UUID NOT NULL,
    "by_name" VARCHAR(120) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "booking_notes_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "booking_notes_booking_id_idx" ON "bookings"."booking_notes"("booking_id");

CREATE TABLE "bookings"."booking_activity" (
    "id" UUID NOT NULL,
    "booking_id" UUID NOT NULL,
    "property_id" UUID NOT NULL,
    "actor_user_id" UUID,
    "actor_name" VARCHAR(120) NOT NULL,
    "action" VARCHAR(40) NOT NULL,
    "details" VARCHAR(500),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "booking_activity_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "booking_activity_booking_id_idx" ON "bookings"."booking_activity"("booking_id");
CREATE INDEX "booking_activity_property_id_created_at_idx" ON "bookings"."booking_activity"("property_id", "created_at");
CREATE INDEX "booking_activity_property_id_actor_user_id_created_at_idx" ON "bookings"."booking_activity"("property_id", "actor_user_id", "created_at");

CREATE TABLE "bookings"."shift_handovers" (
    "id" UUID NOT NULL,
    "property_id" UUID NOT NULL,
    "from_user_id" UUID NOT NULL,
    "from_name" VARCHAR(120) NOT NULL,
    "text" VARCHAR(2000) NOT NULL,
    "cash_paise" INTEGER NOT NULL DEFAULT 0,
    "upi_paise" INTEGER NOT NULL DEFAULT 0,
    "card_paise" INTEGER NOT NULL DEFAULT 0,
    "acknowledged_by_user_id" UUID,
    "acknowledged_by_name" VARCHAR(120),
    "acknowledged_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "shift_handovers_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "shift_handovers_property_id_created_at_idx" ON "bookings"."shift_handovers"("property_id", "created_at");

CREATE TABLE "bookings"."day_closes" (
    "id" UUID NOT NULL,
    "property_id" UUID NOT NULL,
    "business_date" VARCHAR(10) NOT NULL,
    "closed_by_user_id" UUID NOT NULL,
    "closed_by_name" VARCHAR(120) NOT NULL,
    "summary" JSONB NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "day_closes_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "day_closes_property_id_business_date_key" ON "bookings"."day_closes"("property_id", "business_date");

-- ── Finance ─────────────────────────────────────────────────────────────────
CREATE TABLE "finance"."desk_payments" (
    "id" UUID NOT NULL,
    "booking_id" UUID NOT NULL,
    "property_id" UUID NOT NULL,
    "extension_id" UUID,
    "method" "finance"."DeskPaymentMethod" NOT NULL,
    "amount_paise" INTEGER NOT NULL,
    "reference" VARCHAR(80),
    "taken_by_user_id" UUID NOT NULL,
    "taken_by_name" VARCHAR(120) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "desk_payments_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "desk_payments_booking_id_idx" ON "finance"."desk_payments"("booking_id");
CREATE INDEX "desk_payments_property_id_created_at_idx" ON "finance"."desk_payments"("property_id", "created_at");

-- ── Auth: team invites ──────────────────────────────────────────────────────
CREATE TABLE "auth"."team_invites" (
    "id" UUID NOT NULL,
    "property_id" UUID NOT NULL,
    "name" VARCHAR(120) NOT NULL,
    "phone" VARCHAR(10) NOT NULL,
    "email" VARCHAR(254),
    "role" "auth"."PropertyRole" NOT NULL,
    "code_hash" TEXT NOT NULL,
    "status" "auth"."TeamInviteStatus" NOT NULL DEFAULT 'pending',
    "invited_by_user_id" UUID NOT NULL,
    "accepted_by_user_id" UUID,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "team_invites_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "team_invites_code_hash_key" ON "auth"."team_invites"("code_hash");
CREATE INDEX "team_invites_property_id_status_idx" ON "auth"."team_invites"("property_id", "status");
CREATE INDEX "team_invites_phone_idx" ON "auth"."team_invites"("phone");

-- ── Platform settings ───────────────────────────────────────────────────────
ALTER TABLE "platform"."platform_settings"
  ADD COLUMN "max_stay_days" INTEGER NOT NULL DEFAULT 7,
  ADD COLUMN "hourly_rate_min_paise" INTEGER NOT NULL DEFAULT 10000,
  ADD COLUMN "hourly_rate_max_paise" INTEGER NOT NULL DEFAULT 500000,
  ADD COLUMN "day_to_hourly_min_ratio" DECIMAL(5,2) NOT NULL DEFAULT 4.00,
  ADD COLUMN "short_stay_hold_minutes" INTEGER NOT NULL DEFAULT 10,
  ADD COLUMN "gst_threshold_paise" INTEGER NOT NULL DEFAULT 750000,
  ADD COLUMN "gst_low_pct" DECIMAL(5,2) NOT NULL DEFAULT 5.00,
  ADD COLUMN "gst_high_pct" DECIMAL(5,2) NOT NULL DEFAULT 18.00,
  ADD COLUMN "gst_hourly_basis" VARCHAR(20) NOT NULL DEFAULT 'room_day_price',
  ADD COLUMN "walk_in_commission_pct" DECIMAL(5,2) NOT NULL DEFAULT 0.00;
-- The platform floor for the minimum stay is 1 hour (each hotel picks 1, 2 or 3).
UPDATE "platform"."platform_settings" SET "min_booking_hours" = 1;

-- Desk QR scan looks bookings up by their QR token.
CREATE INDEX "bookings_qr_code_idx" ON "bookings"."bookings"("qr_code");
