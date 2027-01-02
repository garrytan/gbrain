/**
 * The 1Password token from a file that the host keeps (`connect --token-file`): moving a saved one there, and what happens
 * when the file is missing or wrong. Made-up keys; no provider and no 1Password is called.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { executeCreds } from '../src/commands/creds.ts';
import type { Check } from '../src/commands/doctor.ts';
import { onePasswordEntry } from '../src/commands/doctor/checks/onepassword-sync.ts';
import type { DoctorContext } from '../src/commands/doctor/context.ts';
import { WriteRefused } from '../src/core/creds/onepassword-client.ts';
import * as op from '../src/core/creds/onepassword.ts';
import { readSyncState, statePath, syncDue } from '../src/core/creds/onepassword-state.ts';
import { FileVaultBackend } from '../src/core/creds/vault.ts';
import { parseSealedVault } from '../src/core/creds/vault-seal.ts';
import { __setReadOnlyDiskForTest } from '../src/core/custody/key-file.ts';
import { cleanMachines, machine, piped } from './helpers/custody-home.ts';
import { FakeOnePassword, TOKEN } from './helpers/fake-onepassword.ts';
import { withEnv } from './helpers/with-env.ts';

const K1 = 'fake-key-one-1111111111', K2 = 'fake-key-two-2222222222', NEWER = `ops_${'anotherMadeUpToken'.repeat(3)}`, ELSEWHERE = `ops_${'tokenOfAnotherVault'.repeat(3)}`;
const HOUR = 3_600_000;
let home: string, fake: FakeOnePassword, vault: FileVaultBackend, file: string, said: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'creds-onepassword-token-file-'));
  fake = new FakeOnePassword(); vault = new FileVaultBackend(join(home, '.gbrain', 'credentials.json')); said = '';
  fake.tokens = { [NEWER]: ['vault-1'], [ELSEWHERE]: ['vault-2'] };
  mkdirSync(join(home, 'secrets'), { mode: 0o700 });
  file = join(home, 'secrets', 'onepassword-token');
});
afterEach(() => {
  __setReadOnlyDiskForTest(null);
  for (const secret of [TOKEN, NEWER, ELSEWHERE, K1, K2]) expect(said).not.toContain(secret);
  rmSync(home, { recursive: true, force: true });
  cleanMachines();
});

async function run(args: string[], stdin: string | null = null, into = vault): Promise<{ code: number; out: string; err: string; json: Record<string, any> }> {
  let out = '', err = '';
  const code = await withEnv(into === vault ? { GBRAIN_HOME: home, HOME: home } : {}, () => executeCreds(['1password', ...args], {
    vault: into, env: {}, stdinIsTTY: stdin === null, readStdin: async () => ({ ok: true, text: stdin ?? '', raw: Buffer.from(stdin ?? '') }), now: () => new Date(fake.now), logDir: join(home, 'logs'),
    onepassword: { connect: fake.connect, check: async () => 'accepted' }, stdout: part => { out += part; }, stderr: part => { err += part; },
  }));
  said += out + err;
  let json = {};
  try { json = JSON.parse(out); } catch { /* the answer is text */ }
  return { code, out, err, json };
}
const put = (text: string, mode = 0o600): void => { writeFileSync(file, text); chmodSync(file, mode); };
const move = (...more: string[]) => run(['connect', '--token-file', file, '--json', ...more]);
const saved = () => readFileSync(vault.path, 'utf8');
const connection = async () => (await vault.get(op.CONNECTION_ID))!;
const keys = async () => Object.fromEntries(Object.entries(await vault.all()).filter(([id]) => id !== op.CONNECTION_ID));
/** Connected with a saved token and synced once, with the token also in the file. */
async function synced(): Promise<void> {
  fake.add('OpenAI key', 'gbrain/openai', K1);
  expect((await run(['connect', '--stdin', '--json'], TOKEN)).json).toMatchObject({ token: { from: 'saved', file: null }, removed_saved_token: false });
  expect((await run(['sync', '--json'])).code).toBe(0);
  put(`${TOKEN}\n`);
}

