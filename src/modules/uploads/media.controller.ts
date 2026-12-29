import { Controller, Get, Header, Param, Res, StreamableFile } from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import { SkipThrottle } from '@nestjs/throttler';
import { Response } from 'express';
import { StorageService } from './storage.service';

/**
 * Public hotel photos, served from the private bucket. Photos are public
 * content (the website shows them to everyone); documents are not, and stay
 * behind UploadsController. Only keys under properties/<id>/photo/ are read.
 */
@ApiExcludeController()
@SkipThrottle()
@Controller('media')
export class MediaController {
  constructor(private readonly storage: StorageService) {}

  @Get('photos/:propertyId/:file')
  // The website and portal are on other sites: allow them to show the image.
  @Header('Cross-Origin-Resource-Policy', 'cross-origin')
  @Header('Cache-Control', 'public, max-age=86400, immutable')
  async photo(
    @Param('propertyId') propertyId: string,
    @Param('file') file: string,
    @Res({ passthrough: true }) res: Response,
  ): Promise<StreamableFile> {
    const photo = await this.storage.openPhoto(propertyId, file);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    return new StreamableFile(photo.body as never, { type: photo.contentType, length: photo.length });
  }
}
