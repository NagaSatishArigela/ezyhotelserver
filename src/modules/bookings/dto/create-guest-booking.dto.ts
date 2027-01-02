import { ApiProperty, OmitType } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsString, Matches, MaxLength, MinLength } from 'class-validator';
import { StripTags } from '../../../common/decorators/strip-tags.decorator';
import { CreateBookingDto } from './create-booking.dto';

/**
 * Website checkout with no account. Same as POST /bookings, but the lead
 * guest's name and Indian mobile number are required: the hotel needs them at
 * the desk, and the number is how the booking is linked to an account later.
 */
export class CreateGuestBookingDto extends OmitType(CreateBookingDto, ['guestName', 'guestPhone'] as const) {
  @ApiProperty({ description: 'Lead guest name as on their photo ID' })
  @StripTags()
  @IsString()
  @MinLength(2)
  @MaxLength(100)
  guestName: string;

  @ApiProperty({ description: 'Lead guest mobile number: 10 digits, with or without +91' })
  @Transform(({ value }) => (typeof value === 'string' ? value.replace(/[\s-]/g, '') : value))
  @IsString()
  @Matches(/^(?:\+?91)?[6-9]\d{9}$/, { message: 'guestPhone must be a 10-digit Indian mobile number' })
  guestPhone: string;
}
