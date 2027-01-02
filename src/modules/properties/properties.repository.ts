import { amenityAliases } from './constants/amenities';
import { Injectable } from '@nestjs/common';
import {
  BookingStatus,
  ModerationAction,
  Prisma,
  Property,
  PropertyModerationLog,
  PropertyPhoto,
  PropertyRole,
  PropertyStatus,
  PropertyType,
  RoomType,
} from '@prisma/client';
import { PrismaService } from '../database/prisma.service';
import { occupiedUntil } from '../bookings/capacity';
import { CAPACITY_STATUSES, lockRoomType, withLockedTransaction } from '../bookings/bookings.repository';

export type PublicPropertySort = 'relevance' | 'price_asc' | 'price_desc' | 'newest';

export interface PublicPropertySearchParams {
  skip: number;
  take: number;
  propertyType?: PropertyType;
  city?: string;
  q?: string;
  amenities?: string[];
  minPricePaise?: number;
  maxPricePaise?: number;
  availability?: { checkInAt: Date; checkOutAt: Date };
  /** Only hotels whose minimum stay is at most this many hours (1 or 2). */
  minHoursMax?: number;
  sort: PublicPropertySort;
}

/** Owner rate rules from PlatformSettings (plan §2): paise bounds + day/hourly ratio. */
export interface RoomRateRules {
  hourlyRateMinPaise: number;
  hourlyRateMaxPaise: number;
  dayToHourlyMinRatio: number;
}

export interface FutureBookingRow {
  bookingRef: string;
  checkInAt: Date;
  checkOutAt: Date;
  blockedUntil: Date;
}

export type RoomUpdateOutcome =
  | { kind: 'updated'; room: RoomType }
  | { kind: 'not_found' }
  | { kind: 'below_out_of_order'; outOfOrderCount: number }
  | { kind: 'clash'; peak: number; rows: FutureBookingRow[] };

const ACTIVE_BOOKING_STATUSES = ['pending_payment', 'confirmed', 'checked_in'];

/** Escapes ILIKE wildcard characters so user input is matched literally. */
function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, (char) => `\\${char}`);
}

@Injectable()
export class PropertiesRepository {
  constructor(private readonly prisma: PrismaService) {}

  create(data: Prisma.PropertyCreateInput): Promise<Property> {
    return this.prisma.property.create({ data });
  }

  findById(id: string): Promise<Property | null> {
    return this.prisma.property.findUnique({ where: { id } });
  }

  update(id: string, data: Prisma.PropertyUpdateInput): Promise<Property> {
    return this.prisma.property.update({ where: { id }, data });
  }

  /** GET /admin/properties - moderation queue, paginated by status. */
  async findManyByStatus(
    status: PropertyStatus,
    skip: number,
    take: number,
  ): Promise<{ items: Property[]; total: number }> {
    const [items, total] = await this.prisma.$transaction([
      this.prisma.property.findMany({
        where: { status },
        orderBy: { submittedAt: 'asc' },
        skip,
        take,
      }),
      this.prisma.property.count({ where: { status } }),
    ]);
    return { items, total };
  }

  findRoomTypes(propertyId: string): Promise<RoomType[]> {
    return this.prisma.roomType.findMany({ where: { propertyId }, orderBy: { type: 'asc' } });
  }

  // Update a room only if it belongs to the given property (ownership scoping);
  // returns null when the room/property don't match so the service can 404.
  async updateRoomType(
    roomId: string,
    propertyId: string,
    data: Prisma.RoomTypeUpdateInput,
  ): Promise<RoomType | null> {
    const res = await this.prisma.roomType.updateMany({ where: { id: roomId, propertyId }, data });
    if (res.count === 0) return null;
    return this.prisma.roomType.findUnique({ where: { id: roomId } });
  }

  findRoomType(roomId: string, propertyId: string): Promise<RoomType | null> {
    return this.prisma.roomType.findFirst({ where: { id: roomId, propertyId } });
  }

  /** Rate rules from the PlatformSettings singleton (upserting defaults on first read). */
  async getRoomRateRules(): Promise<RoomRateRules> {
    const s = await this.prisma.platformSettings.upsert({
      where: { id: 'singleton' },
      create: { id: 'singleton' },
      update: {},
    });
    return {
      hourlyRateMinPaise: s.hourlyRateMinPaise,
      hourlyRateMaxPaise: s.hourlyRateMaxPaise,
      dayToHourlyMinRatio: Number(s.dayToHourlyMinRatio),
    };
  }

