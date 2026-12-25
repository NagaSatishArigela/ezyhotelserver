import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { FestivalDate, Prisma } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import { dateOnly, istDate, ruleProblems } from '../pricing/price-rules';

export interface FestivalDateView {
  id: string;
  key: string;
  name: string;
  startsOn: string;
  endsOn: string;
  isActive: boolean;
}

export interface FestivalDateInput {
  name?: string;
  startsOn?: string;
  endsOn?: string;
  isActive?: boolean;
}

const view = (f: FestivalDate): FestivalDateView => ({
  id: f.id,
  key: f.key,
  name: f.name,
  startsOn: dateOnly(f.startsOn),
  endsOn: dateOnly(f.endsOn),
  isActive: f.isActive,
});

/** "Diwali 2027" → "diwali-2027" (made unique with a number when needed). */
export function festivalKey(name: string): string {
  const base = name
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 34);
  return base || 'festival';
}

/** Festival dates the super admin keeps for every hotel (see FestivalDate). */
@Injectable()
export class FestivalDatesService {
  constructor(private readonly prisma: PrismaService) {}

  /** Every festival, for the super admin. */
  async all(): Promise<FestivalDateView[]> {
    const rows = await this.prisma.festivalDate.findMany({ orderBy: [{ startsOn: 'asc' }, { name: 'asc' }] });
    return rows.map(view);
  }

  /** Switched-on festivals whose dates haven't fully passed, for owners. */
  async upcoming(today: string = istDate(new Date())): Promise<FestivalDateView[]> {
    const rows = await this.prisma.festivalDate.findMany({
      where: { isActive: true, endsOn: { gte: new Date(`${today}T00:00:00Z`) } },
      orderBy: [{ startsOn: 'asc' }, { name: 'asc' }],
    });
    return rows.map(view);
  }

  async byKey(key: string): Promise<FestivalDateView | null> {
    const row = await this.prisma.festivalDate.findUnique({ where: { key } });
    return row ? view(row) : null;
  }

  async create(input: Required<Pick<FestivalDateInput, 'name' | 'startsOn' | 'endsOn'>> & FestivalDateInput): Promise<FestivalDateView> {
    const name = input.name.trim();
    this.check(name, input.startsOn, input.endsOn);
    const base = festivalKey(name);
    for (let n = 1; n <= 20; n++) {
      const key = n === 1 ? base : `${base}-${n}`;
      try {
        const row = await this.prisma.festivalDate.create({
          data: {
            key,
            name,
            startsOn: new Date(`${input.startsOn}T00:00:00Z`),
            endsOn: new Date(`${input.endsOn}T00:00:00Z`),
            isActive: input.isActive ?? true,
          },
        });
        return view(row);
      } catch (err) {
        if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') continue;
        throw err;
      }
    }
    throw new ConflictException('Choose a different festival name.');
  }

  /**
   * Changes a festival for future switch-ons. Hotels that already switched it
   * on keep their own copy of the dates, which they can edit.
   */
  async update(id: string, input: FestivalDateInput): Promise<FestivalDateView> {
    const current = await this.prisma.festivalDate.findUnique({ where: { id } });
    if (!current) throw new NotFoundException('Festival not found');
    const name = (input.name ?? current.name).trim();
    const startsOn = input.startsOn ?? dateOnly(current.startsOn);
    const endsOn = input.endsOn ?? dateOnly(current.endsOn);
    this.check(name, startsOn, endsOn);
    const row = await this.prisma.festivalDate.update({
      where: { id },
      data: {
        name,
        startsOn: new Date(`${startsOn}T00:00:00Z`),
        endsOn: new Date(`${endsOn}T00:00:00Z`),
        isActive: input.isActive ?? current.isActive,
      },
    });
    return view(row);
  }

  /** Removes a festival from the list. Hotels' own festival prices stay. */
  async remove(id: string): Promise<{ deleted: true }> {
    const current = await this.prisma.festivalDate.findUnique({ where: { id } });
    if (!current) throw new NotFoundException('Festival not found');
    await this.prisma.festivalDate.delete({ where: { id } });
    return { deleted: true };
  }

  private check(name: string, startsOn: string, endsOn: string): void {
    const errors: string[] = [];
    if (name.length < 2 || name.length > 80) errors.push('Give the festival a name of 2 to 80 characters.');
    // Same date rules as an owner's festival price (any increase passes here).
    errors.push(...ruleProblems({ startsOn, endsOn, mode: 'percent', percent: 1 }, { maxRaisePct: 100, presetPercents: [1] }));
    if (errors.length) throw new BadRequestException([...new Set(errors)]);
  }
}
