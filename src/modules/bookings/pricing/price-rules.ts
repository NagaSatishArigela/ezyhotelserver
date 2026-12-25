/**
 * Festival pricing (Naga, Dec 25): dated price rules the owner sets ahead of
 * time. Pure functions only; PricingService loads the rules.
 *
 * - A rule covers IST calendar dates, start and end included.
 * - It applies to one room type, or to every room type when roomTypeId is null.
 *   A rule for the room type wins over an every-room rule on the same date.
 * - mode "percent" raises the hourly and day prices by one of the super
 *   admin's ready-made increases (PlatformSettings.festivalPresetPercents);
 *   mode "fixed" sets this room type's own hourly and/or day price.
 * - Whatever the rule says, a festival price is never more than the super
 *   admin's limit above the room's normal price (festivalMaxRaisePct, 50% by
 *   default), and the hourly price stays inside the platform's
 *   hourly range. The full-day cap is untouched: the capped per-hour pricing
 *   runs on the festival prices, so a stay never costs more than that day's
 *   full-day price.
 * - A stay is priced by the date of its check-in. The booking stores the
 *   prices it was made at (pricing snapshot), so later rule changes don't
 *   touch it, extensions included.
 */
import { PricingRoom, RateRules } from './pricing';

/** Default limit; the super admin's setting (festivalMaxRaisePct) wins. */
export const MAX_FESTIVAL_RAISE_PCT = 50;
export const MAX_FESTIVAL_CUT_PCT = 50;

/** The super admin's festival settings. */
export interface FestivalLimits {
  maxRaisePct: number;
  presetPercents: number[];
}

export const DEFAULT_FESTIVAL_LIMITS: FestivalLimits = { maxRaisePct: MAX_FESTIVAL_RAISE_PCT, presetPercents: [10, 20, 30] };

const ceilingOf = (normal: number, maxRaisePct: number) => Math.floor((normal * (100 + maxRaisePct)) / 100);

/** "10%, 20% or 30%" */
export function percentList(list: number[]): string {
  const bits = list.map((p) => `${p}%`);
  return bits.length <= 1 ? bits.join('') : `${bits.slice(0, -1).join(', ')} or ${bits[bits.length - 1]}`;
}

export type PriceRuleMode = 'percent' | 'fixed';

export interface PriceRuleLike {
  id: string;
  name: string;
  roomTypeId: string | null;
  /** IST calendar date, YYYY-MM-DD. */
  startsOn: string;
  /** IST calendar date, YYYY-MM-DD, included. */
  endsOn: string;
  mode: PriceRuleMode;
  percent: number | null;
  hourlyRatePaise: number | null;
  fulldayRatePaise: number | null;
  isActive: boolean;
}

export interface AppliedRule {
  id: string;
  name: string;
}

const IST_OFFSET_MS = 330 * 60_000;

/** IST calendar date (YYYY-MM-DD) of an instant. */
export function istDate(at: Date): string {
  return new Date(at.getTime() + IST_OFFSET_MS).toISOString().slice(0, 10);
}

/** YYYY-MM-DD of a Postgres DATE column read by Prisma (midnight UTC). */
export function dateOnly(value: Date | string): string {
  return typeof value === 'string' ? value.slice(0, 10) : value.toISOString().slice(0, 10);
}

/** The rule that prices `roomTypeId` on IST date `date`, or null. */
export function pickRule<R extends PriceRuleLike>(rules: R[], roomTypeId: string, date: string): R | null {
  const live = rules.filter((r) => r.isActive && r.startsOn <= date && date <= r.endsOn);
  return (
    live.find((r) => r.roomTypeId === roomTypeId) ??
    live.find((r) => r.roomTypeId === null) ??
    null
  );
}

/** Rounds paise to whole rupees. */
function wholeRupees(paise: number): number {
  return Math.round(paise / 100) * 100;
}

function limit(
  normal: number | null,
  festival: number | null,
  rules: RateRules | null,
  hourly: boolean,
  maxRaisePct: number,
): number | null {
  if (normal == null) return null;
  if (festival == null) return normal;
  let price = Math.min(festival, ceilingOf(normal, maxRaisePct));
  if (hourly && rules) {
    price = Math.max(rules.hourlyRateMinPaise, Math.min(rules.hourlyRateMaxPaise, price));
  }
  return Math.max(0, price);
}

/**
 * The room's prices on a date that `rule` covers. Prices the room doesn't
 * sell (null) stay null. With no rule, the normal prices.
 */
