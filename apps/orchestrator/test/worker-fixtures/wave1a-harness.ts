import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import { createServer as createNetServer, type AddressInfo } from 'node:net';
import path from 'node:path';
import type { Redis } from 'ioredis';
import { WebSocket } from 'ws';
import { ServerFrameSchema, type ServerFrame } from '@crewaid/shared';
import type { PrismaService } from '../../src/prisma/prisma.service.js';
import { frame } from '../fixtures/mod-ai-01/provider-stub.js';
import { openaiResponses, type Usage } from '../fixtures/mod-ai-01/wire.js';

export const ORCHESTRATOR_ROOT = path.resolve(import.meta.dirname, '..', '..');

/** Explicit minimal host environment so spawned processes never inherit host secrets. */
export function minimalHostEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of ['PATH', 'HOME', 'TMPDIR', 'TZ'] as const) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  return env;
}

/** Valid 1x1 PNG used to prove API-written screenshots reach remote workers. */
export const PIXEL_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
export const PIXEL_PNG_BUFFER = Buffer.from(PIXEL_PNG_BASE64, 'base64');

const DEFAULT_USAGE: Usage = { fresh: 80, cacheWrite: 0, cacheRead: 0, output: 40 };

export function compiledSkillJson(name: string, label: string): string {
  return JSON.stringify({
    name,
    description: `Compiled skill for ${label}.`,
    params: [],
    steps: [`Run ${label}.`],
    script: `export default async function run(ctx) { ctx.log(${JSON.stringify(label)}); }`,
  });
}

