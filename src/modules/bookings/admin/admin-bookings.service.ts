import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import {
  Booking,
  BookingAdminAction,
  BookingAdminActionType,
  BookingPolicy,
  BookingStatus,
  BookingType,
  ExtensionActor,
  PaymentStatus,
} from '@prisma/client';
import { DOMAIN_EVENTS } from '../../../common/events/domain-events';
import { TypedEventEmitter } from '../../../common/events/typed-event-emitter.service';
import { istDateTimeLabel } from '../../../common/time/ist';
import {
  BUSY_TRY_AGAIN_MESSAGE,
  BookingConflictError,
  BookingsRepository,
  SlotUnavailableError,
  StaleBookingError,
  TransactionBusyError,
  blockedIntervals,
} from '../bookings.repository';
import { PrismaService } from '../../database/prisma.service';
import { LedgerService } from '../../finance/ledger.service';
import { postOnlineRefund } from '../../finance/refund-legs';
import { alreadyChargedBase, extensionRates } from '../extension-pricing';
import { calculateBookingRefund } from '../bookings.service';
import { peakConcurrent, sellableRooms } from '../capacity';
import { ExtensionQuote, HOURS_PER_DAY, PricingError } from '../pricing/pricing';
import { PricingService } from '../pricing/pricing.service';
import {
  AdminCancelBookingDto,
  ExtendBookingDto,
  FlagBookingDto,
  ForceCheckoutBookingDto,
  RefundBookingDto,
  VoidBookingDto,
} from './dto/admin-booking-actions.dto';
import {
  AdminBookingKpisQueryDto,
  ListAdminBookingsQueryDto,
} from './dto/list-admin-bookings-query.dto';
import { AdminBookingFilters, AdminBookingRow, AdminBookingsRepository } from './admin-bookings.repository';

const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const MINUTE_MS = 60 * 1000;
const REFUNDABLE_STATUSES: BookingStatus[] = [
  BookingStatus.confirmed,
  BookingStatus.checked_in,
  BookingStatus.completed,
];

export interface AdminBookingListItem {
  id: string;
  bookingRef: string;
  propertyId: string;
  propertyName: string | null;
  city: string | null;
  roomTypeId: string;
  ownerId: string;
  guestId: string | null;
  guestPhone: string | null;
  bookingType: BookingType;
  checkInAt: Date;
  checkOutAt: Date;
  durationHours: number;
  guestCount: number;
  totalAmountPaise: number;
  status: BookingStatus;
  paymentStatus: PaymentStatus;
  refundAmountPaise: number | null;
  isFlagged: boolean;
  createdAt: Date;
}

export interface AdminActiveBookingItem extends AdminBookingListItem {
  timeRemainingSeconds: number;
  isOverdue: boolean;
}

export interface AdminBookingListResult {
  items: AdminBookingListItem[];
  total: number;
  page: number;
  limit: number;
}

export interface AdminBookingKpis {
  totalBookings: number;
  totalGbvPaise: number;
  cancellationRate: number;
  avgBookingValuePaise: number;
  noShowRate: number;
}

export interface AdminExtensionQuote extends ExtensionQuote {
  bookingId: string;
  currentCheckOutAt: string;
  newCheckOutAt: string;
  available: boolean;
  /** What the desk has to collect if the admin applies it (amount + GST). */
  amountDuePaise: number;
}

export interface TimelineEntry {
  at: Date;
  label: string;
  detail?: string;
}

export interface AdminBookingDetail {
  booking: Booking;
  property: { id: string; name: string; city: string; area: string | null };
  guest: { id: string | null; phone: string; email: string };
  timeline: TimelineEntry[];
  adminActions: BookingAdminAction[];
}

