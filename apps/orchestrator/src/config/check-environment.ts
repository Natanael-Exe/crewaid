import 'reflect-metadata';
import { environmentProblems } from './environment.js';

/**
 * Refuses to boot on an invalid environment, listing every problem at once.
 *
 * Imported by both entrypoints before the application module, like
 * `assert-oss-edition.ts`: several modules read their settings when they are
 * imported (the auth instance, the artifact store, the queues), so without
 * this the operator learns about one bad variable per restart, from whichever
 * module loads first. `ConfigModule` validates with the same schema when the
 * application is created; this is the same check, run early enough to report
 * everything.
 *
 * `reflect-metadata` first: some of the readers live beside decorated classes.
 */
const problems = environmentProblems(process.env);
if (problems.length > 0) {
  process.stderr.write(
    `The orchestrator's environment is not valid:\n${problems
      .map((problem) => `  - ${problem}`)
      .join('\n')}\nSee infra/compose/.env.example.\n`,
  );
  process.exit(1);
}

export {};
