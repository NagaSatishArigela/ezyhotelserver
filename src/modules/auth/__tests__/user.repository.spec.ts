import { PropertyRole, PropertyStatus } from '@prisma/client';
import { UsersRepository } from '../repositories/user.repository';

describe(UsersRepository.name, () => {
  const sessionFindMany = jest.fn();
  const sessionUpdateMany = jest.fn();
  const roleFindMany = jest.fn();
  const roleFindFirst = jest.fn();
  const propertyFindMany = jest.fn();
  const propertyFindFirst = jest.fn();
  const prisma = {
    session: {
      findMany: sessionFindMany,
      updateMany: sessionUpdateMany,
    },
    userPropertyRole: { findMany: roleFindMany, findFirst: roleFindFirst },
    property: { findMany: propertyFindMany, findFirst: propertyFindFirst },
  } as any;

  let repository: UsersRepository;

  beforeEach(() => {
    jest.clearAllMocks();
    repository = new UsersRepository(prisma);
  });

  it('revokes only expired sessions and uses a bounded batch size', async () => {
    const now = new Date('2026-04-26T00:00:00.000Z');

    sessionFindMany
      .mockResolvedValueOnce([{ id: 'expired-session-1' }, { id: 'expired-session-2' }])
      .mockResolvedValueOnce([]);
    sessionUpdateMany.mockResolvedValue({ count: 2 });

    const count = await repository.revokeExpiredSessions(now, 2);

    expect(count).toBe(2);
    expect(sessionFindMany).toHaveBeenCalledTimes(2);
    expect(sessionFindMany).toHaveBeenCalledWith({
      where: {
        expiresAt: { lte: now },
        revokedAt: null,
      },
      select: { id: true },
      take: 2,
      orderBy: { id: 'asc' },
    });
    expect(sessionUpdateMany).toHaveBeenCalledWith({
      where: {
        id: { in: ['expired-session-1', 'expired-session-2'] },
        revokedAt: null,
      },
      data: { revokedAt: now },
    });
  });

  it('treats STAFF like MANAGER in property-role checks', async () => {
    roleFindFirst.mockResolvedValue({ id: 'role-1' });

    await expect(
      repository.hasPropertyRole('user-1', 'property-1', [PropertyRole.OWNER, PropertyRole.MANAGER]),
    ).resolves.toBe(true);
    expect(roleFindFirst).toHaveBeenCalledWith({
      where: {
        userId: 'user-1',
        propertyId: 'property-1',
        role: { in: [PropertyRole.OWNER, PropertyRole.MANAGER, PropertyRole.STAFF] },
      },
      select: { id: true },
    });
  });

  it('does not widen owner-only checks', async () => {
    roleFindFirst.mockResolvedValue(null);
    propertyFindFirst.mockResolvedValue(null);

    await expect(repository.hasPropertyRole('user-1', 'property-1', [PropertyRole.OWNER])).resolves.toBe(false);
    expect(roleFindFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ role: { in: [PropertyRole.OWNER] } }),
      }),
    );
  });

  it('lists owned and role-based properties with the highest role', async () => {
    roleFindMany.mockResolvedValue([
      { propertyId: 'p-managed', role: PropertyRole.STAFF },
      { propertyId: 'p-managed', role: PropertyRole.MANAGER },
    ]);
    propertyFindMany.mockResolvedValue([
      { id: 'p-own', name: 'Own', city: 'Vizag', status: PropertyStatus.draft, submissionRef: null, isActive: true, ownerId: 'user-1' },
      { id: 'p-managed', name: 'Managed', city: null, status: PropertyStatus.approved, submissionRef: 'EZY-1', isActive: true, ownerId: 'other' },
    ]);

    const result = await repository.listPropertiesForUser('user-1');

    expect(propertyFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { OR: [{ ownerId: 'user-1' }, { id: { in: ['p-managed', 'p-managed'] } }] },
      }),
    );
    expect(result).toEqual([
      { id: 'p-own', name: 'Own', city: 'Vizag', status: PropertyStatus.draft, role: PropertyRole.OWNER, submissionRef: null, isActive: true },
      { id: 'p-managed', name: 'Managed', city: null, status: PropertyStatus.approved, role: PropertyRole.MANAGER, submissionRef: 'EZY-1', isActive: true },
    ]);
  });
});
