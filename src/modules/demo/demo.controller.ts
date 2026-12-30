import { Body, Controller, Get, HttpCode, HttpStatus, NotFoundException, Post, Req } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ApiExcludeController } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { IsIn, IsString } from 'class-validator';
import { Request } from 'express';
import { stagingMode } from '../../common/config/staging-mode';
import { AuthService } from '../auth/services/auth.service';
import { DEMO_ACCOUNTS, DEMO_PORTAL_ROLES } from './demo-data';

/** Portal roles, plus the website's demo guest (not listed on the portal). */
const DEMO_LOGIN_KEYS = [...DEMO_PORTAL_ROLES.map((r) => r.key), 'guest'];

class DemoLoginDto {
  @IsString()
  @IsIn(DEMO_LOGIN_KEYS)
  role!: string;
}

/**
 * One-tap demo sign-ins for a staging server (STAGING_MODE=true). Anywhere
 * else every route here is a 404, as if it did not exist.
 */
@ApiExcludeController()
@Controller('demo')
export class DemoController {
  constructor(private readonly config: ConfigService, private readonly auth: AuthService) {}

  private assertStaging(): void {
    if (!stagingMode({ STAGING_MODE: this.config.get<string>('STAGING_MODE') })) throw new NotFoundException();
  }

  @Get('roles')
  roles() {
    this.assertStaging();
    return DEMO_PORTAL_ROLES.map(({ key, role, what }) => ({ key, role, what, email: DEMO_ACCOUNTS[key].email }));
  }

  @Post('login')
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  login(@Body() dto: DemoLoginDto, @Req() request: Request) {
    this.assertStaging();
    const key = dto.role as keyof typeof DEMO_ACCOUNTS;
    return this.auth.signInDemoAccount(DEMO_ACCOUNTS[key].email, { device: request.get('user-agent'), ip: request.ip });
  }
}
