import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsISO8601, IsInt, IsOptional, IsUUID, Matches, Max, Min } from 'class-validator';

/** POST /public/properties/:propertyId/quote */
export class PublicQuoteDto {
  @ApiProperty({ description: 'Room type within the property' })
  @IsUUID()
  roomTypeId: string;

  @ApiProperty({ description: 'Stay length in whole hours', minimum: 1, maximum: 720 })
  @IsInt()
  @Min(1)
  @Max(720)
  hours: number;

  @ApiPropertyOptional({ description: 'Planned check-in (ISO time). Festival prices go by its IST date; default now.' })
  @IsOptional()
  @IsISO8601()
  checkInAt?: string;
}

/** GET /public/properties/:propertyId/availability?roomTypeId&date */
export class PublicAvailabilityQueryDto {
  @ApiProperty({ description: 'Room type to check' })
  @IsUUID()
  roomTypeId: string;

  @ApiProperty({ description: 'IST calendar date, YYYY-MM-DD' })
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'date must be YYYY-MM-DD' })
  date: string;
}
