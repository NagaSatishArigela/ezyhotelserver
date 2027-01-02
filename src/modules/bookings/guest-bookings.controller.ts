import { Body, Controller, Get, Headers, Param, ParseUUIDPipe, Post, UseGuards } from '@nestjs/common';
import { ApiHeader, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { SandboxPaymentsGuard } from '../../common/guards/sandbox-payments.guard';
import { CreateGuestBookingDto } from './dto/create-guest-booking.dto';
import { CancelBookingDto } from './dto/cancel-booking.dto';
import { ExtendHoursDto, VerifyExtensionDto } from './dto/extend-booking.dto';
import { VerifyPaymentDto } from './dto/verify-payment.dto';
import { GuestBookingCreated, GuestBookingsService, GuestCheckoutView } from './guest-bookings.service';

const TOKEN_HEADER = 'x-booking-token';
const tokenHeaderDoc = {
  name: 'X-Booking-Token',
  required: true,
  description: 'The private token returned once by POST /guest/bookings',
};

/**
 * Website checkout without an account. No login: the private token returned
 * when the booking is made opens and pays for that one booking. A wrong token
 * reads as 404, the same as a booking that doesn't exist.
 */
@ApiTags('Guest bookings')
@Controller('guest/bookings')
export class GuestBookingsController {
  constructor(private readonly guest: GuestBookingsService) {}

  @ApiOperation({ summary: 'Book as a guest with no account (pending_payment); returns the private booking token once' })
  @ApiHeader({
    name: 'Idempotency-Key',
    required: false,
    description: 'Random key per checkout (16 to 100 of A-Z a-z 0-9 - _). A retry with the same key returns the same booking.',
  })
  @Throttle({ strict: { limit: 5, ttl: 60_000 } })
  @Post()
  create(
    @Body() dto: CreateGuestBookingDto,
    @Headers('idempotency-key') idempotencyKey?: string,
  ): Promise<GuestBookingCreated> {
    return this.guest.create(dto, idempotencyKey);
  }

  @ApiOperation({ summary: "A guest's booking, with its QR once paid and when an unpaid hold ends" })
  @ApiHeader(tokenHeaderDoc)
  @Throttle({ strict: { limit: 60, ttl: 60_000 } })
  @Get(':id')
  async get(
    @Param('id', ParseUUIDPipe) id: string,
    @Headers(TOKEN_HEADER) token?: string,
  ): Promise<GuestCheckoutView> {
    return this.guest.get(await this.guest.owner(id, token));
  }

  @ApiOperation({ summary: 'Create a payment gateway order for a guest booking awaiting payment' })
  @ApiHeader(tokenHeaderDoc)
  @Throttle({ strict: { limit: 10, ttl: 60_000 } })
  @Post(':id/payment/order')
  async createPaymentOrder(@Param('id', ParseUUIDPipe) id: string, @Headers(TOKEN_HEADER) token?: string) {
    return this.guest.createPaymentOrder(await this.guest.owner(id, token));
  }

  @ApiOperation({ summary: 'Sandbox only: simulate the checkout widget signing a guest payment' })
  @ApiHeader(tokenHeaderDoc)
  @UseGuards(SandboxPaymentsGuard) // 404 unless sandbox payments are allowed
  @Throttle({ strict: { limit: 10, ttl: 60_000 } })
  @Post(':id/payment/simulate')
  async simulatePayment(
    @Param('id', ParseUUIDPipe) id: string,
    @Body('orderId') orderId: string,
    @Headers(TOKEN_HEADER) token?: string,
  ) {
    return this.guest.simulatePayment(await this.guest.owner(id, token), orderId);
  }

  @ApiOperation({ summary: 'Verify the gateway signature and capture a guest payment (confirms the booking)' })
  @ApiHeader(tokenHeaderDoc)
  @Throttle({ strict: { limit: 10, ttl: 60_000 } })
  @Post(':id/payment/verify')
  async verifyPayment(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: VerifyPaymentDto,
    @Headers(TOKEN_HEADER) token?: string,
  ): Promise<GuestCheckoutView> {
    return this.guest.verifyPayment(await this.guest.owner(id, token), dto);
  }

  @ApiOperation({ summary: 'What cancelling now would refund, by the same rule as cancel' })
  @ApiHeader(tokenHeaderDoc)
  @Throttle({ strict: { limit: 30, ttl: 60_000 } })
  @Get(':id/cancel-preview')
  async cancelPreview(@Param('id', ParseUUIDPipe) id: string, @Headers(TOKEN_HEADER) token?: string) {
    return this.guest.cancelPreview(await this.guest.owner(id, token));
  }

  @ApiOperation({ summary: "Cancel a guest's confirmed booking (the usual refund rule)" })
  @ApiHeader(tokenHeaderDoc)
  @Throttle({ strict: { limit: 10, ttl: 60_000 } })
  @Post(':id/cancel')
  async cancel(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CancelBookingDto,
    @Headers(TOKEN_HEADER) token?: string,
  ): Promise<GuestCheckoutView> {
    return this.guest.cancel(await this.guest.owner(id, token), dto);
  }

  @ApiOperation({ summary: "Price extra hours for a guest's booking (capped) and check the room is free" })
  @ApiHeader(tokenHeaderDoc)
  @Throttle({ strict: { limit: 30, ttl: 60_000 } })
  @Post(':id/extend/quote')
  async extendQuote(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ExtendHoursDto,
    @Headers(TOKEN_HEADER) token?: string,
  ) {
    return this.guest.quoteExtension(await this.guest.owner(id, token), dto.hours);
  }

  @ApiOperation({ summary: 'Create a gateway order for extra hours (free extensions apply at once)' })
  @ApiHeader(tokenHeaderDoc)
  @Throttle({ strict: { limit: 10, ttl: 60_000 } })
  @Post(':id/extend/order')
  async extendOrder(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ExtendHoursDto,
    @Headers(TOKEN_HEADER) token?: string,
  ) {
    return this.guest.createExtensionOrder(await this.guest.owner(id, token), dto.hours);
  }

  @ApiOperation({ summary: 'Sandbox only: simulate the checkout widget signing an extension payment' })
  @ApiHeader(tokenHeaderDoc)
  @UseGuards(SandboxPaymentsGuard) // 404 unless sandbox payments are allowed
  @Throttle({ strict: { limit: 10, ttl: 60_000 } })
  @Post(':id/extend/simulate')
  async extendSimulate(
    @Param('id', ParseUUIDPipe) id: string,
    @Body('orderId') orderId: string,
    @Headers(TOKEN_HEADER) token?: string,
  ) {
    return this.guest.simulateExtension(await this.guest.owner(id, token), orderId);
  }

  @ApiOperation({ summary: 'Verify the extension payment and apply the extra hours' })
  @ApiHeader(tokenHeaderDoc)
  @Throttle({ strict: { limit: 10, ttl: 60_000 } })
  @Post(':id/extend/verify')
  async extendVerify(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: VerifyExtensionDto,
    @Headers(TOKEN_HEADER) token?: string,
  ): Promise<GuestCheckoutView> {
    return this.guest.verifyExtension(await this.guest.owner(id, token), dto);
  }
}
