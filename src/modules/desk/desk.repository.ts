import { Injectable, NotFoundException } from '@nestjs/common';
import { Booking, GlobalRole, Prisma, Property, PropertyRole, RoomType } from '@prisma/client';
import { EncryptionService } from '../../common/crypto/encryption.service';
import { PrismaService } from '../database/prisma.service';
import { maskGuestId, roomTypeName, stayLabel } from './desk-rules';

export interface DeskActor {
  id: string;
  name: string;
  globalRole: GlobalRole;
}

type Db = Prisma.TransactionClient | PrismaService;

/** Fields never sent to the desk: the guest's QR token and the ID ciphertext. */
export type PublicBooking = Omit<Booking, 'qrCode' | 'guestIdLast4Encrypted'>;

export type DeskBookingView = PublicBooking & {
  roomTypeName: string;
  stayLabel: string;
  guestIdMasked?: string | null;
};

/**
 * Shared lookups for the desk. EVERY booking / room type lookup is scoped by
 * the propertyId from the route; ids from a request body are never trusted.
 */
@Injectable()
export class DeskRepository {
  constructor(
    private readonly prisma: PrismaService,
    private readonly crypto: EncryptionService,
  ) {}

  /** The staff member acting, with a display name for history rows. */
  async actor(user: { id: string; globalRole: GlobalRole }): Promise<DeskActor> {
    const u = await this.prisma.user.findUnique({ where: { id: user.id }, select: { name: true, phone: true } });
    const name = (u?.name ?? '').trim() || u?.phone || 'Staff';
    return { id: user.id, name: name.slice(0, 120), globalRole: user.globalRole };
  }

  async propertyOrThrow(propertyId: string): Promise<Property> {
    const p = await this.prisma.property.findUnique({ where: { id: propertyId } });
    if (!p) throw new NotFoundException('Property not found');
    return p;
  }

  async bookingOrThrow(propertyId: string, bookingId: string, db: Db = this.prisma): Promise<Booking> {
    const b = await db.booking.findFirst({ where: { id: bookingId, propertyId } });
    if (!b) throw new NotFoundException('Booking not found');
    return b;
  }

  async roomTypeOrThrow(propertyId: string, roomTypeId: string, db: Db = this.prisma): Promise<RoomType> {
    const rt = await db.roomType.findFirst({ where: { id: roomTypeId, propertyId } });
    if (!rt) throw new NotFoundException('Room type not found');
    return rt;
  }

  roomTypes(propertyId: string): Promise<RoomType[]> {
    return this.prisma.roomType.findMany({ where: { propertyId }, orderBy: { type: 'asc' } });
  }

  /** Name of the in-house guest holding this room number (case-insensitive), or null. */
  async roomTakenBy(db: Db, propertyId: string, roomNumber: string, excludeBookingId?: string): Promise<string | null> {
    const other = await db.booking.findFirst({
      where: {
        propertyId,
        status: 'checked_in',
        roomNumber: { equals: roomNumber, mode: 'insensitive' },
        ...(excludeBookingId ? { id: { not: excludeBookingId } } : {}),
      },
      select: { guestName: true },
    });
    if (!other) return null;
    return other.guestName || 'another guest';
  }

  /** Serialises room-number assignment at one property (released at commit). */
  async lockRoomNumbers(tx: Prisma.TransactionClient, propertyId: string): Promise<void> {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${'rooms:' + propertyId}::text, 0))`;
  }

  /** One history row. That row is the booking's History and the shift's "Your actions". */
  activity(db: Db, booking: { id: string; propertyId: string }, actor: DeskActor | null, action: string, details?: string) {
    return db.bookingActivity.create({
      data: {
        bookingId: booking.id,
        propertyId: booking.propertyId,
        actorUserId: actor?.id ?? null,
        actorName: actor?.name ?? 'System',
        action,
        details: details ? details.slice(0, 500) : null,
      },
    });
  }

  async wasReinstated(bookingId: string): Promise<boolean> {
    const row = await this.prisma.bookingActivity.findFirst({
      where: { bookingId, action: 'reinstated' },
      select: { id: true },
    });
    return !!row;
  }

  /**
   * Can this user see revenue at this property? Owners and platform admins
   * always; managers/staff only when the owner turned on managersSeeRevenue.
   */
  async canSeeRevenue(user: { id: string; globalRole: GlobalRole }, property: Property): Promise<boolean> {
    if (user.globalRole === GlobalRole.ADMIN || user.globalRole === GlobalRole.SUPER_ADMIN) return true;
    if (property.ownerId === user.id) return true;
    const role = await this.prisma.userPropertyRole.findFirst({
      where: { userId: user.id, propertyId: property.id },
      select: { role: true },
    });
    if (role?.role === PropertyRole.OWNER) return true;
    return property.managersSeeRevenue;
  }

  decryptLast4(value: string | null): string | null {
    if (!value) return null;
    try {
      return this.crypto.decrypt(value);
    } catch {
      return null;
    }
  }

  encryptLast4(last4: string | null): string | null {
    return last4 ? this.crypto.encrypt(last4) : null;
  }

  /** Strip secrets and add labels. Pass withId to add guestIdMasked (decrypts). */
  view(b: Booking, typeName: string | null, withId = false): DeskBookingView {
    const { qrCode: _qr, guestIdLast4Encrypted, ...rest } = b;
    const out: DeskBookingView = {
      ...rest,
      roomTypeName: typeName ?? '',
      stayLabel: stayLabel(b.durationHours),
    };
    if (withId) out.guestIdMasked = maskGuestId(this.decryptLast4(guestIdLast4Encrypted));
    return out;
  }

  /** Map of roomTypeId → display name for a property. */
  async typeNames(propertyId: string): Promise<Map<string, string>> {
    const rts = await this.prisma.roomType.findMany({ where: { propertyId }, select: { id: true, type: true } });
    return new Map(rts.map((r) => [r.id, roomTypeName(r.type)]));
  }
}
