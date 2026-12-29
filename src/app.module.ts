import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { ScheduleModule } from '@nestjs/schedule';
import { ThrottlerModule } from '@nestjs/throttler';
import { TestAwareThrottlerGuard } from './common/guards/test-aware-throttler.guard';
import { APP_THROTTLERS } from './common/guards/throttlers';
import { EventEmitterModule } from '@nestjs/event-emitter';
import { APP_GUARD } from '@nestjs/core';
import { AuthModule } from './modules/auth/auth.module';
import { DatabaseModule } from './modules/database/database.module';
import { RedisModule } from './modules/redis/redis.module';
import { EventsModule } from './common/events/events.module';
import { CryptoModule } from './common/crypto/crypto.module';
import { PropertiesModule } from './modules/properties/properties.module';
import { NotificationsModule } from './modules/notifications/notifications.module';
import { BookingsModule } from './modules/bookings/bookings.module';
import { DisputesModule } from './modules/disputes/disputes.module';
import { ReviewsModule } from './modules/reviews/reviews.module';
import { PayoutsModule } from './modules/payouts/payouts.module';
import { SuperAdminModule } from './modules/super-admin/super-admin.module';
import { SupportModule } from './modules/support/support.module';
import { UploadsModule } from './modules/uploads/uploads.module';
import { PlatformModule } from './modules/platform/platform.module';
import { FinanceModule } from './modules/finance/finance.module';
import { TeamModule } from './modules/team/team.module';
import { validateEnv } from './common/config/env.validation';
import { DeskModule } from './modules/desk/desk.module';
import { DemoModule } from './modules/demo/demo.module';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      envFilePath: ['.env.local', '.env'],
      // Fail closed: refuse to boot in production with sandbox payments,
      // placeholder secrets, a short ENCRYPTION_KEY, etc.
      validate: validateEnv,
    }),
    ScheduleModule.forRoot(),
    // The ONLY inter-domain communication mechanism in the modular monolith.
    // Domain modules (properties, bookings, finance, etc.) must publish/
    // subscribe via EventEmitter2 - never inject services from another
    // domain's module directly. This keeps domains independently
    // extractable later (swap EventEmitter2 for SQS/event bus without
    // changing the contracts in src/common/events).
    EventEmitterModule.forRoot({
      wildcard: true,
      delimiter: '.',
      // 50 listeners supports current 17 domain events × ~3 subscribers each
      // with room to grow before the memory-leak warning fires
      maxListeners: 50,
      verboseMemoryLeak: true,
    }),
    // Tiered rate limits (E17): `default` everywhere; `strict` and `upload`
    // only where a route declares them with @Throttle (see APP_THROTTLERS).
    ThrottlerModule.forRoot(APP_THROTTLERS),
    EventsModule,
    CryptoModule,
    DatabaseModule,
    RedisModule,
    PlatformModule,
    FinanceModule,
    AuthModule,
    PropertiesModule,
    NotificationsModule,
    BookingsModule,
    DeskModule,
    DisputesModule,
    ReviewsModule,
    PayoutsModule,
    SuperAdminModule,
    SupportModule,
    UploadsModule,
    TeamModule,
    DemoModule,
  ],
  providers: [
    {
      provide: APP_GUARD,
      useClass: TestAwareThrottlerGuard,
    },
  ],
})
export class AppModule {}