export async function allocatePort(): Promise<number> {
  const server = createNetServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const port = (server.address() as AddressInfo).port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

export interface RecordedModelCall {
  readonly id: number;
  readonly path: string;
  readonly workerPid: number | null;
  readonly authorization: string | undefined;
  readonly body: unknown;
  readonly promptText: string;
  readonly imagesBase64: readonly string[];
  aborted: boolean;
}

export interface ModelReply {
  readonly text: string;
  readonly costUsd?: number;
}

export interface BeforeDispatchArrival {
  readonly pid: number;
  readonly userId: string;
  readonly release: () => void;
}

export interface Wave1aModelStub {
  readonly origin: string;
  readonly calls: RecordedModelCall[];
  readonly beforeDispatchArrivals: BeforeDispatchArrival[];
  setResponder(handler: (call: RecordedModelCall) => Promise<ModelReply> | ModelReply): void;
  setHoldBeforeDispatch(hold: boolean): void;
  releaseAll(): void;
  reset(): void;
  close(): Promise<void>;
}

function extractPromptAndImages(body: unknown): {
  promptText: string;
  imagesBase64: string[];
} {
  const texts: string[] = [];
  const images: string[] = [];
  const visit = (node: unknown): void => {
    if (typeof node === 'string') return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    if (node === null || typeof node !== 'object') return;
    const record = node as Record<string, unknown>;
    if (typeof record['text'] === 'string') texts.push(record['text']);
    if (typeof record['content'] === 'string') texts.push(record['content']);
    const rawImageUrl =
      typeof record['image_url'] === 'string'
        ? record['image_url']
        : record['image_url'] !== null &&
            typeof record['image_url'] === 'object' &&
            typeof (record['image_url'] as Record<string, unknown>)['url'] === 'string'
          ? String((record['image_url'] as Record<string, unknown>)['url'])
          : null;
    if (rawImageUrl?.startsWith('data:image/png;base64,')) {
      images.push(rawImageUrl.slice('data:image/png;base64,'.length));
    }
    for (const value of Object.values(record)) visit(value);
  };
  visit(body);
  return { promptText: texts.join('\n'), imagesBase64: images };
}

function openRouterFrames(text: string, costUsd?: number): string[] {
  const chunk = (delta: object, finish: string | null = null) =>
    frame({
      id: 'chatcmpl-wave1a',
      object: 'chat.completion.chunk',
      created: 1_790_000_000,
      model: 'openai/gpt-6.1-terra',
      choices: [{ index: 0, delta, finish_reason: finish }],
    });
  return [
    chunk({ role: 'assistant', content: text }),
    chunk({}, 'stop'),
    frame({
      id: 'chatcmpl-wave1a',
      object: 'chat.completion.chunk',
      created: 1_790_000_000,
      model: 'openai/gpt-6.1-terra',
      choices: [],
      usage: {
        prompt_tokens: 100,
        completion_tokens: 40,
        total_tokens: 140,
        ...(costUsd === undefined ? {} : { cost: costUsd }),
      },
    }),
    frame('[DONE]'),
  ];
}

function headerString(headers: IncomingHttpHeaders, key: string): string | undefined {
  const value = headers[key];
  return Array.isArray(value) ? value[0] : value;
}

export async function startWave1aModelStub(
  defaultSkillName = 'open_browser',
): Promise<Wave1aModelStub> {
  const calls: RecordedModelCall[] = [];
  const beforeDispatchArrivals: BeforeDispatchArrival[] = [];
  const releasers = new Set<() => void>();
  let nextId = 1;
  let holdBeforeDispatch = false;
  const defaultResponder = (call: RecordedModelCall): ModelReply => ({
    text: compiledSkillJson(defaultSkillName, `call-${call.id}`),
  });
  let responder: (call: RecordedModelCall) => Promise<ModelReply> | ModelReply = defaultResponder;

  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.pathname === '/__hook/before-dispatch') {
      const pid = Number(url.searchParams.get('pid') ?? '0');
      const userId = url.searchParams.get('userId') ?? '';
      if (!holdBeforeDispatch) {
        res.writeHead(200).end('ok');
        return;
      }
      let settled = false;
      const release = () => {
        if (settled) return;
        settled = true;
        releasers.delete(release);
        if (!res.writableEnded) res.writeHead(200).end('ok');
      };
      releasers.add(release);
      req.once('close', () => {
        settled = true;
        releasers.delete(release);
      });
      beforeDispatchArrivals.push({ pid, userId, release });
      return;
    }

    let raw = '';
    req.on('data', (chunk: Buffer) => {
      raw += chunk.toString('utf8');
    });
    req.on('end', () => {
      let body: unknown = raw;
      try {
        body = JSON.parse(raw);
      } catch {
        // Leave non-JSON body raw for diagnostics.
      }
      const pidHeader = headerString(req.headers, 'x-crewaid-worker-pid');
      const workerPid = pidHeader && /^\d+$/.test(pidHeader) ? Number(pidHeader) : null;
      const { promptText, imagesBase64 } = extractPromptAndImages(body);
      const call: RecordedModelCall = {
        id: nextId++,
        path: url.pathname,
        workerPid,
        authorization: headerString(req.headers, 'authorization'),
        body,
        promptText,
        imagesBase64,
        aborted: false,
      };
      calls.push(call);
      res.once('close', () => {
        if (!res.writableEnded) call.aborted = true;
      });

      void Promise.resolve()
        .then(() => responder(call))
        .then((reply) => {
          if (res.writableEnded || res.destroyed) return;
          const frames = url.pathname.includes('/chat/completions')
            ? openRouterFrames(reply.text, reply.costUsd)
            : openaiResponses.text([reply.text], DEFAULT_USAGE);
          res.writeHead(200, {
            'content-type': 'text/event-stream',
            'cache-control': 'no-cache',
          });
          for (const sse of frames) res.write(sse);
          res.end();
        })
        .catch((error: unknown) => {
          if (res.writableEnded || res.destroyed) return;
          res.writeHead(500, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              error: { message: error instanceof Error ? error.message : String(error) },
            }),
          );
        });
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;

  return {
    origin: `http://127.0.0.1:${port}`,
    calls,
    beforeDispatchArrivals,
    setResponder(handler) {
      responder = handler;
    },
    setHoldBeforeDispatch(hold) {
      holdBeforeDispatch = hold;
    },
    releaseAll() {
      for (const release of [...releasers]) release();
      releasers.clear();
    },
    reset() {
      for (const release of [...releasers]) release();
      releasers.clear();
      calls.length = 0;
      beforeDispatchArrivals.length = 0;
      holdBeforeDispatch = false;
      responder = defaultResponder;
    },
    close() {
      for (const release of [...releasers]) release();
      releasers.clear();
      return new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      });
    },
  };
}

