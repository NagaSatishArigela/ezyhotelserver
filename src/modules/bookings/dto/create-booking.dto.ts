import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { BookingType } from '@prisma/client';
import {
  IsDateString,
  IsEmail,
  IsEnum,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';
import { StripTags } from '../../../common/decorators/strip-tags.decorator';

export class CreateBookingDto {
  @ApiProperty({ description: 'Property being booked' })
  @IsUUID()
  propertyId: string;

  @ApiProperty({ description: 'Room type within the property' })
  @IsUUID()
  roomTypeId: string;

  @ApiPropertyOptional({
    enum: BookingType,
    description:
      'Optional label, derived from the hours (< 24 h hourly, else fullday). Old clients sending fullday with no hours get 24 h.',
  })
  @IsOptional()
  @IsEnum(BookingType)
  bookingType?: BookingType;

  @ApiProperty({ description: 'Requested check-in instant, ISO timestamp' })
  @IsDateString()
  checkInAt: string;

  @ApiPropertyOptional({
    description:
      "Stay length in whole hours (hotel minimum up to the platform's longest stay, 168 h by default). Defaults to the hotel minimum, or 24 for a legacy fullday request.",
    minimum: 1,
    maximum: 720,
  })
  @IsOptional()
  @IsInt()
  @Min(1)
  // Hard ceiling only; the service enforces PlatformSettings.maxStayDays × 24 (7 days by default).
  @Max(720)
  durationHours?: number;

  @ApiProperty({ description: 'Number of guests for this booking' })
  @IsInt()
  @Min(1)
  @Max(50)
  guestCount: number;

  @ApiPropertyOptional({ description: 'Lead guest full name shown to the property at check-in' })
  @IsOptional()
  @IsString()
  @MinLength(2)
  @MaxLength(100)
  guestName?: string;

  @ApiPropertyOptional({ description: 'Lead guest contact phone; accepts +91, spaces and 10-digit forms' })
  @IsOptional()
  @IsString()
  @Matches(/^\+?[\d\s-]{10,15}$/, { message: 'guestPhone must be a valid contact number' })
  guestPhone?: string;

  @ApiPropertyOptional({ description: 'Lead guest email for the booking confirmation' })
  @IsOptional()
  @IsEmail()
  @MaxLength(200)
  guestEmail?: string;

  @ApiPropertyOptional({ description: 'Optional special requests for the stay' })
  @IsOptional()
  @StripTags()
  @IsString()
  @MaxLength(500)
  specialRequests?: string;
}
