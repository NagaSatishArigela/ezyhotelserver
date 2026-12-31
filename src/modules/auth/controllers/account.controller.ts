import { Body, Controller, Get, HttpCode, HttpStatus, Patch, Post, UseGuards } from '@nestjs/common';
import { SkipThrottle, Throttle } from '@nestjs/throttler';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { CurrentUser } from '../decorators/current-user.decorator';
import { ChangeEmailDto, ChangePasswordDto, SendPhoneChangeOtpDto, UpdateAccountDto, VerifyPhoneChangeDto } from '../dto/account.dto';
import { JwtAuthGuard } from '../guards/jwt-auth.guard';
import { JwtPayload } from '../interfaces/jwt-payload.interface';
import { AccountService } from '../services/account.service';

/** My profile: every signed-in person, every role. */
@ApiTags('Me')
@UseGuards(JwtAuthGuard)
@SkipThrottle({ upload: true })
@Controller('me/account')
export class AccountController {
  constructor(private readonly account: AccountService) {}

  @ApiOperation({ summary: 'My profile' })
  @Get()
  get(@CurrentUser() user: JwtPayload) {
    return this.account.get(user);
  }

  @ApiOperation({ summary: 'Change my name' })
  @Patch()
  update(@CurrentUser() user: JwtPayload, @Body() dto: UpdateAccountDto) {
    return this.account.updateName(user, dto);
  }

  @ApiOperation({ summary: 'Send a code to a new mobile number' })
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @Post('phone/send-otp')
  @HttpCode(HttpStatus.OK)
  sendPhoneOtp(@CurrentUser() user: JwtPayload, @Body() dto: SendPhoneChangeOtpDto) {
    return this.account.sendPhoneChangeOtp(user, dto.phone);
  }

  @ApiOperation({ summary: 'Confirm the code and change my mobile number' })
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post('phone/verify')
  @HttpCode(HttpStatus.OK)
  verifyPhone(@CurrentUser() user: JwtPayload, @Body() dto: VerifyPhoneChangeDto) {
    return this.account.verifyPhoneChange(user, dto);
  }

  @ApiOperation({ summary: 'Change my email (asks for the current password)' })
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @Post('email')
  @HttpCode(HttpStatus.OK)
  changeEmail(@CurrentUser() user: JwtPayload, @Body() dto: ChangeEmailDto) {
    return this.account.changeEmail(user, dto);
  }

  @ApiOperation({ summary: 'Change my password and sign out other devices' })
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @Post('password')
  @HttpCode(HttpStatus.OK)
  changePassword(@CurrentUser() user: JwtPayload, @Body() dto: ChangePasswordDto) {
    return this.account.changePassword(user, dto);
  }

  @ApiOperation({ summary: 'Devices signed in to my account' })
  @Get('sessions')
  sessions(@CurrentUser() user: JwtPayload) {
    return this.account.sessions(user);
  }

  @ApiOperation({ summary: 'Sign out every other device' })
  @Post('sessions/sign-out-others')
  @HttpCode(HttpStatus.OK)
  signOutOthers(@CurrentUser() user: JwtPayload) {
    return this.account.signOutOthers(user);
  }
}
