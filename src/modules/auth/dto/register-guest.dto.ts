import { Transform } from 'class-transformer';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsOptional, IsString, IsUUID, MaxLength } from 'class-validator';

/** POST /auth/register-guest: sign up with a verified mobile number, and a name if the guest gives one. */
export class RegisterGuestDto {
  @ApiProperty({
    example: 'a1b2c3d4-e5f6-7890-abcd-ef1234567890',
    description: 'Short-lived verification token from POST /auth/verify-otp',
  })
  @IsUUID('4', { message: 'verificationToken must be a valid token' })
  verificationToken: string;

  @ApiPropertyOptional({ example: 'Ramesh Kumar', maxLength: 120, description: 'Name on the guest\'s photo ID; can be added later' })
  @IsOptional()
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @MaxLength(120)
  name?: string;
}
