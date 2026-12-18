/**
 * #6543 C1 on the PGLite owner lane: a CLI sync on a managed brain implies `--no-pull`, also when a live owner process
 * (an agent's `gbrain serve`) holds the PGLite brain and the CLI hands the sync to it before it can read the mode.
 * Without the owner the same command imports the checkout's HEAD; with it, it used to fail with
 * writer_coordinator_required ("add --no-pull"), exit 1.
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

const home = mkdtempSync(join(tmpdir(), 'gbrain-owner-implied-no-pull-'));
const root = join(home, 'repo'), databasePath = join(home, 'db');
const config = { engine: 'pglite' as const, database_path: databasePath };
const env = { ...process.env, GBRAIN_HOME: home, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined, GBRAIN_BRAIN_ID: 'host',
  GBRAIN_SOURCE: 'workspace', GBRAIN_NO_BANNER: '1', GBRAIN_BACKUP_CHECK: '0', GBRAIN_SWEEP: '0', GBRAIN_SKIP_STARTUP_HOOKS: '1', GBRAIN_SYNC_FAILURES_DIR: home };
let owner: ReturnType<typeof Bun.spawn> | undefined;
let stderr = '';
const readers: Promise<void>[] = [];

function commit(file: string, text: string): void {
  writeFileSync(join(root, file), text);
  execFileSync('git', ['-C', root, 'add', '.']);
  execFileSync('git', ['-C', root, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', 'commit', '-qm', file]);
}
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
async function cli(args: string[]) {
  const child = Bun.spawn([process.execPath, join(import.meta.dir, '../src/cli.ts'), ...args], { cwd: home, env, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
  const timer = setTimeout(() => child.kill('SIGKILL'), 45_000);
  try { const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]); return { out, err, code }; }
  finally { clearTimeout(timer); }
}

beforeAll(async () => {
  mkdirSync(join(home, '.gbrain'), { recursive: true }); mkdirSync(root);
  writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify(config));
  execFileSync('git', ['init', '-q', root]);
  commit('a.md', 'A first observation, committed before the owner starts.\n');
  const setup = new PGLiteEngine();
  await withEnv(env, async () => {
    await setup.connect(config); await setup.initSchema();
    await setup.setConfig('search.mcp_keyword_only', 'true');
    await setup.executeRaw("INSERT INTO sources(id,name,local_path,config) VALUES('workspace','workspace',$1,'{}')", [root]);
    await claimWorktree(setup, 'workspace', root); await registerLocalWriter(setup, 'cli'); await registerLocalWriter(setup, 'stdio');
    await setup.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
    await setup.disconnect();
  });
  owner = Bun.spawn([process.execPath, join(import.meta.dir, 'fixtures/persistence-stdio-owner.ts')], { cwd: home, env, stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' });
  readers.push(drain(owner.stdout as ReadableStream<Uint8Array>, () => {}), drain(owner.stderr as ReadableStream<Uint8Array>, s => { stderr += s; }));
  await until(async () => { try { await requestPersistenceCapabilities(persistenceSocketPathForConfig(config)!, 250); return true; } catch { return false; } });
}, 120_000);
afterAll(async () => {
  if (owner) { owner.kill('SIGTERM'); const timer = setTimeout(() => owner?.kill('SIGKILL'), 10_000); await owner.exited; clearTimeout(timer); }
  await Promise.allSettled(readers);
  rmSync(home, { recursive: true, force: true });
}, 30_000);

test('`gbrain sync --source <id>` beside a live PGLite owner imports the checkout HEAD with --no-pull implied, as without the owner', async () => {
  expect(inspectLockHolder(databasePath)).toMatchObject({ held: true });
  const synced = await cli(['sync', '--source', 'workspace', '--json', '--no-hard-deadline']);
  expect(synced.err).not.toContain('writer_coordinator_required');
  expect({ code: synced.code }).toEqual({ code: 0 });
  expect(JSON.parse(synced.out)).toMatchObject({ source_id: 'workspace', sync_status: 'first_sync', added: 1 });
  expect(synced.err).toContain('registered PGLite owner');
  const notices = synced.err.split('\n').filter(line => line.includes('--no-pull is implied'));
  expect(notices).toHaveLength(1);
  expect(notices[0]).toContain('gbrain sources refresh workspace');
  expect(synced.out).not.toContain('--no-pull is implied');
}, 90_000);

test('an explicit --no-pull through the owner still imports a new commit and prints no implied notice', async () => {
  commit('b.md', 'A second observation, committed while the owner holds the brain.\n');
  const synced = await cli(['sync', '--source', 'workspace', '--no-pull', '--json', '--no-hard-deadline']);
  expect({ code: synced.code, err: synced.code === 0 ? '' : synced.err }).toEqual({ code: 0, err: '' });
  const result = JSON.parse(synced.out);
  expect(result.source_id).toBe('workspace');
  expect(result.added).toBeGreaterThanOrEqual(1);
  expect(synced.err).not.toContain('--no-pull is implied');
}, 90_000);
