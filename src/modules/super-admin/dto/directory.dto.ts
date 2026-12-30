import { GlobalRole, UserStatus } from '@prisma/client';
import {
  IsBoolean,
  IsIn,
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
export const DIRECTORY_SORTS = ['newest', 'oldest', 'name'] as const;
export type DirectorySort = (typeof DIRECTORY_SORTS)[number];

export class DirectoryQueryDto {
  @IsOptional() @IsString() @MaxLength(120) q?: string;
  @IsOptional() @IsEnum(GlobalRole) globalRole?: GlobalRole;
  @IsOptional() @IsIn(DIRECTORY_SORTS) sort?: DirectorySort;
  @Type(() => Number) @IsInt() @Min(1) page = 1;
  @Type(() => Number) @IsInt() @Min(1) @Max(100) limit = 20;
}

/** Who a person is to the platform, for the users list's tabs. */
export const USER_TYPES = ['owners', 'hotel_staff', 'guests', 'platform'] as const;
export type UserType = (typeof USER_TYPES)[number];

/** GET /super-admin/users. Without `status`, deleted accounts are left out. */
export class UsersQueryDto extends DirectoryQueryDto {
  @IsOptional() @IsIn(USER_TYPES) type?: UserType;
  @IsOptional() @IsEnum(UserStatus) status?: UserStatus;
}

/** GET /super-admin/owners: people who own or applied with at least one hotel. */
export class OwnersQueryDto extends DirectoryQueryDto {
  @IsOptional() @IsEnum(UserStatus) status?: UserStatus;
}

/** The hotels list's tabs, each a set of property statuses. */
export const HOTEL_GROUPS = {
  live: ['approved'],
  review: ['pending_review', 'escalated'],
  changes: ['needs_revision'],
  drafts: ['draft'],
  suspended: ['suspended'],
  rejected: ['rejected'],
} as const;
export type HotelGroup = keyof typeof HOTEL_GROUPS;

/** GET /super-admin/properties. */
export class PropertiesQueryDto extends DirectoryQueryDto {
  @IsOptional() @IsIn(Object.keys(HOTEL_GROUPS)) group?: HotelGroup;
  @IsOptional() @IsString() @MaxLength(80) city?: string;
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
