import { ConflictException, ForbiddenException, HttpException, HttpStatus, Logger, UnauthorizedException } from '@nestjs/common';
import { GlobalRole, Session, User, UserStatus } from '@prisma/client';
import * as bcrypt from 'bcrypt';
import { AuthService, STAFF_PHONE_SIGN_IN_REFUSED } from '../services/auth.service';
import { VerificationType } from '../dto/register.dto';

jest.mock('bcrypt', () => ({
  hash: jest.fn(),
  compare: jest.fn(),
}));

const now = new Date('2026-04-26T00:00:00.000Z');

// `satisfies` keeps the email a string here, as the login tests pass it on.
const activeUser = {
  id: '0bb3c81a-cb04-42a9-9414-7f362a5bb143',
  phone: '9876543210',
  email: 'guest@ezyhotels.in',
  name: null,
  passwordHash: '$2b$12$password',
  globalRole: GlobalRole.USER,
  isPhoneVerified: true,
  isEmailVerified: false,
  status: UserStatus.active,
  createdAt: now,
  updatedAt: now,
} satisfies User;

const activeSession: Session = {
  id: '5b0cfbf7-ad2b-4b69-a977-813f2ec1769f',
  userId: activeUser.id,
  refreshTokenHash: '$2b$12$refresh',
  device: 'jest',
  ip: '127.0.0.1',
  expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
  createdAt: now,
  updatedAt: now,
  revokedAt: null,
};

