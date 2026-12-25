import {
  isOnHalfHour,
  isValidHhMm,
  isWithinIstWindow,
  istDateString,
  istDateTimeLabel,
  istDayBounds,
  istMinutesOfDay,
  istTimeLabel,
  parseHhMm,
} from '../ist';

describe('IST helpers (+05:30)', () => {
  it('istDateString rolls over at 18:30 UTC', () => {
    expect(istDateString(new Date('2026-12-24T18:29:59.000Z'))).toBe('2026-12-24');
    expect(istDateString(new Date('2026-12-24T18:30:00.000Z'))).toBe('2026-12-25');
    // Between IST midnight and 05:30 IST the UTC date is still "yesterday".
    expect(istDateString(new Date('2026-12-24T20:00:00.000Z'))).toBe('2026-12-25');
  });

  it('istDayBounds gives the UTC instants of an IST calendar day', () => {
    const { start, end } = istDayBounds('2026-12-25');
    expect(start.toISOString()).toBe('2026-12-24T18:30:00.000Z');
    expect(end.toISOString()).toBe('2026-12-25T18:30:00.000Z');
  });

  it('istDayBounds rejects malformed dates', () => {
    expect(() => istDayBounds('2026-12-25T00:00:00Z')).toThrow(RangeError);
    expect(() => istDayBounds('25-12-2026')).toThrow(RangeError);
  });

  it('istMinutesOfDay', () => {
    expect(istMinutesOfDay(new Date('2026-12-25T00:30:00.000Z'))).toBe(6 * 60);
    expect(istMinutesOfDay(new Date('2026-12-24T18:30:00.000Z'))).toBe(0);
  });

  it('parses and validates HH:MM', () => {
    expect(parseHhMm('22:00')).toBe(1320);
    expect(parseHhMm('06:30')).toBe(390);
    expect(() => parseHhMm('24:00')).toThrow(RangeError);
    expect(isValidHhMm('09:15')).toBe(true);
    expect(isValidHhMm('9:15')).toBe(false);
    expect(isValidHhMm(915)).toBe(false);
  });

  it('isOnHalfHour accepts only :00 and :30 with no seconds', () => {
    expect(isOnHalfHour(new Date('2026-12-25T10:30:00.000Z'))).toBe(true);
    expect(isOnHalfHour(new Date('2026-12-25T10:00:00.000Z'))).toBe(true);
    expect(isOnHalfHour(new Date('2026-12-25T10:15:00.000Z'))).toBe(false);
    expect(isOnHalfHour(new Date('2026-12-25T10:30:01.000Z'))).toBe(false);
  });

  it('isWithinIstWindow is inclusive and handles windows past midnight', () => {
    expect(isWithinIstWindow(new Date('2026-12-25T00:30:00.000Z'), '06:00', '22:00')).toBe(true); // 06:00 IST
    expect(isWithinIstWindow(new Date('2026-12-25T00:29:00.000Z'), '06:00', '22:00')).toBe(false); // 05:59
    expect(isWithinIstWindow(new Date('2026-12-25T16:30:00.000Z'), '06:00', '22:00')).toBe(true); // 22:00
    expect(isWithinIstWindow(new Date('2026-12-25T16:31:00.000Z'), '06:00', '22:00')).toBe(false); // 22:01
    expect(isWithinIstWindow(new Date('2026-12-25T20:00:00.000Z'), '20:00', '02:00')).toBe(true); // 01:30
    expect(isWithinIstWindow(new Date('2026-12-25T21:00:00.000Z'), '20:00', '02:00')).toBe(false); // 02:30
  });

  it('istTimeLabel', () => {
    expect(istTimeLabel(new Date('2026-12-25T14:00:00.000Z'))).toBe('7:30 PM');
    expect(istTimeLabel(new Date('2026-12-24T18:30:00.000Z'))).toBe('12:00 AM');
    expect(istTimeLabel(new Date('2026-12-25T06:30:00.000Z'))).toBe('12:00 PM');
  });
});

describe('istDateTimeLabel', () => {
  it('formats in Asia/Kolkata whatever the server time zone', () => {
    // 14:00 UTC = 19:30 IST
    expect(istDateTimeLabel(new Date('2026-12-25T14:00:00.000Z'))).toMatch(/25 Dec 2026, 7:30\s?pm IST/i);
    expect(istDateTimeLabel('2026-12-25T20:00:00.000Z')).toMatch(/26 Dec 2026, 1:30\s?am IST/i);
  });
});
