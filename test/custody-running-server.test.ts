/** Custody keeps keys out of every source folder, also while another process holds the local brain. */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';

const CLI = join(import.meta.dir, '..', 'src', 'cli.ts');
let root: string, home: string, notes: string, old: string;
const env = (): Record<string, string> => ({ PATH: process.env.PATH!, HOME: root, GBRAIN_HOME: home, XDG_CONFIG_HOME: join(root, 'config') });
function cli(...args: string[]): { exit: number | null; out: string } {
  const done = spawnSync(process.execPath, ['--no-env-file', CLI, ...args], { env: env(), cwd: root, input: '' });
  return { exit: done.status, out: `${done.stdout}${done.stderr}` };
}
/** Tries a recovery key in both sources, then outside them. */
function tryDestinations(name: string, more: string[] = []): Array<{ exit: number | null; code: string | null; made: boolean }> {
  return [notes, old, root].map(folder => {
    const file = join(folder, `${name}.key`);
    const done = cli('custody', 'init', '--recovery-out', file, '--machine-key', join(root, `${name}-${folder === root ? 'ok' : 'no'}.key`), '--json', ...more);
    const result = { exit: done.exit, code: /custody_[a-z_]+/.exec(done.out)?.[0] ?? null, made: existsSync(file) };
    rmSync(join(home, '.gbrain', 'custody'), { recursive: true, force: true });
    return result;
  });
}
const REFUSED = { exit: 2, code: 'custody_destination_unsafe', made: false };

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'custody-server-')); home = join(root, 'home'); notes = join(root, 'notes'); old = join(root, 'old');
  for (const folder of [home, notes, old]) mkdirSync(folder);
  for (const args of [['init', '--pglite', '--no-embedding'], ['sources', 'add', 'notes', '--path', notes], ['sources', 'add', 'old', '--path', old], ['sources', 'archive', 'old']]) {
    const done = cli(...args);
    if (done.exit !== 0) throw new Error(`${args.join(' ')}: ${done.out}`);
  }
}, 120_000);
afterAll(() => rmSync(root, { recursive: true, force: true }));

test('with nothing else running', () => {
  const [inNotes, inOld, outside] = tryDestinations('alone');
  expect([inNotes, inOld]).toEqual([REFUSED, REFUSED]);
  expect(outside).toMatchObject({ exit: 0, made: true });
}, 120_000);

