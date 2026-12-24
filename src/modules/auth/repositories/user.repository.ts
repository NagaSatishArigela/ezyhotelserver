import { Injectable } from '@nestjs/common';
import { Prisma, PropertyRole, PropertyStatus, Session, User } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';

/** One property the user can work on, with their role there. */
export interface MyPropertyView {
  id: string;
  name: string;
  city: string | null;
  status: PropertyStatus;
  role: PropertyRole;
  submissionRef: string | null;
  isActive: boolean;
}

const ROLE_RANK: Record<PropertyRole, number> = {
  [PropertyRole.OWNER]: 3,
  [PropertyRole.MANAGER]: 2,
  [PropertyRole.STAFF]: 1,
};

@Injectable()
export class UsersRepository {
  constructor(private readonly prisma: PrismaService) {}

  findById(id: string): Promise<User | null> {
    return this.prisma.user.findUnique({ where: { id } });
  }

  findByEmail(email: string): Promise<User | null> {
    return this.prisma.user.findUnique({ where: { email } });
  }

  findByPhone(phone: string): Promise<User | null> {
    return this.prisma.user.findUnique({ where: { phone } });
  }

  create(data: Prisma.UserCreateInput): Promise<User> {
    return this.prisma.user.create({ data });
  }

  /**
   * Create a user and run extra writes (e.g. attach a property role) in the
   * same transaction, so a failure in the extra step leaves no orphan user.
   */
  createWithinTransaction(
    data: Prisma.UserCreateInput,
    afterCreate: (tx: Prisma.TransactionClient, user: User) => Promise<void>,
  ): Promise<User> {
    return this.prisma.$transaction(async (tx) => {
      const user = await tx.user.create({ data });
      await afterCreate(tx, user);
      return user;
    });
  }

  /**
   * Every property the user has a role on, plus properties they own (owners of
   * drafts have no UserPropertyRole row yet). Highest role wins; newest first.
   */
  async listPropertiesForUser(userId: string): Promise<MyPropertyView[]> {
    const roles = await this.prisma.userPropertyRole.findMany({
      where: { userId },
      select: { propertyId: true, role: true },
    });
    const roleIds = roles.map((row) => row.propertyId);
    const properties = await this.prisma.property.findMany({
      where: { OR: [{ ownerId: userId }, { id: { in: roleIds } }] },
      select: {
        id: true,
        name: true,
        city: true,
        status: true,
        submissionRef: true,
        isActive: true,
        ownerId: true,
      },
      orderBy: { createdAt: 'desc' },
    });

    return properties.map((property) => {
      let role: PropertyRole | null = property.ownerId === userId ? PropertyRole.OWNER : null;
      for (const row of roles) {
        if (row.propertyId !== property.id) continue;
        if (!role || ROLE_RANK[row.role] > ROLE_RANK[role]) role = row.role;
      }
      return {
        id: property.id,
        name: property.name,
        city: property.city,
        status: property.status,
        role: role ?? PropertyRole.STAFF,
        submissionRef: property.submissionRef,
        isActive: property.isActive,
      };
    });
  }

  createSession(data: Prisma.SessionCreateInput): Promise<Session> {
    return this.prisma.session.create({ data });
  }

  findSessionById(id: string): Promise<Session | null> {
    return this.prisma.session.findUnique({ where: { id } });
  }

  // Fixed-window session expiry: rotate the refresh token hash atomically without extending expiresAt.
  async rotateSessionRefreshToken(
    id: string,
    currentRefreshTokenHash: string,
    refreshTokenHash: string,
  ): Promise<boolean> {
    const result = await this.prisma.session.updateMany({
      where: {
        id,
        refreshTokenHash: currentRefreshTokenHash,
        revokedAt: null,
        expiresAt: { gt: new Date() },
      },
      data: { refreshTokenHash, revokedAt: null },
    });

    return result.count === 1;
  }

  async revokeExpiredSessions(now = new Date(), batchSize = 500): Promise<number> {
    let totalCount = 0;
    while (true) {
      const sessions = await this.prisma.session.findMany({
        where: {
          expiresAt: { lte: now },
          revokedAt: null,
        },
        select: { id: true },
        take: batchSize,
        orderBy: { id: 'asc' },
      });

      if (sessions.length === 0) {
        break;
      }

      const result = await this.prisma.session.updateMany({
        where: {
          id: { in: sessions.map((session) => session.id) },
          revokedAt: null,
        },
        data: { revokedAt: now },
      });

      totalCount += result.count;
      if (sessions.length < batchSize) {
        break;
      }
    }

    return totalCount;
  }

  revokeSession(id: string): Promise<Session> {
    return this.prisma.session.update({
      where: { id },
      data: { revokedAt: new Date() },
    });
  }

  async hasPropertyRole(
    userId: string,
    propertyId: string,
    roles: PropertyRole[],
  ): Promise<boolean> {
    // Contract (M11): STAFF has the same access as MANAGER for now, so any
    // check that admits MANAGER also admits STAFF.
    const effectiveRoles =
      roles.includes(PropertyRole.MANAGER) && !roles.includes(PropertyRole.STAFF)
        ? [...roles, PropertyRole.STAFF]
        : roles;
    const propertyRole = await this.prisma.userPropertyRole.findFirst({
      where: {
        userId,
        propertyId,
        role: { in: effectiveRoles },
      },
      select: { id: true },
    });

    if (propertyRole) {
      return true;
    }

    if (!roles.includes(PropertyRole.OWNER)) {
      return false;
    }

    const ownedProperty = await this.prisma.property.findFirst({
      where: {
        id: propertyId,
        ownerId: userId,
      },
      select: { id: true },
    });

    return Boolean(ownedProperty);
  }
}
