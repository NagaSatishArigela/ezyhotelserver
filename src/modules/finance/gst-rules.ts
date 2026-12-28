/**
 * GST rules for a booking, as the government sets them (CA confirmed Dec 28:
 * "follow government norms"). Pure: no Nest, no Prisma. Every rate and limit
 * comes from PlatformSettings, so a rule change needs no code change.
 *
 * Hotel accommodation (Notification 11/2017-CT(R), heading 9963, as amended
 * by 15/2025-CT(R) from 22 Sep 2025):
 *  - value of supply ≤ ₹7,500 per unit per day (or equivalent): 5%, no ITC;
 *  - above: 18% with ITC.
 *  The test is the value actually charged (see pricing.ts gstRateFor with
 *  basis 'charged_amount'), not a published tariff.
 *
 * Who pays the GST on a booking:
 *  - Booked through the app at a hotel that is not liable to register
 *    (section 22(1)): EzyHotels, as the e-commerce operator, under section
 *    9(5) (Notification 17/2017-CT(R), item (ii)). Paid in cash; no TCS.
 *  - Booked through the app at a registered hotel: the hotel. EzyHotels
 *    passes the GST it collected on to the hotel and collects TCS under
 *    section 52 on the net value (0.5% total: Notification 52/2018-CT as
 *    amended by 15/2024-CT).
 *  - Walk-in at the desk: the hotel's own sale. EzyHotels collects nothing.
 *  - EzyHotels' commission to the hotel: EzyHotels' own service, GST on top
 *    (18%), deducted from the hotel's payout.
 */

export type GstLiability = 'hotel' | 'ezyhotels';
export type BookingSourceLike = 'app' | 'walk_in';

export interface TaxSettings {
  /** TCS under section 52, percent of the net value (base, before GST). */
  tcsPct: number;
  /** GST on EzyHotels' commission to the hotel, percent. */
  commissionGstPct: number;
}

export const DEFAULT_TAX_SETTINGS: TaxSettings = { tcsPct: 0.5, commissionGstPct: 18 };

const pct = (amountPaise: number, p: number) => Math.round((amountPaise * p) / 100);

/** Who owes the GST charged to the guest. */
export function gstLiabilityFor(source: BookingSourceLike, hotelGstRegistered: boolean): GstLiability {
  if (source === 'walk_in') return 'hotel';
  return hotelGstRegistered ? 'hotel' : 'ezyhotels';
}

export interface BookingTaxes {
  liability: GstLiability;
  /** TCS EzyHotels withholds from the hotel (registered hotels, app bookings only). */
  tcsPaise: number;
  /** GST on EzyHotels' commission, charged to the hotel. */
  commissionGstPaise: number;
  /** The guest's GST that EzyHotels passes on to the hotel to pay. */
  gstToHotelPaise: number;
}

export function bookingTaxes(
  input: { source: BookingSourceLike; hotelGstRegistered: boolean; basePaise: number; gstPaise: number; commissionPaise: number },
  s: TaxSettings,
): BookingTaxes {
  const liability = gstLiabilityFor(input.source, input.hotelGstRegistered);
  const app = input.source === 'app';
  return {
    liability,
    tcsPaise: app && liability === 'hotel' ? pct(input.basePaise, s.tcsPct) : 0,
    commissionGstPaise: input.commissionPaise > 0 ? pct(input.commissionPaise, s.commissionGstPct) : 0,
    gstToHotelPaise: app && liability === 'hotel' ? input.gstPaise : 0,
  };
}

/** One line for the guest's and the hotel's booking screens. */
export function gstLiabilityLabel(liability: GstLiability | null | undefined): string | null {
  if (liability === 'hotel') return 'GST charged by the hotel';
  if (liability === 'ezyhotels') return 'GST paid by EzyHotels for the hotel (section 9(5))';
  return null;
}

export interface PayoutTaxLine {
  gstToHotelPaise: number;
  commissionGstPaise: number;
  tcsPaise: number;
}

/**
 * The tax lines of one completed app booking in a payout, scaled to the part
 * of the stay that was not refunded. Bookings made before these rules
 * (liability null) keep the old payout: nothing added or withheld.
 */
export function payoutTaxLine(b: {
  liability: GstLiability | null;
  basePaise: number;
  refundPaise: number;
  gstPaise: number;
  tcsPaise: number;
  commissionGstPaise: number;
}): PayoutTaxLine {
  if (b.liability == null || b.basePaise <= 0) return { gstToHotelPaise: 0, commissionGstPaise: 0, tcsPaise: 0 };
  const keep = Math.max(0, b.basePaise - b.refundPaise) / b.basePaise;
  return {
    gstToHotelPaise: b.liability === 'hotel' ? Math.round(b.gstPaise * keep) : 0,
    commissionGstPaise: Math.round(b.commissionGstPaise * keep),
    tcsPaise: b.liability === 'hotel' ? Math.round(b.tcsPaise * keep) : 0,
  };
}
