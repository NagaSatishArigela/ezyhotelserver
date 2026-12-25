import { Booking, ExtensionActor, Prisma } from '@prisma/client';
import { PrismaService } from '../database/prisma.service';
import { PricingRoom } from './pricing/pricing';

type Db = Prisma.TransactionClient | PrismaService;

/**
 * Shared rules for pricing extra hours on an existing stay (app, desk and
 * admin paths all use these, so one stay is never priced two ways).
 */

/**
 * Rates an extension is priced at: the hourly / full-day rates saved on the
 * booking's pricingSnapshot when it was created (an owner raising prices
 * mid-stay never changes the price of extra hours); the room type's current
 * rates only when the booking has no snapshot (bookings made before M11).
 */
export function extensionRates(
  booking: Pick<Booking, 'pricingSnapshot'>,
  roomType: PricingRoom,
): PricingRoom {
  const snap = booking.pricingSnapshot as { hourlyRatePaise?: unknown; fulldayRatePaise?: unknown } | null;
  const rate = (v: unknown): number | null | undefined =>
    v === null ? null : typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : undefined;
  const hourly = snap && typeof snap === 'object' ? rate(snap.hourlyRatePaise) : undefined;
  const day = snap && typeof snap === 'object' ? rate(snap.fulldayRatePaise) : undefined;
  if (hourly === undefined && day === undefined) {
    return { hourlyRatePaise: roomType.hourlyRatePaise, fulldayRatePaise: roomType.fulldayRatePaise };
  }
  return {
    hourlyRatePaise: hourly === undefined ? roomType.hourlyRatePaise : hourly,
    fulldayRatePaise: day === undefined ? roomType.fulldayRatePaise : day,
  };
}

/**
 * Base (ex-GST) already charged for this stay, which the next extension is
 * priced against: price(new total hours) − alreadyChargedBase.
 *
 *  - baseAmountPaise: the original stay plus every APP (guest) extension —
 *    those are paid online and fold into the booking's money columns.
 *  - desk extensions: paid at the hotel; they never fold into baseAmountPaise
 *    (payouts read that column and must exclude hotel-held money).
 *  - admin extensions: recorded as due (not collected online). Uncollected ones
 *    are still owed for those hours; collected ones were taken at the desk
 *    (POST .../collect). Both count, so collecting never changes later prices
 *    and the guest is never charged twice for the same hours.
 */
export async function alreadyChargedBase(
  db: Db,
  booking: Pick<Booking, 'id' | 'baseAmountPaise'>,
): Promise<number> {
  const outside = await db.bookingExtension.aggregate({
    where: { bookingId: booking.id, actor: { in: [ExtensionActor.desk, ExtensionActor.admin] } },
    _sum: { amountPaise: true },
  });
  return booking.baseAmountPaise + (outside._sum.amountPaise ?? 0);
}

export interface DueExtension {
  id: string;
  amountPaise: number;
  gstPaise: number;
  platformFeePaise: number;
}

/**
 * Admin extensions of these bookings that nobody has collected yet (no
 * DeskPayment points at them). amountDue = Σ (amount + GST).
 */
export async function uncollectedAdminExtensions(db: Db, bookingIds: string[]): Promise<Map<string, DueExtension[]>> {
  const out = new Map<string, DueExtension[]>();
  if (bookingIds.length === 0) return out;
  const exts = await db.bookingExtension.findMany({
    where: { bookingId: { in: bookingIds }, actor: ExtensionActor.admin },
    select: { id: true, bookingId: true, amountPaise: true, gstPaise: true, platformFeePaise: true },
    orderBy: { createdAt: 'asc' },
  });
  if (exts.length === 0) return out;
  const paid = await db.deskPayment.findMany({
    where: { extensionId: { in: exts.map((e) => e.id) } },
    select: { extensionId: true },
  });
  const collected = new Set(paid.map((p) => p.extensionId));
  for (const e of exts) {
    if (collected.has(e.id) || e.amountPaise + e.gstPaise <= 0) continue;
    const list = out.get(e.bookingId) ?? [];
    list.push({ id: e.id, amountPaise: e.amountPaise, gstPaise: e.gstPaise, platformFeePaise: e.platformFeePaise });
    out.set(e.bookingId, list);
  }
  return out;
}

export function dueTotal(list: DueExtension[] | undefined): number {
  return (list ?? []).reduce((s, e) => s + e.amountPaise + e.gstPaise, 0);
}

