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
}
