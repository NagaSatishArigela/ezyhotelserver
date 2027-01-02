import { PropertyAccessService } from '../auth/property-access.service';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  Booking,
  BookingPolicy,
  BookingStatus,
  BookingType,
  GlobalRole,
  Prisma,
  Property,
  PropertyStatus,
  RoomType,
} from '@prisma/client';
import { DOMAIN_EVENTS } from '../../common/events/domain-events';
import { TypedEventEmitter } from '../../common/events/typed-event-emitter.service';
import { istDateString, istDayBounds, isOnHalfHour, isWithinIstWindow } from '../../common/time/ist';
import { PrismaService } from '../database/prisma.service';
import { LedgerService } from '../finance/ledger.service';
import { postOnlineRefund } from '../finance/refund-legs';
import {
  StayLimits,
  StayPolicy,
  availabilitySlots,
  slotsHorizon,
  stayLengthProblem,
  stayLimits,
} from './availability-slots';
import {
  BUSY_TRY_AGAIN_MESSAGE,
  BookingConflictError,
  BookingsRepository,
  RoomTypeNotOnSaleError,
  SHORT_HOLD_HOURS,
  SHORT_NO_SHOW_HOURS,
  SlotUnavailableError,
  TransactionBusyError,
  blockedIntervals,
} from './bookings.repository';
import { peakConcurrent, sellableRooms } from './capacity';
import { CancelBookingDto } from './dto/cancel-booking.dto';
import { CheckInDto } from './dto/check-in.dto';
import { CreateBookingDto } from './dto/create-booking.dto';
import {
  BookingOwner,
  GuestTokenOwner,
  guestAccessTokenMatches,
  hashGuestAccessToken,
  newGuestAccessToken,
  ownsBooking,
} from './booking-owner';
import { ownGuestView } from './booking-views';
import { HOURS_PER_DAY, PricingError, Quote } from './pricing/pricing';
import { bookingTaxColumns } from '../finance/booking-tax-columns';
import { bookingTaxes } from '../finance/gst-rules';
import { GuestQuote, PreviewInput, PreviewResult, PublicQuote, previewPrices, withoutCommission } from './pricing/pricing-preview';
import { PricingConfig, PricingService } from './pricing/pricing.service';

const CHECK_IN_EARLY_WINDOW_MINUTES = 15;
const NO_SHOW_GRACE_SHORT_MINUTES = 15; // stays under 3 h (plan §1 default)
const NO_SHOW_GRACE_MINUTES = 30;
const PAYMENT_TIMEOUT_MINUTES = 30; // stays of 24 h or more; shorter use shortStayHoldMinutes
export const DEFAULT_MIN_BOOKING_HOURS = 3;
/** The desk handles overdue guests; the job only closes stays forgotten this long. */
const AUTO_CHECKOUT_AFTER_HOURS = 12;
// A booking's check-in must be roughly "now or later" (a small grace absorbs
// client/server clock skew and in-flight requests) and no further out than a
// sane horizon — reject stale dates (yesterday) and absurd ones (year 2100).
const BOOKING_PAST_GRACE_MINUTES = 10;
const BOOKING_HORIZON_DAYS = 90;
const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;

export const DESK_CHECK_IN_MESSAGE = 'Check-in happens at the hotel desk. Show your booking QR code at the front desk.';
export const DESK_CHECK_OUT_MESSAGE = 'Check-out happens at the hotel desk.';

/** Caller of a desk action on the legacy guest routes. */
export type DeskUser = { id: string; globalRole: GlobalRole };

/** 409 when a room type is full for the asked window (also when two guests race for the last room). */
export const ROOM_TYPE_FULL_MESSAGE = 'No rooms of this type are free at that time. Please pick another time.';
/** @deprecated Same text as ROOM_TYPE_FULL_MESSAGE (kept for old imports). */
export const JUST_BOOKED_MESSAGE = ROOM_TYPE_FULL_MESSAGE;
const NOT_ON_SALE_MESSAGE = 'No rooms of this type can be booked right now. Please choose another room.';

/** Minutes after check-in before a confirmed booking becomes a no-show. */
export function noShowGraceMinutes(durationHours: number): number {
  return durationHours < SHORT_NO_SHOW_HOURS ? NO_SHOW_GRACE_SHORT_MINUTES : NO_SHOW_GRACE_MINUTES;
}

/** Hotel minimum stay: the property's choice (1, 2 or 3; empty = 3), never below the platform floor. */
export function hotelMinHours(property: Pick<Property, 'minBookingHours'>, platformFloor: number): number {
  return Math.max(property.minBookingHours ?? DEFAULT_MIN_BOOKING_HOURS, platformFloor, 1);
}

