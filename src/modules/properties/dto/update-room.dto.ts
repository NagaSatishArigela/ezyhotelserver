import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsInt, IsOptional, Max, Min } from 'class-validator';

/**
 * Owner edit of a single existing room type on a live property. `type` is NOT
 * editable (it's part of the unique key and defines the inventory). Rates are
 * in RUPEES here (owner-facing) and converted to *Paise on save. Editing rates
 * affects only future bookings; existing bookings keep their captured price.
 */
export class UpdateRoomDto {
  @ApiPropertyOptional({ minimum: 0, maximum: 500 })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(500)
  count?: number;

  // M11 rate rules (hourly ₹100–₹5,000, full day ≥ 4× hourly) come from
  // PlatformSettings and are enforced by the service (validateRates), so a
  // super-admin change applies without a deploy. These are sanity bounds only.
  @ApiPropertyOptional({ description: 'Hourly rate in rupees (platform rule: ₹100–₹5,000 by default)', minimum: 1, maximum: 100000 })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(100000)
  hourlyRate?: number;

  @ApiPropertyOptional({ description: 'Full-day price in rupees (platform rule: at least 4× the hourly rate)', minimum: 1, maximum: 1000000 })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(1000000)
  fulldayRate?: number;

  @ApiPropertyOptional({ minimum: 1, maximum: 500 })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(500)
  maxOccupancy?: number;
}
