import { Module } from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { MediaController } from './media.controller';
import { PhotoUrlInterceptor } from './photo-url.interceptor';
import { AuthModule } from '../auth/auth.module';
import { UploadsController } from './uploads.controller';
import { StorageService } from './storage.service';
import { UploadsService } from './uploads.service';

@Module({
  imports: [AuthModule],
  controllers: [UploadsController, MediaController],
  providers: [StorageService, UploadsService, { provide: APP_INTERCEPTOR, useClass: PhotoUrlInterceptor }],
  exports: [StorageService],
})
export class UploadsModule {}
