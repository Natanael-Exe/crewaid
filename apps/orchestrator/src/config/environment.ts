import { z } from 'zod';
import { EditionSchema } from '@crewaid/shared';
import { cloudflareControlSecretConfigured } from '@crewaid/sandbox-cloudflare';
import { digitalOceanTokenConfigured } from '@crewaid/sandbox-digitalocean';
import { instaboxApiKeyConfigured } from '@crewaid/sandbox-instabox';
import { runtimeApiKeyConfigured } from '@crewaid/sandbox-runtime';
import {
  readCodingMaxMs,
  readCodingMaxSteps,
  readCodingMaxTokens,
  readContextTrimTokens,
  readDeferredToolsEnabled,
  readTurnClockEnabled,
  readMaxContinuations,
  readMaxRunRetries,
  readMaxSteps,
  readMaxTurnMs,
  readMaxTurnTokens,
  readMemoryBudgetChars,
  readMemoryDistillIntervalMs,
  readMemoryDistillMinMessages,
  readMemoryDreamMode,
  readMemoryReflectMode,
  readSkillAutoRepair,
} from '../agent/agent-loop.config.js';
import { readDecisionTimeoutMs } from '../agent/turn-decision.service.js';
import { readArtifactStorage } from '../attachments/artifact-store.config.js';
import {
  readArtifactMaxTotalBytes,
  readArtifactMaxUserBytes,
  readMinFreeBytes,
  readReapIntervalMs,
  readReapOnBoot,
} from '../attachments/attachments.config.js';
import { readEdition } from '../common/edition.config.js';
import {
  hasTurnConsumers,
  readDbPoolMax,
  readWorkerMaxActiveRuns,
  readWorkerShutdownTimeoutMs,
  resolveProcessPolicy,
  type ProcessPolicy,
} from '../common/process-policy.js';
import { readWorkerEnabled } from '../common/queue-config.js';
import { parseKeyring } from '../credentials/keyring.js';
import { parseMcpCredentialKey } from '../credentials/mcp-keyring.js';
import { readChainLimits } from '../interbot/chain.config.js';
import {
  readProactiveManualCooldownMs,
  readProactivePrepMaxSteps,
  readProactivePrepTimeoutMs,
  readProactiveSweepIntervalMs,
} from '../proactive/proactive.config.js';
import { readRateLimitPerMinute } from '../rate-limit/rate-limit.config.js';
import {
  readIdleStopMs,
  readMaxRunning,
  readSandboxProvider,
  readWorkspaceRetentionMs,
} from '../sandbox/sandbox.config.js';
import { readSeatControlConfig } from '../screen/seat-control.service.js';
import { telegramConfig } from '../telegram/telegram.config.js';
import { readVoiceConfig } from '../voice/voice.config.js';
import { readExaApiBaseUrl } from '../web-search/exa-web-search.engine.js';

type Env = Readonly<Record<string, string | undefined>>;

/**
 * Every environment variable the orchestrator's own code reads, in one list.
 *
 * Each is documented in `infra/compose/.env.example`, and
 * `environment-schema.test.ts` scans `src/` so that a new `process.env` read
 * that is not listed here fails the build. Variables read only inside the
 * sandbox packages (the supervisor's address and secret, each provider's API
 * key) are checked by those packages when the provider is built; the cloud
 * edition's own variables live in `ee/`.
 */