// Shared with AdminBookingsService (admin-initiated cancellation, M5 spec §3.5).
// Under 24 h: full refund ≥ 2 h before check-in, else none. 24 h or more:
// full ≥ 24 h before, else 50 %. Based on the stay length, not the label.
export function calculateBookingRefund(booking: Booking): number {
  const hoursUntilCheckIn = (booking.checkInAt.getTime() - Date.now()) / HOUR_MS;

  if (booking.durationHours < HOURS_PER_DAY) {
    return hoursUntilCheckIn >= 2 ? booking.totalAmountPaise : 0;
  }

  return hoursUntilCheckIn >= 24 ? booking.totalAmountPaise : Math.floor(booking.totalAmountPaise / 2);
}

export type LengthBucket = '<3h' | '3–6h' | '6–12h' | '12–24h' | 'multi-day';

/** Length-mix buckets in display order. */
export const LENGTH_BUCKETS: LengthBucket[] = ['<3h', '3–6h', '6–12h', '12–24h', 'multi-day'];

/** Length-mix bucket for analytics (24 h exactly counts as 12–24h). */
export function lengthBucket(hours: number): LengthBucket {
  if (hours < 3) return '<3h';
  if (hours < 6) return '3–6h';
  if (hours < 12) return '6–12h';
  if (hours <= 24) return '12–24h';
  return 'multi-day';
}

export type PublicQuoteView = GuestQuote<PublicQuote> & {
  minHours: number;
  maxHours: number;
  /** Festival price rule that set this price, if any (by check-in date). */
  festival: { name: string } | null;
  /** The same stay at normal prices, when a festival price applies. */
  normalTotalPaise: number | null;
};

@Injectable()
export class BookingsService {
  constructor(
    private readonly access: PropertyAccessService,
    private readonly repo: BookingsRepository,
    private readonly events: TypedEventEmitter,
    private readonly pricing: PricingService,
    private readonly prisma: PrismaService,
    private readonly ledger: LedgerService,
  ) {}

  /**
   * Legacy availability (GET /properties/:id/availability), public. Only for
   * approved, active properties, and only counts (security review L9): rooms
   * free in each IST hour of the day — never the booked intervals, which
   * revealed when other guests arrive and leave.
   */
  async getAvailability(propertyId: string, roomTypeId: string, date: string) {
    const property = await this.repo.findProperty(propertyId);
    if (!property || property.status !== PropertyStatus.approved || !property.isActive) {
      throw new NotFoundException('Property not found');
    }
    const roomType = await this.repo.findRoomType(roomTypeId);
    if (!roomType || roomType.propertyId !== propertyId) {
      throw new NotFoundException('Room type not found for this property');
    }

    const { start, end } = this.istBoundsOrThrow(date);
    const intervals = await blockedIntervals(this.prisma, roomTypeId, start, end);
    const sellable = sellableRooms(roomType);
    const hours: Array<{ at: string; free: number }> = [];
    for (let t = start.getTime(); t < end.getTime(); t += HOUR_MS) {
      const s = new Date(t);
      const e = new Date(t + HOUR_MS);
      hours.push({ at: s.toISOString(), free: Math.max(0, sellable - peakConcurrent(intervals, s, e)) });
    }

    return {
      roomTypeId,
      date,
      totalRooms: roomType.count,
      sellableRooms: sellable,
      /** Rooms free in each IST hour [at, at + 1 h) — the lowest count during that hour. */
      hours,
    };
  }

  // ─── Pricing preview / public quote / public availability (M11) ──────────

  /** POST /pricing/preview — owner price editor, before saving. */
  async previewPricing(
    input: PreviewInput,
    user?: { id: string; globalRole: GlobalRole },
  ): Promise<PreviewResult | (Omit<PreviewResult, 'quotes'> & { quotes: GuestQuote<PublicQuote>[] })> {
    const cfg = await this.pricing.getConfig();
    const result = previewPrices(input, cfg, cfg.commissionPct);
    if (!user || (await this.seesCommission(user))) return result;
    return { ...result, quotes: result.quotes.map((q) => withoutCommission(q)) };
  }

  /**
   * Commission is between a hotel and EzyHotels: its owners and applicants,
   * and EzyHotels admins, see it; guests, managers and staff don't.
   */
  private async seesCommission(user: { id: string; globalRole: GlobalRole }): Promise<boolean> {
    if (user.globalRole === GlobalRole.SUPER_ADMIN || user.globalRole === GlobalRole.ADMIN) return true;
    const [owns, ownerRole] = await Promise.all([
      this.prisma.property.count({ where: { ownerId: user.id } }),
      this.prisma.userPropertyRole.count({ where: { userId: user.id, role: 'OWNER' } }),
    ]);
    return owns + ownerRole > 0;
  }

