import { Injectable, Logger, ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { cert, getApps, initializeApp } from 'firebase-admin/app';
import { DecodedIdToken, getAuth } from 'firebase-admin/auth';

/**
 * Firebase Admin (phone-auth ID tokens). Initialised lazily on first use so a
 * developer machine without Firebase credentials (or with broken ones) still
 * boots: outside production, missing or invalid credentials only log a warning
 * and /auth/firebase answers 401 "Firebase is not configured". In production
 * the credentials are checked at boot and invalid ones stop the app (fail
 * closed); missing ones log a warning, as before.
 */
@Injectable()
export class FirebaseService {
  private readonly logger = new Logger(FirebaseService.name);
  private tried = false;

  constructor(private readonly config: ConfigService) {
    if (this.isProduction()) this.ensureApp();
  }

  private isProduction(): boolean {
    return this.config.get<string>('NODE_ENV') === 'production';
  }

  /** True when a Firebase app is ready. Tries once; later calls reuse the result. */
  private ensureApp(): boolean {
    if (getApps().length > 0) return true;
    if (this.tried) return false;
    this.tried = true;

    const projectId = this.config.get<string>('FIREBASE_PROJECT_ID');
    const clientEmail = this.config.get<string>('FIREBASE_CLIENT_EMAIL');
    const privateKey = this.config.get<string>('FIREBASE_PRIVATE_KEY');
    const databaseUrl = this.config.get<string>('FIREBASE_DATABASE_URL');

    if (!projectId || !clientEmail || !privateKey) {
      this.logger.warn(
        'Firebase auth is not configured. Set FIREBASE_PROJECT_ID, FIREBASE_CLIENT_EMAIL, and FIREBASE_PRIVATE_KEY.',
      );
      return false;
    }

    // Placeholder values from .env.example are treated as "not configured".
    const placeholder =
      projectId.startsWith('your-') ||
      clientEmail.startsWith('your-') ||
      !privateKey.includes('-----BEGIN PRIVATE KEY-----') ||
      privateKey.includes('...');
    if (placeholder) {
      this.logger.warn(
        'Firebase auth is not configured. Set FIREBASE_PROJECT_ID, FIREBASE_CLIENT_EMAIL, and FIREBASE_PRIVATE_KEY.',
      );
      return false;
    }

    try {
      initializeApp({
        credential: cert({
          projectId,
          clientEmail,
          privateKey: privateKey.replace(/\\n/g, '\n'),
        }),
        ...(databaseUrl ? { databaseURL: databaseUrl } : {}),
      });
    } catch (error) {
      if (this.isProduction()) throw error;
      this.logger.warn(
        `Firebase credentials are invalid (${error instanceof Error ? error.message : String(error)}); Firebase auth is off on this machine.`,
      );
      return false;
    }

    this.logger.log('Firebase admin initialized successfully');
    return true;
  }

  private static readonly VERIFY_TIMEOUT_MS = 5_000;

  async verifyIdToken(idToken: string): Promise<DecodedIdToken> {
    if (!this.ensureApp()) {
      throw new UnauthorizedException('Firebase is not configured');
    }

    const timeout = new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error('Firebase verification timeout')), FirebaseService.VERIFY_TIMEOUT_MS),
    );

    try {
      return await Promise.race([getAuth().verifyIdToken(idToken), timeout]);
    } catch (error) {
      if (error instanceof Error && error.message === 'Firebase verification timeout') {
        this.logger.warn({ event: 'firebase.verify_id_token_timeout' });
        throw new ServiceUnavailableException('Authentication service temporarily unavailable. Please try again.');
      }
      this.logger.warn({ event: 'firebase.verify_id_token_failed', error });
      throw new UnauthorizedException('Invalid Firebase ID token');
    }
  }
}
