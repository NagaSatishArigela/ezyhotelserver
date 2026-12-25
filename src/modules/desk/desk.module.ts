import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { BookingsRepository } from '../bookings/bookings.repository';
import { PricingService } from '../bookings/pricing/pricing.service';
import { DeskActionsService } from './desk-actions.service';
import { DeskBoardService } from './desk-board.service';
import { DeskBookingsController } from './desk-bookings.controller';
import { DeskController } from './desk.controller';
import { DeskRepository } from './desk.repository';
import { DeskRoomsController } from './desk-rooms.controller';

/**
 * M11 front desk for owners, managers and staff. PrismaService (DatabaseModule),
 * EncryptionService (CryptoModule), LedgerService (FinanceModule) and
 * TypedEventEmitter (EventsModule) are global. BookingsRepository and
 * PricingService are stateless and only need PrismaService, so this module
 * provides its own instances instead of importing BookingsModule.
 */
@Module({
  imports: [AuthModule],
  controllers: [DeskController, DeskBookingsController, DeskRoomsController],
  providers: [DeskActionsService, DeskBoardService, DeskRepository, BookingsRepository, PricingService],
  exports: [DeskBoardService],
})
export class DeskModule {}
