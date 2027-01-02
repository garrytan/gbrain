/**
 * The 1Password connection for the dashboard and apps: /admin/api/v1/onepassword. Only the signed-in owner gets in, and
 * nothing that is answered, logged or recorded has the token or a key in it. Made-up keys; no 1Password is called.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test as bunTest } from 'bun:test';
import cookieParser from 'cookie-parser';
import express from 'express';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo, Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { executeCreds } from '../src/commands/creds.ts';
import { createRequireAdmin } from '../src/commands/serve-http-admin-api.ts';
import { createAdminLimiters } from '../src/commands/serve-http-admin-limits.ts';
import { mountAdminConnections } from '../src/commands/serve-http-connections.ts';
import type { OnePasswordRun } from '../src/commands/serve-http-onepassword.ts';
import { FileVaultBackend } from '../src/core/creds/vault.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { FakeOnePassword, TOKEN } from './helpers/fake-onepassword.ts';
import { ACCESS_TOKEN, FakeConnect } from './helpers/fake-onepassword-connect.ts';
import { withEnv } from './helpers/with-env.ts';

const K1 = 'fake-key-one-1111111111', K2 = 'fake-key-two-2222222222';
const SESSION = 'a'.repeat(64), COOKIE = `gbrain_admin=${SESSION}`;
let engine: PGLiteEngine, home: string, server: Server, base: string, logs: string[], said: string, fake: FakeOnePassword, connect: FakeConnect, vault: FileVaultBackend, commands: string[][];

/** The real command, in this process, against the vault in memory. */
const inProcess: OnePasswordRun = async (args, input) => {
  commands.push(args);
  let out = '';
  await executeCreds(['1password', ...args, '--json'], {
    vault, env: {}, stdinIsTTY: input === null, readStdin: async () => ({ ok: true, text: input ?? '', raw: Buffer.from(input ?? '') }), now: () => new Date(fake.now), logDir: join(home, 'logs'),
    onepassword: { connect: connect.connect, check: async () => 'accepted' }, stdout: part => { out += part; }, stderr: () => {},
  });
  return JSON.parse(out) as Record<string, unknown>;
};
async function open(run: OnePasswordRun | undefined): Promise<void> {
  const app = express();
  app.use(cookieParser());
  await new Promise<void>(resolve => { server = app.listen(0, '127.0.0.1', () => resolve()); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  mountAdminConnections(app, {
    engine, issuerUrl: new URL(base), requireAdmin: createRequireAdmin(new Map([[SESSION, Date.now() + 3_600_000]])), adminLimits: createAdminLimiters(), usageGbrainHome: home,
  } as unknown as Parameters<typeof mountAdminConnections>[1], { gbrainHome: home, vault, env: {}, log: line => { logs.push(line); }, probeSecret: async () => ({ ok: true }), runOnePassword: run });
}
beforeAll(async () => { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); });
afterAll(async () => { await engine.disconnect(); });
beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), 'serve-onepassword-'));
  logs = []; said = ''; commands = []; fake = new FakeOnePassword(); fake.now = Date.now(); connect = new FakeConnect(fake);
  vault = new FileVaultBackend(join(home, '.gbrain', 'credentials.json'));
  await engine.executeRaw('DELETE FROM mcp_request_log');
});
afterEach(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()));
  await connect.stop();
  const all = said + logs.join('\n') + JSON.stringify(await engine.executeRaw('SELECT * FROM mcp_request_log'));
  for (const secret of [TOKEN, ACCESS_TOKEN, K1, K2]) { expect(all).not.toContain(secret); expect(commands.flat()).not.toContain(secret); }
  rmSync(home, { recursive: true, force: true });
});
const test = (name: string, run: () => Promise<void>, { child = false, env = {} as Record<string, string>, ms = 15_000 } = {}) =>
  bunTest(name, () => withEnv({ HOME: home, GBRAIN_HOME: home, ...env }, async () => { await open(child ? undefined : inProcess); await run(); }), ms);

type Answer = { status: number; body: Record<string, any> };
const answered = async (res: Response): Promise<Answer> => { const text = await res.text(); said += text; return { status: res.status, body: JSON.parse(text) }; };
const get = async (path = 'onepassword'): Promise<Answer> => answered(await fetch(`${base}/admin/api/v1/${path}`, { headers: { cookie: COOKIE } }));
const post = async (path: string, body: unknown = {}, headers: Record<string, string> = {}, at = 'onepassword/'): Promise<Answer> =>
  answered(await fetch(`${base}/admin/api/v1/${at}${path}`, { method: 'POST', headers: { cookie: COOKIE, origin: base, 'content-type': 'application/json', 'x-gbrain-csrf': (await get()).body.csrf_token, ...headers }, body: JSON.stringify(body) }));
