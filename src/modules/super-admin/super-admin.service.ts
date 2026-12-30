import { PrismaService } from '../database/prisma.service';
import { DirectorySort, HOTEL_GROUPS, HotelGroup, OwnersQueryDto, PropertiesQueryDto, UpdatePlatformUserDto, UsersQueryDto, UserType } from './dto/directory.dto';
import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { GlobalRole, PlatformSettings, Prisma, PropertyRole, PropertyStatus, User, UserStatus } from '@prisma/client';
import * as bcrypt from 'bcrypt';
import { randomBytes } from 'crypto';
import { CreateAdminDto } from './dto/create-admin.dto';
import { UpdateSettingsDto } from './dto/update-settings.dto';
import { AdminListResult, PlatformStats, SuperAdminRepository } from './super-admin.repository';

@Injectable()
export class SuperAdminService {
  constructor(private readonly repo: SuperAdminRepository, private readonly prisma: PrismaService) {}

  /** Ids of everyone who owns a hotel row (applicants included, who have no OWNER role yet). */
  private async ownerIds(): Promise<string[]> {
    const rows = await this.prisma.property.findMany({ select: { ownerId: true }, distinct: ['ownerId'] });
    return rows.map(r => r.ownerId);
  }

  private static userTypeWhere(type: UserType | undefined, ownerIds: string[]): Prisma.UserWhereInput {
    const isOwner: Prisma.UserWhereInput = { OR: [{ id: { in: ownerIds } }, { propertyRoles: { some: { role: PropertyRole.OWNER } } }] };
    switch (type) {
      case 'owners':
        return isOwner;
      case 'hotel_staff':
        return { AND: [{ globalRole: GlobalRole.USER }, { propertyRoles: { some: { role: { not: PropertyRole.OWNER } } } }, { NOT: isOwner }] };
      case 'guests':
        return { AND: [{ globalRole: GlobalRole.USER }, { propertyRoles: { none: {} } }, { id: { notIn: ownerIds } }] };
      case 'platform':
        return { globalRole: { in: [GlobalRole.ADMIN, GlobalRole.SUPPORT, GlobalRole.SUPER_ADMIN] } };
      default:
        return {};
    }
  }

  private static searchUsers(q?: string): Prisma.UserWhereInput {
    return q ? { OR: (['name', 'email', 'phone'] as const).map(field => ({ [field]: { contains: q, mode: 'insensitive' as const } })) } : {};
  }

  private static statusWhere(status?: UserStatus): Prisma.UserWhereInput {
    return status ? { status } : { status: { not: UserStatus.deleted } };
  }

  private static userOrder(sort?: DirectorySort): Prisma.UserOrderByWithRelationInput {
    if (sort === 'oldest') return { createdAt: 'asc' };
    if (sort === 'name') return { name: 'asc' };
    return { createdAt: 'desc' };
  }

  /** Hotel names for a set of ids, so lists never show a raw id. */
  private async hotelsById(ids: string[]) {
    if (!ids.length) return new Map<string, { id: string; name: string; city: string | null; status: string }>();
    const rows = await this.prisma.property.findMany({ where: { id: { in: ids } }, select: { id: true, name: true, city: true, status: true } });
    return new Map(rows.map(r => [r.id, r]));
  }

