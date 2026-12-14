import { once } from 'node:events';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { fromNodeHeaders } from 'better-auth/node';
import {
  type BeforeApplicationShutdown,
  Body,
  Controller,
  Get,
  HttpException,
  Inject,
  Param,
  Post,
  Query,
  Req,
  Res,
  ServiceUnavailableException,
} from '@nestjs/common';
import {
  ChatQuerySchema,
  ChatStepsQuerySchema,
  ChatToolResultQuerySchema,
  WIRE_VERSION,
  type ChatQuery,
  type ChatStepsQuery,
  type ChatStepsResponse,
  type ChatToolResultQuery,
  type ChatToolResultResponse,
  type Principal,
} from '@crewaid/shared';
import { CurrentUser } from '../auth/current-user.decorator.js';
import { OwnedResource } from '../ownership/owned-resource.decorator.js';
import { auth } from '../auth/better-auth.js';
import { runEventSseResponse } from '../agent/persistence/run-event-sse.js';
import { ChatDeliveryService } from './chat-delivery.service.js';
import { ChatSendService } from './chat-send.service.js';

/**
 * Comments keep idle proxies from cutting a long tail, and each one re-reads
 * the session, so a revoked or expired session stops receiving within this
 * interval — the same bound the WebSocket's revocation sweep uses.
 */
const KEEP_ALIVE_MS = 15_000;
/** both sides of a chat route state the contract version they speak. */
const WIRE_VERSION_HEADER = 'x-crewaid-wire-version';

@Controller('bots/:id')
export class ChatDeliveryController implements BeforeApplicationShutdown {
  private readonly openStreams = new Set<ServerResponse>();
  private shuttingDown = false;

  constructor(
    @Inject(ChatDeliveryService) private readonly delivery: ChatDeliveryService,
    @Inject(ChatSendService) private readonly send: ChatSendService,
  ) {}

  closeOpenStreams(): void {
    this.shuttingDown = true;
    // A stalled client can hold the socket open even after res.end(). Close the
    // transport so drain and Nest can shut down, and the client can rejoin its durable log.
    for (const response of this.openStreams) response.destroy();
  }

  beforeApplicationShutdown(): void {
    this.closeOpenStreams();
  }

  /**
   * `POST /bots/:id/chat`: admit a user turn or an approval answer,
   * then stream the run that answers it.
   *
   * The response is a reader of the run's durable log, replayed from its start
   * and then tailed — the same reader the join serves, so a disconnect here is
   * a disconnect of a reader and the run goes on. A deferred message has no run
   * of its own yet and gets a stream that closes with no events.
   */
  @Post('chat')
  @OwnedResource('bot')
  async send_(
    @Param('id') botId: string,
    @Body() body: unknown,
    @CurrentUser() principal: Principal,
    @Req() req: IncomingMessage,
    @Res() res: ServerResponse,
  ): Promise<void> {
    this.assertWireVersion(req, res);
    const params = await this.send.parse(body);
    const admitted = await this.send.admit(principal.userId, botId, params);
    if (admitted.kind === 'deferred' || admitted.kind === 'steered') {
      // Valid SSE with nothing in it: either deferred for the next run (which
      // announces itself with `run.started`) or queued into the active run's
      // step-boundary soft-steering inbox (D-248).
      res.statusCode = 202;
      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('X-Accel-Buffering', 'no');
      if (admitted.kind === 'steered') {
        res.setHeader('X-Crewaid-Steered-Run-Id', admitted.targetRunId);
      }
      res.end();
      return;
    }
    await this.stream(principal.userId, botId, admitted.runId, '-1', req, res);
  }

  /**
   * `GET /bots/:id/chat/steps` (D-259): one request's steps, read when its
   * receipt opens. Declared before `chat` so the longer path is matched first.
   */
  @Get('chat/steps')
  @OwnedResource('bot')
  steps(
    @Param('id') botId: string,
    @Query({ schema: ChatStepsQuerySchema }) query: ChatStepsQuery,
    @CurrentUser() principal: Principal,
  ): Promise<ChatStepsResponse> {
    return this.delivery.steps(principal.userId, botId, query.threadId, query.triggerId);
  }