const rows = async () => (await engine.executeRaw<{ params: { action: string; saved_key: string } }>('SELECT params FROM mcp_request_log ORDER BY id')).map(row => `${row.params.action} ${row.params.saved_key}`);

describe('the calls for a screen', () => {
  test('the owner\'s own Connect server: its address and token, the status names it, and a wrong or missing address saves nothing', async () => {
    fake.add('OpenAI key', 'gbrain/openai', K1);
    expect((await get()).body).toMatchObject({ connected: false, via: null });
    for (const server of ['', '   ', '--json', 7, 'connect.example', 'ftp://127.0.0.1', `http://${ACCESS_TOKEN}@127.0.0.1`]) {
      const refused = await post('connect', { token: ACCESS_TOKEN, server });
      expect([server, refused.status, refused.body.code]).toEqual([server, 400, 'creds_input_invalid']);
    }
    expect((await post('connect', { token: ACCESS_TOKEN })).body).toMatchObject({ code: 'onepassword_token_invalid' });
    expect((await post('connect', { token: `${ACCESS_TOKEN}x`, server: connect.address })).body).toMatchObject({ code: 'onepassword_token_invalid' });
    const down = await post('connect', { token: ACCESS_TOKEN, server: 'http://127.0.0.1:1' });
    expect([down.status, down.body.code]).toEqual([503, 'onepassword_unreachable']);
    expect((await get()).body).toMatchObject({ connected: false, via: null });

    expect((await post('connect', { token: ACCESS_TOKEN, server: `${connect.address}/` })).body).toMatchObject({ status: 'connected', vault: { name: 'GBrain' } });
    expect((await post('sync')).body.items).toMatchObject([{ id: 'openai:default', state: 'new' }]);
    expect((await vault.get('openai:default'))?.secret.token).toBe(K1);
    expect((await get()).body).toMatchObject({ connected: true, via: { kind: 'connect', server: connect.address, from_env: false }, requests: { paused: false, last_24_hours: 0 } });
    expect(fake.calls).toEqual([]);
  });
  test('connect, preview, sync, restore and disconnect', async () => {
    const item = fake.add('OpenAI key', 'gbrain/openai', K1);
    expect((await get()).body).toMatchObject({ connected: false, encryption: { on: false }, csrf_token: expect.any(String) });
    expect((await get('capabilities')).body).toMatchObject({ features: { onepassword: true } });
    const done = await post('connect', { token: ` ${TOKEN}\n` });
    expect([done.status, done.body]).toMatchObject([200, { status: 'connected', vault: { name: 'GBrain' }, items: [{ id: 'openai:default', state: 'new' }] }]);
    expect(done.body.ok).toBeUndefined();
    expect((await post('test')).body).toMatchObject({ status: 'works' });
    expect((await post('preview')).body).toMatchObject({ status: 'preview', counts: { new: 1 } });
    expect((await post('sync')).body).toMatchObject({ status: 'synced', schedule: { on: true }, items: [{ id: 'openai:default', state: 'new' }] });
    expect((await vault.get('openai:default'))?.secret.token).toBe(K1);

    fake.drop(item);
    const empty = await post('sync');
    expect([empty.status, empty.body]).toMatchObject([409, { code: 'onepassword_vault_empty', message: expect.any(String), what_helps: expect.stringContaining('confirm') }]);
    expect((await get()).body.last_error).toMatchObject({ code: 'onepassword_vault_empty', what_helps: empty.body.what_helps });
    expect((await post('sync', { vault_is_empty: true })).body.withdrawn).toMatchObject([{ id: 'openai:default' }]);
    expect((await post('restore', { id: 'openai:default' })).body).toMatchObject({ status: 'restored', id: 'openai:default' });
    expect((await vault.get('openai:default'))?.secret.token).toBe(K1);
    expect((await post('disconnect')).body).toMatchObject({ status: 'disconnected' });
    expect((await get()).body.connected).toBe(false);
    expect(await rows()).toEqual(['connect_1password onepassword-sync:default', 'sync_1password onepassword-sync:default', 'sync_1password onepassword-sync:default', 'restore openai:default', 'disconnect_1password onepassword-sync:default']);
  });

  test('send: the list, the owner\'s pick, which side counts, and the end of it', async () => {
    const save = (token: string) => vault.put({ id: 'openai:default', provider: 'openai', kind: 'api_key', client_ref: 'byo', secret: { token }, meta: { account: 'default', connected_at: '2027-01-01T00:00:00.000Z' } });
    await save(K1); await post('connect', { token: TOKEN }); await post('sync');
    expect((await post('send')).body).toMatchObject({ status: 'can_send', keys: [{ id: 'openai:default', picked: false }] });
    expect(fake.items).toEqual([]);
    for (const body of [{ ids: [] }, { ids: 'openai:default' }, { ids: ['--stop'] }, { ids: ['openai:default', '--json'] }, { ids: ['nothing:here'] }, { ids: ['openai:default'], stop: ['openai:default'] }, { stop: ['openai:default'] }]) expect([body, (await post('send', body)).status]).toEqual([body, 400]);
    expect((await post('send', { ids: ['openai:default'] })).body).toMatchObject({ status: 'synced', send: { keys: ['openai:default'], can_write: true }, items: [{ state: 'sent' }] });
    fake.now += 3_600_000; fake.edit(fake.items[0]!, { value: 'fake-key-three-3333333' }); await save(K2);
    expect((await post('sync')).body.items).toMatchObject([{ state: 'conflict', reason: 'differ' }]);
    for (const body of [{}, { id: 'openai:default' }, { id: 'openai:default', from: 'both' }, { id: '--from', from: 'gbrain' }]) expect([body, (await post('keep', body)).status]).toEqual([body, 400]);
    expect((await post('keep', { id: 'openai:default', from: 'gbrain' })).body.items).toMatchObject([{ state: 'sent' }]);
    expect(fake.items[0]!.fields[0]!.value).toBe(K2);
    expect((await post('send', { stop: ['openai:default'] })).body).toMatchObject({ status: 'stopped', send: { keys: [] } });
    expect((await rows()).filter(row => row.endsWith('openai:default'))).toEqual(['send_to_1password openai:default', 'keep_gbrain_key openai:default', 'stop_sending_to_1password openai:default']);
  });

  test('errors say what happened and what helps on a screen', async () => {
    const wrong = async (path: string, body: unknown, status: number, code: string) => {
      const res = await post(path, body);
      expect([path, res.status, res.body.code]).toEqual([path, status, code]);
      expect(Object.keys(res.body)).toEqual(expect.arrayContaining(['message', 'what_helps', 'doc_url', 'correlation_id']));
      return res.body;
    };
    await wrong('preview', {}, 409, 'onepassword_not_connected');
    await wrong('connect', {}, 400, 'creds_input_invalid');
    await wrong('connect', { token: TOKEN, vault: '--json' }, 400, 'creds_input_invalid');
    await wrong('connect', { token: K1 }, 400, 'onepassword_token_invalid');
    await wrong('connect', { token: `${TOKEN}x` }, 400, 'onepassword_token_invalid');
    await wrong('restore', {}, 400, 'creds_input_invalid');
    await wrong('restore', { id: 'openai:default' }, 404, 'onepassword_cannot_restore');
    fake.vaults.push({ id: 'vault-2', name: 'Team', items: [] });
    expect((await wrong('connect', { token: TOKEN }, 409, 'onepassword_vault_choice')).vaults).toEqual([{ id: 'vault-1', name: 'GBrain' }, { id: 'vault-2', name: 'Team' }]);
    await post('connect', { token: TOKEN, vault: 'Team' });
    await wrong('connect', { token: TOKEN, vault: 'GBrain' }, 409, 'onepassword_vault_other');
    await wrong('connect', { token: TOKEN, vault: 'GBrain', move: 'yes' }, 400, 'creds_input_invalid');
    expect((await post('connect', { token: TOKEN, vault: 'GBrain', move: true })).body).toMatchObject({ status: 'connected', moved: true, vault: { id: 'vault-1' } });
    expect((await get()).body.requests).toMatchObject({ last_24_hours: expect.any(Number), left_in_account: null, paused: false });
    fake.fails = new Error('rate limit exceeded');
    await wrong('sync', {}, 429, 'onepassword_rate_limited');
    fake.fails = new Error('fetch failed');
    await wrong('test', {}, 503, 'onepassword_unreachable');
  });
});

