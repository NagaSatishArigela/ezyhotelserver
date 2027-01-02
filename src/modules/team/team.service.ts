import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma, PropertyRole, TeamInvite, TeamInviteStatus, UserStatus } from '@prisma/client';
import { PrismaService } from '../database/prisma.service';
import { RedisService } from '../redis/redis.service';
import { AuthService } from '../auth/services/auth.service';
import { JwtPayload } from '../auth/interfaces/jwt-payload.interface';
import { SessionMetadata } from '../auth/interfaces/session-metadata.interface';
import { MyPropertyView } from '../auth/repositories/user.repository';
import { CreateTeamInviteDto, INVITABLE_ROLES } from './dto/create-team-invite.dto';
import { TeamInviteRegisterDto } from './dto/team-invite-register.dto';
import {
  INVITE_TTL_MS,
  generateInviteCode,
  hashInviteCode,
  maskPhone,
  normaliseInviteCode,
} from './team-codes';

export interface TeamMemberView {
  userId: string;
  name: string | null;
  phone: string;
  email: string;
  role: PropertyRole;
  joinedAt: Date;
}

export interface TeamInviteView {
  id: string;
  name: string;
  phone: string;
  email: string | null;
  role: PropertyRole;
  status: TeamInviteStatus;
  expiresAt: Date;
  createdAt: Date;
}

export interface TeamView {
  members: TeamMemberView[];
  invites: TeamInviteView[];
}

/** Invites one property may create per rolling day (on top of the per-IP route throttle). */
export const MAX_INVITES_PER_PROPERTY_PER_DAY = 20;
/** Wrong codes one logged-in user may try per hour before being locked out. */
export const MAX_ACCEPT_FAILURES_PER_HOUR = 10;
const INVITE_LIST_LIMIT = 50;

const INVALID_CODE_MESSAGE = 'This invite code is not valid. Check it or ask the owner for a new one.';
const EXPIRED_CODE_MESSAGE = 'This invite code has expired. Ask the owner for a new one.';

/**
 * Property team: owners invite managers/staff with a one-time 8-character
 * code (stored only as an HMAC), invitees accept it from their existing
 * account or register a new one. Every change is logged.
 */
@Injectable()
export class TeamService {
  private readonly logger = new Logger(TeamService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly config: ConfigService,
    private readonly auth: AuthService,
  ) {}

  // ─── Owner: list ─────────────────────────────────────────────────────────

  async listTeam(propertyId: string): Promise<TeamView> {
    const property = await this.findPropertyOrThrow(propertyId);
    const [roles, invites] = await Promise.all([
      this.prisma.userPropertyRole.findMany({
        where: { propertyId },
        orderBy: { createdAt: 'asc' },
      }),
      this.prisma.teamInvite.findMany({
        where: { propertyId },
        orderBy: { createdAt: 'desc' },
        take: INVITE_LIST_LIMIT,
      }),
    ]);

    const userIds = Array.from(new Set([property.ownerId, ...roles.map((row) => row.userId)]));
    const users = await this.prisma.user.findMany({
      where: { id: { in: userIds } },
      select: { id: true, name: true, phone: true, email: true, createdAt: true },
    });
    const byId = new Map<string, (typeof users)[number]>(users.map((user) => [user.id, user]));

    const members: TeamMemberView[] = [];
    const owner = byId.get(property.ownerId);
    const ownerRow = roles.find((row) => row.userId === property.ownerId);
    if (owner) {
      members.push({
        userId: owner.id,
        name: owner.name,
        phone: owner.phone,
        email: owner.email ?? '',
        role: PropertyRole.OWNER,
        joinedAt: ownerRow?.createdAt ?? property.createdAt,
      });
    }
    for (const row of roles) {
      if (row.userId === property.ownerId) continue;
      const user = byId.get(row.userId);
      if (!user) continue;
      members.push({
        userId: user.id,
        name: user.name,
        phone: user.phone,
        email: user.email ?? '',
        role: row.role,
        joinedAt: row.createdAt,
      });
    }

    return { members, invites: invites.map((invite) => this.toInviteView(invite)) };
  }