  /** `GET /bots/:id/chat/tool-result` (D-259): one tool result the steps route cut, whole. */
  @Get('chat/tool-result')
  @OwnedResource('bot')
  toolResult(
    @Param('id') botId: string,
    @Query({ schema: ChatToolResultQuerySchema }) query: ChatToolResultQuery,
    @CurrentUser() principal: Principal,
  ): Promise<ChatToolResultResponse> {
    return this.delivery.toolResult(principal.userId, botId, query.threadId, query.messageId);
  }

  /**
   * `GET /bots/:id/chat` ( §3.2). With `runId`: replay strictly after the
   * offset, then tail; a closed stream is a disconnect and the run and
   * its log go on. With `threadId`: hydrate the transcript, active run and
   * pending interrupts.
   */
  @Get('chat')
  @OwnedResource('bot')
  async read(
    @Param('id') botId: string,
    @Query({ schema: ChatQuerySchema }) query: ChatQuery,
    @CurrentUser() principal: Principal,
    @Req() req: IncomingMessage,
    @Res() res: ServerResponse,
  ): Promise<void> {
    this.assertWireVersion(req, res);
    if (!('runId' in query)) {
      const hydrated = await this.delivery.hydrate(
        principal.userId,
        botId,
        query.threadId,
        new Request(new URL(req.url ?? '/', 'http://orchestrator.internal')),
        query.view ?? 'full',
      );
      res.statusCode = hydrated.status;
      hydrated.headers.forEach((value, name) => res.setHeader(name, value));
      res.end(await hydrated.text());
      return;
    }
    const header = req.headers['last-event-id'];
    const offset = query.offset ?? (typeof header === 'string' && header !== '' ? header : '-1');
    await this.stream(principal.userId, botId, query.runId, offset, req, res);
  }

  /**
   * A client built against another contract fails plainly here, rather than
   * half-parsing a stream it does not understand.
   */
  private assertWireVersion(req: IncomingMessage, res: ServerResponse): void {
    const declared = req.headers[WIRE_VERSION_HEADER];
    if (declared !== undefined && declared !== String(WIRE_VERSION))
      throw new HttpException(
        { code: 'WIRE_VERSION_UNSUPPORTED', supported: WIRE_VERSION },
        426, // Upgrade Required; Nest names no constant for it.
      );
    res.setHeader(WIRE_VERSION_HEADER, String(WIRE_VERSION));
  }

  /**
   * One reader loop for both routes, so keep-alives, session re-reads and
   * drain backpressure cannot differ between sending a turn and rejoining one.
   */
  private async stream(
    userId: string,
    botId: string,
    runId: string,
    offset: string,
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    if (this.shuttingDown) throw new ServiceUnavailableException();
    const log = await this.delivery.join(userId, botId, runId, offset);
    if (res.destroyed) return;
    // A join already in flight can resolve after the shutdown hook has run.
    if (this.shuttingDown) throw new ServiceUnavailableException();
    const response = runEventSseResponse(log);
    res.statusCode = response.status;
    response.headers.forEach((value, name) => res.setHeader(name, value));
    res.flushHeaders();
    const body = response.body;
    if (body === null) {
      res.end();
      return;
    }
    const reader: ReadableStreamDefaultReader<Uint8Array> = body.getReader();
    const cancellation = new AbortController();
    const { signal } = cancellation;
    const stop = () => {
      if (signal.aborted) return;
      cancellation.abort();
      void reader.cancel().catch(() => undefined);
    };
    this.openStreams.add(res);
    // The response can stay open while queued writes flush after the reader ends.
    res.once('close', () => {
      this.openStreams.delete(res);
      stop();
    });
    const keepAlive = setInterval(() => {
      void auth.api
        .getSession({ headers: fromNodeHeaders(req.headers) })
        .then((session) => {
          if (session === null) stop();
          else if (!signal.aborted && !res.writableNeedDrain) res.write(': keep-alive\n\n');
        })
        // A database blip must not end every tail; the next interval retries.
        .catch(() => undefined);
    }, KEEP_ALIVE_MS);
    keepAlive.unref();
    try {
      while (!signal.aborted) {
        const { done, value } = await reader.read();
        if (done || signal.aborted) break;
        // Each read is one whole SSE frame, so a keep-alive never splits one.
        // Bounded backpressure: a slow client stops this loop reading the log
        // rather than growing a buffer; the producer never waits on a reader.
        if (!res.write(value)) await once(res, 'drain', { signal });
      }
    } catch {
      // Cancelled reads and transport errors end this join only.
    } finally {
      clearInterval(keepAlive);
      if (!res.destroyed) res.end();
    }
  }
}
