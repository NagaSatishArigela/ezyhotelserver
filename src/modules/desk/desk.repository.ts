import { Injectable, NotFoundException } from '@nestjs/common';
import { Booking, BookingStatus, GlobalRole, PaymentStatus, Prisma, Property, PropertyRole, RoomType } from '@prisma/client';
import { EncryptionService } from '../../common/crypto/encryption.service';
import { PrismaService } from '../database/prisma.service';
import { dueTotal, uncollectedAdminExtensions } from '../bookings/extension-pricing';
import { DeskAction, DeskRole, allowedActions, isOwnerLike } from './desk-access';
import { checkInTimingError, isOverdue, maskGuestId, roomTypeName, stayLabel } from './desk-rules';

export interface DeskActor {
  id: string;
  name: string;
  globalRole: GlobalRole;
}

type Db = Prisma.TransactionClient | PrismaService;

/** Who is looking at a desk view, at this property. */
export interface DeskViewer {
  userId: string;
  role: DeskRole;
  /** Owner of the property or a platform admin. */
  isOwner: boolean;
  /** Owner/admin always; managers and staff only when managersSeeRevenue is on. */
  seeRevenue: boolean;
}

export type DeskPaymentMethodView = 'cash' | 'hotel_upi' | 'hotel_card' | 'online';

/**
 * The one shape of a booking the desk (owner / manager / staff) gets. Built
 * field by field by DeskRepository.toView — never a spread of the row — so a
 * new column can't leak. Never included: qrCode, guestIdLast4Encrypted,
 * guestId, ownerId, createdByUserId, checkedInByUserId, checkedOutByUserId,
 * paymentRef. Money fields are null (and pricingSnapshot absent) when
 * `seeRevenue` is false; flag details only for owners/admins.
 */
export interface DeskBookingView {
  id: string;
  bookingRef: string;
  propertyId: string;
  roomTypeId: string;
  roomTypeName: string;
  source: string;
  bookingType: string;
  status: string;
  paymentStatus: string;
  paymentMethod: DeskPaymentMethodView | null;
  checkInAt: Date;
  checkOutAt: Date;
  blockedUntil: Date;
  durationHours: number;
  fullDays: number;
  extraHours: number;
  stayLabel: string;
  guestCount: number;
  guestName: string | null;
  guestPhone: string | null;
  guestEmail: string | null;
  specialRequests: string | null;
  roomNumber: string | null;
  guestIdType: string | null;
  guestIdMasked?: string | null;
  nationality: string | null;
  formCStatus: string;
  formCRef: string | null;
  checkedInAt: Date | null;
  checkedOutAt: Date | null;
  noShowAt: Date | null;
  cancelledAt: Date | null;
  /** 'guest' | 'hotel' | 'admin' | 'system' | null (never a user id). */
  cancelledBy: string | null;
  cancelReason: string | null;
  voidedAt: Date | null;
  voidReason: string | null;
  gstRatePct: number;
  baseAmountPaise: number | null;
  gstAmountPaise: number | null;
  /** Who pays the guest's GST: the hotel, or EzyHotels under section 9(5). */
  gstPaidBy: 'hotel' | 'ezyhotels' | null;
  platformFeePaise: number | null;
  totalAmountPaise: number | null;
  refundAmountPaise: number | null;
  extensionAmountPaise: number | null;
  pricingSnapshot?: unknown;
  /** Admin extensions not collected yet (amount + GST). Always shown: the desk must collect it. */
  amountDuePaise: number;
  isFlagged: boolean;
  flagType: string | null;
  flagNotes: string | null;
  canCheckIn: boolean;
  lateMinutes: number | null;
  overdueMinutes: number | null;
  allowedActions: DeskAction[];
  canCancel: boolean;
  createdAt: Date;
  updatedAt: Date;
}

/** Per-booking extras the view needs that live in other tables. */
export interface DeskViewExtras {
  amountDuePaise: number;
  paymentMethod: DeskPaymentMethodView | null;
}

export interface ToViewOptions {
  typeName: string | null;
  viewer: DeskViewer;
  extras?: DeskViewExtras;
  now?: Date;
  reinstated?: boolean;
  /** Add guestIdMasked ("••1234") — decrypts the stored last 4. */
  withId?: boolean;
}

function cancelledByKind(v: string | null): string | null {
  if (!v) return null;
  if (v.startsWith('staff:')) return 'hotel';
  if (v.startsWith('admin:')) return 'admin';
  return v === 'guest' || v === 'system' ? v : 'hotel';
}

/**
 * Shared lookups for the desk. EVERY booking / room type lookup is scoped by
 * the propertyId from the route; ids from a request body are never trusted.
 */
@Injectable()
export class DeskRepository {
  constructor(
    private readonly prisma: PrismaService,
    private readonly crypto: EncryptionService,
  ) {}

