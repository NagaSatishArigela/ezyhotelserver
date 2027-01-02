import {
  guestAccessTokenMatches,
  hashGuestAccessToken,
  newGuestAccessToken,
  ownerUserId,
  ownsBooking,
} from '../booking-owner';

describe('booking owner', () => {
  it('a signed-in guest owns only their own booking', () => {
    expect(ownsBooking({ id: 'b1', guestId: 'u1' }, 'u1')).toBe(true);
    expect(ownsBooking({ id: 'b1', guestId: 'u2' }, 'u1')).toBe(false);
    expect(ownsBooking({ id: 'b1', guestId: null }, 'u1')).toBe(false);
  });

  it('a checked guest token owns only its own booking, and only one made with a token', () => {
    const owner = { kind: 'guest_token' as const, bookingId: 'b1' };
    expect(ownsBooking({ id: 'b1', guestId: null, guestAccessTokenHash: 'h' }, owner)).toBe(true);
    expect(ownsBooking({ id: 'b2', guestId: null, guestAccessTokenHash: 'h' }, owner)).toBe(false);
    expect(ownsBooking({ id: 'b1', guestId: null, guestAccessTokenHash: null }, owner)).toBe(false);
    expect(ownerUserId(owner)).toBeNull();
    expect(ownerUserId('u1')).toBe('u1');
  });

  it('makes unguessable tokens and checks them against the stored hash only', () => {
    const a = newGuestAccessToken();
    const b = newGuestAccessToken();
    expect(a).not.toBe(b);
    expect(a).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const hash = hashGuestAccessToken(a);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(guestAccessTokenMatches(a, hash)).toBe(true);
    expect(guestAccessTokenMatches(b, hash)).toBe(false);
    expect(guestAccessTokenMatches(a, null)).toBe(false);
    expect(guestAccessTokenMatches('', hash)).toBe(false);
    expect(guestAccessTokenMatches(a, 'not-hex')).toBe(false);
  });
});
