import { GstLiability as DbGstLiability } from '@prisma/client';
import { BookingTaxes } from './gst-rules';

/** The Booking columns that record who pays the GST, TCS and GST on commission. */
export function bookingTaxColumns(t: BookingTaxes): { gstLiability: DbGstLiability; tcsPaise: number; commissionGstPaise: number } {
  return {
    gstLiability: t.liability === 'hotel' ? DbGstLiability.hotel : DbGstLiability.ezyhotels,
    tcsPaise: t.tcsPaise,
    commissionGstPaise: t.commissionGstPaise,
  };
}
