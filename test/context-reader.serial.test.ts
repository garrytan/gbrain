/**
 * `gbrain context-reader`: page pointers on a local brain while no gbrain server runs.
 *
 * Protects: a reader nobody asked for opens the one-process-at-a-time PGLite brain, so it must never be in anyone's way
 * and never change the brain. Every other gbrain process gets the brain as if no reader were there, including callers
 * that refuse at once (`timeoutMs: 0`), a new `gbrain serve` and its first tool call.
 * Regressions it catches: a second reader, a refused command or server, statistics lost because the reader left in the
 * middle of them, a reader that outlives its parent, opens a brain that is missing, replaced, waited for or needs
 * migrations, a reader that a group chat can start or read through, one that answers for another brain than it opened, and
 * one that takes on more than reading (a compaction's banking starts paid extraction).
 *
 * Serial: real processes on one temp GBRAIN_HOME.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { connect, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { createGBrainContextEngine } from '../src/core/context-engine.ts';
import { createLocalReader, readerCommand } from '../src/core/context/local-reader.ts';
import { IPC_UNAVAILABLE, readIpcSecret, requestContextPack, requestTurnContext, resolveSocketPath, resolveViaIpc, socketHasLiveListener } from '../src/core/context/resolve-ipc.ts';
import { acquireKernelLockOnly, acquireLock, inspectLockHolder, pgliteLockDirFor, releaseLock } from '../src/core/pglite-lock.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { askedToLeave, someoneWaits, stopWaiting, wantBrain } from '../src/core/pglite-reader-turn.ts';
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
const holder = () => { try { return JSON.parse(readFileSync(join(pgliteLockDirFor(brain), 'lock'), 'utf8')).pid; } catch { return undefined; } };
async function openReader() {
  const child = start(['context-reader']);
  const said = await firstLine(child);
  if (said !== 'ready') throw new Error(`the reader said ${said}: ${await new Response(child.stderr).text()}`);
  return child;
}
const ask = (name = 'Amber Kiln') => resolveViaIpc(resolveSocketPath(brain), { candidates: [{ display: name, query: name }] as never }, { timeoutMs: 2_000 });
/** One request line as any local program could send it; undefined when the socket closes without an answer. */
const raw = (request: Record<string, unknown>) => new Promise<string | undefined>(done => {
  let said = '';
  const socket = connect(resolveSocketPath(brain), () => socket.write(`${JSON.stringify(request)}\n`));
  socket.on('data', chunk => { said += chunk; }).on('error', () => {}).on('close', () => done(said || undefined));
});
async function serve(...flags: string[]) {
  const transport = new StdioClientTransport({ command: 'bun', args: ['--no-env-file', CLI, 'serve', ...flags], cwd: home, env, stderr: 'ignore' });
  const client = new Client({ name: 'context-reader-test', version: '1.0.0' }, { capabilities: {} });
  await client.connect(transport);
  return client;
}
/** A gbrain server opens the brain once, which lets the reader open that folder from then on. */
async function openWithServer() {
  rmSync(sidecar, { force: true });
  const client = await serve('--surface', 'core');
  await client.callTool({ name: 'search', arguments: { query: 'Amber Kiln' } });
  for (let i = 0; i < 100 && !existsSync(sidecar); i++) await Bun.sleep(50);
  await client.close();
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
  wanted = `${brain}.gbrain-wanted.1`;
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
    await openWithServer();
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

  test('two started at the same moment: one answers, the other ends at once', async () => {
    const both = [start(['context-reader']), start(['context-reader'])];
    const said = await Promise.all(both.map(firstLine));
    expect(said.toSorted()).toEqual(['busy', 'ready']);
    expect(await both[said.indexOf('busy')]!.exited).toBe(75);
    expect(JSON.stringify(await ask())).toContain('companies/amber-kiln');
  }, 60_000);

  test('it answers for the brain it opened, also when the configuration names another one meanwhile', async () => {
    const config = join(home, '.gbrain', 'config.json'), before = readFileSync(config, 'utf8'), other = join(home, '.gbrain', 'other.pglite');
    const child = start(['context-reader']);
    try {
      while (holder() !== child.pid && child.exitCode === null) await Bun.sleep(2);
      writeFileSync(config, JSON.stringify({ ...JSON.parse(before), database_path: other }));
      expect(await firstLine(child)).toBe('ready');
      expect(JSON.stringify(await ask())).toContain('companies/amber-kiln');
      expect(await socketHasLiveListener(resolveSocketPath(other))).toBe(false);
    } finally { writeFileSync(config, before); }
  }, 60_000);

  test.each(['while the brain opens', 'later'])('a configured link that is switched to another brain %s: it touches nothing there and leaves', async when => {
    const config = join(home, '.gbrain', 'config.json'), before = readFileSync(config, 'utf8'), at = mkdtempSync(join(home, 'link-')), link = join(at, 'current'), other = join(at, 'other', 'brain.pglite');
    mkdirSync(other, { recursive: true });
    const live = createServer(socket => socket.end()).listen(resolveSocketPath(other));
    symlinkSync(join(home, '.gbrain'), link);
    symlinkSync(join(at, 'other'), `${link}.new`);
    writeFileSync(config, JSON.stringify({ ...JSON.parse(before), database_path: join(link, 'brain.pglite') }));
    try {
      const reader = when === 'later' ? await openReader() : start(['context-reader']);
      if (when === 'later') expect(JSON.stringify(await ask())).toContain('companies/amber-kiln');
      while (holder() !== reader.pid && reader.exitCode === null) await Bun.sleep(2);
      renameSync(`${link}.new`, link);
      expect(await reader.exited).toBe(0);
      expect(readdirSync(other)).toEqual(['.gbrain-resolve.sock']);
      expect(await socketHasLiveListener(resolveSocketPath(other))).toBe(true);
      expect(existsSync(pgliteLockDirFor(brain))).toBe(false);
    } finally { writeFileSync(config, before); live.close(); }
  }, 60_000);

  test('it only reads: a compaction and a hook find nobody, as when no server runs', async () => {
    await openReader();
    const socket = resolveSocketPath(brain), secret = readIpcSecret(brain)!;
    expect(secret).toBeTruthy();
    const banked = () => inBrain(async e => (await e.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM session_context_state'))[0]!.n);
    expect(await requestContextPack(socket, { secret, sessionId: 's1', bankOnly: true, window: [{ role: 'user', text: 'Amber Kiln' }] as never, flushCorpusFile: 'a.md' })).toBe(IPC_UNAVAILABLE);
    expect(await requestContextPack(socket, { secret, sessionId: 's1', trigger: 'session-start' })).toBe(IPC_UNAVAILABLE);
    expect(await requestTurnContext(socket, { secret, window: [{ role: 'user', text: 'Amber Kiln' }] as never })).toBe(IPC_UNAVAILABLE);
    expect(await requestContextPack(socket, { secret, coreOnly: true, bankOnly: true }, { timeoutMs: 2_000 })).toMatchObject({ ok: true });
    expect(await banked()).toBe(0);
  }, 60_000);

  test('it answers a fixed list of requests: a kind it does not know, or one a server learns later, gets nothing', async () => {
    await openReader();
    const secret = readIpcSecret(brain)!, base = { protocol: 2, secret, sessionId: 's1' };
    for (const kind of ['pushed_block', 'memory_outcome', 'sync_start', 'sync_nudge', 'sweep_start', 'policy_hook', 'no_such_kind', '', null, 7]) {
      expect(await raw({ ...base, kind }), String(kind)).toBeUndefined();
    }
    for (const flags of [{}, { coreOnly: true, librarySlugsOnly: true, libraryAccess: true }, { coreOnly: 'yes' }, { manifestOnly: 1 }]) expect(await raw({ ...base, kind: 'context_pack', ...flags })).toBeUndefined();
    expect(await raw({ ...base, kind: 'context_pack', manifestOnly: true })).toContain('"ok":true');
    expect(await raw({ kind: 'resolve', candidates: [{ display: 'Amber Kiln', query: 'Amber Kiln' }] })).toContain('companies/amber-kiln');
  }, 60_000);

  test('not while a gbrain server has it, and not while another process waits for it', async () => {
    const client = await serve();
    await client.callTool({ name: 'search', arguments: { query: 'Amber Kiln' } });
    expect(await firstLine(start(['context-reader']))).toBe('busy');
    await client.close();
    writeFileSync(wanted, 'someone-else');
    expect(await firstLine(start(['context-reader']))).toBe('busy');
    const old = new Date(Date.now() - 60_000);
    utimesSync(wanted, old, old);
    await openReader();
    expect(existsSync(wanted)).toBe(false);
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

  test('not when gbrain\'s tools use a mounted brain here', async () => {
    env.GBRAIN_BRAIN_ID = 'team-example';
    try { expect(await firstLine(start(['context-reader']))).toBe('closed'); } finally { delete env.GBRAIN_BRAIN_ID; }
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
    expect(someoneWaits(brain)).toBe(false);
  }, 60_000);

  test('a repair of the brain, which looks at the holder itself', async () => {
    const reader = await openReader();
    const look = await cli(['pglite-repair', '--dry-run', '--json']);
    expect(JSON.parse(look.out).diagnosis).toMatchObject({ lockHeld: false, lockHolderPid: null });
    expect(await reader.exited).toBe(0);
    expect(JSON.parse((await cli(['pglite-repair', '--dry-run', '--json'])).out)).toEqual(JSON.parse(look.out));
  }, 60_000);

  test('a process that gives up takes back only its own request, whoever asked first', () => {
    for (const first of ['other', 'mine']) {
      if (first === 'other') writeFileSync(wanted, 'the-holder');
      wantBrain(brain, 'the-holder');
      if (first === 'mine') writeFileSync(wanted, 'the-holder');
      stopWaiting(brain);
      expect(askedToLeave(brain, 'the-holder')).toBe(true);
      rmSync(wanted);
      expect(someoneWaits(brain)).toBe(false);
    }
  });

  test('several at the same time', async () => {
    await openReader();
    const runs = await Promise.all(['one', 'two', 'three'].map(n => cli(['put', `notes/${n}`], `---\ntitle: Note ${n}\n---\n\nText ${n}.\n`)));
    expect(runs.map(r => r.code), runs.map(r => r.err).join('\n')).toEqual([0, 0, 0]);
  }, 60_000);

  test('after the answer it gave last and that answer\'s statistics', async () => {
    const shown = () => inBrain(async e => (await e.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM context_volunteer_events'))[0]!.n);
    const before = await shown();
    const reader = await openReader();
    expect(await ask()).not.toBeNull();
    const asked = Array.from({ length: 8 }, () => ask());
    await releaseLock(await acquireLock(brain, { timeoutMs: 0 }));
    expect(await reader.exited).toBe(0);
    const answered = (await Promise.all(asked)).filter(a => a !== IPC_UNAVAILABLE && a !== null).length;
    expect(await shown()).toBe(before + 1 + answered);
  }, 60_000);
});

describe('when the owner puts another brain in its place', () => {
  beforeEach(openWithServer, 30_000);
  afterAll(openWithServer, 30_000);
  const files = (root: string) => Object.fromEntries((readdirSync(root, { recursive: true }) as string[])
    .filter(name => !name.startsWith('.gbrain') && statSync(join(root, name)).isFile()).sort().map(name => [name, Bun.hash(readFileSync(join(root, name))).toString()]));
  const sh = (command: string) => expect(Bun.spawnSync(['bash', '-c', command]).exitCode, command).toBe(0);

  test.each([
    ['moved away and replaced', () => sh(`mv ${brain} ${brain}.old && cp -a ${brain}.backup ${brain}`)],
    ['deleted and replaced', () => sh(`rm -rf ${brain} && cp -a ${brain}.backup ${brain}`)],
    ['copied over', () => sh(`cp -a ${brain}.backup/. ${brain}/`)],
    ['copied over, the rest only after the reader ended', () => sh(`cp -a ${brain}.backup/base ${brain}/`), () => sh(`cp -a ${brain}.backup/[!b]* ${brain}/`)],
  ] as [string, () => void, (() => void)?][])('%s: the reader writes nothing into it', async (_how, replace, finish) => {
    sh(`rm -rf ${brain}.backup ${brain}.old && cp -a ${brain} ${brain}.backup`);
    const put = await cli(['put', `notes/${crypto.randomUUID()}`], `---\ntitle: Newer\n---\n\n${'Newer than the backup. '.repeat(200)}\n`);
    expect(put.code, put.err).toBe(0);
    const reader = await openReader();
    expect(JSON.stringify(await ask())).toContain('companies/amber-kiln');
    replace();
    const placed = files(`${brain}.backup`);
    reader.stdin.end();
    await reader.exited;
    finish?.();
    expect(files(brain)).toMatchObject(placed);
    const read = await cli(['get', 'companies/amber-kiln']);
    expect(read.code, read.err).toBe(0);
    expect(read.err).not.toMatch(/WAL|repair/i);
  }, 60_000);

  test('it stays open while nobody touches the folder, statistics included', async () => {
    const reader = await openReader();
    for (let i = 0; i < 20; i++) { expect(await ask()).not.toBeNull(); await Bun.sleep(100); }
    expect(reader.exitCode).toBeNull();
  }, 60_000);
});

describe('when something is killed', () => {
  test('a killed reader: the next one and the next command open the brain', async () => {
    // The file that says which lock protocol the brain uses is left alone: half of it would lock everyone out.
    const marker = () => { const { ino, mtimeMs } = statSync(`${brain}.gbrain-owner.json`); return { ino, mtimeMs }; };
    const before = marker();
    const reader = await openReader();
    reader.kill(9);
    await reader.exited;
    await openReader();
    expect(marker()).toEqual(before);
    const list = await cli(['get', 'companies/amber-kiln']);
    expect(list.code, list.err).toBe(0);
  }, 60_000);

  test('a reader told to end closes the brain first', async () => {
    const reader = await openReader();
    reader.kill('SIGTERM');
    expect(await reader.exited).toBe(0);
    expect(existsSync(pgliteLockDirFor(brain))).toBe(false);
  }, 60_000);

  test('a killed parent: the reader ends', async () => {
    const script = `const c = require('node:child_process').spawn('bun', ${JSON.stringify(['--no-env-file', CLI, 'context-reader'])}, { stdio: ['pipe', 'pipe', 'pipe'] }); c.stdout.once('data', () => console.log(c.pid)); setInterval(() => {}, 1000);`;
    const parent = Bun.spawn(['node', '-e', script], { cwd: home, env, stdin: 'ignore', stdout: 'pipe', stderr: 'ignore' });
    const { value } = await parent.stdout.getReader().read();
    const pid = Number(new TextDecoder().decode(value));
    parent.kill(9);
    await parent.exited;
    const alive = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
    for (let i = 0; i < 100 && alive(); i++) await Bun.sleep(50);
    expect(alive()).toBe(false);
    expect(existsSync(pgliteLockDirFor(brain))).toBe(false); // it closed the brain; it did not die on its broken log pipe
    expect(await socketHasLiveListener(resolveSocketPath(brain))).toBe(false);
  }, 60_000);
});

describe('the OpenClaw plugin', () => {
  const entry = { command: 'bun', args: ['--no-env-file', CLI, 'serve', '--surface', 'core'] };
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
    const own = readerCommand({ command: 'bun', args: ['cli.ts', 'serve', '--surface', 'core'], env: { GBRAIN_HOME: '/mine/', GBRAIN_SOURCE: 'notes-example' } }, { GBRAIN_HOME: '/mine', PATH: '/bin' })!;
    expect([own.file, ...own.args]).toEqual(['bun', 'cli.ts', 'context-reader']);
    expect(own.env).toMatchObject({ GBRAIN_HOME: '/mine/', GBRAIN_SOURCE: 'notes-example' });
    expect(own.env.PATH).toContain(join('.local', 'bin'));
    expect(readerCommand(undefined)).toMatchObject({ file: 'gbrain', args: ['context-reader'] });
    expect(readerCommand({ command: 'npx', args: ['mcp-remote'] })?.file).toBe('gbrain');
  });

  test('no reader when that entry serves another brain than the plugin reads', () => {
    const at = (args: string[], own: Record<string, string> = {}) => readerCommand({ command: 'gbrain', args, env: own }, { GBRAIN_HOME: '/mine' });
    expect(at(['serve'])).not.toBeNull();
    expect(at(['serve'], { GBRAIN_HOME: '/other' })).toBeNull();
    expect(readerCommand({ command: 'gbrain', args: ['serve'], env: { HOME: '/other' } }, { HOME: '/mine' })).toBeNull();
    expect(at(['serve'], { GBRAIN_BRAIN_ID: 'team-example' })).toBeNull();
    expect(at(['serve'], { DATABASE_URL: 'postgresql://localhost/example' })).toBeNull();
    expect(at(['serve', '--brain', 'team-example'])).toBeNull();
    expect(at(['--brain=team-example', 'serve'])).toBeNull();
  });
});
