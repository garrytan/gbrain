/**
 * Private key files on the dashboard and turning encryption on there: /admin/api/v1/key-files and /encryption.
 * The recovery key is given to the browser once and is never on this computer's disk, in a log or in an error.
 * Made-up keys, throwaway homes; no provider and no storage is called.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test as bunTest } from 'bun:test';
import cookieParser from 'cookie-parser';
import express from 'express';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import type { AddressInfo, Server } from 'node:net';
import { join } from 'node:path';
import { createRequireAdmin } from '../src/commands/serve-http-admin-api.ts';
import { createAdminLimiters } from '../src/commands/serve-http-admin-limits.ts';
import { sayWhenLocked } from '../src/commands/serve-http-key-files.ts';
import { mountAdminConnections } from '../src/commands/serve-http-connections.ts';
import { parseSealedVault } from '../src/core/creds/vault-seal.ts';
import { FileVaultBackend } from '../src/core/creds/vault.ts';
import type { StoreTarget } from '../src/core/custody/bundle.ts';
import { newIdentity } from '../src/core/custody/envelope.ts';
import { __setReadOnlyDiskForTest } from '../src/core/custody/key-file.ts';
import { isHolding } from '../src/core/custody/made.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { cleanMachines, machine, memoryStorage, piped, type Machine } from './helpers/custody-home.ts';
import { withEnv } from './helpers/with-env.ts';

const SAVED = 'fake-saved-provider-key-000000';
const SESSION = 'a'.repeat(64);
const COOKIE = `gbrain_admin=${SESSION}`;

let engine: PGLiteEngine;
let m: Machine;
let server: Server;
let base: string;
let logs: string[];
let storage: StoreTarget | null;

async function open(issuer?: string): Promise<void> {
  const app = express();
  app.use(cookieParser());
  await new Promise<void>(resolve => { server = app.listen(0, '127.0.0.1', () => resolve()); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  mountAdminConnections(app, {
    engine, issuerUrl: new URL(issuer ?? base), requireAdmin: createRequireAdmin(new Map([[SESSION, Date.now() + 3_600_000]])), adminLimits: createAdminLimiters(), usageGbrainHome: m.home,
  } as unknown as Parameters<typeof mountAdminConnections>[1], { gbrainHome: m.home, env: {}, log: line => { logs.push(line); }, probeSecret: async () => ({ ok: true }), backupTarget: async () => storage });
}
const close = () => new Promise<void>(resolve => server.close(() => resolve()));

beforeAll(async () => { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); });
afterAll(async () => { await engine.disconnect(); });
beforeEach(async () => {
  m = machine();
  logs = [];
  storage = null;
  await engine.executeRaw('DELETE FROM mcp_request_log');
});
afterEach(async () => { await close(); cleanMachines(); });

/** The server answers in this process, so it needs the throwaway home for the whole test. */
const test = (name: string, run: () => Promise<void>) => bunTest(name, () => withEnv(m.env, async () => { await open(); await run(); }));

