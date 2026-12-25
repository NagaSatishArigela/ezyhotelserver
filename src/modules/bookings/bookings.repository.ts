import { Injectable } from '@nestjs/common';
import { Booking, BookingExtension, BookingStatus, Prisma, Property, RoomType } from '@prisma/client';
import { randomBytes } from 'crypto';
import { PrismaService } from '../database/prisma.service';
import { Interval, occupiedUntil, peakConcurrent, sellableRooms } from './capacity';

const ACTIVE_STATUSES: BookingStatus[] = [
  BookingStatus.pending_payment,
  BookingStatus.confirmed,
  BookingStatus.checked_in,
];

export class SlotUnavailableError extends Error {}

/** The room type has no sellable rooms (all out of order, count 0 or paused). */
export class RoomTypeNotOnSaleError extends Error {}

/** The booking changed (status or check-out) between read and write; caller maps to 409. */
export class StaleBookingError extends Error {}

/** Stays shorter than this many hours are "short" for no-show grace (plan §1 defaults). */
export const SHORT_NO_SHOW_HOURS = 3;
/** Stays shorter than this many hours use the short unpaid hold (shortStayHoldMinutes). */
export const SHORT_HOLD_HOURS = 24;

export interface ExtendWithCapacityArgs {
  bookingId: string;
  roomTypeId: string;
  /**
   * Ignored: sellable rooms are re-read inside the lock (kept so older callers
   * still compile).
   */
  sellable?: number;
  /** Optimistic guard: the check-out the caller priced against. */
  expectedCheckOutAt: Date;
  fromStatuses: BookingStatus[];
  /** Added window to re-check: [old check-out, new blockedUntil). */
  windowStart: Date;
  newBlockedUntil: Date;
  bookingUpdate: Prisma.BookingUpdateManyMutationInput;
  extension: Omit<Prisma.BookingExtensionUncheckedCreateInput, 'bookingId'>;
  /** Extra writes in the same transaction (payment capture, ledger). */
  afterWrite?: (tx: Prisma.TransactionClient, extension: BookingExtension) => Promise<void>;
}

/** Thrown after repeated write conflicts / deadlocks; callers map it to a clean 409. */
export class BookingConflictError extends Error {}

/**
 * Thrown when Prisma could not start or finish an interactive transaction in
 * time (P2028: waited longer than maxWait for a connection, or ran past the
 * timeout while queued behind a lock). Callers map it to 409 "busy, try again".
 */
export class TransactionBusyError extends Error {}

/** Interactive transaction limits for the locked booking sections (ms). */
export const LOCKED_TX_OPTIONS = { maxWait: 5_000, timeout: 10_000 } as const;

export const BUSY_TRY_AGAIN_MESSAGE = 'The system is busy right now. Please try again in a moment.';

const MAX_TX_RETRIES = 3;

function isRetryableConflict(err: unknown): boolean {
  const code = (err as { code?: string } | null)?.code;
  // P2034: Prisma "transaction failed due to a write conflict or a deadlock".
  // 40001 / 40P01: raw Postgres serialization failure / deadlock.
  return code === 'P2034' || code === '40001' || code === '40P01';
}

/** Prisma P2028: interactive transaction could not start / timed out. */
export function isTransactionBusy(err: unknown): boolean {
  return (err as { code?: string } | null)?.code === 'P2028';
}

/**
 * Run a capacity-checked section. `fn` MUST take its advisory lock(s) as its
 * very first statement(s) and only read booking / room-type rows after that.
 *
 * Why READ COMMITTED and not SERIALIZABLE: under REPEATABLE READ/SERIALIZABLE
 * Postgres takes the transaction snapshot at the start of the FIRST statement,
 * which is the `pg_advisory_xact_lock` call itself — taken before it waits. A
 * request queued on the lock would wake up with a snapshot from before the
 * previous holder's insert committed, so its capacity read would miss that row
 * (only a later serialization failure + retry would save it). Under READ
 * COMMITTED every statement takes a fresh snapshot, so every read issued AFTER
 * the lock returns sees everything the previous lock holder committed. The lock
 * serialises all writers of the room type, which is what makes
 * check-then-insert correct.
 *
 * Deadlocks / write conflicts are retried; a transaction that can't start or
 * finish within LOCKED_TX_OPTIONS becomes TransactionBusyError.
 */
