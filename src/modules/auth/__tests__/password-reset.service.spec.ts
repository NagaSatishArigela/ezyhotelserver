import { BadRequestException, Logger, ServiceUnavailableException } from '@nestjs/common';
import * as bcrypt from 'bcrypt';
import { PasswordResetService } from '../services/password-reset.service';

jest.mock('bcrypt', () => ({ hash: jest.fn(async () => 'new-hash'), compare: jest.fn() }));

function setup(env: Record<string, string>) {
  const store = new Map<string, string>();
  const client = {
    set: jest.fn(async (key: string, value: string, ...args: unknown[]) => {
      if (args.includes('NX') && store.has(key)) return null;
      store.set(key, value);
      return 'OK';
    }),
    get: jest.fn(async (key: string) => store.get(key) ?? null),
    getdel: jest.fn(async (key: string) => { const v = store.get(key) ?? null; store.delete(key); return v; }),
    del: jest.fn(async (key: string) => (store.delete(key) ? 1 : 0)),
  };
  const prisma = {
    user: { findUnique: jest.fn(), updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
    session: { updateMany: jest.fn().mockResolvedValue({ count: 3 }) },
    $transaction: jest.fn(async (ops: unknown[]) => Promise.all(ops)),
  };
  const config = { get: jest.fn((k: string) => env[k]), getOrThrow: jest.fn(() => 'secret-secret-secret-secret-secret') };
  return { client, prisma, service: new PasswordResetService(prisma as never, { client } as never, config as never) };
}

describe(PasswordResetService.name, () => {
  beforeAll(() => { jest.spyOn(Logger.prototype, 'log').mockImplementation(); jest.spyOn(Logger.prototype, 'warn').mockImplementation(); });

  it('on staging returns the code, then resets the password and ends all sessions', async () => {
    const { prisma, client, service } = setup({ STAGING_MODE: 'true' });
    prisma.user.findUnique.mockResolvedValue({ id: 'u1', email: 'a@example.test', status: 'active' });
    const { code } = await service.request({ email: 'a@example.test' });
    expect(code).toMatch(/^\d{6}$/);
    await expect(service.reset({ email: 'a@example.test', code: code as string, newPassword: 'New@12345' })).resolves.toEqual({ reset: true });
    expect(bcrypt.hash).toHaveBeenCalledWith('New@12345', 12);
    expect(prisma.session.updateMany).toHaveBeenCalledWith({ where: { userId: 'u1', revokedAt: null }, data: { revokedAt: expect.any(Date) } });
    expect(client.del).toHaveBeenCalledWith('login:fail:u1');
  });

  it('answers the same for an unknown email', async () => {
    const { prisma, service } = setup({ STAGING_MODE: 'true' });
    prisma.user.findUnique.mockResolvedValue(null);
    await expect(service.request({ email: 'nobody@example.test' })).resolves.toEqual({ sent: true, expiresIn: 900 });
  });

  it('refuses a wrong code and drops it after five tries', async () => {
    const { prisma, service } = setup({ STAGING_MODE: 'true' });
    prisma.user.findUnique.mockResolvedValue({ id: 'u1', email: 'a@example.test', status: 'active' });
    const { code } = await service.request({ email: 'a@example.test' });
    const wrong = code === '000000' ? '111111' : '000000';
    for (let i = 0; i < 5; i++) {
      await expect(service.reset({ email: 'a@example.test', code: wrong, newPassword: 'New@12345' })).rejects.toBeInstanceOf(BadRequestException);
    }
    await expect(service.reset({ email: 'a@example.test', code: code as string, newPassword: 'New@12345' })).rejects.toBeInstanceOf(BadRequestException);
  });

  it('says so when no email gateway is set up outside staging', async () => {
    const { service } = setup({});
    await expect(service.request({ email: 'a@example.test' })).rejects.toBeInstanceOf(ServiceUnavailableException);
  });
});
