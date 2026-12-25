import { Body, Controller, Get, Param, ParseUUIDPipe, Post, UseGuards } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { JwtPayload } from '../auth/interfaces/jwt-payload.interface';
import { NonProductionGuard } from '../../common/guards/non-production.guard';
import { BookingsService } from './bookings.service';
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
  create(@CurrentUser() user: JwtPayload, @Body() dto: CreateBookingDto) {
    return this.bookings.createBooking(user.id, dto);
  }

  @ApiOperation({ summary: 'Get full booking detail' })
  @Get(':id')
  get(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() user: JwtPayload) {
    return this.bookings.getBooking(id, user);
  }

  @ApiOperation({ summary: 'Create a payment gateway order for a pending booking' })
  @Throttle({ strict: { limit: 10, ttl: 60_000 } })
  @Post(':id/payment/order')
  createPaymentOrder(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() user: JwtPayload) {
    return this.payments.createOrder(id, user.id);
  }

  @ApiOperation({ summary: 'Sandbox only: simulate the checkout widget signing a payment' })
  @UseGuards(NonProductionGuard) // 404 in production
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
  verifyPayment(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: JwtPayload,
    @Body() dto: VerifyPaymentDto,
  ) {
    return this.payments.verifyAndCapture(id, user.id, dto);
  }

  @ApiOperation({
    summary: 'Check in using the booking QR code (property owner/manager/staff or admin; guests get 403 — check-in happens at the desk)',
  })
  @Post(':id/check-in')
  checkIn(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: JwtPayload,
    @Body() dto: CheckInDto,
  ) {
    return this.bookings.checkIn(id, dto, user);
  }

  @ApiOperation({ summary: 'Check out a booking (property owner/manager/staff or admin; guests get 403)' })
  @Post(':id/check-out')
  checkOut(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() user: JwtPayload) {
    return this.bookings.checkOut(id, user);
  }

  @ApiOperation({ summary: 'Cancel a confirmed booking' })
  @Post(':id/cancel')
  cancel(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() user: JwtPayload, @Body() dto: CancelBookingDto) {
    return this.bookings.cancel(id, user.id, dto);
  }

  @ApiOperation({ summary: 'Price extra hours for my booking (capped) and check the room is free' })
  @Post(':id/extend/quote')
  extendQuote(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() user: JwtPayload, @Body() dto: ExtendHoursDto) {
    return this.payments.quoteExtension(id, user.id, dto.hours);
  }

  @ApiOperation({ summary: 'Create a gateway order for extra hours (free extensions apply at once)' })
  @Throttle({ strict: { limit: 10, ttl: 60_000 } })
  @Post(':id/extend/order')
  extendOrder(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() user: JwtPayload, @Body() dto: ExtendHoursDto) {
    return this.payments.createExtensionOrder(id, user.id, dto.hours);
  }

  @ApiOperation({ summary: 'Sandbox only: simulate the checkout widget signing an extension payment' })
  @UseGuards(NonProductionGuard) // 404 in production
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
  extendVerify(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: JwtPayload,
    @Body() dto: VerifyExtensionDto,
  ) {
    return this.payments.verifyExtension(id, user.id, dto);
  }
}