export async function withLockedTransaction<T>(
  prisma: PrismaService,
  fn: (tx: Prisma.TransactionClient) => Promise<T>,
): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await prisma.$transaction(fn, {
        isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
        ...LOCKED_TX_OPTIONS,
      });
    } catch (err) {
      if (isTransactionBusy(err)) throw new TransactionBusyError();
      if (!isRetryableConflict(err)) throw err;
      if (attempt >= MAX_TX_RETRIES) throw new BookingConflictError();
    }
  }
}

/**
 * Per-room-type transaction lock (plan §3.3). Serialises every capacity check
 * + insert for one room type so concurrent app bookings and desk walk-ins can't
 * both take the last room. Released automatically at commit/rollback.
 */
export async function lockRoomType(tx: Prisma.TransactionClient, roomTypeId: string): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${roomTypeId}::text, 0))`;
}

/**
 * Sellable rooms of a room type read INSIDE the caller's locked transaction
 * (count − outOfOrderCount, 0 when paused). 0 when the row is gone.
 */
export async function sellableInLock(tx: Prisma.TransactionClient, roomTypeId: string): Promise<number> {
  const rt = await tx.roomType.findUnique({
    where: { id: roomTypeId },
    select: { count: true, outOfOrderCount: true, isPaused: true },
  });
  return rt ? sellableRooms(rt) : 0;
}

/** Active blocked intervals [checkInAt, blockedUntil) of a room type overlapping a window. */
export async function blockedIntervals(
  tx: Prisma.TransactionClient | PrismaService,
  roomTypeId: string,
  winStart: Date,
  winEnd: Date,
  excludeBookingId?: string,
): Promise<Interval[]> {
  const now = new Date();
  const rows = await tx.booking.findMany({
    where: {
      roomTypeId,
      status: { in: CAPACITY_STATUSES },
      checkInAt: { lt: winEnd },
      // In-house guests past their blockedUntil (overdue) still hold the room.
      OR: [{ blockedUntil: { gt: winStart } }, { status: BookingStatus.checked_in }],
      ...(excludeBookingId ? { id: { not: excludeBookingId } } : {}),
    },
    select: { checkInAt: true, checkOutAt: true, blockedUntil: true, status: true },
  });
  return rows
    .map((r) => ({ start: r.checkInAt, end: occupiedUntil(r, now) }))
    .filter((iv) => iv.end.getTime() > winStart.getTime());
}

/**
 * Statuses that still occupy a room for capacity purposes. A completed stay
 * keeps the room blocked until its blockedUntil (check-out + cleaning buffer),
 * so the cleaning time isn't lost when the guest checks out.
 */
const CAPACITY_STATUSES: BookingStatus[] = [...ACTIVE_STATUSES, BookingStatus.completed];

export { ACTIVE_STATUSES, CAPACITY_STATUSES };

@Injectable()
export class BookingsRepository {
  constructor(private readonly prisma: PrismaService) {}

  // Cross-schema application-level lookups (read-only, no FK) - see
  // schema.prisma "Modular-monolith data isolation rule" comment.
  findProperty(id: string): Promise<Property | null> {
    return this.prisma.property.findUnique({ where: { id } });
  }

  findRoomType(id: string): Promise<RoomType | null> {
    return this.prisma.roomType.findUnique({ where: { id } });
  }

  findById(id: string): Promise<Booking | null> {
    return this.prisma.booking.findUnique({ where: { id } });
  }

  // bookingRef is a UNIQUE column. Generate a candidate with wide entropy and
  // pre-check it against the DB, retrying on the (rare) collision so a clash
  // never surfaces as an unhandled P2002 500 at insert time.
  async generateBookingRef(): Promise<string> {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const ref = `PPH-B-${randomBytes(5).toString('hex').toUpperCase()}`;
      const existing = await this.prisma.booking.findUnique({
        where: { bookingRef: ref },
        select: { id: true },
      });
      if (!existing) return ref;
    }
    // Astronomically unlikely to reach here; fall back to maximum entropy.
    return `PPH-B-${randomBytes(8).toString('hex').toUpperCase()}`;
  }

  findOverlappingForAvailability(roomTypeId: string, dayStart: Date, dayEnd: Date) {
    return this.prisma.booking.findMany({
      where: {
        roomTypeId,
        status: { in: ACTIVE_STATUSES },
        checkInAt: { lt: dayEnd },
        blockedUntil: { gt: dayStart },
      },
      select: { checkInAt: true, checkOutAt: true, blockedUntil: true },
    });
  }

  /**
   * Insert a booking if a room of its type is free for [checkInAt, blockedUntil)
   * (plan §3.1–3.3): take the room-type lock FIRST, then re-read the room type
   * (count, out-of-order, paused) and the PEAK number of rooms in use inside
   * the window (not the raw overlap count); insert if peak < sellable rooms.
   * Throws RoomTypeNotOnSaleError when nothing of the type can be sold and
   * SlotUnavailableError when the window is full.
   */
  async createWithOverlapCheck(
    data: Prisma.BookingUncheckedCreateInput,
    roomTypeId: string,
    checkInAt: Date,
    blockedUntil: Date,
  ): Promise<Booking> {
    return withLockedTransaction(this.prisma, async (tx) => {
      await lockRoomType(tx, roomTypeId);
      const sellable = await sellableInLock(tx, roomTypeId);
      if (sellable <= 0) throw new RoomTypeNotOnSaleError();
      const intervals = await blockedIntervals(tx, roomTypeId, checkInAt, blockedUntil);
      if (peakConcurrent(intervals, checkInAt, blockedUntil) >= sellable) {
        throw new SlotUnavailableError();
      }
      return tx.booking.create({ data });
    });
  }

  /**
   * Extend a stay (guest, desk or admin) under the room-type lock: re-read the
   * room type and re-check the ADDED window [old check-out, new blockedUntil)
   * excluding the booking itself, then move check-out / blockedUntil, record
   * the BookingExtension and run any extra writes (payment capture, ledger)
   * atomically. Throws SlotUnavailableError when no room is free for the added
   * hours and StaleBookingError when the booking moved meanwhile.
   */
  async extendWithCapacityCheck(
    args: ExtendWithCapacityArgs,
  ): Promise<{ booking: Booking; extension: BookingExtension }> {
    return withLockedTransaction(this.prisma, async (tx) => {
      await lockRoomType(tx, args.roomTypeId);
      const sellable = await sellableInLock(tx, args.roomTypeId);
      const intervals = await blockedIntervals(
        tx,
        args.roomTypeId,
        args.windowStart,
        args.newBlockedUntil,
        args.bookingId,
      );
      if (peakConcurrent(intervals, args.windowStart, args.newBlockedUntil) >= sellable) {
        throw new SlotUnavailableError();
      }
      const upd = await tx.booking.updateMany({
        where: { id: args.bookingId, status: { in: args.fromStatuses }, checkOutAt: args.expectedCheckOutAt },
        data: args.bookingUpdate,
      });
      if (upd.count === 0) throw new StaleBookingError();
      const extension = await tx.bookingExtension.create({
        data: { ...args.extension, bookingId: args.bookingId },
      });
      if (args.afterWrite) await args.afterWrite(tx, extension);
      const booking = await tx.booking.findUnique({ where: { id: args.bookingId } });
      return { booking: booking as Booking, extension };
    });
  }

  findExtensions(bookingId: string): Promise<BookingExtension[]> {
    return this.prisma.bookingExtension.findMany({ where: { bookingId }, orderBy: { createdAt: 'asc' } });
  }

  update(id: string, data: Prisma.BookingUpdateInput): Promise<Booking> {
    return this.prisma.booking.update({ where: { id }, data });
  }

  // Conditional update: only applies `data` if the row is still in one of
  // `fromStatuses`. Returns null if another request/job already moved it
  // (M3 spec §8: "row-level lock - whichever commits first wins, the loser
  // gets 409 and re-fetches current status").
  async updateIfStatus(
    id: string,
    fromStatuses: BookingStatus[],
    data: Prisma.BookingUpdateInput,
    afterWrite?: (tx: Prisma.TransactionClient, updated: Booking) => Promise<void>,
  ): Promise<Booking | null> {
    if (!afterWrite) {
      const result = await this.prisma.booking.updateMany({
        where: { id, status: { in: fromStatuses } },
        data,
      });
      if (result.count === 0) return null;
      return this.prisma.booking.findUnique({ where: { id } });
    }
    // With extra writes (ledger refund legs): all or nothing.
    return this.prisma.$transaction(async (tx) => {
      const result = await tx.booking.updateMany({ where: { id, status: { in: fromStatuses } }, data });
      if (result.count === 0) return null;
      const updated = (await tx.booking.findUnique({ where: { id } })) as Booking;
      await afterWrite(tx, updated);
      return updated;
    });
  }

  findManyByGuest(
    guestId: string,
    status: BookingStatus | undefined,
    skip: number,
    take: number,
  ): Promise<[Booking[], number]> {
    const where: Prisma.BookingWhereInput = { guestId, ...(status ? { status } : {}) };
    return this.prisma.$transaction([
      this.prisma.booking.findMany({ where, orderBy: { createdAt: 'desc' }, skip, take }),
      this.prisma.booking.count({ where }),
    ]);
  }

  // Minimal projection for owner analytics aggregation (grouped in the service).
  findForAnalytics(
    propertyId: string,
    since: Date,
  ): Promise<
    Array<Pick<Booking, 'createdAt' | 'totalAmountPaise' | 'status' | 'bookingType' | 'durationHours' | 'source'>>
  > {
    return this.prisma.booking.findMany({
      where: { propertyId, createdAt: { gte: since } },
      select: {
        createdAt: true,
        totalAmountPaise: true,
        status: true,
        bookingType: true,
        durationHours: true,
        source: true,
      },
      orderBy: { createdAt: 'asc' },
    });
  }

  // --- Scheduled lifecycle jobs (M3 spec §5) ---

  /**
   * Unpaid app bookings past their hold. Stays under 24 h are held until
   * `shortCutoff` (created before it → expired), longer stays until `longCutoff`.
   */
  findPendingPaymentTimedOut(shortCutoff: Date, longCutoff: Date = shortCutoff): Promise<Booking[]> {
    return this.prisma.booking.findMany({
      where: {
        status: BookingStatus.pending_payment,
        OR: [
          { durationHours: { lt: SHORT_HOLD_HOURS }, createdAt: { lt: shortCutoff } },
          { durationHours: { gte: SHORT_HOLD_HOURS }, createdAt: { lt: longCutoff } },
        ],
      },
    });
  }

  /** checked_in stays whose check-out is at or before `cutoff` (caller passes now − 12 h). */
  findCheckedInPastCheckout(cutoff: Date): Promise<Booking[]> {
    return this.prisma.booking.findMany({
      where: { status: BookingStatus.checked_in, checkOutAt: { lte: cutoff } },
    });
  }

  /**
   * Confirmed bookings past their no-show grace: stays under 3 h use
   * `shortDeadline` (now − 15 min), longer stays `longDeadline` (now − 30 min).
   */
  findConfirmedPastNoShowGrace(shortDeadline: Date, longDeadline: Date = shortDeadline): Promise<Booking[]> {
    return this.prisma.booking.findMany({
      where: {
        status: BookingStatus.confirmed,
        OR: [
          { durationHours: { lt: SHORT_NO_SHOW_HOURS }, checkInAt: { lt: shortDeadline } },
          { durationHours: { gte: SHORT_NO_SHOW_HOURS }, checkInAt: { lt: longDeadline } },
        ],
      },
    });
  }
}
