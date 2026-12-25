/**
 * Per-hour pricing with a full-day cap (plan §2, decided by Naga Dec 24).
 *
 *  - H whole hours, hotel minimum ≤ H < 24:  min(H × hourly, day price)
 *  - H ≥ 24: days × day price + min(extra hours × hourly, day price)
 *  - Full day = 24h from check-in. Longest stay is settings.maxStayDays.
 *  - GST rate by tariff slab, all thresholds in settings (the CA confirms
 *    the final rule; nothing here is hard-coded beyond the defaults).
 *
 * Pure functions only: no Nest, no Prisma, so every rule is unit-tested.
 */

export const HOURS_PER_DAY = 24;
/** Room types with no full-day price cannot be capped: stays limited to this (plan §8). */
export const UNCAPPED_MAX_HOURS = 12;

export interface PricingRoom {
  hourlyRatePaise: number | null;
  fulldayRatePaise: number | null;
}

export type GstBasis = 'room_day_price' | 'charged_amount';

export interface GstSettings {
  gstThresholdPaise: number;
  gstLowPct: number;
  gstHighPct: number;
  gstHourlyBasis: GstBasis;
}

export interface RateRules {
  hourlyRateMinPaise: number;
  hourlyRateMaxPaise: number;
  dayToHourlyMinRatio: number;
}

export class PricingError extends Error {}

export interface StayPrice {
  hours: number;
  fullDays: number;
  extraHours: number;
  basePaise: number;
  /** True when the full-day price capped the hourly total (or the extra hours). */
  capApplied: boolean;
  label: 'hourly' | 'fullday';
}

export interface Quote extends StayPrice {
  gstRatePct: number;
  gstPaise: number;
  totalPaise: number;
  commissionPct: number;
  commissionPaise: number;
  ownerEarningsPaise: number;
  /** Stays of this many hours or more cost the full-day price (null = no cap). */
  capFromHours: number | null;
  snapshot: PricingSnapshot;
}

export interface PricingSnapshot {
  model: 'capped_hourly_v1';
  hourlyRatePaise: number | null;
  fulldayRatePaise: number | null;
  hours: number;
  fullDays: number;
  extraHours: number;
  capApplied: boolean;
  gstBasis: GstBasis;
  gstThresholdPaise: number;
  gstRatePct: number;
  commissionPct: number;
  /** Festival price rule the stay was priced with (by check-in date), if any. */
  priceRule?: { id: string; name: string };
}

function assertWholeHours(hours: number): void {
  if (!Number.isInteger(hours) || hours < 1) {
    throw new PricingError('Stay length must be a whole number of hours (at least 1).');
  }
}

/** Base price (paise, before GST) for a stay of `hours` whole hours. */
export function priceForHours(room: PricingRoom, hours: number): StayPrice {
  assertWholeHours(hours);
  const hourly = room.hourlyRatePaise;
  const day = room.fulldayRatePaise;
  const fullDays = Math.floor(hours / HOURS_PER_DAY);
  const extraHours = hours % HOURS_PER_DAY;
  const label = hours >= HOURS_PER_DAY ? 'fullday' : 'hourly';

  if (hourly == null && day == null) {
    throw new PricingError('This room type has no prices set.');
  }

  if (hourly == null) {
    // Full-day-only room: only whole days can be sold.
    if (extraHours !== 0) {
      throw new PricingError('This room type is sold only by the full day (24, 48, 72… hours).');
    }
    return { hours, fullDays, extraHours, basePaise: fullDays * (day as number), capApplied: false, label };
  }

  if (day == null) {
    if (hours > UNCAPPED_MAX_HOURS) {
      throw new PricingError(
        `This room type has no full-day price yet, so stays are limited to ${UNCAPPED_MAX_HOURS} hours.`,
      );
    }
    return { hours, fullDays: 0, extraHours: hours, basePaise: hours * hourly, capApplied: false, label: 'hourly' };
  }

  const extraUncapped = extraHours * hourly;
  const extraPaise = Math.min(extraUncapped, day);
  return {
    hours,
    fullDays,
    extraHours,
    basePaise: fullDays * day + extraPaise,
    capApplied: extraUncapped > day,
    label,
  };
}

/** Smallest stay length (hours) whose hourly total reaches the day price, or null. */
export function capFromHours(room: PricingRoom): number | null {
  if (room.hourlyRatePaise == null || room.fulldayRatePaise == null || room.hourlyRatePaise <= 0) return null;
  const h = Math.ceil(room.fulldayRatePaise / room.hourlyRatePaise);
  return h < HOURS_PER_DAY ? h : null;
}

/**
 * GST rate (percent) for a stay. With basis `room_day_price` the room's
 * full-day price is tested against the threshold (plan §7 Q1 default); with
 * `charged_amount` the amount charged per day is tested. Multi-day: the rate
 * is tested per day and the extra hours use the same rate as the day.
 */
