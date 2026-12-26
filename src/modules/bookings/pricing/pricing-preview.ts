/**
 * Owner price-editor preview (POST /pricing/preview): rate-rule problems plus
 * the capped price for a few stay lengths, before the owner saves.
 * Pure: no Nest, no Prisma.
 */
import { type GstSettings, PricingError, type Quote, type RateRules, capFromHours, quote, validateRates } from './pricing';

export type PublicQuote = Omit<Quote, 'snapshot'>;

/** Drop the internal snapshot from a quote before it leaves the server. */
export function publicQuote(q: Quote): PublicQuote {
  const { snapshot: _snapshot, ...rest } = q;
  return rest;
}

/** The commission fields, which only the hotel's owner and EzyHotels staff see. */
export const COMMISSION_FIELDS = ['commissionPct', 'commissionPaise', 'ownerEarningsPaise'] as const;

export type GuestQuote<T> = Omit<T, (typeof COMMISSION_FIELDS)[number] | 'snapshot'>;

/**
 * A price as guests, the desk and the public see it: no commission or owner
 * earnings, as on other booking sites (the commission is between the hotel
 * and EzyHotels).
 */
export function withoutCommission<T extends object>(q: T): GuestQuote<T> {
  const out = { ...q } as Record<string, unknown>;
  for (const k of COMMISSION_FIELDS) delete out[k];
  delete out.snapshot;
  return out as GuestQuote<T>;
}

export interface PreviewInput {
  hourlyRatePaise?: number | null;
  fulldayRatePaise?: number | null;
  hours: number[];
  minBookingHours?: number | null;
}

export interface PreviewResult {
  errors: string[];
  capFromHours: number | null;
  quotes: PublicQuote[];
}

export function previewPrices(
  input: PreviewInput,
  rules: RateRules & GstSettings,
  commissionPct: number,
): PreviewResult {
  const room = {
    hourlyRatePaise: input.hourlyRatePaise ?? null,
    fulldayRatePaise: input.fulldayRatePaise ?? null,
  };
  const errors = validateRates(room.hourlyRatePaise, room.fulldayRatePaise, rules);
  const quotes: PublicQuote[] = [];
  if (room.hourlyRatePaise == null && room.fulldayRatePaise == null) {
    return { errors, capFromHours: null, quotes };
  }
  const seen = new Set<number>();
  for (const h of input.hours) {
    if (seen.has(h)) continue;
    seen.add(h);
    if (input.minBookingHours != null && h < input.minBookingHours && h < 24) {
      errors.push(`${h} h is shorter than the minimum stay of ${input.minBookingHours} h.`);
      continue;
    }
    try {
      quotes.push(publicQuote(quote(room, h, rules, commissionPct)));
    } catch (err) {
      if (err instanceof PricingError) {
        errors.push(`${h} h: ${err.message}`);
        continue;
      }
      throw err;
    }
  }
  return { errors, capFromHours: capFromHours(room), quotes };
}
