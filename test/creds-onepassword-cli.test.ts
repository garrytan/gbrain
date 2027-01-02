/**
 * `gbrain creds 1password`, the free key check, what a failure of 1Password's library means, the hourly schedule and the
 * doctor check. Made-up keys; no provider and no 1Password is called.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { executeCreds, type CredsRuntimeDeps } from '../src/commands/creds.ts';
import type { Check } from '../src/commands/doctor.ts';
import type { DoctorContext } from '../src/commands/doctor/context.ts';
import { onePasswordEntry } from '../src/commands/doctor/checks/onepassword-sync.ts';
import { importBundle } from '../src/core/creds/export.ts';
import { checkKey, type KeyCheck } from '../src/core/creds/key-check.ts';
import { onePasswordFailure } from '../src/core/creds/onepassword-client.ts';
import { onePasswordSyncDue, startOnePasswordSchedule, SYNC_ARGS } from '../src/core/creds/onepassword-schedule.ts';
import { readSyncState, statePath, writeState } from '../src/core/creds/onepassword-state.ts';
import { FileVaultBackend } from '../src/core/creds/vault.ts';
import { parseSealedVault } from '../src/core/creds/vault-seal.ts';
import { cleanMachines, machine, piped } from './helpers/custody-home.ts';
import { FakeOnePassword, TOKEN } from './helpers/fake-onepassword.ts';
import { withEnv } from './helpers/with-env.ts';

const K1 = 'fake-key-one-1111111111', K2 = 'fake-key-two-2222222222';
let home: string, fake: FakeOnePassword, vault: FileVaultBackend, answers: Record<string, KeyCheck>, said: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'creds-onepassword-cli-'));
  fake = new FakeOnePassword(); vault = new FileVaultBackend(join(home, '.gbrain', 'credentials.json')); answers = {}; said = '';
});
afterEach(() => {
  for (const secret of [TOKEN, K1, K2]) expect(said).not.toContain(secret);
  rmSync(home, { recursive: true, force: true });
  cleanMachines();
});

type Ran = { code: number; out: string; err: string; json: Record<string, any> };
async function run(args: string[], stdin: string | null = null, more: Partial<CredsRuntimeDeps> = {}): Promise<Ran> {
  let out = '', err = '';
  const code = await withEnv({ GBRAIN_HOME: home, HOME: home }, () => executeCreds(['1password', ...args], {
    vault, env: {}, stdinIsTTY: stdin === null, readStdin: async () => ({ ok: true, text: stdin ?? '', raw: Buffer.from(stdin ?? '') }), now: () => new Date(fake.now), logDir: join(home, 'logs'),
    onepassword: { connect: fake.connect, check: async (_provider, key) => answers[key] ?? 'accepted' }, stdout: part => { out += part; }, stderr: part => { err += part; }, ...more,
  }));
  said += out + err;
  let json = {};
  try { json = JSON.parse(out); } catch { /* the answer is text */ }
  return { code, out, err, json };
}
const connect = (...more: string[]) => run(['connect', '--stdin', '--json', ...more], `${TOKEN}\n`);

