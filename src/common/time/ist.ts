/**
 * India Standard Time helpers. IST is a fixed +05:30 offset (no DST), so all
 * conversions are plain arithmetic. Store UTC; convert only at the edges
 * (availability dates, check-in windows, "today" on dashboards, day close).
 */
export const IST_OFFSET_MINUTES = 330;
const IST_OFFSET_MS = IST_OFFSET_MINUTES * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const HHMM_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

/** IST calendar date ("YYYY-MM-DD") of an instant. */
export function istDateString(at: Date = new Date()): string {
  return new Date(at.getTime() + IST_OFFSET_MS).toISOString().slice(0, 10);
}

/** UTC instants bounding an IST calendar day: [start, end). Throws on a bad date. */
export function istDayBounds(date: string): { start: Date; end: Date } {
  if (!DATE_RE.test(date)) throw new RangeError('Date must be YYYY-MM-DD');
  const midnightUtc = Date.parse(`${date}T00:00:00.000Z`);
  if (Number.isNaN(midnightUtc)) throw new RangeError('Invalid date');
  const start = new Date(midnightUtc - IST_OFFSET_MS);
  return { start, end: new Date(start.getTime() + DAY_MS) };
}

/** Minutes since IST midnight (0..1439) of an instant. */
export function istMinutesOfDay(at: Date): number {
  const shifted = new Date(at.getTime() + IST_OFFSET_MS);
  return shifted.getUTCHours() * 60 + shifted.getUTCMinutes();
}

/** "HH:MM" → minutes since midnight. Throws on a bad value. */
export function parseHhMm(value: string): number {
  const m = HHMM_RE.exec(value);
  if (!m) throw new RangeError('Time must be HH:MM (24-hour)');
  return Number(m[1]) * 60 + Number(m[2]);
}

export function isValidHhMm(value: unknown): value is string {
  return typeof value === 'string' && HHMM_RE.test(value);
}

/** True when the instant falls exactly on an hour or half hour (IST and UTC agree here). */
export function isOnHalfHour(at: Date): boolean {
  return at.getUTCSeconds() === 0 && at.getUTCMilliseconds() === 0 && at.getUTCMinutes() % 30 === 0;
}

/**
 * Is the instant inside the IST window [from, to]? A window whose end is before
 * its start wraps past midnight (e.g. 20:00–02:00).
 */
export function isWithinIstWindow(at: Date, from: string, to: string): boolean {
  const m = istMinutesOfDay(at);
  const a = parseHhMm(from);
  const b = parseHhMm(to);
  return a <= b ? m >= a && m <= b : m >= a || m <= b;
}

/** Human label for an instant in IST, e.g. "7:30 PM". */
export function istTimeLabel(at: Date): string {
  const minutes = istMinutesOfDay(at);
  const h = Math.floor(minutes / 60);
  const mm = String(minutes % 60).padStart(2, '0');
  return `${h % 12 || 12}:${mm} ${h < 12 ? 'AM' : 'PM'}`;
}

const IST_DATE_TIME = new Intl.DateTimeFormat('en-IN', {
  timeZone: 'Asia/Kolkata',
  day: 'numeric',
  month: 'short',
  year: 'numeric',
  hour: 'numeric',
  minute: '2-digit',
  hour12: true,
});

/** Date and time in IST for messages, e.g. "25 Dec 2026, 7:30 pm IST" (server time zone never matters). */
export function istDateTimeLabel(at: Date | string): string {
  return `${IST_DATE_TIME.format(new Date(at))} IST`;
}