  async users(query: UsersQueryDto) {
    const ownerIds = await this.ownerIds();
    const base: Prisma.UserWhereInput = SuperAdminService.searchUsers(query.q);
    const where: Prisma.UserWhereInput = {
      AND: [
        base,
        query.globalRole ? { globalRole: query.globalRole } : {},
        SuperAdminService.userTypeWhere(query.type, ownerIds),
        SuperAdminService.statusWhere(query.status),
      ],
    };
    const countFor = (type: UserType | undefined, status?: UserStatus) =>
      this.prisma.user.count({ where: { AND: [base, SuperAdminService.userTypeWhere(type, ownerIds), SuperAdminService.statusWhere(status)] } });
    const [rows, total, all, owners, hotelStaff, guests, platform, suspended, deleted] = await Promise.all([
      this.prisma.user.findMany({
        where,
        select: {
          id: true, name: true, email: true, phone: true, globalRole: true, status: true, createdAt: true,
          propertyRoles: { select: { propertyId: true, role: true } },
          sessions: { select: { createdAt: true }, orderBy: { createdAt: 'desc' }, take: 1 },
        },
        orderBy: SuperAdminService.userOrder(query.sort),
        skip: (query.page - 1) * query.limit,
        take: query.limit,
      }),
      this.prisma.user.count({ where }),
      countFor(undefined),
      countFor('owners'),
      countFor('hotel_staff'),
      countFor('guests'),
      countFor('platform'),
      countFor(undefined, UserStatus.suspended),
      countFor(undefined, UserStatus.deleted),
    ]);
    const owned = rows.length
      ? await this.prisma.property.findMany({ where: { ownerId: { in: rows.map(r => r.id) } }, select: { id: true, ownerId: true } })
      : [];
    const hotels = await this.hotelsById([...new Set([...rows.flatMap(r => r.propertyRoles.map(m => m.propertyId)), ...owned.map(o => o.id)])]);
    const items = rows.map(({ sessions, ...u }) => {
      const list = new Map<string, { propertyId: string; propertyName: string; city: string | null; propertyStatus: string; role: string }>();
      for (const o of owned.filter(o => o.ownerId === u.id)) {
        const h = hotels.get(o.id);
        if (h) list.set(o.id, { propertyId: o.id, propertyName: h.name, city: h.city, propertyStatus: h.status, role: PropertyRole.OWNER });
      }
      for (const m of u.propertyRoles) {
        const h = hotels.get(m.propertyId);
        if (h && !list.has(m.propertyId)) list.set(m.propertyId, { propertyId: m.propertyId, propertyName: h.name, city: h.city, propertyStatus: h.status, role: m.role });
      }
      return { ...u, hotels: [...list.values()], lastActiveAt: sessions[0]?.createdAt ?? null };
    });
    return {
      items,
      total,
      page: query.page,
      limit: query.limit,
      counts: { all, owners, hotel_staff: hotelStaff, guests, platform, suspended, deleted },
    };
  }

