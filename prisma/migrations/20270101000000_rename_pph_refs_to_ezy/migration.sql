-- One-time rename of the older PPH- references to the EZY- prefix that new records already use.
-- Only the prefix changes: PPH-B-XXXX -> EZY-B-XXXX, PPH-D-XXXX -> EZY-D-XXXX, PPH-2026-00008 -> EZY-2026-00008.
-- A row is skipped if its new reference is already taken, so the unique indexes never fail.
-- Ledger transaction references (e.g. REFUND-PPH-B-...) are accounting history and are left as written.

UPDATE "bookings"."bookings" AS b
SET "booking_ref" = 'EZY-' || substr(b."booking_ref", 5)
WHERE b."booking_ref" LIKE 'PPH-%'
  AND NOT EXISTS (
    SELECT 1 FROM "bookings"."bookings" AS x WHERE x."booking_ref" = 'EZY-' || substr(b."booking_ref", 5)
  );

UPDATE "bookings"."disputes" AS d
SET "dispute_ref" = 'EZY-' || substr(d."dispute_ref", 5)
WHERE d."dispute_ref" LIKE 'PPH-%'
  AND NOT EXISTS (
    SELECT 1 FROM "bookings"."disputes" AS x WHERE x."dispute_ref" = 'EZY-' || substr(d."dispute_ref", 5)
  );

UPDATE "properties"."properties" AS p
SET "submission_ref" = 'EZY-' || substr(p."submission_ref", 5)
WHERE p."submission_ref" LIKE 'PPH-%'
  AND NOT EXISTS (
    SELECT 1 FROM "properties"."properties" AS x WHERE x."submission_ref" = 'EZY-' || substr(p."submission_ref", 5)
  );

-- Hotel notifications that quote a reference in their title or text.
UPDATE "notifications"."owner_notifications"
SET "title" = regexp_replace("title", 'PPH-(B-|D-|[0-9]{4}-)', 'EZY-\1', 'g'),
    "body"  = regexp_replace("body",  'PPH-(B-|D-|[0-9]{4}-)', 'EZY-\1', 'g')
WHERE "title" ~ 'PPH-(B-|D-|[0-9]{4}-)' OR "body" ~ 'PPH-(B-|D-|[0-9]{4}-)';