  /** The staff member acting, with a display name for history rows. */
  async actor(user: { id: string; globalRole: GlobalRole }): Promise<DeskActor> {
    const u = await this.prisma.user.findUnique({ where: { id: user.id }, select: { name: true, phone: true } });
    const name = (u?.name ?? '').trim() || u?.phone || 'Staff';
    return { id: user.id, name: name.slice(0, 120), globalRole: user.globalRole };
  }

  async propertyOrThrow(propertyId: string): Promise<Property> {
    const p = await this.prisma.property.findUnique({ where: { id: propertyId } });
    if (!p) throw new NotFoundException('Property not found');
    return p;
  }

  async bookingOrThrow(propertyId: string, bookingId: string, db: Db = this.prisma): Promise<Booking> {
    const b = await db.booking.findFirst({ where: { id: bookingId, propertyId } });
    if (!b) throw new NotFoundException('Booking not found');
    return b;
  }

  async roomTypeOrThrow(propertyId: string, roomTypeId: string, db: Db = this.prisma): Promise<RoomType> {
    const rt = await db.roomType.findFirst({ where: { id: roomTypeId, propertyId } });
    if (!rt) throw new NotFoundException('Room type not found');
    return rt;
  }

  roomTypes(propertyId: string): Promise<RoomType[]> {
    return this.prisma.roomType.findMany({ where: { propertyId }, orderBy: { type: 'asc' } });
  }

  /** Name of the in-house guest holding this room number (case-insensitive), or null. */
  async roomTakenBy(db: Db, propertyId: string, roomNumber: string, excludeBookingId?: string): Promise<string | null> {
    const other = await db.booking.findFirst({
      where: {
        propertyId,
        status: 'checked_in',
        roomNumber: { equals: roomNumber, mode: 'insensitive' },
        ...(excludeBookingId ? { id: { not: excludeBookingId } } : {}),
      },
      select: { guestName: true },
    });
    if (!other) return null;
    return other.guestName || 'another guest';
  }

