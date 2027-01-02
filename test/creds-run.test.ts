/**
 * `gbrain creds run`, through the real command line: what the program gets, what it never gets, and that its words, output,
 * exit code and signals stay its own. Made-up keys, throwaway homes.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseSealedVault } from '../src/core/creds/vault-seal.ts';
import { FileVaultBackend, type CredentialEntry } from '../src/core/creds/vault.ts';
import { cleanMachines, machine, piped } from './helpers/custody-home.ts';
import { withEnv } from './helpers/with-env.ts';

const CLI = join(import.meta.dir, '..', 'src', 'cli.ts');
const K1 = 'fake-key-one-1111111111', K2 = 'fake-key-two-2222222222', K3 = 'fake-key-three-3333333333';
const at = '2026-01-01T00:00:00.000Z';
let home: string, vault: FileVaultBackend, started: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'creds-run-'));
  mkdirSync(join(home, '.gbrain'), { mode: 0o700 });
  vault = new FileVaultBackend(join(home, '.gbrain', 'credentials.json'));
  started = join(home, 'started');
});
afterEach(() => { rmSync(home, { recursive: true, force: true }); cleanMachines(); });

type More = Omit<Partial<CredentialEntry>, 'meta'> & { meta?: Partial<CredentialEntry['meta']> };
const save = (id: string, token: string, { meta, ...more }: More = {}) => vault.put({
  id, provider: id.split(':')[0]!, kind: 'api_key', client_ref: 'byo', secret: { token }, ...more, meta: { connected_at: at, ...meta },
});
const on = { meta: { use_allowed_at: at } };

function launch(args: string[], env: Record<string, string | undefined> = {}, stdin = '') {
  const clean = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(GBRAIN_|OP_)|_API_KEY$/.test(name)));
  return Bun.spawn([process.execPath, CLI, 'creds', 'run', ...args], { cwd: home, env: { ...clean, HOME: home, GBRAIN_HOME: home, ...env } as Record<string, string>, stdin: Buffer.from(stdin), stdout: 'pipe', stderr: 'pipe' });
}
async function ended(run: Bun.Subprocess<any, 'pipe', 'pipe'>) {
  const [out, err, code] = await Promise.all([new Response(run.stdout).text(), new Response(run.stderr).text(), run.exited]);
  return { code, out, err, signal: run.signalCode };
}
const run = async (...args: Parameters<typeof launch>) => ended(launch(...args));
/** A program that must not start: it would leave a file. */
const refused = async (...env: string[]) => {
  const done = await run([...env.flatMap(e => ['--env', e]), '--', 'sh', '-c', `echo x > '${started}'; env`]);
  expect({ started: existsSync(started), out: done.out }).toEqual({ started: false, out: '' });
  for (const key of [K1, K2, K3]) expect(done.err).not.toContain(key);
  return done;
};
const until = async (what: () => boolean) => { for (let i = 0; i < 400 && !what(); i++) await Bun.sleep(25); expect(what()).toBe(true); };

