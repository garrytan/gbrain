import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { runSync } from '../src/commands/sync.ts';
import {
  detectLiveAutopilotForSync,
  isBareSyncArgs,
  maybeHandleAutopilotLeaseContention,
  maybeHandleLiveAutopilotBareSync,
  maybeHandlePreconnectLiveAutopilotBareSync,
  shouldSkipDrainLeaseFollowUnderAutopilot,
} from '../src/commands/sync/autopilot-guard.ts';
import { withDrainLease } from '../src/core/persistence/sync-lease.ts';
import { claimWorktree } from '../src/core/persistence/ownership.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { MinionQueue } from '../src/core/minions/queue.ts';
import { registerWorker } from '../src/core/minions/worker-registry.ts';
import { maybeDelegateSyncToPersistence } from '../src/commands/sync-persistence-delegate.ts';
import { loadConfig } from '../src/core/config.ts';
import { databaseUrlFingerprint } from '../src/core/autopilot-heartbeat.ts';
import { writeChunkerVersion, writeSyncAnchor } from '../src/core/sync-anchor.ts';
import { chunkerStamp } from '../src/core/chunkers/code.ts';

import { withEnv } from './helpers/with-env.ts';
import { _resetCliOptionsForTest } from '../src/core/cli-options.ts';