  /** Owners and applicants, each with their hotels. */
  async owners(query: OwnersQueryDto) {
    const ownerIds = await this.ownerIds();
    const base: Prisma.UserWhereInput = { AND: [SuperAdminService.searchUsers(query.q), SuperAdminService.userTypeWhere('owners', ownerIds)] };
    const where: Prisma.UserWhereInput = { AND: [base, SuperAdminService.statusWhere(query.status)] };
    const [rows, total, all, suspended] = await Promise.all([
      this.prisma.user.findMany({
        where,
        select: {
          id: true, name: true, email: true, phone: true, status: true, createdAt: true,
          propertyRoles: { where: { role: PropertyRole.OWNER }, select: { propertyId: true } },
          sessions: { select: { createdAt: true }, orderBy: { createdAt: 'desc' }, take: 1 },
        },
        orderBy: SuperAdminService.userOrder(query.sort),
        skip: (query.page - 1) * query.limit,
        take: query.limit,
      }),
      this.prisma.user.count({ where }),
      this.prisma.user.count({ where: { AND: [base, SuperAdminService.statusWhere()] } }),
      this.prisma.user.count({ where: { AND: [base, { status: UserStatus.suspended }] } }),
    ]);
    const ids = rows.map(r => r.id);
    const ownedRows = ids.length
      ? await this.prisma.property.findMany({
          where: { OR: [{ ownerId: { in: ids } }, { id: { in: rows.flatMap(r => r.propertyRoles.map(m => m.propertyId)) } }] },
          select: { id: true, name: true, city: true, status: true, ownerId: true, createdAt: true },
          orderBy: { createdAt: 'asc' },
        })
      : [];
    const items = rows.map(({ sessions, propertyRoles, ...u }) => {
      const roleIds = new Set(propertyRoles.map(m => m.propertyId));
      const mine = ownedRows.filter(p => p.ownerId === u.id || roleIds.has(p.id));
      return {
        ...u,
        lastActiveAt: sessions[0]?.createdAt ?? null,
        hotels: mine.map(({ id, name, city, status }) => ({ id, name, city, status })),
        liveHotels: mine.filter(p => p.status === 'approved').length,
      };
    });
    return { items, total, page: query.page, limit: query.limit, counts: { all, active: all - suspended, suspended } };
  }
  async updateUser(id: string, callerId: string, dto: UpdatePlatformUserDto) {
    if (id === callerId) throw new ForbiddenException('Cannot change your own platform role or status');
    const user = await this.prisma.user.findUnique({ where: { id } });
    if (!user) throw new NotFoundException('User not found');
    const updated = await this.prisma.$transaction(async tx => {
      const result = await tx.user.update({ where: { id }, data: dto, select: { id: true, name: true, email: true, phone: true, globalRole: true, status: true } });
      await tx.session.updateMany({ where: { userId: id, revokedAt: null }, data: { revokedAt: new Date() } });
      return result;
    });
    return updated;
  }
  async properties(query: PropertiesQueryDto) {
    const base: Prisma.PropertyWhereInput = {
      AND: [
        query.q ? { OR: [{ name: { contains: query.q, mode: 'insensitive' as const } }, { city: { contains: query.q, mode: 'insensitive' as const } }] } : {},
        query.city ? { city: { equals: query.city, mode: 'insensitive' as const } } : {},
      ],
    };
    const inGroup = (group: HotelGroup): Prisma.PropertyWhereInput => ({ status: { in: [...HOTEL_GROUPS[group]] as PropertyStatus[] } });
    const where: Prisma.PropertyWhereInput = { AND: [base, query.group ? inGroup(query.group) : {}] };
    const orderBy: Prisma.PropertyOrderByWithRelationInput =
      query.sort === 'oldest' ? { createdAt: 'asc' } : query.sort === 'name' ? { name: 'asc' } : { createdAt: 'desc' };
    const groups = Object.keys(HOTEL_GROUPS) as HotelGroup[];
    const [[properties, total, all], groupCounts] = await Promise.all([
      Promise.all([
        this.prisma.property.findMany({
          where,
          select: { id: true, name: true, city: true, state: true, ownerId: true, status: true, isActive: true, commissionPctOverride: true, gstRegistered: true, createdAt: true, submittedAt: true },
          orderBy,
          skip: (query.page - 1) * query.limit,
          take: query.limit,
        }),
        this.prisma.property.count({ where }),
        this.prisma.property.count({ where: base }),
      ]),
      Promise.all(groups.map(g => this.prisma.property.count({ where: { AND: [base, inGroup(g)] } }))),
    ]);
    const owners = await this.prisma.user.findMany({ where: { id: { in: properties.map(p => p.ownerId) } }, select: { id: true, name: true, email: true, phone: true } });
    return {
      items: properties.map(({ commissionPctOverride, ...p }) => ({ ...p, commissionPct: commissionPctOverride == null ? null : Number(commissionPctOverride), owner: owners.find(o => o.id === p.ownerId) })),
      total,
      page: query.page,
      limit: query.limit,
      counts: { all, ...Object.fromEntries(groups.map((g, i) => [g, groupCounts[i]])) },
    };
  }
  async suspendHotel(id: string, suspended: boolean) {
    const result = await this.prisma.property.updateMany({ where: { id, status: suspended ? 'approved' : 'suspended' }, data: { status: suspended ? 'suspended' : 'approved' } });
    if (!result.count) throw new ConflictException('Only approved hotels can be suspended; only suspended hotels can be restored');
    return { success: true };
  }

  getStats(): Promise<PlatformStats> {
    return this.repo.getStats();
  }

  listAdmins(page: number, limit: number): Promise<AdminListResult> {
    return this.repo.listAdmins(page, limit);
  }

  async createAdmin(dto: CreateAdminDto): Promise<User> {
    if (!dto.email) {
      throw new BadRequestException('Email is required to create an admin account');
    }
    const tempPassword = randomBytes(8).toString('hex');
    const passwordHash = await bcrypt.hash(tempPassword, 12);

    try {
      return await this.repo.createAdmin({
        name: dto.name,
        phone: dto.phone,
        email: dto.email,
        passwordHash,
        globalRole: GlobalRole.ADMIN,
        status: UserStatus.active,
        isPhoneVerified: false,
        isEmailVerified: false,
      });
    } catch (err: unknown) {
      const pgErr = err as { code?: string };
      if (pgErr.code === 'P2002') {
        throw new ConflictException('A user with this phone or email already exists');
      }
      throw err;
    }
  }

