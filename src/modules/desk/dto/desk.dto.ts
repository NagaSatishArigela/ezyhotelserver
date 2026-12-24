import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  IsBoolean,
  IsDateString,
  IsEnum,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import { BookingSource, BookingStatus, DeskPaymentMethod, GuestIdType } from '@prisma/client';
import { StripTags } from '../../../common/decorators/strip-tags.decorator';
import { NOTE_CATEGORIES } from '../desk-rules';

// DTOs check types and lengths only. The plain-English desk rules (room
// number, ID digits, passport for foreign guests…) run in desk-rules.ts so the
// desk gets the prototype's messages instead of class-validator's.

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export class DeskPaymentDto {
  @ApiProperty({ enum: DeskPaymentMethod })
  @IsEnum(DeskPaymentMethod)
  method: DeskPaymentMethod;

  @ApiPropertyOptional({ description: 'UPI reference or card slip number' })
  @IsOptional()
  @StripTags()
  @IsString()
  @MaxLength(80)
  reference?: string;
}

export class DeskScanDto {
  @ApiProperty()
  @IsString()
  @MaxLength(200)
  qrCode: string;
}

export class DeskCheckInDto {
  @ApiPropertyOptional({ description: 'QR token shown by the guest (optional when found by search)' })
  @IsOptional()
  @IsString()
  @MaxLength(200)
  qrCode?: string;

  @ApiProperty()
  @StripTags()
  @IsString()
  @MaxLength(40)
  roomNumber: string;

  @ApiPropertyOptional({ enum: GuestIdType })
  @IsOptional()
  @IsEnum(GuestIdType)
  guestIdType?: GuestIdType;

  @ApiPropertyOptional({ description: 'LAST 4 digits of the ID only' })
  @IsOptional()
  @IsString()
  @MaxLength(10)
  guestIdLast4?: string;

  @ApiProperty({ example: 'Indian' })
  @StripTags()
  @IsString()
  @MaxLength(80)
  nationality: string;

  @ApiProperty()
  @Type(() => Number)
  @IsInt()
  guestCount: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  idSeen?: boolean;
}

export class DeskCheckOutDto {
  @ApiPropertyOptional({ description: 'Confirm an early check-out (no refund for unused hours)' })
  @IsOptional()
  @IsBoolean()
  early?: boolean;
}

export class DeskOptionalReasonDto {
  @ApiPropertyOptional()
  @IsOptional()
  @StripTags()
  @IsString()
  @MaxLength(300)
  reason?: string;
}

export class DeskReasonDto {
  @ApiProperty({ minLength: 5 })
  @StripTags()
  @IsString()
  @MaxLength(300)
  reason: string;
}

export class DeskNoteDto {
  @ApiProperty({ enum: NOTE_CATEGORIES })
  @IsIn(NOTE_CATEGORIES)
  category: string;

  @ApiProperty()
  @StripTags()
  @IsString()
  @MaxLength(1200)
  text: string;
}

export class DeskFormCDto {
  @ApiProperty({ description: 'Acknowledgement number from the FRRO portal' })
  @StripTags()
  @IsString()
  @MaxLength(80)
  formCRef: string;
}

export class DeskExtendQuoteDto {
  @ApiProperty()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(168)
  hours: number;
}

export class DeskExtendDto extends DeskExtendQuoteDto {
  @ApiPropertyOptional({ type: DeskPaymentDto, description: 'Required when the extension costs money' })
  @IsOptional()
  @ValidateNested()
  @Type(() => DeskPaymentDto)
  payment?: DeskPaymentDto;
}

export class DeskWalkInDto {
  @ApiProperty()
  @IsUUID()
  roomTypeId: string;

  @ApiProperty()
  @Type(() => Number)
  @IsInt()
  hours: number;

  @ApiProperty()
  @StripTags()
  @IsString()
  @MaxLength(160)
  guestName: string;

  @ApiProperty({ description: '10-digit mobile; +91 / spaces are ignored' })
  @IsString()
  @MaxLength(20)
  guestPhone: string;

  @ApiProperty()
  @Type(() => Number)
  @IsInt()
  guestCount: number;

  @ApiPropertyOptional({ enum: GuestIdType })
  @IsOptional()
  @IsEnum(GuestIdType)
  guestIdType?: GuestIdType;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(10)
  guestIdLast4?: string;

  @ApiProperty({ example: 'Indian' })
  @StripTags()
  @IsString()
  @MaxLength(80)
  nationality: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  idSeen?: boolean;

  @ApiProperty()
  @StripTags()
  @IsString()
  @MaxLength(40)
  roomNumber: string;

  @ApiProperty({ type: DeskPaymentDto })
  @ValidateNested()
  @Type(() => DeskPaymentDto)
  payment: DeskPaymentDto;
}

export class DeskSearchQueryDto {
  @ApiProperty()
  @IsString()
  @MaxLength(80)
  q: string;
}

export class DeskFreeRoomsQueryDto {
  @ApiProperty()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(720)
  hours: number;

  @ApiPropertyOptional({ description: 'ISO instant; defaults to now' })
  @IsOptional()
  @IsDateString()
  from?: string;
}

export class DeskDateQueryDto {
  @ApiPropertyOptional({ description: 'YYYY-MM-DD (IST business day, 6 AM → 6 AM); defaults to today' })
  @IsOptional()
  @Matches(DATE_RE, { message: 'date must be YYYY-MM-DD' })
  date?: string;
}

export class DeskDayCloseDto {
  @ApiPropertyOptional({ description: 'YYYY-MM-DD; defaults to the current business day' })
  @IsOptional()
  @Matches(DATE_RE, { message: 'date must be YYYY-MM-DD' })
  date?: string;
}

export class DeskRegisterQueryDto {
  @ApiPropertyOptional()
  @IsOptional()
  @Matches(DATE_RE, { message: 'from must be YYYY-MM-DD' })
  from?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @Matches(DATE_RE, { message: 'to must be YYYY-MM-DD' })
  to?: string;
}

export class DeskHandoverDto {
  @ApiProperty()
  @StripTags()
  @IsString()
  @MaxLength(2000)
  text: string;
}

export class OutOfOrderDto {
  @ApiProperty()
  @Type(() => Number)
  @IsInt()
  count: number;

  @ApiPropertyOptional()
  @IsOptional()
  @StripTags()
  @IsString()
  @MaxLength(200)
  reason?: string;
}

export class PauseRoomDto {
  @ApiProperty()
  @IsBoolean()
  paused: boolean;
}

export class OwnerBookingsQueryDto {
  @ApiPropertyOptional({ enum: BookingStatus })
  @IsOptional()
  @IsEnum(BookingStatus)
  status?: BookingStatus;

  @ApiPropertyOptional({ enum: BookingSource })
  @IsOptional()
  @IsEnum(BookingSource)
  source?: BookingSource;

  @ApiPropertyOptional({ description: 'Booking number, guest name or phone digits' })
  @IsOptional()
  @IsString()
  @MaxLength(80)
  q?: string;

  @ApiPropertyOptional({ description: 'IST date (YYYY-MM-DD) of check-in' })
  @IsOptional()
  @Matches(DATE_RE, { message: 'date must be YYYY-MM-DD' })
  date?: string;

  @ApiPropertyOptional({ default: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page: number = 1;

  @ApiPropertyOptional({ default: 20 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit: number = 20;
}
