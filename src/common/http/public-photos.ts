import { join } from 'path';
import { NestExpressApplication } from '@nestjs/platform-express';

/**
 * Serve ONLY property photos statically (public listing images). Marked
 * Cross-Origin-Resource-Policy: cross-origin so the portal (3000) and
 * storefront (3001) can load them across origins despite helmet's default
 * same-site CORP. KYC documents under uploads/documents are NEVER served
 * statically: they go through the authenticated
 * GET /uploads/documents/:propertyId/:file route (UploadsController).
 *
 * Shared by main.ts and the e2e harness so tests exercise the real setup.
 */
export function servePublicPhotos(app: NestExpressApplication): void {
  app.useStaticAssets(join(process.cwd(), 'uploads', 'photos'), {
    prefix: '/uploads/photos/',
    index: false,
    dotfiles: 'deny',
    setHeaders: (res) => {
      res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
      res.setHeader('X-Content-Type-Options', 'nosniff');
    },
  });
}
