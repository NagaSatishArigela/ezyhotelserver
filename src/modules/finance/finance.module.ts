import { Global, Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { LedgerService } from './ledger.service';
import { PAYMENT_GATEWAY, PaymentGateway } from './gateway/payment-gateway.interface';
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
        const isProduction = config.get<string>('NODE_ENV') === 'production';
        const configured = config.get<string>('PAYMENT_PROVIDER');
        // Fail closed: production never falls back to the sandbox, which
        // confirms bookings without taking any money.
        if (isProduction && (!configured || configured === 'sandbox')) {
          throw new Error('PAYMENT_PROVIDER must be a real gateway in production (sandbox is not allowed)');
        }
        const provider = configured ?? 'sandbox';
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