export const ENVIRONMENT_VARIABLES = [
  // The server
  'CREWAID_EDITION',
  'NODE_ENV',
  'PORT',
  'LOG_LEVEL',
  'CREWAID_VERSION',
  'RATE_LIMIT_PER_MINUTE',
  'DATABASE_URL',
  'DATABASE_POOL_MAX',
  'REDIS_URL',
  'CREWAID_PROCESS_ROLE',
  'CREWAID_WORKER_GROUPS',
  'CREWAID_DISABLED_WORKER_GROUPS',
  'CREWAID_BULL_PREFIX',
  'CREWAID_REDIS_BUS_PREFIX',
  'CREWAID_WORKER_MAX_ACTIVE_RUNS',
  'WORKER_SHUTDOWN_TIMEOUT_MS',
  // Sign-in
  'BETTER_AUTH_SECRET',
  'BETTER_AUTH_URL',
  'GOOGLE_CLIENT_ID',
  'GOOGLE_CLIENT_SECRET',
  'GITHUB_CLIENT_ID',
  'GITHUB_CLIENT_SECRET',
  'RESEND_API_KEY',
  'EMAIL_FROM',
  'MAGIC_LINK_FROM',
  // Credential vaults
  'CREWAID_CREDENTIAL_KEYRING',
  'CREWAID_CREDENTIAL_KEY_ACTIVE',
  'CREDENTIAL_KEY',
  // Attachments and artifacts
  'ARTIFACT_DIR',
  'ARTIFACT_SHARED_FS',
  'ARTIFACT_MAX_TOTAL_MB',
  'ARTIFACT_MAX_USER_MB',
  'ARTIFACT_MIN_FREE_MB',
  'ARTIFACT_REAP_INTERVAL_MS',
  'ARTIFACT_REAP_ON_BOOT',
  'ACCOUNT_CLEANUP_INTERVAL_MS',
  'ARTIFACT_R2_ACCOUNT_ID',
  'ARTIFACT_R2_ACCESS_KEY_ID',
  'ARTIFACT_R2_SECRET_ACCESS_KEY',
  'ARTIFACT_R2_BUCKET',
  // The agent loop
  'AGENT_MAX_STEPS',
  'AGENT_DEFERRED_TOOLS',
  'AGENT_TURN_CLOCK',
  'AGENT_MAX_TURN_TOKENS',
  'AGENT_MAX_TURN_MS',
  'AGENT_DECISION_TIMEOUT_MS',
  'AGENT_MAX_CONTINUATIONS',
  'AGENT_MAX_RUN_RETRIES',
  'AGENT_CONTEXT_TRIM_TOKENS',
  'AGENT_MEMORY_BUDGET_CHARS',
  'AGENT_MEMORY_DISTILL_INTERVAL_MS',
  'AGENT_MEMORY_DISTILL_MIN_MESSAGES',
  'AGENT_MEMORY_DREAM_MODE',
  'AGENT_MEMORY_REFLECT_MODE',
  'SKILL_AUTO_REPAIR',
  'AGENT_CODING_MAX_STEPS',
  'AGENT_CODING_MAX_MS',
  'AGENT_CODING_MAX_TOKENS',
  'AGENT_PRIVACY_VAULT',
  'AGENT_PRIVACY_MASK_SECRETS',
  // Bot-to-bot chains and workflows
  'CHAIN_MAX_HOPS',
  'CHAIN_MAX_TOKENS',
  'CHAIN_MAX_REPEAT_SENDS',
  'WORKFLOW_WRAP_UP_DEADLINE_MS',
  // Queue workers
  'SKILL_COMPILE_WORKER',
  'BOT_MESSAGE_WORKER',
  'ROUTINE_WORKER',
  'TELEGRAM_WORKER',
  // Channels, voice and integrations
  'TELEGRAM_MANAGER_BOT_TOKEN',
  'TELEGRAM_MANAGER_WEBHOOK_SECRET',
  'TELEGRAM_PUBLIC_URL',
  'CREWAID_SPEECH_PROVIDER',
  'CREWAID_CALL_PROVIDER',
  'COMPOSIO_API_KEY',
  'EXA_API_BASE_URL',
  // Computers
  'SANDBOX_PROVIDER',
  'SANDBOX_MAX_RUNNING',
  'SANDBOX_IDLE_STOP_MS',
  'SANDBOX_HEALTH_INTERVAL_MS',
  'SANDBOX_RECONCILE_ON_BOOT',
  'SANDBOX_WORKSPACE_RETENTION_DAYS',
  'SANDBOX_DO_TEMPLATE',
  'SANDBOX_DO_SIZE',
  'SANDBOX_DO_BASE_ADAPTER',
  'SANDBOX_CF_CONTROL_URL',
  'SANDBOX_RUNTIME_IMAGE',
  'SANDBOX_RUNTIME_VCPU',
  'SANDBOX_RUNTIME_MEMORY_MIB',
  'SANDBOX_RUNTIME_DISK_MIB',
  'SANDBOX_INSTABOX_IMAGE',
  'SANDBOX_INSTABOX_TEMPLATE',
  'SANDBOX_INSTABOX_VCPU',
  'SANDBOX_INSTABOX_MEMORY_MIB',
  'INSTABOX_API_URL',
  'SEAT_CONTROL_LEASE_MS',
  'SEAT_CONTROL_DRAIN_MS',
  'SEAT_CONTROL_AGENT_WAIT_MS',
  // Proactive Chief of Staff
  'PROACTIVE_SWEEP_INTERVAL_MS',
  'PROACTIVE_PREP_MAX_STEPS',
  'PROACTIVE_PREP_TIMEOUT_MS',
  'PROACTIVE_MANUAL_COOLDOWN_MS',
  // Included model custom upstream (cloud edition)
  'CREWAID_INCLUDED_BASE_URL',
  'CREWAID_INCLUDED_API_KEY',
  'CREWAID_INCLUDED_SUPPORTED_EFFORTS',
  'CREWAID_INCLUDED_PRICE_INPUT_PER_M',
  'CREWAID_INCLUDED_PRICE_CACHED_PER_M',
  'CREWAID_INCLUDED_PRICE_OUTPUT_PER_M',
] as const;