  /**
   * Room edit with the room-count guard (plan §3.7, CTO P1 #10). Under the same
   * per-room-type advisory lock the booking paths take (taken first, reads
   * after, READ COMMITTED — see withLockedTransaction), so a booking can't slip
   * in between the check and the update. When `newCount` lowers the count, every
   * stay still holding a room from `now` on — pending/confirmed/in-house stays
   * and completed stays inside their cleaning buffer — is loaded and
   * `guard(rows, newCount − outOfOrder)` decides: return the clashing rows to
   * refuse, or null.
   */
  async updateRoomTypeGuarded(
    roomId: string,
    propertyId: string,
    data: Prisma.RoomTypeUpdateInput,
    newCount: number | undefined,
    now: Date,
    guard: (rows: FutureBookingRow[], sellableAfter: number) => { peak: number; clashes: FutureBookingRow[] } | null,
  ): Promise<RoomUpdateOutcome> {
    return withLockedTransaction(this.prisma, async (tx) => {
      await lockRoomType(tx, roomId);
      const room = await tx.roomType.findFirst({ where: { id: roomId, propertyId } });
      if (!room) return { kind: 'not_found' as const };
      if (newCount !== undefined && newCount < room.count) {
        if (newCount < room.outOfOrderCount) {
          return { kind: 'below_out_of_order' as const, outOfOrderCount: room.outOfOrderCount };
        }
        const rows = await tx.booking.findMany({
          where: {
            roomTypeId: roomId,
            status: { in: CAPACITY_STATUSES },
            // Overdue in-house guests still occupy a room.
            OR: [{ blockedUntil: { gt: now } }, { status: BookingStatus.checked_in }],
          },
          select: { bookingRef: true, checkInAt: true, checkOutAt: true, blockedUntil: true, status: true },
          orderBy: { checkInAt: 'asc' },
        });
        const verdict = guard(
          rows.map(({ status, ...r }) => ({ ...r, blockedUntil: occupiedUntil({ ...r, status }, now) })),
          newCount - room.outOfOrderCount,
        );
        if (verdict) return { kind: 'clash' as const, peak: verdict.peak, rows: verdict.clashes };
      }
      const updated = await tx.roomType.update({ where: { id: roomId }, data });
      return { kind: 'updated' as const, room: updated };
    });
  }

  findPhotos(propertyId: string): Promise<PropertyPhoto[]> {
    return this.prisma.propertyPhoto.findMany({ where: { propertyId } });
  }

  /** Public property discovery (guest-facing) - approved + active only. */
  async findManyApproved(skip: number, take: number): Promise<{ items: Property[]; total: number }> {
    const where: Prisma.PropertyWhereInput = { status: PropertyStatus.approved, isActive: true };
    const [items, total] = await this.prisma.$transaction([
      this.prisma.property.findMany({ where, orderBy: { createdAt: 'desc' }, skip, take }),
      this.prisma.property.count({ where }),
    ]);
    return { items, total };
  }

  findApprovedById(id: string): Promise<Property | null> {
    return this.prisma.property.findFirst({
      where: { id, status: PropertyStatus.approved, isActive: true },
    });
  }