export function festivalRoom(
  room: PricingRoom,
  rule: PriceRuleLike | null,
  rules: RateRules | null,
  maxRaisePct: number = MAX_FESTIVAL_RAISE_PCT,
): PricingRoom {
  if (!rule) return { hourlyRatePaise: room.hourlyRatePaise, fulldayRatePaise: room.fulldayRatePaise };
  let hourly: number | null;
  let day: number | null;
  if (rule.mode === 'percent') {
    const pct = Math.max(-MAX_FESTIVAL_CUT_PCT, Math.min(maxRaisePct, rule.percent ?? 0));
    hourly = room.hourlyRatePaise == null ? null : wholeRupees((room.hourlyRatePaise * (100 + pct)) / 100);
    day = room.fulldayRatePaise == null ? null : wholeRupees((room.fulldayRatePaise * (100 + pct)) / 100);
  } else {
    hourly = rule.hourlyRatePaise ?? room.hourlyRatePaise;
    day = rule.fulldayRatePaise ?? room.fulldayRatePaise;
  }
  return {
    hourlyRatePaise: limit(room.hourlyRatePaise, hourly, rules, true, maxRaisePct),
    fulldayRatePaise: limit(room.fulldayRatePaise, day, rules, false, maxRaisePct),
  };
}

/** Problems with a rule's own fields (dates, mode, amounts), for the owner's form. */
export function ruleProblems(
  rule: {
    startsOn: string;
    endsOn: string;
    mode: PriceRuleMode;
    percent?: number | null;
    roomTypeId?: string | null;
    hourlyRatePaise?: number | null;
    fulldayRatePaise?: number | null;
  },
  limits: FestivalLimits = DEFAULT_FESTIVAL_LIMITS,
): string[] {
  const errors: string[] = [];
  const isDate = (d: string) => /^\d{4}-\d{2}-\d{2}$/.test(d) && !Number.isNaN(Date.parse(`${d}T00:00:00Z`));
  if (!isDate(rule.startsOn) || !isDate(rule.endsOn)) errors.push('Dates must be YYYY-MM-DD.');
  else {
    if (rule.endsOn < rule.startsOn) errors.push('The end date must be on or after the start date.');
    const days = (Date.parse(`${rule.endsOn}T00:00:00Z`) - Date.parse(`${rule.startsOn}T00:00:00Z`)) / 86_400_000 + 1;
    if (days > 31) errors.push('A festival price can cover at most 31 days.');
  }
  if (rule.mode === 'percent') {
    const p = rule.percent;
    const allowed = limits.presetPercents.filter((x) => x <= limits.maxRaisePct);
    if (p == null || !allowed.includes(p)) {
      errors.push(
        allowed.length
          ? `Pick one of the ready-made increases: ${percentList(allowed)}. Or set your own prices for one room type.`
          : 'There are no ready-made increases yet. Set your own prices for one room type.',
      );
    }
  } else {
    if (!rule.roomTypeId) errors.push('A fixed festival price is set for one room type.');
    if (rule.hourlyRatePaise == null && rule.fulldayRatePaise == null) errors.push('Set the festival hourly price, day price, or both.');
    for (const v of [rule.hourlyRatePaise, rule.fulldayRatePaise]) {
      if (v != null && (!Number.isInteger(v) || v <= 0 || v % 100 !== 0)) errors.push('Prices must be whole rupees.');
    }
  }
  return [...new Set(errors)];
}

/** Problems with fixed festival prices against the room's normal prices. */
export function fixedPriceProblems(
  room: PricingRoom,
  hourly: number | null | undefined,
  day: number | null | undefined,
  maxRaisePct: number = MAX_FESTIVAL_RAISE_PCT,
): string[] {
  const errors: string[] = [];
  const over = (normal: number | null, v: number | null | undefined) =>
    normal != null && v != null && v > ceilingOf(normal, maxRaisePct);
  if (hourly != null && room.hourlyRatePaise == null) errors.push('This room type has no hourly price to change.');
  if (day != null && room.fulldayRatePaise == null) errors.push('This room type has no full-day price to change.');
  if (over(room.hourlyRatePaise, hourly) || over(room.fulldayRatePaise, day)) {
    errors.push(`A festival price can be at most ${maxRaisePct}% above normal.`);
  }
  return errors;
}

/** Two date ranges (inclusive) share at least one day. */
export function rangesOverlap(a: { startsOn: string; endsOn: string }, b: { startsOn: string; endsOn: string }): boolean {
  return a.startsOn <= b.endsOn && b.startsOn <= a.endsOn;
}
