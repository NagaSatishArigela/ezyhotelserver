import {
  type GstSettings,
  PricingError,
  type RateRules,
  UNCAPPED_MAX_HOURS,
  capFromHours,
  gstRateFor,
  priceForHours,
  quote,
  quoteExtension,
  validateRates,
} from '../pricing';
import { previewPrices, publicQuote } from '../pricing-preview';

// ₹500/h, ₹3,000/day (6×): cap reached at 6 h.
const room = { hourlyRatePaise: 50_000, fulldayRatePaise: 300_000 };
// ₹2,000/h, ₹10,000/day: above the ₹7,500 GST threshold.
const premium = { hourlyRatePaise: 200_000, fulldayRatePaise: 1_000_000 };
const uncapped = { hourlyRatePaise: 50_000, fulldayRatePaise: null };
const fullDayOnly = { hourlyRatePaise: null, fulldayRatePaise: 300_000 };

const gstDayBasis: GstSettings = {
  gstThresholdPaise: 750_000,
  gstLowPct: 5,
  gstHighPct: 18,
  gstHourlyBasis: 'room_day_price',
};
const gstChargedBasis: GstSettings = { ...gstDayBasis, gstHourlyBasis: 'charged_amount' };
const rules: RateRules = { hourlyRateMinPaise: 10_000, hourlyRateMaxPaise: 500_000, dayToHourlyMinRatio: 4 };

describe('priceForHours (per-hour with a full-day cap)', () => {
  it('bills exact hours below the cap', () => {
    const p = priceForHours(room, 3);
    expect(p.basePaise).toBe(150_000);
    expect(p.capApplied).toBe(false);
    expect(p.label).toBe('hourly');
    expect(p.fullDays).toBe(0);
    expect(p.extraHours).toBe(3);
  });

  it('reaches the day price exactly at the cap point without flagging the cap', () => {
    const p = priceForHours(room, 6);
    expect(p.basePaise).toBe(300_000);
    expect(p.capApplied).toBe(false);
  });

  it('never charges more than the full-day price for a stay under 24 h', () => {
    expect(priceForHours(room, 8).basePaise).toBe(300_000);
    expect(priceForHours(room, 8).capApplied).toBe(true);
    expect(priceForHours(room, 23).basePaise).toBe(300_000);
  });

  it('prices 24 h as one full day', () => {
    const p = priceForHours(room, 24);
    expect(p.basePaise).toBe(300_000);
    expect(p.fullDays).toBe(1);
    expect(p.extraHours).toBe(0);
    expect(p.label).toBe('fullday');
  });

  it('prices 26 h as 1 day + 2 extra hours', () => {
    const p = priceForHours(room, 26);
    expect(p.basePaise).toBe(300_000 + 2 * 50_000);
    expect(p.fullDays).toBe(1);
    expect(p.extraHours).toBe(2);
    expect(p.capApplied).toBe(false);
  });

  it('caps the extra hours of a 47 h stay at one day', () => {
    const p = priceForHours(room, 47);
    expect(p.basePaise).toBe(600_000);
    expect(p.extraHours).toBe(23);
    expect(p.capApplied).toBe(true);
  });

  it('prices 48 h as two plain full days', () => {
    const p = priceForHours(room, 48);
    expect(p.basePaise).toBe(600_000);
    expect(p.fullDays).toBe(2);
    expect(p.extraHours).toBe(0);
    expect(p.capApplied).toBe(false);
  });

  it('rejects non-whole or non-positive hours', () => {
    expect(() => priceForHours(room, 0)).toThrow(PricingError);
    expect(() => priceForHours(room, 2.5)).toThrow(PricingError);
  });

  it(`limits rooms with no full-day price to ${UNCAPPED_MAX_HOURS} hours`, () => {
    expect(priceForHours(uncapped, 12).basePaise).toBe(600_000);
    expect(() => priceForHours(uncapped, 13)).toThrow(PricingError);
  });

  it('sells full-day-only rooms in whole days only', () => {
    expect(priceForHours(fullDayOnly, 24).basePaise).toBe(300_000);
    expect(priceForHours(fullDayOnly, 48).basePaise).toBe(600_000);
    expect(() => priceForHours(fullDayOnly, 3)).toThrow(PricingError);
    expect(() => priceForHours(fullDayOnly, 25)).toThrow(PricingError);
  });

  it('refuses a room type with no prices at all', () => {
    expect(() => priceForHours({ hourlyRatePaise: null, fulldayRatePaise: null }, 3)).toThrow(PricingError);
  });
});

