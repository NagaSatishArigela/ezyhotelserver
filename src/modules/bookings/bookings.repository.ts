import { Injectable } from '@nestjs/common';
import { Booking, BookingStatus, Prisma, Property, RoomType } from '@prisma/client';
import { randomBytes } from 'crypto';
import { PrismaService } from '../database/prisma.service';
import { Interval, peakConcurrent } from './capacity';

const ACTIVE_STATUSES: BookingStatus[] = [
  BookingStatus.pending_payment,
  BookingStatus.confirmed,
  BookingStatus.checked_in,
];

export class SlotUnavailableError extends Error {}

/** Thrown after repeated serialization conflicts; callers map it to a clean 409. */
export class BookingConflictError extends Error {}

const MAX_TX_RETRIES = 3;

function isSerializationFailure(err: unknown): boolean {
  const code = (err as { code?: string } | null)?.code;
  // P2034: Prisma "transaction failed due to a write conflict or a deadlock".
  // 40001 / 40P01: raw Postgres serialization failure / deadlock.
  return code === 'P2034' || code === '40001' || code === '40P01';
}

/**
 * Run `fn` in a SERIALIZABLE transaction, retrying on serialization conflicts.
 * Two guests racing for the last room get a clean "just booked" 409, never a 500.
 */
export async function withSerializableRetry<T>(
  prisma: PrismaService,
  fn: (tx: Prisma.TransactionClient) => Promise<T>,
): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await prisma.$transaction(fn, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
    } catch (err) {
      if (!isSerializationFailure(err)) throw err;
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

/** Active blocked intervals [checkInAt, blockedUntil) of a room type overlapping a window. */
export async function blockedIntervals(
  tx: Prisma.TransactionClient | PrismaService,
  roomTypeId: string,
  winStart: Date,
  winEnd: Date,
  excludeBookingId?: string,
): Promise<Interval[]> {
  const rows = await tx.booking.findMany({
    where: {
      roomTypeId,
      status: { in: ACTIVE_STATUSES },
      checkInAt: { lt: winEnd },
      blockedUntil: { gt: winStart },
      ...(excludeBookingId ? { id: { not: excludeBookingId } } : {}),
    },
    select: { checkInAt: true, blockedUntil: true },
  });
  return rows.map((r) => ({ start: r.checkInAt, end: r.blockedUntil }));
}

export { ACTIVE_STATUSES };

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

  // Used by admin "extend" (M5 spec §3.5): does any other active booking for
  // this room type overlap the proposed new interval?
  async hasOverlap(
    roomTypeId: string,
    checkInAt: Date,
    checkOutAt: Date,
    excludeBookingId: string,
  ): Promise<boolean> {
    const count = await this.prisma.booking.count({
      where: {
        roomTypeId,
        id: { not: excludeBookingId },
        status: { in: ACTIVE_STATUSES },
        checkInAt: { lt: checkOutAt },
        blockedUntil: { gt: checkInAt },
      },
    });
    return count > 0;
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
   * (plan §3.1–3.3): take the room-type lock, compute the PEAK number of rooms in
   * use inside the window (not the raw overlap count), insert if peak < rooms.
   * `sellable` is the room count after out-of-order rooms and pauses.
   */
  async createWithOverlapCheck(
    data: Prisma.BookingUncheckedCreateInput,
    roomTypeId: string,
    sellable: number,
    checkInAt: Date,
    blockedUntil: Date,
  ): Promise<Booking> {
    return withSerializableRetry(this.prisma, async (tx) => {
      await lockRoomType(tx, roomTypeId);
      const intervals = await blockedIntervals(tx, roomTypeId, checkInAt, blockedUntil);
      if (peakConcurrent(intervals, checkInAt, blockedUntil) >= sellable) {
        throw new SlotUnavailableError();
      }
      return tx.booking.create({ data });
    });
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
  ): Promise<Booking | null> {
    const result = await this.prisma.booking.updateMany({
      where: { id, status: { in: fromStatuses } },
      data,
    });
    if (result.count === 0) return null;
    return this.prisma.booking.findUnique({ where: { id } });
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

  findManyByProperty(propertyId: string, skip: number, take: number): Promise<[Booking[], number]> {
    const where: Prisma.BookingWhereInput = { propertyId };
    return this.prisma.$transaction([
      this.prisma.booking.findMany({ where, orderBy: { createdAt: 'desc' }, skip, take }),
      this.prisma.booking.count({ where }),
    ]);
  }

  // Owner dashboard aggregates for a single property.
  async dashboardStats(
    propertyId: string,
    todayStart: Date,
    todayEnd: Date,
    weekAgo: Date,
    now: Date,
  ): Promise<{ total: number; today: number; upcoming: number; completed: number; revenuePaise: number }> {
    const earning: BookingStatus[] = [
      BookingStatus.confirmed,
      BookingStatus.checked_in,
      BookingStatus.completed,
    ];
    const [total, today, upcoming, completed, revenue] = await this.prisma.$transaction([
      this.prisma.booking.count({ where: { propertyId } }),
      this.prisma.booking.count({
        where: { propertyId, checkInAt: { gte: todayStart, lte: todayEnd }, status: { in: earning } },
      }),
      this.prisma.booking.count({
        where: { propertyId, checkInAt: { gt: now }, status: BookingStatus.confirmed },
      }),
      this.prisma.booking.count({ where: { propertyId, status: BookingStatus.completed } }),
      this.prisma.booking.aggregate({
        _sum: { totalAmountPaise: true },
        where: { propertyId, status: { in: earning }, createdAt: { gte: weekAgo } },
      }),
    ]);
    return { total, today, upcoming, completed, revenuePaise: revenue._sum.totalAmountPaise ?? 0 };
  }

  // Minimal projection for owner analytics aggregation (grouped in the service).
  findForAnalytics(
    propertyId: string,
    since: Date,
  ): Promise<Array<Pick<Booking, 'createdAt' | 'totalAmountPaise' | 'status' | 'bookingType'>>> {
    return this.prisma.booking.findMany({
      where: { propertyId, createdAt: { gte: since } },
      select: { createdAt: true, totalAmountPaise: true, status: true, bookingType: true },
      orderBy: { createdAt: 'asc' },
    });
  }

  // --- Scheduled lifecycle jobs (M3 spec §5) ---

  findPendingPaymentTimedOut(cutoff: Date): Promise<Booking[]> {
    return this.prisma.booking.findMany({
      where: { status: BookingStatus.pending_payment, createdAt: { lt: cutoff } },
    });
  }

  findCheckedInPastCheckout(now: Date): Promise<Booking[]> {
    return this.prisma.booking.findMany({
      where: { status: BookingStatus.checked_in, checkOutAt: { lte: now } },
    });
  }

  findConfirmedPastNoShowGrace(graceDeadline: Date): Promise<Booking[]> {
    return this.prisma.booking.findMany({
      where: { status: BookingStatus.confirmed, checkInAt: { lt: graceDeadline } },
    });
  }
}