  /**
   * Public property search/discovery (M4): filterable, sortable, optionally
   * availability-aware. Implemented via raw SQL because price-range and
   * availability filters require aggregating `properties.room_types` and
   * `bookings.bookings`, which have no Prisma relation to `Property` per the
   * modular-monolith schema-isolation rule. Returns ids in final order;
   * callers re-fetch full rows and must preserve this order.
   */
  async searchApproved(params: PublicPropertySearchParams): Promise<{ ids: string[]; total: number }> {
    const conditions: Prisma.Sql[] = [
      Prisma.sql`p.status = 'approved' AND p.is_active = true`,
    ];

    if (params.city) {
      conditions.push(Prisma.sql`lower(p.city) = lower(${params.city})`);
    }

    if (params.propertyType) conditions.push(Prisma.sql`p.property_type::text = ${params.propertyType}`);
    for (const amenity of params.amenities ?? []) {
      conditions.push(Prisma.sql`EXISTS (
        SELECT 1 FROM unnest(p.amenities) AS entry(value)
        WHERE lower(entry.value) = ANY(${amenityAliases(amenity)}::text[])
      )`);
    }

    if (params.q) {
      const pattern = `%${escapeLikePattern(params.q)}%`;
      conditions.push(Prisma.sql`(
        p.name ILIKE ${pattern}
        OR coalesce(p.description, '') ILIKE ${pattern}
        OR coalesce(p.landmark, '') ILIKE ${pattern}
        OR coalesce(p.city, '') ILIKE ${pattern}
      )`);
    }

    if (params.minPricePaise != null) {
      conditions.push(Prisma.sql`r.min_hourly_rate_paise >= ${params.minPricePaise}`);
    }

    if (params.maxPricePaise != null) {
      conditions.push(Prisma.sql`r.min_hourly_rate_paise <= ${params.maxPricePaise}`);
    }

    if (params.minHoursMax != null) {
      conditions.push(Prisma.sql`COALESCE(p.min_booking_hours, 3) <= ${params.minHoursMax}`);
    }

    if (params.availability) {
      // M11: a room type is free when the PEAK number of stays in use inside
      // [checkIn, checkOut + this property's cleaning buffer) is below its
      // sellable count (count − out of order, 0 when paused). Stays block
      // [check_in_at, blocked_until). Ends sort before starts at the same
      // instant, so back-to-back stays don't overlap (matches capacity.ts).
      const { checkInAt, checkOutAt } = params.availability;
      conditions.push(Prisma.sql`EXISTS (
        SELECT 1 FROM properties.room_types rt
        WHERE rt.property_id = p.id
        AND (CASE WHEN rt.is_paused THEN 0 ELSE rt.count - rt.out_of_order_count END) > COALESCE((
          SELECT MAX(s.running) FROM (
            SELECT SUM(ev.delta) OVER (ORDER BY ev.at, ev.delta) AS running
            FROM (
              SELECT GREATEST(b.check_in_at, ${checkInAt}::timestamp) AS at, 1 AS delta
              FROM bookings.bookings b
              WHERE b.room_type_id = rt.id
              AND b.status::text IN (${Prisma.join(ACTIVE_BOOKING_STATUSES)})
              AND b.check_in_at < ${checkOutAt}::timestamp + make_interval(mins => p.cleaning_buffer_minutes)
              AND b.blocked_until > ${checkInAt}::timestamp
              UNION ALL
              SELECT LEAST(b.blocked_until, ${checkOutAt}::timestamp + make_interval(mins => p.cleaning_buffer_minutes)) AS at, -1 AS delta
              FROM bookings.bookings b
              WHERE b.room_type_id = rt.id
              AND b.status::text IN (${Prisma.join(ACTIVE_BOOKING_STATUSES)})
              AND b.check_in_at < ${checkOutAt}::timestamp + make_interval(mins => p.cleaning_buffer_minutes)
              AND b.blocked_until > ${checkInAt}::timestamp
            ) ev
          ) s
        ), 0)
      )`);
    }

    const where = Prisma.join(conditions, ' AND ');
    const from = Prisma.sql`
      FROM properties.properties p
      LEFT JOIN (
        SELECT property_id, MIN(hourly_rate_paise) AS min_hourly_rate_paise
        FROM properties.room_types
        WHERE hourly_rate_paise IS NOT NULL
        GROUP BY property_id
      ) r ON r.property_id = p.id
    `;

    let orderBy: Prisma.Sql;
    if (params.sort === 'relevance' && params.q) {
      orderBy = Prisma.sql`ORDER BY GREATEST(
        similarity(p.name, ${params.q}),
        similarity(coalesce(p.description, ''), ${params.q}),
        similarity(coalesce(p.landmark, ''), ${params.q}),
        similarity(coalesce(p.city, ''), ${params.q})
      ) DESC, p.created_at DESC`;
    } else if (params.sort === 'price_asc') {
      orderBy = Prisma.sql`ORDER BY r.min_hourly_rate_paise ASC NULLS LAST, p.created_at DESC`;
    } else if (params.sort === 'price_desc') {
      orderBy = Prisma.sql`ORDER BY r.min_hourly_rate_paise DESC NULLS LAST, p.created_at DESC`;
    } else {
      orderBy = Prisma.sql`ORDER BY p.created_at DESC`;
    }

    const [rows, countRows] = await Promise.all([
      this.prisma.$queryRaw<Array<{ id: string }>>(Prisma.sql`
        SELECT p.id ${from} WHERE ${where} ${orderBy} LIMIT ${params.take} OFFSET ${params.skip}
      `),
      this.prisma.$queryRaw<Array<{ count: bigint }>>(Prisma.sql`
        SELECT COUNT(*) AS count ${from} WHERE ${where}
      `),
    ]);

    return { ids: rows.map((row) => row.id), total: Number(countRows[0]?.count ?? 0) };
  }

  /** Fetches properties by id, preserving the given order (e.g. search relevance/sort order). */
  async findManyByIdsOrdered(ids: string[]): Promise<Property[]> {
    if (ids.length === 0) return [];
    const properties = await this.prisma.property.findMany({ where: { id: { in: ids } } });
    const byId = new Map(properties.map((property) => [property.id, property]));
    return ids.map((id) => byId.get(id)).filter((property): property is Property => property != null);
  }