test('while gbrain serve holds the brain', async () => {
  const server: ChildProcess = spawn(process.execPath, ['--no-env-file', CLI, 'serve'], { env: env(), cwd: root, stdio: ['pipe', 'pipe', 'pipe'] });
  try {
    const answered = new Promise<void>((done, fail) => { server.stdout!.once('data', () => done()); server.once('exit', () => fail(new Error('serve stopped'))); });
    server.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } })}\n`);
    await answered;
    const [inNotes, inOld, outside] = tryDestinations('served');
    expect([inNotes, inOld]).toEqual([REFUSED, REFUSED]);
    expect(outside).toMatchObject({ exit: 0, made: true });
  } finally { server.kill('SIGKILL'); await new Promise(done => server.exitCode !== null || server.signalCode ? done(null) : server.once('exit', done)); }
}, 120_000);

test('a running stdio server lists a credential while the policy grants it, and gbrain call follows the same policy', async () => {
  expect(cli('custody', 'init', '--recovery-out', join(root, 'grants.key'), '--machine-key', join(root, 'grants-machine.key')).exit).toBe(0);
  const stored = spawnSync(process.execPath, ['--no-env-file', CLI, 'custody', 'put', 'granted', '--type', 'secret_file', '--stdin', '--source', join(root, 'native')], { env: env(), cwd: root, input: 'synthetic value for the server' });
  expect([stored.status, String(stored.stderr)]).toEqual([0, '']);
  const policy = join(home, '.gbrain', 'custody-policy.yaml'), all = { credentials: [{ id: 'granted', type: 'secret_file', state: 'unavailable' }] };
  const allow = (): void => writeFileSync(policy, `version: 1\ngrants:\n  - principal: mcp-stdio\n    credentials:\n      - { id: granted, type: secret_file, source: { path: ${join(root, 'native')} } }\n    actions: [metadata]\n`, { mode: 0o600 });
  const server = spawn(process.execPath, ['--no-env-file', CLI, 'serve'], { env: env(), cwd: root, stdio: ['pipe', 'pipe', 'ignore'] });
  let text = '', next = 0;
  server.stdout.on('data', chunk => { text += chunk; });
  const ask = async (method: string, params: unknown): Promise<any> => {
    const id = ++next; server.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    for (;;) {
      const line = text.split('\n').slice(0, -1).find(row => row.includes(`"id":${id}`) && (JSON.parse(row) as { id: number }).id === id);
      if (line) return JSON.parse(line).result;
      if (server.exitCode !== null) throw new Error('serve stopped');
      await Bun.sleep(20);
    }
  };
  const shown = async () => [((await ask('tools/list', {})).tools as Array<{ name: string }>).filter(tool => tool.name.startsWith('credentials_')).length, JSON.parse((await ask('tools/call', { name: 'credentials_list', arguments: {} })).content[0].text)];
  try {
    await ask('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } });
    expect(await shown()).toEqual([0, { credentials: [] }]);
    allow(); expect(await shown()).toEqual([2, all]);
    rmSync(policy); expect(await shown()).toEqual([0, { credentials: [] }]);
  } finally { server.kill('SIGKILL'); await new Promise(done => server.exitCode !== null || server.signalCode ? done(null) : server.once('exit', done)); }
  const call = (...args: string[]) => cli('call', ...args);
  expect(JSON.parse(call('credentials_list', '{}').out)).toEqual({ credentials: [] });
  allow();
  expect(JSON.parse(call('credentials_list', '{}').out)).toEqual(all);
  for (const args of [['credentials_list', '{"include_secret":true}'], ['credentials_status', '{"id":"granted","raw":true}']]) { const done = call(...args); expect([done.exit === 0, done.out.includes('invalid_params'), done.out.includes('unavailable')]).toEqual([false, true, false]); }
  for (const name of ['credentials-list', 'credentials_list']) { const done = cli(name); expect([name, done.exit === 0, /unknown command/i.test(done.out)]).toEqual([name, false, true]); }
  for (const left of [policy, join(home, '.gbrain', 'custody'), join(home, '.gbrain', 'creds')]) rmSync(left, { recursive: true });
}, 180_000);

test('while a process that cannot be asked holds it, only the owner can go on', async () => {
  const engine = new PGLiteEngine();
  await engine.connect({ engine: 'pglite', database_path: join(home, '.gbrain', 'brain.pglite') });
  try {
    for (const result of tryDestinations('held')) expect(result).toMatchObject({ exit: 2, made: false });
    expect(tryDestinations('allowed', ['--allow-unchecked-destination'])[2]).toMatchObject({ exit: 0, made: true });
  } finally { await engine.disconnect(); }
}, 180_000);

test('on a machine whose brain is on a server, where there is no source to check', () => {
  const thin = join(root, 'thin'); mkdirSync(join(thin, '.gbrain'), { recursive: true });
  writeFileSync(join(thin, '.gbrain', 'config.json'), JSON.stringify({ engine: 'postgres', remote_mcp: { mcp_url: 'http://127.0.0.1:9/mcp', issuer_url: 'http://127.0.0.1:9', oauth_client_id: 'synthetic' } }));
  const run = (...args: string[]) => spawnSync(process.execPath, ['--no-env-file', CLI, 'custody', ...args, '--json'], { env: { ...env(), GBRAIN_HOME: thin }, cwd: root, input: 'synthetic' });
  const file = join(root, 'thin.key');
  for (const args of [['init', '--recovery-out', file, '--machine-key', join(root, 'thin-machine.key')], ['put', 'one', '--type', 'secret_file', '--stdin'], ['auto-backup', 'off'], ['status']]) {
    const done = run(...args);
    expect([args[0], done.status, `${done.stdout}${done.stderr}`.match(/custody_destination_unsafe|refused/)]).toEqual([args[0], 0, null]);
  }
  expect(existsSync(file)).toBe(true);
}, 120_000);