export type EnvironmentVariable = (typeof ENVIRONMENT_VARIABLES)[number];

const LOG_LEVELS = ['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'];

function required(name: EnvironmentVariable): (env: Env) => void {
  return (env) => {
    if ((env[name] ?? '').trim() === '') throw new Error(`${name} is required`);
  };
}

/**
 * The rules, each one the reader that already uses the value.
 *
 * Nothing here restates a range or a format: a check calls the function the
 * feature reads its setting with, so the boot refuses exactly what that
 * feature would refuse later — only now all at once, at the start, rather than
 * at the first request that reaches it. Variables a feature treats leniently
 * (a flag compared to `'true'`, an optional key) have no check, on purpose.
 *
 * A split deployment must share its provider keys and artifact store so
 * workers can decrypt credentials and read screenshots written by the server.
 */
type Checks = ReadonlyArray<readonly [EnvironmentVariable, (env: Env, split: boolean) => unknown]>;

const HTTP_CHECKS: Checks = [
  ['BETTER_AUTH_SECRET', required('BETTER_AUTH_SECRET')],
  [
    'BETTER_AUTH_URL',
    (env) => {
      required('BETTER_AUTH_URL')(env);
      if (!URL.canParse(env['BETTER_AUTH_URL'] ?? '')) {
        throw new Error(
          'BETTER_AUTH_URL must be an absolute URL, like https://crewaid.example.com',
        );
      }
    },
  ],
  [
    'PORT',
    (env) => {
      const raw = (env['PORT'] ?? '').trim();
      if (raw !== '' && !(/^\d+$/.test(raw) && Number(raw) <= 65_535)) {
        throw new Error(`PORT must be a port number, got ${JSON.stringify(raw)}`);
      }
    },
  ],
  ['RATE_LIMIT_PER_MINUTE', (env) => readRateLimitPerMinute(env['RATE_LIMIT_PER_MINUTE'])],
  // Check switches separately to report all invalid values even without Redis.
  [
    'SKILL_COMPILE_WORKER',
    (env) => readWorkerEnabled('SKILL_COMPILE_WORKER', env['SKILL_COMPILE_WORKER']),
  ],
  [
    'BOT_MESSAGE_WORKER',
    (env) => readWorkerEnabled('BOT_MESSAGE_WORKER', env['BOT_MESSAGE_WORKER']),
  ],
  ['ROUTINE_WORKER', (env) => readWorkerEnabled('ROUTINE_WORKER', env['ROUTINE_WORKER'])],
  ['TELEGRAM_MANAGER_BOT_TOKEN', (env) => telegramConfig(env)],
  ['CREWAID_SPEECH_PROVIDER', (env) => readVoiceConfig(env)],
];

