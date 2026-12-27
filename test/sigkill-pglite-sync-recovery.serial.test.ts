/**
 * GST-5088 Bug 2: post-SIGKILL recovery on persistent PGLite brains.
 *
 * Proves three invariants:
 *   1. A real child process killed with SIGKILL (exit 137) while holding
 *      gbrain_cycle_locks (gbrain-fs:* and gbrain-sync:*) on a persistent
 *      PGLite datastore does not block an immediate retry of `gbrain sync`
 *      — even within the 60s PID-reuse grace, across container hostnames, or
 *      when the dead PID is reused.
 *   2. A real child process killed with SIGKILL while holding a kernel-v1
 *      `gbrain serve` lock leaves `.gbrain-lock/lock` behind; even when its
 *      PID is reused by a live unrelated process, `inspectLockHolder`,
 *      `probeLivePgliteHolder`, `gbrain sources list`, and `gbrain sync
 *      --strategy code` verify the OS kernel lock is free and succeed.
 *   3. Mutual exclusion is preserved when a LIVE process genuinely holds the
 *      PGLite kernel lock or when the SAME running process holds a DB lock.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { PgliteClosingError, registerPgliteReopen } from '../src/core/pglite-lifecycle.ts';
import { inspectLock, reapDeadHolderLocks, tryAcquireDbLock } from '../src/core/db-lock.ts';
import { runBreakLock } from '../src/core/sync-lock.ts';
import { acquireLock, inspectLockHolder, LiveServeLockError, peekLock, releaseLock } from '../src/core/pglite-lock.ts';
import { probeLivePgliteHolder } from '../src/core/bootstrap/uninstall.ts';
import { makeGitFixture } from './helpers/git-fixture.ts';

const REPO = fileURLToPath(new URL('..', import.meta.url)).replace(/\/$/, '');
const roots: string[] = [];
const children: Bun.Subprocess[] = [];

function makeRoot(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  roots.push(dir);
  return dir;
}

afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.exitCode === null) child.kill('SIGKILL');
    await child.exited;
  }
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

async function runCli(
  args: string[],
  env: Record<string, string>,
  cwd = REPO,
  timeoutMs = 120_000,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const base = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !k.startsWith('GBRAIN_')),
  ) as Record<string, string>;
  const proc = Bun.spawn(['bun', 'run', `${REPO}/src/cli.ts`, ...args], {
    cwd,
    env: { ...base, ...env },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const killer = setTimeout(() => {
    try { proc.kill('SIGKILL'); } catch { /* already dead */ }
  }, timeoutMs);
  try {
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { exitCode, stdout, stderr };
  } finally {
    clearTimeout(killer);
  }
}

async function seedCodeRepo(root: string): Promise<string> {
  const repo = join(root, 'code-repo');
  mkdirSync(join(repo, 'src'), { recursive: true });
  await makeGitFixture(repo);
  writeFileSync(join(repo, 'src', 'index.ts'), 'export function greet(name: string): string { return `hello ${name}`; }\n');
  execFileSync('git', ['-C', repo, 'add', '.']);
  execFileSync('git', ['-C', repo, 'commit', '-qm', 'initial code']);
  return repo;
}

function writePgliteConfig(home: string): string {
  const gbrainDir = join(home, '.gbrain');
  const dataDir = join(gbrainDir, 'brain.pglite');
  mkdirSync(gbrainDir, { recursive: true });
  writeFileSync(
    join(gbrainDir, 'config.json'),
    JSON.stringify({
      engine: 'pglite',
      database_path: dataDir,
      embedding_dimensions: 1536,
    }) + '\n',
  );
  return dataDir;
}

