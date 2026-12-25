import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../database/prisma.service';
import {
  ExtensionQuote,
  GstBasis,
  GstSettings,
  PricingRoom,
  Quote,
  RateRules,
  quote,
  quoteExtension,
  validateRates,
} from './pricing';
import { AppliedRule, PriceRuleLike, dateOnly, festivalRoom, istDate, pickRule } from './price-rules';

export interface PricingConfig extends GstSettings, RateRules {
  commissionPct: number;
  walkInCommissionPct: number;
  minBookingHours: number; // platform floor
  maxStayDays: number;
  shortStayHoldMinutes: number;
}

/** Reads PlatformSettings and applies the pure pricing rules in ./pricing.ts. */
@Injectable()
export class PricingService {
  constructor(private readonly prisma: PrismaService) {}

  async getConfig(): Promise<PricingConfig> {
    const s = await this.prisma.platformSettings.upsert({
      where: { id: 'singleton' },
      create: { id: 'singleton' },
      update: {},
    });
    const basis: GstBasis = s.gstHourlyBasis === 'charged_amount' ? 'charged_amount' : 'room_day_price';
    return {
      commissionPct: Number(s.commissionPct),
      walkInCommissionPct: Number(s.walkInCommissionPct),
      minBookingHours: s.minBookingHours,
      maxStayDays: s.maxStayDays,
      shortStayHoldMinutes: s.shortStayHoldMinutes,
      hourlyRateMinPaise: s.hourlyRateMinPaise,
      hourlyRateMaxPaise: s.hourlyRateMaxPaise,
      dayToHourlyMinRatio: Number(s.dayToHourlyMinRatio),
      gstThresholdPaise: s.gstThresholdPaise,
      gstLowPct: Number(s.gstLowPct),
      gstHighPct: Number(s.gstHighPct),
      gstHourlyBasis: basis,
    };
  }

  async quote(room: PricingRoom, hours: number, opts: { walkIn?: boolean } = {}): Promise<Quote> {
    const cfg = await this.getConfig();
    return quote(room, hours, cfg, opts.walkIn ? cfg.walkInCommissionPct : cfg.commissionPct);
  }

  quoteWith(cfg: PricingConfig, room: PricingRoom, hours: number, opts: { walkIn?: boolean } = {}): Quote {
    return quote(room, hours, cfg, opts.walkIn ? cfg.walkInCommissionPct : cfg.commissionPct);
  }

  extensionWith(
    cfg: PricingConfig,
    room: PricingRoom,
    currentHours: number,
    hoursAdded: number,
    baseAlreadyChargedPaise: number,
    gstRatePct: number,
    opts: { walkIn?: boolean } = {},
  ): ExtensionQuote {
    return quoteExtension(
      room,
      currentHours,
      hoursAdded,
      baseAlreadyChargedPaise,
      gstRatePct,
      opts.walkIn ? cfg.walkInCommissionPct : cfg.commissionPct,
    );
  }

  async validateRates(hourlyRatePaise: number | null | undefined, fulldayRatePaise: number | null | undefined) {
    return validateRates(hourlyRatePaise, fulldayRatePaise, await this.getConfig());
  }

  // ─── Festival pricing ─────────────────────────────────────────────────────

  /** Active price rules of a property that touch IST dates [from, to]. */
  async activeRules(propertyId: string, from: string, to: string = from): Promise<PriceRuleLike[]> {
    const rows = await this.prisma.priceRule.findMany({
      where: {
        propertyId,
        isActive: true,
        startsOn: { lte: new Date(`${to}T00:00:00Z`) },
        endsOn: { gte: new Date(`${from}T00:00:00Z`) },
      },
      orderBy: { createdAt: 'asc' },
    });
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      roomTypeId: r.roomTypeId,
      startsOn: dateOnly(r.startsOn),
      endsOn: dateOnly(r.endsOn),
      mode: r.mode,
      percent: r.percent,
      hourlyRatePaise: r.hourlyRatePaise,
      fulldayRatePaise: r.fulldayRatePaise,
      isActive: r.isActive,
    }));
  }

  /**
   * The room type as priced for a stay that checks in at `at`: its festival
   * prices when a rule covers that IST date, otherwise its normal prices.
   */
  async roomOn<T extends PricingRoom & { id: string; propertyId: string }>(
    room: T,
    at: Date,
    cfg: RateRules,
    rules?: PriceRuleLike[],
  ): Promise<{ room: T; rule: AppliedRule | null }> {
    const date = istDate(at);
    const list = rules ?? (await this.activeRules(room.propertyId, date));
    const rule = pickRule(list, room.id, date);
    if (!rule) return { room, rule: null };
    return { room: { ...room, ...festivalRoom(room, rule, cfg) }, rule: { id: rule.id, name: rule.name } };
  }
}