  /**
   * GET /pricing/commission — what the platform keeps on app bookings: the
   * hotel's own rate when the super admin set one, otherwise the default.
   */
  async commissionFor(
    user: { id: string; globalRole: GlobalRole },
    propertyId?: string,
  ): Promise<{ commissionPct: number; defaultPct: number; isHotelRate: boolean; walkInCommissionPct: number }> {
    const cfg = await this.pricing.getConfig();
    let hotelCfg = cfg;
    if (propertyId) {
      const { property, membership } = await this.access.context(user.id, propertyId);
      const admin = user.globalRole === GlobalRole.SUPER_ADMIN || user.globalRole === GlobalRole.ADMIN;
      if (!property) throw new NotFoundException('Property not found');
      // Owners, applicants and EzyHotels staff only; managers and staff don't see commission.
      if (!admin && property.ownerId !== user.id && membership?.role !== 'OWNER') {
        throw new ForbiddenException('Only the hotel owner can see its commission');
      }
      hotelCfg = this.pricing.forProperty(cfg, property);
    } else if (!(await this.seesCommission(user))) {
      throw new ForbiddenException('Only hotel owners can see the commission rate');
    }
    return {
      commissionPct: hotelCfg.commissionPct,
      defaultPct: cfg.commissionPct,
      isHotelRate: !!hotelCfg.hotelCommission,
      walkInCommissionPct: cfg.walkInCommissionPct,
    };
  }

  /** POST /public/properties/:propertyId/quote */
  async getPublicQuote(propertyId: string, roomTypeId: string, hours: number, checkInAt?: string): Promise<PublicQuoteView> {
    const { property, roomType } = await this.findBookable(propertyId, roomTypeId);
    const cfg = await this.pricing.configFor(property);
    const limits = this.limitsFor(property, roomType, cfg);
    const problem = stayLengthProblem(hours, limits);
    if (problem) throw new BadRequestException(problem);
    // Festival prices go by the check-in date; without one, today's prices.
    const at = checkInAt ? new Date(checkInAt) : new Date();
    if (Number.isNaN(at.getTime())) throw new BadRequestException('Invalid checkInAt');
    const priced = await this.pricing.roomOn(roomType, at, cfg);
    const q = this.quoteOrThrow(cfg, priced.room, hours);
    const normal = priced.rule ? this.quoteOrThrow(cfg, roomType, hours) : null;
    return {
      ...withoutCommission(q),
      minHours: limits.minHours,
      maxHours: limits.maxHours,
      festival: priced.rule ? { name: priced.rule.name } : null,
      normalTotalPaise: normal ? normal.totalPaise : null,
    };
  }

  /** GET /public/properties/:propertyId/availability — longest stay per 30-min start time. */
  async getPublicAvailability(propertyId: string, roomTypeId: string, date: string) {
    const { property, roomType } = await this.findBookable(propertyId, roomTypeId);
    this.istBoundsOrThrow(date);
    const cfg = await this.pricing.getConfig();
    const limits = this.limitsFor(property, roomType, cfg);
    const buffer = property.cleaningBufferMinutes;
    const horizon = slotsHorizon(date, limits.maxHours, buffer);
    const intervals = await blockedIntervals(this.prisma, roomType.id, horizon.from, horizon.to);
    // Every start time on one IST date shares that date's festival price.
    const priced = await this.pricing.roomOn(roomType, new Date(`${date}T12:00:00+05:30`), cfg);
    const slots = availabilitySlots({
      date,
      now: new Date(),
      room: priced.room,
      sellable: sellableRooms(roomType),
      intervals,
      bufferMinutes: buffer,
      limits,
      checkinFrom: property.checkinFrom,
      checkinTo: property.checkinTo,
      nightDesk: property.nightDesk,
    });
    return {
      date,
      roomTypeId,
      minHours: limits.minHours,
      maxHours: limits.maxHours,
      festival: priced.rule ? { name: priced.rule.name } : null,
      slots,
    };
  }

  // ─── App booking ──────────────────────────────────────────────────────────

  /**
   * Website guest checkout with no account: the booking has no guestId and
   * keeps only the hash of a new private token, which is returned once.
   * Whoever holds the token can open, pay for (and later manage) this one
   * booking; it cannot be guessed from the booking id or reference.
   */
  async createGuestBooking(dto: CreateBookingDto): Promise<{ booking: Booking; accessToken: string }> {
    const accessToken = newGuestAccessToken();
    const booking = await this.createBooking(null, dto, { guestAccessTokenHash: hashGuestAccessToken(accessToken) });
    return { booking, accessToken };
  }

  /**
   * Checks a website guest's booking token. Wrong id, wrong token, a booking
   * made another way and a missing token all read the same: 404.
   */
  async guestTokenOwner(bookingId: string, token: string | undefined): Promise<GuestTokenOwner> {
    const booking = token ? await this.repo.findById(bookingId) : null;
    if (!booking || !guestAccessTokenMatches(token ?? '', booking.guestAccessTokenHash)) {
      throw new NotFoundException('Booking not found');
    }
    return { kind: 'guest_token', bookingId: booking.id };
  }

  /** The booking a checked token opens. */
  async getGuestTokenBooking(owner: GuestTokenOwner): Promise<Booking> {
    const booking = await this.repo.findById(owner.bookingId);
    if (!booking || !ownsBooking(booking, owner)) throw new NotFoundException('Booking not found');
    return booking;
  }

