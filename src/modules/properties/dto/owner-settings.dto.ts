import { Transform } from 'class-transformer';
import { normalizeReceptionMobile, normalizeReceptionLandline } from './reception-contact';
import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsBoolean, IsIn, IsInt, IsOptional, IsString, Matches, Max, Min, ValidateIf } from 'class-validator';

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
export const CLEANING_BUFFER_CHOICES = [15, 30, 45, 60] as const;

/**
 * Owner-editable operational settings for a live property. Deliberately narrow:
 * KYC/legal/pricing are NOT editable here (pricing is per-room, see rooms
 * endpoint). `isActive=false` pauses the public listing (owner kill-switch).
 * M11 adds the desk and house settings (buffer, check-in window, night desk…).
 */
export class UpdateOwnerSettingsDto {
  @ApiPropertyOptional()
  @ValidateIf((_dto, value) => value !== undefined)
  @Transform(({ value }) => normalizeReceptionMobile(value))
  @IsString()
  @Matches(/^[6-9]\d{9}$/)
  receptionMobile?: string;

  @ApiPropertyOptional({ nullable: true })
  @IsOptional()
  @Transform(({ value }) => normalizeReceptionLandline(value))
  @IsString()
  @Matches(/^\+?\d{6,15}$/)
  receptionLandline?: string | null;

  @ApiPropertyOptional({ description: 'Default check-in time, HH:MM (24h)' })
  @IsOptional()
  @IsString()
  @Matches(HHMM, { message: 'defaultCheckinTime must be HH:MM' })
  defaultCheckinTime?: string;

  @ApiPropertyOptional({ description: 'Default check-out time, HH:MM (24h)' })
  @IsOptional()
  @IsString()
  @Matches(HHMM, { message: 'defaultCheckoutTime must be HH:MM' })
  defaultCheckoutTime?: string;

  @ApiPropertyOptional({ enum: [1, 2, 3], description: 'Hotel minimum stay in hours' })
  @IsOptional()
  @IsIn([1, 2, 3])
  minBookingHours?: number;

  @ApiPropertyOptional({ description: 'Pause (false) or resume (true) the public listing' })
  @IsOptional()
  @IsBoolean()
  isActive?: boolean;

  @ApiPropertyOptional({ enum: CLEANING_BUFFER_CHOICES, description: 'Minutes a room stays blocked after each check-out' })
  @IsOptional()
  @IsIn([...CLEANING_BUFFER_CHOICES])
  cleaningBufferMinutes?: number;

  @ApiPropertyOptional({ description: 'Earliest app check-in, HH:MM IST (ignored with nightDesk)' })
  @IsOptional()
  @IsString()
  @Matches(HHMM, { message: 'checkinFrom must be HH:MM' })
  checkinFrom?: string;

  @ApiPropertyOptional({ description: 'Latest app check-in, HH:MM IST (ignored with nightDesk)' })
  @IsOptional()
  @IsString()
  @Matches(HHMM, { message: 'checkinTo must be HH:MM' })
  checkinTo?: string;

  @ApiPropertyOptional({ description: '24-hour check-in: only when staff are at the desk all night' })
  @IsOptional()
  @IsBoolean()
  nightDesk?: boolean;

  @ApiPropertyOptional({ description: 'Desk must record a guest ID at check-in' })
  @IsOptional()
  @IsBoolean()
  requireGuestId?: boolean;

  @ApiPropertyOptional({ description: 'Managers see revenue on the dashboard' })
  @IsOptional()
  @IsBoolean()
  managersSeeRevenue?: boolean;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  couplesWelcome?: boolean;

  @ApiPropertyOptional({ description: 'Guests with a local (same-city) ID are accepted' })
  @IsOptional()
  @IsBoolean()
  localIdAccepted?: boolean;

  @ApiPropertyOptional({ minimum: 18, maximum: 25 })
  @IsOptional()
  @IsInt()
  @Min(18)
  @Max(25)
  minGuestAge?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  dailyReportEmail?: boolean;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  whatsappAlerts?: boolean;
}