describe('moving the token to a file', () => {
  test('one command checks the file, works with it once and removes the saved token; the sync goes on as before', async () => {
    await synced();
    const before = await keys(), seen = (await connection()).meta.onepassword_vault!;
    writeFileSync(`${vault.path}.tmp.${crypto.randomUUID()}`, saved()); // what a killed write leaves
    expect(saved()).toContain(TOKEN);
    fake.calls = [];

    const done = await move();
    expect(done.json).toMatchObject({ ok: true, status: 'connected', replaced: true, removed_saved_token: true, token: { from: 'file', file, problem: null }, vault: { id: 'vault-1' } });
    expect(fake.calls.slice(0, 3)).toEqual(['sign in', 'vaults', 'items']);
    for (const name of readdirSync(join(home, '.gbrain'))) if (statSync(join(home, '.gbrain', name)).isFile()) expect([name, readFileSync(join(home, '.gbrain', name)).includes(TOKEN)]).toEqual([name, false]);
    expect(await connection()).toMatchObject({ secret: {}, meta: { onepassword_vault: { ...seen, token_file: file } } });
    expect(await keys()).toEqual(before);

    fake.edit(fake.items[0]!, { value: K2 });
    fake.now += 2 * HOUR;
    expect(syncDue(vault.path, fake.now)).toBe(true);
    expect((await run(['sync', '--scheduled', '--json'])).json).toMatchObject({ status: 'synced', counts: { changed: 1 }, token: { from: 'file', file, problem: null } });
    expect((await vault.get('openai:default'))?.secret.token).toBe(K2);
    const text = (await run(['status'])).out;
    expect(text).toContain(`The token comes from ${file}.`);
    expect(text).toContain('The token stays in its own file');
  });

  test('it also connects for the first time, and a new token in the file counts from the next sync on', async () => {
    fake.add('OpenAI key', 'gbrain/openai', K1);
    put(TOKEN);
    const done = await run(['connect', '--token-file', file]);
    expect([done.code, done.out.includes('No key has come in yet'), done.out.includes('is removed')]).toEqual([0, true, false]);
    expect((await run(['sync', '--json'])).json.status).toBe('synced');
    put(NEWER);
    fake.now += HOUR;
    expect((await run(['sync', '--json'])).json).toMatchObject({ status: 'synced', counts: { unchanged: 1 } });
    expect((await run(['test', '--json'])).json.status).toBe('works');
    expect(saved()).not.toContain('ops_');
  });

  test('a token that may only read, replaced in the file by one that may write: the hourly sync sends the picked keys by itself', async () => {
    fake.add('OpenAI key', 'gbrain/openai', K1); put(TOKEN); await move(); await run(['sync', '--json']);
    await vault.put({ id: 'exa:default', provider: 'exa', kind: 'api_key', client_ref: 'byo', secret: { token: K2 }, meta: { account: 'default', connected_at: '2027-01-01T00:00:00.000Z' } });
    fake.writeFails = new WriteRefused('read_only');
    expect((await run(['send', 'exa:default', '--json'])).json.send).toMatchObject({ can_write: false });
    const hourly = async () => { fake.now += HOUR; fake.calls = []; const { json } = await run(['sync', '--scheduled', '--json']); return { json, writes: fake.calls.filter(call => call.startsWith('create ')).length }; };
    expect(await hourly()).toMatchObject({ writes: 0, json: { send: { can_write: false } } });
    put(NEWER); fake.writeFails = null;
    expect(await hourly()).toMatchObject({ writes: 1, json: { send: { can_write: true, message: null } } });
    expect((await hourly()).writes).toBe(0);
    for (const token of [TOKEN, NEWER]) expect(readFileSync(statePath(vault.path), 'utf8')).not.toContain(token);
  });

  test('a token that is pasted again is saved, and the file counts no more', async () => {
    await synced(); await move(); rmSync(file);
    expect((await run(['connect', '--stdin', '--json'], NEWER)).json).toMatchObject({ token: { from: 'saved', file: null }, replaced: true });
    expect((await connection()).secret.token).toBe(NEWER);
    expect((await connection()).meta.onepassword_vault).not.toHaveProperty('token_file');
    expect((await run(['sync', '--json'])).json.status).toBe('synced');
  });

  test('disconnect works without the file, and keeps the keys', async () => {
    await synced(); await move(); rmSync(file);
    expect((await run(['disconnect', '--json'])).json).toMatchObject({ status: 'disconnected', kept: ['openai:default'] });
    expect(Object.keys(await vault.all())).toEqual(['openai:default']);
  });

  test('a secret file of the host, readable by all on a disk mounted read-only, counts', async () => {
    await synced();
    put(TOKEN, 0o444);
    expect((await move()).json.code ?? (await move()).json.error?.code).toBe('onepassword_token_file');
    __setReadOnlyDiskForTest(path => path.startsWith(join(home, 'secrets')));
    expect((await move()).json).toMatchObject({ status: 'connected', removed_saved_token: true });
  });

  test('a title with the token from the file in it is shown without it', async () => {
    await synced(); await move();
    fake.add(`Copy of ${TOKEN}`, 'gbrain/exa', K2);
    fake.add(`Untagged typo ${TOKEN}`, 'gbrain/opnai', K2);
    fake.now += HOUR;
    await run(['preview', '--json']); await run(['sync', '--json']); await run(['send', '--json']);
    expect(saved() + readFileSync(statePath(vault.path), 'utf8')).not.toContain(TOKEN);
  });

  test('with encryption on, no file of GBrain has the token, before or after', async () => {
    const m = machine(), { key, keyFile } = await m.init();
    rmSync(keyFile);
    await m.run(['recovery', 'confirm', '--recovery-key-stdin'], piped(key));
    await withEnv(m.env, async () => {
      const sealed = new FileVaultBackend(join(m.gbrain, 'credentials.json'));
      fake.add('OpenAI key', 'gbrain/openai', K1);
      await run(['connect', '--stdin', '--json'], TOKEN, sealed); await run(['sync', '--json'], null, sealed);
      put(TOKEN);
      const done = await run(['connect', '--token-file', file, '--json'], null, sealed);
      expect(done.json).toMatchObject({ removed_saved_token: true, encryption: { on: true } });
      expect((await sealed.all())[op.CONNECTION_ID]!.secret).toEqual({});
      expect(parseSealedVault(readFileSync(sealed.path, 'utf8'))).not.toBeNull();
      expect((await run(['sync', '--json'], null, sealed)).json.status).toBe('synced');
    });
  });
});