export interface ManagedProcess {
  readonly child: ChildProcess;
  readonly pid: number;
  readonly exit: Promise<[number | null, NodeJS.Signals | null]>;
  logs(): string;
  stopGracefully(timeoutMs?: number): Promise<[number | null, NodeJS.Signals | null]>;
  killNow(): Promise<[number | null, NodeJS.Signals | null]>;
}

export function spawnCompiledProcess(
  entry: string,
  env: Record<string, string | undefined>,
  options: { readonly preload?: string | null } = {},
): ManagedProcess {
  const preload =
    options.preload === undefined ? './test/worker-fixtures/model-stub.mjs' : options.preload;
  const args = preload ? ['--import', preload, entry] : [entry];
  const cleanEnv: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined) cleanEnv[key] = value;
  }
  const child = spawn(process.execPath, args, {
    cwd: ORCHESTRATOR_ROOT,
    env: cleanEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  const append = (chunk: Buffer | string) => {
    output += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    if (output.length > 64_000) output = output.slice(-64_000);
  };
  child.stdout?.on('data', append);
  child.stderr?.on('data', append);
  const exit = once(child, 'exit') as Promise<[number | null, NodeJS.Signals | null]>;

  return {
    child,
    pid: child.pid!,
    exit,
    logs: () => output,
    async stopGracefully(timeoutMs = 10_000) {
      if (child.exitCode !== null || child.signalCode !== null) return exit;
      child.kill('SIGTERM');
      const timer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      }, timeoutMs);
      try {
        return await exit;
      } finally {
        clearTimeout(timer);
      }
    },
    async killNow() {
      if (child.exitCode !== null || child.signalCode !== null) return exit;
      child.kill('SIGKILL');
      return exit;
    },
  };
}

