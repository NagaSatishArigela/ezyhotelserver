import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsInt, IsNotEmpty, IsOptional, IsString, Max, Min } from 'class-validator';

/** POST /bookings/:id/extend/quote and /extend/order — extra whole hours. */
export class ExtendHoursDto {
  @ApiProperty({ description: 'Extra whole hours to add to the stay', minimum: 1, maximum: 720 })
  @IsInt()
  @Min(1)
  // Hard ceiling only; the service enforces PlatformSettings.maxStayDays for the whole stay.
  @Max(720)
  hours: number;
}

/** POST /bookings/:id/extend/verify — gateway checkout result for an extension order. */
export class VerifyExtensionDto {
  @ApiProperty({ description: 'Gateway order id from POST /bookings/:id/extend/order' })
  @IsString()
  @IsNotEmpty()
  orderId: string;

  @ApiProperty({ description: 'Gateway payment id from checkout' })
  @IsString()
  @IsNotEmpty()
  paymentId: string;

  @ApiProperty({ description: 'HMAC signature from checkout' })
  @IsString()
  @IsNotEmpty()
  signature: string;

  @ApiPropertyOptional({
    description:
      'Hours ordered (optional). Only used if the server lost the order intent; the re-priced amount must equal the paid amount.',
  })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(720)
  hours?: number;
}