describe('gbrain creds 1password', () => {
  test('from the token to a used key and back, in JSON', async () => {
    const item = fake.add('OpenAI key', 'gbrain/openai', K1);
    expect((await run(['status', '--json'])).json).toMatchObject({ ok: true, status: 'not_connected', connected: false });
    const done = await connect();
    expect(done.json).toMatchObject({ ok: true, status: 'connected', vault: { id: 'vault-1', name: 'GBrain' }, encryption: { on: false }, items: [{ title: 'OpenAI key', id: 'openai:default', state: 'new' }], preview_problem: null });
    expect(await vault.get('openai:default')).toBeNull();
    expect((await run(['test', '--json'])).json).toMatchObject({ status: 'works', items_in_vault: 1 });
    expect((await run(['preview', '--json'])).json).toMatchObject({ status: 'preview', counts: { new: 1 }, untagged: 0 });
    const other = fake.add('Copied', ['server-copy'], K2);
    expect((await run(['preview'])).out).toContain('1 item has no tag for GBrain, so a sync leaves it out and doesn\'t open it.');
    fake.drop(other);
    expect((await run(['sync', '--json', '--scheduled'])).json).toEqual({ ok: true, status: 'not_due' });
    expect((await run(['sync', '--json'])).json).toMatchObject({ status: 'synced', connected: true, schedule: { on: true }, last_error: null, items: [{ id: 'openai:default', state: 'new' }] });
    expect((await vault.get('openai:default'))?.secret.token).toBe(K1);

    fake.edit(item, { tags: [] });
    fake.add('Other', 'gbrain/exa', K2);
    fake.now += 3_600_000;
    expect((await run(['sync', '--json', '--scheduled'])).json.withdrawn).toMatchObject([{ id: 'openai:default' }]);
    expect((await run(['restore', 'openai:default', '--json'])).json).toEqual({ ok: true, status: 'restored', id: 'openai:default' });
    expect((await vault.get('openai:default'))?.secret.token).toBe(K1);
    expect((await run(['disconnect', '--json'])).json).toMatchObject({ status: 'disconnected', kept: ['exa:default'] });
    expect(JSON.stringify(await vault.all())).not.toContain(TOKEN);
  });

  test('a saved key to 1Password: the list, the owner\'s pick, a conflict and the end of it', async () => {
    await vault.put({ id: 'openai:default', provider: 'openai', kind: 'api_key', client_ref: 'byo', secret: { token: K1 }, meta: { account: 'default', connected_at: '2027-01-01T00:00:00.000Z' } });
    await connect();
    expect((await run(['send', 'openai:default', '--json'])).json).toMatchObject({ ok: false, error: { code: 'creds_input_invalid' } }); // no sync yet
    await run(['sync']);
    expect((await run(['send', '--json'])).json).toMatchObject({ ok: true, status: 'can_send', can_write: null, keys: [{ id: 'openai:default', title: 'OpenAI', picked: false, in_1password: false }] });
    expect((await run(['send'])).out).toContain('Nothing goes until you pick it');
    expect(fake.items).toEqual([]);
    const sent = await run(['send', 'openai:default', '--json']);
    expect(sent.json).toMatchObject({ ok: true, status: 'synced', send: { keys: ['openai:default'], can_write: true }, items: [{ id: 'openai:default', state: 'sent' }] });
    expect(fake.items[0]!.fields[0]!.value).toBe(K1);
    expect((await run(['status'])).out).toContain('These keys also go to 1Password: openai:default.');

    fake.now += 3_600_000; fake.edit(fake.items[0]!, { value: 'fake-key-three-3333333' });
    await vault.put({ id: 'openai:default', provider: 'openai', kind: 'api_key', client_ref: 'byo', secret: { token: K2 }, meta: { account: 'default', connected_at: '2027-01-01T00:00:00.000Z' } });
    expect((await run(['sync'])).out).toContain('gbrain creds 1password keep openai:default --from gbrain');
    for (const args of [['keep', 'openai:default'], ['keep', 'openai:default', '--from', 'here'], ['keep', '--from', 'gbrain'], ['send', '--stop'], ['send', TOKEN]]) expect((await run([...args, '--json'])).json).toMatchObject({ ok: false, error: { code: 'creds_input_invalid' } });
    expect((await run(['keep', 'openai:default', '--from', 'gbrain', '--json'])).json).toMatchObject({ status: 'synced', items: [{ state: 'sent' }] });
    expect(fake.items[0]!.fields[0]!.value).toBe(K2);
    expect((await run(['send', '--stop', 'openai:default', '--json'])).json).toMatchObject({ status: 'stopped', stopped: ['openai:default'], send: { keys: [] } });
  });

  test('an exported bundle, here and on another computer: a key from 1Password goes on following its item, also when the bundle is older, and the owner\'s own one follows none', async () => {
    await vault.put({ id: 'exa:default', provider: 'exa', kind: 'api_key', client_ref: 'byo', secret: { token: K1 }, meta: { account: 'default', connected_at: '2027-01-01T00:00:00.000Z' } });
    const item = fake.add('OpenAI key', 'gbrain/openai', K1); await connect(); await run(['sync']); await run(['send', 'exa:default']);
    const bundle = join(home, 'bundle.json'), elsewhere = join(home, 'elsewhere'), other = new FileVaultBackend(join(elsewhere, '.gbrain', 'credentials.json'));
    const creds = (at: string, into: FileVaultBackend, ...args: string[]) => withEnv({ GBRAIN_HOME: at, HOME: at, CREDS_PASS: 'a long made-up passphrase' }, () => executeCreds(args, { vault: into, env: {}, stdinIsTTY: true, now: () => new Date(fake.now), logDir: join(at, 'logs'), stdout: part => { said += part; }, stderr: part => { said += part; } }));
    expect(await creds(home, vault, 'export', '--out', bundle, '--passphrase-env', 'CREDS_PASS')).toBe(0);
    fake.now += 3_600_000; fake.edit(item, { value: K2 }); await run(['sync']); fake.now += 3_600_000; await run(['sync']);
    expect(await creds(home, vault, 'import', bundle, '--passphrase-env', 'CREDS_PASS')).toBe(0);
    expect((await vault.get('openai:default'))!.secret.token).toBe(K1);
    fake.now += 3_600_000; await run(['sync']);
    expect((await vault.get('openai:default'))!.secret.token).toBe(K2);

    expect(await creds(elsewhere, other, 'import', bundle, '--passphrase-env', 'CREDS_PASS')).toBe(0);
    expect([(await other.get('openai:default'))!.meta.onepassword !== undefined, (await other.get('exa:default'))!.meta.onepassword]).toEqual([true, undefined]);
    for (const args of [['connect', '--stdin'], ['sync']]) expect((await run(args, TOKEN, { vault: other })).code).toBe(0);
    expect([(await other.get('openai:default'))!.secret.token, (await other.get('exa:default'))!.secret.token]).toEqual([K2, K1]);
  });

  test('removing a key says what happens to its item in 1Password', async () => {
    fake.add('OpenAI key', 'gbrain/openai', K1); fake.add('Exa key', 'gbrain/exa', K2); await connect(); await run(['sync']); await run(['send', 'openai:default']);
    const remove = (id: string) => withEnv({ GBRAIN_HOME: home, HOME: home }, async () => {
      const ran = Bun.spawn(['bun', '--no-env-file', 'run', join(import.meta.dir, '..', 'src', 'cli.ts'), 'creds', 'remove', id], { env: { PATH: process.env.PATH!, HOME: home, GBRAIN_HOME: home }, stdout: 'pipe', stderr: 'pipe' });
      return await new Response(ran.stdout).text();
    });
    expect(await remove('openai:default')).toContain('the next sync moves its item there to the archive. To leave the item where it is: gbrain creds 1password send --stop openai:default');
    expect(await remove('exa:default')).toContain('It came from 1Password and stays there.');
    fake.now += 3_600_000; await run(['sync']);
    expect(fake.archived.map(item => item.title)).toEqual(['OpenAI key']);
  });

  test('an older bundle over a key that also goes to 1Password: the owner is asked, and the newer one there stays', async () => {
    await vault.put({ id: 'openai:default', provider: 'openai', kind: 'api_key', client_ref: 'byo', secret: { token: K1 }, meta: { account: 'default', connected_at: '2027-01-01T00:00:00.000Z' } });
    await connect(); await run(['sync']); await run(['send', 'openai:default']);
    const bundle = join(home, 'bundle.json');
    const creds = (...args: string[]) => withEnv({ GBRAIN_HOME: home, HOME: home, CREDS_PASS: 'a long made-up passphrase' }, () => executeCreds(args, { vault, env: {}, stdinIsTTY: true, now: () => new Date(fake.now), logDir: join(home, 'logs'), stdout: part => { said += part; }, stderr: part => { said += part; } }));
    expect(await creds('export', '--out', bundle, '--passphrase-env', 'CREDS_PASS')).toBe(0);
    fake.now += 3_600_000; fake.edit(fake.items[0]!, { value: K2 }); await run(['sync']);
    expect((await vault.get('openai:default'))!.secret.token).toBe(K2);
    expect(await creds('import', bundle, '--passphrase-env', 'CREDS_PASS')).toBe(0);
    fake.now += 3_600_000;
    expect((await run(['sync', '--json'])).json.items).toMatchObject([{ id: 'openai:default', state: 'conflict', reason: 'differ' }]);
    expect(fake.items[0]!.fields[0]!.value).toBe(K2);
  });

  test('keys somebody saved as "onepassword" for scripts of their own stay theirs: kept by connect, and in an export', async () => {
    const own = async (args: string[], stdin = '') => withEnv({ GBRAIN_HOME: home, HOME: home, BUNDLE_PASSPHRASE: 'correct-horse-battery-test' }, () => executeCreds(args, { vault, env: { BUNDLE_PASSPHRASE: 'correct-horse-battery-test' }, stdinIsTTY: false, readStdin: async () => ({ ok: true, text: stdin, raw: Buffer.from(stdin) }), stdout: part => { said += part; }, stderr: part => { said += part; } }));
    expect(await own(['set', 'onepassword', '--stdin'], K1)).toBe(0);
    expect(await own(['set', 'onepassword', '--account', 'work', '--stdin'], K2)).toBe(0);
    const before = await vault.all();
    fake.add('Exa', 'gbrain/exa', 'fake-key-three-3333333');
    expect((await connect()).code).toBe(0);
    expect((await run(['sync', '--json'])).code).toBe(0);
    expect(await vault.all()).toMatchObject(before);

    const bundle = join(home, 'keys.bundle');
    await own(['export', '--out', bundle, '--passphrase-env', 'BUNDLE_PASSPHRASE']);
    const { credentials } = importBundle(JSON.parse(readFileSync(bundle, 'utf8')), 'correct-horse-battery-test');
    expect(credentials.map(entry => entry.id).sort()).toEqual(['exa:default', 'onepassword:default', 'onepassword:work']);
    expect(JSON.stringify(credentials)).not.toContain(TOKEN);

    expect((await run(['disconnect', '--json'])).code).toBe(0);
    expect(await vault.all()).toMatchObject(before);
  });

  test('the same in words, with what to do next', async () => {
    fake.add('OpenAI key', 'gbrain/opnai', K1);
    expect((await run(['status'])).out).toContain('gbrain creds 1password connect --stdin');
    const done = await run(['connect', '--stdin'], TOKEN);
    expect(done.out).toContain('Connected to the 1Password vault "GBrain". No key has come in yet.');
    expect(done.out).toContain('Start it with: gbrain creds 1password sync');
    expect((await run(['sync'])).out).toContain('Did you mean gbrain/openai?');
    const now = (await run(['status'])).out;
    expect(now).toContain('Runs every hour by itself');
    expect(now).toContain('Did you mean gbrain/openai?');
    expect((await run(['disconnect'])).out).toContain('delete the service account in 1Password');
    expect((await run([])).out).toContain('gbrain creds 1password: bring API keys in');
    expect((await run(['sync', '--help'])).code).toBe(0);
  });

  test('says that keys are saved as readable text before it reads the token', async () => {
    let before = '', err = '';
    await run(['connect', '--stdin'], null, { stdinIsTTY: false, stderr: part => { err += part; }, readStdin: async () => { before = err; return { ok: true, text: TOKEN, raw: Buffer.from(TOKEN) }; } });
    expect(before).toContain('readable text');
    expect(before).toContain('gbrain custody');
  });

  test('takes the token only from stdin or a variable, and repeats it nowhere', async () => {
    const wrong: Array<[string[], string | null, string]> = [
      [['connect', TOKEN], null, 'creds_input_invalid'], [['connect', '--stdin', TOKEN], TOKEN, 'creds_input_invalid'], [['connect', `--token=${TOKEN}`], null, 'creds_input_invalid'], [['connect'], TOKEN, 'creds_input_invalid'],
      [['connect', '--from-env', TOKEN.replaceAll('_', '-')], null, 'creds_input_invalid'], [['connect', '--from-env', 'MISSING'], null, 'creds_env_missing'], [['connect', '--stdin', '--from-env', 'X'], TOKEN, 'creds_input_invalid'],
      [['connect', '--stdin'], null, 'creds_stdin_tty'], [['connect', '--stdin'], '  \n', 'creds_secret_empty'], [['connect', '--stdin'], K1, 'onepassword_token_invalid'], [['connect', '--stdin'], `${TOKEN}x`, 'onepassword_token_invalid'],
      [[TOKEN], null, 'creds_input_invalid'], [['restore'], null, 'creds_input_invalid'], [['sync', '--all'], null, 'creds_input_invalid'], [['preview'], null, 'onepassword_not_connected'], [['restore', 'openai:default'], null, 'onepassword_cannot_restore'],
    ];
    for (const [args, stdin, code] of wrong) {
      const inJson = await run([...args, '--json'], stdin);
      expect([args[0], inJson.json.code]).toEqual([args[0], code]);
      expect(inJson.code).toBeGreaterThan(0);
      expect((await run(args, stdin)).out).toBe('');
    }
    expect(existsSync(vault.path)).toBe(false);
    expect((await run(['connect', '--from-env', 'OP', '--json'], null, { env: { OP: TOKEN } })).json.status).toBe('connected');
  });

  test('several vaults: it lists them, and --vault picks one', async () => {
    fake.vaults.push({ id: 'vault-2', name: 'Team', items: [] });
    const asked = await connect();
    expect(asked.json).toMatchObject({ ok: false, code: 'onepassword_vault_choice', vaults: [{ id: 'vault-1', name: 'GBrain' }, { id: 'vault-2', name: 'Team' }] });
    expect((await run(['connect', '--stdin'], TOKEN)).err).toContain('"Team" (vault-2)');
    expect((await connect('--vault', 'Team')).json.vault).toEqual({ id: 'vault-2', name: 'Team' });
  });

  test('another vault with --move: every key stays, and the status counts the requests', async () => {
    fake.add('OpenAI', 'gbrain/openai', K1); await connect(); await run(['sync']);
    fake.vaults.push({ id: 'vault-2', name: 'Team', items: [] });
    expect((await connect('--vault', 'Team')).json).toMatchObject({ code: 'onepassword_vault_other' });
    const moved = await run(['connect', '--stdin', '--move', '--vault', 'Team'], TOKEN);
    expect(moved.out).toContain('Every key from the vault before stays in use');
    expect((await vault.get('openai:default'))?.secret.token).toBe(K1);
    await run(['sync']);
    const now = await run(['status', '--json']);
    expect(now.json).toMatchObject({ requests: { last_24_hours: fake.calls.length, items_opened: 1, left_in_account: null, paused: false, waiting: 0 }, items: [{ id: 'openai:default', reason: 'other_vault' }] });
    expect((await run(['status'])).out).toContain(`GBrain itself sent 1Password ${fake.calls.length} requests in the last 24 hours and opened 1 item.`);
  });
  test('with encryption set up, the token and the keys are in the encrypted file, and it says so', async () => {
    const m = machine(), { key, keyFile } = await m.init();
    rmSync(keyFile);
    await m.run(['recovery', 'confirm', '--recovery-key-stdin'], piped(key));
    await withEnv(m.env, async () => {
      const sealed = new FileVaultBackend(join(m.gbrain, 'credentials.json'));
      const go = async (args: string[], stdin = '') => {
        let out = '', err = '';
        await executeCreds(['1password', ...args], { vault: sealed, env: {}, stdinIsTTY: false, readStdin: async () => ({ ok: true, text: stdin, raw: Buffer.from(stdin) }), now: () => new Date(fake.now), onepassword: { connect: fake.connect, check: async () => 'accepted' }, stdout: part => { out += part; }, stderr: part => { err += part; } });
        said += out + err;
        return { json: JSON.parse(out), err };
      };
      fake.add('OpenAI key', 'gbrain/openai', K1);
      const done = await go(['connect', '--stdin', '--json'], TOKEN);
      expect([done.json.encryption.on, done.err]).toEqual([true, '']);
      expect((await go(['sync', '--json'])).json.status).toBe('synced');
      expect((await sealed.get('openai:default'))?.secret.token).toBe(K1);
      expect(parseSealedVault(readFileSync(sealed.path, 'utf8'))).not.toBeNull();
      for (const name of readdirSync(m.root, { recursive: true, encoding: 'utf8' })) {
        const path = join(m.root, name);
        if (statSync(path).isFile()) for (const secret of [TOKEN, K1]) expect([name, readFileSync(path).includes(secret)]).toEqual([name, false]);
      }
    });
  });
});

