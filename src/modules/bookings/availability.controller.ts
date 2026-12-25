import { Controller, Get, Param, ParseUUIDPipe, Query } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { BookingsService } from './bookings.service';
import { AvailabilityQueryDto } from './dto/availability-query.dto';

@ApiTags('Bookings')
@Controller('properties')
export class AvailabilityController {
  constructor(private readonly bookings: BookingsService) {}

  @ApiOperation({ summary: 'Free rooms of a room type per IST hour of a day (approved properties only)' })
  @Get(':propertyId/availability')
  getAvailability(
    @Param('propertyId', ParseUUIDPipe) propertyId: string,
    @Query() query: AvailabilityQueryDto,
  ) {
    return this.bookings.getAvailability(propertyId, query.roomTypeId, query.date);
  }
}
