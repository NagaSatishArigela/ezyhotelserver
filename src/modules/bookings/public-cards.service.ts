import { BadRequestException, Injectable } from '@nestjs/common';
import { BookingPolicy, Property, PropertyStatus, ReviewStatus, RoomType } from '@prisma/client';
import { isOnHalfHour, isWithinIstWindow } from '../../common/time/ist';
import { PrismaService } from '../database/prisma.service';
import { StayPolicy, stayLengthProblem, stayLimits } from './availability-slots';
import { blockedIntervals } from './bookings.repository';
import { hotelMinHours } from './bookings.service';
import { sellableRooms } from './capacity';
import { PricingService } from './pricing/pricing.service';
import { PricingError } from './pricing/pricing';
import { fullPeriods, nextFreeStart, stayFits } from './public-cards';

const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;
/** Same grace as createBooking: a start up to 10 minutes ago can still be booked. */
const PAST_GRACE_MINUTES = 10;
/** The card's availability strip shows 24 hours, starting 2 hours before check-in. */
const STRIP_BEFORE_HOURS = 2;
const STRIP_HOURS = 24;
/** Ratings show only once a hotel has this many published reviews (as in ReviewsService). */
const MIN_REVIEWS_FOR_DISPLAY = 5;

export interface PublicCardStay {
  /** Room type the card prices: the cheapest free one, else the cheapest bookable one. */
  roomTypeId: string | null;
  /** A room is free for the whole stay, check-in time included. */
  free: boolean;
  /** Price for the stay with GST, as the quote would charge. Null when it can't be priced. */
  totalPaise: number | null;
  /** Why the stay can't be booked at this hotel (length or policy), if that's the reason. */
  problem: string | null;
  /** When not free: the next start time (30-min steps, within the strip) at which this stay fits. */
  nextFreeAt: string | null;
}

export interface PublicCard {
  propertyId: string;
  couplesWelcome: boolean;
  localIdAccepted: boolean;
  minStayHours: number;
  /** Null average until the hotel has enough published reviews. */
  rating: { average: number | null; count: number };
  stay: PublicCardStay;
  /** Full periods of the priced room type, for the card's free/booked strip. */
  strip: { from: string; to: string; full: { start: string; end: string }[] };
}

export interface PublicCardsResult {
  checkInAt: string;
  hours: number;
  cards: PublicCard[];
}

/**
 * Guest-facing card data for the results and home pages, for many hotels in
 * one call. Read-only and additive: the portal never calls it.
 */