describe('the free key check', () => {
  const answering = (status: number, seen: string[] = []) => async (url: string, init: RequestInit) => { seen.push(`${init.method ?? 'GET'} ${url} ${init.redirect}`); return new Response('{"data":[]}', { status }); };
  const ask = (provider: string, status: number, seen?: string[]) => withEnv({ GBRAIN_HOME: home, HOME: home }, () => checkKey(provider, K1, answering(status, seen)));

  test('only "refused" means that the key is wrong', async () => {
    for (const [provider, accepted] of [['openai', 200], ['anthropic', 200], ['gemini', 200], ['voyage', 200], ['github', 200], ['exa', 400]] as const) {
      expect([provider, await ask(provider, accepted)]).toEqual([provider, 'accepted']);
      expect([provider, await ask(provider, 401)]).toEqual([provider, 'refused']);
      for (const status of [429, 500, 503]) expect([provider, await ask(provider, status)]).toEqual([provider, 'unreachable']);
      expect([provider, await withEnv({ GBRAIN_HOME: home, HOME: home }, () => checkKey(provider, K1, async () => { throw new Error(`down ${K1}`); }))]).toEqual([provider, 'unreachable']);
    }
    expect(await ask('voyage', 403)).toBe('unclear');
  });
  test('asks nothing of a service it doesn\'t know, and never follows the key to another address', async () => {
    const seen: string[] = [];
    expect(await ask('weather', 200, seen)).toBe('not_tried');
    expect(await ask('constructor', 200, seen)).toBe('not_tried');
    expect(seen).toEqual([]);
    for (const provider of ['voyage', 'github', 'exa']) await ask(provider, 200, seen);
    expect(seen.every(call => call.endsWith(' error'))).toBe(true);
  });
  test('a Voyage key for the owner\'s own address isn\'t tried at Voyage', async () => {
    mkdirSync(join(home, '.gbrain'), { recursive: true });
    writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', provider_base_urls: { voyage: 'http://127.0.0.1:9/v1' } }));
    const seen: string[] = [];
    expect(await ask('voyage', 200, seen)).toBe('not_tried');
    expect(seen).toEqual([]);
  });
});