describe('a file that is missing or wrong', () => {
  const wrong: Array<[string, () => void, string]> = [
    ['missing', () => rmSync(file, { force: true }), 'there is no such file'],
    ['empty', () => put(''), 'it holds no 1Password service account token'],
    ['another secret', () => put(K2), 'it holds no 1Password service account token'],
    ['more than the token', () => put(`OP_TOKEN=${TOKEN}\n`), 'it holds no 1Password service account token'],
    ['two tokens', () => put(`${TOKEN}\n${NEWER}\n`), 'it holds no 1Password service account token'],
    ['open to others', () => put(TOKEN, 0o644), 'run chmod 600'],
    ['a folder', () => { rmSync(file, { force: true }); mkdirSync(file); }, 'not an ordinary file'],
    ['a link', () => { rmSync(file, { force: true }); writeFileSync(`${file}-2`, TOKEN, { mode: 0o600 }); symlinkSync(`${file}-2`, file); }, 'it is a link'],
  ];
  test.each(wrong)('%s: the saved token stays when it is to be moved', async (_what, make, why) => {
    await synced();
    const before = saved();
    make(); fake.calls = [];
    const refused = await run(['connect', '--token-file', file]);
    expect(refused.code).not.toBe(0);
    expect(refused.err).toContain(why);
    expect(refused.err).toContain(file);
    expect([saved(), fake.calls]).toEqual([before, []]);
  });

  test.each(wrong)('%s after a deploy: every key stays, the message names the file, and it goes on by itself once it is back', async (_what, make, why) => {
    await synced(); await move();
    const before = await keys();
    make(); fake.now += 2 * HOUR; fake.calls = [];
    for (let i = 0; i < 4; i++) { // no longer wait each time, and no try at 1Password
      expect((await run(['sync', '--scheduled', '--json'])).code).not.toBe(0);
      expect(Date.parse(readSyncState(vault.path).next_at!) - fake.now).toBe(HOUR);
      fake.now += HOUR;
    }
    expect([fake.calls, await keys()]).toEqual([[], before]);
    const now = (await run(['status', '--json'])).json;
    expect(now).toMatchObject({ status: 'connected', last_error: { code: 'onepassword_token_file' }, token: { from: 'file', file } });
    expect(now.token.problem).toContain(why);

    rmSync(file, { recursive: true, force: true }); put(TOKEN);
    expect((await run(['sync', '--scheduled', '--json'])).json).toMatchObject({ status: 'synced', last_error: null, token: { problem: null } });
    expect(await keys()).toEqual(before);
  });

  test('a file that goes away in the middle of a sync, the first one too, doesn\'t stop that sync', async () => {
    fake.add('OpenAI key', 'gbrain/openai', K1);
    put(TOKEN); await move();
    const connect = fake.connect;
    fake.connect = async token => { const client = await connect(token); return { ...client, fields: async (...args) => { rmSync(file); return await client.fields(...args); } }; };
    expect((await run(['sync', '--json'])).json).toMatchObject({ status: 'synced', counts: { new: 1 }, token: { problem: expect.stringContaining('there is no such file') } });
    expect(Date.parse(readSyncState(vault.path).next_at!) - fake.now).toBe(HOUR);
  });

  test('the token of another vault moves nothing, and after a deploy removes nothing', async () => {
    fake.vaults.push({ id: 'vault-2', name: 'Other', items: [] });
    fake.tokens[TOKEN] = ['vault-1'];
    await synced();
    const before = saved();
    put(ELSEWHERE);
    expect((await move()).out).toContain('onepassword_vault_other');
    expect((await move('--vault', 'Other')).out).toContain('onepassword_vault_other');
    expect(saved()).toBe(before);
    put(TOKEN); await move();
    const kept = await keys();
    put(ELSEWHERE);
    expect((await run(['sync', '--json'])).out).toContain('onepassword_vault_missing');
    expect(await keys()).toEqual(kept);
  });

  test.each([['revoked', () => `ops_${'revokedToken'.repeat(4)}`, 'onepassword_token_invalid'], ['for another vault', () => ELSEWHERE, 'onepassword_vault_missing']] as const)('a token %s in the file: the right one counts within the hour', async (_what, token, code) => {
    fake.vaults.push({ id: 'vault-2', name: 'Other', items: [] }); fake.tokens[TOKEN] = ['vault-1'];
    await synced(); await move();
    put(token());
    for (let i = 0; i < 5; i++) { fake.now += HOUR; expect((await run(['sync', '--scheduled', '--json'])).json.code).toBe(code); }
    put(TOKEN); fake.now += HOUR;
    expect((await run(['sync', '--scheduled', '--json'])).json.status).toBe('synced');
  });

  test('a token that 1Password refuses, or a list that can\'t be read, moves nothing', async () => {
    await synced();
    const before = saved();
    put(`ops_${'refusedToken'.repeat(4)}`);
    expect((await move()).out).toContain('onepassword_token_invalid');
    put(TOKEN);
    const connect = fake.connect;
    fake.connect = async token => ({ ...await connect(token), items: async () => { throw new Error('rate limit exceeded'); } });
    expect((await move()).code).not.toBe(0);
    fake.connect = connect;
    expect(saved()).toBe(before);
  });

  test('the doctor names the file before a sync has failed, and only the owner sees it', async () => {
    await synced(); await move(); rmSync(file);
    const check = (remote: boolean) => withEnv({ GBRAIN_HOME: home, HOME: home }, async () => await onePasswordEntry.run({ remote } as DoctorContext) as Check[]);
    expect(await check(false)).toMatchObject([{ status: 'warn', message: expect.stringContaining(`${file}: there is no such file`) }]);
    expect(await check(true)).toEqual([]);
  });

  test('the path is a whole one, exactly one way is named, and a token given as the path is never repeated', async () => {
    await synced();
    const before = saved();
    for (const args of [['--token-file', 'onepassword-token'], ['--token-file', TOKEN], [`--token-file=${TOKEN}`], ['--token-file', file, '--stdin'], ['--token-file', file, '--from-env', 'X'], []]) {
      expect((await run(['connect', ...args, '--json'], TOKEN)).out).toContain('creds_input_invalid');
    }
    expect(saved()).toBe(before);
  });
});
