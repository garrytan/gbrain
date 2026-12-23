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