describe('who gets in', () => {
  const PATHS = ['connect', 'test', 'preview', 'sync', 'restore', 'send', 'keep', 'disconnect'];
  test('nobody without the owner\'s session, and no change without its CSRF token', async () => {
    await post('connect', { token: TOKEN });
    const before = JSON.stringify(await vault.all());
    commands = [];
    for (const headers of [{}, { cookie: 'gbrain_admin=wrong' }, { authorization: `Bearer ${SESSION}` }] as Record<string, string>[]) {
      expect((await fetch(`${base}/admin/api/v1/onepassword`, { headers })).status).toBe(401);
      for (const path of PATHS) expect([path, (await fetch(`${base}/admin/api/v1/onepassword/${path}`, { method: 'POST', headers: { 'content-type': 'application/json', origin: base, ...headers }, body: '{}' })).status]).toEqual([path, 401]);
    }
    for (const path of PATHS) for (const headers of [{ 'x-gbrain-csrf': 'wrong' }, { origin: 'https://evil.example' }] as Record<string, string>[]) expect([path, (await post(path, {}, headers)).status]).toEqual([path, 403]);
    expect(commands).toEqual([]);
    expect(JSON.stringify(await vault.all())).toBe(before);
  });

  test('the token can\'t be shown, and isn\'t among the saved keys; a synced key is', async () => {
    fake.add('OpenAI key', 'gbrain/openai', K1);
    await post('connect', { token: TOKEN });
    await post('sync');
    const listed = (await get('connections')).body.connections.map((c: { credential_id: string }) => c.credential_id);
    expect(listed).toEqual(['openai:default']);
    expect((await post('show', {}, {}, 'connections/onepassword-sync:default/')).status).toBe(404);

    // Replaced on the Credentials page, it is the owner's own from then on.
    const saved = await post('secret', { secret: K2, expected_generation: (await vault.get('openai:default'))!.meta.grant_generation, replace: true }, {}, 'connections/openai:default/');
    expect(saved.status).toBe(200);
    expect((await post('sync')).body.items).toMatchObject([{ id: 'openai:default', state: 'conflict' }]);
    expect((await vault.get('openai:default'))?.secret.token).toBe(K2);
  });
});

