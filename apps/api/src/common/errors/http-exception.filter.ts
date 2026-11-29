import { ArgumentsHost, Catch, ExceptionFilter, HttpException, HttpStatus, Logger } from '@nestjs/common';
import { ThrottlerException } from '@nestjs/throttler';
import type { Request, Response } from 'express';
import type { ApiErrorBody } from '@forgeops/contracts';
import { ZodError } from 'zod';
import { AppError } from './app-error';

/** Maps every error to the consistent API error body. Internal details never reach the client. */
@Catch()
export class HttpExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger('HttpExceptionFilter');

  catch(exception: unknown, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const res = ctx.getResponse<Response>();
    const req = ctx.getRequest<Request & { id?: string }>();
    const requestId = typeof req.id === 'string' ? req.id : undefined;

    const body = this.toBody(exception);
    body.requestId = requestId;

    if (body.statusCode >= 500) {
      this.logger.error({ err: safeError(exception), requestId }, 'Unhandled error');
    }
    if (!res.headersSent) {
      res.status(body.statusCode).json(body);
    }
  }

  private toBody(exception: unknown): ApiErrorBody {
    if (exception instanceof AppError) {
      return { statusCode: exception.statusCode, code: exception.code, message: exception.message, details: exception.details };
    }
    if (exception instanceof ZodError) {
      return {
        statusCode: 400,
        code: 'VALIDATION_FAILED',
        message: 'The request is invalid.',
        details: exception.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      };
    }
    if (exception instanceof ThrottlerException) {
      return { statusCode: 429, code: 'RATE_LIMITED', message: 'Too many requests. Try again later.' };
    }
    if (exception instanceof HttpException) {
      const status = exception.getStatus();
      // Nest wraps body-parser JSON syntax errors in a 400 HttpException.
      if (status === HttpStatus.BAD_REQUEST && (exception.cause instanceof SyntaxError || /JSON/i.test(exception.message))) {
        return { statusCode: 400, code: 'MALFORMED_JSON', message: 'The request body is not valid JSON.' };
      }
      const code =
        status === HttpStatus.NOT_FOUND
          ? 'NOT_FOUND'
          : status === HttpStatus.PAYLOAD_TOO_LARGE
            ? 'PAYLOAD_TOO_LARGE'
            : status === HttpStatus.BAD_REQUEST
              ? 'BAD_REQUEST'
              : `HTTP_${status}`;
      const message = status === HttpStatus.NOT_FOUND ? 'The requested resource was not found.' : exception.message;
      return { statusCode: status, code, message };
    }
    // body-parser errors (malformed JSON, too large) carry `status` and `type`.
    if (isBodyParserError(exception)) {
      return exception.type === 'entity.too.large'
        ? { statusCode: 413, code: 'PAYLOAD_TOO_LARGE', message: 'The request body is too large.' }
        : { statusCode: 400, code: 'MALFORMED_JSON', message: 'The request body is not valid JSON.' };
    }
    return { statusCode: 500, code: 'INTERNAL_ERROR', message: 'An unexpected error occurred.' };
  }
}

function isBodyParserError(e: unknown): e is { status: number; type: string } {
  return typeof e === 'object' && e !== null && 'type' in e && 'status' in e && typeof (e as { type: unknown }).type === 'string';
}

/**
 * Log-safe view of an error (security review L1). Drizzle query errors embed the query parameters
 * (password hashes, token hashes) in `message` and `params`; neither may reach the logs.
 */
export function safeError(err: unknown): { name: string; message: string; code?: string; stack?: string } {
  if (!(err instanceof Error)) return { name: 'NonError', message: 'Non-error value thrown' };
  const message = err.message.split('\nparams:')[0]!.slice(0, 500);
  const cause = (err as { cause?: { code?: unknown } }).cause;
  const ownCode = (err as unknown as { code?: unknown }).code;
  const code = typeof ownCode === 'string' ? ownCode : typeof cause?.code === 'string' ? cause.code : undefined;
  const stack = err.stack?.split('\n').filter((l) => l.trimStart().startsWith('at ')).slice(0, 10).join('\n');
  return { name: err.name, message, ...(code ? { code } : {}), ...(stack ? { stack } : {}) };
}
