import { INestApplication } from '@nestjs/common';
import { Property, PropertyRole, RoomType, User } from '@prisma/client';
import { OtpDeliveryService } from '../src/modules/auth/services/otp-delivery.service';
import { createTestApp } from './utils/test-app';
import { resetDatabase } from './utils/reset-database';
import { M11Fixtures, errMsg, istAt, istDatePlus, randomPhone } from './utils/m11-fixtures';

/**
 * M11 e2e — team invites (owner invites → code → invitee verifies the phone by
 * OTP → registers → logs in → sees the property), and the server-enforced
 * manager access matrix (contract "Manager access").
 */
describe('M11 team invites and manager access (e2e)', () => {
  let app: INestApplication;
  let f: M11Fixtures;
  let lastOtp: Map<string, string>;

  beforeAll(async () => {
    ({ app } = await createTestApp());
    f = new M11Fixtures(app, 9400000000);
    lastOtp = new Map();
    // Capture the code instead of sending an SMS: the rest of the OTP flow runs for real.
    jest.spyOn(app.get(OtpDeliveryService), 'send').mockImplementation(async (phone: string, otp: string) => {
      lastOtp.set(phone, otp);
    });
  });

  afterAll(async () => {
    await f?.resetPlatformSettings();
    await app?.close();
  });

  beforeEach(async () => {
    await resetDatabase(f.prisma);
    await f.resetPlatformSettings();
    f.resetCounters();
  });

  async function verificationTokenFor(phone: string): Promise<string> {
    await f.http().post('/auth/send-otp').send({ phone }).expect(201);
    const otp = lastOtp.get(phone);
    expect(otp).toMatch(/^\d{6}$/);
    const res = await f.http().post('/auth/verify-otp').send({ phone, otp }).expect(201);
    expect(res.body.needsRegistration).toBe(true);
    return res.body.verificationToken as string;
  }

  async function invite(property: Property, ownerToken: string, phone: string, role: PropertyRole = PropertyRole.MANAGER) {
    const res = await f
      .http()
      .post(`/owner/properties/${property.id}/team/invites`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ name: 'Desk Manager', phone, email: 'desk.manager@ezyhotels.test', role })
      .expect(201);
    expect(res.body.code).toMatch(/^[A-Z0-9]{8}$/);
    return res.body as { invite: { id: string; status: string }; code: string };
  }

  describe('invite → code → OTP-verified registration → login → /me/properties', () => {
    it('creates a manager account bound to the invited phone and lists the property with the MANAGER role', async () => {
      const owner = await f.createUser();
      const ownerToken = await f.tokenFor(owner);
      const property = await f.seedProperty(owner, { name: 'Beach Road Inn' });
      const phone = randomPhone();
      const { code, invite: inv } = await invite(property, ownerToken, phone);
      expect(inv.status).toBe('pending');

      const team = await f.http().get(`/owner/properties/${property.id}/team`).set('Authorization', `Bearer ${ownerToken}`).expect(200);
      expect(team.body.invites).toHaveLength(1);
      expect(JSON.stringify(team.body)).not.toContain(code); // the code is shown once, stored hashed

      const verificationToken = await verificationTokenFor(phone);
      const reg = await f
        .http()
        .post('/auth/team-invite/register')
        .send({ code: code.toLowerCase(), verificationToken, name: 'Priya Desk', email: 'priya.desk@ezyhotels.test', password: 'Desk@12345' })
        .expect(201);
      expect(reg.body.tokens.accessToken).toEqual(expect.any(String));
      expect(reg.body.user.phone).toBe(phone);

      // The code is single-use.
      const again = await f
        .http()
        .post('/auth/team-invite/register')
        .send({ code, verificationToken: await verificationTokenFor(randomPhone()), name: 'Someone Else', email: 'someone@ezyhotels.test', password: 'Desk@12345' });
      expect([400, 409]).toContain(again.status);

      const login = await f.http().post('/auth/login').send({ email: 'priya.desk@ezyhotels.test', password: 'Desk@12345' }).expect(201);
      const managerToken = login.body.tokens?.accessToken ?? login.body.accessToken;
      expect(managerToken).toEqual(expect.any(String));

      const mine = await f.http().get('/me/properties').set('Authorization', `Bearer ${managerToken}`).expect(200);
      expect(mine.body).toEqual([
        expect.objectContaining({
          id: property.id, propertyId: property.id, name: 'Beach Road Inn', role: PropertyRole.MANAGER,
          status: 'approved', isActive: true, isApplicant: false,
          // develop's hotel permissions for a manager (default role).
          permissions: expect.arrayContaining(['view_bookings', 'check_in_out']),
        }),
      ]);

      // The manager can open the desk with the real login token.
      await f.http().get(`/owner/properties/${property.id}/desk/today`).set('Authorization', `Bearer ${managerToken}`).expect(200);

      const ownerMine = await f.http().get('/me/properties').set('Authorization', `Bearer ${ownerToken}`).expect(200);
      expect(ownerMine.body).toEqual([expect.objectContaining({ id: property.id, role: PropertyRole.OWNER, isApplicant: true, permissions: expect.arrayContaining(['manage_settings']) })]);

      const teamAfter = await f.http().get(`/owner/properties/${property.id}/team`).set('Authorization', `Bearer ${ownerToken}`).expect(200);
      expect(teamAfter.body.members.map((m: { role: string }) => m.role).sort()).toEqual(['MANAGER', 'OWNER']);
    });

    it('refuses a verification token for a different phone, a bad code and an expired invite', async () => {
      const owner = await f.createUser();
      const ownerToken = await f.tokenFor(owner);
      const property = await f.seedProperty(owner);
      const { code, invite: inv } = await invite(property, ownerToken, randomPhone());

      const wrongPhone = await f
        .http()
        .post('/auth/team-invite/register')
        .send({ code, verificationToken: await verificationTokenFor(randomPhone()), name: 'Wrong Number', email: 'wrong@ezyhotels.test', password: 'Desk@12345' })
        .expect(403);
      expect(errMsg(wrongPhone)).toMatch(/different mobile number/);

      await f
        .http()
        .post('/auth/team-invite/register')
        .send({ code: 'ZZZZZZZZ', verificationToken: await verificationTokenFor(randomPhone()), name: 'Bad Code', email: 'bad@ezyhotels.test', password: 'Desk@12345' })
        .expect(400);

      await f.prisma.teamInvite.update({ where: { id: inv.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
      const expired = await f
        .http()
        .post('/auth/team-invite/register')
        .send({ code, verificationToken: '6f1c2d4e-1b2a-4c3d-9e8f-123456789abc', name: 'Late Comer', email: 'late@ezyhotels.test', password: 'Desk@12345' })
        .expect(400);
      expect(errMsg(expired)).toMatch(/expired/);
    });

    it('lets an existing user accept with the matching phone only; owner can revoke and remove', async () => {
      const owner = await f.createUser();
      const ownerToken = await f.tokenFor(owner);
      const property = await f.seedProperty(owner);
      const staffUser = await f.createUser();
      const stranger = await f.createUser();
      const { code } = await invite(property, ownerToken, staffUser.phone, PropertyRole.STAFF);

      await f.http().post('/team/invites/accept').set('Authorization', `Bearer ${await f.tokenFor(stranger)}`).send({ code }).expect(403);
      const accepted = await f.http().post('/team/invites/accept').set('Authorization', `Bearer ${await f.tokenFor(staffUser)}`).send({ code }).expect(200);
      expect(accepted.body.property).toMatchObject({ id: property.id, role: PropertyRole.STAFF });
      // Contract: { property: MyPropertyView } — the same row GET /me/properties returns.
      expect(Object.keys(accepted.body).sort()).toEqual(['property']);
      expect(Object.keys(accepted.body.property).sort()).toEqual(['city', 'id', 'isActive', 'name', 'role', 'status', 'submissionRef']);
      const mine = await f.http().get('/me/properties').set('Authorization', `Bearer ${await f.tokenFor(staffUser)}`).expect(200);
      expect(mine.body).toContainEqual(expect.objectContaining(accepted.body.property));

      const second = await invite(property, ownerToken, randomPhone());
      const revoked = await f.http().delete(`/owner/properties/${property.id}/team/invites/${second.invite.id}`).set('Authorization', `Bearer ${ownerToken}`).expect(200);
      expect(revoked.body.status).toBe('revoked');

      await f.http().delete(`/owner/properties/${property.id}/team/members/${owner.id}`).set('Authorization', `Bearer ${ownerToken}`).expect(400);
      await f.http().delete(`/owner/properties/${property.id}/team/members/${staffUser.id}`).set('Authorization', `Bearer ${ownerToken}`).expect(200);
      await f.http().get(`/owner/properties/${property.id}/desk/today`).set('Authorization', `Bearer ${await f.tokenFor(staffUser)}`).expect(403);
    });
  });

  // ─── Access matrix ─────────────────────────────────────────────────────

  describe('manager access matrix (server-enforced)', () => {
    let owner: User;
    let manager: User;
    let staff: User;
    let nobody: User;
    let otherOwner: User;
    let property: Property;
    let otherProperty: Property;
    let room: RoomType;
    let bookingId: string;

    beforeEach(async () => {
      owner = await f.createUser();
      manager = await f.createUser();
      staff = await f.createUser();
      nobody = await f.createUser();
      otherOwner = await f.createUser();
      property = await f.seedProperty(owner);
      otherProperty = await f.seedProperty(otherOwner, { name: 'Another Hotel' });
      await f.addRole(manager, property, PropertyRole.MANAGER);
      await f.addRole(staff, property, PropertyRole.STAFF);
      room = await f.seedRoomType(property.id, { count: 3 });
      await f.seedRoomType(otherProperty.id);
      const b = await f.seedBooking(property, room, { checkInAt: istAt(istDatePlus(1), 10) });
      bookingId = b.id;
    });

    type Call = { name: string; method: 'get' | 'post' | 'patch'; path: () => string; body?: () => Record<string, unknown>; query?: () => Record<string, string> };
    const deskAllowed: Call[] = [
      { name: 'desk today', method: 'get', path: () => `/owner/properties/${property.id}/desk/today` },
      { name: 'desk search', method: 'get', path: () => `/owner/properties/${property.id}/desk/search`, query: () => ({ q: '3210' }) },
      { name: 'desk free rooms', method: 'get', path: () => `/owner/properties/${property.id}/desk/free-rooms`, query: () => ({ hours: '3' }) },
      { name: 'desk timeline', method: 'get', path: () => `/owner/properties/${property.id}/desk/timeline` },
      { name: 'desk handover', method: 'get', path: () => `/owner/properties/${property.id}/desk/handover` },
      { name: 'desk day close preview', method: 'get', path: () => `/owner/properties/${property.id}/desk/day-close` },
      { name: 'guest register', method: 'get', path: () => `/owner/properties/${property.id}/desk/guest-register` },
      { name: 'bookings list', method: 'get', path: () => `/owner/properties/${property.id}/bookings` },
      { name: 'booking detail', method: 'get', path: () => `/owner/properties/${property.id}/bookings/${bookingId}` },
      { name: 'dashboard', method: 'get', path: () => `/owner/properties/${property.id}/dashboard` },
      { name: 'rooms list', method: 'get', path: () => `/properties/${property.id}/rooms` },
      { name: 'reviews', method: 'get', path: () => `/owner/properties/${property.id}/reviews` },
      { name: 'disputes', method: 'get', path: () => `/owner/properties/${property.id}/disputes` },
      { name: 'out of order', method: 'patch', path: () => `/owner/properties/${property.id}/rooms/${room.id}/out-of-order`, body: () => ({ count: 0 }) },
    ];
    const ownerOnly: Call[] = [
      { name: 'analytics', method: 'get', path: () => `/owner/properties/${property.id}/analytics` },
      { name: 'team', method: 'get', path: () => `/owner/properties/${property.id}/team` },
      { name: 'team invite', method: 'post', path: () => `/owner/properties/${property.id}/team/invites`, body: () => ({ name: 'X Person', phone: '9123456780', role: 'STAFF' }) },
      { name: 'settings read', method: 'get', path: () => `/properties/${property.id}/settings` },
      { name: 'settings save', method: 'patch', path: () => `/properties/${property.id}/settings`, body: () => ({ nightDesk: false }) },
      { name: 'room price', method: 'patch', path: () => `/properties/${property.id}/rooms/${room.id}`, body: () => ({ hourlyRate: 250 }) },
      { name: 'room pause', method: 'patch', path: () => `/owner/properties/${property.id}/rooms/${room.id}/pause`, body: () => ({ paused: false }) },
      { name: 'onboarding draft', method: 'get', path: () => `/properties/${property.id}/draft` },
    ];

    async function call(c: Call, user: User) {
      let req = f.http()[c.method](c.path()).set('Authorization', `Bearer ${await f.tokenFor(user)}`);
      if (c.query) req = req.query(c.query());
      if (c.body) req = req.send(c.body());
      return req;
    }

    it('owner can use every area', async () => {
      for (const c of [...deskAllowed, ...ownerOnly]) {
        const res = await call(c, owner);
        expect({ name: c.name, status: res.status < 300 }).toEqual({ name: c.name, status: true });
      }
    });

    it.each([
      ['MANAGER', () => manager],
      ['STAFF', () => staff],
    ])('%s can use the desk, bookings, availability and out-of-order', async (_label, who) => {
      // develop's permission defaults: STAFF has no manage_reviews or manage_disputes.
      const staffDenied = ['reviews', 'disputes'];
      const calls = _label === 'STAFF' ? deskAllowed.filter((c) => !staffDenied.includes(c.name)) : deskAllowed;
      for (const c of calls) {
        const res = await call(c, who());
        expect({ name: c.name, status: res.status }).toEqual({ name: c.name, status: res.status < 300 ? res.status : 'allowed' });
      }
      if (_label === 'STAFF') {
        for (const c of deskAllowed.filter((d) => staffDenied.includes(d.name))) {
          expect({ name: c.name, status: (await call(c, who())).status }).toEqual({ name: c.name, status: 403 });
        }
      }
    });

    it.each([
      ['MANAGER', () => manager],
      ['STAFF', () => staff],
    ])('%s gets 403 on analytics, team, settings, room prices, pause and onboarding', async (_label, who) => {
      for (const c of ownerOnly) {
        const res = await call(c, who());
        expect({ name: c.name, status: res.status }).toEqual({ name: c.name, status: 403 });
      }
    });

    it('a manager gets 403 on owner payouts', async () => {
      await f.http().get('/owner/payouts').set('Authorization', `Bearer ${await f.tokenFor(manager)}`).expect(403);
      await f.http().get('/owner/payouts').set('Authorization', `Bearer ${await f.tokenFor(owner)}`).expect(200);
    });

    it('a user with no role on the property gets 403 everywhere', async () => {
      for (const c of [...deskAllowed, ...ownerOnly]) {
        const res = await call(c, nobody);
        expect({ name: c.name, status: res.status }).toEqual({ name: c.name, status: 403 });
      }
    });

    it("the owner of ANOTHER property gets 403 on this property's desk and on its bookings by id", async () => {
      for (const c of [...deskAllowed, ...ownerOnly]) {
        const res = await call(c, otherOwner);
        expect({ name: c.name, status: res.status }).toEqual({ name: c.name, status: 403 });
      }
      // Using their own property id in the path does not reach this property's booking.
      const token = await f.tokenFor(otherOwner);
      await f.http().get(`/owner/properties/${otherProperty.id}/bookings/${bookingId}`).set('Authorization', `Bearer ${token}`).expect(404);
      await f.http().post(`/owner/properties/${otherProperty.id}/bookings/${bookingId}/notes`).set('Authorization', `Bearer ${token}`)
        .send({ category: 'other', text: 'Trying to write here' }).expect(404);
      await f.http().get(`/bookings/${bookingId}`).set('Authorization', `Bearer ${token}`).expect(404);
    });

    it('managers see the dashboard without revenue unless the owner allows it', async () => {
      const managerToken = await f.tokenFor(manager);
      const hidden = await f.http().get(`/owner/properties/${property.id}/dashboard`).set('Authorization', `Bearer ${managerToken}`).expect(200);
      expect(hidden.body.revenuePaise).toBeNull();
      const today = await f.http().get(`/owner/properties/${property.id}/desk/today`).set('Authorization', `Bearer ${managerToken}`).expect(200);
      expect(today.body.revenueTodayPaise).toBeNull();

      await f.prisma.property.update({ where: { id: property.id }, data: { managersSeeRevenue: true } });
      const shown = await f.http().get(`/owner/properties/${property.id}/dashboard`).set('Authorization', `Bearer ${managerToken}`).expect(200);
      expect(shown.body.revenuePaise).toEqual(expect.any(Number));
    });

    it('requires a token (401) on desk endpoints', async () => {
      await f.http().get(`/owner/properties/${property.id}/desk/today`).expect(401);
      await f.http().post(`/owner/properties/${property.id}/desk/walk-ins`).send({}).expect(401);
    });
  });
});