  async toggleAdminStatus(
    targetId: string,
    callerId: string,
    status: UserStatus,
  ): Promise<User> {
    if (targetId === callerId) {
      throw new ForbiddenException('Cannot change the status of your own account');
    }

    const target = await this.repo.findUserById(targetId);
    if (!target) {
      throw new NotFoundException('Admin user not found');
    }
    if (target.globalRole === GlobalRole.SUPER_ADMIN) {
      throw new ForbiddenException('Cannot change the status of a Super Admin account');
    }
    if (target.globalRole === GlobalRole.USER) {
      throw new ForbiddenException('Target is not an admin account');
    }

    return this.repo.updateUserStatus(targetId, status);
  }

  getSettings(): Promise<PlatformSettings> {
    return this.repo.getSettings();
  }

  /**
   * Cross-field rules are checked against the values that will be saved
   * (the update merged over the current settings): hourly min ≤ max and the
   * low GST rate ≤ the high one.
   */
  async updateSettings(dto: UpdateSettingsDto, callerId: string): Promise<PlatformSettings> {
    const touchesRates = dto.hourlyRateMinPaise !== undefined || dto.hourlyRateMaxPaise !== undefined;
    const touchesGst = dto.gstLowPct !== undefined || dto.gstHighPct !== undefined;
    if (touchesRates || touchesGst) {
      const current = await this.repo.getSettings();
      const min = dto.hourlyRateMinPaise ?? current.hourlyRateMinPaise;
      const max = dto.hourlyRateMaxPaise ?? current.hourlyRateMaxPaise;
      if (min > max) {
        throw new BadRequestException('hourlyRateMinPaise cannot be more than hourlyRateMaxPaise.');
      }
      const low = dto.gstLowPct ?? Number(current.gstLowPct);
      const high = dto.gstHighPct ?? Number(current.gstHighPct);
      if (low > high) {
        throw new BadRequestException('gstLowPct cannot be more than gstHighPct.');
      }
    }
    if (dto.festivalMaxRaisePct !== undefined || dto.festivalPresetPercents !== undefined) {
      const current = await this.repo.getSettings();
      const max = dto.festivalMaxRaisePct ?? current.festivalMaxRaisePct;
      const presets = dto.festivalPresetPercents ?? current.festivalPresetPercents;
      const over = presets.filter((p) => p > max);
      if (over.length) {
        throw new BadRequestException(
          `Ready-made festival increases can't be above the ${max}% limit (${over.map((p) => `${p}%`).join(', ')}).`,
        );
      }
      if (dto.festivalPresetPercents) dto.festivalPresetPercents = [...dto.festivalPresetPercents].sort((a, b) => a - b);
    }
    return this.repo.updateSettings({
      ...dto,
      updatedBy: callerId,
    });
  }

  /**
   * A hotel's own commission rate for app bookings, or null for the platform
   * default. Bookings already made keep the commission they were made with.
   */
  async setHotelCommission(id: string, commissionPct: number | null) {
    const exists = await this.prisma.property.findUnique({ where: { id }, select: { id: true } });
    if (!exists) throw new NotFoundException('Property not found');
    const row = await this.prisma.property.update({
      where: { id },
      data: { commissionPctOverride: commissionPct },
      select: { id: true, name: true, commissionPctOverride: true },
    });
    return { id: row.id, name: row.name, commissionPct: row.commissionPctOverride == null ? null : Number(row.commissionPctOverride) };
  }

  /**
   * Is the hotel registered for GST? A registered hotel pays the GST on its
   * app bookings and EzyHotels collects TCS; otherwise EzyHotels pays the GST
   * under section 9(5). Applies to bookings made from now on.
   */
  async setHotelGst(id: string, gstRegistered: boolean) {
    const exists = await this.prisma.property.findUnique({ where: { id }, select: { id: true } });
    if (!exists) throw new NotFoundException('Property not found');
    return this.prisma.property.update({ where: { id }, data: { gstRegistered }, select: { id: true, name: true, gstRegistered: true } });
  }
}
