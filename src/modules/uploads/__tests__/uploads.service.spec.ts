import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Logger,
  NotFoundException,
  PayloadTooLargeException,
  UnsupportedMediaTypeException,
} from '@nestjs/common';
import { GlobalRole, PropertyRole } from '@prisma/client';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { Readable } from 'stream';
import { UploadsService } from '../uploads.service';

const PROPERTY_ID = '3f2a1b4c-5d6e-4f70-8a9b-0c1d2e3f4a5b';
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]);
const PDF = Buffer.from('%PDF-1.7\n%\u00e2\u00e3');

function configFrom(values: Record<string, string | undefined>) {
  return {
    get: jest.fn((key: string) => values[key]),
    getOrThrow: jest.fn((key: string) => {
      const value = values[key];
      if (value === undefined) throw new Error(`missing ${key}`);
      return value;
    }),
  };
}

describe(UploadsService.name, () => {
  beforeAll(() => {
    jest.spyOn(Logger.prototype, 'log').mockImplementation();
    jest.spyOn(Logger.prototype, 'warn').mockImplementation();
  });

  const users = { hasPropertyRole: jest.fn() };
  const prisma = { property: { findUnique: jest.fn() } };
  const redisClient = { set: jest.fn() };
  const owner = { id: 'owner-1', globalRole: GlobalRole.USER };
  let root: string;
  let service: UploadsService;

  function build(values: Record<string, string | undefined>) {
    const s = new UploadsService(
      configFrom(values) as never,
      users as never,
      prisma as never,
      { client: redisClient } as never,
    );
    s.onModuleInit();
    (s as unknown as { rootDir: string }).rootDir = root;
    return s;
  }

  beforeEach(() => {
    jest.clearAllMocks();
    root = mkdtempSync(join(tmpdir(), 'ezy-uploads-'));
    users.hasPropertyRole.mockResolvedValue(true);
    redisClient.set.mockResolvedValue('OK');
    service = build({
      NODE_ENV: 'test',
      JWT_ACCESS_SECRET: 'jwt-access-secret-for-tests-0123456789',
      PUBLIC_API_URL: 'https://api.example.test/',
    });
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  const presignPhoto = (overrides: Record<string, unknown> = {}) =>
    service.presign(owner, {
      propertyId: PROPERTY_ID,
      kind: 'photo',
      fileName: '../../evil.php',
      contentType: 'image/jpeg',
      size: JPEG.length,
      ...overrides,
    } as never);

  const tokenOf = (uploadUrl: string) => uploadUrl.split('/uploads/put/')[1];

  describe('onModuleInit', () => {
    it('refuses to start in production without UPLOAD_SIGNING_SECRET', () => {
      expect(() => build({ NODE_ENV: 'production', JWT_ACCESS_SECRET: 'x'.repeat(40) })).toThrow(
        'UPLOAD_SIGNING_SECRET must be set in production',
      );
    });

    it('uses localhost and PORT when PUBLIC_API_URL is not set', async () => {
      service = build({ NODE_ENV: 'development', JWT_ACCESS_SECRET: 'x'.repeat(40), PORT: '4100' });
      const result = await presignPhoto();
      expect(result.uploadUrl.startsWith('http://localhost:4100/uploads/put/')).toBe(true);
    });
  });

  describe('presign', () => {
    it('returns a signed link and a uuid key that ignores the client file name', async () => {
      const result = await presignPhoto();
      expect(result.key).toMatch(new RegExp(`^photos/${PROPERTY_ID}/[0-9a-f-]{36}\\.jpg$`));
      expect(result.url).toBe(`https://api.example.test/uploads/${result.key}`);
      expect(result.uploadUrl).toMatch(/^https:\/\/api\.example\.test\/uploads\/put\/[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
      expect(users.hasPropertyRole).toHaveBeenCalledWith('owner-1', PROPERTY_ID, [PropertyRole.OWNER]);
    });

    it('denies users who do not own the property (or draft)', async () => {
      users.hasPropertyRole.mockResolvedValue(false);
      await expect(presignPhoto()).rejects.toThrow(ForbiddenException);
    });

    it('lets admins upload for an existing property', async () => {
      prisma.property.findUnique.mockResolvedValue({ id: PROPERTY_ID });
      const admin = { id: 'admin-1', globalRole: GlobalRole.ADMIN };
      await expect(
        service.presign(admin, {
          propertyId: PROPERTY_ID,
          kind: 'document',
          fileName: 'pan.pdf',
          contentType: 'application/pdf',
          size: 100,
        } as never),
      ).resolves.toEqual(expect.objectContaining({ key: expect.stringMatching(/^documents\//) }));
      expect(users.hasPropertyRole).not.toHaveBeenCalled();
    });

    it('rejects disallowed types and oversized files', async () => {
      await expect(presignPhoto({ contentType: 'image/svg+xml' })).rejects.toThrow(BadRequestException);
      await expect(presignPhoto({ contentType: 'application/pdf' })).rejects.toThrow(BadRequestException);
      await expect(presignPhoto({ size: 5 * 1024 * 1024 + 1 })).rejects.toThrow(BadRequestException);
    });
  });

  describe('receive', () => {
    it('stores the file under the key and returns its url', async () => {
      const { uploadUrl, key, url } = await presignPhoto();
      const result = await service.receive(
        tokenOf(uploadUrl),
        'image/jpeg',
        String(JPEG.length),
        Readable.from([JPEG]),
      );
      expect(result).toEqual({ key, url, size: JPEG.length });
      expect(readFileSync(join(root, key)).equals(JPEG)).toBe(true);
    });

    it('rejects a reused link', async () => {
      const { uploadUrl } = await presignPhoto();
      redisClient.set.mockResolvedValue(null);
      await expect(
        service.receive(tokenOf(uploadUrl), 'image/jpeg', undefined, Readable.from([JPEG])),
      ).rejects.toThrow(ConflictException);
    });

    it('rejects a content type other than the signed one', async () => {
      const { uploadUrl } = await presignPhoto();
      await expect(
        service.receive(tokenOf(uploadUrl), 'image/png', undefined, Readable.from([JPEG])),
      ).rejects.toThrow(UnsupportedMediaTypeException);
      expect(redisClient.set).not.toHaveBeenCalled();
    });

    it('rejects bytes that are not really the declared type', async () => {
      const { uploadUrl, key } = await presignPhoto({ size: 100 });
      await expect(
        service.receive(tokenOf(uploadUrl), 'image/jpeg', undefined, Readable.from([Buffer.from('<svg onload=alert(1)>')])),
      ).rejects.toThrow(UnsupportedMediaTypeException);
      expect(existsSync(join(root, key))).toBe(false);
    });

    it('enforces the size bound to the link, with or without Content-Length', async () => {
      const { uploadUrl } = await presignPhoto({ size: 4 });
      await expect(
        service.receive(tokenOf(uploadUrl), 'image/jpeg', '8', Readable.from([JPEG])),
      ).rejects.toThrow(PayloadTooLargeException);
      const second = await presignPhoto({ size: 4 });
      await expect(
        service.receive(tokenOf(second.uploadUrl), 'image/jpeg', undefined, Readable.from([JPEG])),
      ).rejects.toThrow(PayloadTooLargeException);
    });

    it('rejects forged and expired links', async () => {
      const { uploadUrl } = await presignPhoto();
      const token = tokenOf(uploadUrl);
      await expect(
        service.receive(`${token}x`, 'image/jpeg', undefined, Readable.from([JPEG])),
      ).rejects.toThrow(ForbiddenException);
      const realNow = Date.now;
      Date.now = () => realNow() + 11 * 60 * 1000;
      try {
        await expect(
          service.receive(token, 'image/jpeg', undefined, Readable.from([JPEG])),
        ).rejects.toThrow(ForbiddenException);
      } finally {
        Date.now = realNow;
      }
    });

    it('rejects an empty body', async () => {
      const { uploadUrl } = await presignPhoto();
      await expect(
        service.receive(tokenOf(uploadUrl), 'image/jpeg', '0', Readable.from([])),
      ).rejects.toThrow(BadRequestException);
    });
  });

  describe('documentFile', () => {
    it('finds a stored document', async () => {
      const { uploadUrl, key } = await service.presign(owner, {
        propertyId: PROPERTY_ID,
        kind: 'document',
        fileName: 'pan.pdf',
        contentType: 'application/pdf',
        size: PDF.length,
      } as never);
      await service.receive(tokenOf(uploadUrl), 'application/pdf', undefined, Readable.from([PDF]));
      const file = key.split('/').pop() as string;
      await expect(service.documentFile(PROPERTY_ID, file)).resolves.toEqual({
        key,
        contentType: 'application/pdf',
      });
    });

    it('404s for unknown or unsafe file names', async () => {
      await expect(service.documentFile(PROPERTY_ID, '../../etc/passwd')).rejects.toThrow(NotFoundException);
      await expect(
        service.documentFile(PROPERTY_ID, '9a8b7c6d-5e4f-4a3b-9c2d-1e0f9a8b7c6d.pdf'),
      ).rejects.toThrow(NotFoundException);
    });
  });
});
