import { ArgumentsHost, NotFoundException } from '@nestjs/common';
import { HttpExceptionFilter } from '../http-exception.filter';

function host() {
  const res: any = { status: jest.fn(() => res), json: jest.fn(() => res) };
  const h = { switchToHttp: () => ({ getResponse: () => res }) } as unknown as ArgumentsHost;
  return { res, h };
}

describe('HttpExceptionFilter', () => {
  it('maps Prisma P2028 (transaction timed out / could not start) to 409 busy', () => {
    const { res, h } = host();
    new HttpExceptionFilter().catch(Object.assign(new Error('tx'), { code: 'P2028' }), h);
    expect(res.status).toHaveBeenCalledWith(409);
    expect(JSON.stringify(res.json.mock.calls[0][0])).toMatch(/busy right now/);
  });

  it('keeps HttpExceptions and hides other errors as 500', () => {
    const a = host();
    new HttpExceptionFilter().catch(new NotFoundException('nope'), a.h);
    expect(a.res.status).toHaveBeenCalledWith(404);
    const b = host();
    new HttpExceptionFilter().catch(new Error('secret'), b.h);
    expect(b.res.status).toHaveBeenCalledWith(500);
    expect(JSON.stringify(b.res.json.mock.calls[0][0])).not.toMatch(/secret/);
  });
});
