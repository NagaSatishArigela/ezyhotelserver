import { FESTIVAL_PRESETS, upcomingPresets } from '../festival-presets';
import { quote } from '../pricing';
import {
  PriceRuleLike,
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

  it('checks the percent', () => {
    expect(ruleProblems({ ...ok, percent: 51 })).toContain('A festival price can be at most 50% above normal.');
    expect(ruleProblems({ ...ok, percent: -60 })).toContain('A festival price can be at most 50% below normal.');
    expect(ruleProblems({ ...ok, percent: 0 })).toContain('Choose a whole percent other than 0.');
    expect(ruleProblems({ ...ok, percent: 12.5 })).toContain('Choose a whole percent other than 0.');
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

describe('festival presets', () => {
  it('has unique keys and sound dates within 31 days', () => {
    expect(new Set(FESTIVAL_PRESETS.map((p) => p.key)).size).toBe(FESTIVAL_PRESETS.length);
    for (const p of FESTIVAL_PRESETS) {
      expect(ruleProblems({ startsOn: p.startsOn, endsOn: p.endsOn, mode: 'percent', percent: 20 })).toEqual([]);
      expect(p.key.length).toBeLessThanOrEqual(40);
    }
  });

  it('do not overlap each other', () => {
    const sorted = [...FESTIVAL_PRESETS].sort((a, b) => a.startsOn.localeCompare(b.startsOn));
    for (let i = 1; i < sorted.length; i++) expect(rangesOverlap(sorted[i - 1], sorted[i])).toBe(false);
  });

  it('lists only festivals that have not passed', () => {
    const keys = upcomingPresets('2027-03-22').map((p) => p.key);
    expect(keys).not.toContain('eid-ul-fitr-2027');
    expect(keys).toContain('holi-2027');
    expect(keys).toContain('diwali-2027');
  });
});
