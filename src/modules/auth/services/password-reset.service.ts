import { BadRequestException, HttpException, HttpStatus, Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { UserStatus } from '@prisma/client';
import * as bcrypt from 'bcrypt';
import { createHmac, randomInt } from 'crypto';
import { stagingMode } from '../../../common/config/staging-mode';
import { PrismaService } from '../../database/prisma.service';
import { RedisService } from '../../redis/redis.service';
import { ForgotPasswordDto, ResetPasswordDto } from '../dto/account.dto';

const CODE_TTL_SECONDS = 15 * 60;
const MAX_ATTEMPTS = 5;
const RESEND_COOLDOWN_SECONDS = 60;

interface PendingReset { userId: string; codeHash: string; attempts: number }

@Injectable()
export class PasswordResetService {
  private readonly logger = new Logger(PasswordResetService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly config: ConfigService,
  ) {}

  private staging() {
    return stagingMode({ STAGING_MODE: this.config.get<string>('STAGING_MODE') });
  }

  private key(email: string) {
    return `password-reset:${createHmac('sha256', this.pepper()).update(email).digest('hex')}`;
  }

  private cooldownKey(email: string) {
    return this.key(email) + ':cooldown';
  }

  private pepper() {
    return this.config.get<string>('OTP_PEPPER') || this.config.getOrThrow<string>('JWT_ACCESS_SECRET');
  }

  private hashCode(userId: string, code: string) {
    return createHmac('sha256', this.pepper()).update(`${userId}:${code}`).digest('hex');
  }

  /**
   * Sends a 6-digit code by email. The answer is the same whether or not the
   * email has an account, so nobody can use this page to find accounts.
   * Staging has no email gateway, so there the code comes back in the answer.
   */
  async request(dto: ForgotPasswordDto): Promise<{ sent: true; expiresIn: number; code?: string }> {
    const url = this.config.get<string>('EMAIL_GATEWAY_URL');
    const secret = this.config.get<string>('EMAIL_GATEWAY_API_KEY');
    const staging = this.staging();
    if (!staging && (!url || !secret)) throw new ServiceUnavailableException('Password reset by email is not set up yet. Contact EzyHotels support.');

    const answer: { sent: true; expiresIn: number; code?: string } = { sent: true, expiresIn: CODE_TTL_SECONDS };
    const cooldown = await this.redis.client.set(this.cooldownKey(dto.email), '1', 'EX', RESEND_COOLDOWN_SECONDS, 'NX');
    if (!cooldown) {
      throw new HttpException({ message: 'Please wait a minute before asking for another code', retryAfter: RESEND_COOLDOWN_SECONDS }, HttpStatus.TOO_MANY_REQUESTS);
    }

    const user = await this.prisma.user.findUnique({ where: { email: dto.email } });
    if (!user || user.status !== UserStatus.active) {
      this.logger.warn({ event: 'password_reset.unknown_email' });
      return answer;
    }

    const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
    const pending: PendingReset = { userId: user.id, codeHash: this.hashCode(user.id, code), attempts: 0 };
    await this.redis.client.set(this.key(dto.email), JSON.stringify(pending), 'EX', CODE_TTL_SECONDS);

    if (staging) {
      answer.code = code;
    } else {
      try {
        const response = await fetch(url as string, {
          method: 'POST',
          headers: { Authorization: 'Bearer ' + secret, 'Content-Type': 'application/json' },
          body: JSON.stringify({ to: user.email, templateId: 'password_reset', data: { code, expiresInMinutes: CODE_TTL_SECONDS / 60 } }),
          signal: AbortSignal.timeout(10000),
        });
        if (!response.ok) throw new Error('Delivery failed');
      } catch {
        await this.redis.client.del(this.key(dto.email));
        throw new ServiceUnavailableException('We could not send the email. Please try again.');
      }
    }
    this.logger.log({ event: 'password_reset.requested', userId: user.id });
    return answer;
  }

  /** Sets the new password, ends every session and clears any sign-in lock. */
  async reset(dto: ResetPasswordDto): Promise<{ reset: true }> {
    const key = this.key(dto.email);
    const raw = await this.redis.client.get(key);
    if (!raw) throw new BadRequestException('This code is wrong or has expired. Ask for a new one.');
    const pending = JSON.parse(raw) as PendingReset;
    if (pending.codeHash !== this.hashCode(pending.userId, dto.code)) {
      pending.attempts += 1;
      if (pending.attempts >= MAX_ATTEMPTS) await this.redis.client.del(key);
      else await this.redis.client.set(key, JSON.stringify(pending), 'KEEPTTL');
      throw new BadRequestException('This code is wrong or has expired. Ask for a new one.');
    }
    if (!(await this.redis.client.getdel(key))) throw new BadRequestException('This code has already been used');

    const passwordHash = await bcrypt.hash(dto.newPassword, 12);
    const result = await this.prisma.$transaction([
      this.prisma.user.updateMany({ where: { id: pending.userId, email: dto.email, status: UserStatus.active }, data: { passwordHash } }),
      this.prisma.session.updateMany({ where: { userId: pending.userId, revokedAt: null }, data: { revokedAt: new Date() } }),
    ]);
    if (!result[0].count) throw new BadRequestException('This account changed. Ask for a new code.');
    await this.redis.client.del(`login:fail:${pending.userId}`);
    this.logger.log({ event: 'password_reset.done', userId: pending.userId });
    return { reset: true };
  }
}
