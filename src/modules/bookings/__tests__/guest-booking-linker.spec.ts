import { GuestBookingLinker } from '../guest-booking-linker';

describe(GuestBookingLinker.name, () => {
  const prisma = { booking: { updateMany: jest.fn(async () => ({ count: 2 })) } };
  const events = { on: jest.fn() };
  const linker = new GuestBookingLinker(prisma as never, events as never);

  beforeEach(() => jest.clearAllMocks());

  it('links only no-account website bookings made with the proven number', async () => {
    await expect(linker.link({ userId: 'u1', phone: '9848012345' })).resolves.toBe(2);
    expect(prisma.booking.updateMany).toHaveBeenCalledWith({
      where: { guestId: null, source: 'app', guestAccessTokenHash: { not: null }, guestPhone: '9848012345' },
      data: { guestId: 'u1' },
    });
  });

  it('does nothing for a number that is not a 10-digit Indian mobile', async () => {
    await expect(linker.link({ userId: 'u1', phone: '' })).resolves.toBe(0);
    await expect(linker.link({ userId: 'u1', phone: '+919848012345' })).resolves.toBe(0);
    expect(prisma.booking.updateMany).not.toHaveBeenCalled();
  });

  it('listens for a proven number', () => {
    linker.onModuleInit();
    expect(events.on).toHaveBeenCalledWith('auth.guest_phone_verified', expect.any(Function));
  });
});