const CHECKS: Checks = [
  ['CREWAID_EDITION', (env) => readEdition(env)],
  ['DATABASE_URL', required('DATABASE_URL')],
  ['DATABASE_POOL_MAX', (env) => readDbPoolMax(env['DATABASE_POOL_MAX'])],
  [
    'CREWAID_WORKER_MAX_ACTIVE_RUNS',
    (env) => readWorkerMaxActiveRuns(env['CREWAID_WORKER_MAX_ACTIVE_RUNS']),
  ],
  [
    'WORKER_SHUTDOWN_TIMEOUT_MS',
    (env) => readWorkerShutdownTimeoutMs(env['WORKER_SHUTDOWN_TIMEOUT_MS']),
  ],
  [
    'LOG_LEVEL',
    (env) => {
      const raw = (env['LOG_LEVEL'] ?? '').trim();
      if (raw !== '' && !LOG_LEVELS.includes(raw)) {
        throw new Error(
          `LOG_LEVEL must be one of ${LOG_LEVELS.join(', ')}, got ${JSON.stringify(raw)}`,
        );
      }
    },
  ],
  [
    'CREWAID_CREDENTIAL_KEYRING',
    (env, split) => {
      if (split || env['CREWAID_CREDENTIAL_KEYRING']?.trim()) parseKeyring(env);
    },
  ],
  [
    'CREDENTIAL_KEY',
    (env) => ((env['CREDENTIAL_KEY'] ?? '').trim() === '' ? null : parseMcpCredentialKey(env)),
  ],
  ['ARTIFACT_MAX_TOTAL_MB', (env) => readArtifactMaxTotalBytes(env['ARTIFACT_MAX_TOTAL_MB'])],
  ['ARTIFACT_MAX_USER_MB', (env) => readArtifactMaxUserBytes(env['ARTIFACT_MAX_USER_MB'])],
  ['ARTIFACT_MIN_FREE_MB', (env) => readMinFreeBytes(env['ARTIFACT_MIN_FREE_MB'])],
  ['ARTIFACT_REAP_INTERVAL_MS', (env) => readReapIntervalMs(env['ARTIFACT_REAP_INTERVAL_MS'])],
  ['ARTIFACT_REAP_ON_BOOT', (env) => readReapOnBoot(env['ARTIFACT_REAP_ON_BOOT'])],
  [
    'ARTIFACT_R2_BUCKET',
    (env, split) => {
      // Storage depends on the edition; an invalid edition is reported once,
      // by its own check above, rather than again from here.
      const edition = EditionSchema.safeParse((env['CREWAID_EDITION'] ?? '').trim());
      if (!edition.success) return;
      const storage = readArtifactStorage(env, edition.data);
      if (
        split &&
        storage.kind === 'disk' &&
        (!env['ARTIFACT_DIR']?.trim() || env['ARTIFACT_SHARED_FS'] !== 'true')
      ) {
        throw new Error(
          'Split processes require a shared ARTIFACT_DIR with ARTIFACT_SHARED_FS=true or complete ARTIFACT_R2_* settings',
        );
      }
    },
  ],
  ['AGENT_MAX_STEPS', (env) => readMaxSteps(env['AGENT_MAX_STEPS'])],
  ['AGENT_MAX_TURN_TOKENS', (env) => readMaxTurnTokens(env['AGENT_MAX_TURN_TOKENS'])],
  ['AGENT_MAX_TURN_MS', (env) => readMaxTurnMs(env['AGENT_MAX_TURN_MS'])],
  ['AGENT_DECISION_TIMEOUT_MS', (env) => readDecisionTimeoutMs(env['AGENT_DECISION_TIMEOUT_MS'])],
  ['AGENT_MAX_CONTINUATIONS', (env) => readMaxContinuations(env['AGENT_MAX_CONTINUATIONS'])],
  ['AGENT_MAX_RUN_RETRIES', (env) => readMaxRunRetries(env['AGENT_MAX_RUN_RETRIES'])],
  ['AGENT_DEFERRED_TOOLS', (env) => readDeferredToolsEnabled(env['AGENT_DEFERRED_TOOLS'])],
  ['AGENT_TURN_CLOCK', (env) => readTurnClockEnabled(env['AGENT_TURN_CLOCK'])],
  ['AGENT_CONTEXT_TRIM_TOKENS', (env) => readContextTrimTokens(env['AGENT_CONTEXT_TRIM_TOKENS'])],
  ['AGENT_MEMORY_BUDGET_CHARS', (env) => readMemoryBudgetChars(env['AGENT_MEMORY_BUDGET_CHARS'])],
  [
    'AGENT_MEMORY_DISTILL_INTERVAL_MS',
    (env) => readMemoryDistillIntervalMs(env['AGENT_MEMORY_DISTILL_INTERVAL_MS']),
  ],
  [
    'AGENT_MEMORY_DISTILL_MIN_MESSAGES',
    (env) => readMemoryDistillMinMessages(env['AGENT_MEMORY_DISTILL_MIN_MESSAGES']),
  ],
  ['AGENT_MEMORY_DREAM_MODE', (env) => readMemoryDreamMode(env['AGENT_MEMORY_DREAM_MODE'])],
  ['AGENT_MEMORY_REFLECT_MODE', (env) => readMemoryReflectMode(env['AGENT_MEMORY_REFLECT_MODE'])],
  ['SKILL_AUTO_REPAIR', (env) => readSkillAutoRepair(env['SKILL_AUTO_REPAIR'])],
  ['AGENT_CODING_MAX_STEPS', (env) => readCodingMaxSteps(env['AGENT_CODING_MAX_STEPS'])],
  ['AGENT_CODING_MAX_MS', (env) => readCodingMaxMs(env['AGENT_CODING_MAX_MS'])],
  ['AGENT_CODING_MAX_TOKENS', (env) => readCodingMaxTokens(env['AGENT_CODING_MAX_TOKENS'])],
  ['CHAIN_MAX_HOPS', (env) => readChainLimits(env)],
  ['EXA_API_BASE_URL', (env) => readExaApiBaseUrl(env)],
  [
    'PROACTIVE_SWEEP_INTERVAL_MS',
    (env) => readProactiveSweepIntervalMs(env['PROACTIVE_SWEEP_INTERVAL_MS']),
  ],
  ['PROACTIVE_PREP_MAX_STEPS', (env) => readProactivePrepMaxSteps(env['PROACTIVE_PREP_MAX_STEPS'])],
  [
    'PROACTIVE_PREP_TIMEOUT_MS',
    (env) => readProactivePrepTimeoutMs(env['PROACTIVE_PREP_TIMEOUT_MS']),
  ],
  [
    'PROACTIVE_MANUAL_COOLDOWN_MS',
    (env) => readProactiveManualCooldownMs(env['PROACTIVE_MANUAL_COOLDOWN_MS']),
  ],
];