  /**
   * When an unpaid booking stops holding the room (the same rule as
   * runPaymentTimeouts). Null once it is no longer awaiting payment.
   */
  async holdUntil(booking: Booking): Promise<Date | null> {
    if (booking.status !== BookingStatus.pending_payment) return null;
    const minutes =
      booking.durationHours < SHORT_HOLD_HOURS ? (await this.pricing.getConfig()).shortStayHoldMinutes : PAYMENT_TIMEOUT_MINUTES;
    return new Date(booking.createdAt.getTime() + minutes * MINUTE_MS);
  }

  async createBooking(
    guestId: string | null,
    dto: CreateBookingDto,
    guestAccess: { guestAccessTokenHash: string } | null = null,
  ): Promise<Booking> {
    const property = await this.repo.findProperty(dto.propertyId);
    if (!property || property.status !== PropertyStatus.approved || !property.isActive) {
      throw new NotFoundException('Property not found');
    }

    const roomType = await this.repo.findRoomType(dto.roomTypeId);
    if (!roomType || roomType.propertyId !== dto.propertyId) {
      throw new NotFoundException('Room type not found for this property');
    }

    if (!property.bookingPolicy) {
      throw new BadRequestException('This property has not configured a booking policy.');
    }

    const cfg = await this.pricing.configFor(property);
    const minHours = hotelMinHours(property, cfg.minBookingHours);
    const durationHours = this.resolveDurationHours(dto, minHours);
    this.assertBookingTypeAllowed(durationHours, property.bookingPolicy);

    const checkInAt = new Date(dto.checkInAt);
    if (Number.isNaN(checkInAt.getTime())) {
      throw new BadRequestException('Invalid checkInAt');
    }

    const nowMs = Date.now();
    if (checkInAt.getTime() < nowMs - BOOKING_PAST_GRACE_MINUTES * MINUTE_MS) {
      throw new BadRequestException('checkInAt cannot be in the past.');
    }
    if (checkInAt.getTime() > nowMs + BOOKING_HORIZON_DAYS * 24 * HOUR_MS) {
      throw new BadRequestException(`checkInAt cannot be more than ${BOOKING_HORIZON_DAYS} days in the future.`);
    }
    if (!isOnHalfHour(checkInAt)) {
      throw new BadRequestException('Check-in must start on the hour or half hour.');
    }
    if (!property.nightDesk && !isWithinIstWindow(checkInAt, property.checkinFrom, property.checkinTo)) {
      throw new BadRequestException(
        `This property accepts check-in between ${property.checkinFrom} and ${property.checkinTo} (IST).`,
      );
    }

    if (durationHours < minHours) {
      throw new BadRequestException(`Minimum booking duration is ${minHours} hours.`);
    }
    const maxHours = cfg.maxStayDays * HOURS_PER_DAY;
    if (durationHours > maxHours) {
      throw new BadRequestException(`The longest stay is ${cfg.maxStayDays} days (${maxHours} hours).`);
    }

    if (roomType.maxOccupancy != null && dto.guestCount > roomType.maxOccupancy) {
      throw new BadRequestException(`Maximum occupancy for this room is ${roomType.maxOccupancy} guests.`);
    }

    // Per-hour price with the full-day cap; GST by slab; commission from
    // settings. Commission is the platform's cut, DEDUCTED from the owner's
    // payout downstream — the guest is charged base + GST only.
    // Festival prices go by the check-in date. The booking keeps these prices
    // (pricing snapshot) whatever the owner changes later, extensions included.
    const priced = await this.pricing.roomOn(roomType, checkInAt, cfg);
    const q = this.quoteOrThrow(cfg, priced.room, durationHours);
    if (priced.rule) q.snapshot = { ...q.snapshot, priceRule: priced.rule };

    const checkOutAt = new Date(checkInAt.getTime() + durationHours * HOUR_MS);
    const blockedUntil = new Date(checkOutAt.getTime() + property.cleaningBufferMinutes * MINUTE_MS);
    // Fast path only: the room type is re-read inside the room-type lock.
    if (sellableRooms(roomType) <= 0) throw new ConflictException(NOT_ON_SALE_MESSAGE);

    const bookingRef = await this.repo.generateBookingRef();

    let booking: Booking;
    try {
      booking = await this.repo.createWithOverlapCheck(
        {
          bookingRef,
          propertyId: property.id,
          roomTypeId: roomType.id,
          ownerId: property.ownerId,
          guestId,
          guestAccessTokenHash: guestAccess?.guestAccessTokenHash ?? null,
          bookingType: q.label === 'fullday' ? BookingType.fullday : BookingType.hourly,
          checkInAt,
          checkOutAt,
          blockedUntil,
          durationHours,
          fullDays: q.fullDays,
          extraHours: q.extraHours,
          gstRatePct: q.gstRatePct,
          pricingSnapshot: q.snapshot as unknown as Prisma.InputJsonValue,
          guestCount: dto.guestCount,
          guestName: dto.guestName ?? null,
          guestPhone: dto.guestPhone ?? null,
          guestEmail: dto.guestEmail ?? null,
          specialRequests: dto.specialRequests ?? null,
          baseAmountPaise: q.basePaise,
          gstAmountPaise: q.gstPaise,
          platformFeePaise: q.commissionPaise,
          ...bookingTaxColumns(
            bookingTaxes({ source: 'app', hotelGstRegistered: property.gstRegistered, basePaise: q.basePaise, gstPaise: q.gstPaise, commissionPaise: q.commissionPaise }, cfg),
          ),
          totalAmountPaise: q.totalPaise,
        },
        roomType.id,
        checkInAt,
        blockedUntil,
      );
    } catch (err) {
      // Full and lost-the-race read the same to the guest.
      if (err instanceof SlotUnavailableError || err instanceof BookingConflictError) {
        throw new ConflictException(ROOM_TYPE_FULL_MESSAGE);
      }
      if (err instanceof RoomTypeNotOnSaleError) throw new ConflictException(NOT_ON_SALE_MESSAGE);
      if (err instanceof TransactionBusyError) throw new ConflictException(BUSY_TRY_AGAIN_MESSAGE);
      throw err;
    }

    this.events.emit(DOMAIN_EVENTS.BOOKING_CREATED, {
      bookingId: booking.id,
      bookingRef: booking.bookingRef,
      hotelId: booking.propertyId,
      ownerId: booking.ownerId,
      roomId: booking.roomTypeId,
      guestUserId: booking.guestId,
      bookingType: booking.bookingType,
      checkIn: booking.checkInAt.toISOString(),
      checkOut: booking.checkOutAt.toISOString(),
      amountPaise: booking.totalAmountPaise,
    });

    return booking;
  }

