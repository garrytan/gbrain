/**
 * A read op whose HTTP client has hung up stops, and so does a think, which writes nothing for a remote caller; a
 * write does not.
 *
 * `gbrain serve --http` ran every tool call to completion whatever had become of its client: a `search` or `think`
 * abandoned after 400 ms still issued all of its 120-odd statements, so every client timeout on a loaded server left
 * its whole cost behind. The CLI socket already cancels a read whose client disconnects (request-signal.ts).
 *
 * The dispatcher is replaced by one that parks until the test lets it go, so each case is decided by ordering: the
 * client hangs up while the call is parked, and the assertions read the request signal the call runs under.
 *
 * Regression that fails it on the base branch: no request signal reaches dispatch, so nothing aborts.
 *
 * Serial: mock.module replaces the dispatcher.
 */
import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';
import type { Server } from 'node:http';
import express from 'express';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { requestSignal } from '../src/core/request-signal.ts';
import * as realDispatch from '../src/mcp/dispatch.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';

interface Parked {
  name: string;
  signal: AbortSignal | undefined;
  /** Lets the call go on; resolves with how a statement it then issues ended. */
  resume(): Promise<string>;
}
let engine: BrainEngine;
let parked: PromiseWithResolvers<Parked>;

type DispatchArgs = Parameters<typeof realDispatch.dispatchToolCall>;
const passthrough = { ...realDispatch };
mock.module('../src/mcp/dispatch.ts', () => ({
  ...passthrough,
  dispatchToolCall: async (...args: DispatchArgs) => {
    const gate = Promise.withResolvers<void>();
    const statement = Promise.withResolvers<string>();
    parked.resolve({ name: args[1], signal: requestSignal(), resume: () => { gate.resolve(); return statement.promise; } });
    await gate.promise;
    await engine.executeRaw('SELECT 1').then(() => statement.resolve('ran'), (e: Error) => statement.resolve(e.name));
    return { content: [{ type: 'text', text: '{}' }] };
  },
}));
const { buildServeHttpApp } = await import('../src/commands/serve-http.ts');

async function aborted(signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return true;
  return Promise.race([
    new Promise<boolean>(resolve => signal.addEventListener('abort', () => resolve(true), { once: true })),
    Bun.sleep(10_000).then(() => false),
  ]);
}

describe.each(testBackends())('POST /mcp client disconnect (%s)', backend => {
  let server: Server;
  let base = '';
  let token = '';
  let close: () => Promise<unknown>;

  beforeAll(async () => {
    if (backend === 'postgres') {
      ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!, 'instance', 4));
    } else {
      const pglite = new PGLiteEngine();
      await pglite.connect({});
      await pglite.initSchema();
      engine = pglite;
      close = () => pglite.disconnect();
    }
    await engine.setConfig('eval.capture', 'false');
    const app = express();
    server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('expected a TCP address');
    base = `http://127.0.0.1:${address.port}`;
    const { bootstrapToken } = await buildServeHttpApp(app, engine, { port: address.port, tokenTtl: 3600, enableDcr: false, publicUrl: base });
    const login = await fetch(`${base}/admin/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: bootstrapToken }) });
    const cookie = login.headers.get('set-cookie')!.split(';')[0]!;
    const reg = await fetch(`${base}/admin/api/register-client`, {
      method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: `client-disconnect-${backend}`, scopes: 'read write', grantTypes: ['client_credentials'] }),
    });
    const { clientId, clientSecret } = await reg.json() as { clientId: string; clientSecret: string };
    const minted = await fetch(`${base}/token`, {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'client_credentials', client_id: clientId, client_secret: clientSecret, scope: 'read write' }),
    });
    token = (await minted.json() as { access_token: string }).access_token;
  }, 120_000);

  afterAll(async () => {
    if (server) await new Promise<void>(resolve => { server.closeAllConnections?.(); server.close(() => resolve()); });
    await close?.();
  });

  function call(name: string, args: object, signal?: AbortSignal) {
    parked = Promise.withResolvers<Parked>();
    const answer = fetch(`${base}/mcp`, {
      method: 'POST', signal,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    }).then(r => r.text(), (e: Error) => e.name);
    return { answer, parked: parked.promise };
  }

  test('a read op is aborted when its client hangs up, and sends no further statement on Postgres', async () => {
    const client = new AbortController();
    const c = call('search', { query: 'synthetic' }, client.signal);
    const work = await c.parked;
    expect(work.name).toBe('search');
    expect(work.signal?.aborted).toBe(false);
    client.abort();
    expect(await c.answer).toBe('AbortError');
    expect(await aborted(work.signal!)).toBe(true);
    const statement = await work.resume();
    if (backend === 'postgres') expect(statement).toBe('AbortError');
  }, 30_000);

  test('a remote think, which writes nothing for a remote caller, is aborted when its client hangs up', async () => {
    const client = new AbortController();
    const c = call('think', { question: 'What is synthetic?' }, client.signal);
    const work = await c.parked;
    expect(work.name).toBe('think');
    expect(work.signal?.aborted).toBe(false);
    client.abort();
    expect(await c.answer).toBe('AbortError');
    expect(await aborted(work.signal!)).toBe(true);
  }, 30_000);

  test('a write op runs under no request signal, so a hang-up cannot cancel it', async () => {
    const client = new AbortController();
    const c = call('put_page', { slug: 'notes/synthetic', content: 'synthetic' }, client.signal);
    const work = await c.parked;
    expect(work.name).toBe('put_page');
    expect(work.signal).toBeUndefined();
    client.abort();
    expect(await c.answer).toBe('AbortError');
    expect(await work.resume()).toBe('ran');
  }, 30_000);

  test('a read op whose client waits for the answer is never aborted', async () => {
    const c = call('search', { query: 'synthetic' });
    const work = await c.parked;
    expect(await work.resume()).toBe('ran');
    expect(await c.answer).toContain('result');
    await Bun.sleep(200);
    expect(work.signal?.aborted).toBe(false);
  }, 30_000);
});
