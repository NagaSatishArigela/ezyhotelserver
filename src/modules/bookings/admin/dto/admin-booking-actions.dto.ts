import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsIn, IsInt, IsISO8601, IsOptional, IsPositive, IsString, Max, MaxLength, Min, MinLength } from 'class-validator';

const VOID_REASONS = ['fraud', 'emergency', 'duplicate', 'hotel_request', 'other'] as const;
const ADMIN_CANCEL_REASONS = ['guest_request', 'hotel_request', 'admin_decision', 'system_error'] as const;
const FLAG_TYPES = ['suspicious', 'quality_issue', 'partner_complaint', 'other'] as const;

/** POST /admin/bookings/:id/void (M5 spec §3.5). */
export class VoidBookingDto {
  @ApiProperty({ enum: VOID_REASONS })
  @IsIn(VOID_REASONS)
  reasonCategory: (typeof VOID_REASONS)[number];

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(500)
  reasonText?: string;
}

/** POST /admin/bookings/:id/cancel (M5 spec §3.5). */
export class AdminCancelBookingDto {
  @ApiProperty({ enum: ADMIN_CANCEL_REASONS })
  @IsIn(ADMIN_CANCEL_REASONS)
  reasonCategory: (typeof ADMIN_CANCEL_REASONS)[number];

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(500)
  reasonText?: string;
}

/** POST /admin/bookings/:id/refund (M5 spec §3.5). */
export class RefundBookingDto {
  @ApiProperty({ description: 'Amount to refund, in paise' })
  @Type(() => Number)
  @IsInt()
  @IsPositive()
  amountPaise: number;

  @ApiProperty()
  @IsString()
  @MaxLength(100)
  reasonCategory: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(500)
  reasonText?: string;
}

/** POST /admin/bookings/:id/force-checkout (M5 spec §3.5). */
export class ForceCheckoutBookingDto {
  @ApiProperty()
  @IsString()
  @MaxLength(500)
  reasonText: string;
}

/**
 * POST /admin/bookings/:id/extend (M5 spec §3.5, M11). The server prices the
 * extra hours (per-hour with the full-day cap); give either `hours` or a
 * `newCheckOutAt` a whole number of hours after the current check-out. A
 * reason is mandatory. Admin extensions take no payment: the amount is
 * recorded as due on the extension, not posted to the ledger.
 */
export class ExtendBookingDto {
  @ApiPropertyOptional({ description: 'Extra whole hours (alternative to newCheckOutAt)', minimum: 1, maximum: 720 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(720)
  hours?: number;

  @ApiPropertyOptional({ description: 'New check-out timestamp (ISO 8601), whole hours after the current one' })
  @IsOptional()
  @IsISO8601()
  newCheckOutAt?: string;

  @ApiProperty({ description: 'Why the admin is extending this stay (audit trail)', minLength: 5 })
  @IsString()
  @MinLength(5)
  @MaxLength(200)
  reasonText: string;

  @ApiPropertyOptional({
    description: 'Deprecated and ignored: the server prices the extension. Accepted so old clients keep working.',
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @IsPositive()
  extensionAmountPaise?: number;
}

/** POST /admin/bookings/:id/flag (M5 spec §3.5). */
export class FlagBookingDto {
  @ApiProperty({ enum: FLAG_TYPES })
  @IsIn(FLAG_TYPES)
  flagType: (typeof FLAG_TYPES)[number];

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(500)
  flagNotes?: string;
}
