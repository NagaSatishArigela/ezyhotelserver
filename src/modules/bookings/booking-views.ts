import { Booking } from '@prisma/client';

/**
 * What the guest app (and the legacy /bookings routes) get for a booking.
 * Built field by field — never a spread of the row — so internal columns
 * can't leak: guestIdLast4Encrypted, guestIdType/nationality, flag fields,
 * createdByUserId, checkedInByUserId, checkedOutByUserId, ownerId,
 * platformFeePaise and pricingSnapshot (the platform's commission), paymentRef,
 * cancelledBy.
 * `qrCode` only for the booking's own guest (they show it at the desk).
 */
export interface GuestBookingView {
  id: string;
  bookingRef: string;
  propertyId: string;
  roomTypeId: string;
  guestId: string | null;
  source: string;
  bookingType: string;
  status: string;
  paymentStatus: string;
  checkInAt: Date;
  checkOutAt: Date;
  /** Check-out + the hotel's cleaning buffer. */
  blockedUntil: Date;
  durationHours: number;
  fullDays: number;
  extraHours: number;
  guestCount: number;
  guestName: string | null;
  guestPhone: string | null;
  guestEmail: string | null;
  specialRequests: string | null;
  roomNumber: string | null;
  gstRatePct: number;
  baseAmountPaise: number;
  gstAmountPaise: number;
  /** Who charges and pays the GST: the hotel, or EzyHotels under section 9(5). Null: older booking. */
  gstPaidBy: 'hotel' | 'ezyhotels' | null;
  totalAmountPaise: number;
  refundAmountPaise: number | null;
  extensionAmountPaise: number | null;
  checkedInAt: Date | null;
  checkedOutAt: Date | null;
  cancelledAt: Date | null;
  cancelReason: string | null;
  noShowAt: Date | null;
  voidedAt: Date | null;
  voidReason: string | null;
  createdAt: Date;
  updatedAt: Date;
  qrCode?: string | null;
}

export function guestBookingView(b: Booking, opts: { includeQr: boolean }): GuestBookingView {
  const v: GuestBookingView = {
    id: b.id,
    bookingRef: b.bookingRef,
    propertyId: b.propertyId,
    roomTypeId: b.roomTypeId,
    guestId: b.guestId,
    source: b.source,
    bookingType: b.bookingType,
    status: b.status,
    paymentStatus: b.paymentStatus,
    checkInAt: b.checkInAt,
    checkOutAt: b.checkOutAt,
    blockedUntil: b.blockedUntil,
    durationHours: b.durationHours,
    fullDays: b.fullDays,
    extraHours: b.extraHours,
    guestCount: b.guestCount,
    guestName: b.guestName,
    guestPhone: b.guestPhone,
    guestEmail: b.guestEmail,
    specialRequests: b.specialRequests,
    roomNumber: b.roomNumber,
    gstRatePct: Number(b.gstRatePct),
    baseAmountPaise: b.baseAmountPaise,
    gstAmountPaise: b.gstAmountPaise,
    gstPaidBy: b.gstLiability ?? null,
    totalAmountPaise: b.totalAmountPaise,
    refundAmountPaise: b.refundAmountPaise,
    extensionAmountPaise: b.extensionAmountPaise,
    checkedInAt: b.checkedInAt,
    checkedOutAt: b.checkedOutAt,
    cancelledAt: b.cancelledAt,
    cancelReason: b.cancelReason,
    noShowAt: b.noShowAt,
    voidedAt: b.voidedAt,
    voidReason: b.voidReason,
    createdAt: b.createdAt,
    updatedAt: b.updatedAt,
  };
  if (opts.includeQr) v.qrCode = b.qrCode;
  return v;
}

/** The guest's own booking (QR included). */
export function ownGuestView(b: Booking): GuestBookingView {
  return guestBookingView(b, { includeQr: true });
}
