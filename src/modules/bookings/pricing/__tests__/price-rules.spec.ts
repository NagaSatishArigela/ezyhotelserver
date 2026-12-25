import { quote } from '../pricing';
import {
  PriceRuleLike,
  percentList,
  festivalRoom,
  fixedPriceProblems,
  istDate,
  pickRule,
  rangesOverlap,
  ruleProblems,
} from '../price-rules';

const rules = { hourlyRateMinPaise: 10_000, hourlyRateMaxPaise: 500_000, dayToHourlyMinRatio: 4 };
const room = { hourlyRatePaise: 30_000, fulldayRatePaise: 200_000 };

function rule(p: Partial<PriceRuleLike>): PriceRuleLike {
  return {
    id: 'r1',
    name: 'Diwali',
    roomTypeId: null,
    startsOn: '2027-10-27',
    endsOn: '2027-10-31',
    mode: 'percent',
    percent: 20,
    hourlyRatePaise: null,
    fulldayRatePaise: null,
    isActive: true,
    ...p,
  };
}

describe('istDate', () => {
  it('uses the IST calendar date', () => {
    expect(istDate(new Date('2027-10-26T18:29:00Z'))).toBe('2027-10-26');
    expect(istDate(new Date('2027-10-26T18:30:00Z'))).toBe('2027-10-27');
  });
});

describe('pickRule', () => {
  const all = rule({ id: 'all' });
  const suite = rule({ id: 'suite', roomTypeId: 'rt-suite', percent: 30 });
  const off = rule({ id: 'off', roomTypeId: 'rt-ac', isActive: false });

  it('includes the start and end dates', () => {
    expect(pickRule([all], 'rt-ac', '2027-10-27')?.id).toBe('all');
    expect(pickRule([all], 'rt-ac', '2027-10-31')?.id).toBe('all');
    expect(pickRule([all], 'rt-ac', '2027-10-26')).toBeNull();
    expect(pickRule([all], 'rt-ac', '2027-11-01')).toBeNull();
  });

  it('prefers a rule for the room type over an every-room rule', () => {
    expect(pickRule([all, suite], 'rt-suite', '2027-10-28')?.id).toBe('suite');
    expect(pickRule([all, suite], 'rt-ac', '2027-10-28')?.id).toBe('all');
  });

  it('skips switched-off rules', () => {
    expect(pickRule([off], 'rt-ac', '2027-10-28')).toBeNull();
    expect(pickRule([off, all], 'rt-ac', '2027-10-28')?.id).toBe('all');
  });
});

describe('festivalRoom', () => {
  it('returns normal prices with no rule', () => {
    expect(festivalRoom(room, null, rules)).toEqual(room);
  });

  it('moves both prices by the percent, in whole rupees', () => {
    expect(festivalRoom({ hourlyRatePaise: 33_300, fulldayRatePaise: 199_900 }, rule({ percent: 20 }), rules)).toEqual({
      hourlyRatePaise: 40_000,
      fulldayRatePaise: 239_900,
    });
    expect(festivalRoom(room, rule({ percent: -10 }), rules)).toEqual({ hourlyRatePaise: 27_000, fulldayRatePaise: 180_000 });
  });

  it('never goes more than 50% above normal', () => {
    expect(festivalRoom(room, rule({ percent: 90 }), rules)).toEqual({ hourlyRatePaise: 45_000, fulldayRatePaise: 300_000 });
    const fixed = rule({ mode: 'fixed', roomTypeId: 'x', percent: null, hourlyRatePaise: 99_000, fulldayRatePaise: 900_000 });
    expect(festivalRoom(room, fixed, rules)).toEqual({ hourlyRatePaise: 45_000, fulldayRatePaise: 300_000 });
  });

  it("follows the super admin's limit when it is lower", () => {
    expect(festivalRoom(room, rule({ percent: 30 }), rules, 25)).toEqual({ hourlyRatePaise: 37_500, fulldayRatePaise: 250_000 });
  });

  it('keeps the hourly price inside the platform range', () => {
    const cheap = { hourlyRatePaise: 12_000, fulldayRatePaise: 60_000 };
    expect(festivalRoom(cheap, rule({ percent: -50 }), rules).hourlyRatePaise).toBe(10_000);
  });

  it('leaves a price the room does not sell unset', () => {
    expect(festivalRoom({ hourlyRatePaise: null, fulldayRatePaise: 200_000 }, rule({}), rules)).toEqual({
      hourlyRatePaise: null,
      fulldayRatePaise: 240_000,
    });
  });

  it('fixed mode changes only the prices it names', () => {
    const fixed = rule({ mode: 'fixed', roomTypeId: 'x', percent: null, fulldayRatePaise: 250_000 });
    expect(festivalRoom(room, fixed, rules)).toEqual({ hourlyRatePaise: 30_000, fulldayRatePaise: 250_000 });
  });

  it('keeps the full-day cap on festival prices', () => {
    const fest = festivalRoom(room, rule({ percent: 20 }), rules);
    const gst = { gstThresholdPaise: 750_000, gstLowPct: 5, gstHighPct: 18, gstHourlyBasis: 'room_day_price' as const };
    const q = quote(fest, 12, gst, 12);
    // 12 h × ₹360 = ₹4,320, capped at the festival day price ₹2,400.
    expect(q.basePaise).toBe(240_000);
    expect(q.capApplied).toBe(true);
  });
});

