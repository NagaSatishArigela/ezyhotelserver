/**
 * Pure helpers for the guest website's hotel cards (POST /public/properties/cards):
 * when one room type is full over a day, and the next start time at which a
 * stay of N hours fits. Capacity follows capacity.ts: a stay fits when the peak
 * number of rooms in use over [start, end + cleaning) stays below the rooms
 * that can be sold.
 */
import { Interval, peakConcurrent } from './capacity';
import { SLOT_STEP_MINUTES } from './availability-slots';

const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;

export interface BusyPeriod {
  start: Date;
  end: Date;
}

/** Periods inside [from, to) when every sellable room of the type is in use. */
export function fullPeriods(intervals: Interval[], rooms: number, from: Date, to: Date): BusyPeriod[] {
  if (to.getTime() <= from.getTime()) return [];
  if (rooms <= 0) return [{ start: from, end: to }];
  const fs = from.getTime();
  const te = to.getTime();
  const events: Array<[number, number]> = [];
  for (const iv of intervals) {
    const s = Math.max(iv.start.getTime(), fs);
    const e = Math.min(iv.end.getTime(), te);
    if (s < e) {
      events.push([s, 1]);
      events.push([e, -1]);
    }
  }
  // Ends before starts at the same instant, as in peakConcurrent.
  events.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const out: BusyPeriod[] = [];
  let cur = 0;
  let openedAt: number | null = null;
  for (const [t, d] of events) {
    cur += d;
    if (cur >= rooms && openedAt == null) openedAt = t;
    if (cur < rooms && openedAt != null) {
      if (t > openedAt) {
        const last = out[out.length - 1];
        if (last && last.end.getTime() === openedAt) last.end = new Date(t);
        else out.push({ start: new Date(openedAt), end: new Date(t) });
      }
      openedAt = null;
    }
  }
  if (openedAt != null && openedAt < te) out.push({ start: new Date(openedAt), end: new Date(te) });
  return out;
}

/** Does a stay of `hours` starting at `start` fit (with its cleaning time)? */
export function stayFits(intervals: Interval[], rooms: number, start: Date, hours: number, bufferMinutes: number): boolean {
  if (rooms <= 0) return false;
  const end = new Date(start.getTime() + hours * HOUR_MS + bufferMinutes * MINUTE_MS);
  return peakConcurrent(intervals, start, end) < rooms;
}

/**
 * First start time in 30-minute steps, at or after `after` and before
 * `until`, at which a stay of `hours` fits and `allowedAt` says the hotel
 * takes check-in. Null when none does.
 */
export function nextFreeStart(input: {
  intervals: Interval[];
  rooms: number;
  after: Date;
  until: Date;
  hours: number;
  bufferMinutes: number;
  allowedAt: (at: Date) => boolean;
}): Date | null {
  const step = SLOT_STEP_MINUTES * MINUTE_MS;
  let t = Math.ceil(input.after.getTime() / step) * step;
  for (; t < input.until.getTime(); t += step) {
    const at = new Date(t);
    if (input.allowedAt(at) && stayFits(input.intervals, input.rooms, at, input.hours, input.bufferMinutes)) return at;
  }
  return null;
}