type Answer = { status: number; body: Record<string, any>; text: string; headers: Headers };
const get = async (): Promise<Record<string, any>> => (await fetch(`${base}/admin/api/v1/key-files`, { headers: { cookie: COOKIE } })).json() as Promise<Record<string, any>>;
const post = async (path: string, body: unknown = {}, headers: Record<string, string> = {}): Promise<Answer> => {
  const res = await fetch(`${base}/admin/api/v1/${path}`, { method: 'POST', headers: { cookie: COOKIE, origin: base, 'content-type': 'application/json', 'x-gbrain-csrf': (await get()).csrf_token, ...headers }, body: JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, body: JSON.parse(text), text, headers: res.headers };
};
const rows = async () => (await engine.executeRaw<{ params: { action: string; saved_key: string } }>(`SELECT params FROM mcp_request_log ORDER BY id`)).map(row => `${row.params.action} ${row.params.saved_key}`);
const vaultFile = () => join(m.gbrain, 'credentials.json');
const vault = () => new FileVaultBackend(vaultFile());
const saveKey = () => vault().put({ id: 'router:default', provider: 'router', kind: 'api_key', client_ref: 'byo', secret: { token: SAVED }, meta: { connected_at: '2026-01-01T00:00:00.000Z' } });
const holding = (value: string | Buffer): string[] => readdirSync(m.root, { recursive: true, encoding: 'utf8' }).filter(name => { const path = join(m.root, name); return statSync(path).isFile() && readFileSync(path).includes(value); });
async function setUp(): Promise<string> {
  const made = await post('encryption/new-recovery-key');
  expect(made.status).toBe(200);
  const done = await post('encryption/confirm', { recovery_key: made.body.recovery_key, recovery_id: made.body.recovery_id });
  expect([done.status, done.body.confirmed]).toEqual([200, true]);
  return made.body.recovery_key;
}
function sshKey(): Buffer {
  mkdirSync(join(m.root, 'ssh'));
  execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'made-up', '-f', join(m.root, 'ssh', 'id')]);
  const bytes = readFileSync(join(m.root, 'ssh', 'id'));
  rmSync(join(m.root, 'ssh'), { recursive: true });
  return bytes;
}

