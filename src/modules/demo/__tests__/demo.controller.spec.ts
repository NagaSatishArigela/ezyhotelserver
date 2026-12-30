import { NotFoundException } from '@nestjs/common';
import { DemoController } from '../demo.controller';

function controller(staging: boolean) {
  const auth = { signInDemoAccount: jest.fn(async (email: string) => ({ user: { email }, tokens: { accessToken: 't' } })) };
  const config = { get: (k: string) => (k === 'STAGING_MODE' && staging ? 'true' : undefined) };
  return { c: new DemoController(config as never, auth as never), auth };
}

const request = { get: () => 'jest', ip: '127.0.0.1' } as never;

describe('demo sign-ins', () => {
  it('do not exist outside staging mode (404)', async () => {
    const { c, auth } = controller(false);
    expect(() => c.roles()).toThrow(NotFoundException);
    expect(() => c.login({ role: 'superadmin' }, request)).toThrow(NotFoundException);
    expect(auth.signInDemoAccount).not.toHaveBeenCalled();
  });

  it('list every portal role and sign in as the demo account of the one picked', async () => {
    const { c, auth } = controller(true);
    expect(c.roles().map((r) => r.key)).toEqual(['owner', 'manager', 'staff', 'applicant', 'admin', 'support', 'superadmin']);
    await c.login({ role: 'staff' }, request);
    expect(auth.signInDemoAccount).toHaveBeenCalledWith('frontdesk@ezyhotels.com', { device: 'jest', ip: '127.0.0.1' });
  });

  it('sign in the website demo guest too, without listing it as a portal role', async () => {
    const { c, auth } = controller(true);
    expect(c.roles().map((r) => r.key)).not.toContain('guest');
    await c.login({ role: 'guest' }, request);
    expect(auth.signInDemoAccount).toHaveBeenCalledWith('guest@ezyhotels.com', { device: 'jest', ip: '127.0.0.1' });
  });
});
