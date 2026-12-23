import { createServer, request, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const DATABASE_URL = process.env['DATABASE_URL'];
const AUTH_BODY_MAX_BYTES = 100 * 1024;

/**
 * The auth routes answer people who have not signed in, and some of them read
 * the whole body before deciding whether to. The app's body parser bounds the
 * types it knows; a request can name any other type.
 */
describe.skipIf(!DATABASE_URL)('the body an auth route will read', () => {
  let server: Server;
  let port: number;

  beforeAll(async () => {
    // Imported here because the auth setup reads the environment as it loads.
    vi.stubEnv('CREWAID_EDITION', 'selfhosted');
    const { BetterAuthMiddleware } = await import('../src/auth/auth.middleware.js');
    const middleware = new BetterAuthMiddleware();
    server = createServer((req, res) => void middleware.use(req, res));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  /** Sends `chunks` pieces until answered, and says how much was sent by then. */
  function send(options: {
    contentType: string;
    body: Buffer;
    chunks?: number;
    length?: boolean;
  }): Promise<{ status: number; text: string; sent: number }> {
    const { contentType, body, chunks = 1 } = options;
    return new Promise((resolve, reject) => {
      let sent = 0;
      let answered = false;
      const req = request(
        {
          host: '127.0.0.1',
          port,
          method: 'POST',
          path: '/api/v1/auth/sign-in/email',
          headers: {
            'content-type': contentType,
            origin: 'http://localhost:3000',
            ...(options.length === true ? { 'content-length': body.length * chunks } : {}),
          },
        },
        (res: IncomingMessage) => {
          answered = true;
          let text = '';
          res.on('data', (chunk: Buffer) => (text += chunk.toString()));
          res.on('end', () => {
            req.destroy();
            resolve({ status: res.statusCode ?? 0, text, sent });
          });
        },
      );
      // The server hangs up on a body it refuses, which can reach us mid-write.
      req.on('error', (error) => (answered ? undefined : reject(error)));
      void (async () => {
        for (let n = 0; n < chunks && !answered; n += 1) {
          if (req.destroyed) return;
          const more = req.write(body);
          sent += body.length;
          if (!more) await new Promise((next) => (req.once('drain', next), setTimeout(next, 20)));
          else await new Promise((next) => setImmediate(next));
        }
        if (!answered) req.end();
      })();
    });
  }

  it.each(['text/plain', 'application/json', 'application/octet-stream'])(
    'refuses an endless %s body long before it has arrived',
    async (contentType) => {
      const answer = await send({ contentType, body: Buffer.alloc(64 * 1024, 32), chunks: 1024 });
      expect(answer.status).toBe(413);
      expect(answer.sent).toBeLessThan(16 * 1024 * 1024);
    },
  );

  it('refuses a body that says it is too large without reading it', async () => {
    const answer = await send({
      contentType: 'text/plain',
      body: Buffer.alloc(AUTH_BODY_MAX_BYTES + 1, 32),
      length: true,
    });
    expect(answer.status).toBe(413);
  });

  it('hands on a body within the limit, however it was sent', async () => {
    const body = Buffer.from(JSON.stringify({ email: 'not an address', password: 'x' }));
    for (const length of [true, false]) {
      const answer = await send({ contentType: 'application/json', body, length });
      expect(answer.status).toBe(400);
      expect(answer.text).toContain('INVALID_EMAIL');
    }
  });
});