  findRoomTypesForProperties(propertyIds: string[]): Promise<RoomType[]> {
    return this.prisma.roomType.findMany({ where: { propertyId: { in: propertyIds } } });
  }

  findPrimaryPhotosForProperties(propertyIds: string[]): Promise<PropertyPhoto[]> {
    return this.prisma.propertyPhoto.findMany({
      where: { propertyId: { in: propertyIds }, isPrimary: true },
    });
  }

  /** M2B audit trail - one row per approve/reject/request-revision action. */
  createModerationLog(data: {
    propertyId: string;
    adminId: string;
    action: ModerationAction;
    reason?: string | null;
    revisionItems?: Prisma.InputJsonValue;
  }): Promise<PropertyModerationLog> {
    return this.prisma.propertyModerationLog.create({ data });
  }

  // Cross-schema write (auth.user_property_roles): grants the draft creator
  // OWNER on their new property. No Prisma relation/FK - plain UUID columns,
  // same pattern as PropertyRoleGuard's existing cross-schema reads.
  async approveWithOwner(propertyId: string, ownerId: string, adminId: string) {
    return this.prisma.$transaction(async tx => {
      const changed = await tx.property.updateMany({ where: { id: propertyId, status: PropertyStatus.pending_review }, data: { status: PropertyStatus.approved } });
      if (!changed.count) return null;
      await tx.userPropertyRole.upsert({ where: { userId_propertyId: { userId: ownerId, propertyId } }, create: { userId: ownerId, propertyId, role: PropertyRole.OWNER }, update: { role: PropertyRole.OWNER, hotelRoleId: null } });
      await tx.propertyModerationLog.create({ data: { propertyId, adminId, action: ModerationAction.approved } });
      return tx.property.findUniqueOrThrow({ where: { id: propertyId } });
    });
  }

  createOwnerRole(userId: string, propertyId: string): Promise<unknown> {
    return this.prisma.userPropertyRole.create({
      data: { userId, propertyId, role: PropertyRole.OWNER },
    });
  }

  /**
   * Replaces all RoomType rows for a property (full replace - simplest
   * correct semantics for resubmission after `needs_revision`).
   */
  async replaceRoomTypes(
    propertyId: string,
    rooms: Array<Omit<Prisma.RoomTypeCreateManyInput, 'propertyId'>>,
  ): Promise<void> {
    await this.prisma.$transaction([
      this.prisma.roomType.deleteMany({ where: { propertyId } }),
      ...(rooms.length > 0
        ? [
            this.prisma.roomType.createMany({
              data: rooms.map((room) => ({ ...room, propertyId })),
            }),
          ]
        : []),
    ]);
  }

  /** Replaces all PropertyPhoto rows for a property (full replace). */
  async replacePhotos(
    propertyId: string,
    photos: Array<Omit<Prisma.PropertyPhotoCreateManyInput, 'propertyId'>>,
  ): Promise<void> {
    await this.prisma.$transaction([
      this.prisma.propertyPhoto.deleteMany({ where: { propertyId } }),
      ...(photos.length > 0
        ? [
            this.prisma.propertyPhoto.createMany({
              data: photos.map((photo) => ({ ...photo, propertyId })),
            }),
          ]
        : []),
    ]);
  }

  /**
   * `EZY-YYYY-NNNNN` (older `PPH-` refs were renamed to `EZY-` on Jan 1, 2027). Sequential within the current
   * year based on existing submission count - acceptable for M1 volumes
   * (collisions, if any, surface as a 500 via the `submissionRef` unique
   * constraint and can be retried by the caller).
   */
  async generateSubmissionRef(): Promise<string> {
    const year = new Date().getFullYear();
    const prefix = `EZY-${year}-`;
    const count = await this.prisma.property.count({
      where: { submissionRef: { startsWith: prefix } },
    });
    return `${prefix}${String(count + 1).padStart(5, '0')}`;
  }

  /** Owner names and contacts for the admin review screens (users live in the auth schema). */
  async findOwnerContacts(ids: string[]): Promise<Map<string, { name: string | null; email: string; phone: string }>> {
    const unique = [...new Set(ids)].filter(Boolean);
    if (unique.length === 0) return new Map();
    const users = await this.prisma.user.findMany({
      where: { id: { in: unique } },
      select: { id: true, name: true, email: true, phone: true },
    });
    return new Map(users.map((u) => [u.id, { name: u.name, email: u.email ?? '', phone: u.phone }]));
  }
}
