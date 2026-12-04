import {
  BadRequestException,
  StandardSchemaValidationPipe,
  type PipeTransform,
  type StandardSchemaValidationPipeOptions,
} from '@nestjs/common';
import type { ZodType } from 'zod';

type Issues = Parameters<NonNullable<StandardSchemaValidationPipeOptions['exceptionFactory']>>[0];

/**
 * The 400 every schema-validated parameter answers with.
 *
 * `detail` stays structured rather than flattened into a message string, so a
 * client can render field-level errors without parsing prose — the rule
 * applied to our own errors. For a Zod schema the issues Nest hands over are
 * Zod's own (`code`, `path`, `message`, and the code's fields), the same
 * objects `safeParse` reports.
 */
export function validationFailed(issues: Issues): BadRequestException {
  return new BadRequestException({
    statusCode: 400,
    code: 'VALIDATION_FAILED',
    message: 'Request payload failed schema validation',
    detail: issues,
  });
}

/**
 * Validate bodies that contain arbitrary JSON maps. Nest strips `prototype`
 * and `constructor` recursively before validation, but these can name skill
 * arguments and JSON Schema properties. Zod rebuilds the JSON and omits
 * `__proto__` keys while keeping the rest of the user's data.
 */
export function validateJsonBody<T>(schema: ZodType<T>): PipeTransform<unknown, T> {
  return {
    transform(value: unknown): T {
      const parsed = schema.safeParse(value);
      if (!parsed.success) throw validationFailed(parsed.error.issues);
      return parsed.data;
    },
  };
}

/**
 * Nest's own validation pipe, bound globally (`APP_PIPE` in `AppModule`).
 *
 * Routes declare their contract on the parameter — `@Body({ schema })`,
 * `@Query({ schema })` — with a schema from `@crewaid/shared`, the single
 * contract source (M0-04): REST bodies are validated here, WS frames go
 * through the same schemas. No class-validator DTOs — a second schema
 * language is a second place to drift.
 *
 * A parameter without a `schema` passes through untouched, and so do custom
 * parameter decorators (`@CurrentUser()`). The handler receives the schema's
 * output, coerced and defaulted, as it did from the pipe this replaced.
 *
 * Registered as a provider rather than with `app.useGlobalPipes()` so every
 * test that boots `AppModule` validates exactly as production does.
 */
export function createValidationPipe(): StandardSchemaValidationPipe {
  return new StandardSchemaValidationPipe({ exceptionFactory: validationFailed });
}