  async getBooking(bookingId: string, user: { id: string; globalRole: GlobalRole }): Promise<Booking> {
    const booking = await this.repo.findById(bookingId);
    if (!booking) throw new NotFoundException('Booking not found');

    const isAdmin = user.globalRole === GlobalRole.SUPER_ADMIN || user.globalRole === GlobalRole.ADMIN;
    const isGuest = booking.guestId != null && booking.guestId === user.id;
    if (!isAdmin && !isGuest) {
      // 404, not 403, so a booking id reveals nothing to outsiders.
      await this.access.authorize(user, booking.propertyId, 'view_bookings').catch(() => {
        throw new NotFoundException('Booking not found');
      });
    }
    return booking;
  }

  async listMyBookings(guestId: string, status: BookingStatus | undefined, page: number, limit: number) {
    const [items, total] = await this.repo.findManyByGuest(guestId, status, (page - 1) * limit, limit);
    // Explicit field list (never ID ciphertext, flags, staff ids or ownerId).
    return { items: items.map(ownGuestView), total, page, limit };
  }

  // Owner analytics over a look-back window: daily revenue (IST days), mix by
  // type/status/source/length, hours sold vs sellable. Aggregated in-memory
  // (pilot scale). "Earning" = confirmed, checked in or completed, by the
  // booking's creation time in the window.
  async getOwnerAnalytics(propertyId: string, days: number) {
    const since = new Date(Date.now() - days * 24 * HOUR_MS);
    const [rows, roomTypes] = await Promise.all([
      this.repo.findForAnalytics(propertyId, since),
      this.prisma.roomType.findMany({
        where: { propertyId },
        select: { count: true, outOfOrderCount: true, isPaused: true },
      }),
    ]);

    const earning = new Set<BookingStatus>([
      BookingStatus.confirmed,
      BookingStatus.checked_in,
      BookingStatus.completed,
    ]);
    const revenueByDayMap = new Map<string, number>();
    const byType: Record<string, number> = { hourly: 0, fullday: 0 };
    const byStatus: Record<string, number> = {};
    const bySource: Record<string, number> = { app: 0, walk_in: 0 };
    const lengthCounts: Record<LengthBucket, number> = {
      '<3h': 0,
      '3–6h': 0,
      '6–12h': 0,
      '12–24h': 0,
      'multi-day': 0,
    };
    let revenuePaise = 0;
    let earningCount = 0;
    let earningHours = 0;

    for (const r of rows) {
      byStatus[r.status] = (byStatus[r.status] ?? 0) + 1;
      byType[r.bookingType] = (byType[r.bookingType] ?? 0) + 1;
      bySource[r.source] = (bySource[r.source] ?? 0) + 1;
      if (earning.has(r.status)) {
        revenuePaise += r.totalAmountPaise;
        earningCount += 1;
        earningHours += r.durationHours;
        lengthCounts[lengthBucket(r.durationHours)] += 1;
        const day = istDateString(r.createdAt);
        revenueByDayMap.set(day, (revenueByDayMap.get(day) ?? 0) + r.totalAmountPaise);
      }
    }

    const avgHoursPerStay = earningCount > 0 ? Math.round((earningHours / earningCount) * 10) / 10 : 0;
    // Sellable room-hours in the window: rooms on sale now × hours in the window.
    const sellableRoomsNow = roomTypes.reduce((n, rt) => n + sellableRooms(rt), 0);
    const roomHoursSellable = sellableRoomsNow * days * 24;

    return {
      days,
      totals: {
        bookings: rows.length,
        revenuePaise,
        avgBookingValuePaise: earningCount > 0 ? Math.round(revenuePaise / earningCount) : 0,
        avgHoursPerStay,
        /** @deprecated same as avgHoursPerStay (kept for older portal builds). */
        avgHours: avgHoursPerStay,
        roomHoursSold: earningHours,
        roomHoursSellable,
      },
      byType,
      byStatus,
      bySource,
      lengthMix: LENGTH_BUCKETS.map((bucket) => ({ bucket, count: lengthCounts[bucket] })),
      revenueByDay: [...revenueByDayMap.entries()].map(([date, paise]) => ({ date, revenuePaise: paise })),
    };
  }

