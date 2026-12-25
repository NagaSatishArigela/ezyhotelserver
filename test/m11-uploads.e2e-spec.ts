import { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { GlobalRole, Property, PropertyRole, PropertyStatus, User } from '@prisma/client';
import { promises as fs } from 'fs';
import { dirname, join } from 'path';
import { signUploadToken } from '../src/modules/uploads/upload-security';
import { createTestApp } from './utils/test-app';
import { resetDatabase } from './utils/reset-database';
import { M11Fixtures } from './utils/m11-fixtures';

/**
 * M11 e2e — uploads security fix: signed single-use upload links, magic-byte
 * checks, size caps, public photos, and documents readable only with a JWT and
 * a role on the property.
 */
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 1)]);
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64, 2)]);
const PDF = Buffer.from('%PDF-1.4\n% test document\n1 0 obj << >> endobj\ntrailer << >>\n%%EOF\n');

describe('M11 uploads (e2e)', () => {
  let app: INestApplication;
  let f: M11Fixtures;
  let owner: User;
  let manager: User;
  let staff: User;
  let otherOwner: User;
  let property: Property;
  const writtenKeys: string[] = [];

  beforeAll(async () => {
    ({ app } = await createTestApp());
    f = new M11Fixtures(app, 9600000000);
  });

  afterAll(async () => {
    const root = join(process.cwd(), 'uploads');
    // Each test's property id is fresh, so its folder holds only this run's files.
    for (const key of writtenKeys) await fs.rm(join(root, dirname(key)), { recursive: true, force: true });
    await app?.close();
  });

  beforeEach(async () => {
    await resetDatabase(f.prisma);
    f.resetCounters();
    owner = await f.createUser();
    manager = await f.createUser();
    staff = await f.createUser();
    otherOwner = await f.createUser();
    property = await f.seedProperty(owner);
    await f.seedProperty(otherOwner, { name: 'Other Hotel' });
    await f.addRole(manager, property, PropertyRole.MANAGER);
    await f.addRole(staff, property, PropertyRole.STAFF);
  });

  async function presign(user: User, body: Record<string, unknown>, status: number) {
    return f
      .http()
      .post('/uploads/presign')
      .set('Authorization', `Bearer ${await f.tokenFor(user)}`)
      .send({ propertyId: property.id, fileName: 'front.png', ...body })
      .expect(status);
  }

  function pathOf(url: string): string {
    return new URL(url).pathname;
  }

  function put(uploadUrl: string, contentType: string, body: Buffer) {
    return f.http().put(pathOf(uploadUrl)).set('Content-Type', contentType).send(body);
  }

  it('photo: presign → PUT → public GET, single use', async () => {
    const res = await presign(owner, { kind: 'photo', contentType: 'image/png', size: PNG.length }, 200);
    expect(res.body.key).toMatch(new RegExp(`^photos/${property.id}/[0-9a-f-]{36}\\.png$`));
    expect(res.body.key).not.toContain('front');
    const stored = await put(res.body.uploadUrl, 'image/png', PNG).expect(200);
    writtenKeys.push(stored.body.key);
    expect(stored.body).toMatchObject({ key: res.body.key, size: PNG.length });

    const got = await f.http().get(pathOf(res.body.url)).expect(200);
    expect(got.headers['content-type']).toMatch(/image\/png/);
    expect(got.headers['x-content-type-options']).toBe('nosniff');
    expect(Buffer.compare(got.body as Buffer, PNG)).toBe(0);

    // Replay of the same signed link is refused.
    expect((await put(res.body.uploadUrl, 'image/png', PNG)).status).toBe(409);
  });

  it('document: presign → PUT → GET needs a JWT and the OWNER role on that property (or an admin)', async () => {
    const res = await presign(owner, { kind: 'document', fileName: 'gst.pdf', contentType: 'application/pdf', size: PDF.length }, 200);
    expect(res.body.key).toMatch(new RegExp(`^documents/${property.id}/[0-9a-f-]{36}\\.pdf$`));
    const stored = await put(res.body.uploadUrl, 'application/pdf', PDF).expect(200);
    writtenKeys.push(stored.body.key);

    const file = res.body.key.split('/').pop() as string;
    const docPath = `/uploads/documents/${property.id}/${file}`;
    // Never served statically.
    expect(pathOf(res.body.url)).toBe(`/uploads/${res.body.key}`);
    expect((await f.http().get(`/uploads/${res.body.key}`)).status).not.toBe(200);

    await f.http().get(docPath).expect(401);
    await f.http().get(docPath).set('Authorization', `Bearer ${await f.tokenFor(otherOwner)}`).expect(403);
    const outsider = await f.createUser();
    await f.http().get(docPath).set('Authorization', `Bearer ${await f.tokenFor(outsider)}`).expect(403);

    const ok = await f.http().get(docPath).set('Authorization', `Bearer ${await f.tokenFor(owner)}`).expect(200);
    expect(ok.headers['content-type']).toMatch(/application\/pdf/);
    expect(ok.headers['cache-control']).toMatch(/no-store/);
    // KYC documents (PAN, GST, bank proof) are the owner's: managers and staff can't read them (H3).
    await f.http().get(docPath).set('Authorization', `Bearer ${await f.tokenFor(manager)}`).expect(403);
    await f.http().get(docPath).set('Authorization', `Bearer ${await f.tokenFor(staff)}`).expect(403);
    const admin = await f.createUser({ globalRole: GlobalRole.ADMIN });
    await f.http().get(docPath).set('Authorization', `Bearer ${await f.tokenFor(admin)}`).expect(200);
    const superAdmin = await f.createUser({ globalRole: GlobalRole.SUPER_ADMIN });
    await f.http().get(docPath).set('Authorization', `Bearer ${await f.tokenFor(superAdmin)}`).expect(200);

    // Path tricks are 404/400, never a file outside the property folder.
    const tricky = await f.http().get(`/uploads/documents/${property.id}/..%2F..%2Fpackage.json`).set('Authorization', `Bearer ${await f.tokenFor(owner)}`);
    expect([400, 404]).toContain(tricky.status);
  });

  it('only the property owner (or the draft owner) can presign; managers and other owners cannot', async () => {
    await presign(manager, { kind: 'photo', contentType: 'image/png', size: 10 }, 403);
    await presign(otherOwner, { kind: 'photo', contentType: 'image/png', size: 10 }, 403);
    await f.http().post('/uploads/presign').send({ propertyId: property.id, kind: 'photo', fileName: 'a.png', contentType: 'image/png', size: 10 }).expect(401);

    const draftOwner = await f.createUser();
    const draft = await f.prisma.property.create({ data: { name: 'Draft', ownerId: draftOwner.id, status: PropertyStatus.draft, amenities: [] } });
    await f
      .http()
      .post('/uploads/presign')
      .set('Authorization', `Bearer ${await f.tokenFor(draftOwner)}`)
      .send({ propertyId: draft.id, kind: 'document', fileName: 'pan.pdf', contentType: 'application/pdf', size: 100 })
      .expect(200);
  });

  it('rejects wrong types and oversize files at presign and at upload', async () => {
    await presign(owner, { kind: 'photo', contentType: 'application/pdf', size: 10 }, 400);
    await presign(owner, { kind: 'document', contentType: 'image/webp', size: 10 }, 400);
    await presign(owner, { kind: 'photo', contentType: 'image/png', size: 5 * 1024 * 1024 + 1 }, 400);
    await presign(owner, { kind: 'document', contentType: 'application/pdf', size: 10 * 1024 * 1024 + 1 }, 400);

    // Magic bytes must match the declared type.
    const fake = await presign(owner, { kind: 'photo', contentType: 'image/png', size: 200 }, 200);
    expect((await put(fake.body.uploadUrl, 'image/png', Buffer.from('<html><script>alert(1)</script></html>'))).status).toBe(415);
    const jpegAsPng = await presign(owner, { kind: 'photo', contentType: 'image/png', size: 200 }, 200);
    expect((await put(jpegAsPng.body.uploadUrl, 'image/png', JPEG)).status).toBe(415);

    // Content-Type must match the link.
    const ct = await presign(owner, { kind: 'photo', contentType: 'image/png', size: 200 }, 200);
    expect((await put(ct.body.uploadUrl, 'image/jpeg', JPEG)).status).toBe(415);

    // More bytes than the link allows.
    const small = await presign(owner, { kind: 'photo', contentType: 'image/png', size: 16 }, 200);
    expect((await put(small.body.uploadUrl, 'image/png', PNG)).status).toBe(413);
  });

  it('rejects expired, forged and malformed upload tokens', async () => {
    const config = app.get(ConfigService);
    const secret = config.get<string>('UPLOAD_SIGNING_SECRET') || `upload-dev:${config.getOrThrow<string>('JWT_ACCESS_SECRET')}`;
    const key = `photos/${property.id}/0f8fad5b-d9cb-469f-a165-70867728950e.png`;

    const expired = signUploadToken({ key, contentType: 'image/png', maxSize: 1000, exp: Date.now() - 1000 }, secret);
    const exp = await f.http().put(`/uploads/put/${expired}`).set('Content-Type', 'image/png').send(PNG).expect(403);
    expect(JSON.stringify(exp.body)).toMatch(/expired/);

    const wrongSecret = signUploadToken({ key, contentType: 'image/png', maxSize: 1000, exp: Date.now() + 60_000 }, 'not-the-server-secret');
    await f.http().put(`/uploads/put/${wrongSecret}`).set('Content-Type', 'image/png').send(PNG).expect(403);

    // Swap the payload of a real token (bigger size, other key) and keep its signature.
    const real = await presign(owner, { kind: 'photo', contentType: 'image/png', size: 16 }, 200);
    const token = pathOf(real.body.uploadUrl).split('/').pop() as string;
    const [, sig] = token.split('.');
    const tampered = Buffer.from(JSON.stringify({ key, contentType: 'image/png', maxSize: 5_000_000, exp: Date.now() + 60_000 })).toString('base64url');
    await f.http().put(`/uploads/put/${tampered}.${sig}`).set('Content-Type', 'image/png').send(PNG).expect(403);

    await f.http().put('/uploads/put/not-a-token').set('Content-Type', 'image/png').send(PNG).expect(403);
  });
});
