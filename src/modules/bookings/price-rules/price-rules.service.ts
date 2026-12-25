import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { PriceRule, Prisma, RoomType } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import { roomTypeName } from '../../desk/desk-rules';
import { PricingConfig, PricingService } from '../pricing/pricing.service';
import { FestivalDatesService } from './festival-dates.service';
import { validateRates } from '../pricing/pricing';
import {
  FestivalLimits,
  PriceRuleLike,
  dateOnly,
  festivalRoom,
  fixedPriceProblems,
  istDate,
  rangesOverlap,
  ruleProblems,
} from '../pricing/price-rules';
import { CreatePriceRuleDto, UpdatePriceRuleDto } from './price-rules.dto';

type RuleInput = Omit<PriceRuleLike, 'id'> & { presetKey?: string | null };

/** Owner-set festival prices for one hotel (see pricing/price-rules.ts). */
@Injectable()
export class PriceRulesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly pricing: PricingService,
    private readonly festivals: FestivalDatesService,
  ) {}

  /** Rules (with each room type's normal and festival prices) and the ready-made festivals. */
  async list(propertyId: string) {
    const today = istDate(new Date());
    const [rules, roomTypes, cfg, festivals] = await Promise.all([
      this.prisma.priceRule.findMany({ where: { propertyId }, orderBy: [{ startsOn: 'asc' }, { createdAt: 'asc' }] }),
      this.roomTypes(propertyId),
      this.pricing.getConfig(),
      this.festivals.upcoming(today),
    ]);
    const limits = this.limits(cfg);
    const views = rules.map((r) => this.view(r, roomTypes, cfg));
    const presets = festivals.map((p) => {
      const rule = rules.find((r) => r.presetKey === p.key);
      return { key: p.key, name: p.name, startsOn: p.startsOn, endsOn: p.endsOn, ruleId: rule?.id ?? null, enabled: !!rule && rule.isActive };
    });
    return {
      today,
      maxRaisePct: limits.maxRaisePct,
      presetPercents: limits.presetPercents,
      defaultPresetPercent: limits.presetPercents[0] ?? null,
      rules: views,
      presets,
      roomTypes: roomTypes.map((rt) => ({
        id: rt.id,
        name: roomTypeName(rt.type),
        hourlyRatePaise: rt.hourlyRatePaise,
        fulldayRatePaise: rt.fulldayRatePaise,
      })),
    };
  }

  async create(propertyId: string, dto: CreatePriceRuleDto, userId: string) {
    const input: RuleInput = {
      name: dto.name.trim(),
      roomTypeId: dto.roomTypeId ?? null,
      startsOn: dto.startsOn,
      endsOn: dto.endsOn,
      mode: dto.mode,
      percent: dto.mode === 'percent' ? (dto.percent ?? null) : null,
      hourlyRatePaise: dto.mode === 'fixed' ? (dto.hourlyRatePaise ?? null) : null,
      fulldayRatePaise: dto.mode === 'fixed' ? (dto.fulldayRatePaise ?? null) : null,
      isActive: dto.isActive ?? true,
    };
    await this.check(propertyId, input, null);
    const row = await this.prisma.priceRule.create({ data: this.data(propertyId, input, userId) });
    return this.viewOne(row);
  }

  async update(propertyId: string, ruleId: string, dto: UpdatePriceRuleDto) {
    const current = await this.ruleOrThrow(propertyId, ruleId);
    const mode = dto.mode ?? current.mode;
    const merged: RuleInput = {
      name: (dto.name ?? current.name).trim(),
      roomTypeId: dto.roomTypeId !== undefined ? dto.roomTypeId : current.roomTypeId,
      startsOn: dto.startsOn ?? dateOnly(current.startsOn),
      endsOn: dto.endsOn ?? dateOnly(current.endsOn),
      mode,
      percent: mode === 'percent' ? (dto.percent !== undefined ? dto.percent : current.percent) : null,
      hourlyRatePaise:
        mode === 'fixed' ? (dto.hourlyRatePaise !== undefined ? dto.hourlyRatePaise : current.hourlyRatePaise) : null,
      fulldayRatePaise:
        mode === 'fixed' ? (dto.fulldayRatePaise !== undefined ? dto.fulldayRatePaise : current.fulldayRatePaise) : null,
      isActive: dto.isActive ?? current.isActive,
    };
    await this.check(propertyId, merged, ruleId);
    const row = await this.prisma.priceRule.update({
      where: { id: ruleId },
      data: {
        name: merged.name,
        roomTypeId: merged.roomTypeId,
        startsOn: new Date(`${merged.startsOn}T00:00:00Z`),
        endsOn: new Date(`${merged.endsOn}T00:00:00Z`),
        mode: merged.mode,
        percent: merged.percent,
        hourlyRatePaise: merged.hourlyRatePaise,
        fulldayRatePaise: merged.fulldayRatePaise,
        isActive: merged.isActive,
      },
    });
    return this.viewOne(row);
  }

  async remove(propertyId: string, ruleId: string) {
    await this.ruleOrThrow(propertyId, ruleId);
    await this.prisma.priceRule.delete({ where: { id: ruleId } });
    return { deleted: true };
  }

  /** Switch a ready-made festival on: a rule for every room type, editable afterwards. */
  async enablePreset(propertyId: string, key: string, percent: number | undefined, userId: string) {
    const preset = await this.festivals.byKey(key);
    if (!preset || !preset.isActive) throw new NotFoundException('Festival not found');
    if (preset.endsOn < istDate(new Date())) throw new BadRequestException('This festival has already passed.');
    const limits = this.limits(await this.pricing.getConfig());
    const firstPercent = limits.presetPercents[0];
    if (percent === undefined && firstPercent === undefined) {
      throw new BadRequestException('There are no ready-made increases yet. Add your own festival price instead.');
    }
    const existing = await this.prisma.priceRule.findFirst({ where: { propertyId, presetKey: key } });
    if (existing) {
      if (existing.isActive && percent === undefined) return this.viewOne(existing);
      return this.update(propertyId, existing.id, {
        isActive: true,
        ...(percent !== undefined && existing.mode === 'percent' ? { percent } : {}),
      });
    }
    const input: RuleInput = {
      name: preset.name,
      roomTypeId: null,
      startsOn: preset.startsOn,
      endsOn: preset.endsOn,
      mode: 'percent',
      percent: percent ?? firstPercent,
      hourlyRatePaise: null,
      fulldayRatePaise: null,
      isActive: true,
      presetKey: key,
    };
    await this.check(propertyId, input, null);
    try {
      const row = await this.prisma.priceRule.create({ data: this.data(propertyId, input, userId) });
      return this.viewOne(row);
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        throw new ConflictException('This festival is already switched on.');
      }
      throw err;
    }
  }

  async disablePreset(propertyId: string, key: string) {
    const existing = await this.prisma.priceRule.findFirst({ where: { propertyId, presetKey: key } });
    if (!existing) return { deleted: false };
    await this.prisma.priceRule.delete({ where: { id: existing.id } });
    return { deleted: true };
  }

  // ─── helpers ──────────────────────────────────────────────────────────────

  private limits(cfg: Pick<PricingConfig, 'festivalMaxRaisePct' | 'festivalPresetPercents'>): FestivalLimits {
    return {
      maxRaisePct: cfg.festivalMaxRaisePct,
      presetPercents: cfg.festivalPresetPercents.filter((p) => p <= cfg.festivalMaxRaisePct),
    };
  }

  private async check(propertyId: string, input: RuleInput, selfId: string | null): Promise<void> {
    const cfg = await this.pricing.getConfig();
    const limits = this.limits(cfg);
    const errors = ruleProblems(input, limits);
    if (errors.length === 0 && input.endsOn < istDate(new Date()) && input.isActive) {
      errors.push('The dates have already passed.');
    }
    const roomTypes = await this.roomTypes(propertyId);
    if (input.roomTypeId) {
      const rt = roomTypes.find((r) => r.id === input.roomTypeId);
      if (!rt) errors.push('Room type not found in this hotel.');
      else if (input.mode === 'fixed') {
        errors.push(...fixedPriceProblems(rt, input.hourlyRatePaise, input.fulldayRatePaise, limits.maxRaisePct));
        const f = festivalRoom(rt, { id: 'x', ...input }, null, limits.maxRaisePct);
        errors.push(...validateRates(f.hourlyRatePaise, f.fulldayRatePaise, cfg));
      }
    }
    if (errors.length) throw new BadRequestException([...new Set(errors)]);
    if (!input.isActive) return;
    const others = await this.prisma.priceRule.findMany({
      where: { propertyId, isActive: true, roomTypeId: input.roomTypeId ?? null, NOT: selfId ? { id: selfId } : undefined },
    });
    const clash = others.find((o) => rangesOverlap(input, { startsOn: dateOnly(o.startsOn), endsOn: dateOnly(o.endsOn) }));
    if (clash) {
      const scope = input.roomTypeId ? 'this room type' : 'every room type';
      throw new ConflictException(`These dates overlap "${clash.name}", which already sets prices for ${scope}.`);
    }
  }

  private data(propertyId: string, input: RuleInput, userId: string): Prisma.PriceRuleUncheckedCreateInput {
    return {
      propertyId,
      roomTypeId: input.roomTypeId,
      name: input.name,
      startsOn: new Date(`${input.startsOn}T00:00:00Z`),
      endsOn: new Date(`${input.endsOn}T00:00:00Z`),
      mode: input.mode,
      percent: input.percent,
      hourlyRatePaise: input.hourlyRatePaise,
      fulldayRatePaise: input.fulldayRatePaise,
      presetKey: input.presetKey ?? null,
      isActive: input.isActive,
      createdById: userId,
    };
  }

  private async ruleOrThrow(propertyId: string, ruleId: string): Promise<PriceRule> {
    const rule = await this.prisma.priceRule.findFirst({ where: { id: ruleId, propertyId } });
    if (!rule) throw new NotFoundException('Festival price not found');
    return rule;
  }

  private roomTypes(propertyId: string): Promise<RoomType[]> {
    return this.prisma.roomType.findMany({ where: { propertyId }, orderBy: { createdAt: 'asc' } });
  }

  private async viewOne(row: PriceRule) {
    const [roomTypes, cfg] = await Promise.all([this.roomTypes(row.propertyId), this.pricing.getConfig()]);
    return this.view(row, roomTypes, cfg);
  }

  private view(row: PriceRule, roomTypes: RoomType[], cfg: PricingConfig) {
    const rule: PriceRuleLike = {
      id: row.id,
      name: row.name,
      roomTypeId: row.roomTypeId,
      startsOn: dateOnly(row.startsOn),
      endsOn: dateOnly(row.endsOn),
      mode: row.mode,
      percent: row.percent,
      hourlyRatePaise: row.hourlyRatePaise,
      fulldayRatePaise: row.fulldayRatePaise,
      isActive: row.isActive,
    };
    const covered = row.roomTypeId ? roomTypes.filter((rt) => rt.id === row.roomTypeId) : roomTypes;
    return {
      ...rule,
      presetKey: row.presetKey,
      roomTypeName: row.roomTypeId ? roomTypeName(covered[0]?.type ?? 'standard') : null,
      prices: covered.map((rt) => {
        const f = festivalRoom(rt, rule, cfg, cfg.festivalMaxRaisePct);
        return {
          roomTypeId: rt.id,
          name: roomTypeName(rt.type),
          normal: { hourlyRatePaise: rt.hourlyRatePaise, fulldayRatePaise: rt.fulldayRatePaise },
          festival: f,
        };
      }),
    };
  }
}
