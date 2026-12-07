import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { runSync } from '../src/commands/sync.ts';
import {
  isBareSyncArgs,
  maybeHandleAutopilotLeaseContention,
  maybeHandleLiveAutopilotBareSync,
} from '../src/commands/sync/autopilot-guard.ts';
import { withDrainLease } from '../src/core/persistence/sync-lease.ts';
import { claimWorktree } from '../src/core/persistence/ownership.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { MinionQueue } from '../src/core/minions/queue.ts';
import { writeSyncAnchor } from '../src/core/sync-anchor.ts';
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
    for (const f of ['autopilot.lock', 'autopilot.heartbeat.json', 'autopilot-disabled', 'autopilot-paused', 'autopilot-operator-paused']) {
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
    OPENAI_API_KEY: undefined,
    ANTHROPIC_API_KEY: undefined,
  }, async () => {
    const head = git(repoDir, 'rev-parse', 'HEAD');
    await writeSyncAnchor(engine, 'default', 'last_commit', head);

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

  test('bare sync with live autopilot nudges/queues once and coalesces when source is behind HEAD', async () => withEnv({
    GBRAIN_HOME: gbrainHome,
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

    const first = await captureRun(() => maybeHandleLiveAutopilotBareSync(engine, ['--json'], liveDeps));
    expect(first.value).toBe(true);
    const firstJson = JSON.parse(first.stdout.trim());
    expect(firstJson).toMatchObject({
      status: 'delegated_to_autopilot',
      action: 'queued',
      source_id: 'default',
      freshness: { head_commit: newHead, up_to_date: false },
    });
    expect(typeof firstJson.job_id).toBe('number');

    const second = await captureRun(() => maybeHandleLiveAutopilotBareSync(engine, [], liveDeps));
    expect(second.value).toBe(true);
    expect(second.stdout).toContain('Autopilot is already running');
    expect(second.stdout).toContain('--foreground');
    expect(second.stdout).toContain('gbrain sync status --source default');

    const jobs = await new MinionQueue(engine).getJobs({ name: 'sync', limit: 10 });
    expect(jobs).toHaveLength(1);
    expect(jobs[0].id).toBe(firstJson.job_id);
  }));

  test('stale autopilot heartbeat fails open and runs normal synchronous sync', async () => withEnv({
    GBRAIN_HOME: gbrainHome,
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
  }, async () => {
    const head = git(repoDir, 'rev-parse', 'HEAD');
    await writeSyncAnchor(engine, 'default', 'last_commit', head);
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
    OPENAI_API_KEY: undefined,
    ANTHROPIC_API_KEY: undefined,
  }, async () => {
    const head = git(repoDir, 'rev-parse', 'HEAD');
    await writeSyncAnchor(engine, 'default', 'last_commit', head);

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
      `INSERT INTO sources (id, name, local_path, config, last_commit) VALUES ('remote-src', 'Remote Src', $1, '{}'::jsonb, $2)
       ON CONFLICT (id) DO UPDATE SET local_path = EXCLUDED.local_path, last_commit = EXCLUDED.last_commit`,
      [clonedDir, clonedHead],
    );

    const prevSource = process.env.GBRAIN_SOURCE;
    process.env.GBRAIN_SOURCE = 'remote-src';
    try {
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
    } finally {
      if (prevSource === undefined) delete process.env.GBRAIN_SOURCE;
      else process.env.GBRAIN_SOURCE = prevSource;
      await engine.executeRaw(`DELETE FROM sources WHERE id = 'remote-src'`);
    }
  }));

  test('source with syncEnabled=false, non-default PGLite checkout, unrelated notifier row, and invalid GBRAIN_SOURCE all fail open', async () => withEnv({
    GBRAIN_HOME: gbrainHome,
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

    const prevSource = process.env.GBRAIN_SOURCE;
    try {
      // 1. syncEnabled=false fails open even with live autopilot
      process.env.GBRAIN_SOURCE = 'opt-out-src';
      expect(await maybeHandleLiveAutopilotBareSync(engine, ['--json'], { probeLocal: liveLocal, readNotifier: async () => null })).toBe(false);

      // 2. Non-default checkout on single-owner PGLite whose local_path != sync.repo_path fails open
      process.env.GBRAIN_SOURCE = 'second-src';
      expect(await maybeHandleLiveAutopilotBareSync(engine, ['--json'], { probeLocal: liveLocal, readNotifier: async () => null })).toBe(false);

      // 3. Invalid GBRAIN_SOURCE fails open (so resolveCliSyncSource surfaces the canonical error)
      process.env.GBRAIN_SOURCE = 'definitely-does-not-exist';
      expect(await maybeHandleLiveAutopilotBareSync(engine, ['--json'], { probeLocal: liveLocal, readNotifier: async () => null })).toBe(false);

      // 4. An autopilot notifier row for 'second-src' must NOT vouch for 'default'
      delete process.env.GBRAIN_SOURCE;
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
    } finally {
      if (prevSource === undefined) delete process.env.GBRAIN_SOURCE;
      else process.env.GBRAIN_SOURCE = prevSource;
      await engine.executeRaw(`DELETE FROM sources WHERE id IN ('opt-out-src', 'second-src')`);
    }
  }));

  test('mounted non-host brain does not defer to host autopilot lock', async () => withEnv({
    GBRAIN_HOME: gbrainHome,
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

      // Explicit --foreground honors caller intent to wait/follow
      const bypassed = await maybeHandleAutopilotLeaseContention(engine, ['--source', 'managed-a', '--foreground'], {
        sourceId: 'managed-a',
        dryRun: false,
        watch: false,
        foreground: true,
        timeoutSeconds: undefined,
        resumeCommand: 'gbrain sync --source managed-a --foreground',
        jsonOut: false,
      }, liveDeps);
      expect(bypassed).toBeNull();
    } finally {
      release();
      await leaseTask;
      await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
    }
  }), 60_000);
});
