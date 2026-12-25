import { CallHandler, ConflictException, ExecutionContext, Logger } from '@nestjs/common';
import { lastValueFrom, of, throwError } from 'rxjs';
import { RequestLoggingInterceptor, loggablePath } from '../request-logging.interceptor';

function context(path = '/bookings'): ExecutionContext {
  const req = { headers: {}, method: 'POST', path, ip: '127.0.0.1', get: () => undefined };
  const res = { statusCode: 201, setHeader: jest.fn() };
  return { switchToHttp: () => ({ getRequest: () => req, getResponse: () => res }) } as unknown as ExecutionContext;
}

describe('RequestLoggingInterceptor', () => {
  const interceptor = new RequestLoggingInterceptor();
  let warn: jest.SpyInstance;
  let error: jest.SpyInstance;
  let log: jest.SpyInstance;

  beforeEach(() => {
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    log = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
  });

  afterEach(() => jest.restoreAllMocks());

  it('logs the status of an HttpException (not the 201 the response still holds) as a warning', async () => {
    const next: CallHandler = { handle: () => throwError(() => new ConflictException('just booked')) };
    await expect(lastValueFrom(interceptor.intercept(context(), next))).rejects.toThrow(ConflictException);
    expect(warn).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 409, error: 'just booked' }));
    expect(error).not.toHaveBeenCalled();
  });

  it('logs unexpected errors as 500 errors', async () => {
    const next: CallHandler = { handle: () => throwError(() => new Error('boom')) };
    await expect(lastValueFrom(interceptor.intercept(context(), next))).rejects.toThrow('boom');
    expect(error).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 500, error: 'boom' }));
  });

  it('logs successful requests with the response status', async () => {
    const next: CallHandler = { handle: () => of({ ok: true }) };
    await lastValueFrom(interceptor.intercept(context(), next));
    expect(log).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 201 }));
  });

  it('never logs the signed upload token (L7)', async () => {
    const next: CallHandler = { handle: () => of({ ok: true }) };
    await lastValueFrom(interceptor.intercept(context('/uploads/put/eyJrZXkiOiJzZWNyZXQifQ.abc123'), next));
    expect(log).toHaveBeenCalledWith(expect.objectContaining({ path: '/uploads/put/[redacted]' }));
    expect(JSON.stringify(log.mock.calls)).not.toContain('abc123');
    expect(loggablePath('/uploads/documents/p/f.pdf')).toBe('/uploads/documents/p/f.pdf');
  });
});
