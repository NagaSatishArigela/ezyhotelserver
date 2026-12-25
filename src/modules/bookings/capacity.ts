/**
 * Capacity check for count-based inventory (plan §3.1).
 *
 * The old check counted EVERY active booking overlapping the new stay, which
 * refuses valid stays: with 2 rooms and bookings 8–10, 12–14 and 16–18, a new
 * 9–17 stay sees 3 overlaps although at most 2 rooms are ever in use at once.
 *
 * The correct test is the PEAK number of rooms in use at any instant inside
 * the new window. Allow the stay iff peak < sellable rooms. This is sound only
 * while room numbers are assigned at check-in, in check-in order (start-order
 * greedy is optimal for interval colouring), never reserved in advance.
 */
export interface Interval {
  start: Date;
  end: Date; // exclusive (booking.blockedUntil)
}

/**
 * When a stay stops occupying its room for capacity purposes. Normally
 * `blockedUntil` (check-out + cleaning buffer). A guest who is still checked
 * in past check-out (overdue: the desk offers extra hours, never auto-charges)
 * is physically in the room, so the room stays taken until at least `now` plus
 * the stay's cleaning buffer — otherwise the app could sell it to someone else.
 */
export function occupiedUntil(
  b: { status: string; checkOutAt: Date; blockedUntil: Date },
  now: Date,
): Date {
  if (b.status !== 'checked_in') return b.blockedUntil;
  const bufferMs = Math.max(0, b.blockedUntil.getTime() - b.checkOutAt.getTime());
  return new Date(Math.max(b.blockedUntil.getTime(), now.getTime() + bufferMs));
}

/** Peak number of intervals in use at any instant inside [winStart, winEnd). */
export function peakConcurrent(intervals: Interval[], winStart: Date, winEnd: Date): number {
  const ws = winStart.getTime();
  const we = winEnd.getTime();
  const events: Array<[number, number]> = [];
  for (const iv of intervals) {
    const s = Math.max(iv.start.getTime(), ws);
    const e = Math.min(iv.end.getTime(), we);
    if (s < e) {
      events.push([s, 1]);
      events.push([e, -1]);
    }
  }
  // Ends sort before starts at the same instant: [a,b) and [b,c) don't overlap.
  events.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let cur = 0;
  let peak = 0;
  for (const [, d] of events) {
    cur += d;
    if (cur > peak) peak = cur;
  }
  return peak;
}

/** Rooms of a type that can be sold right now. */
export function sellableRooms(rt: { count: number; outOfOrderCount?: number | null; isPaused?: boolean | null }): number {
  if (rt.isPaused) return 0;
  return Math.max(0, rt.count - (rt.outOfOrderCount ?? 0));
}

/**
 * Longest stay (whole hours, ≤ maxHours) that fits from `start`, given the
 * other blocked intervals, the room count and the cleaning buffer. Returns 0
 * when even 1 hour does not fit.
 *
 * The peak in [start, start + h + buffer) never shrinks as h grows, so "fits"
 * is monotone in h: binary search (≈ log2(168) = 8 peak computations per
 * start time instead of up to 168 — the public availability grid asks for up
 * to 48 start times).
 */
export function longestStayFrom(
  intervals: Interval[],
  rooms: number,
  start: Date,
  bufferMinutes: number,
  maxHours: number,
): number {
  if (rooms <= 0 || maxHours < 1) return 0;
  const fits = (h: number) =>
    peakConcurrent(intervals, start, new Date(start.getTime() + h * 3_600_000 + bufferMinutes * 60_000)) < rooms;
  let lo = 0; // fits (0 h trivially)
  let hi = Math.floor(maxHours);
  if (fits(hi)) return hi;
  // Invariant: lo fits, hi does not.
  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2);
    if (fits(mid)) lo = mid;
    else hi = mid;
  }
  return lo;
}