describe('a machine key that the host keeps', () => {
  const hostKey = async (path: string, mode = 0o600): Promise<string> => { const identity = await newIdentity(); writeFileSync(path, `${identity}\n`, { mode }); return identity; };
  const place = () => join(m.root, 'secrets', 'gbrain-machine-key');
  const turnOn = async (more: Record<string, unknown> = {}) => {
    const made = await post('encryption/new-recovery-key');
    return { key: made.body.recovery_key as string, done: await post('encryption/confirm', { recovery_key: made.body.recovery_key, recovery_id: made.body.recovery_id, machine_key_path: place(), machine_key_exists: true, ...more }) };
  };
  const token = async () => (await vault().get('router:default'))?.secret;
  beforeEach(() => { mkdirSync(join(m.root, 'secrets'), { mode: 0o700 }); });
  afterEach(() => { __setReadOnlyDiskForTest(null); });

  test('is used as it is, and a copy of the gbrain folder holds nothing that opens the saved keys', async () => {
    await saveKey();
    const key = await hostKey(place());
    const { done } = await turnOn();
    expect([done.status, done.body.encryption]).toMatchObject([200, { state: 'on', keys_encrypted: true }]);
    expect(readFileSync(place(), 'utf8')).toBe(`${key}\n`);
    expect(m.state().machine_key.path).toBe(place());
    expect(holding(key)).toEqual([join('secrets', 'gbrain-machine-key')]);
    expect(holding(SAVED)).toEqual([]);
    expect(existsSync(m.keys)).toBe(false);
    expect(await token()).toMatchObject({ token: SAVED });
  });

  test('can be a link to a file that others could read, when its disk is read-only', async () => {
    await saveKey();
    mkdirSync(join(m.root, 'secrets', '..data'));
    await hostKey(join(m.root, 'secrets', '..data', 'gbrain-machine-key'), 0o644);
    symlinkSync(join('..data', 'gbrain-machine-key'), place());
    expect((await turnOn()).done.status).toBe(409);
    expect((await get()).encryption.state).toBe('off');
    __setReadOnlyDiskForTest(path => path.startsWith(join(m.root, 'secrets')));
    expect((await turnOn()).done.body.encryption).toMatchObject({ state: 'on', keys_encrypted: true });
    expect(m.state().machine_key.path).toBe(place());
    expect(await token()).toMatchObject({ token: SAVED });
  });

  test('has to be there first, and is never made up in its place', async () => {
    await saveKey();
    const early = await post('encryption/new-recovery-key', { machine_key_path: place(), machine_key_exists: true });
    expect([early.status, early.body.recovery_key]).toEqual([400, undefined]);
    const { done } = await turnOn();
    expect(done.status).toBe(400);
    expect(done.body.message).toContain('no key file at');
    expect([existsSync(place()), existsSync(m.custody), (await get()).encryption.state]).toEqual([false, false, 'off']);
  });

  test('can not be the recovery key or something else', async () => {
    const made = await post('encryption/new-recovery-key');
    for (const text of [`${made.body.recovery_key}\n`, 'not a key\n']) {
      writeFileSync(place(), text, { mode: 0o600 });
      const done = await post('encryption/confirm', { recovery_key: made.body.recovery_key, recovery_id: made.body.recovery_id, machine_key_path: place() });
      expect([400, 409]).toContain(done.status);
      expect(done.text).not.toContain(made.body.recovery_key);
      expect([existsSync(m.custody), readFileSync(place(), 'utf8')]).toEqual([false, text]);
    }
  });

  test('that is missing or another one is said, changes nothing, and the recovery key opens everything again', async () => {
    await saveKey();
    const old = await hostKey(place()), { key } = await turnOn(), before = readFileSync(vaultFile());
    for (const now of ['gone', 'another'] as const) {
      rmSync(place());
      const other = now === 'another' ? await hostKey(place()) : null;
      const { encryption } = await get();
      expect(encryption.state).toBe('locked');
      expect(encryption.message).toContain(place());
      const lines: string[] = [];
      await sayWhenLocked(line => { lines.push(line); });
      expect(lines.join()).toContain('gbrain custody machine-key new');
      await expect(vault().put({ id: 'router:new', provider: 'router', kind: 'api_key', client_ref: 'byo', secret: { token: 'fake-new' }, meta: { connected_at: '2026-01-01T00:00:00.000Z' } })).rejects.toThrow();
      expect(readFileSync(vaultFile())).toEqual(before);
      const wrong = await post('encryption/new-recovery-key');
      expect(wrong.status).toBe(409);
      expect((await post('encryption/confirm', { recovery_key: await newIdentity() })).status).toBe(409);
      if (other === null) { writeFileSync(place(), `${old}\n`, { mode: 0o600 }); expect((await get()).encryption.state).toBe('on'); continue; }
      const done = await post('encryption/confirm', { recovery_key: key });
      expect([done.status, done.body.encryption.state]).toEqual([200, 'on']);
      expect([m.state().machine_key.path, readFileSync(place(), 'utf8')]).toEqual([place(), `${other}\n`]);
      expect(await token()).toMatchObject({ token: SAVED });
    }
    rmSync(place());
    const moved = await post('encryption/confirm', { recovery_key: key });
    expect(moved.body.notices.map((item: { code: string }) => item.code)).toContain('custody_machine_key_replaced');
    expect([moved.body.encryption.state, existsSync(place())]).toEqual(['on', false]);
    expect(await token()).toMatchObject({ token: SAVED });
  });

  test('is used by the commands for a new server too, and never offered for deletion', async () => {
    const { key } = await m.init();
    await m.run(['recovery', 'confirm', '--recovery-key-stdin'], piped(key));
    const made = await m.run(['machine-key', 'make', '--out', place()]), identity = readFileSync(place(), 'utf8').trim();
    expect([made.exit, statSync(place()).mode & 0o777, made.out.includes(identity)]).toEqual([0, 0o600, false]);
    expect((await m.run(['machine-key', 'make', '--out', place()])).exit).toBe(2);
    const moved = await m.run(['machine-key', 'new', '--recovery-key-stdin', '--machine-key', place()], piped(key));
    expect([moved.exit, moved.json.machine_key.path]).toEqual([0, place()]);
    expect((await m.run(['machine-key', 'new', '--recovery-key-stdin', '--machine-key', place()], piped(key))).exit).toBe(2);
    expect(readFileSync(place(), 'utf8')).toBe(`${identity}\n`);
    const fresh = await m.run(['init', '--start-over', '--use-existing', '--recovery-key-stdin', '--machine-key', place()], piped(key));
    expect([fresh.exit, fresh.json.machine_key.path]).toEqual([0, place()]);
    expect((await m.run(['doctor'])).out).not.toContain(place());
  });
});