test('what a failure of 1Password\'s library means, without the token', () => {
  const code = (error: unknown) => { const failure = onePasswordFailure(error, TOKEN); said += JSON.stringify(failure); return failure.code; };
  class RateLimitExceededError extends Error {}
  expect(code(new RateLimitExceededError('slow down'))).toBe('onepassword_rate_limited');
  expect(code(new Error('rate limit exceeded'))).toBe('onepassword_rate_limited');
  for (const text of ['you are not authenticated', 'authentication error: you are not authenticated']) expect(code(new Error(text))).toBe('onepassword_token_invalid');
  expect(code(new Error(`invalid service account token ${TOKEN}`))).toBe('onepassword_token_invalid');
  expect(code(new Error('you don\'t have the right permissions to access this resource'))).toBe('onepassword_vault_missing');
  // The first is what the library says without a network.
  for (const text of ['authentication error: request library compatibility issue, check that the your environment uses compatible versions: reqwest library: error sending request', 'authentication error: the service is temporarily unavailable', 'the service is temporarily unavailable', 'request timeout', 'getaddrinfo ENOTFOUND my.1password.com', 'certificate has expired', `something new ${TOKEN}`]) expect([text.slice(0, 20), code(new Error(text))]).toEqual([text.slice(0, 20), 'onepassword_unreachable']);
  expect(code('a text')).toBe('onepassword_unreachable');
});

