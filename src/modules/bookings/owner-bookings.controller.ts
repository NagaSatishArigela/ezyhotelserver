import { Controller, Get, Param, ParseUUIDPipe, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { PropertyRole } from '@prisma/client';
import { PropertyRoles } from '../auth/decorators/property-roles.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { PropertyRoleGuard } from '../auth/guards/property-role.guard';
import { BookingsService } from './bookings.service';
import { OwnerAnalyticsQueryDto } from './dto/owner-analytics-query.dto';

/**
 * Owner-only booking analytics.
 *
 * M11: `GET :propertyId/bookings` (status/source/q/date filters),
 * `GET :propertyId/bookings/:bookingId` (detail) and `GET :propertyId/dashboard`
 * moved to DeskBookingsController (src/modules/desk) so owners, managers and
 * staff share them; the dashboard there hides revenue from managers unless the
 * owner turned on managersSeeRevenue.
 */
@ApiTags('Bookings')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, PropertyRoleGuard)
@Controller('owner/properties')
export class OwnerBookingsController {
  constructor(private readonly bookings: BookingsService) {}

  @ApiOperation({ summary: 'Owner analytics (revenue/mix) over a look-back window' })
  @PropertyRoles(PropertyRole.OWNER)
  @Get(':propertyId/analytics')
  analytics(
    @Param('propertyId', ParseUUIDPipe) propertyId: string,
    @Query() query: OwnerAnalyticsQueryDto,
  ) {
    return this.bookings.getOwnerAnalytics(propertyId, query.days);
  }
}
