import { type Interval } from '../capacity';
import { fullPeriods, nextFreeStart, stayFits } from '../public-cards';

const day = '2027-01-02';
const at = (hhmm: string) => new Date(`${day}T${hhmm}:00.000Z`);
const iv = (from: string, to: string): Interval => ({ start: at(from), end: at(to) });
const always = () => true;

describe('fullPeriods', () => {
  it('is empty while a room is still free', () => {
    expect(fullPeriods([iv('08:00', '10:00')], 2, at('06:00'), at('20:00'))).toEqual([]);
  });

  it('marks the time every room is in use, clipped to the window', () => {
    const intervals = [iv('08:00', '12:00'), iv('09:00', '11:00'), iv('05:00', '07:00')];
    expect(fullPeriods(intervals, 2, at('06:00'), at('20:00'))).toEqual([{ start: at('09:00'), end: at('11:00') }]);
    expect(fullPeriods(intervals, 1, at('06:00'), at('20:00'))).toEqual([
      { start: at('06:00'), end: at('07:00') },
      { start: at('08:00'), end: at('12:00') },
    ]);
  });

  it('joins back-to-back stays into one period', () => {
    expect(fullPeriods([iv('08:00', '10:00'), iv('10:00', '12:00')], 1, at('06:00'), at('20:00'))).toEqual([
      { start: at('08:00'), end: at('12:00') },
    ]);
  });

  it('keeps a period open to the end of the window', () => {
    expect(fullPeriods([iv('18:00', '23:00')], 1, at('06:00'), at('20:00'))).toEqual([
      { start: at('18:00'), end: at('20:00') },
    ]);
  });

  it('treats a room type with nothing to sell as full', () => {
    expect(fullPeriods([], 0, at('06:00'), at('20:00'))).toEqual([{ start: at('06:00'), end: at('20:00') }]);
  });
});

describe('stayFits', () => {
  it('counts the cleaning time after the stay', () => {
    const booked = [iv('16:00', '18:00')];
    // 13:00 + 3 h = 16:00, plus 30 min cleaning runs into the 16:00 stay.
    expect(stayFits(booked, 1, at('13:00'), 3, 30)).toBe(false);
    expect(stayFits(booked, 1, at('12:30'), 3, 30)).toBe(true);
    expect(stayFits(booked, 2, at('13:00'), 3, 30)).toBe(true);
  });
});

describe('nextFreeStart', () => {
  const base = { rooms: 1, hours: 3, bufferMinutes: 30, allowedAt: always };

  it('finds the first half hour after a booking ends', () => {
    const next = nextFreeStart({ ...base, intervals: [iv('12:00', '16:00')], after: at('13:00'), until: at('23:00') });
    expect(next).toEqual(at('16:00'));
  });

  it('rounds the start up to the next half hour', () => {
    const next = nextFreeStart({ ...base, intervals: [], after: at('13:10'), until: at('23:00') });
    expect(next).toEqual(at('13:30'));
  });

  it('skips times the hotel does not take check-in', () => {
    const next = nextFreeStart({
      ...base,
      intervals: [],
      after: at('13:00'),
      until: at('23:00'),
      allowedAt: (t) => t.getTime() >= at('15:00').getTime(),
    });
    expect(next).toEqual(at('15:00'));
  });

  it('returns null when nothing fits before the end', () => {
    expect(nextFreeStart({ ...base, intervals: [iv('12:00', '23:00')], after: at('13:00'), until: at('22:00') })).toBeNull();
  });
});
