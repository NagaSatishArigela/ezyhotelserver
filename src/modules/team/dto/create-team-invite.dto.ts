import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsEmail, IsIn, IsOptional, IsString, Matches, MaxLength, MinLength } from 'class-validator';
import { PropertyRole } from '@prisma/client';
import { StripTags } from '../../../common/decorators/strip-tags.decorator';

export const INVITABLE_ROLES = [PropertyRole.MANAGER, PropertyRole.STAFF] as const;

export class CreateTeamInviteDto {
  @ApiProperty({ example: 'Ravi Kumar' })
  @StripTags()
  @IsString()
  @MinLength(2)
  @MaxLength(120)
  name: string;

  @ApiProperty({ example: '9876543210', description: '10 digit Indian mobile number' })
  @Matches(/^[6-9]\d{9}$/, { message: 'phone must be a valid 10 digit Indian mobile number' })
  phone: string;

  @ApiPropertyOptional({ example: 'ravi@example.com' })
  @IsOptional()
  @Transform(({ value }) => (typeof value === 'string' ? value.trim().toLowerCase() : value))
  @IsEmail()
  @MaxLength(254)
  email?: string;

  @ApiProperty({ enum: INVITABLE_ROLES })
  @IsIn(INVITABLE_ROLES as unknown as string[], { message: 'role must be MANAGER or STAFF' })
  role: PropertyRole;
}