  /**
   * Legacy check-in by QR (POST /bookings/:id/check-in). M11: check-in happens
   * at the hotel desk, so only the property's OWNER/MANAGER/STAFF or an admin
   * may use it; the guest who holds the QR gets 403 (they show it at the desk).
   * The portal uses POST /owner/properties/:pid/bookings/:id/check-in, which
   * also records the room number and guest ID.
   */
  async checkIn(bookingId: string, dto: CheckInDto, user: DeskUser): Promise<Booking> {
    const booking = await this.bookingForDeskAction(bookingId, user, DESK_CHECK_IN_MESSAGE);
    if (booking.status !== BookingStatus.confirmed) {
      throw new ConflictException('This booking cannot be checked in.');
    }
    if (!booking.qrCode) {
      throw new ConflictException('This QR code has already been used.');
    }
    if (booking.qrCode !== dto.qrCode) {
      throw new ConflictException('Invalid QR code.');
    }

    const now = new Date();
    const earliest = new Date(booking.checkInAt.getTime() - CHECK_IN_EARLY_WINDOW_MINUTES * MINUTE_MS);
    const latest = new Date(booking.checkInAt.getTime() + noShowGraceMinutes(booking.durationHours) * MINUTE_MS);
    if (now < earliest || now > latest) {
      throw new ConflictException('Check-in window has closed for this booking.');
    }

    const updated = await this.repo.updateIfStatus(booking.id, [BookingStatus.confirmed], {
      status: BookingStatus.checked_in,
      checkedInAt: now,
      checkedInByUserId: user.id,
      qrCode: null,
    });
    if (!updated) {
      throw new ConflictException('This booking was just updated by another request. Please refresh and try again.');
    }

    this.events.emit(DOMAIN_EVENTS.BOOKING_CHECKED_IN, {
      bookingId: updated.id,
      bookingRef: updated.bookingRef,
      hotelId: updated.propertyId,
      ownerId: updated.ownerId,
      roomId: updated.roomTypeId,
      guestUserId: updated.guestId,
      at: now.toISOString(),
    });

    return updated;
  }

  /** Legacy check-out (POST /bookings/:id/check-out): property staff or admin only, like checkIn. */
  async checkOut(bookingId: string, user: DeskUser): Promise<Booking> {
    const booking = await this.bookingForDeskAction(bookingId, user, DESK_CHECK_OUT_MESSAGE);
    if (booking.status !== BookingStatus.checked_in) {
      throw new ConflictException('This booking has not been checked in yet.');
    }

    const now = new Date();
    const updated = await this.repo.updateIfStatus(booking.id, [BookingStatus.checked_in], {
      status: BookingStatus.completed,
      checkedOutAt: now,
      checkedOutByUserId: user.id,
      // Keep the cleaning buffer from the actual check-out time (as the desk does).
      blockedUntil: new Date(now.getTime() + Math.max(0, booking.blockedUntil.getTime() - booking.checkOutAt.getTime())),
    });
    if (!updated) {
      throw new ConflictException('This booking was just updated by another request. Please refresh and try again.');
    }

    this.events.emit(DOMAIN_EVENTS.BOOKING_CHECKED_OUT, {
      bookingId: updated.id,
      bookingRef: updated.bookingRef,
      hotelId: updated.propertyId,
      ownerId: updated.ownerId,
      roomId: updated.roomTypeId,
      guestUserId: updated.guestId,
      at: now.toISOString(),
    });

    return updated;
  }

  /**
   * What cancelling now would give back, by the same rule cancel() uses, so
   * the guest sees the exact amount before they confirm.
   */
  async cancelPreview(
    bookingId: string,
    owner: BookingOwner,
  ): Promise<{ canCancel: boolean; refundAmountPaise: number; totalAmountPaise: number }> {
    const booking = await this.getOwnedByGuest(bookingId, owner);
    const canCancel = booking.status === BookingStatus.confirmed;
    return {
      canCancel,
      refundAmountPaise: canCancel ? calculateBookingRefund(booking) : 0,
      totalAmountPaise: booking.totalAmountPaise,
    };
  }