describe('turning encryption on', () => {
  test('changes nothing until the shown key is pasted back, then encrypts the saved keys, and never keeps the recovery key', async () => {
    await saveKey();
    expect((await get()).encryption).toMatchObject({ state: 'off', keys_encrypted: false });
    const made = await post('encryption/new-recovery-key');
    expect(made.headers.get('cache-control')).toBe('no-store');
    const { recovery_key, recovery_id } = made.body;
    expect(recovery_key).toStartWith('AGE-SECRET-KEY-PQ-1');
    expect(existsSync(join(m.gbrain, 'custody'))).toBe(false);
    expect(existsSync(m.keys)).toBe(false);

    const other = (await post('encryption/new-recovery-key')).body.recovery_key;
    const wrong = await post('encryption/confirm', { recovery_key: other, recovery_id });
    expect([wrong.status, wrong.body.code]).toEqual([409, 'custody_recovery_mismatch']);
    const broken = await post('encryption/confirm', { recovery_key: recovery_key.slice(0, -4), recovery_id });
    expect([broken.status, broken.body.code]).toEqual([400, 'custody_input_invalid']);
    expect(existsSync(join(m.gbrain, 'custody'))).toBe(false);
    expect(parseSealedVault(readFileSync(vaultFile(), 'utf8'))).toBeNull();

    const done = await post('encryption/confirm', { recovery_key: `\n ${recovery_key} \n`, recovery_id });
    expect(done.body).toMatchObject({ confirmed: true, recovery_id, encryption: { state: 'on', keys_encrypted: true } });
    expect(parseSealedVault(readFileSync(vaultFile(), 'utf8'))).not.toBeNull();
    expect((await vault().get('router:default'))?.secret.token).toBe(SAVED);
    expect(await rows()).toEqual([`set_up_encryption recovery-key:${recovery_id}`]);
    const said = [wrong.text, broken.text, done.text, ...logs].join('\n') + JSON.stringify(await rows());
    for (const key of [recovery_key, other]) {
      expect(holding(key)).toEqual([]);
      expect(said).not.toContain(key.slice(20, 60));
    }
    expect((await post('encryption/new-recovery-key')).status).toBe(409);
    expect((await m.run(['recovery', 'confirm', '--recovery-key-stdin'], piped(recovery_key))).json).toMatchObject({ ok: true, confirmed: true });
  });

  test('finishes a set-up that was started at a terminal, once the key file there is gone', async () => {
    await saveKey();
    const { key, keyFile } = await m.init();
    expect((await get()).encryption).toMatchObject({ state: 'unconfirmed', recovery_key_files: [keyFile] });
    expect((await post('encryption/confirm', { recovery_key: key })).body).toMatchObject({ confirmed: false, encryption: { state: 'unconfirmed', keys_encrypted: false } });
    rmSync(keyFile);
    expect((await post('encryption/confirm', { recovery_key: key })).body).toMatchObject({ confirmed: true, encryption: { state: 'on', keys_encrypted: true } });
  });

  test('says which stored file is damaged instead of claiming that the key is confirmed', async () => {
    const { key, keyFile } = await m.init();
    await m.run(['put', 'note', '--type', 'secret_file', '--stdin'], piped('fake-file-content'));
    rmSync(keyFile);
    const stored = readdirSync(m.creds, { recursive: true, encoding: 'utf8' }).map(name => join(m.creds, name)).filter(path => path.endsWith('.age') && path.includes('note'));
    expect(stored).toHaveLength(1);
    const whole = readFileSync(stored[0]!);
    writeFileSync(stored[0]!, 'not an envelope');
    const res = await post('encryption/confirm', { recovery_key: key });
    expect(res.body).toMatchObject({ confirmed: false, encryption: { state: 'unconfirmed' } });
    expect(res.body.notices.map((notice: { message: string }) => notice.message).join(' ')).toContain('damaged: note.');
    writeFileSync(stored[0]!, whole);
    expect((await post('encryption/confirm', { recovery_key: key })).body).toMatchObject({ confirmed: true, encryption: { state: 'on' } });
  });

  test('tries restores for several requests at once while files are saved, and saves go on working afterwards', async () => {
    const recovery_key = await setUp();
    const kept = memoryStorage();
    storage = kept.target;
    expect((await post('key-files', { id: 'first', content_base64: Buffer.from('made-up-first').toString('base64') })).status).toBe(200);
    expect(kept.objects.size).toBeGreaterThan(0);
    const all = await Promise.all([1, 2, 3, 4].flatMap(n => [
      post('encryption/confirm', { recovery_key }),
      post('key-files', { id: `during-${n}`, content_base64: Buffer.from(`made-up-${n}`).toString('base64') }),
    ]));
    expect(all.map(answer => [answer.status, answer.body.code ?? null])).toEqual(all.map(() => [200, null]));
    expect(isHolding()).toBe(false);
    expect((await post('key-files', { id: 'after', content_base64: Buffer.from('made-up-after').toString('base64') })).status).toBe(200);
    expect((await get()).files.map((file: { id: string }) => file.id).sort()).toEqual(['after', 'during-1', 'during-2', 'during-3', 'during-4', 'first']);
  });

  test('puts the machine key where the owner says, and refuses a place inside the gbrain folder', async () => {
    const { recovery_key } = (await post('encryption/new-recovery-key')).body;
    const refused = await post('encryption/confirm', { recovery_key, machine_key_path: join(m.gbrain, 'machine.key') });
    expect([refused.status, refused.body.code]).toEqual([409, 'custody_destination_unsafe']);
    expect(existsSync(join(m.gbrain, 'custody'))).toBe(false);
    const path = join(m.home, 'kept', 'machine.key');
    expect((await post('encryption/confirm', { recovery_key, machine_key_path: path })).status).toBe(200);
    expect(m.state().machine_key.path).toBe(path);
  });

  test('encrypts again when the owner asks after gbrain creds decrypt', async () => {
    await saveKey();
    await setUp();
    await vault().decrypt();
    expect((await get()).encryption).toMatchObject({ state: 'on', keys_encrypted: false });
    expect((await post('encryption/encrypt')).body.encryption).toMatchObject({ keys_encrypted: true });
  });
});

