import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsEmail, IsOptional, IsString, Matches, MaxLength, MinLength } from 'class-validator';

const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);
const lower = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim().toLowerCase() : value);

/** Same rule as registration, so every password in the system meets one bar. */
export const PASSWORD_RULE = /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[^A-Za-z0-9]).+$/;
export const PASSWORD_RULE_MESSAGE = 'Password needs 8 or more characters with an uppercase letter, a lowercase letter, a number and a symbol';

export class UpdateAccountDto {
  @ApiProperty({ example: 'Ramesh Kumar' })
  @Transform(trim)
  @IsString()
  @MinLength(2, { message: 'Name needs at least 2 characters' })
  @MaxLength(120)
  name: string;
}

export class SendPhoneChangeOtpDto {
  @ApiProperty({ example: '9876543210' })
  @Transform(trim)
  @Matches(/^[6-9]\d{9}$/, { message: 'Enter a 10-digit Indian mobile number' })
  phone: string;
}

export class VerifyPhoneChangeDto extends SendPhoneChangeOtpDto {
  @ApiProperty({ example: '123456' })
  @Matches(/^\d{6}$/, { message: 'Enter the 6-digit code' })
  otp: string;
}

export class ChangeEmailDto {
  @ApiProperty({ example: 'ramesh@example.com' })
  @Transform(lower)
  @IsEmail({}, { message: 'Enter a valid email address' })
  @MaxLength(254)
  email: string;

  @ApiPropertyOptional({ description: 'Current password, to confirm it is you. Needed only when the account has a password.' })
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(128)
  currentPassword?: string;
}

export class ChangePasswordDto {
  @ApiProperty()
  @IsString()
  @MinLength(1)
  @MaxLength(128)
  currentPassword: string;

  @ApiProperty({ minLength: 8, maxLength: 128 })
  @IsString()
  @MinLength(8, { message: PASSWORD_RULE_MESSAGE })
  @MaxLength(128)
  @Matches(PASSWORD_RULE, { message: PASSWORD_RULE_MESSAGE })
  newPassword: string;
}

export class ForgotPasswordDto {
  @ApiProperty({ example: 'owner@example.com' })
  @Transform(lower)
  @IsEmail({}, { message: 'Enter a valid email address' })
  @MaxLength(254)
  email: string;
}

export class ResetPasswordDto extends ForgotPasswordDto {
  @ApiProperty({ example: '123456' })
  @Matches(/^\d{6}$/, { message: 'Enter the 6-digit code' })
  code: string;

  @ApiProperty({ minLength: 8, maxLength: 128 })
  @IsString()
  @MinLength(8, { message: PASSWORD_RULE_MESSAGE })
  @MaxLength(128)
  @Matches(PASSWORD_RULE, { message: PASSWORD_RULE_MESSAGE })
  newPassword: string;
}
