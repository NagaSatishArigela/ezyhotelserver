import { BadRequestException, ConflictException, Logger } from '@nestjs/common';
import * as bcrypt from 'bcrypt';
import { AccountService, describeDevice } from '../services/account.service';

jest.mock('bcrypt', () => ({ hash: jest.fn(), compare: jest.fn() }));

const caller = { id: 'u1', globalRole: 'USER', sessionId: 's-current' } as never;
const user = { id: 'u1', name: 'Ramesh', email: 'ramesh@example.test', phone: '9876543210', passwordHash: 'hash', isEmailVerified: true, isPhoneVerified: true, globalRole: 'USER', createdAt: new Date() };

function setup(staging = false) {
  const prisma = {
    user: { findUnique: jest.fn(), update: jest.fn() },
    session: { updateMany: jest.fn(), findMany: jest.fn() },
    $transaction: jest.fn(async (ops: unknown[]) => Promise.all(ops)),
  };
  const otp = { send: jest.fn(), verify: jest.fn(), consumeVerificationToken: jest.fn(), consumePhoneVerification: jest.fn().mockResolvedValue(undefined) };
  const config = { get: jest.fn((key: string) => (key === 'STAGING_MODE' && staging ? 'true' : undefined)) };
  return { prisma, otp, service: new AccountService(prisma as never, otp as never, config as never) };
}

describe(AccountService.name, () => {
  beforeAll(() => jest.spyOn(Logger.prototype, 'log').mockImplementation());
  beforeEach(() => jest.mocked(bcrypt.compare).mockReset());

  it('changes the password and ends every other session', async () => {
    const { prisma, service } = setup();
    prisma.user.findUnique.mockResolvedValue(user);
    jest.mocked(bcrypt.compare).mockResolvedValueOnce(true as never).mockResolvedValueOnce(false as never);
    jest.mocked(bcrypt.hash).mockResolvedValue('new-hash' as never);
    prisma.user.update.mockResolvedValue(user);
    prisma.session.updateMany.mockResolvedValue({ count: 2 });
    await expect(service.changePassword(caller, { currentPassword: 'Old@1234', newPassword: 'New@12345' })).resolves.toEqual({ changed: true, otherSessionsEnded: 2 });
    expect(prisma.session.updateMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ userId: 'u1', NOT: { id: 's-current' } }) }));
  });

  it('refuses a wrong current password', async () => {
    const { prisma, service } = setup();
    prisma.user.findUnique.mockResolvedValue(user);
    jest.mocked(bcrypt.compare).mockResolvedValue(false as never);
    await expect(service.changePassword(caller, { currentPassword: 'nope', newPassword: 'New@12345' })).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.user.update).not.toHaveBeenCalled();
  });

  it('refuses an email that belongs to someone else', async () => {
    const { prisma, service } = setup();
    prisma.user.findUnique.mockResolvedValueOnce(user).mockResolvedValueOnce({ id: 'u2' });
    jest.mocked(bcrypt.compare).mockResolvedValue(true as never);
    await expect(service.changeEmail(caller, { email: 'taken@example.test', currentPassword: 'Old@1234' })).rejects.toBeInstanceOf(ConflictException);
  });

  it('changes the email and marks it unverified', async () => {
    const { prisma, service } = setup();
    prisma.user.findUnique.mockResolvedValueOnce(user).mockResolvedValueOnce(null).mockResolvedValue(user);
    jest.mocked(bcrypt.compare).mockResolvedValue(true as never);
    await service.changeEmail(caller, { email: 'new@example.test', currentPassword: 'Old@1234' });
    expect(prisma.user.update).toHaveBeenCalledWith({ where: { id: 'u1' }, data: { email: 'new@example.test', isEmailVerified: false } });
  });

  it('lets a guest who signed up with a code add an email without a password', async () => {
    const { prisma, service } = setup();
    const phoneOnly = { ...user, email: null, passwordHash: null };
    prisma.user.findUnique.mockResolvedValueOnce(phoneOnly).mockResolvedValueOnce(null).mockResolvedValue({ ...phoneOnly, email: 'new@example.test' });
    await service.changeEmail(caller, { email: 'new@example.test' });
    expect(bcrypt.compare).not.toHaveBeenCalled();
    expect(prisma.user.update).toHaveBeenCalledWith({ where: { id: 'u1' }, data: { email: 'new@example.test', isEmailVerified: false } });
  });

  it('still asks for the password when the account has one', async () => {
    const { prisma, service } = setup();
    prisma.user.findUnique.mockResolvedValue(user);
    jest.mocked(bcrypt.compare).mockResolvedValue(false as never);
    await expect(service.changeEmail(caller, { email: 'new@example.test' })).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.user.update).not.toHaveBeenCalled();
  });

  it('explains that a code-only account has no password to change', async () => {
    const { prisma, service } = setup();
    prisma.user.findUnique.mockResolvedValue({ ...user, email: null, passwordHash: null });
    await expect(service.changePassword(caller, { currentPassword: 'x', newPassword: 'New@12345' })).rejects.toThrow('has no password');
    expect(prisma.user.update).not.toHaveBeenCalled();
  });

  it('changes the mobile number only after the code for that number', async () => {
    const { prisma, otp, service } = setup();
    prisma.user.findUnique.mockResolvedValueOnce(user).mockResolvedValueOnce(null).mockResolvedValue(user);
    otp.verify.mockResolvedValue({ verificationToken: 't' });
    otp.consumeVerificationToken.mockResolvedValue('9123456780');
    await service.verifyPhoneChange(caller, { phone: '9123456780', otp: '123456' });
    expect(prisma.user.update).toHaveBeenCalledWith({ where: { id: 'u1' }, data: { phone: '9123456780', isPhoneVerified: true } });
  });

  it('keeps demo accounts fixed on staging', async () => {
    const { prisma, service } = setup(true);
    prisma.user.findUnique.mockResolvedValue({ ...user, email: 'owner@ezyhotels.com' });
    await expect(service.sendPhoneChangeOtp(caller, '9123456780')).rejects.toThrow('Demo accounts keep their mobile number on staging');
  });

  it('lists sessions and marks this one', async () => {
    const { prisma, service } = setup();
    const at = new Date();
    prisma.session.findMany.mockResolvedValue([
      { id: 's-current', device: 'Mozilla/5.0 (Windows NT 10.0) Chrome/120.0', createdAt: at, updatedAt: at },
      { id: 's-other', device: 'Mozilla/5.0 (iPhone) Safari/604.1', createdAt: at, updatedAt: at },
    ]);
    const rows = await service.sessions(caller);
    expect(rows.map((r) => [r.device, r.current])).toEqual([['Chrome on Windows', true], ['Safari on iPhone or iPad', false]]);
  });
});

it('describes devices in plain words', () => {
  expect(describeDevice(null)).toBe('Unknown device');
  expect(describeDevice('Mozilla/5.0 (Linux; Android 14) Chrome/120')).toBe('Chrome on Android');
});