  // ─── Owner: invite ───────────────────────────────────────────────────────

  async createInvite(
    propertyId: string,
    actor: JwtPayload,
    dto: CreateTeamInviteDto,
  ): Promise<{ invite: TeamInviteView; code: string }> {
    if (!(INVITABLE_ROLES as readonly PropertyRole[]).includes(dto.role)) {
      throw new BadRequestException('role must be MANAGER or STAFF');
    }
    const property = await this.findPropertyOrThrow(propertyId);
    if (!property.isActive) {
      throw new ConflictException('This property is no longer active.');
    }

    const existingUser = await this.prisma.user.findUnique({
      where: { phone: dto.phone },
      select: { id: true },
    });
    if (existingUser) {
      const alreadyMember =
        existingUser.id === property.ownerId ||
        (await this.prisma.userPropertyRole.findUnique({
          where: { userId_propertyId: { userId: existingUser.id, propertyId } },
          select: { id: true },
        }));
      if (alreadyMember) {
        throw new ConflictException('This person is already on the team.');
      }
    }

    await this.consumeInviteQuota(propertyId);

    // One live invite per phone per property: a new invite replaces the old one.
    const replaced = await this.prisma.teamInvite.updateMany({
      where: { propertyId, phone: dto.phone, status: TeamInviteStatus.pending },
      data: { status: TeamInviteStatus.revoked },
    });

    const expiresAt = new Date(Date.now() + INVITE_TTL_MS);
    let invite: TeamInvite | null = null;
    let code = '';
    for (let attempt = 0; attempt < 3 && !invite; attempt += 1) {
      code = generateInviteCode();
      try {
        invite = await this.prisma.teamInvite.create({
          data: {
            propertyId,
            name: dto.name,
            phone: dto.phone,
            email: dto.email ?? null,
            role: dto.role,
            codeHash: this.hashCode(code),
            invitedByUserId: actor.id,
            expiresAt,
          },
        });
      } catch (error) {
        // Astronomically rare code collision on the unique hash: try a new code.
        if (!(error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002')) {
          throw error;
        }
      }
    }
    if (!invite) {
      throw new ConflictException('Could not create an invite code. Please try again.');
    }

    this.logger.log({
      event: 'team.invite.created',
      propertyId,
      inviteId: invite.id,
      role: invite.role,
      phone: maskPhone(invite.phone),
      byUserId: actor.id,
      replacedInvites: replaced.count,
    });
    return { invite: this.toInviteView(invite), code };
  }

  async revokeInvite(propertyId: string, inviteId: string, actor: JwtPayload): Promise<TeamInviteView> {
    const invite = await this.prisma.teamInvite.findFirst({ where: { id: inviteId, propertyId } });
    if (!invite) {
      throw new NotFoundException('Invite not found');
    }
    if (invite.status !== TeamInviteStatus.pending) {
      throw new ConflictException(`This invite is already ${invite.status}.`);
    }
    const result = await this.prisma.teamInvite.updateMany({
      where: { id: inviteId, propertyId, status: TeamInviteStatus.pending },
      data: { status: TeamInviteStatus.revoked },
    });
    if (result.count !== 1) {
      throw new ConflictException('This invite is no longer pending.');
    }
    this.logger.log({ event: 'team.invite.revoked', propertyId, inviteId, byUserId: actor.id });
    return this.toInviteView({ ...invite, status: TeamInviteStatus.revoked });
  }

  async removeMember(
    propertyId: string,
    userId: string,
    actor: JwtPayload,
  ): Promise<{ removed: true; userId: string }> {
    if (userId === actor.id) {
      throw new BadRequestException("You can't remove yourself from the team.");
    }
    const property = await this.findPropertyOrThrow(propertyId);
    if (property.ownerId === userId) {
      throw new ForbiddenException("The property owner can't be removed.");
    }
    const role = await this.prisma.userPropertyRole.findUnique({
      where: { userId_propertyId: { userId, propertyId } },
    });
    if (!role) {
      throw new NotFoundException('This person is not on the team.');
    }
    if (role.role === PropertyRole.OWNER) {
      throw new ForbiddenException("Owners can't be removed from the team.");
    }
    await this.prisma.userPropertyRole.delete({ where: { id: role.id } });
    // Access ends at once: PropertyRoleGuard reads roles from the DB on every request.
    this.logger.log({
      event: 'team.member.removed',
      propertyId,
      userId,
      role: role.role,
      byUserId: actor.id,
    });
    return { removed: true, userId };
  }

  // ─── Invitee: accept with an existing account ───────────────────────────

  async acceptInvite(actor: JwtPayload, rawCode: string): Promise<{ property: MyPropertyView }> {
    const failKey = `team:accept:fail:${actor.id}`;
    const failures = Number((await this.redis.client.get(failKey)) ?? 0);
    if (failures >= MAX_ACCEPT_FAILURES_PER_HOUR) {
      throw new HttpException(
        'Too many wrong invite codes. Try again in an hour.',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    const user = await this.prisma.user.findUnique({
      where: { id: actor.id },
      select: { id: true, phone: true, status: true },
    });
    if (!user || user.status !== UserStatus.active) {
      throw new ForbiddenException('User account is not active');
    }

    let invite: TeamInvite;
    try {
      invite = await this.findUsableInvite(rawCode);
    } catch (error) {
      await this.recordAcceptFailure(failKey);
      throw error;
    }

    if (invite.phone !== user.phone) {
      await this.recordAcceptFailure(failKey);
      this.logger.warn({
        event: 'team.invite.accept_failed',
        reason: 'phone_mismatch',
        inviteId: invite.id,
        userId: user.id,
      });
      throw new ForbiddenException(
        'This invite was sent to a different mobile number. Log in with that number to accept it.',
      );
    }

    const existing = await this.prisma.userPropertyRole.findUnique({
      where: { userId_propertyId: { userId: user.id, propertyId: invite.propertyId } },
      select: { id: true },
    });
    const property = await this.findPropertyOrThrow(invite.propertyId);
    if (existing || property.ownerId === user.id) {
      throw new ConflictException('You already have access to this property.');
    }

    try {
      await this.prisma.$transaction(async (tx) => {
        await this.claimInvite(tx, invite, user.id);
      });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        throw new ConflictException('You already have access to this property.');
      }
      throw error;
    }

    await this.redis.client.del(failKey);
    this.logger.log({
      event: 'team.invite.accepted',
      propertyId: invite.propertyId,
      inviteId: invite.id,
      userId: user.id,
      role: invite.role,
    });
    return {
      property: {
        id: property.id,
        name: property.name,
        city: property.city,
        status: property.status,
        role: invite.role,
        submissionRef: property.submissionRef,
        isActive: property.isActive,
      },
    };
  }

  // ─── Invitee: new account from an invite ────────────────────────────────

  async registerWithInvite(dto: TeamInviteRegisterDto, metadata?: SessionMetadata) {
    const invite = await this.findUsableInvite(dto.code);
    await this.findPropertyOrThrow(invite.propertyId);

    // Single-use: the verification token is spent even if the phone does not
    // match, so a wrong number has to verify again.
    const phone = await this.auth.consumeVerifiedPhone(dto.verificationToken);
    if (phone !== invite.phone) {
      this.logger.warn({
        event: 'team.invite.register_failed',
        reason: 'phone_mismatch',
        inviteId: invite.id,
        phone: maskPhone(phone),
      });
      throw new ForbiddenException(
        'This invite was sent to a different mobile number. Verify that number to continue.',
      );
    }

    const result = await this.auth.registerVerifiedUser(
      { phone, email: dto.email, password: dto.password, name: dto.name },
      metadata,
      (tx, user) => this.claimInvite(tx, invite, user.id),
    );

    this.logger.log({
      event: 'team.invite.registered',
      propertyId: invite.propertyId,
      inviteId: invite.id,
      userId: result.user.id,
      role: invite.role,
    });
    return result;
  }

  // ─── Helpers ─────────────────────────────────────────────────────────────

  /** Mark the invite accepted (only if still pending + unexpired) and attach the role. */
  private async claimInvite(
    tx: Prisma.TransactionClient,
    invite: TeamInvite,
    userId: string,
  ): Promise<void> {
    const claimed = await tx.teamInvite.updateMany({
      where: {
        id: invite.id,
        status: TeamInviteStatus.pending,
        expiresAt: { gt: new Date() },
      },
      data: { status: TeamInviteStatus.accepted, acceptedByUserId: userId },
    });
    if (claimed.count !== 1) {
      throw new ConflictException('This invite is no longer valid. Ask the owner for a new one.');
    }
    await tx.userPropertyRole.create({
      data: { userId, propertyId: invite.propertyId, role: invite.role },
    });
  }

  private async findUsableInvite(rawCode: string): Promise<TeamInvite> {
    const code = normaliseInviteCode(rawCode);
    if (!code) {
      throw new BadRequestException(INVALID_CODE_MESSAGE);
    }
    const invite = await this.prisma.teamInvite.findUnique({
      where: { codeHash: this.hashCode(code) },
    });
    if (!invite || invite.status === TeamInviteStatus.revoked || invite.status === TeamInviteStatus.accepted) {
      throw new BadRequestException(INVALID_CODE_MESSAGE);
    }
    if (invite.status === TeamInviteStatus.expired || invite.expiresAt.getTime() <= Date.now()) {
      if (invite.status === TeamInviteStatus.pending) {
        await this.prisma.teamInvite.updateMany({
          where: { id: invite.id, status: TeamInviteStatus.pending },
          data: { status: TeamInviteStatus.expired },
        });
      }
      throw new BadRequestException(EXPIRED_CODE_MESSAGE);
    }
    return invite;
  }

  private async findPropertyOrThrow(propertyId: string) {
    const property = await this.prisma.property.findUnique({
      where: { id: propertyId },
      select: {
        id: true,
        name: true,
        city: true,
        status: true,
        submissionRef: true,
        isActive: true,
        ownerId: true,
        createdAt: true,
      },
    });
    if (!property) {
      throw new NotFoundException('Property not found');
    }
    return property;
  }

  private async consumeInviteQuota(propertyId: string): Promise<void> {
    const key = `team:invites:daily:${propertyId}`;
    const count = await this.redis.client.incr(key);
    if (count === 1) {
      await this.redis.client.expire(key, 24 * 60 * 60);
    }
    if (count > MAX_INVITES_PER_PROPERTY_PER_DAY) {
      this.logger.warn({ event: 'team.invite.rate_limited', propertyId });
      throw new HttpException(
        `Invite limit reached (${MAX_INVITES_PER_PROPERTY_PER_DAY} a day). Try again tomorrow.`,
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
  }

  private async recordAcceptFailure(key: string): Promise<void> {
    const count = await this.redis.client.incr(key);
    if (count === 1) {
      await this.redis.client.expire(key, 60 * 60);
    }
  }

  private hashCode(code: string): string {
    const pepper =
      this.config.get<string>('TEAM_INVITE_PEPPER') ??
      this.config.getOrThrow<string>('VERIFICATION_TOKEN_PEPPER');
    return hashInviteCode(code, pepper);
  }

  private toInviteView(invite: TeamInvite): TeamInviteView {
    const status =
      invite.status === TeamInviteStatus.pending && invite.expiresAt.getTime() <= Date.now()
        ? TeamInviteStatus.expired
        : invite.status;
    return {
      id: invite.id,
      name: invite.name,
      phone: invite.phone,
      email: invite.email,
      role: invite.role,
      status,
      expiresAt: invite.expiresAt,
      createdAt: invite.createdAt,
    };
  }
}
