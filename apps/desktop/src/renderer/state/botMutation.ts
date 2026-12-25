import { failureOf, type ApiFailure } from '../api';

/**
 * A write's outcome, as data.
 *
 * The four bot mutations are the first calls whose failure the operator must
 * see in place — a create dialog has to keep its draft and say why, where a
 * failed list refetch can simply leave the last good list on screen. Throwing
 * would make every call site a try/catch that has to remember `failureOf`;
 * returning the failure makes handling it the obvious path.
 */
export type BotMutation<T> =
  { readonly ok: true; readonly value: T } | { readonly ok: false; readonly failure: ApiFailure };

export async function runMutation<T>(work: () => Promise<T>): Promise<BotMutation<T>> {
  try {
    return { ok: true, value: await work() };
  } catch (error: unknown) {
    return { ok: false, failure: failureOf(error) };
  }
}
