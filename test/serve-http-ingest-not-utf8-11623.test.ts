/**
 * #11623: `POST /ingest` refuses a body that is not UTF-8 instead of storing U+FFFD for its letters.
 * Fails when: such a body is accepted or leaves a job behind, the answer does not say why, or UTF-8 text is refused or changed.
 * PGLite, real Express route via mountWebhooks; the check runs before any database work.
 */
import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';
import express from 'express';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mountWebhooks } from '../src/commands/serve-http-webhooks.ts';
import type { ServeHttpContext } from '../src/commands/serve-http.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';

const TEXT = 'Café Müller owes 40 euros';
let engine: PGLiteEngine, server: Server, base: string;
beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  const app = express(), pass: express.RequestHandler = (_req, _res, next) => next();
  mountWebhooks(app, { engine, resourceMetadataUrl: 'http://127.0.0.1/.well-known/oauth-protected-resource', ingestRateLimiter: pass, githubWebhookLimiter: pass, broadcastEvent: () => {},
    resourceVerifier: { verifyAccessToken: async (token: string) => ({ token, clientId: 'example-client', clientName: 'example-client', scopes: ['read', 'write'], sourceId: 'default', expiresAt: Math.floor(Date.now() / 1000) + 3600 }) },
  } as unknown as ServeHttpContext);
  server = await new Promise<Server>(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}, 60_000);
afterAll(async () => {
  await new Promise<void>(resolve => server?.close(() => resolve()));
  await engine?.disconnect();
}, 60_000);
beforeEach(async () => { await engine.executeRaw('DELETE FROM minion_jobs'); });

const post = (body: Buffer, type: string) => fetch(`${base}/ingest`, { method: 'POST', headers: { authorization: 'Bearer test-only', 'content-type': type }, body: new Uint8Array(body) });
const stored = async () => (await engine.executeRaw<{ data: unknown }>("SELECT data FROM minion_jobs WHERE name='ingest_capture'")).map(row => JSON.stringify(typeof row.data === 'string' ? JSON.parse(row.data) : row.data));

for (const [name, body, type] of [
  ['Latin-1 text that names its charset', Buffer.from(TEXT, 'latin1'), 'text/plain; charset=iso-8859-1'],
  ['Latin-1 text that names none', Buffer.from(TEXT, 'latin1'), 'text/markdown'],
  ['UTF-16 text', Buffer.from(`\uFEFF${TEXT}`, 'utf16le'), 'text/plain; charset=utf-16'],
  ['JSON with a Latin-1 value', Buffer.from(JSON.stringify({ note: TEXT }), 'latin1'), 'application/json'],
] as const) test(`${name} is refused and nothing is saved`, async () => {
  const res = await post(body, type);
  expect(res.status).toBe(400);
  expect(await res.json()).toMatchObject({ error: 'body_not_utf8', message: expect.stringContaining('not UTF-8 text, so nothing was saved') });
  expect(await stored()).toEqual([]);
});

test('UTF-8 text is accepted with its letters, whatever charset the request names', async () => {
  for (const [i, type] of ['text/plain', 'text/plain; charset=utf-8', 'text/plain; charset=iso-8859-1'].entries()) expect((await post(Buffer.from(`${TEXT} ${i}`), type)).status).toBe(202);
  expect((await stored()).filter(data => data.includes(TEXT))).toHaveLength(3);
});
