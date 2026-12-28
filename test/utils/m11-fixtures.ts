import { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import {
  Booking,
  BookingPolicy,
  BookingSource,
  BookingStatus,
  BookingType,
  GlobalRole,
  PaymentStatus,
  Property,
  PropertyRole,
  PropertyStatus,
  RoomType,
  RoomTypeCategory,
  User,
  UserStatus,
} from '@prisma/client';
import { randomBytes } from 'crypto';
import request from 'supertest';
import { istDayBounds } from '../../src/common/time/ist';
import { PrismaService } from '../../src/modules/database/prisma.service';
import { e2eSessionId } from './e2e-session';

/**
 * Shared seeding + HTTP helpers for the M11 e2e suites (test/m11-*.e2e-spec.ts).
 * Every flow under test goes through the real HTTP API; Prisma is only used to
 * seed state that has its own coverage elsewhere (users, approved properties,
 * bookings at a given time) and to read back what the API wrote.
 */

export const HOUR_MS = 3_600_000;
export const MINUTE_MS = 60_000;
const IST_OFFSET_MS = (5 * 60 + 30) * MINUTE_MS;

/** UTC instant for an IST wall-clock time on an IST calendar date. */
export function istAt(date: string, hh: number, mm = 0): Date {
  return new Date(istDayBounds(date).start.getTime() + hh * HOUR_MS + mm * MINUTE_MS);
}

/** IST calendar date `days` from today. */
export function istDatePlus(days: number): string {
  const d = new Date(Date.now() + IST_OFFSET_MS + days * 24 * HOUR_MS);
  return d.toISOString().slice(0, 10);
}

/** Next :00/:30 boundary at least `minutesAhead` from now. */
export function nextHalfHour(minutesAhead: number): Date {
  const d = new Date(Date.now() + minutesAhead * MINUTE_MS);
  d.setUTCSeconds(0, 0);
  const m = d.getUTCMinutes();
  if (m % 30 !== 0) d.setUTCMinutes(m + (30 - (m % 30)));
  return d;
}

/** A random valid Indian mobile number (Redis OTP keys outlive the DB reset). */
export function randomPhone(): string {
  const n = parseInt(randomBytes(4).toString('hex'), 16) % 1_000_000_000;
  return `9${String(n).padStart(9, '0')}`;
}

export class M11Fixtures {
  readonly prisma: PrismaService;
  private readonly jwt: JwtService;
  private readonly config: ConfigService;
  private phoneCounter: number;

  constructor(
    private readonly app: INestApplication,
    private readonly phoneBase: number,
  ) {
    this.prisma = app.get(PrismaService);
    this.jwt = app.get(JwtService);
    this.config = app.get(ConfigService);
    this.phoneCounter = phoneBase;
  }

  resetCounters(): void {
    this.phoneCounter = this.phoneBase;
  }

  http() {
    return request(this.app.getHttpServer());
  }

  /**
   * Supertest re-listens a non-listening server per request, which breaks
   * truly parallel requests. Listen once on an ephemeral port for race tests.
   */
  async listeningHttp(): Promise<ReturnType<typeof request>> {
    const server = this.app.getHttpServer() as import('http').Server;
    if (!server.listening) await new Promise<void>((done) => server.listen(0, '127.0.0.1', () => done()));
    const address = server.address() as import('net').AddressInfo;
    return request(`http://127.0.0.1:${address.port}`);
  }

  /** Platform settings is a singleton outside resetDatabase: put it back to the schema defaults. */
  async resetPlatformSettings(): Promise<void> {
    await this.prisma.platformSettings.deleteMany({});
    // A request still in flight may recreate the row (with defaults) in between.
    await this.prisma.platformSettings.upsert({ where: { id: 'singleton' }, create: { id: 'singleton' }, update: {} });
  }

  async createUser(overrides: Partial<User> = {}): Promise<User> {
    this.phoneCounter += 1;
    return this.prisma.user.create({
      data: {
        phone: String(this.phoneCounter),
        email: `m11user${this.phoneCounter}@ezyhotels.test`,
        name: `User ${this.phoneCounter}`,
        passwordHash: 'not-used-in-e2e',
        globalRole: GlobalRole.USER,
        status: UserStatus.active,
        isPhoneVerified: true,
        isEmailVerified: true,
        ...(overrides as object), // JSON columns: Partial<Model> allows null, create input does not
      },
    });
  }

  async tokenFor(user: Pick<User, 'id' | 'phone' | 'globalRole'>): Promise<string> {
    const sessionId = await e2eSessionId(this.prisma, user.id);
    return this.jwt.signAsync(
      { id: user.id, phone: user.phone, globalRole: user.globalRole, sessionId },
      { secret: this.config.getOrThrow<string>('JWT_ACCESS_SECRET'), expiresIn: 15 * 60, algorithm: 'HS256' },
    );
  }

  async seedProperty(owner: User, overrides: Partial<Property> = {}): Promise<Property> {
    const property = await this.prisma.property.create({
      data: {
        name: 'M11 Test Hotel',
        city: 'Visakhapatnam',
        ownerId: owner.id,
        status: PropertyStatus.approved,
        bookingPolicy: BookingPolicy.both,
        minBookingHours: 3,
        gstRegistered: true, // a GST-registered hotel unless a test says otherwise
        nightDesk: true,
        amenities: [],
        ...(overrides as object), // JSON columns: Partial<Model> allows null, create input does not
      },
    });
    await this.prisma.userPropertyRole.create({
      data: { userId: owner.id, propertyId: property.id, role: PropertyRole.OWNER },
    });
    return property;
  }

  async addRole(user: User, property: Property, role: PropertyRole): Promise<void> {
    await this.prisma.userPropertyRole.create({ data: { userId: user.id, propertyId: property.id, role } });
  }

  /** ₹200/h, ₹1,000/day (cap from 5 h), 1 room by default. */
  async seedRoomType(propertyId: string, overrides: Partial<RoomType> = {}): Promise<RoomType> {
    return this.prisma.roomType.create({
      data: {
        propertyId,
        type: RoomTypeCategory.ac,
        count: 1,
        hourlyRatePaise: 20_000,
        fulldayRatePaise: 100_000,
        maxOccupancy: 2,
        ...(overrides as object), // JSON columns: Partial<Model> allows null, create input does not
      },
    });
  }

  /**
   * Insert a booking directly (for desk tests that need a stay at a precise
   * time). Defaults: a paid, confirmed 3 h app stay starting now, 30 min buffer.
   */
  async seedBooking(
    property: Property,
    rt: RoomType,
    overrides: Partial<Booking> & { hours?: number; bufferMinutes?: number } = {},
  ): Promise<Booking> {
    const { hours = 3, bufferMinutes = property.cleaningBufferMinutes ?? 30, ...rest } = overrides;
    const checkInAt = rest.checkInAt ?? new Date(Math.floor(Date.now() / MINUTE_MS) * MINUTE_MS);
    const checkOutAt = rest.checkOutAt ?? new Date(checkInAt.getTime() + hours * HOUR_MS);
    const base = rest.baseAmountPaise ?? Math.min(hours * (rt.hourlyRatePaise ?? 0), rt.fulldayRatePaise ?? Infinity);
    const gst = rest.gstAmountPaise ?? Math.round(base * 0.05);
    return this.prisma.booking.create({
      data: {
        bookingRef: `PPH-B-${randomBytes(5).toString('hex').toUpperCase()}`,
        propertyId: property.id,
        roomTypeId: rt.id,
        ownerId: property.ownerId,
        source: BookingSource.app,
        bookingType: hours >= 24 ? BookingType.fullday : BookingType.hourly,
        durationHours: hours,
        guestCount: 1,
        guestName: 'Ravi Kumar',
        guestPhone: '9876543210',
        status: BookingStatus.confirmed,
        paymentStatus: PaymentStatus.success,
        qrCode: `qr-${randomBytes(12).toString('hex')}`,
        gstRatePct: 5,
        platformFeePaise: Math.round(base * 0.15),
        totalAmountPaise: base + gst,
        ...(rest as object), // JSON columns: Partial<Model> allows null, create input does not
        baseAmountPaise: base,
        gstAmountPaise: gst,
        checkInAt,
        checkOutAt,
        blockedUntil: rest.blockedUntil ?? new Date(checkOutAt.getTime() + bufferMinutes * MINUTE_MS),
      },
    });
  }

  /** Real Layer-C payment: order → sandbox checkout → verify. */
  async payAndConfirm(bookingId: string, token: string) {
    const order = await this.http().post(`/bookings/${bookingId}/payment/order`).set('Authorization', `Bearer ${token}`).expect(201);
    const sim = await this.http()
      .post(`/bookings/${bookingId}/payment/simulate`)
      .set('Authorization', `Bearer ${token}`)
      .send({ orderId: order.body.orderId })
      .expect(201);
    return this.http()
      .post(`/bookings/${bookingId}/payment/verify`)
      .set('Authorization', `Bearer ${token}`)
      .send({ orderId: order.body.orderId, paymentId: sim.body.paymentId, signature: sim.body.signature })
      .expect(201);
  }

  /** Sum of debits − credits over all ledger entries (must be 0), and per txnRef. */
  async ledgerImbalance(): Promise<{ overall: number; unbalancedTxns: string[] }> {
    const rows = await this.prisma.ledgerEntry.findMany({ select: { txnRef: true, direction: true, amountPaise: true } });
    const byTxn = new Map<string, number>();
    let overall = 0;
    for (const r of rows) {
      const signed = r.direction === 'debit' ? r.amountPaise : -r.amountPaise;
      overall += signed;
      byTxn.set(r.txnRef, (byTxn.get(r.txnRef) ?? 0) + signed);
    }
    return { overall, unbalancedTxns: [...byTxn.entries()].filter(([, v]) => v !== 0).map(([k]) => k) };
  }
}

/** Error message from the global exception filter's envelope. */
export function errMsg(res: { body: { error?: unknown } }): string {
  const e = res.body.error as string | { message?: string | string[] } | undefined;
  if (typeof e === 'string') return e;
  const m = e?.message;
  return Array.isArray(m) ? m.join(' ') : (m ?? '');
}
