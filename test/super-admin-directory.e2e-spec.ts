import { INestApplication } from '@nestjs/common';
import { GlobalRole, PropertyRole, PropertyStatus, UserStatus } from '@prisma/client';
import { createTestApp } from './utils/test-app';
import { resetDatabase } from './utils/reset-database';
import { M11Fixtures } from './utils/m11-fixtures';

/**
 * The super admin's users, owners and hotels lists: tabs with counts, hotel
 * names in place of ids, and filters. Real HTTP against Postgres.
 */
describe('Super admin directory (e2e)', () => {
  let app: INestApplication;
  let f: M11Fixtures;

  beforeAll(async () => {
    ({ app } = await createTestApp());
    f = new M11Fixtures(app, 9600000000);
  });

  afterAll(async () => {
    await app?.close();
  });

  beforeEach(async () => {
    await resetDatabase(f.prisma);
    f.resetCounters();
  });

  async function world() {
    const admin = await f.createUser({ globalRole: GlobalRole.SUPER_ADMIN, name: 'Boss' });
    const support = await f.createUser({ globalRole: GlobalRole.SUPPORT, name: 'Helper' });
    const owner = await f.createUser({ name: 'Ravi Owner' });
    const applicant = await f.createUser({ name: 'Anita Applicant' });
    const staff = await f.createUser({ name: 'Desk Staff' });
    const guest = await f.createUser({ name: 'Guest One' });
    const gone = await f.createUser({ name: 'Gone User', status: UserStatus.deleted });
    const paused = await f.createUser({ name: 'Paused Guest', status: UserStatus.suspended });
    const live = await f.seedProperty(owner, { name: 'Sea View Inn', city: 'Visakhapatnam' });
    const draft = await f.seedProperty(owner, { name: 'Second Draft', city: 'Araku', status: PropertyStatus.draft });
    const pending = await f.seedProperty(applicant, { name: 'Hilltop Stay', city: 'Araku', status: PropertyStatus.pending_review });
    // A real applicant has no OWNER role until approval; the fixture adds one.
    await f.prisma.userPropertyRole.deleteMany({ where: { userId: applicant.id } });
    await f.addRole(staff, live, PropertyRole.STAFF);
    return { admin, support, owner, applicant, staff, guest, gone, paused, live, draft, pending, token: await f.tokenFor(admin) };
  }

  const get = (token: string, path: string, query: Record<string, string> = {}) =>
    f.http().get(path).query(query).set('Authorization', `Bearer ${token}`).expect(200);

  it('counts each users tab, names hotels instead of ids and leaves deleted accounts out by default', async () => {
    const w = await world();
    const all = (await get(w.token, '/super-admin/users', { limit: '100' })).body;
    // 8 people, one deleted.
    expect(all.total).toBe(7);
    expect(all.counts).toEqual({ all: 7, owners: 2, hotel_staff: 1, guests: 2, platform: 2, suspended: 1, deleted: 1 });
    expect(all.items.find((u: { id: string }) => u.id === w.gone.id)).toBeUndefined();

    const owner = all.items.find((u: { id: string }) => u.id === w.owner.id);
    expect(owner.hotels.map((h: { propertyName: string }) => h.propertyName).sort()).toEqual(['Second Draft', 'Sea View Inn']);
    expect(owner.hotels.every((h: { role: string }) => h.role === 'OWNER')).toBe(true);
    // The applicant has no OWNER role yet but owns the hotel row.
    const applicant = all.items.find((u: { id: string }) => u.id === w.applicant.id);
    expect(applicant.hotels).toEqual([expect.objectContaining({ propertyName: 'Hilltop Stay', propertyStatus: 'pending_review', role: 'OWNER' })]);
    const staff = all.items.find((u: { id: string }) => u.id === w.staff.id);
    expect(staff.hotels).toEqual([expect.objectContaining({ propertyName: 'Sea View Inn', role: 'STAFF' })]);

    const ids = async (query: Record<string, string>) =>
      (await get(w.token, '/super-admin/users', { limit: '100', ...query })).body.items.map((u: { id: string }) => u.id).sort();
    expect(await ids({ type: 'owners' })).toEqual([w.owner.id, w.applicant.id].sort());
    expect(await ids({ type: 'hotel_staff' })).toEqual([w.staff.id]);
    expect(await ids({ type: 'guests' })).toEqual([w.guest.id, w.paused.id].sort());
    expect(await ids({ type: 'platform' })).toEqual([w.admin.id, w.support.id].sort());
    expect(await ids({ status: 'suspended' })).toEqual([w.paused.id]);
    expect(await ids({ status: 'deleted' })).toEqual([w.gone.id]);
    expect(await ids({ q: 'ravi' })).toEqual([w.owner.id]);

    const byName = (await get(w.token, '/super-admin/users', { sort: 'name', limit: '100' })).body.items.map((u: { name: string }) => u.name);
    expect(byName[0]).toBe('Anita Applicant');
  });

  it('lists owners with their hotels and live hotel count', async () => {
    const w = await world();
    const body = (await get(w.token, '/super-admin/owners')).body;
    expect(body.counts).toEqual({ all: 2, active: 2, suspended: 0 });
    const owner = body.items.find((o: { id: string }) => o.id === w.owner.id);
    expect(owner).toMatchObject({ name: 'Ravi Owner', liveHotels: 1 });
    expect(owner.hotels.map((h: { name: string }) => h.name).sort()).toEqual(['Second Draft', 'Sea View Inn']);
    expect(body.items.find((o: { id: string }) => o.id === w.applicant.id)).toMatchObject({ liveHotels: 0 });
  });

  it('counts each hotels tab and filters by tab and city', async () => {
    const w = await world();
    const all = (await get(w.token, '/super-admin/properties')).body;
    expect(all.counts).toEqual({ all: 3, live: 1, review: 1, changes: 0, drafts: 1, suspended: 0, rejected: 0 });
    expect(all.items[0]).toEqual(expect.objectContaining({ createdAt: expect.any(String), owner: expect.objectContaining({ phone: w.owner.phone }) }));

    const names = async (query: Record<string, string>) =>
      (await get(w.token, '/super-admin/properties', query)).body.items.map((p: { name: string }) => p.name).sort();
    expect(await names({ group: 'live' })).toEqual(['Sea View Inn']);
    expect(await names({ group: 'review' })).toEqual(['Hilltop Stay']);
    expect(await names({ city: 'araku' })).toEqual(['Hilltop Stay', 'Second Draft']);
    // Counts follow the search, not the tab.
    expect((await get(w.token, '/super-admin/properties', { city: 'Araku', group: 'drafts' })).body.counts).toMatchObject({ all: 2, drafts: 1, review: 1, live: 0 });
  });

  it('refuses unknown filters and anyone but the super admin', async () => {
    const w = await world();
    await f.http().get('/super-admin/users').query({ type: 'robots' }).set('Authorization', `Bearer ${w.token}`).expect(400);
    await f.http().get('/super-admin/properties').query({ group: 'everything' }).set('Authorization', `Bearer ${w.token}`).expect(400);
    await f.http().get('/super-admin/owners').set('Authorization', `Bearer ${await f.tokenFor(w.support)}`).expect(403);
  });
});
