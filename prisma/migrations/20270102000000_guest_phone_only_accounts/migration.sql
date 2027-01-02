-- Guests can sign up with a mobile number and a one-time code, so an account
-- no longer needs an email or a password. Existing rows are unchanged: this
-- only lets new rows leave the two columns empty. The unique index on email
-- still holds, and Postgres allows many empty (NULL) emails under it.
ALTER TABLE "auth"."users" ALTER COLUMN "email" DROP NOT NULL;
ALTER TABLE "auth"."users" ALTER COLUMN "password_hash" DROP NOT NULL;