function mapRow(row: AdminBookingRow): AdminBookingListItem {
  return {
    id: row.id,
    bookingRef: row.booking_ref,
    propertyId: row.property_id,
    propertyName: row.property_name,
    city: row.city,
    roomTypeId: row.room_type_id,
    ownerId: row.owner_id,
    guestId: row.guest_id,
    guestPhone: row.guest_phone,
    bookingType: row.booking_type,
    checkInAt: row.check_in_at,
    checkOutAt: row.check_out_at,
    durationHours: row.duration_hours,
    guestCount: row.guest_count,
    totalAmountPaise: row.total_amount_paise,
    status: row.status,
    paymentStatus: row.payment_status as PaymentStatus,
    refundAmountPaise: row.refund_amount_paise,
    isFlagged: row.is_flagged,
    createdAt: row.created_at,
  };
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

@Injectable()
export class AdminBookingsService {
  constructor(
    private readonly bookingsRepo: BookingsRepository,
    private readonly repo: AdminBookingsRepository,
    private readonly events: TypedEventEmitter,
    private readonly pricing: PricingService,
    private readonly prisma: PrismaService,
    private readonly ledger: LedgerService,
  ) {}

  /** GET /admin/bookings (M5 spec §3.1). */
  async list(query: ListAdminBookingsQueryDto): Promise<AdminBookingListResult> {
    const filters = this.buildFilters(query);
    const { items, total } = await this.repo.findManyForAdmin(
      filters,
      (query.page - 1) * query.limit,
      query.limit,
      query.sort,
      query.order,
    );
    return { items: items.map(mapRow), total, page: query.page, limit: query.limit };
  }

  /** GET /admin/bookings/kpis (M5 spec §3.2). */
  async kpis(query: AdminBookingKpisQueryDto): Promise<AdminBookingKpis> {
    const filters = this.buildFilters(query);
    const row = await this.repo.getKpis(filters);

    const totalBookings = Number(row.total_bookings);
    const totalGbvPaise = Number(row.total_gbv_paise ?? 0);
    const cancelledCount = Number(row.cancelled_count);
    const noShowCount = Number(row.no_show_count);

    return {
      totalBookings,
      totalGbvPaise,
      cancellationRate: totalBookings > 0 ? round2((cancelledCount / totalBookings) * 100) : 0,
      avgBookingValuePaise: totalBookings > 0 ? Math.round(totalGbvPaise / totalBookings) : 0,
      noShowRate: totalBookings > 0 ? round2((noShowCount / totalBookings) * 100) : 0,
    };
  }

  /** GET /admin/bookings/active (M5 spec §3.3). */
  async active(): Promise<AdminActiveBookingItem[]> {
    const rows = await this.repo.findActive();
    const now = Date.now();
    return rows.map((row) => {
      const item = mapRow(row);
      const timeRemainingSeconds = Math.round((item.checkOutAt.getTime() - now) / 1000);
      return { ...item, timeRemainingSeconds, isOverdue: timeRemainingSeconds < 0 };
    });
  }

  /** GET /admin/bookings/:id (M5 spec §3.4). */
  async getDetail(id: string): Promise<AdminBookingDetail> {
    const booking = await this.findOrThrow(id);

    const [property, guest, adminActions] = await Promise.all([
      this.repo.findPropertyArea(booking.propertyId),
      // Walk-in guests have no account: fall back to the contact on the booking.
      booking.guestId ? this.repo.findGuestContact(booking.guestId) : Promise.resolve(null),
      this.repo.findAdminActions(id),
    ]);

    return {
      booking,
      property: property ?? { id: booking.propertyId, name: '', city: '', area: null },
      guest: guest
        ? { id: booking.guestId, phone: guest.phone, email: guest.email ?? '' }
        : { id: booking.guestId, phone: booking.guestPhone ?? '', email: booking.guestEmail ?? '' },
      timeline: this.buildTimeline(booking, adminActions),
      adminActions,
    };
  }

  /** POST /admin/bookings/:id/void (M5 spec §3.5). */
  async void(id: string, adminId: string, dto: VoidBookingDto): Promise<Booking> {
    const booking = await this.findOrThrow(id);
    const now = new Date();
    const reason = dto.reasonText ?? dto.reasonCategory;

    const updated = await this.bookingsRepo.updateIfStatus(
      id,
      [BookingStatus.confirmed],
      {
        status: BookingStatus.voided,
        voidedAt: now,
        voidedBy: adminId,
        voidReason: reason,
        paymentStatus: PaymentStatus.refunded,
        refundAmountPaise: booking.totalAmountPaise,
      },
      (tx) => postOnlineRefund(this.ledger, tx, booking, booking.totalAmountPaise, now),
    );
    if (!updated) {
      throw new ConflictException(
        'This booking was just checked in by the guest. You can no longer void it.',
      );
    }

    await this.repo.createAdminAction({
      bookingId: id,
      adminId,
      action: BookingAdminActionType.void,
      reasonCategory: dto.reasonCategory,
      reasonText: dto.reasonText ?? null,
      metadata: { refundAmountPaise: updated.totalAmountPaise },
    });

    this.events.emit(DOMAIN_EVENTS.BOOKING_VOIDED, {
      bookingId: updated.id,
      bookingRef: updated.bookingRef,
      hotelId: updated.propertyId,
      ownerId: updated.ownerId,
      guestUserId: updated.guestId,
      voidedBy: adminId,
      reason,
      refundAmountPaise: updated.totalAmountPaise,
    });
    this.emitRefunded(updated, updated.totalAmountPaise, reason);

    return updated;
  }

  /** POST /admin/bookings/:id/cancel (M5 spec §3.5). */
  async cancel(id: string, adminId: string, dto: AdminCancelBookingDto): Promise<Booking> {
    const booking = await this.findOrThrow(id);
    const refundAmountPaise = calculateBookingRefund(booking);
    const now = new Date();
    const reason = dto.reasonText ?? dto.reasonCategory;

    const updated = await this.bookingsRepo.updateIfStatus(
      id,
      [BookingStatus.confirmed],
      {
        status: BookingStatus.cancelled,
        cancelledAt: now,
        cancelledBy: `admin:${adminId}`,
        cancelReason: reason,
        refundAmountPaise,
      },
      (tx) => postOnlineRefund(this.ledger, tx, booking, refundAmountPaise, now),
    );
    if (!updated) {
      throw new ConflictException('This booking can no longer be cancelled.');
    }

    await this.repo.createAdminAction({
      bookingId: id,
      adminId,
      action: BookingAdminActionType.cancel,
      reasonCategory: dto.reasonCategory,
      reasonText: dto.reasonText ?? null,
      metadata: { refundAmountPaise },
    });

    this.events.emit(DOMAIN_EVENTS.BOOKING_CANCELLED, {
      bookingId: updated.id,
      bookingRef: updated.bookingRef,
      hotelId: updated.propertyId,
      ownerId: updated.ownerId,
      guestUserId: updated.guestId,
      reason,
      refundAmountPaise,
    });
    this.emitRefunded(updated, refundAmountPaise, reason);

    return updated;
  }

  /** Owner notification for a refund that came with a cancel/void (the guest's email covers it). */
  private emitRefunded(b: Booking, amountPaise: number, reason: string): void {
    if (amountPaise <= 0) return;
    this.events.emit(DOMAIN_EVENTS.BOOKING_REFUNDED, {
      bookingId: b.id,
      bookingRef: b.bookingRef,
      hotelId: b.propertyId,
      ownerId: b.ownerId,
      guestUserId: b.guestId,
      amountPaise,
      isPartial: amountPaise < b.totalAmountPaise,
      reason,
      refundedBy: 'Ezyhotels support',
      notifyGuest: false,
    });
  }

  /** POST /admin/bookings/:id/refund (M5 spec §3.5). */
  async refund(id: string, adminId: string, dto: RefundBookingDto): Promise<Booking> {
    const booking = await this.findOrThrow(id);
    if (!REFUNDABLE_STATUSES.includes(booking.status)) {
      throw new ConflictException('This booking cannot be refunded in its current state.');
    }

    const alreadyRefunded = booking.refundAmountPaise ?? 0;
    const remaining = booking.totalAmountPaise - alreadyRefunded;
    if (dto.amountPaise > remaining) {
      throw new BadRequestException(
        `Refund amount cannot exceed ₹${(remaining / 100).toFixed(2)} (remaining refundable balance).`,
      );
    }

    const newRefundAmountPaise = alreadyRefunded + dto.amountPaise;
    const isPartial = newRefundAmountPaise < booking.totalAmountPaise;

    const updated = await this.bookingsRepo.updateIfStatus(
      id,
      [booking.status],
      { refundAmountPaise: newRefundAmountPaise, paymentStatus: PaymentStatus.refunded },
      (tx) => postOnlineRefund(this.ledger, tx, booking, dto.amountPaise, new Date()),
    );
    if (!updated) {
      throw new ConflictException(
        'This booking was just updated by another request. Please refresh and try again.',
      );
    }

    await this.repo.createAdminAction({
      bookingId: id,
      adminId,
      action: isPartial ? BookingAdminActionType.refund_partial : BookingAdminActionType.refund_full,
      reasonCategory: dto.reasonCategory,
      reasonText: dto.reasonText ?? null,
      metadata: { amountPaise: dto.amountPaise, isPartial },
    });

    this.events.emit(DOMAIN_EVENTS.BOOKING_REFUNDED, {
      bookingId: updated.id,
      bookingRef: updated.bookingRef,
      hotelId: updated.propertyId,
      ownerId: updated.ownerId,
      guestUserId: updated.guestId,
      amountPaise: dto.amountPaise,
      isPartial,
      reason: dto.reasonText ?? dto.reasonCategory,
      refundedBy: 'Ezyhotels support',
    });

    return updated;
  }

  /** POST /admin/bookings/:id/force-checkout (M5 spec §3.5). */
  async forceCheckout(id: string, adminId: string, dto: ForceCheckoutBookingDto): Promise<Booking> {
    const booking = await this.findOrThrow(id);
    const now = new Date();

    const updated = await this.bookingsRepo.updateIfStatus(id, [BookingStatus.checked_in], {
      status: BookingStatus.completed,
      checkedOutAt: now,
    });
    if (!updated) {
      throw new ConflictException('This booking is not currently checked in.');
    }

    const overstayMinutes = Math.round((now.getTime() - booking.checkOutAt.getTime()) / (60 * 1000));

    await this.repo.createAdminAction({
      bookingId: id,
      adminId,
      action: BookingAdminActionType.force_checkout,
      reasonText: dto.reasonText,
      metadata: overstayMinutes > 0 ? { overstayMinutes } : {},
    });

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
   * POST /admin/bookings/:id/extend/quote — what extending a checked-in stay
   * by `hours` would cost (priced like every other extension: per-hour with
   * the full-day cap at the booking's snapshot rates, against
   * alreadyChargedBase, at the booking's GST rate) and whether a room is free.
   */
  async extendQuote(id: string, hours: number): Promise<AdminExtensionQuote> {
    const booking = await this.findOrThrow(id);
    const priced = await this.priceAdminExtension(booking, hours);
    const intervals = await blockedIntervals(
      this.prisma,
      booking.roomTypeId,
      booking.checkOutAt,
      priced.newBlockedUntil,
      booking.id,
    );
    const available =
      peakConcurrent(intervals, booking.checkOutAt, priced.newBlockedUntil) < sellableRooms(priced.roomType);
    return {
      ...priced.quote,
      bookingId: booking.id,
      currentCheckOutAt: booking.checkOutAt.toISOString(),
      newCheckOutAt: priced.newCheckOutAt.toISOString(),
      available,
      amountDuePaise: priced.quote.totalPaise,
    };
  }

  /**
   * POST /admin/bookings/:id/extend `{ hours, reasonText }` (M5 spec §3.5,
   * M11). Priced like extendQuote, capacity re-checked for the added hours
   * under the room-type lock, recorded as a BookingExtension (actor admin)
   * with the mandatory reason.
   *
   * No money is collected here, so nothing is posted to the ledger and the
   * booking's money columns (base / GST / fee / total — what payouts and
   * refunds read) are left as collected. The priced amount is DUE: it shows as
   * `amountDuePaise` on the desk booking views until the desk collects it
   * (POST /owner/properties/:pid/bookings/:id/collect).
   */
  async extend(id: string, adminId: string, dto: ExtendBookingDto): Promise<Booking> {
    const booking = await this.findOrThrow(id);
    const hours = dto.hours;
    const { quote, newCheckOutAt, newBlockedUntil } = await this.priceAdminExtension(booking, hours);
    const newTotal = booking.durationHours + hours;
    const amountDuePaise = quote.totalPaise;
    const reasonText = dto.reasonText.trim();

    let updated: Booking;
    try {
      ({ booking: updated } = await this.bookingsRepo.extendWithCapacityCheck({
        bookingId: booking.id,
        roomTypeId: booking.roomTypeId,
        expectedCheckOutAt: booking.checkOutAt,
        fromStatuses: [BookingStatus.checked_in],
        windowStart: booking.checkOutAt,
        newBlockedUntil,
        bookingUpdate: {
          checkOutAt: newCheckOutAt,
          blockedUntil: newBlockedUntil,
          durationHours: newTotal,
          fullDays: Math.floor(newTotal / HOURS_PER_DAY),
          extraHours: newTotal % HOURS_PER_DAY,
          bookingType: newTotal >= HOURS_PER_DAY ? BookingType.fullday : BookingType.hourly,
          extensionAmountPaise: (booking.extensionAmountPaise ?? 0) + amountDuePaise,
        },
        extension: {
          oldCheckOutAt: booking.checkOutAt,
          newCheckOutAt,
          hoursAdded: hours,
          amountPaise: quote.amountPaise,
          gstPaise: quote.gstPaise,
          platformFeePaise: quote.commissionPaise,
          actor: ExtensionActor.admin,
          actorUserId: adminId,
          paymentRef: null,
          reason: `${reasonText} [amount due ₹${(amountDuePaise / 100).toFixed(2)}, not collected]`.slice(0, 300),
        },
      }));
    } catch (err) {
      if (err instanceof SlotUnavailableError) {
        throw new ConflictException('This extension is not available — the room is booked for that time.');
      }
      if (err instanceof TransactionBusyError) throw new ConflictException(BUSY_TRY_AGAIN_MESSAGE);
      if (err instanceof StaleBookingError || err instanceof BookingConflictError) {
        throw new ConflictException(
          'This booking was just updated by another request. Please refresh and try again.',
        );
      }
      throw err;
    }

    await this.repo.createAdminAction({
      bookingId: id,
      adminId,
      action: BookingAdminActionType.extend,
      reasonText,
      metadata: {
        previousCheckOutAt: booking.checkOutAt.toISOString(),
        newCheckOutAt: newCheckOutAt.toISOString(),
        hoursAdded: hours,
        amountPaise: quote.amountPaise,
        gstPaise: quote.gstPaise,
        amountDuePaise,
        collected: false,
        capApplied: quote.capApplied,
      },
    });

    this.events.emit(DOMAIN_EVENTS.BOOKING_EXTENDED, {
      bookingId: updated.id,
      bookingRef: updated.bookingRef,
      hotelId: updated.propertyId,
      ownerId: updated.ownerId,
      guestUserId: updated.guestId,
      newCheckOutAt: newCheckOutAt.toISOString(),
      extensionAmountPaise: amountDuePaise,
    });

    return updated;
  }

  /** Shared by extendQuote and extend: rules + price (no capacity check). */
  private async priceAdminExtension(booking: Booking, hours: number) {
    if (booking.status !== BookingStatus.checked_in) {
      throw new ConflictException('This booking is not currently checked in.');
    }
    if (!Number.isInteger(hours) || hours < 1) throw new BadRequestException('Add at least 1 hour.');
    const [property, roomType, cfg] = await Promise.all([
      this.bookingsRepo.findProperty(booking.propertyId),
      this.bookingsRepo.findRoomType(booking.roomTypeId),
      this.pricing.getConfig(),
    ]);
    if (!property || !roomType) throw new NotFoundException('Booking not found');
    const hotelCfg = this.pricing.forProperty(cfg, property);

    const newTotal = booking.durationHours + hours;
    const maxHours = cfg.maxStayDays * HOURS_PER_DAY;
    if (newTotal > maxHours) {
      throw new BadRequestException(`The longest stay is ${cfg.maxStayDays} days (${maxHours} hours).`);
    }
    if (property.bookingPolicy === BookingPolicy.hourly && newTotal >= HOURS_PER_DAY) {
      throw new BadRequestException('This property only accepts stays shorter than 24 hours.');
    }
    if (property.bookingPolicy === BookingPolicy.fullday && newTotal % HOURS_PER_DAY !== 0) {
      throw new BadRequestException('This property only accepts whole days (24, 48, 72… hours).');
    }

    let quote: ExtensionQuote;
    try {
      quote = this.pricing.extensionWith(
        hotelCfg,
        extensionRates(booking, roomType),
        booking.durationHours,
        hours,
        await alreadyChargedBase(this.prisma, booking),
        Number(booking.gstRatePct),
        // Admin extensions take no online payment: the money is collected at
        // the desk (POST .../collect) and held by the hotel, like a desk
        // extension, so the walk-in commission rate applies.
        { walkIn: true },
      );
    } catch (err) {
      if (err instanceof PricingError) throw new BadRequestException(err.message);
      throw err;
    }
    const newCheckOutAt = new Date(booking.checkOutAt.getTime() + hours * HOUR_MS);
    const newBlockedUntil = new Date(newCheckOutAt.getTime() + property.cleaningBufferMinutes * MINUTE_MS);
    return { quote, newCheckOutAt, newBlockedUntil, roomType };
  }

  /** POST /admin/bookings/:id/flag (M5 spec §3.5). */
  async flag(id: string, adminId: string, dto: FlagBookingDto): Promise<Booking> {
    await this.findOrThrow(id);

    const updated = await this.bookingsRepo.update(id, {
      isFlagged: true,
      flagType: dto.flagType,
      flagNotes: dto.flagNotes ?? null,
    });

    await this.repo.createAdminAction({
      bookingId: id,
      adminId,
      action: BookingAdminActionType.flag,
      metadata: { flagType: dto.flagType, flagNotes: dto.flagNotes ?? null },
    });

    this.events.emit(DOMAIN_EVENTS.BOOKING_FLAGGED, {
      bookingId: updated.id,
      bookingRef: updated.bookingRef,
      hotelId: updated.propertyId,
      flagType: dto.flagType,
      flagNotes: dto.flagNotes ?? null,
    });

    return updated;
  }

  /** POST /admin/bookings/:id/unflag (M5 spec §3.5). */
  async unflag(id: string, adminId: string): Promise<Booking> {
    const booking = await this.findOrThrow(id);
    if (!booking.isFlagged) {
      throw new ConflictException('This booking is not flagged.');
    }

    const updated = await this.bookingsRepo.update(id, {
      isFlagged: false,
      flagType: null,
      flagNotes: null,
    });

    await this.repo.createAdminAction({
      bookingId: id,
      adminId,
      action: BookingAdminActionType.unflag,
    });

    return updated;
  }

  private buildFilters(query: ListAdminBookingsQueryDto | AdminBookingKpisQueryDto): AdminBookingFilters {
    if (query.amountMin != null && query.amountMax != null && query.amountMin > query.amountMax) {
      throw new BadRequestException('amountMin cannot exceed amountMax.');
    }

    const now = new Date();
    return {
      dateFrom: query.dateFrom ? new Date(query.dateFrom) : new Date(now.getTime() - SEVEN_DAYS_MS),
      dateTo: query.dateTo ? new Date(query.dateTo) : now,
      city: query.city,
      propertyId: query.propertyId,
      bookingType: query.bookingType,
      status: query.status,
      amountMin: query.amountMin,
      amountMax: query.amountMax,
      guestPhone: query.guestPhone,
      bookingRef: query.bookingRef,
    };
  }

  private async findOrThrow(id: string): Promise<Booking> {
    const booking = await this.bookingsRepo.findById(id);
    if (!booking) throw new NotFoundException('Booking not found');
    return booking;
  }

  // Derived status timeline (M5 spec §3.4.1) - built from existing Booking
  // timestamps plus admin-action rows for events with no dedicated column.
  private buildTimeline(booking: Booking, adminActions: BookingAdminAction[]): TimelineEntry[] {
    const entries: TimelineEntry[] = [];

    entries.push({ at: booking.createdAt, label: 'Created' });

    if (booking.checkedInAt) {
      entries.push({ at: booking.checkedInAt, label: 'Checked In' });
    }

    if (booking.checkedOutAt) {
      const wasForced = adminActions.some((a) => a.action === BookingAdminActionType.force_checkout);
      entries.push({
        at: booking.checkedOutAt,
        label: wasForced ? 'Force-Checked-Out' : 'Completed',
      });
    }

    if (booking.cancelledAt) {
      entries.push({ at: booking.cancelledAt, label: 'Cancelled', detail: booking.cancelReason ?? undefined });
    }

    if (booking.voidedAt) {
      entries.push({ at: booking.voidedAt, label: 'Voided', detail: booking.voidReason ?? undefined });
    }

    if (booking.noShowAt) {
      entries.push({ at: booking.noShowAt, label: 'No-Show' });
    }

    for (const action of adminActions) {
      const label = this.adminActionLabel(action);
      if (label) {
        entries.push({ at: action.createdAt, label, detail: action.reasonText ?? undefined });
      }
    }

    return entries.sort((a, b) => a.at.getTime() - b.at.getTime());
  }

  private adminActionLabel(action: BookingAdminAction): string | null {
    const metadata = (action.metadata ?? {}) as Record<string, unknown>;
    switch (action.action) {
      case BookingAdminActionType.refund_full:
      case BookingAdminActionType.refund_partial: {
        const amount = Number(metadata.amountPaise ?? 0) / 100;
        const kind = action.action === BookingAdminActionType.refund_full ? 'Full' : 'Partial';
        return `Refund — ₹${amount.toFixed(2)} (${kind})`;
      }
      case BookingAdminActionType.extend: {
        const newCheckOutAt = metadata.newCheckOutAt as string | undefined;
        return newCheckOutAt
          ? `Extended to ${istDateTimeLabel(newCheckOutAt)}`
          : 'Extended';
      }
      case BookingAdminActionType.flag:
        return `Flagged: ${String(metadata.flagType ?? 'unspecified')}`;
      case BookingAdminActionType.unflag:
        return 'Unflagged';
      // void/cancel are already represented via voidedAt/cancelledAt above.
      default:
        return null;
    }
  }
}
