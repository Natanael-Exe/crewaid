import { runMemoryEvalCli } from './memory/run-memory.js';
import { runProactiveEvalCli } from './proactive/run-proactive.js';
import { analyzeToolContext, renderContextReport } from './tool-choice/catalog.js';
import { runToolChoiceEvalCli } from './tool-choice/run-tool-choice.js';

const USAGE = `Crewaid Phase 1 Eval CLI

Usage:
  pnpm eval:context                                  Offline system + tool schema byte/token budget report
  pnpm eval:memory [--suite all|dream|distill|reflect] [--only <id>] [--baseline <file>] [--update-baseline]
  pnpm eval:proactive [--only <id>] [--baseline <file>] [--update-baseline]
  pnpm eval:tool-choice [--deferred] [--context] [--only <id>] [--baseline <file>] [--update-baseline]
  pnpm eval <context|memory|proactive|tool-choice|all> [flags]

Environment (required only for live model runs; omitted runs skip cleanly with exit 0):
  CREWAID_EVAL_LIVE=1               Opt-in gate for real provider API calls
  EVAL_MODELS                       Comma-separated provider:model list (e.g. anthropic:claude-haiku-4-5)
  EVAL_API_KEY_<KIND>               Provider API key (ANTHROPIC, OPENAI, OPENROUTER)
  EVAL_REASONING_EFFORT             Optional reasoning effort override (off|low|medium|high|max)
`;

async function main(argv: readonly string[]): Promise<number> {
  const [command, ...rest] = argv;
  if (command === undefined || command === '--help' || command === '-h') {
    process.stdout.write(USAGE);
    return 0;
  }

  switch (command) {
    case 'context': {
      process.stdout.write(`${renderContextReport(analyzeToolContext())}\n`);
      return 0;
    }
    case 'memory':
      return runMemoryEvalCli(rest);
    case 'proactive':
      return runProactiveEvalCli(rest);
    case 'tool-choice':
      return runToolChoiceEvalCli(rest);
    case 'all': {
      process.stdout.write(`${renderContextReport(analyzeToolContext())}\n`);
      const codes = [
        await runMemoryEvalCli(rest),
        await runProactiveEvalCli(rest),
        await runToolChoiceEvalCli(rest),
      ];
      return codes.reduce((worst, code) => Math.max(worst, code), 0);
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
