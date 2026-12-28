import { onlineCaptureLegs } from '../../bookings/payments.service';
import { onlineRefundLegs } from '../refund-legs';
import type { LedgerLeg } from '../ledger.service';
import { DEFAULT_TAX_SETTINGS, bookingTaxes, gstLiabilityFor, gstLiabilityLabel, payoutTaxLine } from '../gst-rules';

describe('GST rules (government norms)', () => {
  it('EzyHotels pays for app bookings at hotels not registered for GST (section 9(5))', () => {
    expect(gstLiabilityFor('app', false)).toBe('ezyhotels');
    expect(gstLiabilityFor('app', true)).toBe('hotel');
  });

  it('a walk-in is always the hotel’s own sale', () => {
    expect(gstLiabilityFor('walk_in', false)).toBe('hotel');
    expect(gstLiabilityFor('walk_in', true)).toBe('hotel');
  });

  it('registered hotel, app booking: GST passed to the hotel, 0.5% TCS, 18% GST on commission', () => {
    const t = bookingTaxes({ source: 'app', hotelGstRegistered: true, basePaise: 200_000, gstPaise: 10_000, commissionPaise: 30_000 }, DEFAULT_TAX_SETTINGS);
    expect(t).toEqual({ liability: 'hotel', tcsPaise: 1_000, commissionGstPaise: 5_400, gstToHotelPaise: 10_000 });
  });

  it('unregistered hotel, app booking: EzyHotels keeps and pays the GST, no TCS', () => {
    const t = bookingTaxes({ source: 'app', hotelGstRegistered: false, basePaise: 200_000, gstPaise: 10_000, commissionPaise: 30_000 }, DEFAULT_TAX_SETTINGS);
    expect(t).toEqual({ liability: 'ezyhotels', tcsPaise: 0, commissionGstPaise: 5_400, gstToHotelPaise: 0 });
  });

  it('walk-in: nothing collected by EzyHotels; GST on commission only if a commission is charged', () => {
    expect(bookingTaxes({ source: 'walk_in', hotelGstRegistered: true, basePaise: 100_000, gstPaise: 5_000, commissionPaise: 0 }, DEFAULT_TAX_SETTINGS))
      .toEqual({ liability: 'hotel', tcsPaise: 0, commissionGstPaise: 0, gstToHotelPaise: 0 });
  });

  it('rates come from settings', () => {
    const t = bookingTaxes({ source: 'app', hotelGstRegistered: true, basePaise: 100_000, gstPaise: 5_000, commissionPaise: 10_000 }, { tcsPct: 1, commissionGstPct: 12 });
    expect(t.tcsPaise).toBe(1_000);
    expect(t.commissionGstPaise).toBe(1_200);
  });

  it('labels who pays the GST', () => {
    expect(gstLiabilityLabel('hotel')).toMatch(/hotel/);
    expect(gstLiabilityLabel('ezyhotels')).toMatch(/9\(5\)/);
    expect(gstLiabilityLabel(null)).toBeNull();
  });

  describe('payout lines', () => {
    const base = { basePaise: 200_000, refundPaise: 0, gstPaise: 10_000, tcsPaise: 1_000, commissionGstPaise: 5_400 };

    it('registered hotel gets the GST and has TCS and commission GST withheld', () => {
      expect(payoutTaxLine({ ...base, liability: 'hotel' })).toEqual({ gstToHotelPaise: 10_000, commissionGstPaise: 5_400, tcsPaise: 1_000 });
    });

    it('unregistered hotel: only the commission GST is withheld', () => {
      expect(payoutTaxLine({ ...base, liability: 'ezyhotels', tcsPaise: 0 })).toEqual({ gstToHotelPaise: 0, commissionGstPaise: 5_400, tcsPaise: 0 });
    });

    it('scales with a partial refund', () => {
      expect(payoutTaxLine({ ...base, liability: 'hotel', refundPaise: 100_000 })).toEqual({ gstToHotelPaise: 5_000, commissionGstPaise: 2_700, tcsPaise: 500 });
    });

    it('bookings from before these rules are left as they were', () => {
      expect(payoutTaxLine({ ...base, liability: null })).toEqual({ gstToHotelPaise: 0, commissionGstPaise: 0, tcsPaise: 0 });
    });
  });
});


const balance = (legs: LedgerLeg[]) =>
  legs.reduce((s, l) => s + (l.direction === 'debit' ? l.amountPaise : -l.amountPaise), 0);
const owed = (legs: LedgerLeg[], account: string) =>
  legs.filter((l) => l.account === account).reduce((s, l) => s + (l.direction === 'credit' ? l.amountPaise : -l.amountPaise), 0);

describe('ledger legs under the GST rules', () => {
  // ₹2,000 room, 5% GST, 15% commission
  const money = { total: 210_000, base: 200_000, commission: 30_000, gst: 10_000 };

  it('registered hotel: the GST goes to the hotel; TCS and GST on commission are taken from it', () => {
    const legs = onlineCaptureLegs(money.total, money.base, money.commission, money.gst, '', { liability: 'hotel', tcsPaise: 1_000, commissionGstPaise: 5_400 });
    expect(balance(legs)).toBe(0);
    expect(owed(legs, 'owner_payable')).toBe(200_000 - 30_000 + 10_000 - 5_400 - 1_000);
    expect(owed(legs, 'gst_payable')).toBe(5_400);
    expect(owed(legs, 'tcs_payable')).toBe(1_000);
  });

  it('unregistered hotel: EzyHotels owes the guest’s GST (9(5)) and the GST on commission', () => {
    const legs = onlineCaptureLegs(money.total, money.base, money.commission, money.gst, '', { liability: 'ezyhotels', tcsPaise: 0, commissionGstPaise: 5_400 });
    expect(balance(legs)).toBe(0);
    expect(owed(legs, 'owner_payable')).toBe(200_000 - 30_000 - 5_400);
    expect(owed(legs, 'gst_payable')).toBe(10_000 + 5_400);
    expect(owed(legs, 'tcs_payable')).toBe(0);
  });

  it('a full refund reverses every leg of a registered hotel’s booking', () => {
    const booking = { totalAmountPaise: 210_000, gstAmountPaise: 10_000, platformFeePaise: 30_000, gstLiability: 'hotel' as const, tcsPaise: 1_000, commissionGstPaise: 5_400 };
    const capture = onlineCaptureLegs(money.total, money.base, money.commission, money.gst, '', { liability: 'hotel', tcsPaise: 1_000, commissionGstPaise: 5_400 });
    const refund = onlineRefundLegs(booking, 210_000);
    expect(balance(refund)).toBe(0);
    for (const account of ['owner_payable', 'gst_payable', 'tcs_payable', 'platform_commission']) {
      expect(owed(capture, account) + owed(refund, account)).toBe(0);
    }
  });

  it('a full refund reverses an unregistered hotel’s booking too', () => {
    const booking = { totalAmountPaise: 210_000, gstAmountPaise: 10_000, platformFeePaise: 30_000, gstLiability: 'ezyhotels' as const, tcsPaise: 0, commissionGstPaise: 5_400 };
    const capture = onlineCaptureLegs(money.total, money.base, money.commission, money.gst, '', { liability: 'ezyhotels', commissionGstPaise: 5_400 });
    const refund = onlineRefundLegs(booking, 210_000);
    for (const account of ['owner_payable', 'gst_payable', 'platform_commission']) {
      expect(owed(capture, account) + owed(refund, account)).toBe(0);
    }
  });
});