function git(root: string, ...args: string[]): string {
  return execFileSync('git', ['-C', root, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

async function captureRun<T>(fn: () => Promise<T>): Promise<{ value: T | undefined; stdout: string; stderr: string; exitCode: number | null }> {
  let stdout = '';
  let stderr = '';
  let exitCode: number | null = null;
  const exitSentinel = new Error('__test_cli_exit__');
  const origExit = process.exit;
  const origLog = console.log;
  const origErr = console.error;
  const origOutWrite = process.stdout.write.bind(process.stdout);
  const origErrWrite = process.stderr.write.bind(process.stderr);
  process.exit = ((code?: number) => { exitCode = code ?? 0; throw exitSentinel; }) as typeof process.exit;
  console.log = (...a: unknown[]) => { stdout += a.map(String).join(' ') + '\n'; };
  console.error = (...a: unknown[]) => { stderr += a.map(String).join(' ') + '\n'; };
  process.stdout.write = ((chunk: unknown) => { stdout += String(chunk); return true; }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: unknown) => { stderr += String(chunk); return true; }) as typeof process.stderr.write;
  try {
    const value = await fn();
    return { value, stdout, stderr, exitCode };
  } catch (err) {
    if (err === exitSentinel) return { value: undefined, stdout, stderr, exitCode };
    throw err;
  } finally {
    process.exit = origExit;
    console.log = origLog;
    console.error = origErr;
    process.stdout.write = origOutWrite;
    process.stderr.write = origErrWrite;
  }
}

describe('isBareSyncArgs', () => {
  test('classifies empty args and --json-only as bare, and explicit flags as non-bare', () => {
    expect(isBareSyncArgs([])).toBe(true);
    expect(isBareSyncArgs(['--json'])).toBe(true);
    expect(isBareSyncArgs(['--foreground'])).toBe(false);
    expect(isBareSyncArgs(['--foreground', '--json'])).toBe(false);
    expect(isBareSyncArgs(['--source', 'source-a'])).toBe(false);
    expect(isBareSyncArgs(['--all'])).toBe(false);
    expect(isBareSyncArgs(['--dry-run'])).toBe(false);
    expect(isBareSyncArgs(['--no-embed'])).toBe(false);
    expect(isBareSyncArgs(['--no-pull'])).toBe(false);
    expect(isBareSyncArgs(['--full'])).toBe(false);
    expect(isBareSyncArgs(['--repo', '/tmp/example'])).toBe(false);
    expect(isBareSyncArgs(['--timeout', '30s'])).toBe(false);
  });
});

describe('bare gbrain sync under live autopilot', () => {
  const rootTmp = mkdtempSync(join(tmpdir(), 'gbrain-sync-autopilot-guard-'));
  const gbrainHome = join(rootTmp, 'home');
  const gbrainDotDir = join(gbrainHome, '.gbrain');
  const dbPath = join(gbrainDotDir, 'pglite');
  const repoDir = join(rootTmp, 'brain-repo');
  let engine: PGLiteEngine;

  beforeAll(async () => {
    mkdirSync(gbrainDotDir, { recursive: true });
    mkdirSync(repoDir, { recursive: true });
    writeFileSync(
      join(gbrainDotDir, 'config.json'),
      JSON.stringify({ engine: 'pglite', database_path: dbPath, embedding_disabled: true }, null, 2),
    );
    git(repoDir, 'init', '-q');
    writeFileSync(
      join(repoDir, 'alice-note.md'),
      '---\ntitle: Alice Note\ntype: concept\n---\nInitial note about acme-example.\n',
    );
    git(repoDir, 'add', '.');
    git(repoDir, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', 'commit', '-qm', 'initial');

    engine = new PGLiteEngine();
    await engine.connect({ database_path: dbPath });
    await engine.initSchema();
    await engine.executeRaw(
      `INSERT INTO sources (id, name, local_path, config) VALUES ('default', 'Default', $1, '{}'::jsonb)
       ON CONFLICT (id) DO UPDATE SET local_path = EXCLUDED.local_path`,
      [repoDir],
    );
    await engine.setConfig('sync.repo_path', repoDir);
  }, 120_000);

  afterEach(async () => {
    _resetCliOptionsForTest();
    await engine.executeRaw('DELETE FROM minion_jobs');
    await engine.executeRaw('DELETE FROM sync_wanted_markers').catch(() => undefined);
    await engine.executeRaw('DELETE FROM sync_notifier_sources').catch(() => undefined);
    await engine.executeRaw('DELETE FROM sync_notifier_leases').catch(() => undefined);
    await engine.setConfig('sync.include_working_tree', 'false');
    await engine.setConfig('autopilot.git_pull', 'true');
    for (const f of ['autopilot.lock', 'autopilot.heartbeat.json', 'autopilot-disabled', 'autopilot-paused', 'autopilot-operator-paused', 'sync-failures.jsonl']) {
      rmSync(join(gbrainDotDir, f), { force: true });
    }
  });

  afterAll(async () => {
    await disposePersistenceConsumer(engine).catch(() => undefined);
    await engine.disconnect();
    rmSync(rootTmp, { recursive: true, force: true });
  });

  test('bare sync with live autopilot returns fast with already_up_to_date when HEAD is already indexed', async () => withEnv({
    GBRAIN_HOME: gbrainHome,
    GBRAIN_SYNC_FAILURES_DIR: gbrainDotDir,
    OPENAI_API_KEY: undefined,
    ANTHROPIC_API_KEY: undefined,
  }, async () => {
    const head = git(repoDir, 'rev-parse', 'HEAD');
    await writeSyncAnchor(engine, 'default', 'last_commit', head);
    await writeChunkerVersion(engine, 'default', chunkerStamp());

    const started = Date.now();
    const { value, stdout } = await captureRun(() => maybeHandleLiveAutopilotBareSync(engine, ['--json'], {
      probeLocal: () => ({
        live: true,
        pid: 42424,
        heartbeat_age_seconds: 8,
        stale_after_seconds: 900,
        phase: 'sleep',
        next_tick_at: new Date(Date.now() + 300_000).toISOString(),
      }),
    }));
    const elapsed = Date.now() - started;

    expect(value).toBe(true);
    expect(elapsed).toBeLessThan(5_000);
    const parsed = JSON.parse(stdout.trim());
    expect(parsed).toMatchObject({
      status: 'delegated_to_autopilot',
      action: 'already_up_to_date',
      source_id: 'default',
      autopilot: { live: true, source: 'local_daemon', pid: 42424, heartbeat_age_seconds: 8 },
      freshness: { last_commit: head, head_commit: head, up_to_date: true },
      next: {
        status_command: 'gbrain sync status --source default --json',
        jobs_command: 'gbrain jobs list --name sync --json',
        foreground_command: 'gbrain sync --foreground --source default',
      },
    });
    const jobs = await new MinionQueue(engine).getJobs({ name: 'sync', limit: 5 });
    expect(jobs).toHaveLength(0);
  }));

  test('bare sync with live autopilot nudges without orphaning jobs on inline PGLite and queues/coalesces on worker-backed Postgres', async () => withEnv({
    GBRAIN_HOME: gbrainHome,
    GBRAIN_SYNC_FAILURES_DIR: gbrainDotDir,
    OPENAI_API_KEY: undefined,
    ANTHROPIC_API_KEY: undefined,
  }, async () => {
    writeFileSync(
      join(repoDir, 'second-note.md'),
      '---\ntitle: Second Note\ntype: concept\n---\nSecond note for acme-example.\n',
    );
    git(repoDir, 'add', 'second-note.md');
    git(repoDir, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', 'commit', '-qm', 'second');
    const newHead = git(repoDir, 'rev-parse', 'HEAD');

    const liveDeps = {
      probeLocal: () => ({
        live: true as const,
        pid: 42424,
        heartbeat_age_seconds: 12,
        stale_after_seconds: 900,
        phase: 'sleep' as const,
        next_tick_at: null,
      }),
    };

    // 1. Single-owner inline PGLite autopilot (no jobs worker): records an unattached marker
    // (job_id IS NULL so readOwedMarkers drains it) and never orphans a row in minion_jobs.
    const inlineRun = await captureRun(() => maybeHandleLiveAutopilotBareSync(engine, ['--json'], liveDeps));
    expect(inlineRun.value).toBe(true);
    const inlineJson = JSON.parse(inlineRun.stdout.trim());
    expect(inlineJson).toMatchObject({
      status: 'delegated_to_autopilot',
      action: 'nudged',
      source_id: 'default',
      freshness: { head_commit: newHead, up_to_date: false },
    });
    expect(inlineJson.job_id).toBeUndefined();
    expect(await new MinionQueue(engine).getJobs({ name: 'sync', limit: 10 })).toHaveLength(0);
    const markerRows = await engine.executeRaw<{ job_id: number | null }>('SELECT job_id FROM sync_wanted_markers WHERE source_id = $1', ['default']);
    expect(markerRows).toHaveLength(1);
    expect(markerRows[0].job_id).toBeNull();

    // 2. Worker-backed Postgres autopilot: enqueues a single-flight sync job and coalesces repeats.
    const pgFacade = Object.create(engine, { kind: { value: 'postgres', enumerable: true } });
    const liveWorkerDeps = { ...liveDeps, readWorkers: () => [{ queue: 'default' }] };
    const first = await captureRun(() => maybeHandleLiveAutopilotBareSync(pgFacade, ['--json'], liveWorkerDeps));
    expect(first.value).toBe(true);
    const firstJson = JSON.parse(first.stdout.trim());
    expect(firstJson).toMatchObject({
      status: 'delegated_to_autopilot',
      action: 'queued',
      source_id: 'default',
      freshness: { head_commit: newHead, up_to_date: false },
    });
    expect(typeof firstJson.job_id).toBe('number');

    const second = await captureRun(() => maybeHandleLiveAutopilotBareSync(pgFacade, [], liveWorkerDeps));
    expect(second.value).toBe(true);
    expect(second.stdout).toContain('Autopilot is already running');
    expect(second.stdout).toContain('--foreground --source default');
    expect(second.stdout).not.toContain('--source default --no-pull');
    expect(second.stdout).toContain('gbrain sync status --source default');

    const jobs = await new MinionQueue(engine).getJobs({ name: 'sync', limit: 10 });
    expect(jobs).toHaveLength(1);
    expect(jobs[0].id).toBe(firstJson.job_id);
  }));

  test('stale autopilot heartbeat fails open and runs normal synchronous sync', async () => withEnv({
    GBRAIN_HOME: gbrainHome,
    GBRAIN_SYNC_FAILURES_DIR: gbrainDotDir,
    OPENAI_API_KEY: undefined,
    ANTHROPIC_API_KEY: undefined,
  }, async () => {
    const lockPath = join(gbrainDotDir, 'autopilot.lock');
    const staleDate = new Date(Date.now() - 7200_000);
    writeFileSync(lockPath, `${process.pid}\n`);
    utimesSync(lockPath, staleDate, staleDate);

    // Confirm real runSync falls through and imports second-note.md into the engine
    await captureRun(() => runSync(engine, []));
    const page = await engine.getPage('second-note', { sourceId: 'default' });
    expect(page).not.toBeNull();
  }), 60_000);

  test('no autopilot running preserves normal bare gbrain sync behavior', async () => withEnv({
    GBRAIN_HOME: gbrainHome,
    GBRAIN_SYNC_FAILURES_DIR: gbrainDotDir,
    OPENAI_API_KEY: undefined,
    ANTHROPIC_API_KEY: undefined,
  }, async () => {
    writeFileSync(
      join(repoDir, 'third-note.md'),
      '---\ntitle: Third Note\ntype: concept\n---\nThird note without autopilot.\n',
    );
    git(repoDir, 'add', 'third-note.md');
    git(repoDir, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', 'commit', '-qm', 'third');

    await captureRun(() => runSync(engine, []));
    const page = await engine.getPage('third-note', { sourceId: 'default' });
    expect(page).not.toBeNull();
  }), 60_000);

  test('explicit --foreground bypasses live autopilot guard and runs synchronous sync', async () => withEnv({
    GBRAIN_HOME: gbrainHome,
    GBRAIN_SYNC_FAILURES_DIR: gbrainDotDir,
    OPENAI_API_KEY: undefined,
    ANTHROPIC_API_KEY: undefined,
  }, async () => {
    writeFileSync(
      join(repoDir, 'fourth-note.md'),
      '---\ntitle: Fourth Note\ntype: concept\n---\nFourth note with --foreground.\n',
    );
    git(repoDir, 'add', 'fourth-note.md');
    git(repoDir, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', 'commit', '-qm', 'fourth');

    const handled = await maybeHandleLiveAutopilotBareSync(engine, ['--foreground'], {
      probeLocal: () => ({
        live: true,
        pid: 42424,
        heartbeat_age_seconds: 5,
        stale_after_seconds: 900,
        phase: 'sleep',
        next_tick_at: null,
      }),
    });
    expect(handled).toBe(false);

    await captureRun(() => runSync(engine, ['--foreground']));
    const page = await engine.getPage('fourth-note', { sourceId: 'default' });
    expect(page).not.toBeNull();
  }), 60_000);

  test('stalled autopilot notifier resident fails open instead of skipping sync', async () => withEnv({
    GBRAIN_HOME: gbrainHome,
    GBRAIN_SYNC_FAILURES_DIR: gbrainDotDir,
  }, async () => {
    const handled = await maybeHandleLiveAutopilotBareSync(engine, ['--json'], {
      probeLocal: () => ({ live: false, reason: 'not_running' }),
      readNotifier: async () => ({
        resident: { kind: 'autopilot', pid: 77777, host_id: 'remote-host', live: true },
        state: 'retry',
        reason: 'notifier_stalled',
        detection_mode: 'watch',
        first_due_at: new Date().toISOString(),
        attempts: 5,
        next_retry_at: null,
        last_error: { code: 'sync_failed', message: 'stalled', at: new Date().toISOString() },
        observed_head: null,
        observed_at: new Date().toISOString(),
        pending_markers: [],
        stalled: true,
        drain_holder: null,
        recorded_resident: null,
        fix: null,
      }),
    });
    expect(handled).toBe(false);
  }));

  test('managed Postgres live serve notifier actively watching commits triggers non-blocking delegation', async () => withEnv({
    GBRAIN_HOME: gbrainHome,
    GBRAIN_SYNC_FAILURES_DIR: gbrainDotDir,
  }, async () => {
    const head = git(repoDir, 'rev-parse', 'HEAD');
    await writeSyncAnchor(engine, 'default', 'last_commit', head);
    await writeChunkerVersion(engine, 'default', chunkerStamp());
    await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
    try {
      const pgFacade = Object.create(engine, { kind: { value: 'postgres', enumerable: true } });
      const { value, stdout } = await captureRun(() => maybeHandleLiveAutopilotBareSync(pgFacade, ['--json'], {
        probeLocal: () => ({ live: false, reason: 'not_running' }),
        readNotifier: async () => ({
          resident: { kind: 'serve', pid: 88888, host_id: 'remote-host', live: true },
          state: 'idle',
          reason: null,
          detection_mode: 'watch',
          first_due_at: null,
          attempts: 0,
          next_retry_at: null,
          last_error: null,
          observed_head: head,
          observed_at: new Date().toISOString(),
          pending_markers: [],
          stalled: false,
          drain_holder: null,
          recorded_resident: null,
          fix: null,
        }),
      }));
      expect(value).toBe(true);
      const parsed = JSON.parse(stdout.trim());
      expect(parsed.autopilot).toMatchObject({
        live: true,
        source: 'notifier_resident',
        resident_kind: 'serve',
        pid: 88888,
      });
    } finally {
      await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
    }
  }));

  test('DB-level live autopilot notifier resident triggers non-blocking delegation without local lock', async () => withEnv({
    GBRAIN_HOME: gbrainHome,
    GBRAIN_SYNC_FAILURES_DIR: gbrainDotDir,
    OPENAI_API_KEY: undefined,
    ANTHROPIC_API_KEY: undefined,
  }, async () => {
    const head = git(repoDir, 'rev-parse', 'HEAD');
    await writeSyncAnchor(engine, 'default', 'last_commit', head);
    await writeChunkerVersion(engine, 'default', chunkerStamp());

    const { value, stdout } = await captureRun(() => maybeHandleLiveAutopilotBareSync(engine, ['--json'], {
      probeLocal: () => ({ live: false, reason: 'not_running' }),
      readNotifier: async () => ({
        resident: { kind: 'autopilot', pid: 77777, host_id: 'remote-host', live: true },
        state: 'idle',
        reason: null,
        detection_mode: 'watch',
        first_due_at: null,
        attempts: 0,
        next_retry_at: null,
        last_error: null,
        observed_head: head,
        observed_at: new Date().toISOString(),
        pending_markers: [],
        stalled: false,
        drain_holder: null,
        recorded_resident: null,
        fix: null,
      }),
    }));
    expect(value).toBe(true);
    const parsed = JSON.parse(stdout.trim());
    expect(parsed.autopilot).toMatchObject({ live: true, source: 'notifier_resident', pid: 77777 });
    expect(parsed.action).toBe('already_up_to_date');
  }));

  test('end-to-end CLI runSync([], { ownSignals: true }) with a real DB autopilot notifier resident returns fast without importing synchronously', async () => withEnv({
    GBRAIN_HOME: gbrainHome,
    GBRAIN_SYNC_FAILURES_DIR: gbrainDotDir,
    OPENAI_API_KEY: undefined,
    ANTHROPIC_API_KEY: undefined,
  }, async () => {
    const { hostIdFor } = await import('../src/core/persistence/identity.ts');
    const fakeAutopilot = Bun.spawn([process.execPath, '-e', 'setTimeout(() => {}, 30000)', '--', 'gbrain', 'autopilot'], { stdout: 'ignore', stderr: 'ignore' });
    try {
      const head = git(repoDir, 'rev-parse', 'HEAD');
      await writeSyncAnchor(engine, 'default', 'last_commit', head);
      await engine.executeRaw(
        `INSERT INTO sync_notifier_sources (source_id, owner_host_id, owner_kind, owner_pid, state, observed_head, observed_at, updated_at)
         VALUES ('default', $1, 'autopilot', $2, 'idle', $3, now(), now())
         ON CONFLICT (source_id) DO UPDATE SET owner_host_id = EXCLUDED.owner_host_id, owner_kind = EXCLUDED.owner_kind, owner_pid = EXCLUDED.owner_pid, state = EXCLUDED.state, observed_head = EXCLUDED.observed_head`,
        [hostIdFor(engine), fakeAutopilot.pid, head],
      );

      const t0 = Date.now();
      const { stdout, exitCode } = await captureRun(() => runSync(engine, ['--json'], { ownSignals: true }));
      expect(exitCode).toBeNull();
      expect(Date.now() - t0).toBeLessThan(3_000);
      const parsed = JSON.parse(stdout.trim());
      expect(parsed).toMatchObject({
        status: 'delegated_to_autopilot',
        action: 'already_up_to_date',
        source_id: 'default',
        autopilot: { live: true, source: 'notifier_resident', pid: fakeAutopilot.pid },
      });
    } finally {
      fakeAutopilot.kill();
      await fakeAutopilot.exited;
    }
  }));

  test('programmatic non-CLI runSync(engine, []) (e.g. sync-retry-failed) bypasses live-autopilot guard', async () => withEnv({
    GBRAIN_HOME: gbrainHome,
    GBRAIN_SYNC_FAILURES_DIR: gbrainDotDir,
    OPENAI_API_KEY: undefined,
    ANTHROPIC_API_KEY: undefined,
  }, async () => {
    const { hostIdFor } = await import('../src/core/persistence/identity.ts');
    const fakeAutopilot = Bun.spawn([process.execPath, '-e', 'setTimeout(() => {}, 30000)', '--', 'gbrain', 'autopilot'], { stdout: 'ignore', stderr: 'ignore' });
    try {
      writeFileSync(join(repoDir, 'retry-doc.md'), '---\ntitle: Retry Doc\n---\nIndexed by programmatic runSync.\n');
      git(repoDir, 'add', '.');
      git(repoDir, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', 'commit', '-qm', 'retry-doc');
      const head = git(repoDir, 'rev-parse', 'HEAD');
      await engine.executeRaw(
        `INSERT INTO sync_notifier_sources (source_id, owner_host_id, owner_kind, owner_pid, state, observed_head, observed_at, updated_at)
         VALUES ('default', $1, 'autopilot', $2, 'idle', $3, now(), now())
         ON CONFLICT (source_id) DO UPDATE SET owner_host_id = EXCLUDED.owner_host_id, owner_kind = EXCLUDED.owner_kind, owner_pid = EXCLUDED.owner_pid, state = EXCLUDED.state, observed_head = EXCLUDED.observed_head`,
        [hostIdFor(engine), fakeAutopilot.pid, head],
      );

      // Without ownSignals: true, programmatic callers (sync-retry-failed, reinit-pglite) run sync synchronously.
      const { stdout } = await captureRun(() => runSync(engine, []));
      expect(stdout).not.toContain('Autopilot is already running');
      const page = await engine.getPage('retry-doc');
      expect(page).not.toBeNull();
    } finally {
      fakeAutopilot.kill();
      await fakeAutopilot.exited;
    }
  }));

  test('stale PGLite autopilot notifier row whose PID was recycled by a foreign process fails open', async () => withEnv({
    GBRAIN_HOME: gbrainHome,
    GBRAIN_SYNC_FAILURES_DIR: gbrainDotDir,
    OPENAI_API_KEY: undefined,
    ANTHROPIC_API_KEY: undefined,
  }, async () => {
    const { hostIdFor } = await import('../src/core/persistence/identity.ts');
    const foreignProc = Bun.spawn(['sleep', '30'], { stdout: 'ignore', stderr: 'ignore' });
    try {
      const head = git(repoDir, 'rev-parse', 'HEAD');
      await writeSyncAnchor(engine, 'default', 'last_commit', head);
      await engine.executeRaw(
        `INSERT INTO sync_notifier_sources (source_id, owner_host_id, owner_kind, owner_pid, state, observed_head, observed_at, updated_at)
         VALUES ('default', $1, 'autopilot', $2, 'idle', $3, now(), now())
         ON CONFLICT (source_id) DO UPDATE SET owner_host_id = EXCLUDED.owner_host_id, owner_kind = EXCLUDED.owner_kind, owner_pid = EXCLUDED.owner_pid, state = EXCLUDED.state, observed_head = EXCLUDED.observed_head`,
        [hostIdFor(engine), foreignProc.pid, head],
      );

      const handled = await maybeHandleLiveAutopilotBareSync(engine, ['--json'], {
        probeLocal: () => ({ live: false, reason: 'not_running' }),
      });
      expect(handled).toBe(false);
    } finally {
      foreignProc.kill();
      await foreignProc.exited;
    }
  }));

  test('unmanaged git checkout with an origin remote queues background pull instead of claiming already_up_to_date', async () => withEnv({
    GBRAIN_HOME: gbrainHome,
    GBRAIN_SYNC_FAILURES_DIR: gbrainDotDir,
    OPENAI_API_KEY: undefined,
    ANTHROPIC_API_KEY: undefined,
  }, async () => {
    const bareRemote = join(rootTmp, 'remote-origin.git');
    mkdirSync(bareRemote, { recursive: true });
    git(bareRemote, 'init', '--bare', '-q');
    const clonedDir = join(rootTmp, 'cloned-with-remote');
    git(rootTmp, 'clone', '-q', bareRemote, clonedDir);
    writeFileSync(join(clonedDir, 'hello.md'), '---\ntitle: Hello\n---\nRemote repo note.\n');
    git(clonedDir, 'add', '.');
    git(clonedDir, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', 'commit', '-qm', 'seed-remote');
    git(clonedDir, 'push', '-q', 'origin', 'HEAD');
    const clonedHead = git(clonedDir, 'rev-parse', 'HEAD');

    await engine.executeRaw(
      `INSERT INTO sources (id, name, local_path, config, last_commit, chunker_version) VALUES ('remote-src', 'Remote Src', $1, '{}'::jsonb, $2, $3)
       ON CONFLICT (id) DO UPDATE SET local_path = EXCLUDED.local_path, last_commit = EXCLUDED.last_commit, chunker_version = EXCLUDED.chunker_version`,
      [clonedDir, clonedHead, chunkerStamp()],
    );

    try {
      await withEnv({ GBRAIN_SOURCE: 'remote-src' }, async () => {
        const pgFacade = Object.create(engine, { kind: { value: 'postgres', enumerable: true } });
        const { value, stdout } = await captureRun(() => maybeHandleLiveAutopilotBareSync(pgFacade, ['--json'], {
          probeLocal: () => ({
            live: true,
            pid: 51515,
            heartbeat_age_seconds: 5,
            stale_after_seconds: 900,
            phase: 'sleep',
            next_tick_at: null,
          }),
          readNotifier: async () => null,
          readWorkers: () => [{ queue: 'default' }],
        }));
        expect(value).toBe(true);
        const parsed = JSON.parse(stdout.trim());
        expect(parsed.status).toBe('delegated_to_autopilot');
        expect(parsed.action).toBe('queued');
        expect(parsed.freshness.up_to_date).toBe(false);
        expect(typeof parsed.job_id).toBe('number');
        const queuedRows = await engine.executeRaw<{ data: { sourceId?: string; noPull?: boolean } }>(
          `SELECT data FROM minion_jobs WHERE id = $1`,
          [parsed.job_id],
        );
        expect(queuedRows[0]?.data.sourceId).toBe('remote-src');
        expect(queuedRows[0]?.data.noPull).toBe(false);

        // When managed mode is enabled on the same source, HEAD === last_commit IS already_up_to_date.
        await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
        try {
          const managedRun = await captureRun(() => maybeHandleLiveAutopilotBareSync(pgFacade, ['--json'], {
            probeLocal: () => ({
              live: true,
              pid: 51515,
              heartbeat_age_seconds: 5,
              stale_after_seconds: 900,
              phase: 'sleep',
              next_tick_at: null,
            }),
            readNotifier: async () => null,
          }));
          expect(managedRun.value).toBe(true);
          const managedParsed = JSON.parse(managedRun.stdout.trim());
          expect(managedParsed.action).toBe('already_up_to_date');
          expect(managedParsed.freshness.up_to_date).toBe(true);
        } finally {
          await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
        }
      });
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = 'remote-src'`);
    }
  }));

  test('source with syncEnabled=false, non-default PGLite checkout, unrelated notifier row, and invalid GBRAIN_SOURCE all fail open', async () => withEnv({
    GBRAIN_HOME: gbrainHome,
    GBRAIN_SYNC_FAILURES_DIR: gbrainDotDir,
    OPENAI_API_KEY: undefined,
    ANTHROPIC_API_KEY: undefined,
  }, async () => {
    const { hostIdFor } = await import('../src/core/persistence/identity.ts');
    const secondDir = join(rootTmp, 'second-checkout');
    mkdirSync(secondDir, { recursive: true });
    git(secondDir, 'init', '-q');
    writeFileSync(join(secondDir, 'two.md'), '---\ntitle: Two\n---\nSecond source.\n');
    git(secondDir, 'add', '.');
    git(secondDir, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', 'commit', '-qm', 'seed-two');
    const secondHead = git(secondDir, 'rev-parse', 'HEAD');

    await engine.executeRaw(
      `INSERT INTO sources (id, name, local_path, config, last_commit) VALUES
        ('opt-out-src', 'Opt Out', $1, '{"syncEnabled":false}'::jsonb, $2),
        ('second-src', 'Second Src', $1, '{}'::jsonb, $2)
       ON CONFLICT (id) DO UPDATE SET local_path = EXCLUDED.local_path, config = EXCLUDED.config, last_commit = EXCLUDED.last_commit`,
      [secondDir, secondHead],
    );

    const liveLocal = () => ({
      live: true as const,
      pid: 61616,
      heartbeat_age_seconds: 5,
      stale_after_seconds: 900,
      phase: 'sleep' as const,
      next_tick_at: null,
    });

    try {
      // 1. syncEnabled=false fails open even with live autopilot
      await withEnv({ GBRAIN_SOURCE: 'opt-out-src' }, async () => {
        expect(await maybeHandleLiveAutopilotBareSync(engine, ['--json'], { probeLocal: liveLocal, readNotifier: async () => null })).toBe(false);
      });

      // 2. Non-default checkout on single-owner PGLite whose local_path != sync.repo_path fails open
      await withEnv({ GBRAIN_SOURCE: 'second-src' }, async () => {
        expect(await maybeHandleLiveAutopilotBareSync(engine, ['--json'], { probeLocal: liveLocal, readNotifier: async () => null })).toBe(false);
      });

      // 3. Invalid GBRAIN_SOURCE fails open (so resolveCliSyncSource surfaces the canonical error)
      await withEnv({ GBRAIN_SOURCE: 'definitely-does-not-exist' }, async () => {
        expect(await maybeHandleLiveAutopilotBareSync(engine, ['--json'], { probeLocal: liveLocal, readNotifier: async () => null })).toBe(false);
      });

      // 4. An autopilot notifier row for 'second-src' must NOT vouch for 'default'
      await withEnv({ GBRAIN_SOURCE: undefined }, async () => {
        const fakeAutopilot = Bun.spawn([process.execPath, '-e', 'setTimeout(() => {}, 30000)', '--', 'gbrain', 'autopilot'], { stdout: 'ignore', stderr: 'ignore' });
        try {
          await engine.executeRaw(
            `INSERT INTO sync_notifier_sources (source_id, owner_host_id, owner_kind, owner_pid, state, observed_head, observed_at, updated_at)
             VALUES ('second-src', $1, 'autopilot', $2, 'idle', $3, now(), now())
             ON CONFLICT (source_id) DO UPDATE SET owner_host_id = EXCLUDED.owner_host_id, owner_kind = EXCLUDED.owner_kind, owner_pid = EXCLUDED.owner_pid, state = EXCLUDED.state`,
            [hostIdFor(engine), fakeAutopilot.pid, secondHead],
          );
          expect(await maybeHandleLiveAutopilotBareSync(engine, ['--json'], {
            probeLocal: () => ({ live: false, reason: 'not_running' }),
          })).toBe(false);
        } finally {
          fakeAutopilot.kill();
          await fakeAutopilot.exited;
        }
      });
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id IN ('opt-out-src', 'second-src')`);
    }
  }));

  test('mounted non-host brain does not defer to host autopilot lock', async () => withEnv({
    GBRAIN_HOME: gbrainHome,
    GBRAIN_SYNC_FAILURES_DIR: gbrainDotDir,
  }, async () => {
    const handled = await maybeHandleLiveAutopilotBareSync(engine, [], {
      brainId: 'work-mount',
      probeLocal: () => ({
        live: true,
        pid: 42424,
        heartbeat_age_seconds: 5,
        stale_after_seconds: 900,
        phase: 'sleep',
        next_tick_at: null,
      }),
      readNotifier: async () => null,
    });
    expect(handled).toBe(false);
  }));

  test('scoped --source under live autopilot returns drain_lease_held fast when another drainer holds the lease', async () => withEnv({
    GBRAIN_HOME: gbrainHome,
    GBRAIN_SYNC_FAILURES_DIR: gbrainDotDir,
    OPENAI_API_KEY: undefined,
    ANTHROPIC_API_KEY: undefined,
  }, async () => {
    const managedDir = join(rootTmp, 'managed-repo');
    mkdirSync(managedDir, { recursive: true });
    git(managedDir, 'init', '-q');
    writeFileSync(join(managedDir, 'note.md'), '---\ntitle: Note\n---\nManaged test note.\n');
    git(managedDir, 'add', '.');
    git(managedDir, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', 'commit', '-qm', 'seed');
    await engine.executeRaw(
      `INSERT INTO sources (id, name, local_path, config) VALUES ('managed-a', 'Managed A', $1, '{}'::jsonb)
       ON CONFLICT (id) DO UPDATE SET local_path = EXCLUDED.local_path`,
      [managedDir],
    );
    await claimWorktree(engine, 'managed-a', managedDir);
    await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');

    let release!: () => void;
    let ready!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const started = new Promise<void>((r) => { ready = r; });
    const leaseTask = withDrainLease(engine, 'managed-a', { holder: { kind: 'job', id: '999' } }, async () => {
      ready();
      await gate;
      return {
        status: 'up_to_date' as const,
        fromCommit: null,
        toCommit: '',
        added: 0,
        modified: 0,
        deleted: 0,
        renamed: 0,
        chunksCreated: 0,
        embedded: 0,
        pagesAffected: [],
      };
    });
    await started;

    try {
      const liveDeps = {
        probeLocal: () => ({
          live: true as const,
          pid: 42424,
          heartbeat_age_seconds: 4,
          stale_after_seconds: 900,
          phase: 'cycle' as const,
          next_tick_at: null,
        }),
      };

      const t0 = Date.now();
      const { value: fastResult, stderr } = await captureRun(() => maybeHandleAutopilotLeaseContention(engine, ['--source', 'managed-a'], {
        sourceId: 'managed-a',
        dryRun: false,
        watch: false,
        foreground: false,
        timeoutSeconds: undefined,
        resumeCommand: 'gbrain sync --source managed-a',
        jsonOut: false,
      }, liveDeps));
      expect(Date.now() - t0).toBeLessThan(3_000);
      expect(fastResult).not.toBeNull();
      expect(fastResult).toMatchObject({
        status: 'partial',
        reason: 'drain_lease_held',
        drain: { outcome: 'resumable', stop_reason: 'drain_lease_held' },
        leaseHeld: { code: 'sync_drain_lease_held', holder: { kind: 'job', id: '999' } },
      });
      expect(stderr).toContain('--foreground');

      // Full end-to-end CLI runSync(['--source', 'managed-a', '--json'], { ownSignals: true }) with real DB autopilot notifier row
      const { hostIdFor } = await import('../src/core/persistence/identity.ts');
      const sleeper = Bun.spawn([process.execPath, '-e', 'setTimeout(() => {}, 30000)', '--', 'gbrain', 'autopilot'], { stdout: 'ignore', stderr: 'ignore' });
      try {
        const managedHead = git(managedDir, 'rev-parse', 'HEAD');
        await engine.executeRaw(
          `INSERT INTO sync_notifier_sources (source_id, owner_host_id, owner_kind, owner_pid, state, observed_head, observed_at, updated_at)
           VALUES ('managed-a', $1, 'autopilot', $2, 'running', $3, now(), now())
           ON CONFLICT (source_id) DO UPDATE SET owner_host_id = EXCLUDED.owner_host_id, owner_kind = EXCLUDED.owner_kind, owner_pid = EXCLUDED.owner_pid, state = EXCLUDED.state`,
          [hostIdFor(engine), sleeper.pid, managedHead],
        );
        const e2eStart = Date.now();
        const e2e = await captureRun(() => runSync(engine, ['--source', 'managed-a', '--json'], { ownSignals: true }));
        expect(e2e.exitCode).toBeNull();
        expect(Date.now() - e2eStart).toBeLessThan(3_000);
        const envJson = JSON.parse(e2e.stdout.trim());
        expect(envJson).toMatchObject({
          source_id: 'managed-a',
          sync_status: 'partial',
          reason: 'drain_lease_held',
          outcome: 'resumable',
        });
      } finally {
        sleeper.kill();
        await sleeper.exited;
      }

      // Explicit --foreground, --full, --retry-failed, and --reset-checkpoint honor caller intent to wait/run
      for (const flag of ['--foreground', '--full', '--retry-failed', '--reset-checkpoint']) {
        const bypassed = await maybeHandleAutopilotLeaseContention(engine, ['--source', 'managed-a', flag], {
          sourceId: 'managed-a',
          dryRun: false,
          watch: false,
          foreground: flag === '--foreground',
          full: flag === '--full',
          retryFailed: flag === '--retry-failed',
          resetCheckpoint: flag === '--reset-checkpoint',
          timeoutSeconds: undefined,
          resumeCommand: `gbrain sync --source managed-a ${flag}`,
          jsonOut: false,
        }, liveDeps);
        expect(bypassed).toBeNull();
        expect(await shouldSkipDrainLeaseFollowUnderAutopilot(engine, ['--source', 'managed-a', flag], {
          sourceId: 'managed-a',
          dryRun: false,
          watch: false,
          foreground: flag === '--foreground',
          full: flag === '--full',
          retryFailed: flag === '--retry-failed',
          resetCheckpoint: flag === '--reset-checkpoint',
          timeoutSeconds: undefined,
        }, liveDeps)).toBe(false);
      }
      // Plain scoped --source without explicit wait/recovery flags disables followDrainLease (closes TOCTOU race)
      expect(await shouldSkipDrainLeaseFollowUnderAutopilot(engine, ['--source', 'managed-a'], {
        sourceId: 'managed-a',
        dryRun: false,
        watch: false,
        foreground: false,
        timeoutSeconds: undefined,
      }, liveDeps)).toBe(true);
    } finally {
      release();
      await leaseTask;
      await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
      await engine.executeRaw(`DELETE FROM persistence_source_bindings WHERE source_id = 'managed-a'`).catch(() => undefined);
      await engine.executeRaw(`DELETE FROM sources WHERE id = 'managed-a'`);
    }
  }), 60_000);

  test('Blocker 1: seed_default default-write guard (#4583) fails open before creating any marker or job', async () => withEnv({
    GBRAIN_HOME: gbrainHome,
    GBRAIN_SYNC_FAILURES_DIR: gbrainDotDir,
    GBRAIN_ALLOW_DEFAULT_WRITE: undefined,
    GBRAIN_SOURCE: undefined,
  }, async () => {
    await engine.executeRaw(
      `INSERT INTO sources (id, name, local_path, config) VALUES ('other-vault', 'Other Vault', $1, '{}'::jsonb)
       ON CONFLICT (id) DO NOTHING`,
      [join(rootTmp, 'other-vault-dir')],
    );
    await engine.executeRaw(
      `INSERT INTO sources (id, name, local_path, config) VALUES ('third-vault', 'Third Vault', $1, '{}'::jsonb)
       ON CONFLICT (id) DO NOTHING`,
      [join(rootTmp, 'third-vault-dir')],
    );
    // Clear default pages and seed enough pages in non-default sources so assessDefaultWriteGuard triggers
    await engine.executeRaw(`DELETE FROM pages WHERE source_id = 'default'`);
    for (let i = 0; i < 6; i++) {
      await engine.putPage(`other-page-${i}`, {
        type: 'note',
        title: `Other Page ${i}`,
        compiled_truth: 'Content in other vault.',
      }, { sourceId: 'other-vault' });
    }
    try {
      const handled = await maybeHandleLiveAutopilotBareSync(engine, ['--json'], {
        probeLocal: () => ({
          live: true,
          pid: 42424,
          heartbeat_age_seconds: 5,
          stale_after_seconds: 900,
          phase: 'sleep',
          next_tick_at: null,
        }),
      });
      expect(handled).toBe(false);
      expect(await new MinionQueue(engine).getJobs({ name: 'sync', limit: 5 })).toHaveLength(0);
      expect(await engine.executeRaw('SELECT * FROM sync_wanted_markers')).toHaveLength(0);
    } finally {
      await engine.executeRaw(`DELETE FROM pages WHERE source_id = 'other-vault'`);
      await engine.executeRaw(`DELETE FROM sources WHERE id IN ('other-vault', 'third-vault')`);
    }
  }));

  test('Blocker 2: autopilot.git_pull=false never writes a pull marker or omits noPull=true when indexing lags', async () => withEnv({
    GBRAIN_HOME: gbrainHome,
    GBRAIN_SYNC_FAILURES_DIR: gbrainDotDir,
    OPENAI_API_KEY: undefined,
    ANTHROPIC_API_KEY: undefined,
  }, async () => {
    const bareRemote = join(rootTmp, 'nopull-remote.git');
    mkdirSync(bareRemote, { recursive: true });
    git(bareRemote, 'init', '--bare', '-q');
    const clonedDir = join(rootTmp, 'nopull-clone');
    git(rootTmp, 'clone', '-q', bareRemote, clonedDir);
    writeFileSync(join(clonedDir, 'one.md'), '---\ntitle: One\n---\nOne.\n');
    git(clonedDir, 'add', '.');
    git(clonedDir, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', 'commit', '-qm', 'c1');
    const c1 = git(clonedDir, 'rev-parse', 'HEAD');
    writeFileSync(join(clonedDir, 'two.md'), '---\ntitle: Two\n---\nTwo.\n');
    git(clonedDir, 'add', '.');
    git(clonedDir, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', 'commit', '-qm', 'c2');

    await engine.executeRaw(
      `INSERT INTO sources (id, name, local_path, config, last_commit, chunker_version) VALUES ('nopull-src', 'NoPull Src', $1, '{}'::jsonb, $2, $3)
       ON CONFLICT (id) DO UPDATE SET local_path = EXCLUDED.local_path, last_commit = EXCLUDED.last_commit, chunker_version = EXCLUDED.chunker_version`,
      [clonedDir, c1, chunkerStamp()],
    );
    await engine.setConfig('autopilot.git_pull', 'false');

    try {
      await withEnv({ GBRAIN_SOURCE: 'nopull-src' }, async () => {
        const pgFacade = Object.create(engine, { kind: { value: 'postgres', enumerable: true } });
        const { value, stdout } = await captureRun(() => maybeHandleLiveAutopilotBareSync(pgFacade, ['--json'], {
          probeLocal: () => ({
            live: true,
            pid: 51515,
            heartbeat_age_seconds: 5,
            stale_after_seconds: 900,
            phase: 'sleep',
            next_tick_at: null,
          }),
          readNotifier: async () => null,
          readWorkers: () => [{ queue: 'default' }],
        }));
        expect(value).toBe(true);
        const parsed = JSON.parse(stdout.trim());
        expect(parsed.action).toBe('queued');
        expect(parsed.intent).toBe('freshness');
        const queuedRows = await engine.executeRaw<{ data: { noPull?: boolean } }>(
          'SELECT data FROM minion_jobs WHERE id = $1',
          [parsed.job_id],
        );
        expect(queuedRows[0]?.data.noPull).toBe(true);

        // Without a live worker (e.g. minion_mode=off or --inline), clear the previously attached job_id
        // so readOwedMarkers drains the marker instead of skipping it behind a waiting job.
        const offRun = await captureRun(() => maybeHandleLiveAutopilotBareSync(pgFacade, ['--json'], {
          probeLocal: () => ({
            live: true,
            pid: 51515,
            heartbeat_age_seconds: 5,
            stale_after_seconds: 900,
            phase: 'sleep',
            next_tick_at: null,
          }),
          readNotifier: async () => null,
          readWorkers: () => [],
        }));
        expect(offRun.value).toBe(true);
        expect(JSON.parse(offRun.stdout.trim()).action).toBe('nudged');
        const clearedMarker = await engine.executeRaw<{ job_id: number | null }>(
          `SELECT job_id FROM sync_wanted_markers WHERE source_id = 'nopull-src' AND intent = 'freshness'`,
        );
        expect(clearedMarker[0]?.job_id).toBeNull();
      });
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = 'nopull-src'`);
    }
  }));

  test('Blocker 3: Rust engine without raw_sql fails open cleanly instead of throwing EngineCapabilityRefusal', async () => withEnv({
    GBRAIN_HOME: gbrainHome,
    GBRAIN_SYNC_FAILURES_DIR: gbrainDotDir,
  }, async () => {
    const rustStub = Object.create(engine, {
      kind: { value: 'rust', enumerable: true },
      capabilities: { value: new Set(['sources', 'config', 'pages']), enumerable: true },
      executeRaw: {
        value: async () => {
          throw Object.assign(new Error('raw_sql unsupported on rust'), { code: 'engine_capability_missing' });
        },
        enumerable: true,
      },
    });
    const handled = await maybeHandleLiveAutopilotBareSync(rustStub, ['--json'], {
      probeLocal: () => ({ live: false, reason: 'not_running' }),
    });
    expect(handled).toBe(false);
  }));

  test('Blocker 4: paused local daemon cannot requalify through its own live DB notifier row on the same host', async () => withEnv({
    GBRAIN_HOME: gbrainHome,
    GBRAIN_SYNC_FAILURES_DIR: gbrainDotDir,
  }, async () => {
    const { hostIdFor } = await import('../src/core/persistence/identity.ts');
    const fakeAutopilot = Bun.spawn([process.execPath, '-e', 'setTimeout(() => {}, 30000)', '--', 'gbrain', 'autopilot'], { stdout: 'ignore', stderr: 'ignore' });
    try {
      const head = git(repoDir, 'rev-parse', 'HEAD');
      await writeSyncAnchor(engine, 'default', 'last_commit', head);
      await writeChunkerVersion(engine, 'default', chunkerStamp());
      await engine.executeRaw(
        `INSERT INTO sync_notifier_sources (source_id, owner_host_id, owner_kind, owner_pid, state, observed_head, observed_at, updated_at)
         VALUES ('default', $1, 'autopilot', $2, 'idle', $3, now(), now())
         ON CONFLICT (source_id) DO UPDATE SET owner_host_id = EXCLUDED.owner_host_id, owner_kind = EXCLUDED.owner_kind, owner_pid = EXCLUDED.owner_pid, state = EXCLUDED.state`,
        [hostIdFor(engine), fakeAutopilot.pid, head],
      );

      const handled = await maybeHandleLiveAutopilotBareSync(engine, ['--json'], {
        probeLocal: () => ({ live: false, reason: 'paused' }),
      });
      expect(handled).toBe(false);
    } finally {
      fakeAutopilot.kill();
      await fakeAutopilot.exited;
    }
  }));

  test('Blocker 5: corrupt/missing persistence_brain singleton (storage_error) fails open instead of treating brain as unmanaged', async () => withEnv({
    GBRAIN_HOME: gbrainHome,
    GBRAIN_SYNC_FAILURES_DIR: gbrainDotDir,
  }, async () => {
    const saved = await engine.executeRaw<Record<string, unknown>>('SELECT * FROM persistence_brain');
    await engine.executeRaw('DELETE FROM persistence_brain');
    try {
      const handled = await maybeHandleLiveAutopilotBareSync(engine, ['--json'], {
        probeLocal: () => ({
          live: true,
          pid: 42424,
          heartbeat_age_seconds: 5,
          stale_after_seconds: 900,
          phase: 'sleep',
          next_tick_at: null,
        }),
        readNotifier: async () => null,
      });
      expect(handled).toBe(false);
    } finally {
      for (const row of saved) {
        await engine.executeRaw(
          `INSERT INTO persistence_brain (singleton, brain_id, enabled, mode_epoch, activated_at)
           VALUES (1, $1, $2, $3, $4)
           ON CONFLICT (singleton) DO NOTHING`,
          [row.brain_id, row.enabled, row.mode_epoch, row.activated_at],
        );
      }
    }
  }));

  test('Blocker 7: matching HEAD does not declare already_up_to_date when chunker_version is obsolete or working-tree import is enabled', async () => withEnv({
    GBRAIN_HOME: gbrainHome,
    GBRAIN_SYNC_FAILURES_DIR: gbrainDotDir,
  }, async () => {
    const head = git(repoDir, 'rev-parse', 'HEAD');
    await writeSyncAnchor(engine, 'default', 'last_commit', head);
    const liveDeps = {
      probeLocal: () => ({
        live: true as const,
        pid: 42424,
        heartbeat_age_seconds: 5,
        stale_after_seconds: 900,
        phase: 'sleep' as const,
        next_tick_at: null,
      }),
    };

    const pgFacade = Object.create(engine, { kind: { value: 'postgres', enumerable: true } });

    // Obsolete chunker_version: worker-backed Postgres queues reindex; non-worker PGLite fails open (cannot use equal-HEAD marker)
    await writeChunkerVersion(engine, 'default', '0;stale=1');
    const liveWorkerDeps = { ...liveDeps, readWorkers: () => [{ queue: 'default' }] };
    const obsoletePg = await captureRun(() => maybeHandleLiveAutopilotBareSync(pgFacade, ['--json'], liveWorkerDeps));
    expect(obsoletePg.value).toBe(true);
    expect(JSON.parse(obsoletePg.stdout.trim()).action).toBe('queued');
    expect(JSON.parse(obsoletePg.stdout.trim()).freshness.up_to_date).toBe(false);
    expect(await maybeHandleLiveAutopilotBareSync(engine, ['--json'], liveDeps)).toBe(false);

    // Current chunker_version + sync.include_working_tree=true: worker-backed Postgres queues; non-worker PGLite fails open
    await engine.executeRaw('DELETE FROM minion_jobs');
    await writeChunkerVersion(engine, 'default', chunkerStamp());
    await engine.setConfig('sync.include_working_tree', 'true');
    const wtPg = await captureRun(() => maybeHandleLiveAutopilotBareSync(pgFacade, ['--json'], liveWorkerDeps));
    expect(wtPg.value).toBe(true);
    expect(JSON.parse(wtPg.stdout.trim()).action).toBe('queued');
    expect(JSON.parse(wtPg.stdout.trim()).freshness.up_to_date).toBe(false);
    expect(await maybeHandleLiveAutopilotBareSync(engine, ['--json'], liveDeps)).toBe(false);
  }));

  test('Blocker 8: pre-connect PGLite live autopilot guard returns fast only when live autopilot holds the DB lock', async () => {
    const pgliteCfg = { engine: 'pglite' as const, database_path: dbPath };
    const liveAutopilot = () => ({
      live: true as const,
      pid: 71717,
      heartbeat_age_seconds: 4,
      stale_after_seconds: 900,
      phase: 'sleep' as const,
      next_tick_at: null,
      repo_path: repoDir,
    });

    // When live autopilot owns the PGLite lock and covers cwd -> fast non-blocking return
    const hit = await captureRun(() => maybeHandlePreconnectLiveAutopilotBareSync(pgliteCfg, ['--json'], {
      probeLocal: liveAutopilot,
      inspectPgliteHolder: () => ({ held: true, pid: 71717, live: true, startedAt: null, command: 'gbrain autopilot' } as any),
      brainId: 'host',
      cwd: repoDir,
      env: {},
    }));
    expect(hit.value).toBe(true);
    expect(JSON.parse(hit.stdout.trim())).toMatchObject({
      status: 'delegated_to_autopilot',
      action: 'active',
      autopilot: { live: true, pid: 71717 },
    });

    // When another process (e.g., serve) owns the PGLite lock -> fall through to serve delegation
    expect(await maybeHandlePreconnectLiveAutopilotBareSync(pgliteCfg, ['--json'], {
      probeLocal: liveAutopilot,
      inspectPgliteHolder: () => ({ held: true, pid: 99999, live: true, startedAt: null, command: 'gbrain serve' } as any),
      brainId: 'host',
      env: {},
    })).toBe(false);

    // When GBRAIN_SOURCE is set -> fall through so DB validation runs
    expect(await maybeHandlePreconnectLiveAutopilotBareSync(pgliteCfg, ['--json'], {
      probeLocal: liveAutopilot,
      inspectPgliteHolder: () => ({ held: true, pid: 71717, live: true, startedAt: null, command: 'gbrain autopilot' } as any),
      brainId: 'host',
      env: { GBRAIN_SOURCE: 'custom-src' },
    })).toBe(false);

    // Explicit --foreground bypasses pre-connect guard
    expect(await maybeHandlePreconnectLiveAutopilotBareSync(pgliteCfg, ['--foreground'], {
      probeLocal: liveAutopilot,
      inspectPgliteHolder: () => ({ held: true, pid: 71717, live: true, startedAt: null, command: 'gbrain autopilot' } as any),
      brainId: 'host',
      env: {},
    })).toBe(false);
  });

  test('Blocker 9: Postgres DB URL mismatch ignores host lockfile and mounted brain emits --brain in recovery commands', async () => withEnv({
    GBRAIN_HOME: gbrainHome,
    GBRAIN_SYNC_FAILURES_DIR: gbrainDotDir,
  }, async () => {
    const head = git(repoDir, 'rev-parse', 'HEAD');
    await writeSyncAnchor(engine, 'default', 'last_commit', head);
    await writeChunkerVersion(engine, 'default', chunkerStamp());
    const pgFacade = Object.create(engine, { kind: { value: 'postgres', enumerable: true } });

    // 1. Different active Postgres DB URL than host config file -> local autopilot lockfile does NOT apply
    const mismatched = await maybeHandleLiveAutopilotBareSync(pgFacade, ['--json'], {
      probeLocal: () => ({
        live: true,
        pid: 42424,
        heartbeat_age_seconds: 5,
        stale_after_seconds: 900,
        phase: 'sleep',
        next_tick_at: null,
      }),
      readNotifier: async () => null,
      hostConfig: { engine: 'postgres', database_url: 'postgres://localhost/db-b' },
      hostFileConfig: { engine: 'postgres', database_url: 'postgres://localhost/db-a' },
    });
    expect(mismatched).toBe(false);

    // 2. Mounted Postgres brain qualifying via its own DB notifier carries --brain in every emitted command
    const mounted = await captureRun(() => maybeHandleLiveAutopilotBareSync(pgFacade, ['--json'], {
      brainId: 'team-mount',
      probeLocal: () => ({ live: false, reason: 'not_running' }),
      readNotifier: async () => ({
        resident: { kind: 'autopilot', pid: 77777, host_id: 'remote-host', live: true },
        state: 'idle',
        reason: null,
        detection_mode: 'watch',
        first_due_at: null,
        attempts: 0,
        next_retry_at: null,
        last_error: null,
        observed_head: head,
        observed_at: new Date().toISOString(),
        pending_markers: [],
        stalled: false,
        drain_holder: null,
        recorded_resident: null,
        fix: null,
      }),
    }));
    expect(mounted.value).toBe(true);
    const parsed = JSON.parse(mounted.stdout.trim());
    expect(parsed.next).toEqual({
      status_command: 'gbrain --brain team-mount sync status --source default --json',
      jobs_command: 'gbrain --brain team-mount jobs list --name sync --json',
      verify_page_command: 'gbrain --brain team-mount get <slug>',
      foreground_command: 'gbrain --brain team-mount sync --foreground --source default',
    });

    // 3. Explicit --brain host is preserved (never stripped) so recovery commands do not target a mounted cwd
    const explicitHost = await captureRun(() => maybeHandleLiveAutopilotBareSync(pgFacade, ['--json'], {
      explicitBrain: 'host',
      brainId: 'host',
      probeLocal: () => ({
        live: true,
        pid: 42424,
        heartbeat_age_seconds: 5,
        stale_after_seconds: 900,
        phase: 'sleep',
        next_tick_at: null,
      }),
      readNotifier: async () => null,
    }));
    expect(explicitHost.value).toBe(true);
    expect(JSON.parse(explicitHost.stdout.trim()).next.foreground_command).toBe('gbrain --brain host sync --foreground --source default');
  }));

  test('Capy review #1: managed Postgres serve-only notifier never claims a queue worker for equal-HEAD or behind-HEAD work', async () => withEnv({
    GBRAIN_HOME: gbrainHome,
    GBRAIN_SYNC_FAILURES_DIR: gbrainDotDir,
  }, async () => {
    const head = git(repoDir, 'rev-parse', 'HEAD');
    await writeSyncAnchor(engine, 'default', 'last_commit', head);
    await writeChunkerVersion(engine, 'default', chunkerStamp());
    await engine.executeRaw('DELETE FROM minion_jobs');
    await engine.executeRaw('DELETE FROM sync_wanted_markers');
    await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
    const pgFacade = Object.create(engine, { kind: { value: 'postgres', enumerable: true } });
    const serveOnlyNotifier = async () => ({
      resident: { kind: 'serve', pid: 88888, host_id: 'remote-host', live: true },
      state: 'idle' as const,
      reason: null,
      detection_mode: 'watch' as const,
      first_due_at: null,
      attempts: 0,
      next_retry_at: null,
      last_error: null,
      observed_head: head,
      observed_at: new Date().toISOString(),
      pending_markers: [],
      stalled: false,
      drain_holder: null,
      recorded_resident: null,
      fix: null,
    });

    try {
      // 1. Equal-HEAD + sync.include_working_tree=true with ONLY serve notifier (no worker):
      // must fail open so uncommitted edits are imported synchronously instead of orphaned in minion_jobs.
      await engine.setConfig('sync.include_working_tree', 'true');
      const equalHeadServeOnly = await maybeHandleLiveAutopilotBareSync(pgFacade, ['--json'], {
        probeLocal: () => ({ live: false, reason: 'not_running' }),
        readNotifier: serveOnlyNotifier,
      });
      expect(equalHeadServeOnly).toBe(false);
      expect(await new MinionQueue(engine).getJobs({ name: 'sync', limit: 10 })).toHaveLength(0);

      // 2. Behind-HEAD with ONLY serve notifier (no worker): must nudge with job_id IS NULL
      // so serve's readOwedMarkers drains it (never attaching a waiting job_id that readOwedMarkers skips).
      await engine.setConfig('sync.include_working_tree', 'false');
      await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
      await writeSyncAnchor(engine, 'default', 'last_commit', '0000000000000000000000000000000000000000');
      await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
      const behindServeOnly = await captureRun(() => maybeHandleLiveAutopilotBareSync(pgFacade, ['--json'], {
        probeLocal: () => ({ live: false, reason: 'not_running' }),
        readNotifier: serveOnlyNotifier,
      }));
      expect(behindServeOnly.value).toBe(true);
      expect(JSON.parse(behindServeOnly.stdout.trim()).action).toBe('nudged');
      expect(await new MinionQueue(engine).getJobs({ name: 'sync', limit: 10 })).toHaveLength(0);
      const serveMarker = await engine.executeRaw<{ job_id: number | null }>(
        `SELECT job_id FROM sync_wanted_markers WHERE source_id = 'default' AND intent = 'freshness'`,
      );
      expect(serveMarker[0]?.job_id).toBeNull();

      // 3. When a real jobs-worker IS live (resident_kind === 'jobs-worker'), equal-HEAD working-tree
      // work queues a MinionQueue sync job and attaches job_id.
      await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
      await writeSyncAnchor(engine, 'default', 'last_commit', head);
      await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
      await engine.setConfig('sync.include_working_tree', 'true');
      const withJobsWorker = await captureRun(() => maybeHandleLiveAutopilotBareSync(pgFacade, ['--json'], {
        probeLocal: () => ({ live: false, reason: 'not_running' }),
        readNotifier: async () => ({
          ...(await serveOnlyNotifier()),
          resident: { kind: 'jobs-worker', pid: 88889, host_id: 'remote-host', live: true },
        }),
      }));
      expect(withJobsWorker.value).toBe(true);
      expect(JSON.parse(withJobsWorker.stdout.trim()).action).toBe('queued');

      // 4. Remote multi-host worker evidence via active_healthy job lock on queue 'default' also qualifies
      // even when the notifier resident on this source is 'serve'.
      await engine.executeRaw('DELETE FROM minion_jobs');
      const q = new MinionQueue(engine);
      await q.add('embed', {});
      const claimed = await q.claim('worker-test-1', 300_000, 'default', ['embed']);
      expect(claimed).not.toBeNull();
      const withActiveDbWorker = await captureRun(() => maybeHandleLiveAutopilotBareSync(pgFacade, ['--json'], {
        probeLocal: () => ({ live: false, reason: 'not_running' }),
        readNotifier: serveOnlyNotifier,
      }));
      expect(withActiveDbWorker.value).toBe(true);
      expect(JSON.parse(withActiveDbWorker.stdout.trim()).action).toBe('queued');
    } finally {
      await engine.setConfig('sync.include_working_tree', 'false');
      await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
      await engine.executeRaw('DELETE FROM minion_jobs');
      await engine.executeRaw('DELETE FROM sync_wanted_markers');
    }
  }));

  test('Capy review #2: pre-connect PGLite shortcut fails open for uncovered checkout B, nested repo, or unknown daemon repo', async () => {
    const pgliteCfg = { engine: 'pglite' as const, database_path: dbPath };
    const checkoutB = mkdtempSync(join(tmpdir(), 'gbrain-preconnect-other-'));
    const subInA = join(repoDir, 'notes-sub');
    const nestedGitInA = join(repoDir, 'nested-repo');
    mkdirSync(subInA, { recursive: true });
    mkdirSync(nestedGitInA, { recursive: true });
    git(nestedGitInA, 'init', '-q');

    try {
      const liveWithRepoA = () => ({
        live: true as const,
        pid: 71717,
        heartbeat_age_seconds: 4,
        stale_after_seconds: 900,
        phase: 'sleep' as const,
        next_tick_at: null,
        repo_path: repoDir,
      });
      const lockHeldByAutopilot = () => ({ held: true, pid: 71717, live: true, startedAt: null, command: 'gbrain autopilot' } as any);

      // 1. Checkout B (different directory from autopilot's checkout A) -> MUST fail open!
      expect(await maybeHandlePreconnectLiveAutopilotBareSync(pgliteCfg, ['--json'], {
        probeLocal: liveWithRepoA,
        inspectPgliteHolder: lockHeldByAutopilot,
        brainId: 'host',
        cwd: checkoutB,
        env: {},
      })).toBe(false);

      // 2. Nested git repository inside checkout A -> MUST fail open!
      expect(await maybeHandlePreconnectLiveAutopilotBareSync(pgliteCfg, ['--json'], {
        probeLocal: liveWithRepoA,
        inspectPgliteHolder: lockHeldByAutopilot,
        brainId: 'host',
        cwd: nestedGitInA,
        env: {},
      })).toBe(false);

      // 3. Unknown daemon repo (neither heartbeat repo_path nor --repo arg) -> MUST fail open!
      expect(await maybeHandlePreconnectLiveAutopilotBareSync(pgliteCfg, ['--json'], {
        probeLocal: () => ({
          live: true as const,
          pid: 71717,
          heartbeat_age_seconds: 4,
          stale_after_seconds: 900,
          phase: 'sleep' as const,
          next_tick_at: null,
        }),
        inspectPgliteHolder: lockHeldByAutopilot,
        lockProbeDeps: { readProcessCommand: () => 'gbrain autopilot' },
        brainId: 'host',
        cwd: repoDir,
        env: {},
      })).toBe(false);

      // 4. Checkout A root itself -> covered, returns fast!
      const hitRoot = await captureRun(() => maybeHandlePreconnectLiveAutopilotBareSync(pgliteCfg, ['--json'], {
        probeLocal: liveWithRepoA,
        inspectPgliteHolder: lockHeldByAutopilot,
        brainId: 'host',
        cwd: repoDir,
        env: {},
      }));
      expect(hitRoot.value).toBe(true);

      // 5. Plain subdirectory inside checkout A (could be a nested registered source via #4342 without .gbrain-source) -> MUST fail open!
      expect(await maybeHandlePreconnectLiveAutopilotBareSync(pgliteCfg, ['--json'], {
        probeLocal: liveWithRepoA,
        inspectPgliteHolder: lockHeldByAutopilot,
        brainId: 'host',
        cwd: subInA,
        env: {},
      })).toBe(false);

      // 6. Legacy daemon without heartbeat repo_path, proven via --repo or --repo= in cmdline -> covered for A, fails open for B!
      const hitLegacyEq = await captureRun(() => maybeHandlePreconnectLiveAutopilotBareSync(pgliteCfg, ['--json'], {
        probeLocal: () => ({
          live: true as const,
          pid: 71717,
          heartbeat_age_seconds: 4,
          stale_after_seconds: 900,
          phase: 'sleep' as const,
          next_tick_at: null,
        }),
        inspectPgliteHolder: lockHeldByAutopilot,
        lockProbeDeps: { readProcessCommand: () => `gbrain autopilot --repo=${repoDir}` },
        brainId: 'host',
        cwd: repoDir,
        env: {},
      }));
      expect(hitLegacyEq.value).toBe(true);
      const hitLegacyCmd = await captureRun(() => maybeHandlePreconnectLiveAutopilotBareSync(pgliteCfg, ['--json'], {
        probeLocal: () => ({
          live: true as const,
          pid: 71717,
          heartbeat_age_seconds: 4,
          stale_after_seconds: 900,
          phase: 'sleep' as const,
          next_tick_at: null,
        }),
        inspectPgliteHolder: lockHeldByAutopilot,
        lockProbeDeps: { readProcessCommand: () => `gbrain autopilot --repo ${repoDir}` },
        brainId: 'host',
        cwd: repoDir,
        env: {},
      }));
      expect(hitLegacyCmd.value).toBe(true);
      expect(await maybeHandlePreconnectLiveAutopilotBareSync(pgliteCfg, ['--json'], {
        probeLocal: () => ({
          live: true as const,
          pid: 71717,
          heartbeat_age_seconds: 4,
          stale_after_seconds: 900,
          phase: 'sleep' as const,
          next_tick_at: null,
        }),
        inspectPgliteHolder: lockHeldByAutopilot,
        lockProbeDeps: { readProcessCommand: () => `gbrain autopilot --repo ${repoDir}` },
        brainId: 'host',
        cwd: checkoutB,
        env: {},
      })).toBe(false);
    } finally {
      rmSync(checkoutB, { recursive: true, force: true });
      rmSync(subInA, { recursive: true, force: true });
      rmSync(nestedGitInA, { recursive: true, force: true });
    }
  });

  test('GST-5805: Postgres host configured via ~/.gbrain/.env detects real local autopilot lockfile, skips drain-lease follow, and honors cross-DB override + opt-out flags', async () => {
    const envHome = mkdtempSync(join(tmpdir(), 'gbrain-pg-envfile-guard-'));
    const gbrainDir = join(envHome, '.gbrain');
    mkdirSync(gbrainDir, { recursive: true });
    const dbUrl = 'postgres://db.acme-example.internal:5432/brain_a';
    writeFileSync(join(gbrainDir, 'config.json'), JSON.stringify({ engine: 'postgres' }) + '\n');
    writeFileSync(join(gbrainDir, '.env'), `DATABASE_URL=${dbUrl}\n`);

    const sleeper = Bun.spawn([process.execPath, '-e', 'setTimeout(() => {}, 30000)', '--', 'gbrain', 'autopilot'], { stdout: 'ignore', stderr: 'ignore' });
    try {
      const now = new Date();
      writeFileSync(join(gbrainDir, 'autopilot.lock'), `${sleeper.pid}\n`);
      utimesSync(join(gbrainDir, 'autopilot.lock'), now, now);
      writeFileSync(
        join(gbrainDir, 'autopilot.heartbeat.json'),
        JSON.stringify({
          pid: sleeper.pid,
          written_at: now.toISOString(),
          phase: 'sleep',
          interval_s: 300,
          base_interval_s: 300,
          next_tick_at: new Date(now.getTime() + 300_000).toISOString(),
          repo_path: repoDir,
        }) + '\n',
      );

      await withEnv({
        GBRAIN_HOME: envHome,
        GBRAIN_SYNC_FAILURES_DIR: gbrainDir,
        DATABASE_URL: undefined,
        GBRAIN_DATABASE_URL: undefined,
        GBRAIN_SYNC_NO_DELEGATE: undefined,
      }, async () => {
        const head = git(repoDir, 'rev-parse', 'HEAD');
        await writeSyncAnchor(engine, 'default', 'last_commit', head);
        await writeChunkerVersion(engine, 'default', chunkerStamp());
        const pgFacade = Object.create(engine, {
          kind: { value: 'postgres', enumerable: true },
          connectedDatabaseUrl: { value: dbUrl, enumerable: true },
        });

        // 1. Pre-connect persistence delegation returns false on Postgres without calling writer_sync.
        expect(await maybeDelegateSyncToPersistence(loadConfig(), [])).toBe(false);

        // 2. Bare gbrain sync --json detects the real local autopilot lockfile via ~/.gbrain/.env (no injected probeLocal).
        const handled = await captureRun(() => maybeHandleLiveAutopilotBareSync(pgFacade, ['--json']));
        expect(handled.value).toBe(true);
        const payload = JSON.parse(handled.stdout.trim());
        expect(payload).toMatchObject({
          status: 'delegated_to_autopilot',
          action: 'already_up_to_date',
          source_id: 'default',
          autopilot: { live: true, source: 'local_daemon', pid: sleeper.pid },
          next: { foreground_command: 'gbrain sync --foreground --source default' },
        });
        expect(handled.stderr).toContain('Autopilot is already running');

        // 3. Managed Postgres drain-lease follow is skipped under live autopilot.
        await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
        try {
          expect(await shouldSkipDrainLeaseFollowUnderAutopilot(pgFacade, ['--source', 'default'], {
            sourceId: 'default',
            dryRun: false,
            watch: false,
            foreground: false,
            timeoutSeconds: undefined,
          })).toBe(true);
        } finally {
          await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
        }

        // 4. Explicit flags still bypass bare-sync guard per #11239.
        for (const args of [['--foreground'], ['--source', 'default'], ['--dry-run'], ['--no-pull'], ['--no-embed'], ['--no-delegate']]) {
          expect(await maybeHandleLiveAutopilotBareSync(pgFacade, args)).toBe(false);
        }

        // 5. GBRAIN_SYNC_NO_DELEGATE=1 bypasses preconnect delegation and hits maybeHandleLiveAutopilotBareSync cleanly once.
        await withEnv({ GBRAIN_SYNC_NO_DELEGATE: '1' }, async () => {
          const pre = await captureRun(() => maybeDelegateSyncToPersistence(loadConfig(), ['--json']));
          expect(pre.value).toBe(false);
          expect(pre.stdout).toBe('');
          expect(pre.stderr).toBe('');
          const post = await captureRun(() => maybeHandleLiveAutopilotBareSync(pgFacade, ['--json']));
          expect(post.value).toBe(true);
          expect(post.stdout.trim().split('\n')).toHaveLength(1);
          expect(JSON.parse(post.stdout.trim()).status).toBe('delegated_to_autopilot');
        });

        // 6. Blocker 9 preserved on .env hosts: overriding GBRAIN_DATABASE_URL to another DB fails closed.
        const otherUrl = 'postgres://other.acme-example.internal:5432/brain_b';
        await withEnv({ GBRAIN_DATABASE_URL: otherUrl }, async () => {
          const otherPg = Object.create(engine, {
            kind: { value: 'postgres', enumerable: true },
            connectedDatabaseUrl: { value: otherUrl, enumerable: true },
          });
          expect(await maybeHandleLiveAutopilotBareSync(otherPg, ['--json'])).toBe(false);
        });

        // 7. When no local autopilot is running and host.json does not exist yet, remote DB notifier
        //    matching does not mint host.json via isRejectedLocalResident.
        rmSync(join(gbrainDir, 'autopilot.lock'), { force: true });
        rmSync(join(gbrainDir, 'persistence', 'host.json'), { force: true });
        rmSync(join(gbrainDir, 'autopilot.heartbeat.json'), { force: true });
        await engine.executeRaw(
          `INSERT INTO sync_notifier_leases (host_id, owner_id, resident_kind, pid, renewed_at, expires_at)
           VALUES ('remote-only-host', 'remote-ap', 'autopilot', $1, now(), now() + interval '5 minutes')
           ON CONFLICT (host_id) DO UPDATE SET owner_id = EXCLUDED.owner_id, resident_kind = EXCLUDED.resident_kind, pid = EXCLUDED.pid, expires_at = EXCLUDED.expires_at`,
          [sleeper.pid],
        );
        await engine.executeRaw(
          `INSERT INTO sync_notifier_sources (source_id, owner_host_id, owner_kind, owner_pid, state, observed_head, observed_at, updated_at)
           VALUES ('default', 'remote-only-host', 'autopilot', $1, 'idle', $2, now(), now())
           ON CONFLICT (source_id) DO UPDATE SET owner_host_id = EXCLUDED.owner_host_id, owner_kind = EXCLUDED.owner_kind, owner_pid = EXCLUDED.owner_pid, state = EXCLUDED.state`,
          [sleeper.pid, head],
        );
        try {
          const remoteOnly = await captureRun(() => maybeHandleLiveAutopilotBareSync(pgFacade, ['--json']));
          expect(remoteOnly.value).toBe(true);
          expect(JSON.parse(remoteOnly.stdout.trim()).autopilot.source).toBe('notifier_resident');
          expect(await Bun.file(join(gbrainDir, 'persistence', 'host.json')).exists()).toBe(false);
        } finally {
          await engine.executeRaw("DELETE FROM sync_notifier_sources WHERE owner_host_id = 'remote-only-host'");
          await engine.executeRaw("DELETE FROM sync_notifier_leases WHERE host_id = 'remote-only-host'");
        }
      });
    } finally {
      sleeper.kill();
      await sleeper.exited;
      rmSync(envHome, { recursive: true, force: true });
    }
  });

  test('GST-5805: pure container-env Postgres host detects real local autopilot (legacy + heartbeat metadata) and discovers local jobs worker', async () => {
    const envHome = mkdtempSync(join(tmpdir(), 'gbrain-pg-container-env-guard-'));
    const gbrainDir = join(envHome, '.gbrain');
    mkdirSync(gbrainDir, { recursive: true });
    const dbUrl = 'postgres://container.acme-example.internal:5432/brain_a';
    // Pure container env: config.json has no database_url and no ~/.gbrain/.env exists.
    writeFileSync(join(gbrainDir, 'config.json'), JSON.stringify({ engine: 'postgres' }) + '\n');

    const sleeper = Bun.spawn([process.execPath, '-e', 'setTimeout(() => {}, 30000)', '--', 'gbrain', 'autopilot'], { stdout: 'ignore', stderr: 'ignore' });
    const workerProc = Bun.spawn([process.execPath, '-e', 'setTimeout(() => {}, 30000)', '--', 'gbrain', 'jobs', 'work'], { stdout: 'ignore', stderr: 'ignore' });
    try {
      const now = new Date();
      writeFileSync(join(gbrainDir, 'autopilot.lock'), `${sleeper.pid}\n`);
      utimesSync(join(gbrainDir, 'autopilot.lock'), now, now);
      writeFileSync(
        join(gbrainDir, 'autopilot.heartbeat.json'),
        JSON.stringify({
          pid: sleeper.pid,
          written_at: now.toISOString(),
          phase: 'sleep',
          interval_s: 300,
          base_interval_s: 300,
          next_tick_at: new Date(now.getTime() + 300_000).toISOString(),
          repo_path: repoDir,
        }) + '\n',
      );

      await withEnv({
        GBRAIN_HOME: envHome,
        GBRAIN_SYNC_FAILURES_DIR: gbrainDir,
        DATABASE_URL: dbUrl,
        GBRAIN_DATABASE_URL: undefined,
      }, async () => {
        const head = git(repoDir, 'rev-parse', 'HEAD');
        await writeSyncAnchor(engine, 'default', 'last_commit', head);
        await writeChunkerVersion(engine, 'default', chunkerStamp());
        const pgFacade = Object.create(engine, {
          kind: { value: 'postgres', enumerable: true },
          connectedDatabaseUrl: { value: dbUrl, enumerable: true },
        });

        const { localHostId } = await import('../src/core/persistence/identity.ts');
        const hostId = localHostId();

        // 1. Legacy heartbeat on pure container env without PID-pinned DB evidence fails closed
        //    even when repo_path matches (prevents cloned staging DB false matches).
        expect(await maybeHandleLiveAutopilotBareSync(pgFacade, ['--json'])).toBe(false);

        // 2. Unrelated live 'serve' consumer / lease on this host does NOT vouch for a legacy local autopilot PID
        //    (even when sync_notifier_sources still carries a stale observation row for the autopilot PID).
        await engine.executeRaw(
          `INSERT INTO persistence_consumers (host_id, pid, nonce, pid_ns, kind, mode, started_at, renewed_at, host_json_path, persistence_home, version)
           VALUES ($1::uuid, $2, 'serve-nonce-1', NULL, 'serve', 'full', now(), now(), 'embedded', 'embedded', '0.0.0-test')`,
          [hostId, workerProc.pid],
        );
        await engine.executeRaw(
          `INSERT INTO sync_notifier_leases (host_id, owner_id, resident_kind, pid, renewed_at, expires_at)
           VALUES ($1, 'serve-owner-1', 'serve', $2, now(), now() + interval '5 minutes')
           ON CONFLICT (host_id) DO UPDATE SET owner_id = EXCLUDED.owner_id, resident_kind = EXCLUDED.resident_kind, pid = EXCLUDED.pid, expires_at = EXCLUDED.expires_at`,
          [hostId, workerProc.pid],
        );
        try {
          expect(await maybeHandleLiveAutopilotBareSync(pgFacade, ['--json'])).toBe(false);
          // Even when another source retains a stale sync_notifier_sources row for the autopilot PID
          // alongside a live 'serve' lease on this host, atomic readLease rejects it for 'default'.
          await engine.executeRaw(
            `INSERT INTO sources (id, name, local_path, archived) VALUES ('other-stale-src', 'Other', '/tmp/unrelated-other-source', false)
             ON CONFLICT (id) DO NOTHING`,
          );
          await engine.executeRaw(
            `INSERT INTO sync_notifier_sources (source_id, owner_host_id, owner_kind, owner_pid, state, observed_head, observed_at, updated_at)
             VALUES ('other-stale-src', $1, 'autopilot', $2, 'idle', $3, now(), now())
             ON CONFLICT (source_id) DO UPDATE SET owner_host_id = EXCLUDED.owner_host_id, owner_kind = EXCLUDED.owner_kind, owner_pid = EXCLUDED.owner_pid, state = EXCLUDED.state`,
            [hostId, sleeper.pid, head],
          );
          expect(await detectLiveAutopilotForSync(pgFacade, 'default')).toBeNull();
        } finally {
          await engine.executeRaw('DELETE FROM persistence_consumers WHERE host_id = $1::uuid', [hostId]);
          await engine.executeRaw('DELETE FROM sync_notifier_sources WHERE owner_host_id = $1', [hostId]);
          await engine.executeRaw("DELETE FROM sources WHERE id = 'other-stale-src'");
          await engine.executeRaw('DELETE FROM sync_notifier_leases WHERE host_id = $1', [hostId]);
        }

        // 3. Legacy heartbeat corroborated via PID-pinned autopilot DB consumer row on THIS host + DB matches.
        await engine.executeRaw(
          `INSERT INTO persistence_consumers (host_id, pid, nonce, pid_ns, kind, mode, started_at, renewed_at, host_json_path, persistence_home, version)
           VALUES ($1::uuid, $2, 'ap-nonce-1', NULL, 'autopilot', 'full', now(), now(), 'embedded', 'embedded', '0.0.0-test')`,
          [hostId, sleeper.pid],
        );
        try {
          const legacyHit = await captureRun(() => maybeHandleLiveAutopilotBareSync(pgFacade, ['--json']));
          expect(legacyHit.value).toBe(true);
          expect(JSON.parse(legacyHit.stdout.trim())).toMatchObject({
            status: 'delegated_to_autopilot',
            action: 'already_up_to_date',
            autopilot: { live: true, source: 'local_daemon', pid: sleeper.pid },
          });

          // 4. Behind HEAD + local workers.json entry (no deps.readWorkers override) -> queues single-flight sync job.
          const cleanupWorker = registerWorker({
            pid: workerProc.pid,
            queue: 'default',
            started_at: now.getTime(),
            nice_requested: 0,
            nice_effective: 0,
          });
          try {
            await writeSyncAnchor(engine, 'default', 'last_commit', '0000000000000000000000000000000000000000');
            const queued = await captureRun(() => maybeHandleLiveAutopilotBareSync(pgFacade, ['--json']));
            expect(queued.value).toBe(true);
            expect(JSON.parse(queued.stdout.trim())).toMatchObject({
              status: 'delegated_to_autopilot',
              action: 'queued',
              source_id: 'default',
            });
            await engine.executeRaw(`DELETE FROM minion_jobs WHERE name = 'sync'`);
            await writeSyncAnchor(engine, 'default', 'last_commit', head);
          } finally {
            cleanupWorker();
          }
        } finally {
          await engine.executeRaw('DELETE FROM persistence_consumers WHERE host_id = $1::uuid', [hostId]);
        }

        const otherDir = mkdtempSync(join(tmpdir(), 'gbrain-other-repo-'));
        try {

          // 5. New heartbeat with engine + brain_id + db_url_sha256:
          //    - matches equivalent normalized URL (postgresql://, uppercase host, sslmode) even if config.json has an older URL
          //    - rejects cloned staging DB override (different db_url_sha256 even when brain_id and repo_path match)
          //    - rejects cross-engine heartbeat (pglite vs postgres)
          //    - rejects same-URL DB recreated with a different brain_id
          const brainId = await engine.readPersistenceBrainId();
          expect(brainId).toBeTruthy();
          writeFileSync(join(gbrainDir, 'config.json'), JSON.stringify({ engine: 'postgres', database_url: 'postgres://old.acme-example.internal:5432/stale' }) + '\n');
          writeFileSync(
            join(gbrainDir, 'autopilot.heartbeat.json'),
            JSON.stringify({
              pid: sleeper.pid,
              written_at: now.toISOString(),
              phase: 'sleep',
              interval_s: 300,
              base_interval_s: 300,
              next_tick_at: new Date(now.getTime() + 300_000).toISOString(),
              repo_path: repoDir,
              engine: 'postgres',
              brain_id: brainId,
              db_url_sha256: databaseUrlFingerprint(dbUrl),
            }) + '\n',
          );
          const equivalentUrl = 'postgresql://CONTAINER.ACME-EXAMPLE.INTERNAL/brain_a?sslmode=require';
          const equivPg = Object.create(engine, {
            kind: { value: 'postgres', enumerable: true },
            connectedDatabaseUrl: { value: equivalentUrl, enumerable: true },
          });
          await withEnv({ DATABASE_URL: equivalentUrl }, async () => {
            const matched = await captureRun(() => maybeHandleLiveAutopilotBareSync(equivPg, ['--json']));
            expect(matched.value).toBe(true);
            expect(JSON.parse(matched.stdout.trim()).autopilot).toMatchObject({ source: 'local_daemon', pid: sleeper.pid });
          });

          const stagingCloneUrl = 'postgres://staging-clone.acme-example.internal:5432/brain_a';
          const stagingPg = Object.create(engine, {
            kind: { value: 'postgres', enumerable: true },
            connectedDatabaseUrl: { value: stagingCloneUrl, enumerable: true },
          });
          await withEnv({ GBRAIN_DATABASE_URL: stagingCloneUrl }, async () => {
            expect(await maybeHandleLiveAutopilotBareSync(stagingPg, ['--json'])).toBe(false);
          });

          // Cross-engine heartbeat (pglite) fails closed on Postgres.
          writeFileSync(
            join(gbrainDir, 'autopilot.heartbeat.json'),
            JSON.stringify({
              pid: sleeper.pid,
              written_at: now.toISOString(),
              phase: 'sleep',
              interval_s: 300,
              base_interval_s: 300,
              next_tick_at: new Date(now.getTime() + 300_000).toISOString(),
              repo_path: repoDir,
              engine: 'pglite',
              brain_id: brainId,
              db_url_sha256: databaseUrlFingerprint(dbUrl),
            }) + '\n',
          );
          expect(await maybeHandleLiveAutopilotBareSync(pgFacade, ['--json'])).toBe(false);

          // Same URL but recreated DB with a different brain_id fails closed.
          writeFileSync(
            join(gbrainDir, 'autopilot.heartbeat.json'),
            JSON.stringify({
              pid: sleeper.pid,
              written_at: now.toISOString(),
              phase: 'sleep',
              interval_s: 300,
              base_interval_s: 300,
              next_tick_at: new Date(now.getTime() + 300_000).toISOString(),
              repo_path: repoDir,
              engine: 'postgres',
              brain_id: '00000000-0000-0000-0000-000000000000',
              db_url_sha256: databaseUrlFingerprint(dbUrl),
            }) + '\n',
          );
          expect(await maybeHandleLiveAutopilotBareSync(pgFacade, ['--json'])).toBe(false);

          // Unparseable active URL fails closed against a heartbeat db_url_sha256 (never skips mismatch check).
          writeFileSync(
            join(gbrainDir, 'autopilot.heartbeat.json'),
            JSON.stringify({
              pid: sleeper.pid,
              written_at: now.toISOString(),
              phase: 'sleep',
              interval_s: 300,
              base_interval_s: 300,
              next_tick_at: new Date(now.getTime() + 300_000).toISOString(),
              repo_path: repoDir,
              engine: 'postgres',
              brain_id: brainId,
              db_url_sha256: databaseUrlFingerprint(dbUrl),
            }) + '\n',
          );
          const unparseablePg = Object.create(engine, {
            kind: { value: 'postgres', enumerable: true },
            connectedDatabaseUrl: { value: 'host=other.acme-example.internal dbname=brain_b', enumerable: true },
          });
          expect(await maybeHandleLiveAutopilotBareSync(unparseablePg, ['--json'])).toBe(false);

          // 6. Paused local autopilot on env-overridden Postgres (even when config.json holds pglite or another URL)
          //    still preserves localResult so isRejectedLocalResident blocks its own same-host DB notifier row (Blocker 4).
          writeFileSync(join(gbrainDir, 'config.json'), JSON.stringify({ engine: 'pglite', database_path: join(envHome, 'brain.pglite') }) + '\n');
          writeFileSync(join(gbrainDir, 'autopilot-paused'), 'paused\n');
          await engine.executeRaw(
            `INSERT INTO sync_notifier_leases (host_id, owner_id, resident_kind, pid, renewed_at, expires_at)
             VALUES ($1, 'autopilot-owner-1', 'autopilot', $2, now(), now() + interval '5 minutes')
             ON CONFLICT (host_id) DO UPDATE SET owner_id = EXCLUDED.owner_id, resident_kind = EXCLUDED.resident_kind, pid = EXCLUDED.pid, expires_at = EXCLUDED.expires_at`,
            [hostId, sleeper.pid],
          );
          await engine.executeRaw(
            `INSERT INTO sync_notifier_sources (source_id, owner_host_id, owner_kind, owner_pid, state, observed_head, observed_at, updated_at)
             VALUES ('default', $1, 'autopilot', $2, 'idle', $3, now(), now())
             ON CONFLICT (source_id) DO UPDATE SET owner_host_id = EXCLUDED.owner_host_id, owner_kind = EXCLUDED.owner_kind, owner_pid = EXCLUDED.owner_pid, state = EXCLUDED.state`,
            [hostId, sleeper.pid, head],
          );
          try {
            expect(await maybeHandleLiveAutopilotBareSync(pgFacade, ['--json'])).toBe(false);
          } finally {
            rmSync(join(gbrainDir, 'autopilot-paused'), { force: true });
            await engine.executeRaw('DELETE FROM sync_notifier_sources WHERE owner_host_id = $1', [hostId]);
            await engine.executeRaw('DELETE FROM sync_notifier_leases WHERE host_id = $1', [hostId]);
          }

          // 7. Cross-engine override: PGLite config.json + legacy heartbeat + shell DATABASE_URL=postgres:// fails closed.
          writeFileSync(join(gbrainDir, 'config.json'), JSON.stringify({ engine: 'pglite', database_path: join(envHome, 'brain.pglite') }) + '\n');
          writeFileSync(
            join(gbrainDir, 'autopilot.heartbeat.json'),
            JSON.stringify({
              pid: sleeper.pid,
              written_at: now.toISOString(),
              phase: 'sleep',
              interval_s: 300,
              base_interval_s: 300,
              next_tick_at: new Date(now.getTime() + 300_000).toISOString(),
              repo_path: repoDir,
            }) + '\n',
          );
          expect(await maybeHandleLiveAutopilotBareSync(pgFacade, ['--json'])).toBe(false);

          // 8. notifier_resident Postgres autopilot (no local lockfile) trusts local workers.json
          //    on a matching ~/.gbrain/.env host and does NOT trust it on a cross-DB override.
          rmSync(join(gbrainDir, 'autopilot.lock'), { force: true });
          rmSync(join(gbrainDir, 'autopilot.heartbeat.json'), { force: true });
          writeFileSync(join(gbrainDir, 'config.json'), JSON.stringify({ engine: 'postgres' }) + '\n');
          writeFileSync(join(gbrainDir, '.env'), `DATABASE_URL=${dbUrl}\n`);
          const cleanupWorker2 = registerWorker({
            pid: workerProc.pid,
            queue: 'default',
            started_at: now.getTime(),
            nice_requested: 0,
            nice_effective: 0,
          });
          await engine.executeRaw(
            `INSERT INTO sync_notifier_leases (host_id, owner_id, resident_kind, pid, renewed_at, expires_at)
             VALUES ('remote-host-1', 'remote-ap-1', 'autopilot', $1, now(), now() + interval '5 minutes')
             ON CONFLICT (host_id) DO UPDATE SET owner_id = EXCLUDED.owner_id, resident_kind = EXCLUDED.resident_kind, pid = EXCLUDED.pid, expires_at = EXCLUDED.expires_at`,
            [sleeper.pid],
          );
          await engine.executeRaw(
            `INSERT INTO sync_notifier_sources (source_id, owner_host_id, owner_kind, owner_pid, state, observed_head, observed_at, updated_at)
             VALUES ('default', 'remote-host-1', 'autopilot', $1, 'idle', $2, now(), now())
             ON CONFLICT (source_id) DO UPDATE SET owner_host_id = EXCLUDED.owner_host_id, owner_kind = EXCLUDED.owner_kind, owner_pid = EXCLUDED.owner_pid, state = EXCLUDED.state`,
            [sleeper.pid, head],
          );
          try {
            await writeSyncAnchor(engine, 'default', 'last_commit', '0000000000000000000000000000000000000000');
            const matchedNotifier = await captureRun(() => maybeHandleLiveAutopilotBareSync(pgFacade, ['--json']));
            expect(matchedNotifier.value).toBe(true);
            expect(JSON.parse(matchedNotifier.stdout.trim())).toMatchObject({
              status: 'delegated_to_autopilot',
              action: 'queued',
              autopilot: { source: 'notifier_resident', resident_kind: 'autopilot' },
            });
            await engine.executeRaw(`DELETE FROM minion_jobs WHERE name = 'sync'`);

            // Cross-DB override: localHostMatchesEngineForWorkers returns false, so local workers.json is ignored
            // (degrades to nudged rather than queueing a job for this host's worker).
            const crossDbUrl = 'postgres://other-db.acme-example.internal:5432/brain_b';
            const crossPg = Object.create(engine, {
              kind: { value: 'postgres', enumerable: true },
              connectedDatabaseUrl: { value: crossDbUrl, enumerable: true },
            });
            await withEnv({ GBRAIN_DATABASE_URL: crossDbUrl }, async () => {
              const crossNotifier = await captureRun(() => maybeHandleLiveAutopilotBareSync(crossPg, ['--json']));
              expect(crossNotifier.value).toBe(true);
              expect(JSON.parse(crossNotifier.stdout.trim())).toMatchObject({
                status: 'delegated_to_autopilot',
                action: 'nudged',
              });
            });
            await writeSyncAnchor(engine, 'default', 'last_commit', head);
          } finally {
            cleanupWorker2();
            await engine.executeRaw("DELETE FROM sync_notifier_sources WHERE owner_host_id = 'remote-host-1'");
            await engine.executeRaw("DELETE FROM sync_notifier_leases WHERE host_id = 'remote-host-1'");
          }
        } finally {
          rmSync(otherDir, { recursive: true, force: true });
        }
      });
    } finally {
      sleeper.kill();
      workerProc.kill();
      await Promise.all([sleeper.exited, workerProc.exited]);
      rmSync(envHome, { recursive: true, force: true });
    }
  });
});