describe(AuthService.name, () => {
  beforeAll(() => {
    jest.spyOn(Logger.prototype, 'log').mockImplementation();
    jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    jest.spyOn(Logger.prototype, 'error').mockImplementation();
  });

  const users = {
    findByPhone: jest.fn(),
    findByEmail: jest.fn(),
    findById: jest.fn(),
    create: jest.fn(),
    createWithinTransaction: jest.fn(),
    listPropertiesForUser: jest.fn(),
    createSession: jest.fn(),
    findSessionById: jest.fn(),
    rotateSessionRefreshToken: jest.fn(),
    revokeSession: jest.fn(),
  };
  const otp = {
    send: jest.fn(),
    verify: jest.fn(),
    consumeVerificationToken: jest.fn(),
    createVerificationToken: jest.fn(),
  };
  const tokens = {
    createTokens: jest.fn(),
    hashRefreshToken: jest.fn(),
    compareRefreshToken: jest.fn(),
    verifyRefreshToken: jest.fn(),
    refreshTokenExpiresAt: jest.fn(),
  };
  const firebase = {
    verifyIdToken: jest.fn(),
  };
  const events = {
    emit: jest.fn(),
    on: jest.fn(),
  };
  const redisClient = {
    get: jest.fn(),
    del: jest.fn(),
    incr: jest.fn(),
    expire: jest.fn(),
    ttl: jest.fn(),
  };
  const redis = { client: redisClient };

  let service: AuthService;

  beforeEach(() => {
    jest.clearAllMocks();
    jest.mocked(bcrypt.hash).mockResolvedValue('password-hash' as never);
    jest.mocked(bcrypt.compare).mockResolvedValue(true as never);
    // Default: no lockout active, Redis ops succeed
    redisClient.get.mockResolvedValue(null);
    redisClient.del.mockResolvedValue(1);
    redisClient.incr.mockResolvedValue(1);
    redisClient.expire.mockResolvedValue(1);
    redisClient.ttl.mockResolvedValue(1800);
    service = new AuthService(
      users as never,
      otp as never,
      tokens as never,
      firebase as never,
      events as never,
      redis as never,
    );
    tokens.createTokens.mockResolvedValue({
      accessToken: 'access-token',
      refreshToken: 'refresh-token',
      tokenType: 'Bearer',
      expiresIn: 900,
    });
    tokens.hashRefreshToken.mockResolvedValue('hashed-refresh-token');
    tokens.refreshTokenExpiresAt.mockReturnValue(
      new Date('2026-05-03T00:00:00.000Z'),
    );
    users.createSession.mockResolvedValue(activeSession);
    users.rotateSessionRefreshToken.mockResolvedValue(true);
  });

  it('registers a verified phone and consumes the verification token after create succeeds', async () => {
    users.findByPhone.mockResolvedValue(null);
    users.findByEmail.mockResolvedValue(null);
    otp.consumeVerificationToken.mockResolvedValue('9876543210');
    users.create.mockResolvedValue(activeUser);

    const result = await service.register({
      verificationToken: 'token-123',
      email: 'guest@ezyhotels.in',
      password: 'EzyHotels@123',
    });

    expect(otp.consumeVerificationToken).toHaveBeenCalledWith('token-123');
    expect(users.create).toHaveBeenCalledWith(
      expect.objectContaining({
        phone: '9876543210',
        email: 'guest@ezyhotels.in',
        passwordHash: 'password-hash',
        globalRole: GlobalRole.USER,
      }),
    );
    expect(result.user).not.toHaveProperty('passwordHash');
    expect(result.tokens.refreshToken).toBe('refresh-token');
    expect(users.createSession).toHaveBeenCalledWith(
      expect.objectContaining({
        refreshTokenHash: 'hashed-refresh-token',
        user: { connect: { id: activeUser.id } },
      }),
    );
  });

  it('rejects duplicate email during registration', async () => {
    otp.consumeVerificationToken.mockResolvedValue('9876543210');
    users.findByPhone.mockResolvedValue(null);
    users.findByEmail.mockResolvedValue(activeUser);

    await expect(
      service.register({
        verificationToken: 'token-123',
        email: 'guest@ezyhotels.in',
        password: 'EzyHotels@123',
      }),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(otp.consumeVerificationToken).toHaveBeenCalledWith('token-123');
  });

  it('rejects duplicate phone during registration', async () => {
    otp.consumeVerificationToken.mockResolvedValue('9876543210');
    users.findByPhone.mockResolvedValue(activeUser);
    users.findByEmail.mockResolvedValue(null);

    await expect(
      service.register({
        verificationToken: 'token-123',
        email: 'guest@ezyhotels.in',
        password: 'EzyHotels@123',
      }),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(otp.consumeVerificationToken).toHaveBeenCalledWith('token-123');
  });

  it('logs in an existing user after OTP verification', async () => {
    otp.verify.mockResolvedValue({ verificationToken: 'token-123' });
    users.findByPhone.mockResolvedValue(activeUser);

    const result = await service.verifyOtp({
      phone: '9876543210',
      otp: '123456',
    });

    expect(result).toMatchObject({
      needsRegistration: false,
      tokens: { accessToken: 'access-token', refreshToken: 'refresh-token' },
    });
    // The proven number links the guest's website bookings to the account.
    expect(events.emit).toHaveBeenCalledWith('auth.guest_phone_verified', { userId: activeUser.id, phone: '9876543210' });
    expect(users.createSession).toHaveBeenCalledWith(
      expect.objectContaining({
        refreshTokenHash: 'hashed-refresh-token',
        user: { connect: { id: activeUser.id } },
      }),
    );
  });

  it('returns needsRegistration for verified phone without a user', async () => {
    otp.verify.mockResolvedValue({ verificationToken: 'token-123' });
    users.findByPhone.mockResolvedValue(null);

    await expect(
      service.verifyOtp({ phone: '9876543210', otp: '123456' }),
    ).resolves.toEqual({
      needsRegistration: true,
      message: 'Phone verified successfully',
      verificationToken: 'token-123',
      verificationType: VerificationType.OTP,
    });
    // Nothing links until the number belongs to an account.
    expect(events.emit).not.toHaveBeenCalledWith('auth.guest_phone_verified', expect.anything());
  });

  it('returns registration required for new Firebase phone auth', async () => {
    firebase.verifyIdToken.mockResolvedValue({
      phone_number: '9876543210',
      email: 'guest@ezyhotels.in',
    });
    users.findByPhone.mockResolvedValue(null);
    otp.createVerificationToken.mockResolvedValue('firebase-token-123');

    const result = await service.firebaseLogin({ idToken: 'firebase-id-token' }, {
      device: 'jest',
      ip: '127.0.0.1',
    });

    expect(result).toMatchObject({
      status: 'REGISTRATION_REQUIRED',
      firebaseVerified: true,
      phone: '9876543210',
      verificationToken: 'firebase-token-123',
      verificationType: VerificationType.FIREBASE,
    });
    expect(otp.createVerificationToken).toHaveBeenCalledWith(
      '9876543210',
      VerificationType.FIREBASE,
    );
  });

  it('logs in existing user with Firebase phone auth', async () => {
    firebase.verifyIdToken.mockResolvedValue({ phone_number: '9876543210' });
    users.findByPhone.mockResolvedValue(activeUser);

    const result = await service.firebaseLogin({ idToken: 'firebase-id-token' }, {
      device: 'jest',
      ip: '127.0.0.1',
    });

    expect(result).toMatchObject({
      status: 'OK',
      tokens: { accessToken: 'access-token', refreshToken: 'refresh-token' },
    });
  });

  it('rejects OTP login for inactive users', async () => {
    otp.verify.mockResolvedValue({ verificationToken: 'token-123' });
    users.findByPhone.mockResolvedValue({
      ...activeUser,
      status: UserStatus.suspended,
    });

    await expect(
      service.verifyOtp({ phone: '9876543210', otp: '123456' }),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  describe.each([GlobalRole.SUPER_ADMIN, GlobalRole.ADMIN, GlobalRole.SUPPORT])(
    'staff account (%s)',
    (globalRole) => {
      it('is refused sign-in with an SMS code', async () => {
        otp.verify.mockResolvedValue({ verificationToken: 'token-123' });
        users.findByPhone.mockResolvedValue({ ...activeUser, globalRole });

        await expect(
          service.verifyOtp({ phone: '9876543210', otp: '123456' }),
        ).rejects.toThrow(STAFF_PHONE_SIGN_IN_REFUSED);
        expect(users.createSession).not.toHaveBeenCalled();
        expect(events.emit).not.toHaveBeenCalledWith('auth.guest_phone_verified', expect.anything());
      });

      it('is refused sign-in with Firebase phone auth', async () => {
        firebase.verifyIdToken.mockResolvedValue({ phone_number: '9876543210' });
        users.findByPhone.mockResolvedValue({ ...activeUser, globalRole });

        await expect(
          service.firebaseLogin({ idToken: 'firebase-id-token' }, { device: 'jest', ip: '127.0.0.1' }),
        ).rejects.toBeInstanceOf(ForbiddenException);
        expect(users.createSession).not.toHaveBeenCalled();
      });
    },
  );

  it('rotates refresh tokens', async () => {
    tokens.verifyRefreshToken.mockResolvedValue({
      id: activeUser.id,
      sessionId: activeSession.id,
    });
    users.findById.mockResolvedValue(activeUser);
    users.findSessionById.mockResolvedValue(activeSession);
    tokens.compareRefreshToken.mockResolvedValue(true);

    await expect(
      service.refreshToken({ refreshToken: 'valid-refresh-token' }),
    ).resolves.toMatchObject({
      accessToken: 'access-token',
      refreshToken: 'refresh-token',
    });
    expect(users.rotateSessionRefreshToken).toHaveBeenCalledWith(
      activeSession.id,
      activeSession.refreshTokenHash,
      'hashed-refresh-token',
      expect.any(Date),
    );
  });

  describe('admin session binding at renewal', () => {
    const chromeWin = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
    const chromeWinNewer = chromeWin.replace('131.0.0.0', '132.0.6834.83');
    const firefoxLinux = 'Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0';
    const admin = { ...activeUser, globalRole: GlobalRole.SUPER_ADMIN };
    const session = { ...activeSession, device: chromeWin, ip: '49.37.10.1' };

    beforeEach(() => {
      tokens.verifyRefreshToken.mockResolvedValue({ id: admin.id, sessionId: session.id });
      users.findById.mockResolvedValue(admin);
      users.findSessionById.mockResolvedValue(session);
      tokens.compareRefreshToken.mockResolvedValue(true);
    });

    it('keeps a super admin signed in when only the IP address changes', async () => {
      await expect(
        service.refreshToken({ refreshToken: 'valid-refresh-token' }, { device: chromeWin, ip: '106.200.4.9' }),
      ).resolves.toMatchObject({ accessToken: 'access-token' });
      expect(users.revokeSession).not.toHaveBeenCalled();
    });

    it('treats a browser update as the same browser', async () => {
      await expect(
        service.refreshToken({ refreshToken: 'valid-refresh-token' }, { device: chromeWinNewer, ip: '49.37.10.1' }),
      ).resolves.toMatchObject({ accessToken: 'access-token' });
      expect(users.revokeSession).not.toHaveBeenCalled();
    });

    it('ends the session when the token shows up in another browser', async () => {
      await expect(
        service.refreshToken({ refreshToken: 'valid-refresh-token' }, { device: firefoxLinux, ip: '49.37.10.1' }),
      ).rejects.toBeInstanceOf(UnauthorizedException);
      expect(users.revokeSession).toHaveBeenCalledWith(session.id);
    });

    it('only logs a browser change for hotel users', async () => {
      users.findById.mockResolvedValue(activeUser);
      await expect(
        service.refreshToken({ refreshToken: 'valid-refresh-token' }, { device: firefoxLinux, ip: '1.2.3.4' }),
      ).resolves.toMatchObject({ accessToken: 'access-token' });
      expect(users.revokeSession).not.toHaveBeenCalled();
    });
  });

  it('extends session expiry when rotating refresh tokens', async () => {
    tokens.verifyRefreshToken.mockResolvedValue({
      id: activeUser.id,
      sessionId: activeSession.id,
    });
    users.findById.mockResolvedValue(activeUser);
    users.findSessionById.mockResolvedValue(activeSession);
    tokens.compareRefreshToken.mockResolvedValue(true);

    await service.refreshToken({ refreshToken: 'valid-refresh-token' });

    expect(users.rotateSessionRefreshToken).toHaveBeenCalledWith(
      activeSession.id,
      activeSession.refreshTokenHash,
      'hashed-refresh-token',
      new Date('2026-05-03T00:00:00.000Z'),
    );
  });

  it('allows multiple sessions per user', async () => {
    users.findByEmail.mockResolvedValue(activeUser);
    const firstSession = { ...activeSession, id: 'session-1' };
    const secondSession = { ...activeSession, id: 'session-2' };
    users.createSession
      .mockResolvedValueOnce(firstSession)
      .mockResolvedValueOnce(secondSession);

    await service.login(
      { email: activeUser.email, password: 'EzyHotels@123' },
      { device: 'device-a', ip: '127.0.0.1' },
    );
    await service.login(
      { email: activeUser.email, password: 'EzyHotels@123' },
      { device: 'device-b', ip: '127.0.0.2' },
    );

    expect(users.createSession).toHaveBeenCalledTimes(2);
  });

  it('blocks login after 5 consecutive failed attempts (account lockout)', async () => {
    users.findByEmail.mockResolvedValue(activeUser);
    redisClient.get.mockResolvedValue('5'); // 5 failures recorded
    redisClient.ttl.mockResolvedValue(1200); // 20 minutes remaining

    await expect(
      service.login({ email: activeUser.email, password: 'wrong' }),
    ).rejects.toBeInstanceOf(HttpException);

    const err = await service
      .login({ email: activeUser.email, password: 'wrong' })
      .catch((e: HttpException) => e);
    expect((err as HttpException).getStatus()).toBe(HttpStatus.TOO_MANY_REQUESTS);
  });

  it('clears the fail counter on successful login', async () => {
    users.findByEmail.mockResolvedValue(activeUser);
    redisClient.get.mockResolvedValue('2'); // 2 previous failures, not yet locked

    await service.login({ email: activeUser.email, password: 'EzyHotels@123' });

    expect(redisClient.del).toHaveBeenCalledWith(`login:fail:${activeUser.id}`);
  });

  it('rejects expired sessions during refresh and revokes them', async () => {
    tokens.verifyRefreshToken.mockResolvedValue({
      id: activeUser.id,
      sessionId: activeSession.id,
    });
    users.findById.mockResolvedValue(activeUser);
    users.findSessionById.mockResolvedValue({
      ...activeSession,
      expiresAt: new Date(Date.now() - 1000),
    });

    await expect(
      service.refreshToken({ refreshToken: 'expired-refresh-token' }),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    expect(users.revokeSession).toHaveBeenCalledWith(activeSession.id);
  });

  it('rejects invalid sessionId in refresh token', async () => {
    tokens.verifyRefreshToken.mockResolvedValue({
      id: activeUser.id,
      sessionId: 'missing-session',
    });
    users.findById.mockResolvedValue(activeUser);
    users.findSessionById.mockResolvedValue(null);

    await expect(
      service.refreshToken({ refreshToken: 'refresh-token' }),
    ).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('rejects parallel refresh replay when conditional rotation loses', async () => {
    tokens.verifyRefreshToken.mockResolvedValue({
      id: activeUser.id,
      sessionId: activeSession.id,
    });
    users.findById.mockResolvedValue(activeUser);
    users.findSessionById.mockResolvedValue(activeSession);
    tokens.compareRefreshToken.mockResolvedValue(true);
    users.rotateSessionRefreshToken.mockResolvedValue(false);

    await expect(
      service.refreshToken({ refreshToken: 'valid-refresh-token' }),
    ).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('rejects refresh token reuse after rotation', async () => {
    tokens.verifyRefreshToken.mockResolvedValue({
      id: activeUser.id,
      sessionId: activeSession.id,
    });
    users.findById.mockResolvedValue(activeUser);
    users.findSessionById.mockResolvedValue(activeSession);
    tokens.compareRefreshToken.mockResolvedValue(false);

    await expect(
      service.refreshToken({ refreshToken: 'old-refresh-token' }),
    ).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('invalidates refresh token on logout', async () => {
    tokens.verifyRefreshToken.mockResolvedValue({
      id: activeUser.id,
      sessionId: activeSession.id,
    });
    users.findSessionById.mockResolvedValue(activeSession);
    tokens.compareRefreshToken.mockResolvedValue(true);

    await expect(
      service.logout({ refreshToken: 'valid-refresh-token' }),
    ).resolves.toEqual({ message: 'Logged out successfully' });
    expect(users.revokeSession).toHaveBeenCalledWith(activeSession.id);
  });

  it('returns success when logout is called again for an already revoked or missing session', async () => {
    tokens.verifyRefreshToken.mockResolvedValue({
      id: activeUser.id,
      sessionId: activeSession.id,
    });
    users.findSessionById.mockResolvedValue(null);

    await expect(
      service.logout({ refreshToken: 'valid-refresh-token' }),
    ).resolves.toEqual({ message: 'Logged out successfully' });
    expect(users.revokeSession).not.toHaveBeenCalled();
  });

  it('includes the properties the user can work on in the profile', async () => {
    users.findById.mockResolvedValue(activeUser);
    const properties = [
      { id: 'p-1', name: 'Sea View', city: 'Vizag', status: 'approved', role: 'MANAGER', submissionRef: 'EZY-1', isActive: true },
    ];
    users.listPropertiesForUser.mockResolvedValue(properties);

    await expect(service.getProfile({ id: activeUser.id, globalRole: GlobalRole.USER })).resolves.toEqual({
      id: activeUser.id,
      phone: activeUser.phone,
      email: activeUser.email,
      name: null,
      globalRole: GlobalRole.USER,
      properties,
    });
    expect(users.listPropertiesForUser).toHaveBeenCalledWith(activeUser.id);
  });

  it('runs the extra step in the user-create transaction for invite registration', async () => {
    users.findByPhone.mockResolvedValue(null);
    users.findByEmail.mockResolvedValue(null);
    users.createWithinTransaction.mockResolvedValue({ ...activeUser, name: 'Ravi' });
    const hook = jest.fn();

    const result = await service.registerVerifiedUser(
      { phone: '9876543210', email: 'guest@quicknest.in', password: 'QuickNest@123', name: 'Ravi' },
      undefined,
      hook,
    );

    expect(users.create).not.toHaveBeenCalled();
    expect(users.createWithinTransaction).toHaveBeenCalledWith(
      expect.objectContaining({ phone: '9876543210', name: 'Ravi', globalRole: GlobalRole.USER }),
      hook,
    );
    expect(result.user).not.toHaveProperty('passwordHash');
    expect(result.tokens.accessToken).toBe('access-token');
  });

  it('rejects an existing phone before creating an invite account', async () => {
    users.findByPhone.mockResolvedValue(activeUser);
    users.findByEmail.mockResolvedValue(null);

    await expect(
      service.registerVerifiedUser(
        { phone: activeUser.phone, email: 'new@quicknest.in', password: 'QuickNest@123' },
        undefined,
        jest.fn(),
      ),
    ).rejects.toThrow(ConflictException);
    expect(users.createWithinTransaction).not.toHaveBeenCalled();
  });

  describe('guest sign-up with a mobile number only', () => {
    const phoneOnlyGuest: User = { ...activeUser, email: null, passwordHash: null, name: 'Ramesh Kumar' };

    it('creates a guest with no email or password and signs them in', async () => {
      otp.consumeVerificationToken.mockResolvedValue('9876543210');
      users.findByPhone.mockResolvedValue(null);
      users.create.mockResolvedValue(phoneOnlyGuest);

      const result = await service.registerGuest({ verificationToken: 'token-123', name: '  Ramesh Kumar ' });

      expect(otp.consumeVerificationToken).toHaveBeenCalledWith('token-123');
      const data = users.create.mock.calls[0][0];
      expect(data).toEqual({
        phone: '9876543210',
        name: 'Ramesh Kumar',
        globalRole: GlobalRole.USER,
        isPhoneVerified: true,
        isEmailVerified: false,
        status: UserStatus.active,
      });
      expect(data).not.toHaveProperty('email');
      expect(data).not.toHaveProperty('passwordHash');
      expect(result.user).not.toHaveProperty('passwordHash');
      expect(result.user.email).toBeNull();
      expect(result.tokens.accessToken).toBe('access-token');
      expect(events.emit).toHaveBeenCalledWith('user.registered', { userId: phoneOnlyGuest.id, phone: '9876543210', email: null });
      expect(events.emit).toHaveBeenCalledWith('auth.guest_phone_verified', { userId: phoneOnlyGuest.id, phone: '9876543210' });
    });

    it('leaves the name out when the guest skips it', async () => {
      otp.consumeVerificationToken.mockResolvedValue('9876543210');
      users.findByPhone.mockResolvedValue(null);
      users.create.mockResolvedValue({ ...phoneOnlyGuest, name: null });

      await service.registerGuest({ verificationToken: 'token-123', name: '   ' });
      expect(users.create.mock.calls[0][0]).not.toHaveProperty('name');
    });

    it('refuses a number that already has an account', async () => {
      otp.consumeVerificationToken.mockResolvedValue('9876543210');
      users.findByPhone.mockResolvedValue(activeUser);

      await expect(service.registerGuest({ verificationToken: 'token-123' })).rejects.toBeInstanceOf(ConflictException);
      expect(users.create).not.toHaveBeenCalled();
    });

    it('never lets an account with no password sign in with a password', async () => {
      users.findByEmail.mockResolvedValue({ ...phoneOnlyGuest, email: 'ramesh@example.com' });

      await expect(service.login({ email: 'ramesh@example.com', password: 'Anything@123' })).rejects.toBeInstanceOf(
        UnauthorizedException,
      );
      expect(tokens.createTokens).not.toHaveBeenCalled();
    });
  });
});
