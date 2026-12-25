import { PropertiesRepository } from '../properties.repository';
import { roomCountClashes } from '../utils/room-count-guard';

const HOUR = 3_600_000;

describe('PropertiesRepository.updateRoomTypeGuarded (CTO P1 #10)', () => {
  function setup(room: Record<string, unknown>, bookings: unknown[]) {
    const tx: any = {
      $executeRaw: jest.fn(async () => 1),
      roomType: { findFirst: jest.fn(async () => room), update: jest.fn(async (a: any) => ({ ...room, ...a.data })) },
      booking: { findMany: jest.fn(async () => bookings) },
    };
    const prisma: any = { $transaction: jest.fn(async (fn: any) => fn(tx)) };
    return { repo: new PropertiesRepository(prisma), tx, prisma };
  }

  it('compares the peak with newCount − outOfOrder and counts completed stays inside their buffer', async () => {
    const now = new Date();
    const bookings = [
      // Completed 10 min ago, still being cleaned for 20 more minutes.
      { bookingRef: 'B-DONE', status: 'completed', checkInAt: new Date(now.getTime() - 3 * HOUR), checkOutAt: new Date(now.getTime() - 10 * 60_000), blockedUntil: new Date(now.getTime() + 20 * 60_000) },
      { bookingRef: 'B-NEXT', status: 'confirmed', checkInAt: new Date(now.getTime() - 5 * 60_000), checkOutAt: new Date(now.getTime() + 2 * HOUR), blockedUntil: new Date(now.getTime() + 2.5 * HOUR) },
    ];
    const { repo, tx } = setup({ id: 'rt', propertyId: 'p', count: 3, outOfOrderCount: 1 }, bookings);
    // 3 → 2 rooms with 1 out of order leaves 1 to sell, but 2 are in use now.
    const out = await repo.updateRoomTypeGuarded('rt', 'p', { count: 2 }, 2, now, (rows, sellable) => roomCountClashes(rows, sellable, now));
    expect(out).toMatchObject({ kind: 'clash', peak: 2 });
    expect(tx.booking.findMany.mock.calls[0][0].where.status.in).toContain('completed');
    // The lock is the first statement.
    expect(tx.$executeRaw).toHaveBeenCalledTimes(1);
    expect(tx.roomType.update).not.toHaveBeenCalled();
  });

  it('allows the change when the rooms left to sell still fit every stay', async () => {
    const now = new Date();
    const { repo, tx } = setup({ id: 'rt', propertyId: 'p', count: 3, outOfOrderCount: 0 }, [
      { bookingRef: 'B1', status: 'confirmed', checkInAt: now, checkOutAt: new Date(now.getTime() + HOUR), blockedUntil: new Date(now.getTime() + 1.5 * HOUR) },
    ]);
    const out = await repo.updateRoomTypeGuarded('rt', 'p', { count: 1 }, 1, now, (rows, sellable) => roomCountClashes(rows, sellable, now));
    expect(out.kind).toBe('updated');
    expect(tx.roomType.update).toHaveBeenCalled();
  });
});
