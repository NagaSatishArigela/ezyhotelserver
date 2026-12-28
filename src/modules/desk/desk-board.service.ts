import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  Booking,
  BookingSource,
  BookingStatus,
  DayClose,
  FormCStatus,
  GlobalRole,
  PaymentStatus,
  Prisma,
  Property,
} from '@prisma/client';
import { istDateString, istDayBounds } from '../../common/time/ist';
import { PrismaService } from '../database/prisma.service';
import { ACTIVE_STATUSES, CAPACITY_STATUSES, blockedIntervals } from '../bookings/bookings.repository';
import { Interval, occupiedUntil, peakConcurrent, sellableRooms } from '../bookings/capacity';
import { PricingError, Quote } from '../bookings/pricing/pricing';
import { PricingService } from '../bookings/pricing/pricing.service';
import {
  CHECKOUT_GRACE_MINUTES,
  businessDateOf,
  businessDayBounds,
  dayCloseDateError,
  checkInTimingError,
  deskTotals,
  floorToMinute,
  hourBuckets,
  inUseAt,
  maskGuestId,
  noShowGraceMinutes,
  parseSearch,
  registerRange,
  roomTypeName,
  stayHoursError,
} from './desk-rules';
import { istDate } from '../bookings/pricing/price-rules';
import { withoutCommission } from '../bookings/pricing/pricing-preview';
import { DeskBookingView, DeskRepository, DeskViewer } from './desk.repository';
import { OwnerBookingsQueryDto } from './dto/desk.dto';

type AuthUser = { id: string; globalRole: GlobalRole };

const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;
const DEFAULT_MIN_BOOKING_HOURS = 3;
const EARNING: BookingStatus[] = [BookingStatus.confirmed, BookingStatus.checked_in, BookingStatus.completed];
const NOT_DEAD: BookingStatus[] = [
  BookingStatus.pending_payment,
  BookingStatus.confirmed,
  BookingStatus.checked_in,
  BookingStatus.completed,
  BookingStatus.no_show,
];

function escapeLike(text: string): string {
  return text.replace(/[\\%_]/g, (m) => `\\${m}`);
}

/** A desk row is the desk booking view (canCheckIn, lateMinutes, overdueMinutes, allowedActions included). */
export type DeskRow = DeskBookingView;

/**
 * Read-side of the front desk: today board, search, scan, free rooms,
 * timeline, handover, day close, guest register, owner bookings list/detail
 * and dashboard. Everything is scoped by the route's propertyId.
 */
