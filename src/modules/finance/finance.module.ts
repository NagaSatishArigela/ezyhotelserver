import { Global, Module, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { LedgerService } from './ledger.service';
import { PAYMENT_GATEWAY, PaymentGateway } from './gateway/payment-gateway.interface';
import { DisabledPaymentGateway } from './gateway/disabled-payment-gateway';
import { SandboxPaymentGateway } from './gateway/sandbox-payment-gateway';
import { sandboxSecret } from './gateway/sandbox-policy';

/**
 * Finance infrastructure (Layer C): the double-entry LedgerService and the
 * PaymentGateway provider. Global so domain modules that must post ledger
 * entries or take payment (bookings, payouts) can inject without import wiring —
 * same shared-kernel pattern as DatabaseModule/PlatformModule.
 *
 * The gateway is selected by PAYMENT_PROVIDER at boot. Only "sandbox" exists
 * today; adding "razorpay" is a new adapter class + a case here — no caller
 * changes, because everyone depends on the PaymentGateway interface.
 */
@Global()
@Module({
  providers: [
    LedgerService,
    {
      provide: PAYMENT_GATEWAY,
      inject: [ConfigService],
      useFactory: (config: ConfigService): PaymentGateway => {
        const production = config.get<string>('NODE_ENV') === 'production';
        const provider = config.get<string>('PAYMENT_PROVIDER') ?? (production ? 'disabled' : 'sandbox');
        if (provider === 'disabled' || (production && provider === 'sandbox')) {
          new Logger('FinanceModule').warn('Checkout disabled: a production payment provider is not configured');
          return new DisabledPaymentGateway();
        }
        switch (provider) {
          case 'sandbox': {
            // M5: only in development/test, or with ALLOW_SANDBOX_PAYMENTS=true
            // outside production; never the built-in secret outside dev/test.
            const secret = sandboxSecret({
              NODE_ENV: config.get<string>('NODE_ENV'),
              ALLOW_SANDBOX_PAYMENTS: config.get<string>('ALLOW_SANDBOX_PAYMENTS'),
              SANDBOX_PAYMENT_SECRET: config.get<string>('SANDBOX_PAYMENT_SECRET'),
            });
            return new SandboxPaymentGateway(secret);
          }
          // case 'razorpay': return new RazorpayPaymentGateway(config); // pilot
          default:
            throw new Error(`Unsupported PAYMENT_PROVIDER: ${provider}`);
        }
      },
    },
  ],
  exports: [LedgerService, PAYMENT_GATEWAY],
})
export class FinanceModule {}
