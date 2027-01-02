import { BadRequestException, ConflictException, Injectable } from '@nestjs/common';
import { Booking } from '@prisma/client';
import { createHash } from 'crypto';
import { RedisService } from '../redis/redis.service';
import { normalisePhone } from '../desk/desk-rules';
import { GuestTokenOwner } from './booking-owner';
import { GuestBookingView, ownGuestView } from './booking-views';
import { BookingsService } from './bookings.service';
import { CreateGuestBookingDto } from './dto/create-guest-booking.dto';
import { CancelBookingDto } from './dto/cancel-booking.dto';
import { VerifyExtensionDto } from './dto/extend-booking.dto';
import { VerifyPaymentDto } from './dto/verify-payment.dto';
import { PaymentsService } from './payments.service';

/** A website guest's booking, with when the unpaid hold ends. */
export type GuestCheckoutView = GuestBookingView & { holdUntil: Date | null };

export interface GuestBookingCreated {
  /** The private token for this booking. Shown once; send it as X-Booking-Token. */
  accessToken: string;
  booking: GuestCheckoutView;
}

/** A retried create with the same Idempotency-Key returns the first booking for this long. */
const IDEMPOTENCY_TTL_MS = 15 * 60 * 1000;
/** While the first create runs, a retry is told to wait. */
const IDEMPOTENCY_PENDING_MS = 30 * 1000;
const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9_-]{16,100}$/;
const PENDING = 'pending';

/**
 * Website checkout with no account (POST /guest/bookings …). The booking has
 * no guestId; a private token, returned once at creation, opens and pays for
 * that one booking. The token's hash is on the booking row; a double-tapped
 * Pay button sends the same Idempotency-Key and gets the same booking back.
 */
@Injectable()
export class GuestBookingsService {
  constructor(
    private readonly bookings: BookingsService,
    private readonly payments: PaymentsService,
    private readonly redis: RedisService,
  ) {}

  async create(dto: CreateGuestBookingDto, idempotencyKey?: string): Promise<GuestBookingCreated> {
    if (idempotencyKey == null || idempotencyKey === '') return this.createFresh(dto);
    if (!IDEMPOTENCY_KEY_RE.test(idempotencyKey)) {
      throw new BadRequestException('Idempotency-Key must be 16 to 100 letters, digits, - or _.');
    }
    const key = `guest-booking:idem:${createHash('sha256').update(idempotencyKey).digest('hex')}`;
    const client = this.redis.client;

    const earlier = await client.get(key);
    if (earlier && earlier !== PENDING) return this.replay(earlier);
    const claimed = earlier ? null : await client.set(key, PENDING, 'PX', IDEMPOTENCY_PENDING_MS, 'NX');
    if (claimed !== 'OK') {
      const now = await client.get(key);
      if (now && now !== PENDING) return this.replay(now);
      throw new ConflictException('This booking is already being made. Please wait a moment.');
    }

    try {
      const created = await this.createFresh(dto);
      await client.set(
        key,
        JSON.stringify({ bookingId: created.booking.id, accessToken: created.accessToken }),
        'PX',
        IDEMPOTENCY_TTL_MS,
      );
      return created;
    } catch (err) {
      await client.del(key);
      throw err;
    }
  }

  /** Checks the token for this booking (404 when it doesn't match). */
  owner(bookingId: string, token: string | undefined): Promise<GuestTokenOwner> {
    return this.bookings.guestTokenOwner(bookingId, token);
  }

  async get(owner: GuestTokenOwner): Promise<GuestCheckoutView> {
    return this.view(await this.bookings.getGuestTokenBooking(owner));
  }

  createPaymentOrder(owner: GuestTokenOwner) {
    return this.payments.createOrder(owner.bookingId, owner);
  }

  simulatePayment(owner: GuestTokenOwner, orderId: string) {
    return this.payments.simulateCheckout(owner.bookingId, owner, orderId);
  }

  async verifyPayment(owner: GuestTokenOwner, dto: VerifyPaymentDto): Promise<GuestCheckoutView> {
    return this.view(await this.payments.verifyAndCapture(owner.bookingId, owner, dto));
  }

  cancelPreview(owner: GuestTokenOwner) {
    return this.bookings.cancelPreview(owner.bookingId, owner);
  }

  async cancel(owner: GuestTokenOwner, dto: CancelBookingDto): Promise<GuestCheckoutView> {
    return this.view(await this.bookings.cancel(owner.bookingId, owner, dto));
  }

  quoteExtension(owner: GuestTokenOwner, hours: number) {
    return this.payments.quoteExtension(owner.bookingId, owner, hours);
  }

  async createExtensionOrder(owner: GuestTokenOwner, hours: number) {
    const r = await this.payments.createExtensionOrder(owner.bookingId, owner, hours);
    return 'booking' in r && r.booking ? { ...r, booking: await this.view(r.booking) } : r;
  }

  simulateExtension(owner: GuestTokenOwner, orderId: string) {
    return this.payments.simulateExtensionCheckout(owner.bookingId, owner, orderId);
  }

  async verifyExtension(owner: GuestTokenOwner, dto: VerifyExtensionDto): Promise<GuestCheckoutView> {
    return this.view(await this.payments.verifyExtension(owner.bookingId, owner, dto));
  }

  private async createFresh(dto: CreateGuestBookingDto): Promise<GuestBookingCreated> {
    const { booking, accessToken } = await this.bookings.createGuestBooking({
      ...dto,
      guestPhone: normalisePhone(dto.guestPhone),
    });
    return { accessToken, booking: await this.view(booking) };
  }

  private async replay(stored: string): Promise<GuestBookingCreated> {
    const { bookingId, accessToken } = JSON.parse(stored) as { bookingId: string; accessToken: string };
    const owner = await this.bookings.guestTokenOwner(bookingId, accessToken);
    return { accessToken, booking: await this.get(owner) };
  }

  private async view(booking: Booking): Promise<GuestCheckoutView> {
    return { ...ownGuestView(booking), holdUntil: await this.bookings.holdUntil(booking) };
  }
}