  async cancel(bookingId: string, owner: BookingOwner, dto: CancelBookingDto): Promise<Booking> {
    const booking = await this.getOwnedByGuest(bookingId, owner);
    if (booking.status !== BookingStatus.confirmed) {
      throw new ConflictException('This booking can no longer be cancelled.');
    }

    const refundAmountPaise = calculateBookingRefund(booking);
    const now = new Date();
    const updated = await this.repo.updateIfStatus(
      booking.id,
      [BookingStatus.confirmed],
      {
        status: BookingStatus.cancelled,
        cancelledAt: now,
        cancelledBy: 'guest',
        cancelReason: dto.reason ?? null,
        refundAmountPaise,
      },
      // Refund legs (memo refund_due) in the same transaction as the cancel.
      async (tx) => this.postRefund(tx, booking, refundAmountPaise, now),
    );
    if (!updated) {
      throw new ConflictException('This booking can no longer be cancelled.');
    }

    this.events.emit(DOMAIN_EVENTS.BOOKING_CANCELLED, {
      bookingId: updated.id,
      bookingRef: updated.bookingRef,
      hotelId: updated.propertyId,
      ownerId: updated.ownerId,
      guestUserId: updated.guestId,
      reason: dto.reason ?? 'guest_cancelled',
      refundAmountPaise,
    });
    if (refundAmountPaise > 0) {
      this.events.emit(DOMAIN_EVENTS.BOOKING_REFUNDED, {
        bookingId: updated.id,
        bookingRef: updated.bookingRef,
        hotelId: updated.propertyId,
        ownerId: updated.ownerId,
        guestUserId: updated.guestId,
        amountPaise: refundAmountPaise,
        isPartial: refundAmountPaise < updated.totalAmountPaise,
        reason: dto.reason ?? 'Cancelled by the guest',
        refundedBy: 'the guest (cancellation policy)',
        notifyGuest: false,
      });
    }

    return updated;
  }

  /** Refund legs for an online payment (no-op for 0, unpaid or walk-in bookings). */
  private postRefund(tx: Prisma.TransactionClient, booking: Booking, refundPaise: number, at: Date): Promise<void> {
    return postOnlineRefund(this.ledger, tx, booking, refundPaise, at);
  }

  // --- Scheduled lifecycle jobs (M3 spec §5, M11 timings) ---

  /**
   * Safety net only: the desk checks guests out and handles overdue stays
   * (15-min grace, then the desk offers extra hours; never auto-charged). A
   * checked_in stay is closed here only once it is 12 hours past check-out.
   */
  async runAutoCheckout(now: Date = new Date()): Promise<number> {
    const cutoff = new Date(now.getTime() - AUTO_CHECKOUT_AFTER_HOURS * HOUR_MS);
    const due = await this.repo.findCheckedInPastCheckout(cutoff);
    let processed = 0;
    for (const booking of due) {
      // updateIfStatus guards against a concurrent desk check-out/cancel
      // racing this job (M3 spec §8: whichever commits first wins).
      const updated = await this.repo.updateIfStatus(booking.id, [BookingStatus.checked_in], {
        status: BookingStatus.completed,
        checkedOutAt: booking.checkOutAt,
      });
      if (!updated) continue;
      processed += 1;
      this.events.emit(DOMAIN_EVENTS.BOOKING_CHECKED_OUT, {
        bookingId: updated.id,
        bookingRef: updated.bookingRef,
        hotelId: updated.propertyId,
        ownerId: updated.ownerId,
        roomId: updated.roomTypeId,
        guestUserId: updated.guestId,
        at: updated.checkOutAt.toISOString(),
      });
    }
    return processed;
  }

  /** No-show after 15 min for stays under 3 h, 30 min otherwise. */
  async runNoShowDetection(now: Date = new Date()): Promise<number> {
    const shortDeadline = new Date(now.getTime() - NO_SHOW_GRACE_SHORT_MINUTES * MINUTE_MS);
    const longDeadline = new Date(now.getTime() - NO_SHOW_GRACE_MINUTES * MINUTE_MS);
    const due = await this.repo.findConfirmedPastNoShowGrace(shortDeadline, longDeadline);
    let processed = 0;
    for (const booking of due) {
      const updated = await this.repo.updateIfStatus(booking.id, [BookingStatus.confirmed], {
        status: BookingStatus.no_show,
        noShowAt: now,
      });
      if (!updated) continue;
      processed += 1;
      this.events.emit(DOMAIN_EVENTS.BOOKING_NO_SHOW, {
        bookingId: updated.id,
        bookingRef: updated.bookingRef,
        hotelId: updated.propertyId,
        ownerId: updated.ownerId,
        guestUserId: updated.guestId,
        reason: `Guest did not check in within the ${noShowGraceMinutes(updated.durationHours)}-minute grace period.`,
      });
    }
    return processed;
  }

