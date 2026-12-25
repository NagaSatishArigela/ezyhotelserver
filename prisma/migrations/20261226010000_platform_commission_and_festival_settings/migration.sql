-- AlterTable
ALTER TABLE "platform"."platform_settings" ADD COLUMN     "festival_max_raise_pct" INTEGER NOT NULL DEFAULT 50,
ADD COLUMN     "festival_preset_percents" INTEGER[] DEFAULT ARRAY[10, 20, 30]::INTEGER[];

-- AlterTable
ALTER TABLE "properties"."properties" ADD COLUMN     "commission_pct_override" DECIMAL(5,2);

-- CreateTable
CREATE TABLE "platform"."festival_dates" (
    "id" UUID NOT NULL,
    "key" VARCHAR(40) NOT NULL,
    "name" VARCHAR(80) NOT NULL,
    "starts_on" DATE NOT NULL,
    "ends_on" DATE NOT NULL,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "festival_dates_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "festival_dates_key_key" ON "platform"."festival_dates"("key");

-- CreateIndex
CREATE INDEX "festival_dates_ends_on_idx" ON "platform"."festival_dates"("ends_on");


-- Guard rails the service also checks.
ALTER TABLE "platform"."festival_dates"
  ADD CONSTRAINT "festival_dates_dates_in_order" CHECK ("ends_on" >= "starts_on");
ALTER TABLE "platform"."platform_settings"
  ADD CONSTRAINT "platform_settings_festival_max_raise_range" CHECK ("festival_max_raise_pct" BETWEEN 1 AND 100);
ALTER TABLE "properties"."properties"
  ADD CONSTRAINT "properties_commission_override_range" CHECK ("commission_pct_override" IS NULL OR "commission_pct_override" BETWEEN 0 AND 30);

-- Ready-made festival dates for 2027 (officeholidays.com India calendar, read
-- Dec 25, 2026). Widened a day or two because some fall a day apart by state.
-- The super admin edits or adds to these in the portal.
INSERT INTO "platform"."festival_dates" ("id", "key", "name", "starts_on", "ends_on", "updated_at") VALUES
  (gen_random_uuid(), 'new-year-2027', 'New Year''s Eve 2027', '2026-12-31', '2027-01-01', CURRENT_TIMESTAMP),
  (gen_random_uuid(), 'sankranti-2027', 'Sankranti and Pongal 2027', '2027-01-13', '2027-01-16', CURRENT_TIMESTAMP),
  (gen_random_uuid(), 'republic-day-2027', 'Republic Day weekend 2027', '2027-01-23', '2027-01-26', CURRENT_TIMESTAMP),
  (gen_random_uuid(), 'eid-ul-fitr-2027', 'Eid ul-Fitr 2027', '2027-03-09', '2027-03-11', CURRENT_TIMESTAMP),
  (gen_random_uuid(), 'holi-2027', 'Holi 2027', '2027-03-21', '2027-03-23', CURRENT_TIMESTAMP),
  (gen_random_uuid(), 'independence-day-2027', 'Independence Day weekend 2027', '2027-08-13', '2027-08-15', CURRENT_TIMESTAMP),
  (gen_random_uuid(), 'ganesh-chaturthi-2027', 'Ganesh Chaturthi 2027', '2027-09-03', '2027-09-05', CURRENT_TIMESTAMP),
  (gen_random_uuid(), 'onam-2027', 'Onam 2027', '2027-09-11', '2027-09-14', CURRENT_TIMESTAMP),
  (gen_random_uuid(), 'dussehra-2027', 'Dussehra 2027', '2027-10-08', '2027-10-10', CURRENT_TIMESTAMP),
  (gen_random_uuid(), 'diwali-2027', 'Diwali 2027', '2027-10-27', '2027-10-31', CURRENT_TIMESTAMP),
  (gen_random_uuid(), 'christmas-2027', 'Christmas 2027', '2027-12-24', '2027-12-26', CURRENT_TIMESTAMP),
  (gen_random_uuid(), 'new-year-2028', 'New Year''s Eve 2028', '2027-12-31', '2028-01-01', CURRENT_TIMESTAMP)
ON CONFLICT ("key") DO NOTHING;
