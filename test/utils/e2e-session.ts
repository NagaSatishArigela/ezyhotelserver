import { randomBytes } from 'crypto';
import { PrismaClient } from '@prisma/client';

/**
 * Access tokens must name a live session row (the JWT strategy checks it), so
 * e2e helpers that sign tokens directly create one here.
 */
export async function e2eSessionId(
  prisma: Pick<PrismaClient, 'session'>,
  userId: string,
): Promise<string> {
  const session = await prisma.session.create({
    data: {
      userId,
      refreshTokenHash: randomBytes(24).toString('hex'),
      expiresAt: new Date(Date.now() + 24 * 3_600_000),
    },
  });
  return session.id;
}
