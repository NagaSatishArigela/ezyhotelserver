/**
 * Room-count guard (plan §3.7): an owner can't lower a room type's count below
 * the peak number of future active stays in use at once. Pure (no Nest/Prisma).
 */
import { peakConcurrent } from '../../bookings/capacity';

export interface GuardRow {
  bookingRef: string;
  checkInAt: Date;
  checkOutAt: Date;
  blockedUntil: Date;
}

/**
 * Peak concurrent use of the future stays, and the stays that take part in any
 * moment where more than `newCount` rooms are in use. Returns null when the new
 * count still fits every future stay.
 */
export function roomCountClashes<T extends GuardRow>(
  rows: T[],
  newCount: number,
  now: Date,
): { peak: number; clashes: T[] } | null {
  if (rows.length === 0) return null;
  const intervals = rows.map((r) => ({ start: r.checkInAt, end: r.blockedUntil }));
  const horizonEnd = new Date(Math.max(...rows.map((r) => r.blockedUntil.getTime())));
  const peak = peakConcurrent(intervals, now, horizonEnd);
  if (peak <= newCount) return null;

  // Segments where more than newCount stays overlap (sweep, ends before starts).
  const nowMs = now.getTime();
  const events: Array<[number, number]> = [];
  for (const iv of intervals) {
    const s = Math.max(iv.start.getTime(), nowMs);
    const e = iv.end.getTime();
    if (s < e) {
      events.push([s, 1]);
      events.push([e, -1]);
    }
  }
  events.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const over: Array<[number, number]> = [];
  let cur = 0;
  let openAt: number | null = null;
  for (const [t, d] of events) {
    cur += d;
    if (cur > newCount && openAt == null) openAt = t;
    if (cur <= newCount && openAt != null) {
      if (t > openAt) over.push([openAt, t]);
      openAt = null;
    }
  }

  const clashes = rows.filter((r) => {
    const s = Math.max(r.checkInAt.getTime(), nowMs);
    const e = r.blockedUntil.getTime();
    return over.some(([a, b]) => s < b && e > a);
  });
  return { peak, clashes };
}
