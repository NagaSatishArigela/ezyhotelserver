import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { GlobalRole, Prisma, PropertyRole, PropertyStatus, TeamInviteStatus, UserStatus } from '@prisma/client';
import { TeamService, MAX_INVITES_PER_PROPERTY_PER_DAY } from '../team.service';
import { hashInviteCode } from '../team-codes';

const PEPPER = 'verification-pepper-for-tests-0123456789';
const PROPERTY_ID = '11111111-1111-4111-8111-111111111111';
const OWNER_ID = '22222222-2222-4222-8222-222222222222';
const MANAGER_ID = '33333333-3333-4333-8333-333333333333';
const INVITE_ID = '44444444-4444-4444-8444-444444444444';
const CODE = 'K7MP3QXZ';

const owner = { id: OWNER_ID, globalRole: GlobalRole.USER };
const now = new Date('2026-12-25T06:00:00.000Z');

function property(overrides: Record<string, unknown> = {}) {
  return {
    id: PROPERTY_ID,
    name: 'Sea View Inn',
    city: 'Visakhapatnam',
    status: PropertyStatus.approved,
    submissionRef: 'EZY-H-0001',
    isActive: true,
    ownerId: OWNER_ID,
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    ...overrides,
  };
}

function invite(overrides: Record<string, unknown> = {}) {
  return {
    id: INVITE_ID,
    propertyId: PROPERTY_ID,
    name: 'Ravi',
    phone: '9876500000',
    email: null,
    role: PropertyRole.MANAGER,
    codeHash: hashInviteCode(CODE, PEPPER),
    status: TeamInviteStatus.pending,
    invitedByUserId: OWNER_ID,
    acceptedByUserId: null,
    expiresAt: new Date(now.getTime() + 24 * 60 * 60 * 1000),
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

describe(TeamService.name, () => {
  beforeAll(() => {
    jest.spyOn(Logger.prototype, 'log').mockImplementation();
    jest.spyOn(Logger.prototype, 'warn').mockImplementation();
  });

  const tx = {
    teamInvite: { updateMany: jest.fn() },
    userPropertyRole: { create: jest.fn() },
  };
  const prisma = {
    property: { findUnique: jest.fn() },
    user: { findUnique: jest.fn(), findMany: jest.fn() },
    userPropertyRole: { findMany: jest.fn(), findUnique: jest.fn(), delete: jest.fn() },
    teamInvite: {
      findMany: jest.fn(),
      findFirst: jest.fn(),
      findUnique: jest.fn(),
      create: jest.fn(),
      updateMany: jest.fn(),
    },
    $transaction: jest.fn(),
  };
  const redisClient = { get: jest.fn(), incr: jest.fn(), expire: jest.fn(), del: jest.fn() };
  const config = {
    get: jest.fn(),
    getOrThrow: jest.fn(),
  };
  const auth = { consumeVerifiedPhone: jest.fn(), registerVerifiedUser: jest.fn() };

  let service: TeamService;

  beforeEach(() => {
    jest.clearAllMocks();
    jest.useFakeTimers().setSystemTime(now);
    config.get.mockReturnValue(undefined);
    config.getOrThrow.mockReturnValue(PEPPER);
    redisClient.get.mockResolvedValue(null);
    redisClient.incr.mockResolvedValue(1);
    redisClient.expire.mockResolvedValue(1);
    redisClient.del.mockResolvedValue(1);
    prisma.property.findUnique.mockResolvedValue(property());
    prisma.$transaction.mockImplementation((fn: (t: typeof tx) => Promise<unknown>) => fn(tx));
    tx.teamInvite.updateMany.mockResolvedValue({ count: 1 });
    tx.userPropertyRole.create.mockResolvedValue({ id: 'role-1' });
    prisma.teamInvite.updateMany.mockResolvedValue({ count: 0 });
    service = new TeamService(
      prisma as never,
      { client: redisClient } as never,
      config as never,
      auth as never,
    );
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  // ─── createInvite ─────────────────────────────────────────────────────────

  describe('createInvite', () => {
    const dto = { name: 'Ravi', phone: '9876500000', role: PropertyRole.MANAGER };

    beforeEach(() => {
      prisma.user.findUnique.mockResolvedValue(null);
      prisma.teamInvite.create.mockImplementation(({ data }: { data: Record<string, unknown> }) =>
        Promise.resolve(invite({ ...data, id: INVITE_ID })),
      );
    });

    it('returns the plain code once and stores only its hash, expiring in 7 days', async () => {
      const result = await service.createInvite(PROPERTY_ID, owner, dto);

      expect(result.code).toMatch(/^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{8}$/);
      const data = prisma.teamInvite.create.mock.calls[0][0].data;
      expect(data.codeHash).toBe(hashInviteCode(result.code, PEPPER));
      expect(JSON.stringify(data)).not.toContain(result.code);
      expect(data.expiresAt.getTime() - now.getTime()).toBe(7 * 24 * 60 * 60 * 1000);
      expect(data.invitedByUserId).toBe(OWNER_ID);
      expect(result.invite).not.toHaveProperty('codeHash');
      expect(result.invite.status).toBe(TeamInviteStatus.pending);
    });

    it('replaces an earlier pending invite for the same phone', async () => {
      await service.createInvite(PROPERTY_ID, owner, dto);
      expect(prisma.teamInvite.updateMany).toHaveBeenCalledWith({
        where: { propertyId: PROPERTY_ID, phone: '9876500000', status: TeamInviteStatus.pending },
        data: { status: TeamInviteStatus.revoked },
      });
    });

    it('refuses an OWNER role invite', async () => {
      await expect(
        service.createInvite(PROPERTY_ID, owner, { ...dto, role: PropertyRole.OWNER }),
      ).rejects.toThrow(BadRequestException);
      expect(prisma.teamInvite.create).not.toHaveBeenCalled();
    });

    it('refuses someone already on the team', async () => {
      prisma.user.findUnique.mockResolvedValue({ id: MANAGER_ID });
      prisma.userPropertyRole.findUnique.mockResolvedValue({ id: 'role-1' });
      await expect(service.createInvite(PROPERTY_ID, owner, dto)).rejects.toThrow(ConflictException);
    });

    it("refuses the owner's own phone", async () => {
      prisma.user.findUnique.mockResolvedValue({ id: OWNER_ID });
      await expect(service.createInvite(PROPERTY_ID, owner, dto)).rejects.toThrow(ConflictException);
    });

    it('rate-limits invites per property per day', async () => {
      redisClient.incr.mockResolvedValue(MAX_INVITES_PER_PROPERTY_PER_DAY + 1);
      await expect(service.createInvite(PROPERTY_ID, owner, dto)).rejects.toThrow(HttpException);
      expect(prisma.teamInvite.create).not.toHaveBeenCalled();
    });

    it('retries with a new code on a hash collision', async () => {
      prisma.teamInvite.create
        .mockRejectedValueOnce(
          new Prisma.PrismaClientKnownRequestError('dup', { code: 'P2002', clientVersion: '6' }),
        )
        .mockImplementationOnce(({ data }: { data: Record<string, unknown> }) =>
          Promise.resolve(invite({ ...data })),
        );
      const result = await service.createInvite(PROPERTY_ID, owner, dto);
      expect(prisma.teamInvite.create).toHaveBeenCalledTimes(2);
      expect(result.code).toHaveLength(8);
    });

    it('404s for a missing property', async () => {
      prisma.property.findUnique.mockResolvedValue(null);
      await expect(service.createInvite(PROPERTY_ID, owner, dto)).rejects.toThrow(NotFoundException);
    });
  });

  // ─── listTeam ─────────────────────────────────────────────────────────────

  describe('listTeam', () => {
    it('lists the owner first, then members, and marks stale pending invites expired', async () => {
      prisma.userPropertyRole.findMany.mockResolvedValue([
        { userId: MANAGER_ID, propertyId: PROPERTY_ID, role: PropertyRole.MANAGER, createdAt: now },
      ]);
      prisma.teamInvite.findMany.mockResolvedValue([
        invite({ expiresAt: new Date(now.getTime() - 1000) }),
      ]);
      prisma.user.findMany.mockResolvedValue([
        { id: OWNER_ID, name: 'Owner', phone: '9000000001', email: 'o@x.in', createdAt: now },
        { id: MANAGER_ID, name: 'Manager', phone: '9000000002', email: 'm@x.in', createdAt: now },
      ]);

      const team = await service.listTeam(PROPERTY_ID);

      expect(team.members.map((m) => [m.userId, m.role])).toEqual([
        [OWNER_ID, PropertyRole.OWNER],
        [MANAGER_ID, PropertyRole.MANAGER],
      ]);
      expect(team.invites[0].status).toBe(TeamInviteStatus.expired);
      expect(team.invites[0]).not.toHaveProperty('codeHash');
    });
  });

  // ─── revokeInvite ─────────────────────────────────────────────────────────

  describe('revokeInvite', () => {
    it('revokes a pending invite of this property', async () => {
      prisma.teamInvite.findFirst.mockResolvedValue(invite());
      prisma.teamInvite.updateMany.mockResolvedValue({ count: 1 });
      const result = await service.revokeInvite(PROPERTY_ID, INVITE_ID, owner);
      expect(result.status).toBe(TeamInviteStatus.revoked);
      expect(prisma.teamInvite.findFirst).toHaveBeenCalledWith({
        where: { id: INVITE_ID, propertyId: PROPERTY_ID },
      });
    });

    it('404s for an invite of another property', async () => {
      prisma.teamInvite.findFirst.mockResolvedValue(null);
      await expect(service.revokeInvite(PROPERTY_ID, INVITE_ID, owner)).rejects.toThrow(NotFoundException);
    });

    it('409s for an invite that is no longer pending', async () => {
      prisma.teamInvite.findFirst.mockResolvedValue(invite({ status: TeamInviteStatus.accepted }));
      await expect(service.revokeInvite(PROPERTY_ID, INVITE_ID, owner)).rejects.toThrow(ConflictException);
    });
  });

  // ─── removeMember ─────────────────────────────────────────────────────────

  describe('removeMember', () => {
    it('removes a manager', async () => {
      prisma.userPropertyRole.findUnique.mockResolvedValue({ id: 'role-1', role: PropertyRole.MANAGER });
      await expect(service.removeMember(PROPERTY_ID, MANAGER_ID, owner)).resolves.toEqual({
        removed: true,
        userId: MANAGER_ID,
      });
      expect(prisma.userPropertyRole.delete).toHaveBeenCalledWith({ where: { id: 'role-1' } });
    });

    it('never removes yourself', async () => {
      await expect(service.removeMember(PROPERTY_ID, OWNER_ID, owner)).rejects.toThrow(BadRequestException);
      expect(prisma.userPropertyRole.delete).not.toHaveBeenCalled();
    });

    it('never removes the property owner', async () => {
      const admin = { id: MANAGER_ID, globalRole: GlobalRole.ADMIN };
      await expect(service.removeMember(PROPERTY_ID, OWNER_ID, admin)).rejects.toThrow(ForbiddenException);
      expect(prisma.userPropertyRole.delete).not.toHaveBeenCalled();
    });

    it('never removes a co-owner (OWNER role row)', async () => {
      prisma.userPropertyRole.findUnique.mockResolvedValue({ id: 'role-2', role: PropertyRole.OWNER });
      await expect(service.removeMember(PROPERTY_ID, MANAGER_ID, owner)).rejects.toThrow(ForbiddenException);
      expect(prisma.userPropertyRole.delete).not.toHaveBeenCalled();
    });

    it('404s for someone not on the team', async () => {
      prisma.userPropertyRole.findUnique.mockResolvedValue(null);
      await expect(service.removeMember(PROPERTY_ID, MANAGER_ID, owner)).rejects.toThrow(NotFoundException);
    });
  });

  // ─── acceptInvite ─────────────────────────────────────────────────────────

  describe('acceptInvite', () => {
    const manager = { id: MANAGER_ID, globalRole: GlobalRole.USER };

    beforeEach(() => {
      prisma.user.findUnique.mockResolvedValue({ id: MANAGER_ID, phone: '9876500000', status: UserStatus.active });
      prisma.teamInvite.findUnique.mockResolvedValue(invite());
      prisma.userPropertyRole.findUnique.mockResolvedValue(null);
    });

    it('attaches the role when the phone matches and marks the invite accepted', async () => {
      const result = await service.acceptInvite(manager, 'k7mp-3qxz');

      expect(prisma.teamInvite.findUnique).toHaveBeenCalledWith({
        where: { codeHash: hashInviteCode(CODE, PEPPER) },
      });
      expect(tx.teamInvite.updateMany).toHaveBeenCalledWith({
        where: { id: INVITE_ID, status: TeamInviteStatus.pending, expiresAt: { gt: now } },
        data: { status: TeamInviteStatus.accepted, acceptedByUserId: MANAGER_ID },
      });
      expect(tx.userPropertyRole.create).toHaveBeenCalledWith({
        data: { userId: MANAGER_ID, propertyId: PROPERTY_ID, role: PropertyRole.MANAGER },
      });
      expect(result.property).toEqual(
        expect.objectContaining({ id: PROPERTY_ID, role: PropertyRole.MANAGER, name: 'Sea View Inn' }),
      );
    });

    it('refuses when the logged-in phone differs from the invite', async () => {
      prisma.user.findUnique.mockResolvedValue({ id: MANAGER_ID, phone: '9123456789', status: UserStatus.active });
      await expect(service.acceptInvite(manager, CODE)).rejects.toThrow(ForbiddenException);
      expect(tx.userPropertyRole.create).not.toHaveBeenCalled();
      expect(redisClient.incr).toHaveBeenCalledWith(`team:accept:fail:${MANAGER_ID}`);
    });

    it('refuses an expired invite and marks it expired', async () => {
      prisma.teamInvite.findUnique.mockResolvedValue(invite({ expiresAt: new Date(now.getTime() - 1) }));
      await expect(service.acceptInvite(manager, CODE)).rejects.toThrow(BadRequestException);
      expect(prisma.teamInvite.updateMany).toHaveBeenCalledWith({
        where: { id: INVITE_ID, status: TeamInviteStatus.pending },
        data: { status: TeamInviteStatus.expired },
      });
      expect(tx.userPropertyRole.create).not.toHaveBeenCalled();
    });

    it('refuses revoked, accepted and unknown codes', async () => {
      for (const found of [invite({ status: TeamInviteStatus.revoked }), invite({ status: TeamInviteStatus.accepted }), null]) {
        prisma.teamInvite.findUnique.mockResolvedValue(found);
        await expect(service.acceptInvite(manager, CODE)).rejects.toThrow(BadRequestException);
      }
      await expect(service.acceptInvite(manager, 'not-a-code')).rejects.toThrow(BadRequestException);
      expect(tx.userPropertyRole.create).not.toHaveBeenCalled();
    });

    it('locks out after too many wrong codes', async () => {
      redisClient.get.mockResolvedValue('10');
      await expect(service.acceptInvite(manager, CODE)).rejects.toThrow(HttpException);
      expect(prisma.teamInvite.findUnique).not.toHaveBeenCalled();
    });

    it('409s when the user already has a role on the property', async () => {
      prisma.userPropertyRole.findUnique.mockResolvedValue({ id: 'role-1' });
      await expect(service.acceptInvite(manager, CODE)).rejects.toThrow(ConflictException);
    });

    it('409s when the invite was claimed concurrently', async () => {
      tx.teamInvite.updateMany.mockResolvedValue({ count: 0 });
      await expect(service.acceptInvite(manager, CODE)).rejects.toThrow(ConflictException);
      expect(tx.userPropertyRole.create).not.toHaveBeenCalled();
    });
  });

  // ─── registerWithInvite ───────────────────────────────────────────────────

  describe('registerWithInvite', () => {
    const dto = {
      code: CODE,
      verificationToken: 'a1b2c3d4-e5f6-4890-abcd-ef1234567890',
      name: 'Ravi',
      email: 'ravi@example.com',
      password: 'Ezyhotels@123',
    };
    const created = { id: MANAGER_ID, phone: '9876500000' };

    beforeEach(() => {
      prisma.teamInvite.findUnique.mockResolvedValue(invite());
      auth.consumeVerifiedPhone.mockResolvedValue('9876500000');
      auth.registerVerifiedUser.mockImplementation(
        async (_input: unknown, _meta: unknown, hook: (t: typeof tx, u: typeof created) => Promise<void>) => {
          await hook(tx, created);
          return { user: created, tokens: { accessToken: 'a', refreshToken: 'r' } };
        },
      );
    });

    it('creates the account, attaches the role in the same transaction and returns tokens', async () => {
      const result = await service.registerWithInvite(dto, { ip: '1.2.3.4' });

      expect(auth.consumeVerifiedPhone).toHaveBeenCalledWith(dto.verificationToken);
      expect(auth.registerVerifiedUser).toHaveBeenCalledWith(
        { phone: '9876500000', email: dto.email, password: dto.password, name: 'Ravi' },
        { ip: '1.2.3.4' },
        expect.any(Function),
      );
      expect(tx.userPropertyRole.create).toHaveBeenCalledWith({
        data: { userId: MANAGER_ID, propertyId: PROPERTY_ID, role: PropertyRole.MANAGER },
      });
      expect(result.tokens.accessToken).toBe('a');
    });

    it('refuses when the verified phone differs from the invite', async () => {
      auth.consumeVerifiedPhone.mockResolvedValue('9123456789');
      await expect(service.registerWithInvite(dto)).rejects.toThrow(ForbiddenException);
      expect(auth.registerVerifiedUser).not.toHaveBeenCalled();
    });

    it('checks the code before spending the verification token', async () => {
      prisma.teamInvite.findUnique.mockResolvedValue(null);
      await expect(service.registerWithInvite(dto)).rejects.toThrow(BadRequestException);
      expect(auth.consumeVerifiedPhone).not.toHaveBeenCalled();
    });

    it('refuses an expired invite', async () => {
      prisma.teamInvite.findUnique.mockResolvedValue(invite({ expiresAt: new Date(now.getTime() - 1) }));
      await expect(service.registerWithInvite(dto)).rejects.toThrow(BadRequestException);
      expect(auth.registerVerifiedUser).not.toHaveBeenCalled();
    });

    it('fails the whole registration when the invite was claimed meanwhile', async () => {
      tx.teamInvite.updateMany.mockResolvedValue({ count: 0 });
      await expect(service.registerWithInvite(dto)).rejects.toThrow(ConflictException);
      expect(tx.userPropertyRole.create).not.toHaveBeenCalled();
    });
  });
});