  /** Serialises room-number assignment at one property (released at commit). */
  async lockRoomNumbers(tx: Prisma.TransactionClient, propertyId: string): Promise<void> {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${'rooms:' + propertyId}::text, 0))`;
  }

  /** One history row. That row is the booking's History and the shift's "Your actions". */
  activity(db: Db, booking: { id: string; propertyId: string }, actor: DeskActor | null, action: string, details?: string) {
    return db.bookingActivity.create({
      data: {
        bookingId: booking.id,
        propertyId: booking.propertyId,
        actorUserId: actor?.id ?? null,
        actorName: actor?.name ?? 'System',
        action,
        details: details ? details.slice(0, 500) : null,
      },
    });
  }

  async wasReinstated(bookingId: string): Promise<boolean> {
    const row = await this.prisma.bookingActivity.findFirst({
      where: { bookingId, action: 'reinstated' },
      select: { id: true },
    });
    return !!row;
  }

  /**
   * Can this user see revenue at this property? Owners and platform admins
   * always; managers/staff only when the owner turned on managersSeeRevenue.
   */
  async canSeeRevenue(user: { id: string; globalRole: GlobalRole }, property: Property): Promise<boolean> {
    return (await this.viewer(user, property)).seeRevenue;
  }

  decryptLast4(value: string | null): string | null {
    if (!value) return null;
    try {
      return this.crypto.decrypt(value);
    } catch {
      return null;
    }
  }

  encryptLast4(last4: string | null): string | null {
    return last4 ? this.crypto.encrypt(last4) : null;
  }

  /** The caller's role at this property, for permissions and what views show. */
  async viewer(user: { id: string; globalRole: GlobalRole }, property: Property): Promise<DeskViewer> {
    if (user.globalRole === GlobalRole.ADMIN || user.globalRole === GlobalRole.SUPER_ADMIN) {
      return { userId: user.id, role: 'admin', isOwner: true, seeRevenue: true };
    }
    let role: DeskRole = 'staff';
    if (property.ownerId === user.id) {
      role = 'owner';
    } else {
      const roles = await this.prisma.userPropertyRole.findMany({
        where: { userId: user.id, propertyId: property.id },
        select: { role: true },
      });
      const set = new Set(roles.map((r) => r.role));
      if (set.has(PropertyRole.OWNER)) role = 'owner';
      else if (set.has(PropertyRole.MANAGER)) role = 'manager';
    }
    const isOwner = isOwnerLike(role);
    return { userId: user.id, role, isOwner, seeRevenue: isOwner || property.managersSeeRevenue };
  }

  /** amountDuePaise and paymentMethod for each booking (two queries for any number of bookings). */
  async extras(bookings: Booking[], db: Db = this.prisma): Promise<Map<string, DeskViewExtras>> {
    const ids = bookings.map((b) => b.id);
    const out = new Map<string, DeskViewExtras>();
    if (ids.length === 0) return out;
    const [due, payments] = await Promise.all([
      uncollectedAdminExtensions(db, ids),
      db.deskPayment.findMany({
        where: { bookingId: { in: ids }, extensionId: null, amountPaise: { gt: 0 } },
        select: { bookingId: true, method: true },
        orderBy: { createdAt: 'asc' },
      }),
    ]);
    const firstMethod = new Map<string, DeskPaymentMethodView>();
    for (const p of payments) if (!firstMethod.has(p.bookingId)) firstMethod.set(p.bookingId, p.method as DeskPaymentMethodView);
    for (const b of bookings) {
      const method = firstMethod.get(b.id) ?? (b.source === 'app' ? 'online' : null);
      out.set(b.id, { amountDuePaise: dueTotal(due.get(b.id)), paymentMethod: method });
    }
    return out;
  }

  /** Explicit mapper: the only way a Booking row becomes a DeskBookingView. */
  toView(b: Booking, o: ToViewOptions): DeskBookingView {
    const now = o.now ?? new Date();
    const money = o.viewer.seeRevenue;
    const extras = o.extras ?? { amountDuePaise: 0, paymentMethod: b.source === 'app' ? 'online' : null };
    const canCheckIn =
      b.status === BookingStatus.confirmed &&
      b.paymentStatus === PaymentStatus.success &&
      checkInTimingError(b, now, o.reinstated ?? false) === null;
    const lateMs = now.getTime() - b.checkInAt.getTime();
    const actions = allowedActions(o.viewer.role, b, { now, canCheckIn, amountDuePaise: extras.amountDuePaise });
    const view: DeskBookingView = {
      id: b.id,
      bookingRef: b.bookingRef,
      propertyId: b.propertyId,
      roomTypeId: b.roomTypeId,
      roomTypeName: o.typeName ?? '',
      source: b.source,
      bookingType: b.bookingType,
      status: b.status,
      paymentStatus: b.paymentStatus,
      paymentMethod: extras.paymentMethod,
      checkInAt: b.checkInAt,
      checkOutAt: b.checkOutAt,
      blockedUntil: b.blockedUntil,
      durationHours: b.durationHours,
      fullDays: b.fullDays,
      extraHours: b.extraHours,
      stayLabel: stayLabel(b.durationHours),
      guestCount: b.guestCount,
      guestName: b.guestName,
      guestPhone: b.guestPhone,
      guestEmail: b.guestEmail,
      specialRequests: b.specialRequests,
      roomNumber: b.roomNumber,
      guestIdType: b.guestIdType,
      nationality: b.nationality,
      formCStatus: b.formCStatus,
      formCRef: b.formCRef,
      checkedInAt: b.checkedInAt,
      checkedOutAt: b.checkedOutAt,
      noShowAt: b.noShowAt,
      cancelledAt: b.cancelledAt,
      cancelledBy: cancelledByKind(b.cancelledBy),
      cancelReason: b.cancelReason,
      voidedAt: b.voidedAt,
      voidReason: b.voidReason,
      gstRatePct: Number(b.gstRatePct),
      baseAmountPaise: money ? b.baseAmountPaise : null,
      gstAmountPaise: money ? b.gstAmountPaise : null,
      gstPaidBy: b.gstLiability ?? null,
      platformFeePaise: money ? b.platformFeePaise : null,
      totalAmountPaise: money ? b.totalAmountPaise : null,
      refundAmountPaise: money ? b.refundAmountPaise : null,
      extensionAmountPaise: money ? b.extensionAmountPaise : null,
      amountDuePaise: extras.amountDuePaise,
      // Misuse flags (e.g. walk-in after an app booking) are for the owner and admins only (L11).
      isFlagged: o.viewer.isOwner ? b.isFlagged : false,
      flagType: o.viewer.isOwner ? b.flagType : null,
      flagNotes: o.viewer.isOwner ? b.flagNotes : null,
      canCheckIn,
      lateMinutes:
        (b.status === BookingStatus.confirmed || b.status === BookingStatus.pending_payment) && lateMs > 0
          ? Math.floor(lateMs / 60_000)
          : null,
      overdueMinutes:
        b.status === BookingStatus.checked_in && isOverdue(b.checkOutAt, now)
          ? Math.floor((now.getTime() - b.checkOutAt.getTime()) / 60_000)
          : null,
      allowedActions: actions,
      canCancel: actions.includes('cancel'),
      createdAt: b.createdAt,
      updatedAt: b.updatedAt,
    };
    if (money) view.pricingSnapshot = b.pricingSnapshot;
    if (o.withId) view.guestIdMasked = maskGuestId(this.decryptLast4(b.guestIdLast4Encrypted));
    return view;
  }

  /** One booking → view, loading its extras. */
  async viewOne(b: Booking, o: Omit<ToViewOptions, 'extras'>, db: Db = this.prisma): Promise<DeskBookingView> {
    const extras = (await this.extras([b], db)).get(b.id);
    return this.toView(b, { ...o, extras });
  }

  /** Map of roomTypeId → display name for a property. */
  async typeNames(propertyId: string): Promise<Map<string, string>> {
    const rts = await this.prisma.roomType.findMany({ where: { propertyId }, select: { id: true, type: true } });
    return new Map(rts.map((r) => [r.id, roomTypeName(r.type)]));
  }
}
