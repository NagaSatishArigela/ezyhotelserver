import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { BookingSource } from '@prisma/client';
import { DOMAIN_EVENTS, GuestPhoneVerifiedPayload } from '../../common/events/domain-events';
import { TypedEventEmitter } from '../../common/events/typed-event-emitter.service';
import { PrismaService } from '../database/prisma.service';

/**
 * Once a guest proves a mobile number by code (login or sign-up), the
 * website bookings they made with that number and no account join the
 * account, so they show in My bookings on any phone. Only bookings made with
 * a private token are linked, never walk-ins made at the desk, and never
 * before the number is confirmed. The booking's token keeps working in the
 * browser that made it.
 */
@Injectable()
export class GuestBookingLinker implements OnModuleInit {
  private readonly logger = new Logger(GuestBookingLinker.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly events: TypedEventEmitter,
  ) {}

  onModuleInit(): void {
    this.events.on(DOMAIN_EVENTS.GUEST_PHONE_VERIFIED, (p: GuestPhoneVerifiedPayload) => {
      this.link(p).catch((err: unknown) => {
        this.logger.error(`[guest link] failed: ${err instanceof Error ? err.message : String(err)}`);
      });
    });
  }

  /** Returns how many bookings joined the account. */
  async link({ userId, phone }: GuestPhoneVerifiedPayload): Promise<number> {
    if (!/^[6-9]\d{9}$/.test(phone)) return 0;
    const { count } = await this.prisma.booking.updateMany({
      where: {
        guestId: null,
        source: BookingSource.app,
        guestAccessTokenHash: { not: null },
        guestPhone: phone,
      },
      data: { guestId: userId },
    });
    if (count > 0) this.logger.log({ event: 'guest_bookings_linked', userId, count });
    return count;
  }
}
