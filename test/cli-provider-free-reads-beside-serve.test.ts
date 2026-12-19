/**
 * G8 / GST-5927: beside a live PGLite owner (an agent's `gbrain serve`), the CLI runs reads in the owner unless a read
 * setting differs, because the owner would answer with its own settings. A provider key set in the shell and not in
 * the serve (or the reverse) cannot change a read that calls no model or embedding provider, yet it refused `list`,
 * `tags`, `links`, `backlinks`, `timeline` and the other plain listings, and on PGLite the refusal is pglite_busy
 * ("Fix: kill <pid>") because the serve holds the brain. Reads that use a provider, and differing read settings, still
 * refuse as before (test/cli-reads-under-live-serve.serial.test.ts pins that).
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

const home = mkdtempSync(join(tmpdir(), 'gbrain-provider-free-reads-'));
const root = join(home, 'repo'), databasePath = join(home, 'db');
const config = { engine: 'pglite' as const, database_path: databasePath, embedding_disabled: true };
// No provider credential on either side unless a case adds one, whatever the runner's environment holds.
const base: Record<string, string | undefined> = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/(_API_KEY|_TOKEN|_SECRET)$/.test(k)));
const env = { ...base, GBRAIN_HOME: home, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined, GBRAIN_BRAIN_ID: 'host',
  GBRAIN_SOURCE: 'workspace', GBRAIN_NO_BANNER: '1', GBRAIN_BACKUP_CHECK: '0', GBRAIN_SWEEP: '0', GBRAIN_SKIP_STARTUP_HOOKS: '1', GBRAIN_SYNC_FAILURES_DIR: home };
/** A provider key the shell has and the serve does not. */
const shellKey = { OPENAI_API_KEY: 'synthetic-placeholder' };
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
async function cli(args: string[], extra: Record<string, string> = {}, stdin?: string) {
  const child = Bun.spawn([process.execPath, join(import.meta.dir, '../src/cli.ts'), ...args],
    { cwd: home, env: { ...env, ...extra }, stdin: stdin === undefined ? 'ignore' : new TextEncoder().encode(stdin), stdout: 'pipe', stderr: 'pipe' });
  const timer = setTimeout(() => child.kill('SIGKILL'), 45_000);
  try { const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]); return { out, err, code }; }
  finally { clearTimeout(timer); }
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
  for (const [slug, body] of [['notes/beta', 'Beta, linked from alpha.'], ['notes/alpha', 'Alpha bravo, see [[notes/beta]].']] as const) {
    const put = await cli(['put', slug], {}, `---\ntitle: ${slug}\ntags: [example]\n---\n# ${slug}\n\n${body}\n`);
    if (put.code !== 0) throw new Error(`setup put failed: ${put.err}`);
  }
}, 120_000);
afterAll(async () => {
  if (owner) { owner.kill('SIGTERM'); const timer = setTimeout(() => owner?.kill('SIGKILL'), 10_000); await owner.exited; clearTimeout(timer); }
  await Promise.allSettled(readers);
  rmSync(home, { recursive: true, force: true });
}, 30_000);

test('plain listings answer through the serve when only a provider key differs, as they do when nothing differs', async () => {
  expect(inspectLockHolder(databasePath)).toMatchObject({ held: true });
  for (const args of [['list'], ['tags', 'notes/alpha'], ['links', 'notes/alpha'], ['backlinks', 'notes/beta'], ['timeline', 'notes/alpha'], ['history', 'notes/alpha']]) {
    const same = await cli(args);
    const keyed = await cli(args, shellKey);
    expect({ args, code: keyed.code, busy: keyed.err.includes('pglite_busy') }).toEqual({ args, code: same.code, busy: false });
    expect(keyed.out).toBe(same.out);
  }
}, 120_000);