describe('private key files', () => {
  test('are saved encrypted, listed, shown exactly, replaced and removed, and every step is in the log', async () => {
    const early = await post('key-files', { id: 'deploy-key', filename: 'id_deploy', content_base64: Buffer.from('x').toString('base64') });
    expect([early.status, early.body.code]).toEqual([409, 'custody_not_initialized']);
    await setUp();
    await saveKey();
    const key = sshKey(), blob = Buffer.concat([Buffer.from('made-up binary '), Buffer.from([0, 255, 254, 10])]);
    const first = await post('key-files', { id: 'deploy-key', filename: 'id_deploy', content_base64: key.toString('base64') });
    expect([first.status, first.body.backed_up]).toEqual([200, false]);
    expect((await post('key-files', { id: 'store.p12', filename: 'store.p12', content_base64: blob.toString('base64') })).status).toBe(200);
    const again = await post('key-files', { id: 'deploy-key', filename: 'id_deploy', content_base64: blob.toString('base64') });
    expect([again.status, again.body.code]).toEqual([409, 'custody_exists']);
    const listed = (await get()).files;
    expect(listed.map((row: any) => [row.id, row.type, row.state, row.size])).toEqual([['deploy-key', 'ssh_private_key', 'ready', key.length], ['store.p12', 'secret_file', 'ready', blob.length]]);
    expect(holding(key.toString().split('\n')[2]!)).toEqual([]);

    const shown = await post('key-files/deploy-key/show', { expected_version: first.body.version_id });
    expect(Buffer.from(shown.body.content_base64, 'base64').equals(key)).toBe(true);
    expect([shown.body.filename, shown.headers.get('cache-control')]).toEqual(['id_deploy', 'no-store']);
    const next = sshKey();
    const replaced = await post('key-files', { id: 'deploy-key', filename: 'id_deploy', content_base64: next.toString('base64'), expected_version: first.body.version_id });
    expect(replaced.status).toBe(200);
    for (const [path, body] of [['key-files', { id: 'deploy-key', content_base64: next.toString('base64'), expected_version: first.body.version_id }], ['key-files/deploy-key/show', { expected_version: first.body.version_id }], ['key-files/deploy-key/remove', { expected_version: first.body.version_id }]] as const) {
      expect((await post(path, body)).body.code).toBe('custody_preview_changed');
    }
    expect(Buffer.from((await post('key-files/deploy-key/show', { expected_version: replaced.body.version_id })).body.content_base64, 'base64').equals(next)).toBe(true);
    expect((await post('key-files/deploy-key/remove', { expected_version: replaced.body.version_id })).status).toBe(200);
    expect((await get()).files.map((row: any) => row.id)).toEqual(['store.p12']);
    expect((await rows()).slice(1)).toEqual(['save file:deploy-key', 'save file:store.p12', 'show file:deploy-key', 'replace file:deploy-key', 'show file:deploy-key', 'remove file:deploy-key']);
    expect(logs.join('\n')).not.toContain('PRIVATE KEY');
  });

  test('of two changes to the same version only one happens, and the version it replaced is still there', async () => {
    await setUp();
    const file = (text: string) => ({ id: 'note', filename: 'note', content_base64: Buffer.from(text).toString('base64') });
    const { version_id: expected_version } = (await post('key-files', file('one'))).body;
    const both = await Promise.all([post('key-files', { ...file('two'), expected_version }), post('key-files', { ...file('three'), expected_version })]);
    expect(both.map(answer => answer.status).sort()).toEqual([200, 409]);
    expect(both.find(answer => answer.status === 409)!.body.code).toBe('custody_preview_changed');
    const entry = m.state().credentials.find((item: { id: string }) => item.id === 'note');
    expect([entry.current.version_id, entry.previous.map((old: { version_id: string }) => old.version_id)]).toEqual([both.find(answer => answer.status === 200)!.body.version_id, [expected_version]]);

    const now = entry.current.version_id;
    const mixed = await Promise.all([post('key-files/note/remove', { expected_version: now }), post('key-files', { ...file('four'), expected_version: now })]);
    expect(mixed.map(answer => answer.status === 200)).toContain(false);
    expect((await get()).files.length).toBe(mixed[0]!.status === 200 ? 0 : 1);
  });

  test('a file that a terminal replaces while Remove is checked stays', async () => {
    await setUp();
    const file = (text: string) => ({ id: 'note', filename: 'note', content_base64: Buffer.from(text).toString('base64') });
    const first = (await post('key-files', file('one'))).body.version_id;
    const places = [join(m.gbrain, 'custody'), m.creds], keep = (name: string) => places.forEach((place, at) => cpSync(place, join(m.root, `${name}-${at}`), { recursive: true, preserveTimestamps: true }));
    keep('before');
    const second = (await post('key-files', { ...file('two'), expected_version: first })).body.version_id;
    keep('after');
    const put = (name: string) => places.forEach((place, at) => { rmSync(place, { recursive: true }); cpSync(join(m.root, `${name}-${at}`), place, { recursive: true, preserveTimestamps: true }); });
    put('before');
    const headers = { cookie: COOKIE, origin: base, 'content-type': 'application/json', 'x-gbrain-csrf': (await get()).csrf_token };
    const real = JSON.parse;
    let reads = 0;
    const spy = spyOn(JSON, 'parse').mockImplementation(((text: string, ...rest: []) => {
      const value = real(text, ...rest);
      if (value?.credentials && value.recovery && reads++ === 0) put('after');
      return value;
    }) as typeof JSON.parse);
    let answer: Response;
    try { answer = await fetch(`${base}/admin/api/v1/key-files/note/remove`, { method: 'POST', headers, body: JSON.stringify({ expected_version: first }) }); } finally { spy.mockRestore(); }
    expect(reads).toBeGreaterThan(1);
    expect([answer.status, (await answer.json() as { code: string }).code]).toEqual([409, 'custody_preview_changed']);
    expect((await get()).files[0].version_id).toBe(second);
  });

  test('the key of the saved keys is not a file of the owner: not listed, shown, replaced or removed', async () => {
    await saveKey();
    await setUp();
    expect((await get()).files).toEqual([]);
    const version = m.state().credentials.find((entry: { id: string }) => entry.id === 'saved-keys').current.version_id;
    for (const [path, body] of [['key-files/saved-keys/show', {}], ['key-files/saved-keys/remove', {}], ['key-files', { id: 'saved-keys', content_base64: 'eA==' }]] as const) {
      expect((await post(path, { ...body, expected_version: version })).status).toBe(404);
    }
    expect((await vault().get('router:default'))?.secret.token).toBe(SAVED);
  });

  test('nothing is given without the web sign-in, the page token or a private address, or when the look cannot be written down', async () => {
    await setUp();
    const { body: { version_id: expected_version } } = await post('key-files', { id: 'note', filename: 'note', content_base64: Buffer.from('fake-file-content').toString('base64') });
    expect((await fetch(`${base}/admin/api/v1/key-files`)).status).toBe(401);
    for (const path of ['key-files', 'key-files/note/show', 'key-files/note/remove', 'encryption/new-recovery-key', 'encryption/confirm', 'encryption/encrypt']) {
      expect((await post(path, { expected_version }, { cookie: '', authorization: 'Bearer gbrain_admin_token_example' })).status).toBe(401);
      expect((await post(path, { expected_version }, { 'x-gbrain-csrf': 'wrong' })).status).toBe(403);
    }
    const broken = spyOn(engine, 'executeRaw').mockImplementation((async () => { throw new Error('postgres://user:db-password@host is away'); }) as never);
    try {
      const res = await post('key-files/note/show', { expected_version });
      expect([res.status, res.body.code]).toEqual([503, 'KEY_VIEW_NOT_LOGGED']);
      expect(res.text + logs.join('\n')).not.toMatch(/fake-file-content|db-password/);
    } finally { broken.mockRestore(); }
    const funnel = { 'tailscale-funnel-request': '?1' };
    expect((await post('key-files/note/show', { expected_version }, funnel)).body.code).toBe('KEY_VIEW_PRIVATE_ONLY');
    rmSync(join(m.gbrain, 'custody'), { recursive: true });
    rmSync(m.creds, { recursive: true });
    const refused = await post('encryption/new-recovery-key', {}, funnel);
    expect([refused.status, refused.body.code]).toEqual([403, 'KEY_VIEW_PRIVATE_ONLY']);
    expect(refused.text).not.toContain('AGE-SECRET-KEY');
  });

  test('a file of the largest size arrives whole, and a larger one is refused', async () => {
    await setUp();
    const largest = Buffer.alloc(1_048_576, 7);
    expect((await post('key-files', { id: 'large', content_base64: largest.toString('base64') })).status).toBe(200);
    expect((await get()).files[0].size).toBe(largest.length);
    expect((await post('key-files', { id: 'larger', content_base64: Buffer.alloc(1_060_000, 7).toString('base64') })).status).toBe(413);
  });
});
