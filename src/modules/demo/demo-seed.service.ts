import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { UserStatus } from '@prisma/client';
import * as bcrypt from 'bcrypt';
import { randomBytes } from 'crypto';
import { stagingMode } from '../../common/config/staging-mode';
import { AuthService } from '../auth/services/auth.service';
import { PrismaService } from '../database/prisma.service';
import { DEMO_ACCOUNTS, DemoKey, buildDemoHotels, demoApi } from './demo-data';

/**
 * Staging mode builds the demo accounts and hotels at start-up, through the
 * server's own API, so nobody has to run a seed by hand. A new account gets a
 * random password nobody knows (people sign in with the portal's demo
 * buttons, DemoController); an existing account keeps its password. Does nothing outside staging mode.
 */
@Injectable()
export class DemoSeedService {
  private readonly logger = new Logger(DemoSeedService.name);

  constructor(
    private readonly config: ConfigService,
    private readonly prisma: PrismaService,
    private readonly auth: AuthService,
  ) {}

  /** Starts the build in the background once the server listens; never throws. */
  startAfterListen(port: number): void {
    if (!stagingMode({ STAGING_MODE: this.config.get<string>('STAGING_MODE') })) return;
    void this.build(`http://127.0.0.1:${port}`).catch((err) =>
      this.logger.error(`Demo data was not built: ${err instanceof Error ? err.message : String(err)}`),
    );
  }

  async build(apiUrl: string): Promise<void> {
    const hash = await bcrypt.hash(randomBytes(24).toString('base64url'), 10);
    const users = {} as Record<DemoKey, { id: string }>;
    for (const key of Object.keys(DEMO_ACCOUNTS) as DemoKey[]) users[key] = await this.upsertUser(key, hash);

    const tokenFor = async (key: DemoKey) =>
      (await this.auth.signInDemoAccount(DEMO_ACCOUNTS[key].email, { device: 'staging-demo-seed' })).tokens.accessToken;

    const hotels = await buildDemoHotels({
      prisma: this.prisma,
      call: demoApi(apiUrl),
      tokenFor,
      users,
      log: (m) => this.logger.warn(m),
    });
    this.logger.log({ event: 'demo.ready', ...hotels });
  }

  /** Creates a demo account, or brings an existing one to its demo role. Never changes an existing password. */
  private async upsertUser(key: DemoKey, passwordHash: string) {
    const a = DEMO_ACCOUNTS[key];
    const data = { name: a.name, globalRole: a.role, status: UserStatus.active, isEmailVerified: true, isPhoneVerified: true };
    const byEmail = await this.prisma.user.findUnique({ where: { email: a.email } });
    if (byEmail) return this.prisma.user.update({ where: { id: byEmail.id }, data });
    const byPhone = await this.prisma.user.findUnique({ where: { phone: a.phone } });
    if (byPhone) return this.prisma.user.update({ where: { id: byPhone.id }, data: { ...data, email: a.email } });
    return this.prisma.user.create({ data: { ...data, passwordHash, email: a.email, phone: a.phone } });
  }
}
