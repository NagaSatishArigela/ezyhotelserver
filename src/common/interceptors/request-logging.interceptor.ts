import {
  CallHandler,
  ExecutionContext,
  HttpException,
  Injectable,
  Logger,
  NestInterceptor,
} from '@nestjs/common';
import { Request, Response } from 'express';
import { randomUUID } from 'crypto';
import { Observable, tap } from 'rxjs';

/**
 * Path as logged: signed upload links carry a bearer-like token in the path
 * (/uploads/put/<token>); anyone reading the logs could replay it within its
 * 10 minutes, so it is redacted (security review L7).
 */
export function loggablePath(path: string): string {
  return path.replace(/^(\/uploads\/put\/)[^/]+/i, '$1[redacted]');
}

@Injectable()
export class RequestLoggingInterceptor implements NestInterceptor {
  private readonly logger = new Logger(RequestLoggingInterceptor.name);

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const http = context.switchToHttp();
    const request = http.getRequest<Request>();
    const response = http.getResponse<Response>();
    const startedAt = Date.now();

    // Assign a unique request ID for log correlation; propagate in response header
    const requestId = randomUUID();
    request.headers['x-request-id'] = requestId;
    response.setHeader('x-request-id', requestId);

    return next.handle().pipe(
      tap({
        next: () => {
          this.logRequest(request, response, startedAt, requestId);
        },
        error: (error: unknown) => {
          this.logRequest(request, response, startedAt, requestId, error);
        },
      }),
    );
  }

  private logRequest(
    request: Request,
    response: Response,
    startedAt: number,
    requestId: string,
    error?: unknown,
  ): void {
    const durationMs = Date.now() - startedAt;
    const userAgent = request.get('user-agent') ?? 'unknown';
    // On an error the exception filter has not set the status yet (it still
    // reads 200/201 here), so take it from the exception.
    const statusCode = error
      ? error instanceof HttpException
        ? error.getStatus()
        : 500
      : response.statusCode;
    // Use request.path (no query params) to avoid logging sensitive filter values
    const payload = {
      requestId,
      method: request.method,
      path: loggablePath(request.path),
      statusCode,
      durationMs,
      ip: request.ip,
      userAgent,
    };

    if (error && statusCode < 500) {
      // Client errors (validation, 401/403/404/409) are expected traffic.
      this.logger.warn({
        ...payload,
        error: error instanceof Error ? error.message : 'Unknown error',
      });
      return;
    }

    if (error) {
      this.logger.error({
        ...payload,
        error: error instanceof Error ? error.message : 'Unknown error',
      });
      return;
    }

    this.logger.log(payload);
  }
}
