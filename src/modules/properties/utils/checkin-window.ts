import { isValidHhMm, parseHhMm } from '../../../common/time/ist';

/** App check-in window without a night desk (locked rule): 06:00–22:00 IST. */
export const DAY_DESK_FROM = '06:00';
export const DAY_DESK_TO = '22:00';

/**
 * Problem with a property's check-in window, or null. With a night desk any
 * window (even across midnight) is fine; without one it must sit inside
 * 06:00–22:00 IST and run forward (from before to).
 */
export function checkinWindowProblem(from: string, to: string, nightDesk: boolean): string | null {
  if (nightDesk) return null;
  if (!isValidHhMm(from) || !isValidHhMm(to)) return 'Check-in hours must be HH:MM (24-hour).';
  const a = parseHhMm(from);
  const b = parseHhMm(to);
  if (a < parseHhMm(DAY_DESK_FROM) || b > parseHhMm(DAY_DESK_TO) || a >= b) {
    return `Without a night desk, check-in must be between ${DAY_DESK_FROM} and ${DAY_DESK_TO} IST. Turn on the night desk to accept earlier or later check-ins.`;
  }
  return null;
}