describe('the schedule', () => {
  const state = { version: 1 as const, last_attempt_at: null, last_success_at: null, next_at: '2026-01-01T00:00:00.000Z', failures: 0, error: null, rows: [] };
  /** Stands in for gbrain: writes down how it was called, and says that the next sync is an hour away. */
  const program = (more = ''): string => {
    const path = join(home, 'gbrain');
    writeFileSync(path, `#!/bin/sh\necho "$@" >> "${join(home, 'calls')}"\n${more}\n`);
    chmodSync(path, 0o755);
    return path;
  };
  const calls = () => existsSync(join(home, 'calls')) ? readFileSync(join(home, 'calls'), 'utf8').trim().split('\n') : [];
  const until = async (ready: () => boolean) => { for (let i = 0; i < 500 && !ready(); i++) await Bun.sleep(10); expect(ready()).toBe(true); };
  const scheduled = (path: string, act: (lines: string[]) => Promise<void>) => withEnv({ GBRAIN_HOME: home, HOME: home, GBRAIN_JOB_CHILD_CLI: path }, async () => {
    mkdirSync(join(home, '.gbrain'), { recursive: true });
    const lines: string[] = [], schedule = startOnePasswordSchedule({ log: line => { lines.push(line); }, everyMs: 15 });
    try { await act(lines); } finally { schedule.stop(); }
  });

  test('starts nothing until a sync is due, and then one at a time', async () => {
    await scheduled(program('sleep 0.3'), async lines => {
      await Bun.sleep(80);
      expect([onePasswordSyncDue(), calls()]).toEqual([false, []]);
      writeState(vault.path, { ...state, next_at: new Date(Date.now() + 3_600_000).toISOString() });
      await Bun.sleep(80);
      expect(calls()).toEqual([]);
      writeState(vault.path, state);
      await until(() => calls().length === 1);
      await Bun.sleep(100);
      expect(calls()).toEqual([SYNC_ARGS.join(' ')]);
      writeState(vault.path, { ...readSyncState(vault.path), next_at: null });
      expect(lines).toEqual([]);
    });
  });
  test('only credentials.json was restored: the sync goes on', async () => {
    fake.add('OpenAI key', 'gbrain/openai', K1); await connect();
    await scheduled(program('exit 0'), async () => { rmSync(statePath(vault.path)); await Bun.sleep(80); expect(calls()).toEqual([]); }); // not started by the owner yet
    await connect(); await run(['sync']); rmSync(statePath(vault.path));
    await scheduled(program('exit 0'), async () => { await until(() => calls().length > 0); });
  });
  test('a failed one says where to look', async () => {
    await scheduled(program('exit 1'), async lines => {
      writeState(vault.path, state);
      await until(() => lines.length > 0);
      expect(lines[0]).toContain('gbrain creds 1password status');
    });
  });
  test('the real command finds its way: due, but no longer connected', async () => {
    const path = join(home, 'gbrain');
    writeFileSync(path, `#!/bin/sh\n"${process.execPath}" "${join(import.meta.dir, '..', 'src', 'cli.ts')}" "$@" > "${join(home, 'out')}"\necho done >> "${join(home, 'calls')}"\n`);
    chmodSync(path, 0o755);
    await scheduled(path, async () => {
      writeState(vault.path, state);
      for (let i = 0; i < 600 && calls().length === 0; i++) await Bun.sleep(50);
      expect(JSON.parse(readFileSync(join(home, 'out'), 'utf8'))).toMatchObject({ ok: false, code: 'onepassword_not_connected' });
      expect(onePasswordSyncDue()).toBe(false);
    });
  }, 40_000);
});

