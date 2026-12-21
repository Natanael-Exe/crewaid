import { ArgumentValidationPool } from './argument-validation-pool.js';
import { policyHash } from './policy.js';
import { JsonSchema, type Json } from '@crewaid/shared';

export type ArgumentValidation =
  { readonly ok: true; readonly value: Json } | { readonly ok: false; readonly reason: string };

export type ArgumentValidator = (
  input: unknown,
) => ArgumentValidation | Promise<ArgumentValidation>;

const pool = new ArgumentValidationPool();

/**
 * Checks arguments against a schema written by a plugin's server or a skill.
 *
 * Neither is ours, so the checking happens on another thread, where a schema
 * built never to finish costs its own call and nothing else.
 */
export function pluginArgumentValidator(schema: unknown): ArgumentValidator {
  let key: string;
  try {
    key = policyHash(schema);
  } catch {
    return () => ({ ok: false, reason: 'The plugin argument schema is invalid or unsupported.' });
  }
  return async (input) => {
    const parsed = JsonSchema.safeParse(input);
    if (!parsed.success) {
      return { ok: false, reason: 'Arguments do not match the plugin tool schema.' };
    }
    const verdict = await pool.check({ key, schema, input: parsed.data });
    return verdict.ok ? { ok: true, value: parsed.data } : verdict;
  };
}
