import { PipeTransform } from '@nestjs/common';
import type { z } from 'zod';
import { AppError } from '../errors/app-error';

/**
 * Validates a body/query/param against a zod schema (usually from @forgeops/contracts).
 * Usage: `@Body(new ZodPipe(createProjectRequestSchema)) body: CreateProjectRequest`
 */
export class ZodPipe<S extends z.ZodType> implements PipeTransform<unknown, z.output<S>> {
  constructor(private readonly schema: S) {}

  transform(value: unknown): z.output<S> {
    const result = this.schema.safeParse(value ?? {});
    if (!result.success) {
      throw AppError.badRequest(
        'VALIDATION_FAILED',
        'The request is invalid.',
        result.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      );
    }
    return result.data;
  }
}

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** Rejects malformed ids with 404 (not 500) so invalid ids behave like missing resources. */
export class UuidParamPipe implements PipeTransform<string, string> {
  constructor(private readonly resource = 'Resource') {}
  transform(value: string): string {
    if (typeof value !== 'string' || !uuidPattern.test(value)) {
      throw AppError.notFound(this.resource);
    }
    return value.toLowerCase();
  }
}
