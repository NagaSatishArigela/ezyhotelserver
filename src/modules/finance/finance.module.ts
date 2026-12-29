import { Global, Module, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { LedgerService } from './ledger.service';
import { PAYMENT_GATEWAY, PaymentGateway } from './gateway/payment-gateway.interface';
import { DisabledPaymentGateway } from './gateway/disabled-payment-gateway';
import { SandboxPaymentGateway } from './gateway/sandbox-payment-gateway';
import { paymentGatewayChoice } from './gateway/sandbox-policy';

/**
 * Finance infrastructure (Layer C): the double-entry LedgerService and the
 * PaymentGateway provider. Global so domain modules that must post ledger
 * entries or take payment (bookings, payouts) can inject without import wiring —
 * same shared-kernel pattern as DatabaseModule/PlatformModule.
 *
 * The gateway is selected by PAYMENT_PROVIDER at boot (paymentGatewayChoice):
 * a setting that cannot run switches checkout off rather than stopping the
 * server. Only "sandbox" exists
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
        const choice = paymentGatewayChoice({
          NODE_ENV: config.get<string>('NODE_ENV'),
          PAYMENT_PROVIDER: config.get<string>('PAYMENT_PROVIDER'),
          ALLOW_SANDBOX_PAYMENTS: config.get<string>('ALLOW_SANDBOX_PAYMENTS'),
          SANDBOX_PAYMENT_SECRET: config.get<string>('SANDBOX_PAYMENT_SECRET'),
          STAGING_MODE: config.get<string>('STAGING_MODE'),
          JWT_ACCESS_SECRET: config.get<string>('JWT_ACCESS_SECRET'),
        });
        if (choice.kind === 'sandbox') return new SandboxPaymentGateway(choice.secret);
        // case 'razorpay': return new RazorpayPaymentGateway(config); // pilot
        new Logger('FinanceModule').warn(`Checkout disabled: ${choice.reason}`);
        return new DisabledPaymentGateway();
      },
    },
  ],
  exports: [LedgerService, PAYMENT_GATEWAY],
})
export class FinanceModule {}