describe('capFromHours', () => {
  it('is the first stay length that costs the full-day price', () => {
    expect(capFromHours(room)).toBe(6);
    expect(capFromHours({ hourlyRatePaise: 50_000, fulldayRatePaise: 220_000 })).toBe(5);
  });

  it('is null when there is no cap inside a day', () => {
    expect(capFromHours(uncapped)).toBeNull();
    expect(capFromHours(fullDayOnly)).toBeNull();
    expect(capFromHours({ hourlyRatePaise: 50_000, fulldayRatePaise: 1_200_000 })).toBeNull();
  });
});

describe('GST slabs', () => {
  it('room_day_price basis: tests the room day price, whatever the stay length', () => {
    expect(gstRateFor(room, priceForHours(room, 3), gstDayBasis)).toBe(5);
    expect(gstRateFor(premium, priceForHours(premium, 3), gstDayBasis)).toBe(18);
    expect(gstRateFor(premium, priceForHours(premium, 26), gstDayBasis)).toBe(18);
  });

  it('room_day_price basis: a room with no day price is tested at 24 × hourly', () => {
    // 24 × ₹500 = ₹12,000 > ₹7,500
    expect(gstRateFor(uncapped, priceForHours(uncapped, 3), gstDayBasis)).toBe(18);
  });

  it('charged_amount basis: tests what is charged for a short stay', () => {
    expect(gstRateFor(premium, priceForHours(premium, 3), gstChargedBasis)).toBe(5); // ₹6,000
    expect(gstRateFor(premium, priceForHours(premium, 6), gstChargedBasis)).toBe(18); // capped at ₹10,000
  });

  it('charged_amount basis: multi-day stays are tested per day at the day price', () => {
    expect(gstRateFor(premium, priceForHours(premium, 26), gstChargedBasis)).toBe(18);
    expect(gstRateFor(room, priceForHours(room, 26), gstChargedBasis)).toBe(5);
  });

  it('the threshold itself is in the low slab', () => {
    const atThreshold = { hourlyRatePaise: 100_000, fulldayRatePaise: 750_000 };
    expect(gstRateFor(atThreshold, priceForHours(atThreshold, 3), gstDayBasis)).toBe(5);
  });
});

describe('quote', () => {
  it('adds GST on top and carves commission out of the base', () => {
    const q = quote(room, 3, gstDayBasis, 15);
    expect(q.basePaise).toBe(150_000);
    expect(q.gstRatePct).toBe(5);
    expect(q.gstPaise).toBe(7_500);
    expect(q.totalPaise).toBe(157_500);
    expect(q.commissionPaise).toBe(22_500);
    expect(q.ownerEarningsPaise).toBe(127_500);
    expect(q.capFromHours).toBe(6);
    expect(q.snapshot).toMatchObject({ model: 'capped_hourly_v1', hours: 3, gstRatePct: 5, commissionPct: 15 });
  });

  it('uses the high slab for premium rooms', () => {
    const q = quote(premium, 24, gstDayBasis, 15);
    expect(q.gstPaise).toBe(180_000);
    expect(q.totalPaise).toBe(1_180_000);
  });

  it('publicQuote drops the internal snapshot', () => {
    const q = publicQuote(quote(room, 3, gstDayBasis, 15));
    expect('snapshot' in q).toBe(false);
    expect(q.totalPaise).toBe(157_500);
  });
});

