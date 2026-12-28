import { GlobalRole, UserStatus } from '@prisma/client';
import {
  IsBoolean,
  IsNumber,
  ValidateIf,
  IsEnum,
  IsInt,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { Type } from 'class-transformer';
export class DirectoryQueryDto {
  @IsOptional() @IsString() @MaxLength(120) q?: string;
  @IsOptional() @IsEnum(GlobalRole) globalRole?: GlobalRole;
  @Type(() => Number) @IsInt() @Min(1) page = 1;
  @Type(() => Number) @IsInt() @Min(1) @Max(100) limit = 20;
}
export class UpdatePlatformUserDto {
  @IsOptional() @IsEnum(GlobalRole) globalRole?: GlobalRole;
  @IsOptional() @IsEnum(UserStatus) status?: UserStatus;
}
export class HotelStatusDto {
  @IsBoolean() suspended: boolean;
}

/** A hotel's own commission rate (0 to 30, two decimals), or null for the platform default. */
export class HotelCommissionDto {
  @ValidateIf((_o, v) => v !== null)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(30)
  commissionPct: number | null;
}

/** PATCH /super-admin/properties/:id/gst: is the hotel registered for GST? */
export class HotelGstDto {
  @IsBoolean()
  gstRegistered: boolean;
}
