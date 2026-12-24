/**
 * Guest-facing availability (plan §3.5): for each 30-minute start time of an
 * IST day, the longest stay that still fits, priced from the hotel minimum.
 *
 * Pure functions only (no Nest, no Prisma) so the rules are unit-tested.
 */
import { type Interval, longestStayFrom } from './capacity';
import { HOURS_PER_DAY, type PricingRoom, UNCAPPED_MAX_HOURS, priceForHours } from './pricing/pricing';
import { istDayBounds, istTimeLabel, isWithinIstWindow } from '../../common/time/ist';

export type StayPolicy = 'hourly' | 'fullday' | 'both';

export const SLOT_STEP_MINUTES = 30;
const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;

export interface StayLimits {
  /** Shortest stay the guest may pick (hotel minimum, or 24 for full-day-only). */
  minHours: number;
  /** Longest stay the guest may pick (platform max, 12 h for rooms with no day price). */
  maxHours: number;
  /** Stays must be whole days (full-day-only policy or room with no hourly rate). */
  wholeDaysOnly: boolean;
  /** Stays must be under 24 h (hourly-only policy). */
  under24Only: boolean;
}

/**
 * Stay-length limits for a room type at a property. `hotelMinHours` is
 * `Property.minBookingHours ?? 3`, already raised to the platform floor.
 */
export function stayLimits(
  room: PricingRoom,
  policy: StayPolicy,
  hotelMinHours: number,
  maxStayDays: number,
): StayLimits {
  const platformMax = maxStayDays * HOURS_PER_DAY;
  const wholeDaysOnly = policy === 'fullday' || room.hourlyRatePaise == null;
  const under24Only = policy === 'hourly';
  let minHours = wholeDaysOnly ? HOURS_PER_DAY : hotelMinHours;
  let maxHours = platformMax;
  if (room.hourlyRatePaise != null && room.fulldayRatePaise == null) {
    // No day price yet: no cap possible, so stays are limited (plan §8).
    maxHours = Math.min(maxHours, UNCAPPED_MAX_HOURS);
  }
  if (under24Only) maxHours = Math.min(maxHours, HOURS_PER_DAY - 1);
  if (wholeDaysOnly) maxHours = Math.floor(maxHours / HOURS_PER_DAY) * HOURS_PER_DAY;
  if (minHours > maxHours) minHours = maxHours; // nothing sellable; caller sees maxHours < minHours
  return { minHours, maxHours, wholeDaysOnly, under24Only };
}

/** Is `hours` an allowed stay length under these limits? Returns a guest-facing reason, or null. */
export function stayLengthProblem(hours: number, limits: StayLimits): string | null {
  if (!Number.isInteger(hours) || hours < 1) return 'Stay length must be a whole number of hours.';
  if (limits.maxHours < 1 || limits.maxHours < limits.minHours) return 'This room type cannot be booked right now.';
  if (limits.wholeDaysOnly && hours % HOURS_PER_DAY !== 0) {
    return 'This room is sold only by the full day (24, 48, 72… hours).';
  }
  if (limits.under24Only && hours >= HOURS_PER_DAY) {
    return 'This property only accepts stays shorter than 24 hours.';
  }
  if (hours < limits.minHours) return `Minimum stay is ${limits.minHours} hours.`;
  if (hours > limits.maxHours) return `Longest stay is ${limits.maxHours} hours.`;
  return null;
}

/** Longest allowed stay that fits, rounded down to whole days when required. */
export function allowedLongest(fits: number, limits: StayLimits): number {
  let h = Math.min(fits, limits.maxHours);
  if (limits.wholeDaysOnly) h = Math.floor(h / HOURS_PER_DAY) * HOURS_PER_DAY;
  return h >= limits.minHours ? h : 0;
}

export interface AvailabilitySlot {
  startAt: string; // ISO UTC
  label: string; // "7:30 PM" IST
  maxHours: number;
  /** Base price (before GST) for the shortest allowed stay at this start time. */
  fromPricePaise: number;
}

export interface SlotInputs {
  date: string; // IST YYYY-MM-DD
  now: Date;
  room: PricingRoom;
  sellable: number;
  intervals: Interval[];
  bufferMinutes: number;
  limits: StayLimits;
  checkinFrom: string;
  checkinTo: string;
  nightDesk: boolean;
  /** Earliest bookable start; defaults to `now` (past slots are skipped). */
  earliest?: Date;
}

/**
 * Bookable start times of an IST day, 30 minutes apart, inside the check-in
 * window (any time with a night desk). Slots where not even the minimum stay
 * fits are left out.
 */
export function availabilitySlots(input: SlotInputs): AvailabilitySlot[] {
  const { start, end } = istDayBounds(input.date);
  const earliest = (input.earliest ?? input.now).getTime();
  const slots: AvailabilitySlot[] = [];
  if (input.sellable <= 0 || input.limits.maxHours < input.limits.minHours || input.limits.maxHours < 1) {
    return slots;
  }
  if (input.room.hourlyRatePaise == null && input.room.fulldayRatePaise == null) return slots;
  const fromPrice = priceForHours(input.room, input.limits.minHours).basePaise;
  for (let t = start.getTime(); t < end.getTime(); t += SLOT_STEP_MINUTES * MINUTE_MS) {
    if (t < earliest) continue;
    const at = new Date(t);
    if (!input.nightDesk && !isWithinIstWindow(at, input.checkinFrom, input.checkinTo)) continue;
    const fits = longestStayFrom(input.intervals, input.sellable, at, input.bufferMinutes, input.limits.maxHours);
    const maxHours = allowedLongest(fits, input.limits);
    if (maxHours === 0) continue;
    slots.push({ startAt: at.toISOString(), label: istTimeLabel(at), maxHours, fromPricePaise: fromPrice });
  }
  return slots;
}

/** End of the window that must be loaded to evaluate every slot of a day. */
export function slotsHorizon(date: string, maxHours: number, bufferMinutes: number): { from: Date; to: Date } {
  const { start, end } = istDayBounds(date);
  return { from: start, to: new Date(end.getTime() + maxHours * HOUR_MS + bufferMinutes * MINUTE_MS) };
}

/** "5 h", "1 day", "1 day + 2 h", "3 days + 4 h". */
export function stayLabel(hours: number): string {
  const days = Math.floor(hours / HOURS_PER_DAY);
  const extra = hours % HOURS_PER_DAY;
  if (days === 0) return `${extra} h`;
  const d = `${days} day${days === 1 ? '' : 's'}`;
  return extra === 0 ? d : `${d} + ${extra} h`;
}
