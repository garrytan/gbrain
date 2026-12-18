/**
 * A live PGLite owner (an agent's `gbrain serve`) that is busy for longer than the CLI's 2 s capabilities probe — PGLite
 * runs each statement on the owner's only thread, so another client's long doctor or search holds every answer back —
 * is not a gone owner. Before, the CLI gave up after the first probe with owner_unavailable ("the acknowledgment was
 * lost") and exit 1, for reads and for writes it never sent. The owner is stopped here with SIGSTOP, which is what a
 * blocked event loop looks like from the socket: the connection is accepted, the request is buffered, no answer comes.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { claimWorktree } from '../src/core/persistence/ownership.ts';
import { registerLocalWriter } from '../src/core/persistence/identity.ts';
import { inspectLockHolder } from '../src/core/pglite-lock.ts';
import { persistenceSocketPathForConfig, requestPersistenceCapabilities } from '../src/core/persistence/ipc.ts';
import { withEnv } from './helpers/with-env.ts';

const home = mkdtempSync(join(tmpdir(), 'gbrain-busy-owner-'));
const root = join(home, 'repo'), databasePath = join(home, 'db');
const config = { engine: 'pglite' as const, database_path: databasePath };
const env = { ...process.env, GBRAIN_HOME: home, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined, GBRAIN_BRAIN_ID: 'host',
  GBRAIN_SOURCE: 'workspace', GBRAIN_NO_BANNER: '1', GBRAIN_BACKUP_CHECK: '0', GBRAIN_SWEEP: '0', GBRAIN_SKIP_STARTUP_HOOKS: '1', GBRAIN_SYNC_FAILURES_DIR: home };
/** Longer than the CLI's startup plus its 2 s probe, so the probe is sent while the owner does not answer. */
const BUSY_MS = 8_000;
let owner: ReturnType<typeof Bun.spawn> | undefined;
let stderr = '';
const readers: Promise<void>[] = [];

async function drain(stream: ReadableStream<Uint8Array>, append: (text: string) => void) {
  const decoder = new TextDecoder(), reader = stream.getReader();
  try { for (;;) { const next = await reader.read(); if (next.done) return; append(decoder.decode(next.value)); } } finally { reader.releaseLock(); }
}
async function until(check: () => Promise<boolean>, ms = 60_000) {
  const deadline = performance.now() + ms;
  while (performance.now() < deadline) {
    if (await check()) return;
    if (owner?.exitCode !== null && owner?.exitCode !== undefined) throw new Error(`Owner exited: ${stderr}`);
    await new Promise(r => setTimeout(r, 50));
  }
  throw new Error(`Owner did not become ready: ${stderr}`);
}
async function cli(args: string[], stdin?: string) {
  const child = Bun.spawn([process.execPath, join(import.meta.dir, '../src/cli.ts'), ...args],
    { cwd: home, env, stdin: stdin === undefined ? 'ignore' : new TextEncoder().encode(stdin), stdout: 'pipe', stderr: 'pipe' });
  const timer = setTimeout(() => child.kill('SIGKILL'), 80_000);
  try { const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]); return { out, err, code }; }
  finally { clearTimeout(timer); }
}
/** Runs `args` while the owner does not answer for BUSY_MS. */
async function whileOwnerBusy(args: string[], stdin?: string) {
  owner!.kill('SIGSTOP');
  const resume = setTimeout(() => owner!.kill('SIGCONT'), BUSY_MS);
  try { return await cli(args, stdin); } finally { clearTimeout(resume); owner!.kill('SIGCONT'); }
}

beforeAll(async () => {
  mkdirSync(join(home, '.gbrain'), { recursive: true }); mkdirSync(root);
  writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify(config));
  execFileSync('git', ['init', '-q', root]);
  writeFileSync(join(root, 'seed.md'), 'A seed observation.\n');
  execFileSync('git', ['-C', root, 'add', '.']);
  execFileSync('git', ['-C', root, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', 'commit', '-qm', 'seed']);
  const setup = new PGLiteEngine();
  await withEnv(env, async () => {
    await setup.connect(config); await setup.initSchema();
    await setup.executeRaw("INSERT INTO sources(id,name,local_path,config) VALUES('workspace','workspace',$1,'{}')", [root]);
    await claimWorktree(setup, 'workspace', root); await registerLocalWriter(setup, 'cli'); await registerLocalWriter(setup, 'stdio');
    await setup.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
    await setup.disconnect();
  });
  owner = Bun.spawn([process.execPath, join(import.meta.dir, 'fixtures/persistence-stdio-owner.ts')], { cwd: home, env, stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' });
  readers.push(drain(owner.stdout as ReadableStream<Uint8Array>, () => {}), drain(owner.stderr as ReadableStream<Uint8Array>, s => { stderr += s; }));
  await until(async () => { try { await requestPersistenceCapabilities(persistenceSocketPathForConfig(config)!, 250); return true; } catch { return false; } });
  const put = await cli(['put', 'notes/alpha'], '---\ntitle: Alpha\n---\n# Alpha\n\nWritten while the owner answers.\n');
  if (put.code !== 0) throw new Error(`setup put failed: ${put.err}`);
}, 120_000);
afterAll(async () => {
  if (owner) { owner.kill('SIGCONT'); owner.kill('SIGTERM'); const timer = setTimeout(() => owner?.kill('SIGKILL'), 10_000); await owner.exited; clearTimeout(timer); }
  await Promise.allSettled(readers);
  rmSync(home, { recursive: true, force: true });
}, 30_000);

test.skipIf(process.platform === 'win32')('a read waits for a busy owner instead of failing with owner_unavailable', async () => {
  expect(inspectLockHolder(databasePath)).toMatchObject({ held: true, pid: owner!.pid });
  const read = await whileOwnerBusy(['get', 'notes/alpha']);
  expect(read.err).not.toContain('owner is unavailable');
  expect({ code: read.code }).toEqual({ code: 0 });
  expect(read.out).toContain('Written while the owner answers.');
}, 90_000);

test.skipIf(process.platform === 'win32')('a write waits for a busy owner and commits', async () => {
  const write = await whileOwnerBusy(['put', 'notes/beta'], '---\ntitle: Beta\n---\n# Beta\n\nWritten while the owner was busy.\n');
  expect(write.err).not.toContain('acknowledgment was lost');
  expect({ code: write.code }).toEqual({ code: 0 });
  const read = await cli(['get', 'notes/beta']);
  expect(read.out).toContain('Written while the owner was busy.');
}, 90_000);