@Injectable()
export class DeskBoardService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly repo: DeskRepository,
    private readonly pricing: PricingService,
  ) {}

  /** Bookings → desk views for this viewer (extras loaded in two queries). */
  private async rows(
    bookings: Booking[],
    viewer: DeskViewer,
    names: Map<string, string>,
    now: Date,
    reinstated: Set<string> = new Set(),
    withId = false,
  ): Promise<DeskRow[]> {
    const extras = await this.repo.extras(bookings);
    return bookings.map((b) =>
      this.repo.toView(b, {
        typeName: names.get(b.roomTypeId) ?? '',
        viewer,
        extras: extras.get(b.id),
        now,
        reinstated: reinstated.has(b.id),
        withId,
      }),
    );
  }

  private async viewerFor(propertyId: string, user: AuthUser): Promise<{ property: Property; viewer: DeskViewer }> {
    const property = await this.repo.propertyOrThrow(propertyId);
    return { property, viewer: await this.repo.viewer(user, property) };
  }

  // -------------------------------------------------------------------------
  // Today
  // -------------------------------------------------------------------------

  async today(propertyId: string, user: AuthUser) {
    const now = new Date();
    const businessDate = businessDateOf(now);
    const { start, end } = businessDayBounds(businessDate);
    const { property, viewer } = await this.viewerFor(propertyId, user);
    const seeRevenue = viewer.seeRevenue;
    const roomTypes = await this.repo.roomTypes(propertyId);
    const names = new Map(roomTypes.map((r) => [r.id, roomTypeName(r.type)]));
    const cfg = await this.pricing.getConfig();

    const [board, formCRows, flagged, reinstatedRows, latestHandover, occupying] = await Promise.all([
      this.prisma.booking.findMany({
        where: {
          propertyId,
          OR: [
            { status: BookingStatus.checked_in },
            {
              status: { in: [BookingStatus.confirmed, BookingStatus.pending_payment] },
              checkInAt: { lt: end },
              checkOutAt: { gt: now },
            },
            { status: BookingStatus.no_show, checkInAt: { gte: start, lt: end } },
          ],
        },
        orderBy: { checkInAt: 'asc' },
        take: 500,
      }),
      this.prisma.booking.findMany({
        where: {
          propertyId,
          formCStatus: FormCStatus.pending,
          status: { in: [BookingStatus.checked_in, BookingStatus.completed] },
        },
        orderBy: { checkedInAt: 'asc' },
        take: 100,
      }),
      this.prisma.booking.findMany({
        where: { propertyId, isFlagged: true, createdAt: { gte: start, lt: end } },
        take: 50,
      }),
      this.prisma.bookingActivity.findMany({
        where: { propertyId, action: 'reinstated', createdAt: { gte: start, lt: end } },
        select: { bookingId: true },
      }),
      this.prisma.shiftHandover.findFirst({ where: { propertyId }, orderBy: { createdAt: 'desc' } }),
      this.prisma.booking.findMany({
        where: {
          propertyId,
          status: { in: CAPACITY_STATUSES },
          checkInAt: { lte: now },
          // Overdue in-house guests are still in their rooms.
          OR: [{ blockedUntil: { gt: now } }, { status: BookingStatus.checked_in }],
        },
        select: { roomTypeId: true, checkInAt: true, checkOutAt: true, blockedUntil: true, status: true },
      }),
    ]);

    const reinstated = new Set(reinstatedRows.map((r) => r.bookingId));
    const rows = await this.rows(board, viewer, names, now, reinstated);
    const arrivals = rows.filter((r) => r.status === BookingStatus.confirmed || r.status === BookingStatus.pending_payment);
    const inHouse = rows.filter((r) => r.status === BookingStatus.checked_in);
    const overdue = inHouse.filter((r) => r.overdueMinutes !== null);
    const departures = inHouse.filter((r) => r.overdueMinutes === null && r.checkOutAt < end);
    const noShows = rows.filter((r) => r.status === BookingStatus.no_show);

    const attention: Array<{ kind: string; bookingId: string; bookingRef: string; guestName: string | null; text: string }> = [];
    for (const r of overdue) {
      attention.push({ kind: 'overdue', bookingId: r.id, bookingRef: r.bookingRef, guestName: r.guestName, text: `Overdue check-out by ${r.overdueMinutes} min · offer extra hours or check out` });
    }
    for (const r of arrivals) {
      if (r.status === BookingStatus.pending_payment) {
        attention.push({ kind: 'unpaid', bookingId: r.id, bookingRef: r.bookingRef, guestName: r.guestName, text: 'Unpaid booking · cancels automatically unless paid in the app' });
      } else if (!reinstated.has(r.id) && now.getTime() > r.checkInAt.getTime() + noShowGraceMinutes(r.durationHours) * MINUTE_MS) {
        attention.push({ kind: 'late', bookingId: r.id, bookingRef: r.bookingRef, guestName: r.guestName, text: `Not arrived ${r.lateMinutes} min after check-in time · mark no-show or call the guest` });
      }
    }
    for (const b of formCRows) {
      attention.push({ kind: 'form_c_due', bookingId: b.id, bookingRef: b.bookingRef, guestName: b.guestName, text: 'Form C due within 24 hours of check-in' });
    }
    // Misuse flags and their notes are for the owner and admins only (L11).
    if (viewer.isOwner) {
      for (const b of flagged) {
        attention.push({ kind: 'flagged', bookingId: b.id, bookingRef: b.bookingRef, guestName: b.guestName, text: b.flagNotes ?? 'Flagged for review' });
      }
    }
    for (const id of reinstated) {
      const b = board.find((x) => x.id === id);
      if (b) attention.push({ kind: 'reinstated', bookingId: b.id, bookingRef: b.bookingRef, guestName: b.guestName, text: 'Reinstated today · the owner can see this in History' });
    }

    const inUseByType = new Map<string, Interval[]>();
    for (const o of occupying) {
      const list = inUseByType.get(o.roomTypeId) ?? [];
      list.push({ start: o.checkInAt, end: occupiedUntil(o, now) });
      inUseByType.set(o.roomTypeId, list);
    }
    const freeNow = roomTypes.map((rt) => {
      const sellable = sellableRooms(rt);
      const inUse = inUseAt(inUseByType.get(rt.id) ?? [], now);
      return { roomTypeId: rt.id, type: rt.type, name: roomTypeName(rt.type), sellable, inUse, free: Math.max(0, sellable - inUse), outOfOrder: rt.outOfOrderCount, paused: rt.isPaused };
    });

    return {
      now,
      businessDate,
      window: { from: start, to: end },
      // Settings the desk forms need (M11b).
      requireGuestId: property.requireGuestId,
      minBookingHours: Math.max(cfg.minBookingHours, property.minBookingHours ?? DEFAULT_MIN_BOOKING_HOURS),
      maxStayHours: cfg.maxStayDays * 24,
      arrivals,
      inHouse,
      departures,
      overdue,
      noShows,
      attention,
      formCDue: formCRows.length,
      freeNow,
      latestHandover,
      counts: {
        arrivals: arrivals.length,
        inHouse: inHouse.length,
        departures: departures.length,
        overdue: overdue.length,
        noShows: noShows.length,
        formCDue: formCRows.length,
        attention: attention.length,
      },
      revenueTodayPaise: seeRevenue ? await this.revenueInWindow(propertyId, start, end) : null,
    };
  }

  /** Money for stays starting in the window (net of refunds) plus desk extensions sold in it. */
  private async revenueInWindow(propertyId: string, start: Date, end: Date): Promise<number> {
    const [stays, ext] = await Promise.all([
      this.prisma.booking.aggregate({
        where: {
          propertyId,
          checkInAt: { gte: start, lt: end },
          status: { in: [...EARNING, BookingStatus.no_show] },
          paymentStatus: { in: [PaymentStatus.success, PaymentStatus.refunded] },
        },
        _sum: { totalAmountPaise: true, refundAmountPaise: true },
      }),
      this.prisma.deskPayment.aggregate({
        where: { propertyId, extensionId: { not: null }, createdAt: { gte: start, lt: end } },
        _sum: { amountPaise: true },
      }),
    ]);
    return (stays._sum.totalAmountPaise ?? 0) - (stays._sum.refundAmountPaise ?? 0) + (ext._sum.amountPaise ?? 0);
  }

  // -------------------------------------------------------------------------
  // Search and scan
  // -------------------------------------------------------------------------

  async search(propertyId: string, q: string, user: AuthUser) {
    const terms = parseSearch(q);
    if (!terms) return [];
    const pattern = `%${escapeLike(terms.text)}%`;
    const digits = terms.digits.length >= 4 ? `%${terms.digits}%` : null;
    const ids = await this.prisma.$queryRaw<Array<{ id: string }>>`
      SELECT b.id
      FROM bookings.bookings b
      WHERE b.property_id = ${propertyId}::uuid
        AND (
          b.booking_ref ILIKE ${pattern}
          OR b.guest_name ILIKE ${pattern}
          OR (${digits}::text IS NOT NULL AND regexp_replace(coalesce(b.guest_phone, ''), '\\D', '', 'g') LIKE ${digits}::text)
        )
      ORDER BY b.check_in_at DESC
      LIMIT 10
    `;
    if (ids.length === 0) return [];
    const bookings = await this.prisma.booking.findMany({
      where: { propertyId, id: { in: ids.map((r) => r.id) } },
      orderBy: { checkInAt: 'desc' },
    });
    const names = await this.repo.typeNames(propertyId);
    const { viewer } = await this.viewerFor(propertyId, user);
    return this.rows(bookings, viewer, names, new Date());
  }

  /** Look up a guest's QR. Plain 409 messages for the cases the desk must explain. */
  async scan(propertyId: string, qrCode: string, user: AuthUser) {
    const code = (qrCode ?? '').trim();
    const b = code ? await this.prisma.booking.findFirst({ where: { qrCode: code } }) : null;
    if (!b) {
      throw new ConflictException(
        'We couldn’t find a booking for this QR. It may have been used already — search by the guest’s name or booking number.',
      );
    }
    if (b.propertyId !== propertyId) {
      // Never reveal which other property it belongs to.
      throw new ConflictException('This QR belongs to a different property. Ask the guest to check their booking.');
    }
    const name = b.guestName || 'The guest';
    if (b.status === BookingStatus.checked_in || b.status === BookingStatus.completed) {
      throw new ConflictException(`This QR was already used: ${name} checked in to room ${b.roomNumber ?? '—'}.`);
    }
    if (b.status === BookingStatus.cancelled || b.status === BookingStatus.voided) {
      throw new ConflictException('This booking was cancelled. Ask the guest to check their booking.');
    }
    if (b.status === BookingStatus.no_show) {
      throw new ConflictException(`${name} was marked as a no-show. Reinstate the booking if the guest has arrived.`);
    }
    if (b.status === BookingStatus.pending_payment || b.paymentStatus !== PaymentStatus.success) {
      throw new ConflictException('This booking is not paid yet. Ask the guest to pay in the app before check-in.');
    }
    const timing = checkInTimingError(b, new Date(), await this.repo.wasReinstated(b.id));
    if (timing) throw new ConflictException(timing);
    const names = await this.repo.typeNames(propertyId);
    const { viewer } = await this.viewerFor(propertyId, user);
    return { booking: await this.repo.viewOne(b, { typeName: names.get(b.roomTypeId) ?? '', viewer, withId: true }) };
  }

  // -------------------------------------------------------------------------
  // Free rooms and timeline
  // -------------------------------------------------------------------------

  async freeRooms(propertyId: string, hours: number, fromIso?: string) {
    const now = new Date();
    const from = floorToMinute(fromIso ? new Date(fromIso) : now);
    if (Number.isNaN(from.getTime())) throw new BadRequestException('Pick a valid start time.');
    if (from.getTime() < now.getTime() - 5 * MINUTE_MS) throw new BadRequestException('Pick a start time from now on.');
    const property = await this.repo.propertyOrThrow(propertyId);
    const cfg = await this.pricing.getConfig();
    const minHours = Math.max(cfg.minBookingHours, property.minBookingHours ?? DEFAULT_MIN_BOOKING_HOURS);
    const hoursErr = stayHoursError(hours, minHours, cfg.maxStayDays * 24);
    if (hoursErr) throw new BadRequestException(hoursErr);

    const end = new Date(from.getTime() + hours * HOUR_MS + property.cleaningBufferMinutes * MINUTE_MS);
    const roomTypes = await this.repo.roomTypes(propertyId);
    const out: Array<Record<string, unknown>> = [];
    // Festival prices by the stay's IST start date (one lookup for all types).
    const rules = await this.pricing.activeRules(propertyId, istDate(from));
    for (const rt of roomTypes) {
      const priced = await this.pricing.roomOn(rt, from, cfg, rules);
      const sellable = sellableRooms(rt);
      const intervals = await blockedIntervals(this.prisma, rt.id, from, end);
      const free = Math.max(0, sellable - peakConcurrent(intervals, from, end));
      let quote: Quote | null = null;
      let reason: string | null = null;
      try {
        quote = this.pricing.quoteWith(cfg, priced.room, hours, { walkIn: true, gstFree: !property.gstRegistered });
      } catch (err) {
        if (!(err instanceof PricingError)) throw err;
        reason = err.message;
      }
      if (!reason && rt.isPaused) reason = 'Not on sale right now (paused by the owner).';
      if (!reason && free === 0) reason = sellable === 0 ? 'No rooms on sale.' : 'Sold out for this stay.';
      out.push({
        roomTypeId: rt.id,
        type: rt.type,
        name: roomTypeName(rt.type),
        sellable,
        free,
        available: free > 0 && quote !== null,
        // The desk sees what the guest pays, not the commission.
        quote: quote ? withoutCommission(quote) : null,
        reason,
        festival: priced.rule ? { name: priced.rule.name } : null,
        maxOccupancy: rt.maxOccupancy,
      });
    }
    // Contract: a plain array. Each row also carries minHours/maxHours for the picker.
    return out.map((r) => ({ ...r, from, hours, minHours, maxHours: cfg.maxStayDays * 24 }));
  }

  async timeline(propertyId: string, date?: string) {
    const property = await this.repo.propertyOrThrow(propertyId);
    const day = date ?? businessDateOf(new Date());
    let bounds: { start: Date; end: Date };
    try {
      bounds = businessDayBounds(day);
    } catch {
      throw new BadRequestException('Dates must be in YYYY-MM-DD format.');
    }
    const { start, end } = bounds;
    const roomTypes = await this.repo.roomTypes(propertyId);
    const bookings = await this.prisma.booking.findMany({
      where: { propertyId, checkInAt: { lt: end }, blockedUntil: { gt: start }, status: { in: NOT_DEAD } },
      orderBy: { checkInAt: 'asc' },
    });
    const bufferMs = property.cleaningBufferMinutes * MINUTE_MS;
    return {
      date: day,
      window: { from: start, to: end },
      roomTypes: roomTypes.map((rt) => {
        const mine = bookings.filter((b) => b.roomTypeId === rt.id);
        const intervals: Interval[] = [];
        for (const b of mine) {
          if ((ACTIVE_STATUSES as BookingStatus[]).includes(b.status)) {
            intervals.push({ start: b.checkInAt, end: b.blockedUntil });
          } else if (b.status === BookingStatus.completed) {
            // History: the room was busy until the guest actually left (+ cleaning).
            const left = b.checkedOutAt ?? b.checkOutAt;
            const until = new Date(Math.min(left.getTime() + bufferMs, b.blockedUntil.getTime()));
            intervals.push({ start: b.checkedInAt ?? b.checkInAt, end: until });
          }
        }
        return {
          roomTypeId: rt.id,
          type: rt.type,
          name: roomTypeName(rt.type),
          count: rt.count,
          outOfOrder: rt.outOfOrderCount,
          outOfOrderReason: rt.outOfOrderReason,
          paused: rt.isPaused,
          hours: hourBuckets(intervals, sellableRooms(rt), start, 24),
          bookings: mine.map((b) => ({
            id: b.id,
            ref: b.bookingRef,
            guestName: b.guestName,
            start: b.checkInAt,
            end: b.checkOutAt,
            blockedUntil: b.blockedUntil,
            status: b.status,
            roomNumber: b.roomNumber,
            source: b.source,
          })),
        };
      }),
    };
  }

  // -------------------------------------------------------------------------
  // Shift handover
  // -------------------------------------------------------------------------

  /** Start of the current shift: the latest handover, else 6 AM IST of the business day. */
  private async shiftStart(propertyId: string, db: Prisma.TransactionClient | PrismaService = this.prisma) {
    const latest = await db.shiftHandover.findFirst({ where: { propertyId }, orderBy: { createdAt: 'desc' } });
    const since = latest?.createdAt ?? businessDayBounds(businessDateOf(new Date())).start;
    return { latest, since };
  }

  async handover(propertyId: string, user: AuthUser) {
    const { latest, since } = await this.shiftStart(propertyId);
    const [actions, payments] = await Promise.all([
      this.prisma.bookingActivity.findMany({
        where: { propertyId, actorUserId: user.id, createdAt: { gt: since } },
        orderBy: { createdAt: 'desc' },
        take: 200,
      }),
      this.prisma.deskPayment.findMany({
        where: { propertyId, createdAt: { gt: since } },
        select: { method: true, amountPaise: true },
      }),
    ]);
    const refs = await this.prisma.booking.findMany({
      where: { propertyId, id: { in: [...new Set(actions.map((a) => a.bookingId))] } },
      select: { id: true, bookingRef: true, guestName: true },
    });
    const byId = new Map(refs.map((r) => [r.id, r]));
    return {
      latest,
      since,
      shiftTotals: deskTotals(payments),
      myActions: actions.map((a) => ({
        ...a,
        bookingRef: byId.get(a.bookingId)?.bookingRef ?? null,
        guestName: byId.get(a.bookingId)?.guestName ?? null,
      })),
    };
  }

  async createHandover(propertyId: string, text: string, user: AuthUser) {
    const t = (text ?? '').trim();
    if (t.length < 5) throw new BadRequestException('Write a short note for the next shift first.');
    const actor = await this.repo.actor(user);
    return this.prisma.$transaction(async (tx) => {
      const { since } = await this.shiftStart(propertyId, tx);
      const payments = await tx.deskPayment.findMany({
        where: { propertyId, createdAt: { gt: since } },
        select: { method: true, amountPaise: true },
      });
      const totals = deskTotals(payments);
      return tx.shiftHandover.create({
        data: {
          propertyId,
          fromUserId: actor.id,
          fromName: actor.name,
          text: t,
          cashPaise: totals.cashPaise,
          upiPaise: totals.upiPaise,
          cardPaise: totals.cardPaise,
        },
      });
    });
  }

  async acknowledgeHandover(propertyId: string, handoverId: string, user: AuthUser) {
    const actor = await this.repo.actor(user);
    const h = await this.prisma.shiftHandover.findFirst({ where: { id: handoverId, propertyId } });
    if (!h) throw new NotFoundException('Handover not found');
    if (h.acknowledgedAt) {
      throw new ConflictException(`This handover was already acknowledged by ${h.acknowledgedByName ?? 'someone'}.`);
    }
    if (h.fromUserId === actor.id) {
      throw new ConflictException('You can’t acknowledge your own handover. The next shift does that.');
    }
    const res = await this.prisma.shiftHandover.updateMany({
      where: { id: h.id, propertyId, acknowledgedAt: null },
      data: { acknowledgedAt: new Date(), acknowledgedByUserId: actor.id, acknowledgedByName: actor.name },
    });
    if (res.count === 0) throw new ConflictException('This handover was just acknowledged by someone else.');
    return this.prisma.shiftHandover.findUnique({ where: { id: h.id } });
  }

  // -------------------------------------------------------------------------
  // Day close
  // -------------------------------------------------------------------------

  private async dayTotals(propertyId: string, date: string, withRevenue: boolean) {
    let bounds: { start: Date; end: Date };
    try {
      bounds = businessDayBounds(date);
    } catch {
      throw new BadRequestException('Dates must be in YYYY-MM-DD format.');
    }
    const { start, end } = bounds;
    const now = new Date();
    const inWindow = { gte: start, lt: end };
    const overdueBefore = new Date(now.getTime() - CHECKOUT_GRACE_MINUTES * MINUTE_MS);
    const [checkIns, checkOuts, noShows, walkIns, cancellations, payments, inHouse, overdue, formCPending, app] =
      await Promise.all([
        this.prisma.booking.count({ where: { propertyId, checkedInAt: inWindow } }),
        this.prisma.booking.count({ where: { propertyId, checkedOutAt: inWindow } }),
        this.prisma.booking.count({ where: { propertyId, noShowAt: inWindow } }),
        this.prisma.booking.count({ where: { propertyId, source: BookingSource.walk_in, createdAt: inWindow } }),
        this.prisma.booking.count({ where: { propertyId, cancelledAt: inWindow } }),
        this.prisma.deskPayment.findMany({ where: { propertyId, createdAt: inWindow }, select: { method: true, amountPaise: true } }),
        this.prisma.booking.count({ where: { propertyId, status: BookingStatus.checked_in } }),
        this.prisma.booking.count({ where: { propertyId, status: BookingStatus.checked_in, checkOutAt: { lt: overdueBefore } } }),
        this.prisma.booking.count({
          where: { propertyId, formCStatus: FormCStatus.pending, status: { notIn: [BookingStatus.cancelled, BookingStatus.voided] } },
        }),
        withRevenue
          ? this.prisma.booking.aggregate({
              where: {
                propertyId,
                source: BookingSource.app,
                checkInAt: inWindow,
                status: { in: [...EARNING, BookingStatus.no_show] },
              },
              _sum: { totalAmountPaise: true, refundAmountPaise: true },
            })
          : Promise.resolve(null),
      ]);
    const desk = deskTotals(payments);
    return {
      totals: {
        checkIns,
        checkOuts,
        noShows,
        walkIns,
        cancellations,
        deskCashPaise: desk.cashPaise,
        deskUpiPaise: desk.upiPaise,
        deskCardPaise: desk.cardPaise,
        appRevenuePaise: app ? (app._sum.totalAmountPaise ?? 0) - (app._sum.refundAmountPaise ?? 0) : null,
      },
      openItems: { inHouse, overdue, formCPending },
    };
  }

  async dayClosePreview(propertyId: string, date: string | undefined, user: AuthUser) {
    const day = date ?? businessDateOf(new Date());
    const property = await this.repo.propertyOrThrow(propertyId);
    const seeRevenue = await this.repo.canSeeRevenue(user, property);
    const existing = await this.prisma.dayClose.findUnique({
      where: { propertyId_businessDate: { propertyId, businessDate: day } },
    });
    const { totals, openItems } = await this.dayTotals(propertyId, day, seeRevenue);
    return {
      date: day,
      closed: !!existing,
      closedBy: existing?.closedByName ?? null,
      closedAt: existing?.createdAt ?? null,
      totals,
      openItems,
    };
  }

  async closeDay(propertyId: string, date: string | undefined, user: AuthUser) {
    const now = new Date();
    const today = businessDateOf(now);
    const day = date ?? today;
    const dayErr = dayCloseDateError(day, now);
    if (dayErr) throw new BadRequestException(dayErr);
    const actor = await this.repo.actor(user);
    const property = await this.repo.propertyOrThrow(propertyId);
    const existing = await this.prisma.dayClose.findUnique({
      where: { propertyId_businessDate: { propertyId, businessDate: day } },
    });
    if (existing) throw new ConflictException('This day is already closed.');
    // The stored report always has revenue (it is the owner's report).
    const summary = await this.dayTotals(propertyId, day, true);
    let row: DayClose;
    try {
      row = await this.prisma.dayClose.create({
        data: {
          propertyId,
          businessDate: day,
          closedByUserId: actor.id,
          closedByName: actor.name,
          summary: summary as unknown as Prisma.InputJsonValue,
        },
      });
    } catch (err) {
      if ((err as { code?: string }).code === 'P2002') throw new ConflictException('This day is already closed.');
      throw err;
    }
    // TODO(notifications): email the day report to the owner when
    // property.dailyReportEmail is on (prototype: "report emailed to the owner").
    const seeRevenue = await this.repo.canSeeRevenue(user, property);
    return {
      date: day,
      closed: true,
      closedBy: row.closedByName,
      closedAt: row.createdAt,
      totals: { ...summary.totals, appRevenuePaise: seeRevenue ? summary.totals.appRevenuePaise : null },
      openItems: summary.openItems,
    };
  }

  // -------------------------------------------------------------------------
  // Guest register
  // -------------------------------------------------------------------------

  async guestRegister(propertyId: string, from?: string, to?: string) {
    const range = registerRange(from, to, new Date());
    if ('error' in range) throw new BadRequestException(range.error);
    const rows = await this.prisma.booking.findMany({
      where: { propertyId, checkedInAt: { gte: range.start, lt: range.end } },
      orderBy: { checkedInAt: 'asc' },
      take: 5000,
    });
    return rows.map((b) => ({
        bookingId: b.id,
        bookingRef: b.bookingRef,
        guestName: b.guestName,
        guestPhone: b.guestPhone,
        roomNumber: b.roomNumber,
        checkedInAt: b.checkedInAt,
        checkedOutAt: b.checkedOutAt,
        guestIdType: b.guestIdType,
        guestIdMasked: maskGuestId(this.repo.decryptLast4(b.guestIdLast4Encrypted)),
        nationality: b.nationality,
        formCStatus: b.formCStatus,
        formCRef: b.formCRef,
        source: b.source,
        guestCount: b.guestCount,
      }));
  }

  // -------------------------------------------------------------------------
  // Owner bookings list / detail / dashboard
  // -------------------------------------------------------------------------

  async listBookings(propertyId: string, query: OwnerBookingsQueryDto, user: AuthUser) {
    const where: Prisma.BookingWhereInput = { propertyId };
    if (query.status) where.status = query.status;
    if (query.source) where.source = query.source;
    if (query.date) {
      try {
        const { start, end } = istDayBounds(query.date);
        where.checkInAt = { gte: start, lt: end };
      } catch {
        throw new BadRequestException('Dates must be in YYYY-MM-DD format.');
      }
    }
    const terms = parseSearch(query.q);
    if (terms) {
      const or: Prisma.BookingWhereInput[] = [
        { bookingRef: { contains: terms.text, mode: 'insensitive' } },
        { guestName: { contains: terms.text, mode: 'insensitive' } },
      ];
      if (terms.digits.length >= 4) or.push({ guestPhone: { contains: terms.digits } });
      where.OR = or;
    }
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    const [items, total] = await this.prisma.$transaction([
      this.prisma.booking.findMany({ where, orderBy: { checkInAt: 'desc' }, skip: (page - 1) * limit, take: limit }),
      this.prisma.booking.count({ where }),
    ]);
    const names = await this.repo.typeNames(propertyId);
    const { viewer } = await this.viewerFor(propertyId, user);
    return { items: await this.rows(items, viewer, names, new Date()), total, page, limit };
  }

  async bookingDetail(propertyId: string, bookingId: string, user: AuthUser) {
    const b = await this.repo.bookingOrThrow(propertyId, bookingId);
    const [notes, activity, extensions, deskPayments, rt, reinstated, { viewer }] = await Promise.all([
      this.prisma.bookingNote.findMany({ where: { bookingId: b.id, propertyId }, orderBy: { createdAt: 'asc' } }),
      this.prisma.bookingActivity.findMany({ where: { bookingId: b.id, propertyId }, orderBy: { createdAt: 'asc' } }),
      this.prisma.bookingExtension.findMany({ where: { bookingId: b.id }, orderBy: { createdAt: 'asc' } }),
      this.prisma.deskPayment.findMany({ where: { bookingId: b.id, propertyId }, orderBy: { createdAt: 'asc' } }),
      this.prisma.roomType.findFirst({ where: { id: b.roomTypeId, propertyId }, select: { type: true } }),
      this.repo.wasReinstated(b.id),
      this.viewerFor(propertyId, user),
    ]);
    const names = new Map([[b.roomTypeId, rt ? roomTypeName(rt.type) : '']]);
    const [row] = await this.rows([b], viewer, names, new Date(), reinstated ? new Set([b.id]) : new Set(), true);
    return {
      ...row,
      notes,
      activity,
      extensions: extensions.map((e) => ({
        id: e.id,
        oldCheckOutAt: e.oldCheckOutAt,
        newCheckOutAt: e.newCheckOutAt,
        hoursAdded: e.hoursAdded,
        amountPaise: e.amountPaise,
        gstPaise: e.gstPaise,
        actor: e.actor,
        reason: e.reason,
        createdAt: e.createdAt,
      })),
      deskPayments,
      flags: { isFlagged: row.isFlagged, flagType: row.flagType, flagNotes: row.flagNotes },
    };
  }

  async dashboard(propertyId: string, user: AuthUser) {
    const { viewer } = await this.viewerFor(propertyId, user);
    const seeRevenue = viewer.seeRevenue;
    const now = new Date();
    const { start: todayStart, end: todayEnd } = istDayBounds(istDateString(now));
    const weekAgo = new Date(now.getTime() - 7 * 24 * HOUR_MS);
    const [total, today, upcoming, completed, inHouse, walkInsToday, revenue, recent] = await Promise.all([
      this.prisma.booking.count({ where: { propertyId } }),
      this.prisma.booking.count({ where: { propertyId, checkInAt: { gte: todayStart, lt: todayEnd }, status: { in: EARNING } } }),
      this.prisma.booking.count({ where: { propertyId, checkInAt: { gt: now }, status: BookingStatus.confirmed } }),
      this.prisma.booking.count({ where: { propertyId, status: BookingStatus.completed } }),
      this.prisma.booking.count({ where: { propertyId, status: BookingStatus.checked_in } }),
      this.prisma.booking.count({ where: { propertyId, source: BookingSource.walk_in, createdAt: { gte: todayStart, lt: todayEnd } } }),
      seeRevenue
        ? this.prisma.booking.aggregate({
            _sum: { totalAmountPaise: true },
            where: { propertyId, status: { in: EARNING }, createdAt: { gte: weekAgo } },
          })
        : Promise.resolve(null),
      this.prisma.booking.findMany({ where: { propertyId }, orderBy: { createdAt: 'desc' }, take: 5 }),
    ]);
    const names = await this.repo.typeNames(propertyId);
    return {
      total,
      today,
      upcoming,
      completed,
      inHouse,
      walkInsToday,
      canSeeRevenue: seeRevenue,
      revenuePaise: revenue ? revenue._sum.totalAmountPaise ?? 0 : null,
      recent: await this.rows(recent, viewer, names, now),
    };
  }
}
