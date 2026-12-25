-- M11b review fixes (CTO P1 #6 / L18, analytics and desk reads).

-- A room number can be held by only one in-house guest per property. The desk
-- also checks this under the property's room-number advisory lock; this partial
-- unique index is the database backstop (the API maps its violation to the
-- same 409 "Room X is occupied" message). NULL room numbers (legacy QR
-- check-ins) are not constrained. Not expressible in schema.prisma (expression
-- + partial index), so it lives only here.
CREATE UNIQUE INDEX "bookings_property_in_house_room_key"
  ON "bookings"."bookings" ("property_id", lower("room_number"))
  WHERE "status" = 'checked_in';

-- Day close / guest register (checked_in_at windows) and overdue / departures
-- (status + check_out_at) per property.
CREATE INDEX "bookings_property_id_checked_in_at_idx" ON "bookings"."bookings"("property_id", "checked_in_at");
CREATE INDEX "bookings_property_id_status_check_out_at_idx" ON "bookings"."bookings"("property_id", "status", "check_out_at");

-- Security review M1: history rows must not carry the guest ID's last 4
-- digits ("· Aadhaar ••3310" → "· ID recorded: Aadhaar"). Only the decrypting
-- booking views show "••3310" (from the encrypted column).
UPDATE "bookings"."booking_activity"
SET "details" = regexp_replace(
  "details",
  ' · (Aadhaar|Passport|Driving licence|Voter ID|Other ID|ID) ••[0-9]{4}',
  ' · ID recorded: \1',
  'g'
)
WHERE "details" ~ '••[0-9]{4}';