@Injectable()
export class PublicCardsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly pricing: PricingService,
  ) {}

  async cards(propertyIds: string[], checkInAtIso: string, hours: number): Promise<PublicCardsResult> {
    const at = new Date(checkInAtIso);
    if (Number.isNaN(at.getTime())) throw new BadRequestException('Invalid checkInAt');
    if (!isOnHalfHour(at)) throw new BadRequestException('Check-in must start on the hour or half hour.');

    const [properties, roomTypes, ratings] = await Promise.all([
      this.prisma.property.findMany({
        where: { id: { in: propertyIds }, status: PropertyStatus.approved, isActive: true },
      }),
      this.prisma.roomType.findMany({ where: { propertyId: { in: propertyIds } } }),
      this.prisma.review.groupBy({
        by: ['propertyId'],
        where: { propertyId: { in: propertyIds }, status: ReviewStatus.published },
        _avg: { displayScore: true },
        _count: { _all: true },
      }),
    ]);

    const byId = new Map(properties.map((p) => [p.id, p]));
    const ratingById = new Map(ratings.map((r) => [r.propertyId, r]));
    const now = new Date();
    const stripFrom = new Date(at.getTime() - STRIP_BEFORE_HOURS * HOUR_MS);
    const stripTo = new Date(stripFrom.getTime() + STRIP_HOURS * HOUR_MS);

    const cards: PublicCard[] = [];
    // Keep the caller's order; hotels that aren't approved and active are left out.
    for (const id of propertyIds) {
      const property = byId.get(id);
      if (!property) continue;
      const rooms = roomTypes.filter((rt) => rt.propertyId === id);
      const r = ratingById.get(id);
      const count = r?._count._all ?? 0;
      const avg = r?._avg.displayScore != null ? Number(r._avg.displayScore) : null;
      const { stay, strip } = await this.stayFor(property, rooms, at, hours, now, stripFrom, stripTo);
      cards.push({
        propertyId: id,
        couplesWelcome: property.couplesWelcome,
        localIdAccepted: property.localIdAccepted,
        minStayHours: property.minBookingHours ?? 3,
        rating: { average: count >= MIN_REVIEWS_FOR_DISPLAY && avg != null ? Math.round(avg * 10) / 10 : null, count },
        stay,
        strip,
      });
    }
    return { checkInAt: at.toISOString(), hours, cards };
  }

  private async stayFor(
    property: Property,
    roomTypes: RoomType[],
    at: Date,
    hours: number,
    now: Date,
    stripFrom: Date,
    stripTo: Date,
  ): Promise<{ stay: PublicCardStay; strip: PublicCard['strip'] }> {
    const cfg = await this.pricing.configFor(property);
    const policy = (property.bookingPolicy ?? BookingPolicy.both) as StayPolicy;
    const buffer = property.cleaningBufferMinutes;
    const allowedAt = (t: Date) =>
      t.getTime() >= now.getTime() - PAST_GRACE_MINUTES * MINUTE_MS &&
      (property.nightDesk || isWithinIstWindow(t, property.checkinFrom, property.checkinTo));

    type Option = {
      roomType: RoomType;
      rooms: number;
      free: boolean;
      totalPaise: number | null;
      problem: string | null;
      intervals: Awaited<ReturnType<typeof blockedIntervals>>;
    };
    const options: Option[] = [];
    for (const roomType of roomTypes) {
      const rooms = sellableRooms(roomType);
      if (rooms <= 0) continue;
      const limits = stayLimits(roomType, policy, hotelMinHours(property, cfg.minBookingHours), cfg.maxStayDays);
      const problem = stayLengthProblem(hours, limits);
      // One read covers the strip and any stay that starts inside it.
      const readTo = new Date(Math.max(stripTo.getTime(), at.getTime()) + hours * HOUR_MS + buffer * MINUTE_MS);
      const intervals = await blockedIntervals(this.prisma, roomType.id, stripFrom, readTo);
      let totalPaise: number | null = null;
      if (!problem) {
        try {
          const priced = await this.pricing.roomOn(roomType, at, cfg);
          totalPaise = this.pricing.quoteWith(cfg, priced.room, hours).totalPaise;
        } catch (err) {
          if (!(err instanceof PricingError)) throw err;
        }
      }
      const free = !problem && totalPaise != null && allowedAt(at) && stayFits(intervals, rooms, at, hours, buffer);
      options.push({ roomType, rooms, free, totalPaise, problem, intervals });
    }

    const byPrice = (a: Option, b: Option) => (a.totalPaise ?? Infinity) - (b.totalPaise ?? Infinity);
    const pick =
      options.filter((o) => o.free).sort(byPrice)[0] ??
      options.filter((o) => !o.problem && o.totalPaise != null).sort(byPrice)[0] ??
      options[0];

    const strip = {
      from: stripFrom.toISOString(),
      to: stripTo.toISOString(),
      full: pick
        ? fullPeriods(pick.intervals, pick.rooms, stripFrom, stripTo).map((p) => ({
            start: p.start.toISOString(),
            end: p.end.toISOString(),
          }))
        : [{ start: stripFrom.toISOString(), end: stripTo.toISOString() }],
    };

    if (!pick) {
      return {
        stay: { roomTypeId: null, free: false, totalPaise: null, problem: 'No rooms can be booked right now.', nextFreeAt: null },
        strip,
      };
    }

    let nextFreeAt: string | null = null;
    if (!pick.free && !pick.problem && pick.totalPaise != null) {
      const next = nextFreeStart({
        intervals: pick.intervals,
        rooms: pick.rooms,
        after: new Date(Math.max(at.getTime(), now.getTime())),
        until: stripTo,
        hours,
        bufferMinutes: buffer,
        allowedAt,
      });
      nextFreeAt = next ? next.toISOString() : null;
    }

    return {
      stay: {
        roomTypeId: pick.roomType.id,
        free: pick.free,
        totalPaise: pick.totalPaise,
        problem: pick.problem,
        nextFreeAt,
      },
      strip,
    };
  }
}