const SANDBOX_CHECKS: Checks = [
  [
    'SANDBOX_PROVIDER',
    (env) =>
      readSandboxProvider(env, {
        digitalOceanToken: digitalOceanTokenConfigured(env),
        cloudflareControlSecret: cloudflareControlSecretConfigured(env),
        runtimeApiKey: runtimeApiKeyConfigured(),
        instaboxApiKey: instaboxApiKeyConfigured(),
      }),
  ],
  ['SANDBOX_MAX_RUNNING', (env) => readMaxRunning(env['SANDBOX_MAX_RUNNING'])],
  ['SANDBOX_IDLE_STOP_MS', (env) => readIdleStopMs(env['SANDBOX_IDLE_STOP_MS'])],
  [
    'SANDBOX_WORKSPACE_RETENTION_DAYS',
    (env) => readWorkspaceRetentionMs(env['SANDBOX_WORKSPACE_RETENTION_DAYS']),
  ],
  ['SEAT_CONTROL_LEASE_MS', (env) => readSeatControlConfig(env)],
];

/**
 * The orchestrator's environment as one Zod schema: every listed variable as
 * the raw string the process was given, checked by the readers above.
 *
 * `ConfigModule` validates the process with it when the application is
 * created, and `check-environment.ts` runs it once more before anything else
 * is imported, so a misconfigured server lists every problem in one message
 * instead of stopping at whichever module happens to load first. Values are
 * not transformed: a feature still parses its own setting where it uses it,
 * with the same function that checked it here.
 */
export const environmentSchema = z
  .object(
    Object.fromEntries(
      ENVIRONMENT_VARIABLES.map((name) => [name, z.string().optional()]),
    ) as Record<EnvironmentVariable, z.ZodOptional<z.ZodString>>,
  )
  // Every other variable passes through as the string it is, untouched.
  .catchall(z.string().optional())
  .superRefine((env, ctx) => {
    let policy: ProcessPolicy | undefined;
    try {
      policy = resolveProcessPolicy(env);
    } catch (error) {
      ctx.addIssue({
        code: 'custom',
        message: error instanceof Error ? error.message : String(error),
      });
    }
    // Keep reporting independent errors even if a queue setting is invalid.
    const httpEnabled = policy?.httpEnabled ?? env['CREWAID_PROCESS_ROLE']?.trim() !== 'worker';
    const split =
      !httpEnabled ||
      Boolean(policy?.disabledGroups.size ?? env['CREWAID_DISABLED_WORKER_GROUPS']?.trim());
    const checks = [...CHECKS];
    if (httpEnabled) checks.push(...HTTP_CHECKS);
    if (httpEnabled || (policy && hasTurnConsumers(policy.consumerGroups))) {
      checks.push(...SANDBOX_CHECKS);
    }
    for (const [name, check] of checks) {
      try {
        check(env, split);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        // The readers name their variable already; a path would say it twice.
        ctx.addIssue({
          code: 'custom',
          message,
          ...(message.includes(name) ? {} : { path: [name] }),
        });
      }
    }
  });

export type Environment = z.infer<typeof environmentSchema>;

/**
 * Every problem with `env`, one line each, in the order the checks run. A
 * reader that throws for one reason is reported once, however many checks
 * reach it.
 */
export function environmentProblems(env: Env): string[] {
  const result = environmentSchema.safeParse(env);
  if (result.success) return [];
  const lines = result.error.issues.map((issue) =>
    issue.path.length > 0 ? `${issue.path.join('.')}: ${issue.message}` : issue.message,
  );
  return [...new Set(lines)];
}