/** A stand-in gbrain that writes down what it was given: the token must be on stdin, and never in the arguments. */
const WRAPPER = join(mkdtempSync(join(tmpdir(), 'serve-onepassword-cli-')), 'gbrain');
afterAll(() => rmSync(join(WRAPPER, '..'), { recursive: true, force: true }));
describe('the command as a process of its own', () => {
  const env = { GBRAIN_JOB_CHILD_CLI: WRAPPER };
  const program = (text: string) => { writeFileSync(WRAPPER, `#!/bin/sh\n${text}\n`); chmodSync(WRAPPER, 0o755); };
  test('gets the token on stdin, and its answer comes back', async () => {
    program(`echo "$@" > "${join(home, 'args')}"; cat > "${join(home, 'stdin')}"; echo noise >&2; echo '{"ok":true,"status":"connected"}'`);
    expect((await post('connect', { token: TOKEN, vault: 'Team' })).body).toMatchObject({ status: 'connected' });
    expect(readFileSync(join(home, 'args'), 'utf8')).toBe('creds 1password connect --stdin --vault Team --json\n');
    expect(readFileSync(join(home, 'stdin'), 'utf8')).toBe(TOKEN);
  }, { child: true, env });
  test('one that breaks is an error without its output', async () => {
    program(`cat; echo "crashed"; exit 1`);
    const res = await post('connect', { token: TOKEN });
    expect([res.status, res.body.code]).toEqual([500, 'creds_internal']);
    expect(await rows()).toEqual([]);
  }, { child: true, env });
  test('the real one runs', async () => {
    program(`exec "${process.execPath}" "${join(import.meta.dir, '..', 'src', 'cli.ts')}" "$@"`);
    expect((await post('preview')).body).toMatchObject({ code: 'onepassword_not_connected' });
    expect((await post('connect', { token: 'not-a-token' })).body).toMatchObject({ code: 'onepassword_token_invalid' });
    expect(existsSync(vault.path)).toBe(false);
  }, { child: true, env, ms: 60_000 });
});