describe('quoteExtension', () => {
  it('charges the price of the new total minus what was already charged', () => {
    const e = quoteExtension(room, 3, 2, 150_000, 5, 15);
    expect(e.newTotalHours).toBe(5);
    expect(e.amountPaise).toBe(100_000);
    expect(e.gstPaise).toBe(5_000);
    expect(e.totalPaise).toBe(105_000);
    expect(e.commissionPaise).toBe(15_000);
    expect(e.capApplied).toBe(false);
  });

  it('stops charging once the full-day cap is reached', () => {
    expect(quoteExtension(room, 3, 5, 150_000, 5, 15).amountPaise).toBe(150_000);
    const free = quoteExtension(room, 8, 2, 300_000, 5, 15);
    expect(free.amountPaise).toBe(0);
    expect(free.totalPaise).toBe(0);
    expect(free.capApplied).toBe(true);
  });

  it('extends past 24 h as extra hours on top of the day', () => {
    expect(quoteExtension(room, 24, 2, 300_000, 5, 15).amountPaise).toBe(100_000);
  });

  it('keeps the booking GST rate even if the stay would now fall in another slab', () => {
    expect(quoteExtension(room, 3, 2, 150_000, 18, 15).gstPaise).toBe(18_000);
  });

  it('is never negative', () => {
    expect(quoteExtension(room, 3, 1, 999_999, 5, 15).amountPaise).toBe(0);
  });
});

describe('validateRates', () => {
  it('accepts rates inside the range with the day price at least 4× hourly', () => {
    expect(validateRates(50_000, 200_000, rules)).toEqual([]);
    expect(validateRates(50_000, null, rules)).toEqual([]);
    expect(validateRates(null, 300_000, rules)).toEqual([]);
  });

  it('rejects a day price under 4× the hourly rate', () => {
    const errors = validateRates(50_000, 199_999, rules);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('4×');
  });

  it('rejects hourly rates outside ₹100–₹5,000', () => {
    expect(validateRates(9_999, null, rules)).toHaveLength(1);
    expect(validateRates(500_001, null, rules)).toHaveLength(1);
    expect(validateRates(10_000, null, rules)).toEqual([]);
    expect(validateRates(500_000, 2_000_000, rules)).toEqual([]);
  });

  it('rejects fractional paise and missing prices', () => {
    expect(validateRates(50_000.5, null, rules).length).toBeGreaterThan(0);
    expect(validateRates(null, null, rules)).toHaveLength(1);
  });
});

describe('previewPrices', () => {
  const cfg = { ...rules, ...gstDayBasis };

  it('returns quotes and the cap point for valid rates', () => {
    const r = previewPrices({ hourlyRatePaise: 50_000, fulldayRatePaise: 300_000, hours: [3, 6, 12, 24] }, cfg, 15);
    expect(r.errors).toEqual([]);
    expect(r.capFromHours).toBe(6);
    expect(r.quotes.map((q) => q.basePaise)).toEqual([150_000, 300_000, 300_000, 300_000]);
  });

  it('reports rule problems and lengths under the hotel minimum', () => {
    const r = previewPrices(
      { hourlyRatePaise: 50_000, fulldayRatePaise: 150_000, hours: [1, 3], minBookingHours: 2 },
      cfg,
      15,
    );
    expect(r.errors.length).toBe(2);
    expect(r.quotes).toHaveLength(1);
  });

  it('reports lengths a room cannot be sold for', () => {
    const r = previewPrices({ hourlyRatePaise: 50_000, hours: [12, 14] }, cfg, 15);
    expect(r.quotes).toHaveLength(1);
    expect(r.errors).toHaveLength(1);
  });

  it('returns no quotes when no price is set', () => {
    const r = previewPrices({ hours: [3] }, cfg, 15);
    expect(r.quotes).toEqual([]);
    expect(r.errors).toHaveLength(1);
  });
});
