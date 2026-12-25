import { UnauthorizedException } from '@nestjs/common';

const apps: unknown[] = [];
const initializeApp = jest.fn();
const cert = jest.fn();
// firebase-admin v13+ modular entry points.
jest.mock('firebase-admin/app', () => ({
  getApps: () => apps,
  initializeApp: (...a: unknown[]) => initializeApp(...a),
  cert: (...a: unknown[]) => cert(...a),
}));
jest.mock('firebase-admin/auth', () => ({
  getAuth: () => ({ verifyIdToken: jest.fn(async () => ({ uid: 'u1' })) }),
}));

import { FirebaseService } from '../services/firebase.service';

const config = (env: Record<string, string>) => ({ get: (k: string) => env[k] }) as never;
const creds = { FIREBASE_PROJECT_ID: 'p', FIREBASE_CLIENT_EMAIL: 'e@x', FIREBASE_PRIVATE_KEY: '-----BEGIN PRIVATE KEY-----\\nbad\\n-----END PRIVATE KEY-----' };

describe('FirebaseService (lazy init)', () => {
  beforeEach(() => {
    apps.length = 0;
    initializeApp.mockReset();
    cert.mockReset();
  });

  it('outside production: does not touch Firebase at boot; missing credentials → 401 on use', async () => {
    const svc = new FirebaseService(config({ NODE_ENV: 'development' }));
    expect(initializeApp).not.toHaveBeenCalled();
    await expect(svc.verifyIdToken('t')).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('outside production: invalid credentials only warn and Firebase stays off', async () => {
    cert.mockImplementation(() => {
      throw new Error('Failed to parse private key');
    });
    const svc = new FirebaseService(config({ NODE_ENV: 'development', ...creds }));
    await expect(svc.verifyIdToken('t')).rejects.toThrow('Firebase is not configured');
    await expect(svc.verifyIdToken('t')).rejects.toThrow('Firebase is not configured');
    expect(cert).toHaveBeenCalledTimes(1); // tried once
  });

  it('treats .env.example placeholders as not configured, even in production', async () => {
    const placeholders = { FIREBASE_PROJECT_ID: 'your-project-id', FIREBASE_CLIENT_EMAIL: 'your-client-email', FIREBASE_PRIVATE_KEY: '-----BEGIN PRIVATE KEY-----\\n...\\n-----END PRIVATE KEY-----' };
    const svc = new FirebaseService(config({ NODE_ENV: 'production', ...placeholders }));
    expect(cert).not.toHaveBeenCalled();
    await expect(svc.verifyIdToken('t')).rejects.toThrow('Firebase is not configured');
  });

  it('production: invalid credentials stop the boot', () => {
    cert.mockImplementation(() => {
      throw new Error('Failed to parse private key');
    });
    expect(() => new FirebaseService(config({ NODE_ENV: 'production', ...creds }))).toThrow('Failed to parse private key');
  });

  it('initialises on first use with valid credentials', async () => {
    cert.mockReturnValue({});
    initializeApp.mockImplementation(() => apps.push({}));
    const svc = new FirebaseService(config({ NODE_ENV: 'test', ...creds }));
    expect(initializeApp).not.toHaveBeenCalled();
    await expect(svc.verifyIdToken('t')).resolves.toEqual({ uid: 'u1' });
    expect(initializeApp).toHaveBeenCalledTimes(1);
  });
});
