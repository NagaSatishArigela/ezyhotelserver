import { Body, Controller, Get, HttpCode, HttpStatus, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { SkipThrottle } from '@nestjs/throttler';
import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { JwtPayload } from '../../auth/interfaces/jwt-payload.interface';
import { CommissionQueryDto } from '../dto/pricing-preview.dto';
import { BookingsService } from '../bookings.service';
import { PricingPreviewDto } from '../dto/pricing-preview.dto';
import { PreviewResult } from './pricing-preview';

/** Owner price-editor preview (M11). Any signed-in role; reads no property data. */
@ApiTags('Pricing')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
// The editor previews on every keystroke: exempt from the strict/upload tiers (200/min default stays).
@SkipThrottle({ strict: true, upload: true })
@Controller('pricing')
export class PricingController {
  constructor(private readonly bookings: BookingsService) {}

  @ApiOperation({ summary: 'Check rates against the platform rules and preview capped prices' })
  @HttpCode(HttpStatus.OK)
  @Post('preview')
  preview(@Body() dto: PricingPreviewDto): Promise<PreviewResult> {
    return this.bookings.previewPricing(dto);
  }

  @ApiOperation({
    summary: "Commission the platform keeps on app bookings: the super admin's default, or the hotel's own rate",
  })
  @Get('commission')
  commission(@Query() query: CommissionQueryDto, @CurrentUser() user: JwtPayload) {
    return this.bookings.commissionFor(user, query.propertyId);
  }
}
