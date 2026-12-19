/**
 * G8 for writes: a CLI write the live PGLite owner runs (an agent's `gbrain serve` holds the brain) prints the notices
 * the same write prints with no owner. Before, only delegated reads asked the owner for them (`with_meta`), so a
 * delegated `put` of a page the content gate quarantined said nothing about it being hidden, `--json` lost `notices`,
 * and a delegated `remember` dropped its `degraded_dedup` notice.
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

const home = mkdtempSync(join(tmpdir(), 'gbrain-delegated-write-notices-'));
const root = join(home, 'repo'), databasePath = join(home, 'db');
const config = { engine: 'pglite' as const, database_path: databasePath };
const env = { ...process.env, GBRAIN_HOME: home, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined, GBRAIN_BRAIN_ID: 'host',
  GBRAIN_SOURCE: 'workspace', GBRAIN_NO_BANNER: '1', GBRAIN_BACKUP_CHECK: '0', GBRAIN_SWEEP: '0', GBRAIN_SKIP_STARTUP_HOOKS: '1', GBRAIN_SYNC_FAILURES_DIR: home };
let owner: ReturnType<typeof Bun.spawn> | undefined;
let stderr = '';
const readers: Promise<void>[] = [];
/** A page the content gate quarantines (junk pattern `captcha_required`). */
const gatePage = (title: string) => `---\ntitle: ${title}\n---\n# ${title}\n\nVerify you are a human. Please complete the security check to continue.\n`;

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
}, 120_000);
afterAll(async () => {
  if (owner) { owner.kill('SIGTERM'); const timer = setTimeout(() => owner?.kill('SIGKILL'), 10_000); await owner.exited; clearTimeout(timer); }
  await Promise.allSettled(readers);
  rmSync(home, { recursive: true, force: true });
}, 30_000);

test('a delegated `put` of a page the content gate quarantines carries the page_quarantined notice, in --json and on stderr', async () => {
  expect(inspectLockHolder(databasePath)).toMatchObject({ held: true });
  const json = await cli(['put', 'notes/gate-json', '--json'], gatePage('Gate json'));
  expect({ code: json.code }).toEqual({ code: 0 });
  const doc = JSON.parse(json.out);
  expect(doc.quarantined).toMatchObject({ reason: 'junk_pattern' });
  expect((doc.notices ?? []).map((n: { code?: string }) => n.code)).toContain('page_quarantined');
  const human = await cli(['put', 'notes/gate-human'], gatePage('Gate human'));
  expect({ code: human.code }).toEqual({ code: 0 });
  expect(human.err).toContain('[page_quarantined]');
}, 90_000);

test('a delegated `remember` keeps its notices on stderr', async () => {
  const saved = await cli(['remember', '--fact', 'Alice Example likes jasmine tea', '--entity', 'people/alice-example', '--provenance', 'synthetic, 2026-12-17']);
  expect({ code: saved.code }).toEqual({ code: 0 });
  expect(saved.out).toContain('remembered as fact');
  // No embedding provider is configured here, so the write reports degraded duplicate detection, as it does with no owner.
  expect(saved.err).toContain('[degraded_dedup]');
}, 90_000);