describe('what the program gets', () => {
  test('the keys in the variables it was given, and only its own output', async () => {
    await save('openai:default', K1, on); await save('stripe:work', K2); await save('exa:default', K3, on);
    const done = await run(['--env', 'OPENAI_API_KEY=openai', '--env=STRIPE=stripe:work', '--env', 'SAME=openai:default', '--', 'sh', '-c', 'printf %s "$OPENAI_API_KEY|$STRIPE|$SAME|${EXA_API_KEY-none}"; printf to-stderr >&2']);
    expect(done).toEqual({ code: 0, out: `${K1}|${K2}|${K1}|none`, err: 'to-stderr', signal: null });
  });

  test('its words as they were typed, also those that GBrain has for itself', async () => {
    await save('openai:default', K1, on);
    const words = ['--quiet', '--timeout', '5', '--json', '--help', '--dry-run', '--brain', 'Not A Brain', '--env', 'A=b', '--env=OPENAI_API_KEY=x', '--x=y', '-h', '#', '--', '--wait', 'soon', ''];
    const done = await run(['--env', 'K=openai', '--', process.execPath, '-e', 'console.log(JSON.stringify(process.argv.slice(1)))', '--', ...words]);
    expect({ code: done.code, err: done.err }).toEqual({ code: 0, err: '' });
    expect(JSON.parse(done.out)).toEqual(words);
  });

  test('its input, and the environment of whoever started it, without what only GBrain\'s own .env holds', async () => {
    await save('openai:default', K1, on);
    writeFileSync(join(home, '.gbrain', '.env'), 'OP_CONNECT_TOKEN=fake-connect-token\nFROM_SHELL=from-file\n');
    const done = await run(['--env', 'K=openai', '--', 'sh', '-c', 'cat; printf %s "|$FROM_SHELL|${OP_CONNECT_TOKEN-none}|$K"'], { FROM_SHELL: 'from-shell', K: 'an-older-one' }, 'typed in');
    expect(done).toMatchObject({ code: 0, out: `typed in|from-shell|none|${K1}`, err: '' });
  });

  test('a key from the encrypted file', async () => {
    const m = machine(), file = join(m.gbrain, 'credentials.json'), { key, keyFile } = await m.init();
    rmSync(keyFile);
    expect((await m.run(['recovery', 'confirm', '--recovery-key-stdin'], piped(key))).json).toMatchObject({ ok: true });
    await withEnv(m.env, () => new FileVaultBackend(file).put({ id: 'exa:default', provider: 'exa', kind: 'api_key', client_ref: 'byo', secret: { token: K1 }, meta: { connected_at: at, use_allowed_at: at } }));
    expect(parseSealedVault(readFileSync(file, 'utf8'))).not.toBeNull();
    const env = { ...m.env }, before = readFileSync(file, 'utf8');
    expect(await run(['--env', 'K=exa', '--', 'sh', '-c', 'printf %s "$K"'], env)).toMatchObject({ code: 0, out: K1, err: '' });
    for (const name of readdirSync(m.keys)) rmSync(join(m.keys, name));
    const shut = await run(['--env', 'K=exa', '--', 'sh', '-c', `echo x > '${started}'`], env);
    expect({ code: shut.code === 0, started: existsSync(started), out: shut.out }).toEqual({ code: false, started: false, out: '' });
    expect(shut.err).toContain('gbrain custody');
    expect(readFileSync(file, 'utf8')).toBe(before);
  }, 60_000);
});

describe('how it ends', () => {
  test('with the program\'s exit code, or the shell\'s when it can\'t start', async () => {
    await save('openai:default', K1, on);
    expect(await run(['--env', 'K=openai', '--', 'sh', '-c', 'exit 7'])).toMatchObject({ code: 7, err: '' });
    expect(await run(['--env', 'K=openai', '--', 'no-such-program'])).toMatchObject({ code: 127, out: '', err: 'gbrain creds run: command not found: no-such-program\n' });
    writeFileSync(join(home, 'plain.txt'), 'x', { mode: 0o600 });
    expect(await run(['--env', 'K=openai', '--', './plain.txt'])).toMatchObject({ code: 126, out: '' });
  });

  for (const signal of ['SIGTERM', 'SIGHUP', 'SIGINT', 'SIGQUIT'] as const) test(`${signal} reaches the program, which cleans up and ends as it likes`, async () => {
    await save('openai:default', K1, on);
    const going = Bun.spawn(['setsid', process.execPath, CLI, 'creds', 'run', '--env', 'K=openai', '--', process.execPath, '-e',
      `process.on('${signal}', () => setTimeout(() => { console.log('cleaned up'); process.exit(5); }, 300)); require('fs').writeFileSync('${started}', ''); setInterval(() => {}, 1000)`], { cwd: home, env: { PATH: process.env.PATH!, HOME: home, GBRAIN_HOME: home }, stdout: 'pipe', stderr: 'pipe' });
    await until(() => existsSync(started));
    going.kill(signal);
    expect(await ended(going)).toEqual({ code: 5, out: 'cleaned up\n', err: '', signal: null });
  });

  test('by the signal that ended the program', async () => {
    await save('openai:default', K1, on);
    for (const [name, signal] of [['TERM', 'SIGTERM'], ['INT', 'SIGINT'], ['KILL', 'SIGKILL']]) expect(await run(['--env', 'K=openai', '--', 'sh', '-c', `kill -${name} $$`])).toMatchObject({ signal, out: '', err: '' });
    expect(await run(['--env', 'K=openai', '--', 'sh', '-c', 'kill -SEGV $$'])).toMatchObject({ code: 139, signal: null, out: '', err: '' });
  });
});

