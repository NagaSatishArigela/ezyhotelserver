import { Body, Controller, Get, HttpCode, HttpStatus, Param, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { SkipThrottle } from '@nestjs/throttler';
import { BookingsService } from './bookings.service';
import { PublicAvailabilityQueryDto, PublicQuoteDto } from './dto/public-quote.dto';
import { PublicCardsDto } from './dto/public-cards.dto';
import { PublicCardsService } from './public-cards.service';

/**
 * Guest-facing, unauthenticated price quote and availability (M11). Lives in
 * the bookings module (it reads bookings and pricing) so PropertiesModule
 * never has to import BookingsModule.
 */
@ApiTags('Properties / Public')
// Guest apps re-quote as the hours picker moves: exempt from the strict write
// tier and the hourly upload tier; the 200/min default still caps abuse.
@SkipThrottle({ strict: true, upload: true })
@Controller('public/properties')
export class PublicBookingsController {
  constructor(
    private readonly bookings: BookingsService,
    private readonly cardsService: PublicCardsService,
  ) {}

  @ApiOperation({
    summary: 'Card data for up to 24 hotels: couples and ID policy, rating, price with GST, free now or next free time, day strip',
  })
  @HttpCode(HttpStatus.OK)
  @Post('cards')
  cards(@Body() dto: PublicCardsDto) {
    return this.cardsService.cards(dto.propertyIds, dto.checkInAt, dto.hours);
  }

  @ApiOperation({ summary: 'Price a stay of N hours (capped at the full-day price) with GST' })
  @HttpCode(HttpStatus.OK)
  @Post(':propertyId/quote')
  quote(@Param('propertyId', ParseUUIDPipe) propertyId: string, @Body() dto: PublicQuoteDto) {
    return this.bookings.getPublicQuote(propertyId, dto.roomTypeId, dto.hours, dto.checkInAt);
  }

  @ApiOperation({ summary: 'Start times (30-min steps, IST) with the longest stay that fits' })
  @Get(':propertyId/availability')
  availability(
    @Param('propertyId', ParseUUIDPipe) propertyId: string,
    @Query() query: PublicAvailabilityQueryDto,
  ) {
    return this.bookings.getPublicAvailability(propertyId, query.roomTypeId, query.date);
  }
}
