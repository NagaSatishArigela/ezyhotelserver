import { BadRequestException, ConflictException } from '@nestjs/common';
import { Booking } from '@prisma/client';
import { GuestBookingsService } from '../guest-bookings.service';

function booking(overrides: Partial<Booking> = {}): Booking {
  return {
    id: 'booking-1',
    bookingRef: 'EZY-B-1',
    status: 'pending_payment',
    gstRatePct: 5,
    guestId: null,
    createdAt: new Date('2027-01-03T10:00:00.000Z'),
    ...overrides,
  } as unknown as Booking;
}

describe(GuestBookingsService.name, () => {
  const store = new Map<string, string>();
  const redisClient = {
    get: jest.fn(async (k: string) => store.get(k) ?? null),
    set: jest.fn(async (k: string, v: string, ...args: unknown[]) => {
      if (args.includes('NX') && store.has(k)) return null;
      store.set(k, v);
      return 'OK';
    }),
    del: jest.fn(async (k: string) => (store.delete(k) ? 1 : 0)),
  };
  const bookings = {
    createGuestBooking: jest.fn(),
    guestTokenOwner: jest.fn(),
    getGuestTokenBooking: jest.fn(),
    holdUntil: jest.fn(async () => new Date('2027-01-03T10:10:00.000Z')),
  };
  const payments = {
    createOrder: jest.fn(),
    simulateCheckout: jest.fn(),
    verifyAndCapture: jest.fn(),
    quoteExtension: jest.fn(),
    createExtensionOrder: jest.fn(),
    verifyExtension: jest.fn(),
  };
  (bookings as Record<string, jest.Mock>).cancel = jest.fn(async () => booking({ status: 'cancelled' }));
  let service: GuestBookingsService;

  const dto = {
    propertyId: 'p1',
    roomTypeId: 'r1',
    checkInAt: '2027-01-03T12:00:00.000Z',
    durationHours: 3,
    guestCount: 2,
    guestName: 'Asha Rao',
    guestPhone: '+91 98480 12345',
  };

  beforeEach(() => {
    store.clear();
    jest.clearAllMocks();
    bookings.createGuestBooking.mockResolvedValue({ booking: booking(), accessToken: 'tok'.repeat(14) + 'x' });
    bookings.guestTokenOwner.mockImplementation(async (id: string) => ({ kind: 'guest_token', bookingId: id }));
    bookings.getGuestTokenBooking.mockResolvedValue(booking());
    service = new GuestBookingsService(bookings as never, payments as never, { client: redisClient } as never);
  });

  it('stores the mobile number as its 10 digits and returns the token and the hold end', async () => {
    const out = await service.create(dto);
    expect(bookings.createGuestBooking).toHaveBeenCalledWith(expect.objectContaining({ guestPhone: '9848012345' }));
    expect(out.accessToken).toHaveLength(43);
    expect(out.booking.holdUntil).toEqual(new Date('2027-01-03T10:10:00.000Z'));
    expect(out.booking).not.toHaveProperty('guestAccessTokenHash');
  });

  it('a double tap with the same Idempotency-Key books once and returns the same booking', async () => {
    const key = 'checkout-0123456789abcdef';
    const first = await service.create(dto, key);
    const second = await service.create(dto, key);
    expect(bookings.createGuestBooking).toHaveBeenCalledTimes(1);
    expect(second.accessToken).toBe(first.accessToken);
    expect(second.booking.id).toBe(first.booking.id);
  });

  it('a second tap while the first is still booking is told to wait, and books nothing', async () => {
    const key = 'checkout-0123456789abcdef';
    let release!: () => void;
    bookings.createGuestBooking.mockImplementationOnce(
      () => new Promise((resolve) => (release = () => resolve({ booking: booking(), accessToken: 'a'.repeat(43) }))),
    );
    const first = service.create(dto, key);
    await new Promise((r) => setImmediate(r));
    await expect(service.create(dto, key)).rejects.toThrow(ConflictException);
    release();
    await first;
    expect(bookings.createGuestBooking).toHaveBeenCalledTimes(1);
  });

  it('a failed booking frees the key so the guest can try again', async () => {
    const key = 'checkout-0123456789abcdef';
    bookings.createGuestBooking.mockRejectedValueOnce(new ConflictException('full'));
    await expect(service.create(dto, key)).rejects.toThrow(ConflictException);
    await expect(service.create(dto, key)).resolves.toMatchObject({ booking: { id: 'booking-1' } });
    expect(bookings.createGuestBooking).toHaveBeenCalledTimes(2);
  });

  it('refuses a malformed Idempotency-Key', async () => {
    await expect(service.create(dto, 'short')).rejects.toThrow(BadRequestException);
    expect(bookings.createGuestBooking).not.toHaveBeenCalled();
  });

  it('pays only through the checked token owner', async () => {
    const owner = { kind: 'guest_token' as const, bookingId: 'booking-1' };
    await service.createPaymentOrder(owner);
    expect(payments.createOrder).toHaveBeenCalledWith('booking-1', owner);
  });

  it('cancels and extends only through the checked token owner', async () => {
    const owner = { kind: 'guest_token' as const, bookingId: 'booking-1' };
    const out = await service.cancel(owner, { reason: 'plans changed' });
    expect((bookings as Record<string, jest.Mock>).cancel).toHaveBeenCalledWith('booking-1', owner, { reason: 'plans changed' });
    expect(out.status).toBe('cancelled');
    await service.quoteExtension(owner, 2);
    expect(payments.quoteExtension).toHaveBeenCalledWith('booking-1', owner, 2);
    payments.createExtensionOrder.mockResolvedValueOnce({ requiresPayment: false, applied: true, booking: booking({ status: 'confirmed' }) });
    const applied = await service.createExtensionOrder(owner, 1);
    expect(applied).toMatchObject({ applied: true, booking: { status: 'confirmed', holdUntil: expect.anything() } });
  });
});