describe('gbrain doctor', () => {
  const check = (remote = false, env = {}) => withEnv({ GBRAIN_HOME: home, HOME: home, ...env }, async () => { const found = await onePasswordEntry.run({ remote } as DoctorContext) as Check[]; said += JSON.stringify(found); return found; });
  test('says nothing without a connection, and never to anyone but the owner', async () => {
    expect(await check()).toEqual([]);
    fake.add('OpenAI key', 'gbrain/opnai', K1);
    await connect(); await run(['sync', '--json']);
    expect(await check()).toMatchObject([{ name: 'onepassword_sync', status: 'warn' }]);
    expect(await check(true)).toEqual([]);
    expect(await check(false, { GBRAIN_ENFORCED_MEMBER: 'alice-example' })).toEqual([]);
  });
  test('warns about a refused key, a skipped item, and a key in use that is gone', async () => {
    const item = fake.add('OpenAI key', 'gbrain/openai', K1);
    await connect();
    fake.now = Date.now();
    await run(['sync', '--json']);
    expect(await check()).toMatchObject([{ status: 'ok' }]);
    answers[K2] = 'refused';
    fake.now += 3_600_000;
    fake.edit(item, { value: K2 });
    await run(['sync', '--json']);
    expect((await check())[0]).toMatchObject({ status: 'warn', message: expect.stringContaining('openai:default') });
    fake.add('Other', 'gbrain/exa', 'fake-key-three-3333333');
    fake.drop(item);
    fake.now += 3_600_000;
    await run(['sync', '--json']);
    expect((await check())[0]!.message).toContain('gbrain creds 1password restore openai:default');
  });
});
