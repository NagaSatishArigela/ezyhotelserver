import {
  allowedLongest,
  availabilitySlots,
  slotsHorizon,
  stayLabel,
  stayLengthProblem,
  stayLimits,
} from '../availability-slots';

const capped = { hourlyRatePaise: 50_000, fulldayRatePaise: 300_000 };
const uncapped = { hourlyRatePaise: 50_000, fulldayRatePaise: null };
const fullDayOnly = { hourlyRatePaise: null, fulldayRatePaise: 300_000 };

describe('stayLimits', () => {
  it('hotel minimum up to the platform longest stay', () => {
    expect(stayLimits(capped, 'both', 3, 7)).toEqual({ minHours: 3, maxHours: 168, wholeDaysOnly: false, under24Only: false });
  });

  it('rooms with no day price are limited to 12 h', () => {
    expect(stayLimits(uncapped, 'both', 1, 7).maxHours).toBe(12);
  });

  it('hourly-only properties stop at 23 h; full-day-only sell whole days', () => {
    expect(stayLimits(capped, 'hourly', 2, 7).maxHours).toBe(23);
    expect(stayLimits(capped, 'fullday', 3, 7)).toMatchObject({ minHours: 24, maxHours: 168, wholeDaysOnly: true });
    expect(stayLimits(fullDayOnly, 'both', 3, 7)).toMatchObject({ minHours: 24, wholeDaysOnly: true });
  });
});

describe('stayLengthProblem', () => {
  const limits = stayLimits(capped, 'both', 2, 7);
  it('accepts lengths inside the limits', () => {
    expect(stayLengthProblem(2, limits)).toBeNull();
    expect(stayLengthProblem(168, limits)).toBeNull();
  });
  it('rejects lengths outside them', () => {
    expect(stayLengthProblem(1, limits)).toContain('Minimum');
    expect(stayLengthProblem(169, limits)).toContain('Longest');
    expect(stayLengthProblem(25, stayLimits(capped, 'fullday', 3, 7))).toContain('full day');
    expect(stayLengthProblem(24, stayLimits(capped, 'hourly', 3, 7))).toContain('shorter than 24');
  });
});

describe('allowedLongest', () => {
  it('rounds down to whole days when required and drops stays under the minimum', () => {
    expect(allowedLongest(50, stayLimits(capped, 'fullday', 3, 7))).toBe(48);
    expect(allowedLongest(20, stayLimits(capped, 'fullday', 3, 7))).toBe(0);
    expect(allowedLongest(2, stayLimits(capped, 'both', 3, 7))).toBe(0);
    expect(allowedLongest(500, stayLimits(capped, 'both', 3, 7))).toBe(168);
  });
});

describe('availabilitySlots', () => {
  // One room, booked 10:00–12:00 IST on 2027-01-01 (04:30–06:30 UTC), no buffer.
  const base = {
    date: '2027-01-01',
    now: new Date('2026-12-31T00:00:00.000Z'),
    room: capped,
    sellable: 1,
    intervals: [{ start: new Date('2027-01-01T04:30:00.000Z'), end: new Date('2027-01-01T06:30:00.000Z') }],
    bufferMinutes: 0,
    limits: stayLimits(capped, 'both', 3, 7),
    checkinFrom: '06:00',
    checkinTo: '22:00',
    nightDesk: false,
  };

  it('lists start times inside the IST check-in window with the longest stay that fits', () => {
    const slots = availabilitySlots(base);
    expect(slots[0]).toEqual({
      startAt: '2027-01-01T00:30:00.000Z', // 06:00 IST
      label: '6:00 AM',
      maxHours: 4,
      fromPricePaise: 150_000, // 3 h × ₹500
    });
    expect(slots.map((s) => s.label).slice(0, 4)).toEqual(['6:00 AM', '6:30 AM', '7:00 AM', '12:00 PM']);
    expect(slots[3].maxHours).toBe(168);
    expect(slots[slots.length - 1].label).toBe('10:00 PM'); // window end is inclusive
    expect(slots).toHaveLength(3 + 21);
  });

  it('applies the cleaning buffer', () => {
    const slots = availabilitySlots({ ...base, bufferMinutes: 30 });
    expect(slots[0].maxHours).toBe(3); // 06:00 + 3 h + 30 min = 09:30 < 10:00
    expect(slots.map((s) => s.label)).not.toContain('7:00 AM');
  });

  it('offers every half hour with a night desk', () => {
    const slots = availabilitySlots({ ...base, nightDesk: true });
    expect(slots[0].label).toBe('12:00 AM');
    expect(slots[slots.length - 1].label).toBe('11:30 PM');
  });

  it('skips start times before now', () => {
    const slots = availabilitySlots({ ...base, now: new Date('2027-01-01T10:00:00.000Z') }); // 15:30 IST
    expect(slots[0].label).toBe('3:30 PM');
  });

  it('is empty when no room can be sold', () => {
    expect(availabilitySlots({ ...base, sellable: 0 })).toEqual([]);
  });

  it('slotsHorizon covers the day plus the longest stay and buffer', () => {
    const h = slotsHorizon('2027-01-01', 12, 30);
    expect(h.from.toISOString()).toBe('2026-12-31T18:30:00.000Z');
    expect(h.to.toISOString()).toBe('2027-01-02T07:00:00.000Z');
  });
});

describe('stayLabel', () => {
  it('formats hours and days', () => {
    expect(stayLabel(5)).toBe('5 h');
    expect(stayLabel(24)).toBe('1 day');
    expect(stayLabel(26)).toBe('1 day + 2 h');
    expect(stayLabel(76)).toBe('3 days + 4 h');
  });
});
