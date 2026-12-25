import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { ArrayMaxSize, ArrayMinSize, IsArray, IsIn, IsInt, IsOptional, IsUUID, Max, Min } from 'class-validator';

/** POST /pricing/preview — owner price editor preview (paise). */
export class PricingPreviewDto {
  @ApiPropertyOptional({ description: 'Hourly rate in paise' })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(100_000_000)
  hourlyRatePaise?: number;

  @ApiPropertyOptional({ description: 'Full-day price in paise' })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(100_000_000)
  fulldayRatePaise?: number;

  @ApiProperty({ type: [Number], description: 'Stay lengths to price (at most 10)', example: [3, 6, 12, 24] })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(10)
  @IsInt({ each: true })
  @Min(1, { each: true })
  @Max(720, { each: true })
  hours: number[];

  @ApiPropertyOptional({ enum: [1, 2, 3], description: "Hotel minimum stay, to flag lengths below it" })
  @IsOptional()
  @IsIn([1, 2, 3])
  minBookingHours?: number;
}

export class CommissionQueryDto {
  /** A hotel the caller owns, runs or applied for; leave out for the platform default. */
  @IsOptional()
  @IsUUID()
  propertyId?: string;
}
