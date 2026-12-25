import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { PropertyRole } from '@prisma/client';
import { Request, Response } from 'express';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { PropertyRoles } from '../auth/decorators/property-roles.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { PropertyRoleGuard } from '../auth/guards/property-role.guard';
import { JwtPayload } from '../auth/interfaces/jwt-payload.interface';
import { PresignUploadDto } from './dto/presign-upload.dto';
import { PresignResult, UploadsService } from './uploads.service';

// Onboarding can upload up to 25 photos plus KYC documents in one sitting; the
// global 'upload' tier (20/hour per route) would block that, so these routes
// get their own, still bounded, allowance.
const UPLOAD_THROTTLE = { upload: { limit: 120, ttl: 3_600_000 } };

@ApiTags('Uploads')
@Controller('uploads')
export class UploadsController {
  constructor(private readonly uploads: UploadsService) {}

  @ApiOperation({ summary: 'Get a short-lived signed upload link for a property photo or document' })
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard)
  @Throttle(UPLOAD_THROTTLE)
  @Post('presign')
  @HttpCode(200)
  presign(
    @CurrentUser() user: JwtPayload,
    @Body() dto: PresignUploadDto,
  ): Promise<PresignResult> {
    return this.uploads.presign(user, dto);
  }

  @ApiOperation({ summary: 'Upload the raw file to a signed upload link (single use, 10 minutes)' })
  @Throttle(UPLOAD_THROTTLE)
  @Put('put/:token')
  @HttpCode(200)
  put(
    @Param('token') token: string,
    @Headers('content-type') contentType: string | undefined,
    @Headers('content-length') contentLength: string | undefined,
    @Req() request: Request,
  ) {
    return this.uploads.receive(token, contentType, contentLength, request);
  }

  @ApiOperation({ summary: 'Read a verification (KYC) document: the property OWNER or ADMIN/SUPER_ADMIN only' })
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, PropertyRoleGuard)
  // Security review H3: KYC documents (PAN, GST, bank proof) are the owner's.
  // Managers and staff never read them; admins pass the guard for review.
  @PropertyRoles(PropertyRole.OWNER)
  @Get('documents/:propertyId/:file')
  async document(
    @Param('propertyId', ParseUUIDPipe) propertyId: string,
    @Param('file') file: string,
    @Res() res: Response,
  ): Promise<void> {
    const { key, contentType } = await this.uploads.documentFile(propertyId, file);
    res.setHeader('Content-Type', contentType);
    res.setHeader('Content-Disposition', `inline; filename="${file}"`);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, no-store');
    // Allow the portal (another origin) to embed/fetch the document.
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    res.sendFile(key, { root: this.uploads.rootDir }, (error?: Error) => {
      if (error && !res.headersSent) {
        res.status(404).json({
          success: false,
          statusCode: 404,
          error: { message: 'Document not found', statusCode: 404 },
          timestamp: new Date().toISOString(),
        });
      }
    });
  }
}
