/**
 * What the dashboard's connections API says and does with the sign-ins of Slack, ChatGPT, Claude, Fireflies and iMessage
 * once encryption is on: `saved_key_encrypted`, several accounts, and a test that proves the encrypted copy.
 * Made-up keys, throwaway homes; no provider is called.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test as bunTest } from 'bun:test';
import cookieParser from 'cookie-parser';
import express from 'express';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import type { AddressInfo, Server } from 'node:net';
import { join } from 'node:path';
import { createRequireAdmin } from '../src/commands/serve-http-admin-api.ts';
import { createAdminLimiters } from '../src/commands/serve-http-admin-limits.ts';
import { mountAdminConnections } from '../src/commands/serve-http-connections.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { cleanMachines, machine, piped, type Machine } from './helpers/custody-home.ts';
import { withEnv } from './helpers/with-env.ts';

const SESSION = 'b'.repeat(64), COOKIE = `gbrain_admin=${SESSION}`;
const OLD = 'fake-chatgpt-cookie-000000000000', NEW = 'fake-chatgpt-cookie-111111111111', OWN = 'fake-slack-own-222222222222';
let engine: PGLiteEngine, m: Machine, server: Server, base: string, works: boolean, env: Record<string, string>;

beforeAll(async () => { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); });
afterAll(async () => { await engine.disconnect(); });
beforeEach(() => { m = machine(); works = true; env = {}; });
afterEach(async () => { await new Promise<void>(resolve => server.close(() => resolve())); cleanMachines(); });

/** The server answers in this process, so it needs the throwaway home for the whole test. */
const test = (name: string, run: () => Promise<void>) => bunTest(name, () => withEnv(m.env, async () => {
  const app = express();
  app.use(cookieParser());
  await new Promise<void>(resolve => { server = app.listen(0, '127.0.0.1', () => resolve()); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  mountAdminConnections(app, {
    engine, issuerUrl: new URL(base), requireAdmin: createRequireAdmin(new Map([[SESSION, Date.now() + 3_600_000]])), adminLimits: createAdminLimiters(), usageGbrainHome: m.home,
  } as unknown as Parameters<typeof mountAdminConnections>[1], { gbrainHome: m.home, env, log: () => {}, probeSecret: async () => ({ ok: works }), probeConnection: async () => ({ ok: works }), backupTarget: async () => null });
  await run();
}));

const list = async (): Promise<Record<string, any>> => (await fetch(`${base}/admin/api/v1/connections`, { headers: { cookie: COOKIE } })).json() as Promise<Record<string, any>>;
const post = async (path: string, body: unknown = {}, token?: string) => {
  const res = await fetch(`${base}/admin/api/v1/connections/${path}`, { method: 'POST', headers: { cookie: COOKIE, origin: base, 'content-type': 'application/json', 'x-gbrain-csrf': token ?? (await list()).csrf_token, 'idempotency-key': crypto.randomUUID() }, body: JSON.stringify(body) });
  const text = await res.text();
  for (const value of [OLD, NEW, OWN]) expect(text).not.toContain(value);
  return { status: res.status, body: JSON.parse(text) };
};
const encrypted = async () => Object.fromEntries((await list()).providers.map((row: any) => [row.provider, row.saved_key_encrypted]));
const plain = (provider: string) => join(m.gbrain, 'connectors', `${provider}.json`);
const holding = (value: string): string[] => readdirSync(m.gbrain, { recursive: true, encoding: 'utf8' }).filter(name => { const path = join(m.gbrain, name); return statSync(path).isFile() && readFileSync(path).includes(value); });
async function confirm(): Promise<void> {
  const { key, keyFile } = await m.init();
  rmSync(keyFile);
  expect((await m.run(['recovery', 'confirm', '--recovery-key-stdin'], piped(key))).json).toMatchObject({ confirmed: true });
}

test('a Perplexity sign-in is saved only once it will be encrypted, and its owner reads first what it means', async () => {
  const perplexity = async () => ((await (await fetch(`${base}/admin/api/v1/conversations`, { headers: { cookie: COOKIE } })).json()) as { services: Array<Record<string, unknown>> }).services.find(s => s.provider === 'perplexity');
  expect(await perplexity()).toMatchObject({ sign_in: 'none', needs_encryption: true, saved_key_encrypted: false, notice: expect.stringContaining('terms') });
  for (const body of [{ secret: NEW, kind: 'browser_session' }, { secret: NEW, kind: 'browser_session', save_mode: 'save_unverified' }]) {
    const refused = await post('perplexity:default/secret', body);
    expect(refused.status).toBe(400);
  }
  expect((await post('perplexity:default/secret', { secret: NEW, kind: 'browser_session' })).body.detail).toContain('Nothing was saved');
  expect(existsSync(m.gbrain) ? holding(NEW) : []).toEqual([]);
  await confirm();
  expect((await post('perplexity:default/secret', { secret: NEW, kind: 'browser_session' })).status).toBe(200);
  expect(holding(NEW)).toEqual([]);
  expect(await perplexity()).toMatchObject({ sign_in: 'saved', saved_key_encrypted: true });
});

describe('saved_key_encrypted', () => {
  test('is false for every provider without encryption, and true once what is saved will be encrypted', async () => {
    expect(new Set(Object.values(await encrypted()))).toEqual(new Set([false]));
    await confirm();
    expect(new Set(Object.values(await encrypted()))).toEqual(new Set([true]));
    expect((await post('chatgpt:default/secret', { secret: NEW, kind: 'browser_session' })).status).toBe(200);
    expect((await encrypted()).chatgpt).toBe(true);
    expect(holding(NEW)).toEqual([]);
    expect((await list()).connections.map((row: any) => [row.credential_id, row.store])).toEqual([['chatgpt:default', 'connector']]);
  });

  test('stays false for a service while a readable copy of its sign-in exists, and a test that works removes it', async () => {
    await confirm();
    mkdirSync(join(m.gbrain, 'connectors'), { recursive: true });
    writeFileSync(plain('chatgpt'), JSON.stringify({ provider: 'chatgpt', strategy: 'browser-session', cookie: OLD, savedAt: '2026-01-01T00:00:00.000Z' }));
    expect(await encrypted()).toMatchObject({ chatgpt: false, claude: true, slack: true, openai: true });
    works = false;
    expect((await post('chatgpt:default/test')).status).not.toBe(200);
    expect(existsSync(plain('chatgpt'))).toBe(true);
    expect((await encrypted()).chatgpt).toBe(false);
    works = true;
    expect((await post('chatgpt:default/test')).body).toMatchObject({ ok: true, key_tested: 'saved', connection: { credential_id: 'chatgpt:default', store: 'connector', status: 'ready' } });
    expect(holding(OLD)).toEqual([]);
    expect((await encrypted()).chatgpt).toBe(true);
  });

  test('is false for a key that config.json holds as plain text', async () => {
    await confirm();
    writeFileSync(join(m.gbrain, 'config.json'), JSON.stringify({ engine: 'pglite', openai_api_key: 'fake-openai-in-config-33333333' }));
    expect(await encrypted()).toMatchObject({ openai: false, anthropic: true });
  });

  test('a plain key in config.json counts even while another key goes first', async () => {
    await confirm();
    writeFileSync(join(m.gbrain, 'config.json'), JSON.stringify({ engine: 'pglite', openai_api_key: 'fake-openai-in-config-33333333', google_api_key: 'fake-google-in-config-44444444' }));
    Object.assign(env, { OPENAI_API_KEY: 'fake-openai-in-environment-5555', GOOGLE_GENERATIVE_AI_API_KEY: 'fake-google-in-environment-6666' });
    expect(await encrypted()).toMatchObject({ openai: false, gemini: false, anthropic: true });
  });

  test('saving again replaces a readable sign-in at once', async () => {
    await confirm();
    mkdirSync(join(m.gbrain, 'connectors'), { recursive: true });
    writeFileSync(plain('chatgpt'), JSON.stringify({ provider: 'chatgpt', strategy: 'browser-session', cookie: OLD, savedAt: '2026-01-01T00:00:00.000Z', grantGeneration: 5 }));
    expect((await post('chatgpt:default/secret', { secret: NEW, kind: 'browser_session', expected_generation: 5 })).body).toMatchObject({ prior_secret_replaced: true, connection: { grant_generation: 6 } });
    expect([holding(OLD), holding(NEW)]).toEqual([[], []]);
  });
});

test('several accounts of one service are listed, tested and removed on their own', async () => {
  await confirm();
  expect((await post('slack:default/secret', { secret: OWN })).status).toBe(200);
  expect((await post('slack:t0123-u0456/secret', { secret: OWN })).body.connection).toMatchObject({ credential_id: 'slack:t0123-u0456', account: 't0123-u0456', store: 'connector' });
  const ids = async () => (await list()).connections.map((row: any) => row.credential_id);
  expect(await ids()).toEqual(['slack:default', 'slack:t0123-u0456']);
  expect((await post('slack:t0123-u0456/test')).body).toMatchObject({ ok: true, connection: { credential_id: 'slack:t0123-u0456' } });
  expect((await post('slack:default/revoke')).body).toMatchObject({ outcome: 'revoked' });
  expect(await ids()).toEqual(['slack:t0123-u0456']);
  expect((await list()).providers.find((row: any) => row.provider === 'slack')).toMatchObject({ saved_key: 'on', saved_key_encrypted: true });
});

test('without the key of this computer nothing is saved or deleted, and the recovery key opens the sign-ins again', async () => {
  const { key, keyFile } = await m.init();
  rmSync(keyFile);
  expect((await m.run(['recovery', 'confirm', '--recovery-key-stdin'], piped(key))).json).toMatchObject({ confirmed: true });
  expect((await post('slack:default/secret', { secret: OWN })).status).toBe(200);
  const { csrf_token } = await list();
  rmSync(m.keys, { recursive: true });
  const before = readFileSync(join(m.gbrain, 'credentials.json'), 'utf8');
  for (const [path, body] of [['chatgpt:default/secret', { secret: NEW, kind: 'browser_session' }], ['slack:default/secret', { secret: NEW }], ['slack:default/test', {}], ['slack:default/revoke', {}]] as const) {
    expect((await post(path, body, csrf_token)).body).toMatchObject({ code: 'VAULT_KEY_UNAVAILABLE', status: 503 });
  }
  expect([holding(NEW), holding(OWN)]).toEqual([[], []]);
  expect(readFileSync(join(m.gbrain, 'credentials.json'), 'utf8')).toBe(before);
  expect((await m.run(['machine-key', 'new', '--recovery-key-stdin'], piped(key))).json).toMatchObject({ ok: true });
  expect((await post('slack:default/test')).body).toMatchObject({ ok: true, connection: { credential_id: 'slack:default' } });
});
