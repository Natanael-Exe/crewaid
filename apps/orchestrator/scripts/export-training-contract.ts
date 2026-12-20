/**
 * Export the frozen Crewaid harness contract JSON consumed by the external
 * model training and evaluation repository.
 *
 * Usage:
 *   pnpm --filter @crewaid/orchestrator exec tsx scripts/export-training-contract.ts [--out <path>]
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { buildTrainingContractFixture } from '../src/agent/training/contract-fixture.ts';

function parseOutPath(argv: readonly string[]): string {
  let outPath = 'crewaid-contract.json';
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--out') {
      const value = argv[i + 1];
      if (value === undefined || value.trim() === '') {
        throw new Error('Missing value for --out <path>');
      }
      outPath = value;
      i++;
    } else if (arg !== undefined && arg.startsWith('--out=')) {
      const value = arg.slice('--out='.length);
      if (value.trim() === '') {
        throw new Error('Missing value for --out=<path>');
      }
      outPath = value;
    } else {
      throw new Error(
        `Unknown argument: ${String(arg)}. Usage: tsx scripts/export-training-contract.ts [--out <path>]`,
      );
    }
  }
  return resolve(outPath);
}

function main(): void {
  const outPath = parseOutPath(process.argv.slice(2));
  const fixture = buildTrainingContractFixture();
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, `${JSON.stringify(fixture, null, 2)}\n`, 'utf8');
  console.log(
    `Wrote training contract (${String(Object.keys(fixture.tools).length)} tools) to ${outPath}`,
  );
}

main();
