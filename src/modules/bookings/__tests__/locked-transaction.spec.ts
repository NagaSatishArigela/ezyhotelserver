import { Prisma } from '@prisma/client';
import {
  BookingConflictError,
  LOCKED_TX_OPTIONS,
  TransactionBusyError,
  withLockedTransaction,
} from '../bookings.repository';

describe('withLockedTransaction', () => {
  it('runs READ COMMITTED with maxWait/timeout so reads after the advisory lock see committed rows', async () => {
    const prisma: any = { $transaction: jest.fn(async (fn: any) => fn('tx')) };
    await expect(withLockedTransaction(prisma, async (tx) => `ran:${String(tx)}`)).resolves.toBe('ran:tx');
    expect(prisma.$transaction.mock.calls[0][1]).toEqual({
      isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
      maxWait: 5_000,
      timeout: 10_000,
    });
    expect(LOCKED_TX_OPTIONS).toEqual({ maxWait: 5_000, timeout: 10_000 });
  });

  it('retries deadlocks and gives up with BookingConflictError', async () => {
    const prisma: any = { $transaction: jest.fn(async () => Promise.reject(Object.assign(new Error('dl'), { code: '40P01' }))) };
    await expect(withLockedTransaction(prisma, async () => 1)).rejects.toBeInstanceOf(BookingConflictError);
    expect(prisma.$transaction).toHaveBeenCalledTimes(3);
  });

  it('maps P2028 (transaction could not start / timed out) to TransactionBusyError without retrying', async () => {
    const prisma: any = { $transaction: jest.fn(async () => Promise.reject(Object.assign(new Error('t'), { code: 'P2028' }))) };
    await expect(withLockedTransaction(prisma, async () => 1)).rejects.toBeInstanceOf(TransactionBusyError);
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
  });

  it('passes other errors through', async () => {
    const prisma: any = { $transaction: jest.fn(async () => Promise.reject(new Error('boom'))) };
    await expect(withLockedTransaction(prisma, async () => 1)).rejects.toThrow('boom');
  });
});