export function gstRateFor(room: PricingRoom, stay: StayPrice, gst: GstSettings): number {
  let perDayPaise: number;
  if (gst.gstHourlyBasis === 'room_day_price') {
    perDayPaise = room.fulldayRatePaise ?? (room.hourlyRatePaise ?? 0) * HOURS_PER_DAY;
  } else if (stay.fullDays > 0) {
    perDayPaise = room.fulldayRatePaise ?? 0;
  } else {
    perDayPaise = stay.basePaise;
  }
  return perDayPaise <= gst.gstThresholdPaise ? gst.gstLowPct : gst.gstHighPct;
}

export function percentOf(amountPaise: number, pct: number): number {
  return Math.round((amountPaise * pct) / 100);
}

export function quote(
  room: PricingRoom,
  hours: number,
  gst: GstSettings,
  commissionPct: number,
): Quote {
  const stay = priceForHours(room, hours);
  const gstRatePct = gstRateFor(room, stay, gst);
  const gstPaise = percentOf(stay.basePaise, gstRatePct);
  const commissionPaise = percentOf(stay.basePaise, commissionPct);
  return {
    ...stay,
    gstRatePct,
    gstPaise,
    totalPaise: stay.basePaise + gstPaise,
    commissionPct,
    commissionPaise,
    ownerEarningsPaise: stay.basePaise - commissionPaise,
    capFromHours: capFromHours(room),
    snapshot: {
      model: 'capped_hourly_v1',
      hourlyRatePaise: room.hourlyRatePaise,
      fulldayRatePaise: room.fulldayRatePaise,
      hours: stay.hours,
      fullDays: stay.fullDays,
      extraHours: stay.extraHours,
      capApplied: stay.capApplied,
      gstBasis: gst.gstHourlyBasis,
      gstThresholdPaise: gst.gstThresholdPaise,
      gstRatePct,
      commissionPct,
    },
  };
}

export interface ExtensionQuote {
  hoursAdded: number;
  newTotalHours: number;
  /** Base price for the added hours: price(new total) − base already charged. Never negative. */
  amountPaise: number;
  gstRatePct: number;
  gstPaise: number;
  totalPaise: number;
  commissionPaise: number;
  capApplied: boolean;
}

/**
 * Extension price (plan §2): new price = price for the new total hours −
 * base already charged (original + earlier extensions). GST uses the
 * booking's saved rate so one stay never mixes slabs.
 */
export function quoteExtension(
  room: PricingRoom,
  currentHours: number,
  hoursAdded: number,
  baseAlreadyChargedPaise: number,
  gstRatePct: number,
  commissionPct: number,
): ExtensionQuote {
  assertWholeHours(hoursAdded);
  const next = priceForHours(room, currentHours + hoursAdded);
  const amountPaise = Math.max(0, next.basePaise - baseAlreadyChargedPaise);
  const gstPaise = percentOf(amountPaise, gstRatePct);
  return {
    hoursAdded,
    newTotalHours: currentHours + hoursAdded,
    amountPaise,
    gstRatePct,
    gstPaise,
    totalPaise: amountPaise + gstPaise,
    commissionPaise: percentOf(amountPaise, commissionPct),
    capApplied: next.capApplied,
  };
}

/** Owner rate rules (plan §2, choice 2). Returns a list of problems; empty = valid. */
export function validateRates(
  hourlyRatePaise: number | null | undefined,
  fulldayRatePaise: number | null | undefined,
  rules: RateRules,
): string[] {
  const errors: string[] = [];
  const rupees = (p: number) => `₹${Math.round(p / 100).toLocaleString('en-IN')}`;
  if (hourlyRatePaise != null) {
    if (!Number.isInteger(hourlyRatePaise)) errors.push('Hourly rate must be a whole amount in paise.');
    if (hourlyRatePaise < rules.hourlyRateMinPaise || hourlyRatePaise > rules.hourlyRateMaxPaise) {
      errors.push(
        `Hourly rate must be between ${rupees(rules.hourlyRateMinPaise)} and ${rupees(rules.hourlyRateMaxPaise)}.`,
      );
    }
  }
  if (fulldayRatePaise != null && !Number.isInteger(fulldayRatePaise)) {
    errors.push('Full-day price must be a whole amount in paise.');
  }
  if (hourlyRatePaise != null && fulldayRatePaise != null) {
    const min = Math.ceil(hourlyRatePaise * rules.dayToHourlyMinRatio);
    if (fulldayRatePaise < min) {
      errors.push(
        `Full-day price must be at least ${rules.dayToHourlyMinRatio}× the hourly rate (${rupees(min)} or more).`,
      );
    }
  }
  if (hourlyRatePaise == null && fulldayRatePaise == null) {
    errors.push('Set an hourly rate, a full-day price, or both.');
  }
  return errors;
}
