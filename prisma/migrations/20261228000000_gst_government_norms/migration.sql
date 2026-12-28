-- GST by government norms (CA, Dec 28).
-- CreateEnum
CREATE TYPE "bookings"."GstLiability" AS ENUM ('hotel', 'ezyhotels');

-- AlterEnum
ALTER TYPE "finance"."LedgerAccount" ADD VALUE 'tcs_payable';

-- AlterTable
ALTER TABLE "bookings"."bookings" ADD COLUMN     "commission_gst_paise" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "gst_liability" "bookings"."GstLiability",
ADD COLUMN     "tcs_paise" INTEGER NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE "payouts"."payout_booking_links" ADD COLUMN     "commission_gst_paise" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "gst_to_hotel_paise" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "tcs_paise" INTEGER NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE "payouts"."payout_items" ADD COLUMN     "commission_gst_paise" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "gst_to_hotel_paise" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "tcs_paise" INTEGER NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE "platform"."platform_settings" ADD COLUMN     "commission_gst_pct" DECIMAL(5,2) NOT NULL DEFAULT 18.00,
ADD COLUMN     "tcs_pct" DECIMAL(5,2) NOT NULL DEFAULT 0.50,
ALTER COLUMN "gst_hourly_basis" SET DEFAULT 'charged_amount';

-- AlterTable
ALTER TABLE "properties"."properties" ADD COLUMN     "gst_registered" BOOLEAN NOT NULL DEFAULT false;


-- The ₹7,500 test is on the value actually charged, not the room's day price.
UPDATE "platform"."platform_settings" SET "gst_hourly_basis" = 'charged_amount' WHERE "gst_hourly_basis" = 'room_day_price';

-- Hotels that gave a GSTIN in onboarding start as registered; the super admin
-- can change it.
UPDATE "properties"."properties" p SET "gst_registered" = true
WHERE EXISTS (SELECT 1 FROM "compliance"."property_compliance_docs" c WHERE c.property_id = p.id AND c.gstin_hash IS NOT NULL);

-- Sanity limits on the new settings.
ALTER TABLE "platform"."platform_settings"
  ADD CONSTRAINT "platform_settings_tcs_pct_range" CHECK ("tcs_pct" >= 0 AND "tcs_pct" <= 5),
  ADD CONSTRAINT "platform_settings_commission_gst_pct_range" CHECK ("commission_gst_pct" >= 0 AND "commission_gst_pct" <= 28);
