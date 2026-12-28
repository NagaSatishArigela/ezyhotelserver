import { Booking, LedgerAccount, LedgerDirection, PaymentStatus, Prisma } from '@prisma/client';
import { LedgerLeg, LedgerService } from './ledger.service';

/** Memo on every leg of a refund: the guest is owed money back. */
export const REFUND_DUE_MEMO = 'refund_due';

export interface CapturedMoney {
  totalAmountPaise: number; // guest paid (base + GST)
  gstAmountPaise: number;
  platformFeePaise: number; // commission carved out of the base
  /** GST rules (gst-rules.ts); null/absent: booked before them. */
  gstLiability?: 'hotel' | 'ezyhotels' | null;
  tcsPaise?: number;
  commissionGstPaise?: number;
}

/**
 * Legs for refunding `refundPaise` of an ONLINE payment: the mirror of the
 * capture legs (guest_clearing Dr total / owner_payable Cr base − commission /
 * platform_commission Cr commission / gst_payable Cr GST), scaled to the
 * refunded share. The guest is owed `refundPaise` (credit guest_clearing) and
 * the owner's earnings, the commission and the GST come back in proportion.
 * Memo `refund_due` on every leg.
 *
 * TODO(gateway refund): this records that the refund is DUE. Sending the money
 * back through the gateway (and settling guest_clearing against the bank) is
 * not built yet: sandbox only, no live gateway.
 */
export function onlineRefundLegs(booking: CapturedMoney, refundPaise: number): LedgerLeg[] {
  const total = booking.totalAmountPaise;
  if (!Number.isInteger(refundPaise) || refundPaise <= 0 || total <= 0) return [];
  const r = Math.min(refundPaise, total);
  let gst = Math.round((booking.gstAmountPaise * r) / total);
  let fee = Math.round((booking.platformFeePaise * r) / total);
  if (gst + fee > r) {
    // Rounding can't make the parts exceed the refund.
    fee = Math.max(0, r - gst);
    gst = r - fee;
  }
  const owner = r - gst - fee;
  // The GST went to the hotel when it is the one that pays it; the TCS and the
  // GST on commission withheld from the hotel come back in proportion.
  const gstToHotel = booking.gstLiability === 'hotel';
  const share = (p: number | undefined) => Math.round(((p ?? 0) * r) / total);
  const tcs = share(booking.tcsPaise);
  const commissionGst = share(booking.commissionGstPaise);
  return [
    { account: LedgerAccount.guest_clearing, direction: LedgerDirection.credit, amountPaise: r, memo: REFUND_DUE_MEMO },
    { account: LedgerAccount.owner_payable, direction: LedgerDirection.debit, amountPaise: gstToHotel ? owner + gst : owner, memo: REFUND_DUE_MEMO },
    { account: LedgerAccount.platform_commission, direction: LedgerDirection.debit, amountPaise: fee, memo: REFUND_DUE_MEMO },
    { account: LedgerAccount.gst_payable, direction: LedgerDirection.debit, amountPaise: gstToHotel ? 0 : gst, memo: REFUND_DUE_MEMO },
    { account: LedgerAccount.gst_payable, direction: LedgerDirection.debit, amountPaise: commissionGst, memo: REFUND_DUE_MEMO },
    { account: LedgerAccount.owner_payable, direction: LedgerDirection.credit, amountPaise: commissionGst, memo: REFUND_DUE_MEMO },
    { account: LedgerAccount.tcs_payable, direction: LedgerDirection.debit, amountPaise: tcs, memo: REFUND_DUE_MEMO },
    { account: LedgerAccount.owner_payable, direction: LedgerDirection.credit, amountPaise: tcs, memo: REFUND_DUE_MEMO },
  ].filter((l) => l.amountPaise > 0);
}

/** A ledger txnRef for one refund of a booking (several partial refunds are allowed). */
export function refundTxnRef(bookingRef: string, at: Date = new Date()): string {
  return `REFUND-${bookingRef}-${at.getTime().toString(36).toUpperCase()}`;
}

/**
 * Post the refund legs for `refundPaise` of an online-paid app booking inside
 * the caller's transaction. No-op for 0, unpaid bookings and walk-ins (a
 * walk-in's money is with the hotel; its cancel reverses the desk legs).
 */
export async function postOnlineRefund(
  ledger: LedgerService,
  tx: Prisma.TransactionClient,
  booking: Pick<Booking, 'id' | 'bookingRef' | 'source' | 'paymentStatus' | 'totalAmountPaise' | 'gstAmountPaise' | 'platformFeePaise'> &
    Partial<Pick<Booking, 'gstLiability' | 'tcsPaise' | 'commissionGstPaise'>>,
  refundPaise: number,
  at: Date = new Date(),
): Promise<void> {
  if (refundPaise <= 0 || booking.source !== 'app') return;
  if (booking.paymentStatus !== PaymentStatus.success && booking.paymentStatus !== PaymentStatus.refunded) return;
  const legs = onlineRefundLegs(booking, refundPaise);
  if (legs.length < 2) return;
  await ledger.post({ txnRef: refundTxnRef(booking.bookingRef, at), refType: 'booking', refId: booking.id, legs }, tx);
}