export async function waitForHttpHealth(
  baseUrl: string,
  proc: ManagedProcess,
  timeoutMs = 20_000,
): Promise<Record<string, unknown>> {
  const deadline = Date.now() + timeoutMs;
  let lastError = 'not ready';
  while (Date.now() < deadline) {
    if (proc.child.exitCode !== null || proc.child.signalCode !== null) {
      throw new Error(
        `Server exited early (${String(proc.child.exitCode)}/${String(proc.child.signalCode)}):\n${proc.logs()}`,
      );
    }
    try {
      const response = await fetch(`${baseUrl}/health`, { signal: AbortSignal.timeout(1500) });
      if (response.ok) {
        const body = (await response.json()) as Record<string, unknown>;
        if (body['db'] === true && body['redis'] === true) {
          return body;
        }
        lastError = JSON.stringify(body);
      } else {
        lastError = `HTTP ${response.status}`;
      }
    } catch (error: unknown) {
      lastError = error instanceof Error ? error.message : String(error);
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Timed out waiting for ${baseUrl}/health (${lastError}):\n${proc.logs()}`);
}

export async function waitForNewWorkerHeartbeat(
  redis: Redis,
  busPrefix: string,
  knownKeys: ReadonlySet<string>,
  proc: ManagedProcess,
  timeoutMs = 15_000,
): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  const pattern = `${busPrefix}:worker:heartbeat:*`;
  while (Date.now() < deadline) {
    if (proc.child.exitCode !== null || proc.child.signalCode !== null) {
      throw new Error(
        `Worker exited early (${String(proc.child.exitCode)}/${String(proc.child.signalCode)}):\n${proc.logs()}`,
      );
    }
    const keys = await redis.keys(pattern);
    for (const key of keys) {
      if (knownKeys.has(key)) continue;
      const raw = await redis.get(key);
      if (!raw) continue;
      try {
        const parsed = JSON.parse(raw) as { draining?: boolean; redisConnected?: boolean };
        if (parsed.draining === false && parsed.redisConnected === true) return key;
      } catch {
        // Ignore malformed transient values.
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Timed out waiting for worker heartbeat on ${pattern}:\n${proc.logs()}`);
}

export interface WsRecorder {
  readonly socket: WebSocket;
  readonly frames: ServerFrame[];
  close(): Promise<void>;
}

export async function connectWs(baseUrl: string, token: string): Promise<WsRecorder> {
  const wsUrl = baseUrl.replace(/^http/, 'ws') + `/ws?token=${encodeURIComponent(token)}`;
  const socket = new WebSocket(wsUrl);
  const frames: ServerFrame[] = [];
  socket.on('message', (data) => {
    const text =
      typeof data === 'string'
        ? data
        : Buffer.isBuffer(data)
          ? data.toString('utf8')
          : Array.isArray(data)
            ? Buffer.concat(data).toString('utf8')
            : Buffer.from(data).toString('utf8');
    const parsed = ServerFrameSchema.safeParse(JSON.parse(text));
    if (parsed.success) frames.push(parsed.data);
  });
  await new Promise<void>((resolve, reject) => {
    socket.once('open', () => resolve());
    socket.once('error', reject);
  });
  return {
    socket,
    frames,
    close: () =>
      new Promise<void>((resolve) => {
        if (socket.readyState === WebSocket.CLOSED) {
          resolve();
          return;
        }
        socket.once('close', () => resolve());
        socket.close();
      }),
  };
}

export async function apiJson<T>(
  baseUrl: string,
  route: string,
  token: string,
  init: { readonly method?: string; readonly body?: unknown } = {},
): Promise<{ readonly status: number; readonly body: T }> {
  const response = await fetch(`${baseUrl}/api/v1${route}`, {
    method: init.method ?? 'GET',
    headers: {
      Authorization: `Bearer ${token}`,
      ...(init.body === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  });
  const text = await response.text();
  const body = (text ? JSON.parse(text) : undefined) as T;
  return { status: response.status, body };
}

export async function uploadPngAttachment(
  baseUrl: string,
  token: string,
  png: Buffer = PIXEL_PNG_BUFFER,
): Promise<{ readonly id: string; readonly storageKey: string }> {
  const form = new FormData();
  form.append('file', new Blob([new Uint8Array(png)], { type: 'image/png' }), 'click-crop.png');
  const response = await fetch(`${baseUrl}/api/v1/attachments`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
    body: form,
  });
  if (!response.ok) {
    throw new Error(`Attachment upload failed (${response.status}): ${await response.text()}`);
  }
  return (await response.json()) as { id: string; storageKey: string };
}

export async function submitRecordingCompile(
  baseUrl: string,
  prisma: PrismaService,
  token: string,
  botId: string,
  options: { readonly intent: string; readonly screenshotKey?: string | null },
): Promise<string> {
  const started = await apiJson<{ recordingId: string }>(
    baseUrl,
    `/bots/${botId}/recordings`,
    token,
    { method: 'POST', body: { intent: options.intent } },
  );
  if (started.status !== 201) {
    throw new Error(
      `POST /bots/${botId}/recordings failed (${started.status}): ${JSON.stringify(started.body)}`,
    );
  }
  const { recordingId } = started.body;
  const screenshotKey = options.screenshotKey ?? null;
  await prisma.recordingEvent.create({
    data: {
      recordingId,
      tsOffsetMs: 10,
      layer: 'X11',
      type: 'pointer',
      payload: {
        x: 640,
        y: 400,
        buttonMask: 1,
        ...(screenshotKey ? { cropX: 540, cropY: 300 } : {}),
      },
      screenshotKey,
    },
  });
  const stopped = await apiJson<{ id: string; state: string }>(
    baseUrl,
    `/recordings/${recordingId}/stop`,
    token,
    { method: 'POST' },
  );
  if (stopped.status !== 200 || stopped.body.state !== 'COMPILING') {
    throw new Error(
      `POST /recordings/${recordingId}/stop failed (${stopped.status}): ${JSON.stringify(stopped.body)}`,
    );
  }
  return recordingId;
}

export async function cleanupRedisPrefix(redis: Redis, prefix: string): Promise<void> {
  let cursor = '0';
  do {
    const [next, keys] = await redis.scan(cursor, 'MATCH', `${prefix}:*`, 'COUNT', 200);
    cursor = next;
    if (keys.length > 0) await redis.del(...keys);
  } while (cursor !== '0');
}