  /** Unpaid app bookings hold the room 10 min (shortStayHoldMinutes) under 24 h, 30 min otherwise. */
  async runPaymentTimeouts(now: Date = new Date()): Promise<number> {
    const cfg = await this.pricing.getConfig();
    const shortCutoff = new Date(now.getTime() - cfg.shortStayHoldMinutes * MINUTE_MS);
    const longCutoff = new Date(now.getTime() - PAYMENT_TIMEOUT_MINUTES * MINUTE_MS);
    const due = await this.repo.findPendingPaymentTimedOut(shortCutoff, longCutoff);
    let processed = 0;
    for (const booking of due) {
      const updated = await this.repo.updateIfStatus(booking.id, [BookingStatus.pending_payment], {
        status: BookingStatus.cancelled,
        cancelledAt: now,
        cancelledBy: 'system',
        cancelReason: 'payment_timeout',
        refundAmountPaise: 0,
      });
      if (!updated) continue;
      processed += 1;
      this.events.emit(DOMAIN_EVENTS.BOOKING_CANCELLED, {
        bookingId: updated.id,
        bookingRef: updated.bookingRef,
        hotelId: updated.propertyId,
        ownerId: updated.ownerId,
        guestUserId: updated.guestId,
        reason: 'payment_timeout',
        refundAmountPaise: 0,
      });
    }
    return processed;
  }

  // ─── helpers ──────────────────────────────────────────────────────────────

  /**
   * Stay length in whole hours. `bookingType` is only a label now: a legacy
   * `fullday` request without hours (or with fewer than 24, which old clients
   * sent and the server ignored) books 24 h; no hours otherwise means the
   * hotel minimum.
   */
  private resolveDurationHours(dto: CreateBookingDto, minHours: number): number {
    if (dto.bookingType === BookingType.fullday && (dto.durationHours == null || dto.durationHours < HOURS_PER_DAY)) {
      return HOURS_PER_DAY;
    }
    return dto.durationHours ?? minHours;
  }

  /**
   * Booking policy by stay length: `hourly` → stays under 24 h only;
   * `fullday` → whole days (24, 48, …) only; `both` → any length.
   */
  private assertBookingTypeAllowed(durationHours: number, policy: BookingPolicy): void {
    if (policy === BookingPolicy.both) return;
    if (policy === BookingPolicy.hourly && durationHours >= HOURS_PER_DAY) {
      throw new BadRequestException('This property only accepts hourly bookings (stays shorter than 24 hours).');
    }
    if (policy === BookingPolicy.fullday && durationHours % HOURS_PER_DAY !== 0) {
      throw new BadRequestException('This property only accepts fullday bookings (24, 48, 72… hours).');
    }
  }

  private limitsFor(property: Property, roomType: RoomType, cfg: PricingConfig): StayLimits {
    const policy = (property.bookingPolicy ?? BookingPolicy.both) as StayPolicy;
    return stayLimits(roomType, policy, hotelMinHours(property, cfg.minBookingHours), cfg.maxStayDays);
  }

  private quoteOrThrow(cfg: PricingConfig, roomType: RoomType, hours: number): Quote {
    try {
      return this.pricing.quoteWith(cfg, roomType, hours);
    } catch (err) {
      if (err instanceof PricingError) throw new BadRequestException(err.message);
      throw err;
    }
  }

  private async findBookable(
    propertyId: string,
    roomTypeId: string,
  ): Promise<{ property: Property; roomType: RoomType }> {
    const property = await this.repo.findProperty(propertyId);
    if (!property || property.status !== PropertyStatus.approved || !property.isActive) {
      throw new NotFoundException('Property not found');
    }
    const roomType = await this.repo.findRoomType(roomTypeId);
    if (!roomType || roomType.propertyId !== propertyId) {
      throw new NotFoundException('Room type not found for this property');
    }
    return { property, roomType };
  }

  private istBoundsOrThrow(date: string): { start: Date; end: Date } {
    try {
      return istDayBounds(date);
    } catch {
      throw new BadRequestException('Invalid date (use YYYY-MM-DD).');
    }
  }

  /**
   * Load a booking for a desk action on the legacy guest routes. Admins and the
   * property's OWNER/MANAGER/STAFF pass; the booking's own guest gets 403 with
   * a plain message; anyone else gets 404 (never reveal other bookings).
   */
  private async bookingForDeskAction(bookingId: string, user: DeskUser, guestMessage: string): Promise<Booking> {
    const booking = await this.repo.findById(bookingId);
    if (!booking) throw new NotFoundException('Booking not found');
    const isAdmin = user.globalRole === GlobalRole.SUPER_ADMIN || user.globalRole === GlobalRole.ADMIN;
    if (isAdmin) return booking;
    if (booking.guestId != null && booking.guestId === user.id) throw new ForbiddenException(guestMessage);
    // Hotel permission model (develop): any role with check_in_out on this property.
    try {
      await this.access.authorize(user, booking.propertyId, 'check_in_out');
    } catch {
      throw new NotFoundException('Booking not found');
    }
    return booking;
  }

  private async getOwnedByGuest(bookingId: string, owner: BookingOwner): Promise<Booking> {
    const booking = await this.repo.findById(bookingId);
    if (!booking || !ownsBooking(booking, owner)) {
      throw new NotFoundException('Booking not found');
    }
    return booking;
  }
}
