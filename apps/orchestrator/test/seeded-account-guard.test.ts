import { readdirSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * The seeded account is a developer's real login on a local database, so a suite
 * that clears "its" rows by that user id alone clears theirs too, and exits 0.
 * A suite that needs to delete by user creates a user of its own.
 */
const SEEDED_ID = 'usr_crewaid_singleton_v1';
const BOUND =
  /(?:const|let)\s+(\w+)(?:\s*:\s*[^=]+)?\s*=\s*(?:['"`]usr_crewaid_singleton_v1['"`]|SINGLETON_USER_ID\b)/g;
const DELETE_ALL_FOR =
  /deleteMany\(\{\s*where:\s*\{\s*userId(?::\s*(\w+|['"`]usr_crewaid_singleton_v1['"`]))?\s*,?\s*\}\s*,?\s*\}\s*,?\s*\)/g;

function offendingNames(source: string): string[] {
  const seeded = new Set([
    'SINGLETON_USER_ID',
    `'${SEEDED_ID}'`,
    `"${SEEDED_ID}"`,
    `\`${SEEDED_ID}\``,
  ]);
  for (const [, name] of source.matchAll(BOUND)) if (name !== undefined) seeded.add(name);
  // No captured name is the `{ userId }` shorthand, which names itself.
  return [...source.matchAll(DELETE_ALL_FOR)]
    .map(([, name]) => name ?? 'userId')
    .filter((name) => seeded.has(name));
}

function offenders(): string[] {
  return (
    readdirSync(import.meta.dirname, { recursive: true, encoding: 'utf8' })
      // This file spells the pattern out as examples.
      .filter((file) => file.endsWith('.ts') && file !== basename(import.meta.filename))
      .sort()
      .flatMap((file) =>
        offendingNames(readFileSync(join(import.meta.dirname, file), 'utf8')).map(
          (name) => `${file}: ${name}`,
        ),
      )
  );
}

describe('the seeded developer account', () => {
  it('no test deletes every row the seeded developer account owns', () => {
    expect(offenders()).toEqual([]);
  });

  it.each([
    ['inline', `const A = 'usr_crewaid_singleton_v1'; m.deleteMany({ where: { userId: A } })`],
    ['wrapped', `const A = SINGLETON_USER_ID; m.deleteMany({\n  where: { userId: A },\n})`],
    ['shorthand', `const userId = 'usr_crewaid_singleton_v1'; m.deleteMany({ where: { userId } })`],
    ['imported', `m.deleteMany({ where: { userId: SINGLETON_USER_ID } })`],
    ['literal', `m.deleteMany({ where: { userId: 'usr_crewaid_singleton_v1' } })`],
    ['double-quoted', `m.deleteMany({ where: { userId: "usr_crewaid_singleton_v1" } })`],
    [
      'typed binding',
      `const OWNER: string = "usr_crewaid_singleton_v1"; m.deleteMany({ where: { userId: OWNER } })`,
    ],
    ['let binding', `let OWNER = SINGLETON_USER_ID; m.deleteMany({ where: { userId: OWNER } })`],
  ])('catches the %s spelling', (_spelling, source) => {
    expect(offendingNames(source)).toHaveLength(1);
  });

  it.each([
    ['its own user', 'const A = `usr_${RUN_ID}`; m.deleteMany({ where: { userId: A } })'],
    [
      'a narrower filter',
      `const A = 'usr_crewaid_singleton_v1'; m.deleteMany({ where: { userId: A, botId } })`,
    ],
  ])('allows a delete keyed by %s', (_key, source) => {
    expect(offendingNames(source)).toEqual([]);
  });
});
