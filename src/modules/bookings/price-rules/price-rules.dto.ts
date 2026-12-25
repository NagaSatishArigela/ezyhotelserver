import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsBoolean, IsIn, IsInt, IsOptional, IsString, IsUUID, Length, Matches, Max, Min } from 'class-validator';

const DATE = /^\d{4}-\d{2}-\d{2}$/;

export class CreatePriceRuleDto {
  @ApiProperty({ example: 'Diwali 2027' })
  @IsString()
  @Length(2, 80)
  name: string;

  @ApiPropertyOptional({ description: 'One room type; leave out for every room type' })
  @IsOptional()
  @IsUUID()
  roomTypeId?: string | null;

  @ApiProperty({ example: '2027-10-27', description: 'IST date, included' })
  @Matches(DATE)
  startsOn: string;

  @ApiProperty({ example: '2027-10-31', description: 'IST date, included' })
  @Matches(DATE)
  endsOn: string;

  @ApiProperty({ enum: ['percent', 'fixed'] })
  @IsIn(['percent', 'fixed'])
  mode: 'percent' | 'fixed';

  @ApiPropertyOptional({ description: 'percent mode: -50 to 50, not 0' })
  @IsOptional()
  @IsInt()
  @Min(-50)
  @Max(50)
  percent?: number | null;

  @ApiPropertyOptional({ description: 'fixed mode: festival hourly price in paise' })
  @IsOptional()
  @IsInt()
  @Min(100)
  hourlyRatePaise?: number | null;

  @ApiPropertyOptional({ description: 'fixed mode: festival full-day price in paise' })
  @IsOptional()
  @IsInt()
  @Min(100)
  fulldayRatePaise?: number | null;

  @ApiPropertyOptional({ default: true })
  @IsOptional()
  @IsBoolean()
  isActive?: boolean;
}

export class UpdatePriceRuleDto {
  @IsOptional() @IsString() @Length(2, 80) name?: string;
  @IsOptional() @IsUUID() roomTypeId?: string | null;
  @IsOptional() @Matches(DATE) startsOn?: string;
  @IsOptional() @Matches(DATE) endsOn?: string;
  @IsOptional() @IsIn(['percent', 'fixed']) mode?: 'percent' | 'fixed';
  @IsOptional() @IsInt() @Min(-50) @Max(50) percent?: number | null;
  @IsOptional() @IsInt() @Min(100) hourlyRatePaise?: number | null;
  @IsOptional() @IsInt() @Min(100) fulldayRatePaise?: number | null;
  @IsOptional() @IsBoolean() isActive?: boolean;
}

export class EnablePresetDto {
  @ApiPropertyOptional({ default: 20, description: 'Percent above normal, 1 to 50' })
  @IsOptional()
  @IsInt()
  @Min(-50)
  @Max(50)
  percent?: number;
}