describe('when the program doesn\'t start', () => {
  test('a key that isn\'t saved: its name and how to add it, and no other key is handed over either', async () => {
    await save('openai:default', K1, on);
    const none = await refused('OPENAI_API_KEY=openai', 'STRIPE=stripe:work');
    expect(none.code).toBe(2);
    expect(none.err).toContain('stripe:work');
    expect(none.err).toContain('gbrain creds set stripe --account work --stdin');
    await save('onepassword-sync:default', K2, { meta: { onepassword_vault: { vault_id: 'v', vault_name: 'GBrain', items: {} } } });
    expect((await refused('STRIPE=stripe:work')).err).toContain('gbrain/stripe/work');
  });

  test('a key whose item went from 1Password: how to bring it back', async () => {
    const id = 'onepassword-sync:removed-item1.openai.default';
    await save(id, K1, { meta: { onepassword_removed: { id: 'openai:default', removed_at: at, because: 'item_gone' } } });
    expect((await refused('K=openai')).err).toContain('gbrain creds 1password restore openai:default');
    expect((await refused(`K=${id}`)).err).toContain('isn\'t an API key');
  });

  test('a key the owner switched off, or never switched on: how to switch it on', async () => {
    await save('openai:default', K1, { meta: { use_declined_at: at } }); await save('github:default', K2);
    for (const provider of ['openai', 'github']) {
      const off = await refused(`K=${provider}`);
      expect(off.code).toBe(3);
      expect(off.err).toContain(`gbrain creds use ${provider} on`);
    }
  });

  test('a key that has expired', async () => {
    await save('stripe:default', K1, { secret: { token: K1, expiry: '2026-01-02T00:00:00.000Z' } });
    expect((await refused('K=stripe')).err).toContain('gbrain creds set stripe --replace --stdin');
    await save('stripe:default', K1, { secret: { token: K1, expiry: '2999-01-02T00:00:00.000Z' } });
    expect(await run(['--env', 'K=stripe', '--', 'sh', '-c', 'printf %s "$K"'])).toMatchObject({ code: 0, out: K1 });
  });

  test('everything that is no API key, whatever it was saved as', async () => {
    const connect = `eyJhbGciOiJFUzI1NiJ9.${Buffer.from('{"iss":"com.1password.b5"}').toString('base64url')}.c2ln`;
    await save('google:alice@example.com', K1, { kind: 'oauth2', secret: { access_token: K1, refresh_token: K2 } });
    await save('onepassword:default', K1);
    await save('aside:default', K1, { kind: 'bearer' });
    await save('login-shop:alice', K1, { kind: 'bearer' });
    await save('shop:alice', K1, { meta: { saved_as: 'login' } });
    await save('github:own', K1, { meta: { saved_as: 'gbrain' } });
    await save('linear:default', K1, { kind: 'bearer', meta: { service_login: { service_url: 'https://service.example' } } });
    await save('service:default', K1, { kind: 'bearer', secret: { token: K1, refresh_token: K2 } });
    await save('service:account', `ops_${Buffer.from(JSON.stringify({ signInAddress: 'example.1password.com', userAuth: {}, email: 'x'.repeat(200) })).toString('base64url')}`);
    await save('connect:default', connect);
    await save('recovery:default', `AGE-SECRET-KEY-PQ-1${'A'.repeat(60)}`);
    for (const { id } of await vault.list()) {
      const no = await refused(`K=${id}`);
      expect({ id, code: no.code, said: no.err.includes('isn\'t an API key') }).toEqual({ id, code: 3, said: true });
    }
  }, 60_000);

  test('a command line that is wrong, without repeating what could be a key', async () => {
    await save('openai:default', K1, on);
    const typed = `sk-proj-${'aB3dE5'.repeat(8)}`;
    for (const args of [[], ['--', 'env'], ['--env', 'K=openai'], ['--env', 'K=openai', '--'], ['--env', 'K', '--', 'env'], ['--env', 'K=', '--', 'env'], ['--env', '1K=openai', '--', 'env'], ['--env', 'K=openai', '--env', 'K=exa', '--', 'env'],
      ['--env', `K=${typed}`, '--', 'env'], ['--env', typed, '--', 'env'], [typed, '--env', 'K=openai', '--', 'env'], ['--json', '--env', 'K=openai', '--', 'env'], ['--env', '', '--', 'env']]) {
      const done = await run(args);
      expect({ args, code: done.code, out: done.out, shown: done.err.includes(typed) }).toEqual({ args, code: 2, out: '', shown: false });
    }
  }, 60_000);
});

test('only the command line can start it: no web call, no MCP tool, no job', () => {
  // test-reads-source-ok[trust-boundary]: a web call or an MCP tool that starts it would give saved keys to someone else, and no run of today's code can show a caller added later.
  const src = join(import.meta.dir, '..', 'src');
  const users = readdirSync(src, { recursive: true, encoding: 'utf8' }).filter(name => name.endsWith('.ts') && readFileSync(join(src, name), 'utf8').includes('creds-run.ts\''));
  expect(users).toEqual([join('commands', 'creds.ts')]);
});
