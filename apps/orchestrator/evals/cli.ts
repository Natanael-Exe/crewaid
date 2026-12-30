import { memorySuite } from './memory/run-memory.js';
import { proactiveSuite } from './proactive/run-proactive.js';
import { parseEvalFlags } from './shared/flags.js';
import { runLiveCommand } from './shared/run-suites.js';
import { analyzeToolContext, renderContextReport } from './tool-choice/catalog.js';
import { toolChoiceSuite } from './tool-choice/run-tool-choice.js';

const USAGE = `Crewaid Phase 1 Eval CLI

Usage:
  pnpm eval:context                       Offline system + tool schema byte/token budget report
  pnpm eval:memory [--suite all|dream|distill|reflect] [flags]
  pnpm eval:proactive [flags]
  pnpm eval:tool-choice [--deferred] [--context] [flags]
  pnpm eval <context|memory|proactive|tool-choice|all> [flags]

Flags:
  --only <text>                     Run the cases whose id contains <text>
  --baseline <file>                 Compare with the results recorded in <file>
  --update-baseline                 Record this run in the --baseline file instead
  --report-dir <dir>                Where to write reports (default .artifacts/evals)

Exit codes:
  0  Every case passed, or the run matches its baseline, or live runs are off
  1  A case failed, errored, or drifted from its baseline
  2  The command, the baseline file or the environment is not usable

Environment (required only for live model runs; without it they are skipped with exit 0):
  CREWAID_EVAL_LIVE=1               Opt-in gate for real provider API calls
  EVAL_MODELS                       Comma-separated provider:model list (e.g. anthropic:claude-haiku-4-5)
  EVAL_API_KEY_<KIND>               Provider API key (ANTHROPIC, OPENAI, OPENROUTER)
  EVAL_BASE_URL_<KIND>              Optional custom endpoint for a provider
  EVAL_REASONING_EFFORT             Optional effort for every call (off|minimal|low|medium|high|xhigh|max)
`;

async function printContextReport(): Promise<void> {
  process.stdout.write(`${renderContextReport(await analyzeToolContext())}\n`);
}

async function main(argv: readonly string[]): Promise<number> {
  const [command, ...rest] = argv;
  if (command === undefined || command === '--help' || command === '-h') {
    process.stdout.write(USAGE);
    return 0;
  }

  switch (command) {
    case 'context': {
      await printContextReport();
      return 0;
    }
    case 'memory': {
      const flags = parseEvalFlags(command, rest);
      return runLiveCommand(command, [memorySuite(flags.suite ?? 'all')], flags);
    }
    case 'proactive':
      return runLiveCommand(command, [proactiveSuite()], parseEvalFlags(command, rest));
    case 'tool-choice': {
      const flags = parseEvalFlags(command, rest);
      if (flags.context) {
        await printContextReport();
        return 0;
      }
      return runLiveCommand(command, [toolChoiceSuite(flags.deferred)], flags);
    }
    case 'all': {
      const flags = parseEvalFlags(command, rest);
      await printContextReport();
      return runLiveCommand(
        command,
        [memorySuite(flags.suite ?? 'all'), proactiveSuite(), toolChoiceSuite(flags.deferred)],
        flags,
      );
    }
    default:
      process.stderr.write(`Unknown eval command: "${command}"\n\n${USAGE}`);
      return 2;
  }
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 2;
  },
);
