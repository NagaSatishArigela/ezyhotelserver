import { createHash, randomBytes, timingSafeEqual } from 'crypto';

/**
 * Who is acting on a booking as its guest: a signed-in user (their user id),
 * or a website guest with no account who holds the booking's private token.
 * A GuestTokenOwner is only ever built after the token was checked against
 * the booking's stored hash (see BookingsService.guestTokenOwner).
 */
export interface GuestTokenOwner {
  kind: 'guest_token';
  bookingId: string;
}

export type BookingOwner = string | GuestTokenOwner;

export function isGuestTokenOwner(owner: BookingOwner): owner is GuestTokenOwner {
  return typeof owner !== 'string';
}

/** True when `owner` may act on `booking` as its guest. */
export function ownsBooking(
  booking: { id: string; guestId: string | null; guestAccessTokenHash?: string | null },
  owner: BookingOwner,
): boolean {
  if (isGuestTokenOwner(owner)) {
    return booking.id === owner.bookingId && booking.guestAccessTokenHash != null;
  }
  return booking.guestId != null && booking.guestId === owner;
}

/** The user id to record as the actor, or null for a guest with no account. */
export function ownerUserId(owner: BookingOwner): string | null {
  return isGuestTokenOwner(owner) ? null : owner;
}

/** A new private booking token: 32 random bytes, URL-safe. */
export function newGuestAccessToken(): string {
  return randomBytes(32).toString('base64url');
}

export function hashGuestAccessToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

/** Constant-time check of a presented token against the stored hash. */
export function guestAccessTokenMatches(token: string, storedHash: string | null | undefined): boolean {
  if (!storedHash || !token) return false;
  const presented = Buffer.from(hashGuestAccessToken(token), 'hex');
  const stored = Buffer.from(storedHash, 'hex');
  return presented.length === stored.length && timingSafeEqual(presented, stored);
}
