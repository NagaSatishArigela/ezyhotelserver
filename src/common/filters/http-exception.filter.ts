import {
  ArgumentsHost,
  Catch,
  ConflictException,
  ExceptionFilter,
  HttpException,
  HttpStatus,
} from '@nestjs/common';
import { Response } from 'express';

/**
 * Prisma P2028: an interactive transaction could not start or timed out
 * (usually queued behind a room-type lock). Not a server fault: tell the
 * client to retry. Services map it themselves; this is the backstop.
 */
const BUSY = new ConflictException('The system is busy right now. Please try again in a moment.');

@Catch()
export class HttpExceptionFilter implements ExceptionFilter {
  catch(raw: unknown, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const response = ctx.getResponse<Response>();
    const exception = (raw as { code?: string } | null)?.code === 'P2028' ? BUSY : raw;
    const status =
      exception instanceof HttpException
        ? exception.getStatus()
        : HttpStatus.INTERNAL_SERVER_ERROR;

    const errorResponse =
      exception instanceof HttpException
        ? exception.getResponse()
        : 'Internal server error';

    response.status(status).json({
      success: false,
      statusCode: status,
      error:
        typeof errorResponse === 'string'
          ? errorResponse
          : (errorResponse as Record<string, unknown>),
      timestamp: new Date().toISOString(),
    });
  }
}
