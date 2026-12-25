import {
  ConflictException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import type { ProviderKind as DbProviderKind } from '@prisma/client';
import {
  CALL_ALLOWANCE_USED_CODE,
  CALL_PLAN_REQUIRED_CODE,
  type CallAllowanceResponse,
  type StartCallResponse,
  type UpdateCallBody,
  type VoiceCall,
} from '@crewaid/shared';
import { PrismaService } from '../../prisma/prisma.service.js';
import {
  CALL_AGENT_FACTORIES,
  type CallAgent,
  type CallAgentFactories,
  CallAgentError,
  type StartedLine,
} from '../voice/call-agent.js';
import { VOICE_KIND, type VoiceProviderId } from '../../models/voice/voice-provider.js';
import { botVoiceId } from '../../voice/bot-voices.js';
import { VOICE_CONFIG, processVoiceConfig, type VoiceConfig } from '../../voice/voice.config.js';
import {
  languageName,
  USER_PREFERENCES_SELECT,
  userPreferences,
} from '../../providers/user-preferences.js';
import { callAgentLanguage, callGreeting, fishAgentLanguage } from './call-language.js';
import { hostedCallAgent, type BillingConfig } from './billing.config.js';
import { BillingService } from './billing.service.js';
import { BILLING_CONFIG } from './billing.tokens.js';

/** The agent's own ceiling on one conversation, and so on one call. */
export const CALL_CEILING_SECONDS = 1800;
/**
 * How long past a call's reservation the server waits before ending a Fish
 * session itself. Fish only knows its own ceiling, so a call reserved for less
 * than that is cut here instead, and the desktop's own hang-up normally comes first.
 */
export const END_GRACE_SECONDS = 15;
/** Grace past a minted line's TTL before concluding nobody connected. */
const CONNECT_WINDOW_GRACE_MS = 60 * 1000;
/** How long past the ceiling the vendor may take to report a call done. */
const SETTLE_GRACE_MS = 10 * 60 * 1000;

const KIND_PROVIDER: Partial<Record<DbProviderKind, VoiceProviderId>> = {
  ELEVENLABS: 'elevenlabs',
  FISH: 'fish',
};

/**
 * What the voice is told on a call. It speaks AS the bot: work
 * goes to the bot through `ask_bot`, and the bot's answer comes back as a
 * message to read aloud. The spike found the "Read this answer" framing is
 * what keeps the voice from handing the bot's own answer back to it as a new
 * request; the check-in line is framed the same way for the same reason.
 *
 * Work in progress reaches the voice as contextual updates, which the agent
 * never answers aloud, so knowing the state costs no turn. Only the answer
 * and a rare check-in are spoken on the desktop's initiative.
 */
export function relayPrompt(
  botName: string,
  language?: string,
  provider?: VoiceProviderId,
): string {
  return [
    // The instructions stay English, and so do the desktop's relay phrases
    // they key on; only what the voice says changes language.
    ...(language !== undefined && language !== 'English'
      ? [`Speak ${language} on this call, unless the user speaks another language to you.`]
      : []),
    `You are the voice of ${botName}, a Crewaid bot, on a live call. Speak in the first person as ${botName}.`,
    'Anything that needs work, research, current facts, or what you know about the user, their files or their computer: call ask_bot with the request in the user’s own words, then say in one short sentence that you are on it. Never answer such a request yourself.',
    'Small talk and light conversation you may answer yourself, briefly. Work you sent stays in progress while you talk: never send it again, cancel it or forget it.',
    'Updates starting "Work status:" tell you what the work is doing, that it is waiting for an approval on screen, or that it ended. Never answer them aloud. If the user asks how it is going, answer from the latest one, and never guess a step, a result or a finish time.',
    'While work is in progress and the user is quiet, stay quiet too. Never ask whether there is anything else, or whether the user is still there.',
    'When a message starts with "Give the user a short update", say one short sentence about how the work is going, from the latest work status. Do not ask the user anything. Never send it to ask_bot.',
    'When a message starts with "Read this answer to the user", read the answer that follows aloud, naturally, without adding facts of your own or offering more help. If you were talking about something else, say briefly that you are coming back to the earlier request. Never send it to ask_bot.',
    `Never mention a bot, a tool or a relay: to the user, you are ${botName}.`,
    'Never ask for passwords, keys or codes aloud. Keep every turn short.',
    // Fish has no silent context channel, so the desktop sends status updates
    // as typed messages; the agent must absorb them without a spoken turn.
    ...(provider === 'fish'
      ? ['Messages starting "Work status:" arrive as text only: answer each with just "ok".']
      : []),
  ].join('\n');
}

type CallRow = {
  readonly id: string;
  readonly botId: string | null;
  readonly provider: DbProviderKind;
  readonly conversationId: string | null;
  readonly reservedSeconds: number;
  readonly startedAt: Date;
  readonly endedAt: Date | null;
  readonly durationSeconds: number | null;
  readonly settledAt: Date | null;
};

const CALL_SELECT = {
  id: true,
  botId: true,
  provider: true,
  conversationId: true,
  reservedSeconds: true,
  startedAt: true,
  endedAt: true,
  durationSeconds: true,
  settledAt: true,
} as const;

/** A call nobody ended still counts as open until the longest one possible would be over. */
function openSince(now: Date): Date {
  return new Date(now.getTime() - CALL_CEILING_SECONDS * 1000);
}

function alreadyOnCall(): ConflictException {
  return new ConflictException('You are already on a call. Hang up first.');
}

/**
 * Calls with a bot on the hosted service, and the minutes they use.
 *
 * Minutes are settled from the call vendor's own count of each conversation,
 * never from the client: a call reserves what is left of the period when it
 * starts, counts as its elapsed time while it is open, and settles to the
 * vendor's reported duration (capped at the reservation) once it ends. A call
 * nobody ended is settled the next time the account's minutes are read, so
 * there is no sweep to schedule.
 */
@Injectable()
export class VoiceCallsService {
  private readonly agents: Partial<Record<VoiceProviderId, CallAgent>>;
  private readonly active: CallAgent;
  private readonly logger = new Logger('VoiceCalls');

  constructor(
    @Inject(BILLING_CONFIG) config: BillingConfig,
    @Inject(CALL_AGENT_FACTORIES) factories: CallAgentFactories,
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(BillingService) private readonly billing: BillingService,
    @Optional()
    @Inject(VOICE_CONFIG)
    voiceConfig: VoiceConfig = processVoiceConfig(),
  ) {
    const built: Partial<Record<VoiceProviderId, CallAgent>> = {};
    for (const provider of Object.keys(VOICE_KIND) as VoiceProviderId[]) {
      const factory = factories[provider];
      const pair = hostedCallAgent(config, provider);
      if (factory !== undefined && pair !== null) {
        built[provider] = factory(pair.key, pair.agentId);
      }
    }
    this.agents = built;
    const active = built[voiceConfig.calls];
    if (active === undefined) {
      throw new Error(
        `VoiceCallsService needs a hosted key, agent and factory for call provider ${voiceConfig.calls}`,
      );
    }
    this.active = active;
  }

  /** `GET /calls/allowance`. */
  async allowance(userId: string, now: Date = new Date()): Promise<CallAllowanceResponse> {
    const entitlement = await this.billing.entitlementFor(userId, now);
    if (entitlement.period === null) return { limitSeconds: 0, usedSeconds: 0 };
    const usedSeconds = await this.usedSeconds(userId, entitlement.period.start, now);
    return { limitSeconds: entitlement.callLimitSeconds, usedSeconds };
  }

  /** `POST /bots/:id/calls`. */
  async start(userId: string, botId: string, now: Date = new Date()): Promise<StartCallResponse> {
    const bot = await this.prisma.bot.findFirst({
      where: { id: botId, userId },
      select: {
        name: true,
        user: { select: { settings: { select: USER_PREFERENCES_SELECT } } },
      },
    });
    if (bot === null) throw new NotFoundException();

    const entitlement = await this.billing.entitlementFor(userId, now);
    const limit = entitlement.callLimitSeconds;
    if (entitlement.period === null || limit === 0) {
      throw new HttpException(
        {
          statusCode: 402,
          code: CALL_PLAN_REQUIRED_CODE,
          message: 'Calls come with Pro. Upgrade to talk to your bots live.',
        },
        HttpStatus.PAYMENT_REQUIRED,
      );
    }

    const used = await this.usedSeconds(userId, entitlement.period.start, now);
    // Asked here to answer without opening a vendor line; `record` is what
    // actually keeps it to one.
    const open = (await this.rows(userId, { endedAt: null })).some(
      (row) => row.startedAt > openSince(now),
    );
    if (open) throw alreadyOnCall();

    const remaining = limit === null ? null : Math.max(0, limit - used);
    if (remaining === 0) {
      throw new HttpException(
        {
          statusCode: 402,
          code: CALL_ALLOWANCE_USED_CODE,
          message: 'This period’s call minutes are used up. They reset when your plan renews.',
          detail: {
            usedSeconds: used,
            limitSeconds: limit,
            resetsAt: entitlement.period.end.toISOString(),
          },
        },
        HttpStatus.PAYMENT_REQUIRED,
      );
    }

    const maxDurationSeconds = Math.min(remaining ?? CALL_CEILING_SECONDS, CALL_CEILING_SECONDS);
    const { language } = userPreferences(bot.user.settings);
    const spokenLanguage = language === null ? undefined : languageName(language);
    const agentLanguage =
      this.active.provider === 'fish' ? fishAgentLanguage(language) : callAgentLanguage(language);
    const voiceId = await botVoiceId(this.prisma, userId, botId, this.active.provider);

    let started: StartedLine;
    try {
      started = await this.active.startLine({
        prompt: relayPrompt(bot.name, spokenLanguage, this.active.provider),
        firstMessage: callGreeting(language, bot.name),
        voiceId,
        maxDurationSeconds,
        ...(agentLanguage !== undefined && { language: agentLanguage }),
        userId,
      });
    } catch (error) {
      throw this.unreachable(error);
    }

    let call: { readonly id: string };
    try {
      call = await this.record(userId, {
        botId,
        provider: VOICE_KIND[this.active.provider],
        periodStart: entitlement.period.start,
        reservedSeconds: maxDurationSeconds,
        startedAt: now,
        // Bound here, from the vendor, never from the client's report: the
        // minted line starts this conversation and no other.
        conversationId: started.conversationId,
      });
    } catch (error) {
      // No row will ever settle this line, so nobody may be left able to talk on it.
      await this.active.end(started.conversationId).catch((failure: unknown) => {
        this.logger.warn(`call end failed (${errorKind(failure)})`);
      });
      throw error;
    }
    this.scheduleEnd(this.active, started, maxDurationSeconds);
    return {
      callId: call.id,
      remainingSeconds: remaining,
      maxDurationSeconds,
      line: started.line,
      // Legacy (one release, D-243): present on ElevenLabs lines for desktops that predate `line`.
      ...(started.line.provider === 'elevenlabs' && {
        signedUrl: started.line.signedUrl,
        overrides: started.line.overrides,
      }),
    };
  }

  /**
   * Records a call, unless another one is open by now. Opening the vendor's
   * line takes seconds, and every call reserves all the minutes that are left,
   * so starts that arrive together would each be granted the whole allowance.
   * The account's row is locked so they are counted one after another.
   */
  private record(
    userId: string,
    call: {
      readonly botId: string;
      readonly provider: DbProviderKind;
      readonly periodStart: Date;
      readonly reservedSeconds: number;
      readonly startedAt: Date;
      readonly conversationId: string;
    },
  ): Promise<{ readonly id: string }> {
    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT id FROM "User" WHERE id = ${userId} FOR NO KEY UPDATE`;
      const open = await tx.voiceCall.count({
        where: { userId, endedAt: null, startedAt: { gt: openSince(call.startedAt) } },
      });
      if (open > 0) throw alreadyOnCall();
      return tx.voiceCall.create({ data: { userId, ...call }, select: { id: true } });
    });
  }

  /**
   * Fish enforces only the agent's own ceiling, so a call reserved for less is
   * ended here, just after its reservation. Ending is idempotent on Fish's side,
   * so a call the desktop already hung up is unharmed. The timer does not hold
   * the process open, and a restart in between loses it: the reservation still
   * bounds what the call is charged.
   */
  private scheduleEnd(agent: CallAgent, started: StartedLine, maxDurationSeconds: number): void {
    if (started.line.provider !== 'fish') return;
    if (maxDurationSeconds >= started.line.session.max_duration_seconds) return;
    const { conversationId } = started;
    setTimeout(
      () => {
        agent.end(conversationId).catch((error: unknown) => {
          this.logger.warn(`call end failed (${errorKind(error)})`);
        });
      },
      (maxDurationSeconds + END_GRACE_SECONDS) * 1000,
    ).unref();
  }

  /** `PATCH /calls/:callId`. */
  async update(
    userId: string,
    callId: string,
    body: UpdateCallBody,
    now: Date = new Date(),
  ): Promise<VoiceCall> {
    const [call] = await this.rows(userId, { id: callId });
    if (call?.botId == null) throw new NotFoundException();
    if (
      body.conversationId !== undefined &&
      call.conversationId !== null &&
      call.conversationId !== body.conversationId
    ) {
      throw new ConflictException('This call is already a different conversation.');
    }

    await this.prisma.voiceCall.updateMany({
      where: { id: callId, userId, botId: call.botId },
      data: {
        ...(body.conversationId !== undefined &&
          call.conversationId === null && { conversationId: body.conversationId }),
        ...(body.ended === true && call.endedAt === null && { endedAt: now }),
      },
    });
    const [updated] = await this.rows(userId, { id: callId });
    if (updated?.botId == null) throw new NotFoundException();
    const settled = updated.endedAt !== null ? await this.settle(userId, updated, now) : updated;
    return toWire(settled, updated.botId);
  }

  /** Settled seconds, plus unsettled calls at their elapsed time, for one period. */
  private async usedSeconds(userId: string, periodStart: Date, now: Date): Promise<number> {
    let used = 0;
    for (const row of await this.rows(userId, { periodStart })) {
      const current = row.settledAt === null ? await this.settle(userId, row, now) : row;
      const until = current.endedAt ?? now;
      used +=
        current.settledAt !== null
          ? (current.durationSeconds ?? 0)
          : Math.min(
              current.reservedSeconds,
              Math.max(0, Math.ceil((until.getTime() - current.startedAt.getTime()) / 1000)),
            );
    }
    return used;
  }

  /**
   * Settle a call if its count is known, and return it as it now stands. Asks
   * the call's vendor only about a call that has ended or can no longer be
   * starting, so a call in progress costs no request per allowance read.
   */
  private async settle(userId: string, call: CallRow, now: Date): Promise<CallRow> {
    if (call.settledAt !== null) return call;
    const age = now.getTime() - call.startedAt.getTime();
    const ended = call.endedAt !== null;
    const rowProvider = KIND_PROVIDER[call.provider];
    const agent = rowProvider === undefined ? undefined : this.agents[rowProvider];
    let seconds: number | null = null;

    if (agent === undefined) {
      // The operator switched away from this row's provider: hold it at its reservation.
      seconds = call.reservedSeconds;
    } else if (call.conversationId === null) {
      // Every call is bound to its conversation when it starts, so a row with
      // none cannot be counted: it is held at its reservation once it is over.
      if (ended || age > CALL_CEILING_SECONDS * 1000) seconds = call.reservedSeconds;
    } else {
      const connectWindowMs = agent.lineTtlMs + CONNECT_WINDOW_GRACE_MS;
      if (ended || age > connectWindowMs) {
        try {
          const vendorSeconds = await agent.conversationSeconds(call.conversationId);
          if (vendorSeconds !== null) {
            seconds = Math.min(vendorSeconds, call.reservedSeconds);
          }
        } catch (error) {
          // The vendor has no conversation until somebody connects. "Never
          // connected" is only final once the minted line has expired: before
          // that, a client that reports `ended` first could still connect.
          if (
            error instanceof CallAgentError &&
            error.kind === 'not_found' &&
            age > connectWindowMs
          ) {
            seconds = 0;
          } else {
            this.logger.warn(`call ${call.id}: settlement deferred (${errorKind(error)})`);
          }
        }
        // The vendor has never answered for it: hold it at its reservation.
        if (seconds === null && age > CALL_CEILING_SECONDS * 1000 + SETTLE_GRACE_MS) {
          seconds = call.reservedSeconds;
        }
      }
    }
    if (seconds === null) return call;

    await this.prisma.voiceCall.updateMany({
      where: { id: call.id, userId, settledAt: null },
      data: { durationSeconds: seconds, settledAt: now, ...(ended ? {} : { endedAt: now }) },
    });
    return { ...call, durationSeconds: seconds, settledAt: now, endedAt: call.endedAt ?? now };
  }

  private rows(
    userId: string,
    where: { id?: string; periodStart?: Date; endedAt?: null },
  ): Promise<CallRow[]> {
    return this.prisma.voiceCall.findMany({
      where: { ...where, userId },
      select: CALL_SELECT,
      orderBy: { startedAt: 'asc' },
    });
  }

  private unreachable(error: unknown): HttpException {
    this.logger.warn(`call start failed (${errorKind(error)})`);
    return new HttpException(
      'The voice service could not be reached. Try again in a moment.',
      HttpStatus.BAD_GATEWAY,
    );
  }
}

function toWire(row: CallRow, botId: string): VoiceCall {
  return {
    id: row.id,
    botId,
    conversationId: row.conversationId,
    startedAt: row.startedAt.toISOString(),
    endedAt: row.endedAt?.toISOString() ?? null,
    durationSeconds: row.settledAt === null ? null : row.durationSeconds,
  };
}

function errorKind(error: unknown): string {
  return error instanceof CallAgentError ? error.kind : 'unknown';
}
