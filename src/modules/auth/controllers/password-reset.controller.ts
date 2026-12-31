import { Body, Controller, HttpCode, HttpStatus, Post } from '@nestjs/common';
import { SkipThrottle, Throttle } from '@nestjs/throttler';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { ForgotPasswordDto, ResetPasswordDto } from '../dto/account.dto';
import { PasswordResetService } from '../services/password-reset.service';

@ApiTags('Auth')
@SkipThrottle({ upload: true })
@Controller('auth/password')
export class PasswordResetController {
  constructor(private readonly reset: PasswordResetService) {}

  @ApiOperation({ summary: 'Email a code to reset the password' })
  @Throttle({ default: { limit: 3, ttl: 60_000 } })
  @Post('forgot')
  @HttpCode(HttpStatus.OK)
  forgot(@Body() dto: ForgotPasswordDto) {
    return this.reset.request(dto);
  }

  @ApiOperation({ summary: 'Set a new password with the emailed code' })
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post('reset')
  @HttpCode(HttpStatus.OK)
  resetPassword(@Body() dto: ResetPasswordDto) {
    return this.reset.reset(dto);
  }
}
