import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { DemoController } from './demo.controller';
import { DemoSeedService } from './demo-seed.service';

/** Staging mode only: demo data at start-up and one-tap demo sign-ins. */
@Module({
  imports: [AuthModule],
  controllers: [DemoController],
  providers: [DemoSeedService],
  exports: [DemoSeedService],
})
export class DemoModule {}