describe('ruleProblems', () => {
  const ok = { startsOn: '2027-10-27', endsOn: '2027-10-31', mode: 'percent' as const, percent: 20 };

  it('accepts a sound rule', () => {
    expect(ruleProblems(ok)).toEqual([]);
  });

  it('checks dates', () => {
    expect(ruleProblems({ ...ok, endsOn: '2027-10-26' })).toContain('The end date must be on or after the start date.');
    expect(ruleProblems({ ...ok, startsOn: '27-10-2027' })).toContain('Dates must be YYYY-MM-DD.');
    expect(ruleProblems({ ...ok, endsOn: '2027-12-31' })).toContain('A festival price can cover at most 31 days.');
  });

  it("takes only the super admin's ready-made increases", () => {
    expect(ruleProblems({ ...ok, percent: 25 })).toContain(
      'Pick one of the ready-made increases: 10%, 20% or 30%. Or set your own prices for one room type.',
    );
    expect(ruleProblems({ ...ok, percent: 25 }, { maxRaisePct: 40, presetPercents: [15, 25] })).toEqual([]);
    // A ready-made increase above the limit is not offered.
    expect(ruleProblems({ ...ok, percent: 60 }, { maxRaisePct: 50, presetPercents: [10, 60] })).toContain(
      'Pick one of the ready-made increases: 10%. Or set your own prices for one room type.',
    );
    expect(ruleProblems({ ...ok, percent: 10 }, { maxRaisePct: 50, presetPercents: [] })).toContain(
      'There are no ready-made increases yet. Set your own prices for one room type.',
    );
  });

  it('lists percents in words', () => {
    expect(percentList([10])).toBe('10%');
    expect(percentList([10, 20])).toBe('10% or 20%');
    expect(percentList([10, 20, 30])).toBe('10%, 20% or 30%');
  });

  it('checks fixed prices', () => {
    const fixed = { startsOn: ok.startsOn, endsOn: ok.endsOn, mode: 'fixed' as const };
    expect(ruleProblems(fixed)).toEqual(
      expect.arrayContaining(['A fixed festival price is set for one room type.', 'Set the festival hourly price, day price, or both.']),
    );
    expect(ruleProblems({ ...fixed, roomTypeId: 'x', hourlyRatePaise: 35_050 })).toContain('Prices must be whole rupees.');
    expect(ruleProblems({ ...fixed, roomTypeId: 'x', hourlyRatePaise: 35_000 })).toEqual([]);
  });
});

describe('fixedPriceProblems', () => {
  it('stops prices more than 50% above normal', () => {
    expect(fixedPriceProblems(room, 45_000, 300_000)).toEqual([]);
    expect(fixedPriceProblems(room, 45_100, null)).toContain('A festival price can be at most 50% above normal.');
  });

  it("follows the super admin's limit", () => {
    expect(fixedPriceProblems(room, 39_000, null, 30)).toEqual([]);
    expect(fixedPriceProblems(room, 39_100, null, 30)).toContain('A festival price can be at most 30% above normal.');
  });

  it('stops a price the room does not sell', () => {
    expect(fixedPriceProblems({ hourlyRatePaise: null, fulldayRatePaise: 200_000 }, 30_000, null)).toContain(
      'This room type has no hourly price to change.',
    );
  });
});

describe('rangesOverlap', () => {
  it('counts a shared end day as overlap', () => {
    expect(rangesOverlap({ startsOn: '2027-01-01', endsOn: '2027-01-05' }, { startsOn: '2027-01-05', endsOn: '2027-01-07' })).toBe(true);
    expect(rangesOverlap({ startsOn: '2027-01-01', endsOn: '2027-01-04' }, { startsOn: '2027-01-05', endsOn: '2027-01-07' })).toBe(false);
  });
});
