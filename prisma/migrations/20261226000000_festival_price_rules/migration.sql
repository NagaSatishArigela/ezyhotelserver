-- CreateEnum
CREATE TYPE "properties"."PriceRuleMode" AS ENUM ('percent', 'fixed');

-- CreateTable
CREATE TABLE "properties"."price_rules" (
    "id" UUID NOT NULL,
    "property_id" UUID NOT NULL,
    "room_type_id" UUID,
    "name" VARCHAR(80) NOT NULL,
    "starts_on" DATE NOT NULL,
    "ends_on" DATE NOT NULL,
    "mode" "properties"."PriceRuleMode" NOT NULL,
    "percent" INTEGER,
    "hourly_rate_paise" INTEGER,
    "fullday_rate_paise" INTEGER,
    "preset_key" VARCHAR(40),
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_by_id" UUID,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "price_rules_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "price_rules_property_id_starts_on_ends_on_idx" ON "properties"."price_rules"("property_id", "starts_on", "ends_on");

-- CreateIndex
CREATE UNIQUE INDEX "price_rules_property_id_preset_key_key" ON "properties"."price_rules"("property_id", "preset_key");


-- Guard rails the service also checks: dates in order, percent within ±50.
ALTER TABLE "properties"."price_rules"
  ADD CONSTRAINT "price_rules_dates_in_order" CHECK ("ends_on" >= "starts_on"),
  ADD CONSTRAINT "price_rules_percent_range" CHECK ("percent" IS NULL OR "percent" BETWEEN -50 AND 50);
