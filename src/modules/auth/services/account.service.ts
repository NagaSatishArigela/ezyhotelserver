import { BadRequestException, ConflictException, Injectable, Logger, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '@prisma/client';
import * as bcrypt from 'bcrypt';
import { stagingMode } from '../../../common/config/staging-mode';
import { PrismaService } from '../../database/prisma.service';
import { DEMO_ACCOUNTS } from '../../demo/demo-data';
import { ChangeEmailDto, ChangePasswordDto, UpdateAccountDto, VerifyPhoneChangeDto } from '../dto/account.dto';
import { JwtPayload } from '../interfaces/jwt-payload.interface';
import { OtpService } from './otp.service';

const DEMO_EMAILS = new Set<string>(Object.values(DEMO_ACCOUNTS).map((a) => a.email));

export interface AccountView {
  id: string;
  name: string | null;
  /** Null for a guest who signed up with a mobile number only. */
  email: string | null;
  phone: string;
  isEmailVerified: boolean;
  isPhoneVerified: boolean;
  globalRole: string;
  createdAt: Date;
}

export interface SessionView {
  id: string;
  device: string;
  createdAt: Date;
  lastActiveAt: Date;
  current: boolean;
}

/** Short, readable device name from a browser string, e.g. "Chrome on Windows". */
export function describeDevice(userAgent: string | null): string {
  if (!userAgent) return 'Unknown device';
  if (userAgent === 'staging-demo-seed') return 'Staging set-up';
  const browser = /Edg\//.test(userAgent) ? 'Edge'
    : /OPR\/|Opera/.test(userAgent) ? 'Opera'
    : /Firefox\//.test(userAgent) ? 'Firefox'
    : /Chrome\//.test(userAgent) ? 'Chrome'
    : /Safari\//.test(userAgent) ? 'Safari'
    : 'Browser';
  const os = /iPhone|iPad/.test(userAgent) ? 'iPhone or iPad'
    : /Android/.test(userAgent) ? 'Android'
    : /Windows/.test(userAgent) ? 'Windows'
    : /Mac OS X|Macintosh/.test(userAgent) ? 'Mac'
    : /Linux/.test(userAgent) ? 'Linux'
    : '';
  return os ? `${browser} on ${os}` : browser;
}

@Injectable()
export class AccountService {
  private readonly logger = new Logger(AccountService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly otp: OtpService,
    private readonly config: ConfigService,
  ) {}

  async get(caller: JwtPayload): Promise<AccountView> {
    const user = await this.prisma.user.findUnique({ where: { id: caller.id } });
    if (!user) throw new UnauthorizedException('Sign in again');
    return {
      id: user.id,
      name: user.name,
      email: user.email,
      phone: user.phone,
      isEmailVerified: user.isEmailVerified,
      isPhoneVerified: user.isPhoneVerified,
      globalRole: user.globalRole,
      createdAt: user.createdAt,
    };
  }

  async updateName(caller: JwtPayload, dto: UpdateAccountDto): Promise<AccountView> {
    await this.prisma.user.update({ where: { id: caller.id }, data: { name: dto.name } });
    this.logger.log({ event: 'account.name_changed', userId: caller.id });
    return this.get(caller);
  }

  async sendPhoneChangeOtp(caller: JwtPayload, phone: string) {
    const user = await this.current(caller);
    this.assertNotDemo(user.email, 'mobile number');
    if (user.phone === phone) throw new BadRequestException('This is already your mobile number');
    await this.assertPhoneFree(caller.id, phone);
    return this.otp.send(phone);
  }

  async verifyPhoneChange(caller: JwtPayload, dto: VerifyPhoneChangeDto): Promise<AccountView> {
    const user = await this.current(caller);
    this.assertNotDemo(user.email, 'mobile number');
    await this.assertPhoneFree(caller.id, dto.phone);
    const { verificationToken } = await this.otp.verify(dto.phone, dto.otp);
    const verified = await this.otp.consumeVerificationToken(verificationToken);
    if (verified !== dto.phone) throw new BadRequestException('The code was for a different number');
    await this.otp.consumePhoneVerification(dto.phone).catch(() => undefined);
    try {
      await this.prisma.user.update({ where: { id: caller.id }, data: { phone: dto.phone, isPhoneVerified: true } });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        throw new ConflictException('This mobile number is linked to another account');
      }
      throw error;
    }
    this.logger.log({ event: 'account.phone_changed', userId: caller.id });
    return this.get(caller);
  }

  async changeEmail(caller: JwtPayload, dto: ChangeEmailDto): Promise<AccountView> {
    const user = await this.current(caller);
    this.assertNotDemo(user.email, 'email');
    // A guest who signed up with a code has no password, so adding an email needs none.
    if (user.passwordHash) await this.assertPassword(user.passwordHash, dto.currentPassword ?? '');
    if (user.email === dto.email) throw new BadRequestException('This is already your email');
    const taken = await this.prisma.user.findUnique({ where: { email: dto.email }, select: { id: true } });
    if (taken && taken.id !== caller.id) throw new ConflictException('This email is linked to another account');
    try {
      await this.prisma.user.update({ where: { id: caller.id }, data: { email: dto.email, isEmailVerified: false } });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        throw new ConflictException('This email is linked to another account');
      }
      throw error;
    }
    this.logger.log({ event: 'account.email_changed', userId: caller.id });
    return this.get(caller);
  }

  /** Changes the password and signs the person out everywhere else. */
  async changePassword(caller: JwtPayload, dto: ChangePasswordDto): Promise<{ changed: true; otherSessionsEnded: number }> {
    const user = await this.current(caller);
    if (!user.passwordHash) {
      throw new BadRequestException('This account signs in with a code sent to your mobile, so it has no password');
    }
    await this.assertPassword(user.passwordHash, dto.currentPassword);
    if (await bcrypt.compare(dto.newPassword, user.passwordHash)) {
      throw new BadRequestException('Choose a password you have not used here before');
    }
    const passwordHash = await bcrypt.hash(dto.newPassword, 12);
    const [, ended] = await this.prisma.$transaction([
      this.prisma.user.update({ where: { id: caller.id }, data: { passwordHash } }),
      this.prisma.session.updateMany({
        where: { userId: caller.id, revokedAt: null, NOT: { id: caller.sessionId } },
        data: { revokedAt: new Date() },
      }),
    ]);
    this.logger.log({ event: 'account.password_changed', userId: caller.id, otherSessionsEnded: ended.count });
    return { changed: true, otherSessionsEnded: ended.count };
  }

  async sessions(caller: JwtPayload): Promise<SessionView[]> {
    const rows = await this.prisma.session.findMany({
      where: { userId: caller.id, revokedAt: null, expiresAt: { gt: new Date() } },
      orderBy: { updatedAt: 'desc' },
      take: 50,
    });
    return rows.map((s) => ({
      id: s.id,
      device: describeDevice(s.device),
      createdAt: s.createdAt,
      lastActiveAt: s.updatedAt,
      current: s.id === caller.sessionId,
    }));
  }

  async signOutOthers(caller: JwtPayload): Promise<{ ended: number }> {
    const result = await this.prisma.session.updateMany({
      where: { userId: caller.id, revokedAt: null, NOT: { id: caller.sessionId } },
      data: { revokedAt: new Date() },
    });
    this.logger.log({ event: 'account.signed_out_others', userId: caller.id, ended: result.count });
    return { ended: result.count };
  }

  private async current(caller: JwtPayload) {
    const user = await this.prisma.user.findUnique({ where: { id: caller.id } });
    if (!user) throw new UnauthorizedException('Sign in again');
    return user;
  }

  private async assertPassword(hash: string, password: string) {
    if (!(await bcrypt.compare(password, hash))) throw new BadRequestException('Your current password is not right');
  }

  private async assertPhoneFree(userId: string, phone: string) {
    const taken = await this.prisma.user.findUnique({ where: { phone }, select: { id: true } });
    if (taken && taken.id !== userId) throw new ConflictException('This mobile number is linked to another account');
  }

  /** The staging role buttons sign in by these emails and numbers, so they stay fixed there. */
  private assertNotDemo(email: string | null, what: string) {
    if (email && stagingMode({ STAGING_MODE: this.config.get<string>('STAGING_MODE') }) && DEMO_EMAILS.has(email)) {
      throw new BadRequestException(`Demo accounts keep their ${what} on staging`);
    }
  }
}
