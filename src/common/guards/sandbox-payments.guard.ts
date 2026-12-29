import { CanActivate, Injectable, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { sandboxPaymentsAllowed } from '../../modules/finance/gateway/sandbox-policy';

/**
 * Hides the sandbox checkout simulators (POST /bookings/:id/payment/simulate,
 * /extend/simulate) unless sandbox payments are allowed: NODE_ENV
 * development/test, or ALLOW_SANDBOX_PAYMENTS=true outside production
 * (security review M5), or STAGING_MODE=true. 404, as if the route did not
 * exist.
 */
@Injectable()
export class SandboxPaymentsGuard implements CanActivate {
  constructor(private readonly config: ConfigService) {}

  canActivate(): boolean {
    const allowed = sandboxPaymentsAllowed({
      NODE_ENV: this.config.get<string>('NODE_ENV'),
      ALLOW_SANDBOX_PAYMENTS: this.config.get<string>('ALLOW_SANDBOX_PAYMENTS'),
      STAGING_MODE: this.config.get<string>('STAGING_MODE'),
    });
    if (!allowed) throw new NotFoundException();
    return true;
  }
}
