import { Body, Controller, Get, Param, ParseUUIDPipe, Post, UseGuards } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { JwtPayload } from '../auth/interfaces/jwt-payload.interface';
import { SandboxPaymentsGuard } from '../../common/guards/sandbox-payments.guard';
import { BookingsService } from './bookings.service';
import { GuestBookingView, guestBookingView, ownGuestView } from './booking-views';
import { PaymentsService } from './payments.service';
import { CancelBookingDto } from './dto/cancel-booking.dto';
import { CheckInDto } from './dto/check-in.dto';
import { CreateBookingDto } from './dto/create-booking.dto';
import { ExtendHoursDto, VerifyExtensionDto } from './dto/extend-booking.dto';
import { VerifyPaymentDto } from './dto/verify-payment.dto';

@ApiTags('Bookings')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('bookings')
export class BookingsController {
  constructor(
    private readonly bookings: BookingsService,
    private readonly payments: PaymentsService,
  ) {}

  @ApiOperation({ summary: 'Create a new booking (pending_payment)' })
  @Throttle({ strict: { limit: 10, ttl: 60_000 } })
  @Post()
  async create(@CurrentUser() user: JwtPayload, @Body() dto: CreateBookingDto): Promise<GuestBookingView> {
    return ownGuestView(await this.bookings.createBooking(user.id, dto));
  }

  @ApiOperation({ summary: 'Get full booking detail' })
  @Get(':id')
  async get(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() user: JwtPayload): Promise<GuestBookingView> {
    const b = await this.bookings.getBooking(id, user);
    // Only the booking's own guest gets the QR; the owner and admins never do.
    return guestBookingView(b, { includeQr: b.guestId != null && b.guestId === user.id });
  }

  @ApiOperation({ summary: 'Create a payment gateway order for a pending booking' })
  @Throttle({ strict: { limit: 10, ttl: 60_000 } })
  @Post(':id/payment/order')
  createPaymentOrder(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() user: JwtPayload) {
    return this.payments.createOrder(id, user.id);
  }

  @ApiOperation({ summary: 'Sandbox only: simulate the checkout widget signing a payment' })
  @UseGuards(SandboxPaymentsGuard) // 404 unless sandbox payments are allowed (dev/test or ALLOW_SANDBOX_PAYMENTS)
  @Post(':id/payment/simulate')
  simulatePayment(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: JwtPayload,
    @Body('orderId') orderId: string,
  ) {
    return this.payments.simulateCheckout(id, user.id, orderId);
  }

  @ApiOperation({ summary: 'Verify the gateway signature and capture payment (confirms booking)' })
  @Throttle({ strict: { limit: 10, ttl: 60_000 } })
  @Post(':id/payment/verify')
  async verifyPayment(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: JwtPayload,
    @Body() dto: VerifyPaymentDto,
  ) {
    return ownGuestView(await this.payments.verifyAndCapture(id, user.id, dto));
  }

  @ApiOperation({
    summary: 'Check in using the booking QR code (property owner/manager/staff or admin; guests get 403 — check-in happens at the desk)',
  })
  @Post(':id/check-in')
  async checkIn(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: JwtPayload,
    @Body() dto: CheckInDto,
  ) {
    return guestBookingView(await this.bookings.checkIn(id, dto, user), { includeQr: false });
  }

  @ApiOperation({ summary: 'Check out a booking (property owner/manager/staff or admin; guests get 403)' })
  @Post(':id/check-out')
  async checkOut(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() user: JwtPayload) {
    return guestBookingView(await this.bookings.checkOut(id, user), { includeQr: false });
  }

  @ApiOperation({ summary: 'What cancelling my booking now would refund, by the same rule as cancel' })
  @Get(':id/cancel-preview')
  cancelPreview(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() user: JwtPayload) {
    return this.bookings.cancelPreview(id, user.id);
  }

  @ApiOperation({ summary: 'Cancel a confirmed booking' })
  @Post(':id/cancel')
  async cancel(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() user: JwtPayload, @Body() dto: CancelBookingDto) {
    return ownGuestView(await this.bookings.cancel(id, user.id, dto));
  }

  @ApiOperation({ summary: 'Price extra hours for my booking (capped) and check the room is free' })
  @Post(':id/extend/quote')
  extendQuote(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() user: JwtPayload, @Body() dto: ExtendHoursDto) {
    return this.payments.quoteExtension(id, user.id, dto.hours);
  }

  @ApiOperation({ summary: 'Create a gateway order for extra hours (free extensions apply at once)' })
  @Throttle({ strict: { limit: 10, ttl: 60_000 } })
  @Post(':id/extend/order')
  async extendOrder(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() user: JwtPayload, @Body() dto: ExtendHoursDto) {
    const r = await this.payments.createExtensionOrder(id, user.id, dto.hours);
    return 'booking' in r && r.booking ? { ...r, booking: ownGuestView(r.booking) } : r;
  }

  @ApiOperation({ summary: 'Sandbox only: simulate the checkout widget signing an extension payment' })
  @UseGuards(SandboxPaymentsGuard) // 404 unless sandbox payments are allowed (dev/test or ALLOW_SANDBOX_PAYMENTS)
  @Post(':id/extend/simulate')
  simulateExtension(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: JwtPayload,
    @Body('orderId') orderId: string,
  ) {
    return this.payments.simulateExtensionCheckout(id, user.id, orderId);
  }

  @ApiOperation({ summary: 'Verify the extension payment and apply the extra hours' })
  @Throttle({ strict: { limit: 10, ttl: 60_000 } })
  @Post(':id/extend/verify')
  async extendVerify(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: JwtPayload,
    @Body() dto: VerifyExtensionDto,
  ) {
    return ownGuestView(await this.payments.verifyExtension(id, user.id, dto));
  }
}
