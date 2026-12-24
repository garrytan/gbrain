/**
 * `gbrain context-reader`: page pointers on a local brain while no gbrain server runs.
 *
 * Protects: a reader nobody asked for opens the one-process-at-a-time PGLite brain, so it must never be in anyone's way
 * and never change the brain. Every other gbrain process gets the brain as if no reader were there, including callers
 * that refuse at once (`timeoutMs: 0`), a new `gbrain serve` and its first tool call.
 * Regressions it catches: a second reader, a refused command or server, statistics lost because the reader left in the
 * middle of them, a reader that outlives its parent, opens a brain that is missing, replaced, waited for or needs
 * migrations, and a reader that a group chat can start or read through.
 *
 * Serial: real processes on one temp GBRAIN_HOME.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { createGBrainContextEngine } from '../src/core/context-engine.ts';
import { createLocalReader, readerCommand } from '../src/core/context/local-reader.ts';
import { IPC_UNAVAILABLE, resolveSocketPath, resolveViaIpc, socketHasLiveListener } from '../src/core/context/resolve-ipc.ts';
import { acquireKernelLockOnly, acquireLock, inspectLockHolder, pgliteLockDirFor, releaseLock } from '../src/core/pglite-lock.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { keylessBrainEnv } from './helpers/provider-env.ts';
import { withEnv } from './helpers/with-env.ts';

const CLI = resolve('src/cli.ts');
let home = '', brain = '', sidecar = '', wanted = '', env: Record<string, string> = {};
const children: Bun.Subprocess[] = [];

function start(args: string[]) {
  const child = Bun.spawn(['bun', '--no-env-file', CLI, ...args], { cwd: home, env, stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' });
  children.push(child);
  return child;
}
async function cli(args: string[], input = ''): Promise<{ code: number; out: string; err: string }> {
  const child = start(args);
  child.stdin.write(input);
  child.stdin.end();
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { code, out, err };
}
async function firstLine(child: ReturnType<typeof start>): Promise<string> {
  const reader = child.stdout.getReader();
  const { value } = await reader.read();
  reader.releaseLock();
  return new TextDecoder().decode(value).trim();
}
async function openReader() {
  const child = start(['context-reader']);
  const said = await firstLine(child);
  if (said !== 'ready') throw new Error(`the reader said ${said}: ${await new Response(child.stderr).text()}`);
  return child;
}
const ask = (name = 'Amber Kiln') => resolveViaIpc(resolveSocketPath(brain), { candidates: [{ display: name, query: name }] as never }, { timeoutMs: 2_000 });
async function serve(...flags: string[]) {
  const transport = new StdioClientTransport({ command: 'bun', args: ['--no-env-file', CLI, 'serve', ...flags], cwd: home, env, stderr: 'ignore' });
  const client = new Client({ name: 'context-reader-test', version: '1.0.0' }, { capabilities: {} });
  await client.connect(transport);
  return client;
}
async function inBrain<T>(work: (engine: PGLiteEngine) => Promise<T>): Promise<T> {
  const engine = new PGLiteEngine();
  await engine.connect({ engine: 'pglite', database_path: brain });
  try { return await work(engine); } finally { await engine.disconnect(); }
}

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), 'gbrain-reader-'));
  brain = join(home, '.gbrain', 'brain.pglite');
  sidecar = `${brain}.gbrain-brain-ref.json`;
  wanted = `${brain}.gbrain-wanted`;
  env = keylessBrainEnv(process.env, home, { DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined, GBRAIN_SOURCE: undefined, GBRAIN_SERVE_FAIL_FAST: undefined });
  expect((await cli(['init', '--pglite', '--no-embedding', '--non-interactive'])).code).toBe(0);
  const page = (title: string, extra = '') => `---\ntype: company\ntitle: ${title}\n${extra}---\n\n${title} makes tiles.\n`;
  expect((await cli(['put', 'companies/amber-kiln'], page('Amber Kiln'))).code).toBe(0);
  expect((await cli(['put', 'companies/secret-loom'], page('Secret Loom', 'visibility: private\n'))).code).toBe(0);
}, 120_000);
afterEach(async () => {
  for (const child of children.splice(0)) { if (child.exitCode === null) child.kill(9); await child.exited; }
  rmSync(wanted, { force: true });
});
afterAll(() => { rmSync(home, { recursive: true, force: true }); });

describe('when the reader opens the brain', () => {
  test('not before a gbrain server has opened it once', async () => {
    const child = start(['context-reader']);
    expect(await firstLine(child)).toBe('closed');
    expect(await child.exited).toBe(1);
    const client = await serve('--surface', 'core');
    await client.callTool({ name: 'search', arguments: { query: 'Amber Kiln' } });
    for (let i = 0; i < 100 && !existsSync(sidecar); i++) await Bun.sleep(50);
    await client.close();
    await openReader();
    expect(JSON.stringify(await ask())).toContain('companies/amber-kiln');
  }, 60_000);

  test('one per brain: a second one says busy and ends, and the first keeps answering', async () => {
    await openReader();
    const second = start(['context-reader']);
    expect(await firstLine(second)).toBe('busy');
    expect(await second.exited).toBe(75);
    expect(JSON.stringify(await ask())).toContain('companies/amber-kiln');
  }, 60_000);

  test('not while a gbrain server has it, and not while another process waits for it', async () => {
    const client = await serve();
    await client.callTool({ name: 'search', arguments: { query: 'Amber Kiln' } });
    expect(await firstLine(start(['context-reader']))).toBe('busy');
    await client.close();
    writeFileSync(wanted, JSON.stringify({ holder: 'someone-else', pid: 1 }));
    expect(await firstLine(start(['context-reader']))).toBe('busy');
    const old = new Date(Date.now() - 60_000);
    utimesSync(wanted, old, old);
    await openReader();
  }, 60_000);

  test('not when migrations are pending, whether the last server saw them or not', async () => {
    const vouched = readFileSync(sidecar, 'utf8');
    try {
      writeFileSync(sidecar, JSON.stringify({ ...JSON.parse(vouched), schema: 1 }));
      expect(await firstLine(start(['context-reader']))).toBe('closed');
      writeFileSync(sidecar, vouched);
      const version = await inBrain(async e => { const v = await e.getConfig('version'); await e.setConfig('version', '300'); return v!; });
      expect(await firstLine(start(['context-reader']))).toBe('closed');
      expect(await inBrain(async e => { const v = await e.getConfig('version'); await e.setConfig('version', version); return v; })).toBe('300');
    } finally { writeFileSync(sidecar, vouched); }
  }, 60_000);

  test('not a brain that is missing or was replaced, and it creates nothing there', async () => {
    renameSync(brain, `${brain}.away`);
    try {
      expect(await firstLine(start(['context-reader']))).toBe('closed');
      expect(existsSync(brain)).toBe(false);
      const copy = Bun.spawnSync(['cp', '-r', `${brain}.away`, brain]);
      expect(copy.exitCode).toBe(0);
      expect(await firstLine(start(['context-reader']))).toBe('closed');
    } finally {
      rmSync(brain, { recursive: true, force: true });
      renameSync(`${brain}.away`, brain);
    }
    await openReader();
  }, 60_000);
});

describe('while the reader has the brain, everyone else gets it', () => {
  test('a terminal command', async () => {
    const reader = await openReader();
    const put = await cli(['put', 'companies/cedar-mill'], '---\ntype: company\ntitle: Cedar Mill\n---\n\nCedar Mill makes tiles.\n');
    expect(put.code, put.err).toBe(0);
    expect(await reader.exited).toBe(0);
    expect((await cli(['get', 'companies/cedar-mill'])).out).toContain('Cedar Mill makes tiles.');
  }, 60_000);

  test('a new `gbrain serve --surface core`: its first tool call gets a real answer', async () => {
    const reader = await openReader();
    const client = await serve('--surface', 'core');
    const answer = await client.callTool({ name: 'search', arguments: { query: 'Amber Kiln' } });
    expect(answer.isError ?? false).toBe(false);
    expect(JSON.stringify(answer.content)).toContain('companies/amber-kiln');
    expect(JSON.stringify(answer.content)).not.toContain('lock_held');
    expect(await reader.exited).toBe(0);
    await client.close();
  }, 60_000);

  test('a backup', async () => {
    const reader = await openReader();
    const made = await cli(['backup', 'create', '--output', join(home, 'copy.tar')]);
    expect(made.code, made.err).toBe(0);
    expect(await reader.exited).toBe(0);
  }, 90_000);

  test('callers that refuse at once: a move aside, a move to Postgres, and a look at who holds it', async () => {
    let reader = await openReader();
    await releaseLock(await acquireLock(brain, { timeoutMs: 0 }));
    expect(await reader.exited).toBe(0);
    reader = await openReader();
    await releaseLock(await acquireKernelLockOnly(brain, { lockDir: pgliteLockDirFor(brain), timeoutMs: 0 }));
    expect(await reader.exited).toBe(0);
    reader = await openReader();
    expect(inspectLockHolder(brain).held).toBe(false);
    expect(await reader.exited).toBe(0);
    expect(existsSync(wanted)).toBe(false);
  }, 60_000);

  test('several at the same time', async () => {
    await openReader();
    const runs = await Promise.all(['one', 'two', 'three'].map(n => cli(['put', `notes/${n}`], `---\ntitle: Note ${n}\n---\n\nText ${n}.\n`)));
    expect(runs.map(r => r.code), runs.map(r => r.err).join('\n')).toEqual([0, 0, 0]);
  }, 60_000);

  test('after the answer it gave last and that answer\'s statistics', async () => {
    const shown = () => inBrain(async e => (await e.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM context_volunteer_events'))[0]!.n);
    const before = await shown();
    const reader = await openReader();
    const answers = await Promise.all([ask(), ask(), ask()]);
    await releaseLock(await acquireLock(brain, { timeoutMs: 0 }));
    expect(await reader.exited).toBe(0);
    expect(answers.every(a => a !== IPC_UNAVAILABLE && a !== null)).toBe(true);
    expect(await shown()).toBe(before + 3);
  }, 60_000);
});

describe('when something is killed', () => {
  test('a killed reader: the next one and the next command open the brain', async () => {
    const reader = await openReader();
    reader.kill(9);
    await reader.exited;
    await openReader();
    const list = await cli(['get', 'companies/amber-kiln']);
    expect(list.code, list.err).toBe(0);
  }, 60_000);

  test('a killed parent: the reader ends', async () => {
    const script = `const c = require('node:child_process').spawn('bun', ${JSON.stringify(['--no-env-file', CLI, 'context-reader'])}, { stdio: ['pipe', 'pipe', 'ignore'] }); c.stdout.once('data', () => console.log(c.pid)); setInterval(() => {}, 1000);`;
    const parent = Bun.spawn(['node', '-e', script], { cwd: home, env, stdin: 'ignore', stdout: 'pipe', stderr: 'ignore' });
    const { value } = await parent.stdout.getReader().read();
    const pid = Number(new TextDecoder().decode(value));
    parent.kill(9);
    await parent.exited;
    const alive = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
    for (let i = 0; i < 100 && alive(); i++) await Bun.sleep(50);
    expect(alive()).toBe(false);
    expect(await socketHasLiveListener(resolveSocketPath(brain))).toBe(false);
  }, 60_000);
});

describe('the OpenClaw plugin', () => {
  const entry = { command: 'bun', args: ['--no-env-file', CLI, 'serve', '--surface', 'core'], env: { GBRAIN_HOME: '/somewhere/else' } };
  const question = (sessionKey: string, runtimeContext: Record<string, unknown>, warn: string[] = []) => withEnv({ ...env, GBRAIN_RETRIEVAL_REFLEX: undefined }, async () => {
    const engine = createGBrainContextEngine({ workspaceDir: home, localReader: createLocalReader({ entry, warn: m => warn.push(m) }) });
    const r = await engine.assemble({ sessionId: 's1', sessionKey, messages: [{ role: 'user', content: 'What do Amber Kiln and Secret Loom make?' }], tokenBudget: 100_000, runtimeContext } as never);
    return JSON.stringify(r);
  });

  test('the owner\'s first question already has the pointer', async () => {
    expect(await socketHasLiveListener(resolveSocketPath(brain))).toBe(false);
    expect(await question('agent:main:main', {})).toContain('companies/amber-kiln');
    expect(await socketHasLiveListener(resolveSocketPath(brain))).toBe(true);
    await releaseLock(await acquireLock(brain, { timeoutMs: 0 }));
  }, 60_000);

  test('a group chat neither starts the reader nor gets a page from one, private or not', async () => {
    const group = () => question('agent:main:telegram:group:42', { channelContext: { chat: { type: 'group' } } });
    expect(await group()).not.toMatch(/amber-kiln|secret-loom/);
    expect(await socketHasLiveListener(resolveSocketPath(brain))).toBe(false);
    await openReader();
    expect(JSON.stringify(await ask())).toContain('companies/amber-kiln');
    expect(await group()).not.toMatch(/amber-kiln|secret-loom/);
  }, 60_000);

  test('a gbrain that cannot start costs one question a moment, and one line in the log', async () => {
    await withEnv({ ...env }, async () => {
      const warn: string[] = [];
      const reader = createLocalReader({ entry: { command: join(home, 'no-such-gbrain'), args: ['serve'] }, warn: m => warn.push(m) });
      const began = performance.now();
      for (let i = 0; i < 5; i++) await reader.ensure();
      expect(performance.now() - began).toBeLessThan(2_000);
      expect(warn).toHaveLength(1);
    });
  });

  test('the reader runs the gbrain of OpenClaw\'s own server entry, on the brain the plugin reads', () => {
    const own = readerCommand({ command: 'bun', args: ['cli.ts', 'serve', '--surface', 'core'], env: { GBRAIN_HOME: '/other', GBRAIN_SOURCE: 'notes-example' } }, { GBRAIN_HOME: '/mine', PATH: '/bin' });
    expect([own.file, ...own.args]).toEqual(['bun', 'cli.ts', 'context-reader']);
    expect(own.env).toMatchObject({ GBRAIN_HOME: '/mine', GBRAIN_SOURCE: 'notes-example' });
    expect([readerCommand(undefined).file, ...readerCommand(undefined).args]).toEqual(['gbrain', 'context-reader']);
    expect(readerCommand({ command: 'npx', args: ['mcp-remote'] }).file).toBe('gbrain');
  });
});