describe('GST-5088 Bug 2: post-SIGKILL stale lock recovery on persistent PGLite', () => {
  test('immediate gbrain sync retry recovers after SIGKILL leaves stranded gbrain_cycle_locks rows (young, cross-host, reused PID)', async () => {
    const root = makeRoot('gbrain-sigkill-sync-');
    const home = join(root, 'home');
    const dataDir = writePgliteConfig(home);
    const repo = await seedCodeRepo(root);
    const env = { HOME: home, GBRAIN_HOME: home };

    expect((await runCli(['init', '--migrate-only'], env)).exitCode).toBe(0);
    expect((await runCli(['sources', 'add', 'code-src', '--path', repo, '--federated'], env)).exitCode).toBe(0);

    // Spawn a real child process that opens the persistent PGLite brain,
    // acquires the sync + filesystem locks (simulating mid-sync execution with
    // both a young same-host lock and a foreign-container/reused-PID lock),
    // and gets SIGKILL'd (exit 137) before any cleanup handler can run.
    const readyFile = join(root, 'lock-ready');
    const workerScript = join(root, 'sigkill-sync-holder.ts');
    writeFileSync(workerScript, `
      import { createHash } from 'node:crypto';
      import { realpathSync, writeFileSync } from 'node:fs';
      import { PGLiteEngine } from ${JSON.stringify(join(REPO, 'src/core/pglite-engine.ts'))};
      import { tryAcquireDbLock, syncLockId } from ${JSON.stringify(join(REPO, 'src/core/db-lock.ts'))};
      const engine = new PGLiteEngine();
      await engine.connect({ engine: 'pglite', database_path: ${JSON.stringify(dataDir)} });
      const syncLock = await tryAcquireDbLock(engine, syncLockId('code-src'), 30);
      if (!syncLock) throw new Error('expected sync lock');
      const fsKey = 'gbrain-fs:' + createHash('sha256').update(JSON.stringify(realpathSync(${JSON.stringify(repo)}))).digest('hex');
      // Simulate a foreign container hostname + reused PID on the fs lock too.
      await engine.executeRaw(
        \`INSERT INTO gbrain_cycle_locks (id, holder_pid, holder_host, acquired_at, ttl_expires_at, last_refreshed_at)
         VALUES ($1, $2, 'previous-container-host', NOW(), NOW() + INTERVAL '30 minutes', NOW())\`,
        [fsKey, ${process.pid}],
      );
      writeFileSync(${JSON.stringify(readyFile)}, String(process.pid));
      await new Promise(() => {});
    `);
    const child = Bun.spawn(['bun', 'run', workerScript], { env: { ...process.env, ...env }, stdout: 'pipe', stderr: 'pipe' });
    children.push(child);
    const deadline = performance.now() + 30_000;
    while (!existsSync(readyFile) && child.exitCode === null && performance.now() < deadline) await delay(25);
    expect(existsSync(readyFile)).toBe(true);

    child.kill('SIGKILL');
    expect(await child.exited).toBe(137);

    // Retry immediately (<2s after SIGKILL) with the exact gstack-gbrain-sync command.
    const retry = await runCli(['sync', '--strategy', 'code', '--source', 'code-src', '--no-pull', '--full', '--yes', '--no-embed'], env);
    if (retry.exitCode !== 0) {
      console.error('retry stdout:', retry.stdout);
      console.error('retry stderr:', retry.stderr);
    }
    expect(retry.exitCode).toBe(0);

    // Verify clean state after recovery: locks released and code page indexed.
    const engine = new PGLiteEngine();
    await engine.connect({ engine: 'pglite', database_path: dataDir });
    try {
      expect(await inspectLock(engine, 'gbrain-sync:code-src')).toBeNull();
      const pages = await engine.executeRaw<{ slug: string }>(
        `SELECT slug FROM pages WHERE source_id = 'code-src' AND deleted_at IS NULL`,
      );
      expect(pages.length).toBeGreaterThan(0);
    } finally {
      await engine.disconnect();
    }
  }, 180_000);

  test('post-SIGKILL stale kernel-v1 serve metadata with reused PID does not block inspection, sources list, or sync --strategy code', async () => {
    const root = makeRoot('gbrain-sigkill-serve-');
    const home = join(root, 'home');
    const dataDir = writePgliteConfig(home);
    const repo = await seedCodeRepo(root);
    const env = { HOME: home, GBRAIN_HOME: home };

    expect((await runCli(['init', '--migrate-only'], env)).exitCode).toBe(0);
    expect((await runCli(['sources', 'add', 'code-src', '--path', repo, '--federated'], env)).exitCode).toBe(0);

    // Real child holds a kernel-v1 serve lock, then dies via SIGKILL (exit 137).
    const ready = join(root, 'serve-ready');
    const child = Bun.spawn([process.execPath, '--no-env-file', resolve(REPO, 'test/fixtures/pglite-lock-process.ts'), dataDir, ready, 'serve'], {
      stdin: 'pipe', stdout: 'pipe', stderr: 'pipe',
    });
    children.push(child);
    const deadline = performance.now() + 10_000;
    while (!existsSync(ready) && child.exitCode === null && performance.now() < deadline) await delay(10);
    expect(existsSync(ready)).toBe(true);

    child.kill('SIGKILL');
    expect(await child.exited).toBe(137);

    // Simulate container PID reuse: stale .gbrain-lock/lock still exists with
    // protocol='kernel-v1' and subcommand='serve', and its PID now matches a
    // live unrelated process (this test runner's PID).
    const metaPath = join(dataDir, '.gbrain-lock', 'lock');
    const stale = JSON.parse(readFileSync(metaPath, 'utf8'));
    expect(stale.protocol).toBe('kernel-v1');
    writeFileSync(metaPath, JSON.stringify({ ...stale, pid: process.pid }));

    // Kernel lock is free, so read-only probes must NOT report a live serve holder.
    expect(inspectLockHolder(dataDir).held).toBe(false);
    expect(peekLock(dataDir).held).toBe(false);
    expect(probeLivePgliteHolder(dataDir)).toBeNull();

    // CLI commands that previously tried to delegate to the phantom serve must succeed.
    const listed = await runCli(['sources', 'list', '--json'], env);
    expect(listed.exitCode).toBe(0);
    const synced = await runCli(['sync', '--strategy', 'code', '--source', 'code-src', '--no-pull', '--full', '--yes', '--no-embed'], env);
    expect(synced.exitCode).toBe(0);
  }, 180_000);

  test('mutual exclusion is preserved while a live process holds the PGLite kernel lock or this process holds a DB lock', async () => {
    const root = makeRoot('gbrain-live-lock-');
    const dataDir = join(root, 'brain.pglite');
    const ready = join(root, 'live-ready');

    // 1. Live child holding a kernel-v1 serve lock must be reported as held and block acquireLock.
    const child = Bun.spawn([process.execPath, '--no-env-file', resolve(REPO, 'test/fixtures/pglite-lock-process.ts'), dataDir, ready, 'serve'], {
      stdin: 'pipe', stdout: 'pipe', stderr: 'pipe',
    });
    children.push(child);
    const deadline = performance.now() + 10_000;
    while (!existsSync(ready) && child.exitCode === null && performance.now() < deadline) await delay(10);
    expect(existsSync(ready)).toBe(true);

    expect(inspectLockHolder(dataDir)).toMatchObject({ held: true, serve: true, pid: child.pid });
    expect(peekLock(dataDir)).toMatchObject({ held: true, isServe: true, pid: child.pid });
    expect(probeLivePgliteHolder(dataDir)).toMatchObject({ pid: child.pid, serve: true, isSelf: false });
    await expect(acquireLock(dataDir, { timeoutMs: 50 })).rejects.toBeInstanceOf(LiveServeLockError);

    child.kill('SIGKILL');
    expect(await child.exited).toBe(137);

    // 2. Explicit --break-lock also clears an abandoned pre-open lock on persistent PGLite.
    const brHome = join(root, 'break-home');
    const brDataDir = writePgliteConfig(brHome);
    const brEnv = { HOME: brHome, GBRAIN_HOME: brHome };
    expect((await runCli(['init', '--migrate-only'], brEnv)).exitCode).toBe(0);
    const seedBreak = new PGLiteEngine();
    await seedBreak.connect({ engine: 'pglite', database_path: brDataDir });
    await seedBreak.executeRaw(
      `INSERT INTO gbrain_cycle_locks (id, holder_pid, holder_host, acquired_at, ttl_expires_at, last_refreshed_at)
       VALUES ('gbrain-sync:default', $1, 'prior-container', NOW(), NOW() + INTERVAL '30 minutes', NOW())`,
      [process.pid],
    );
    await seedBreak.disconnect();
    const broken = await runCli(['sync', '--break-lock', '--source', 'default', '--json'], brEnv);
    expect(broken.exitCode).toBe(0);
    expect(JSON.parse(broken.stdout)).toMatchObject({ status: 'broken', reason: 'pglite_abandoned_pre_open' });

    // 3. A migrated directory with an explicit legacy holder (no protocol: 'kernel-v1')
    //    must NOT let a free kernel lock disprove a live legacy PID (protects uninstall).
    const legacyLockFile = join(dataDir, '.gbrain-lock', 'lock');
    const savedKernelLockMeta = readFileSync(legacyLockFile, 'utf8');
    try {
      writeFileSync(legacyLockFile, JSON.stringify({
        pid: process.pid,
        acquired_at: Date.now(),
        refreshed_at: Date.now(),
        command: 'gbrain serve',
        argv: ['gbrain', 'serve'],
        subcommand: 'serve',
      }));
      expect(inspectLockHolder(dataDir)).toMatchObject({ held: true, pid: process.pid, serve: true });
      expect(probeLivePgliteHolder(dataDir)).toMatchObject({ pid: process.pid, serve: true });
    } finally {
      writeFileSync(legacyLockFile, savedKernelLockMeta);
    }

    // 4. Opening a brand-new persistent PGLite datastore before initSchema (no gbrain_cycle_locks table)
    //    must not scribble process.exitCode, and non-sync lock families (company-brain:*, gbrain-embedding-migration)
    //    must keep their explicit grace/TTL contract on reopen while gbrain-sync:* reclaims immediately.
    const engine = new PGLiteEngine();
    try {
      process.exitCode = 0;
      await engine.connect({ engine: 'pglite', database_path: dataDir });
      expect(Number(process.exitCode ?? 0)).toBe(0);
      await engine.initSchema();
      await engine.executeRaw(
        `INSERT INTO gbrain_cycle_locks (id, holder_pid, holder_host, acquired_at, ttl_expires_at, last_refreshed_at)
         VALUES ('company-brain:wiki', $1, 'prior-container', NOW(), NOW() + INTERVAL '30 minutes', NOW()),
                ('gbrain-embedding-migration', $1, 'prior-container', NOW(), NOW() + INTERVAL '30 minutes', NOW()),
                ('gbrain-sync:reopen-check', $1, 'prior-container', NOW(), NOW() + INTERVAL '30 minutes', NOW())`,
        [process.pid],
      );
      await engine.disconnect();
      await engine.connect({ engine: 'pglite', database_path: dataDir });
      try {
        expect(await tryAcquireDbLock(engine, 'company-brain:wiki', 30)).toBeNull();
        expect(await tryAcquireDbLock(engine, 'gbrain-embedding-migration', 30)).toBeNull();
        const reclaimedSync = await tryAcquireDbLock(engine, 'gbrain-sync:reopen-check', 30);
        expect(reclaimedSync).not.toBeNull();
        await reclaimedSync!.release();
      } finally {
        await engine.executeRaw(`DELETE FROM gbrain_cycle_locks WHERE id IN ('company-brain:wiki', 'gbrain-embedding-migration')`);
      }

      // 5. Once open on a persistent PGLite engine, an active in-process DB lock is NEVER stolen,
      //    even across engine.reconnect().
      const first = await tryAcquireDbLock(engine, 'gbrain-sync:live-inproc', 30);
      expect(first).not.toBeNull();
      const contender = await tryAcquireDbLock(engine, 'gbrain-sync:live-inproc', 30);
      expect(contender).toBeNull();
      await engine.reconnect();
      expect(await first!.refresh()).toBe(true);
      expect(await tryAcquireDbLock(engine, 'gbrain-sync:live-inproc', 30)).toBeNull();
      await first!.release();
      const afterRelease = await tryAcquireDbLock(engine, 'gbrain-sync:live-inproc', 30);
      expect(afterRelease).not.toBeNull();
      await afterRelease!.release();
    } finally {
      await engine.disconnect();
    }
  }, 120_000);

  test('persistent PGLite reconnect handles concurrency, close timeout, re-entrant stops, and close failure without leaking ownership', async () => {
    const root = makeRoot('gbrain-reconnect-edge-');

    // A. Two concurrent reconnect() calls share one retained-lock cycle and both resolve with a usable DB.
    const concDir = join(root, 'conc.pglite');
    const concEngine = new PGLiteEngine();
    await concEngine.connect({ engine: 'pglite', database_path: concDir });
    await concEngine.initSchema();
    try {
      const a = concEngine.reconnect().then(() => concEngine.executeRaw<{ n: number }>('SELECT 1 AS n'));
      const b = concEngine.reconnect().then(() => concEngine.executeRaw<{ n: number }>('SELECT 2 AS n'));
      const [ra, rb] = await Promise.all([a, b]);
      expect(ra[0]?.n).toBe(1);
      expect(rb[0]?.n).toBe(2);
    } finally {
      await concEngine.disconnect();
    }

    // B. A stalled retained close or re-entrant before-disconnect stop rejects at GBRAIN_PGLITE_CLOSE_TIMEOUT_MS
    //    while keeping the kernel lock held until the underlying close settles, and never reopens after timeout.
    const prevTimeout = process.env.GBRAIN_PGLITE_CLOSE_TIMEOUT_MS;
    process.env.GBRAIN_PGLITE_CLOSE_TIMEOUT_MS = '1000';
    try {
      const stallDir = join(root, 'stall.pglite');
      const stallEngine = new PGLiteEngine();
      await stallEngine.connect({ engine: 'pglite', database_path: stallDir });
      await stallEngine.initSchema();
      let releaseGate!: () => void;
      const gate = new Promise<void>(r => { releaseGate = r; });
      const unreg = stallEngine.registerBeforeDisconnect(() => gate);
      try {
        await expect(stallEngine.reconnect()).rejects.toBeInstanceOf(PgliteClosingError);
        // Kernel lock stays held while the stalled close is still pending, and a competing disconnect does not hang.
        expect(inspectLockHolder(stallDir).held).toBe(true);
        await expect(stallEngine.disconnect()).rejects.toBeInstanceOf(PgliteClosingError);
      } finally {
        unreg();
        releaseGate();
      }
      // Once the underlying close finishes, ownership is released and reconnect does not reopen behind the caller's back.
      const releaseDeadline = performance.now() + 5_000;
      while (inspectLockHolder(stallDir).held && performance.now() < releaseDeadline) await delay(20);
      expect(inspectLockHolder(stallDir).held).toBe(false);

      // Re-entrant stop barrier awaiting the work that called reconnect() must reject at deadline instead of deadlocking.
      const reentDir = join(root, 'reentrant.pglite');
      const reentEngine = new PGLiteEngine();
      await reentEngine.connect({ engine: 'pglite', database_path: reentDir });
      await reentEngine.initSchema();
      let work!: Promise<void>;
      const unregReent = reentEngine.registerBeforeDisconnect(async () => { await Promise.resolve(); await work.catch(() => {}); });
      try {
        work = reentEngine.reconnect();
        await expect(Promise.race([work, delay(2_500).then(() => 'hung')])).rejects.toBeInstanceOf(PgliteClosingError);
      } finally {
        unregReent();
      }
      const reentDeadline = performance.now() + 5_000;
      while (inspectLockHolder(reentDir).held && performance.now() < reentDeadline) await delay(20);
      expect(inspectLockHolder(reentDir).held).toBe(false);
    } finally {
      if (prevTimeout === undefined) delete process.env.GBRAIN_PGLITE_CLOSE_TIMEOUT_MS;
      else process.env.GBRAIN_PGLITE_CLOSE_TIMEOUT_MS = prevTimeout;
    }

    // C. A disconnect racing a failed native close during reconnect propagates _closePoison and retains the kernel lock.
    const failDir = join(root, 'fail-close.pglite');
    const failEngine = new PGLiteEngine();
    await failEngine.connect({ engine: 'pglite', database_path: failDir });
    await failEngine.initSchema();
    const rawDb = (failEngine as unknown as { _db: { close: () => Promise<void> } })._db;
    const origClose = rawDb.close.bind(rawDb);
    const heldLock = (failEngine as unknown as { _lock: { acquired: boolean } })._lock;
    let triggerFail!: () => void;
    let markCloseEntered!: () => void;
    const closeEntered = new Promise<void>(r => { markCloseEntered = r; });
    const failGate = new Promise<void>(r => { triggerFail = r; });
    rawDb.close = async () => { markCloseEntered(); await failGate; throw new Error('simulated native close failure'); };
    const both = Promise.allSettled([failEngine.reconnect(), failEngine.disconnect()]);
    await closeEntered;
    triggerFail();
    const settled = await both;
    expect(settled.map(r => r.status)).toEqual(['rejected', 'rejected']);
    expect(heldLock.acquired).toBe(true);
    expect(inspectLockHolder(failDir).held).toBe(true);
    // Test cleanup: close raw handle and release lock so the temp dir can be removed cleanly.
    try { await origClose(); } catch {}
    await releaseLock(heldLock as Parameters<typeof releaseLock>[0]);

    // D. A throwing reopen listener during reconnect() must close the reopened DB before releasing the kernel lock.
    const listenerDir = join(root, 'listener-throw.pglite');
    const listenerEngine = new PGLiteEngine();
    await listenerEngine.connect({ engine: 'pglite', database_path: listenerDir });
    await listenerEngine.initSchema();
    const unregThrow = registerPgliteReopen(listenerEngine, () => { throw new Error('reopen listener failed'); });
    try {
      await expect(listenerEngine.reconnect()).rejects.toThrow('reopen listener failed');
      expect(inspectLockHolder(listenerDir).held).toBe(false);
      await expect(listenerEngine.executeRaw('SELECT 1')).rejects.toThrow(/not connected/i);
    } finally {
      unregThrow();
      await listenerEngine.disconnect().catch(() => {});
    }
  }, 120_000);

  test('#12259: a lock recorded at open without a token never makes a later holder\'s lock look abandoned, and one recorded with its token is still released', async () => {
    const dataDir = join(makeRoot('gbrain-null-token-'), 'brain.pglite');
    const engine = new PGLiteEngine();
    const connect = () => engine.connect({ engine: 'pglite', database_path: dataDir });
    const lockIds = ['gbrain-sync:acquire', 'gbrain-sync:reap', 'gbrain-sync:break'];
    const tokens = async () => (await engine.executeRaw<{ id: string; acquisition_token: string | null }>(
      'SELECT id, acquisition_token::text FROM gbrain_cycle_locks ORDER BY id')).map(row => `${row.id} ${row.acquisition_token}`);
    // Another container holds each lock with an unexpired lease, so only the pre-open record can make it look abandoned.
    const hold = () => engine.executeRaw(`INSERT INTO gbrain_cycle_locks (id, holder_pid, holder_host, acquired_at, ttl_expires_at, last_refreshed_at)
      SELECT id, $2, 'other-container', NOW(), NOW() + INTERVAL '30 minutes', NOW() FROM unnest($1::text[]) AS id`, [lockIds, process.pid]);
    const takeOver = async () => {
      const acquired = await tryAcquireDbLock(engine, lockIds[0]!, 30);
      const log = console.log, error = console.error; console.log = console.error = () => {};
      let breakExit: number;
      try { breakExit = await runBreakLock(engine, lockIds[2]!, 'break', { force: false, json: false }); }
      finally { console.log = log; console.error = error; }
      const { reapedIds } = await reapDeadHolderLocks(engine);
      await acquired?.release();
      return { acquired: acquired !== null, breakExit, reapedIds };
    };
    await connect();
    try {
      await engine.initSchema();
      await hold();
      // Today's schema gives every row a token; a row without one can only come from a changed schema.
      await engine.executeRaw('ALTER TABLE gbrain_cycle_locks ALTER COLUMN acquisition_token DROP NOT NULL');
      await engine.executeRaw('UPDATE gbrain_cycle_locks SET acquisition_token = NULL');
      await engine.disconnect();
      await connect();
      await engine.executeRaw('DELETE FROM gbrain_cycle_locks');
      await hold();
      const replacements = await tokens();
      expect(await takeOver()).toEqual({ acquired: false, breakExit: 1, reapedIds: [] });
      expect(await tokens()).toEqual(replacements);

      await engine.disconnect();
      await connect();
      expect(await takeOver()).toEqual({ acquired: true, breakExit: 0, reapedIds: ['gbrain-sync:reap'] });
      expect(await tokens()).toEqual([]);
    } finally {
      await engine.disconnect();
    }
  }, 120_000);
});
