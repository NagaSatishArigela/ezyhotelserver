-- Website guests can book and pay without an account. Each such booking keeps
-- the SHA-256 hash of a private token that only the guest holds; the token
-- itself is never stored. Existing rows are unchanged (the column starts empty).
ALTER TABLE "bookings"."bookings" ADD COLUMN "guest_access_token_hash" TEXT;

CREATE UNIQUE INDEX "bookings_guest_access_token_hash_key" ON "bookings"."bookings"("guest_access_token_hash");
