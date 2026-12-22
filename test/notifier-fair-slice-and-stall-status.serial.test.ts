/**
 * GBRA-1871 (R18): commit notifier head-of-line fairness, external-sync reconciliation,
 * background delegated sync deadline/yield/non-following drain lease, and truthful stalled status.
 *
 * Dual-engine: runs on PGLite always, and on real PostgreSQL 16 when DATABASE_URL is set
 * (registered in test/postgres-unit-arms.txt). Serial because serve-sync-runner is a process singleton.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { claimWorktree } from '../src/core/persistence/ownership.ts';
import { registerLocalWriter } from '../src/core/persistence/identity.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { installFaultHook } from '../src/core/persistence/fault-points.ts';
import { performManagedSync } from '../src/core/persistence/sync-run.ts';
import { withDrainLease, HOLDER_STALL_MS } from '../src/core/persistence/sync-lease.ts';
import {
  __resetDelegatedSyncForTests,
  abortDelegatedSync,
  getDelegatedSyncStatus,
  isDelegatedSyncRunning,
  startDelegatedSync,
} from '../src/core/serve-sync-runner.ts';
import { startCommitNotifier, type JobStatus } from '../src/core/commit-notifier.ts';
import { delegatedStatusToJobStatus, residentNotifierOptions, startResidentNotifier } from '../src/core/notifier/resident.ts';
import { readNotifierBlock } from '../src/core/notifier/status.ts';
import { claimLease, readDueMarkers, upsertMarker, writeCoverage, writeState } from '../src/core/notifier/store.ts';
import { commitNotifierEntry } from '../src/commands/doctor/checks/commit-notifier.ts';
import { detectLiveAutopilotForSync } from '../src/commands/sync/autopilot-guard.ts';
import { withRefreshingLock } from '../src/core/db-lock.ts';
import { syncOutcome } from '../src/core/persistence/sync-drain.ts';
import { memoryNotifierStore } from './helpers/notifier-memory-store.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { withEnv } from './helpers/with-env.ts';

const sha = (c: string) => c.repeat(40);
const A = sha('a'), B = sha('b'), C = sha('c'), D = sha('d');

const home = mkdtempSync(join(tmpdir(), 'gbrain-r18-notifier-'));
const engines: Array<{ name: string; engine: BrainEngine }> = [];
const createdSources: string[] = [];
let closePostgres: (() => Promise<void>) | undefined;

function git(root: string, ...args: string[]): string {
  return execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function commitNote(root: string, file: string, title: string, body: string): string {
  const full = join(root, file);
  mkdirSync(join(full, '..'), { recursive: true });
  writeFileSync(full, `---\ntitle: ${title}\n---\n${body}\n`);
  git(root, 'add', '.');
  git(root, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', 'commit', '-qm', `add ${file}`);
  return git(root, 'rev-parse', 'HEAD');
}

async function managedFixture(engine: BrainEngine, prefix: string): Promise<{ id: string; root: string; head: string }> {
  const id = `${prefix}-${randomUUID().replace(/-/g, '').slice(0, 12)}`;
  createdSources.push(id);
  const root = join(home, id);
  mkdirSync(root, { recursive: true });
  git(root, 'init', '-q');
  const head = commitNote(root, 'notes/seed-example.md', 'Seed Example', `Seed content for ${id}.`);
  await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
  await engine.executeRaw("INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,$2,'{}')", [id, root]);
  await claimWorktree(engine, id, root);
  await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
  return { id, root, head };
}

async function waitForJob(jobId: string, timeoutMs = 15_000): Promise<ReturnType<typeof getDelegatedSyncStatus>> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const s = getDelegatedSyncStatus(jobId);
    if (!s.ok || s.state === 'done' || s.state === 'error') return s;
    if (Date.now() > deadline) throw new Error(`job ${jobId} did not settle within ${timeoutMs}ms (state=${s.state})`);
    await Bun.sleep(25);
  }
}

async function until(what: string, fn: () => Promise<boolean>, timeoutMs = 60_000, lines: string[] = []): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await fn())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}; log: ${JSON.stringify(lines)}`);
    await Bun.sleep(50);
  }
}

const searchable = async (engine: BrainEngine, word: string, slug: string) =>
  (await engine.searchKeyword(word, { limit: 20 })).some(r => r.slug === slug);

beforeAll(async () => {
  __resetDelegatedSyncForTests();
  const lite = new PGLiteEngine();
  await lite.connect({});
  await lite.initSchema();
  engines.push({ name: 'pglite', engine: lite });
  if (process.env.DATABASE_URL) {
    const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL);
    engines.push({ name: 'postgres', engine: pg.engine });
    closePostgres = pg.close;
  }
}, 120_000);

afterEach(() => {
  installFaultHook(undefined);
  __resetDelegatedSyncForTests();
});

afterAll(async () => {
  await withEnv({ GBRAIN_HOME: home }, async () => {
    for (const { engine } of engines) {
      await disposePersistenceConsumer(engine);
      await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1').catch(() => undefined);
      for (const id of createdSources) {
        await engine.executeRaw('DELETE FROM sources WHERE id=$1', [id]).catch(() => undefined);
      }
      if (engine.kind === 'pglite') await engine.disconnect();
    }
  });
  await closePostgres?.();
  rmSync(home, { recursive: true, force: true });
});

describe('commit notifier state machine: fair preemption (maxConcurrent=1, lastStartAt order) and external reconciliation', () => {
  test('late-arriving work: solo-started source with slice=null yields at sliceSeconds when a peer becomes due, preserving lastStartAt order and progress', async () => {
    let t = 1_000_000;
    const heads = new Map<string, string>([['acme-example', A], ['beta-example', A]]);
    const commits = new Map<string, string>([['acme-example', A], ['beta-example', A]]);
    const jobs = new Map<string, JobStatus>();
    const starts: Array<{ sourceId: string; jobId: string; sliceSeconds: number | null; first: boolean }> = [];
    const aborted: string[] = [];
    const store = memoryNotifierStore({ lastCommit: id => commits.get(id) ?? null });

    const w = startCommitNotifier({
      resident: 'serve',
      log: () => {},
      pollMs: 3_000,
      quietMs: 400,
      firstSliceSeconds: 30,
      sliceSeconds: 120,
      maxConcurrent: 1,
      hostId: 'host-example',
      store,
      now: () => t,
      setInterval: () => 'interval',
      clearInterval: () => {},
      setTimeout: () => 'timer',
      clearTimeout: () => {},
      readFlag: async () => true,
      listSources: async () => ({
        sources: ['acme-example', 'beta-example'].map(sourceId => ({
          sourceId,
          root: `/brains/${sourceId}`,
          gitDir: null,
          lastCommit: commits.get(sourceId) ?? null,
          kind: 'managed' as const,
        })),
        skipped: [],
      }),
      lastCommit: async (id: string) => commits.get(id) ?? null,
      revParse: async (root: string) => heads.get(root.split('/').pop()!)!,
      syncRunning: () => false,
      drainHeld: async () => false,
      startSync: async (sourceId: string, req) => {
        const jobId = `job-${starts.length + 1}`;
        starts.push({ sourceId, jobId, sliceSeconds: req.sliceSeconds, first: req.first });
        jobs.set(jobId, { state: 'running' });
        return { jobId };
      },
      jobStatus: (jobId: string) => jobs.get(jobId) ?? null,
      abortSync: (jobId: string) => {
        aborted.push(jobId);
        jobs.set(jobId, { state: 'done', outcome: 'resumable', reason: 'deadline', committed: false });
      },
    });
    await w.tick();

    // 1. Source #1 commits alone -> first run gets 30s firstSliceSeconds, stops resumable without progress.
    heads.set('acme-example', B);
    await w.tick();
    expect(starts[0]).toMatchObject({ sourceId: 'acme-example', sliceSeconds: 30, first: true });
    jobs.set('job-1', { state: 'done', outcome: 'resumable', reason: 'deadline', committed: false });
    t += 31_000;
    await w.tick();
    expect(store.states.get('acme-example')).toMatchObject({ state: 'retry', reason: 'sync_resumable', attempts: 1 });

    // 2. Retry starts alone -> sliceSeconds is null (GST-2515), settles resumable with progress -> resets attempts=0 and re-starts solo with slice=null.
    t += 5_000;
    await w.tick();
    expect(starts[1]).toMatchObject({ sourceId: 'acme-example', sliceSeconds: null, first: false });
    jobs.set('job-2', { state: 'done', outcome: 'resumable', reason: 'deadline', committed: true });
    t += 5_000;
    await w.tick();
    t += 400;
    await w.tick();
    expect(starts[2]).toMatchObject({ sourceId: 'acme-example', jobId: 'job-3', sliceSeconds: null, first: false });
    expect(store.states.get('acme-example')).toMatchObject({ state: 'running', attempts: 0 });
    const progressBeforeYield = store.states.get('acme-example')!.last_progress_at;

    // 3. While job-3 runs alone, beta-example commits at +60s (< 120s slice): not preempted yet.
    t += 60_000;
    heads.set('beta-example', C);
    await w.tick();
    expect(aborted).toEqual([]);
    expect(store.states.get('beta-example')).toMatchObject({ state: 'due' });

    // 4. At +120s (>= sliceSeconds), acme-example yields cooperatively so beta-example takes the slot.
    t += 60_000;
    await w.tick();
    expect(aborted).toEqual(['job-3']);

    // Next tick settles yielded job-3 (without falsely failing it or bumping last_progress_at) and starts beta-example immediately (lastStartAt order).
    t += 1_000;
    await w.tick();
    expect(store.states.get('acme-example')).toMatchObject({ state: 'due', attempts: 0 });
    expect(store.states.get('acme-example')!.last_progress_at).toBe(progressBeforeYield);
    expect(starts[3]).toMatchObject({ sourceId: 'beta-example', jobId: 'job-4' });

    // beta-example converges; acme-example resumes and converges.
    commits.set('beta-example', C);
    jobs.set('job-4', { state: 'done', outcome: 'synced', committed: true });
    t += 1_000;
    await w.tick();
    expect(store.states.get('beta-example')).toMatchObject({ state: 'idle' });
    expect(starts[4]).toMatchObject({ sourceId: 'acme-example', jobId: 'job-5' });
    commits.set('acme-example', B);
    jobs.set('job-5', { state: 'done', outcome: 'synced', committed: true });
    t += 1_000;
    await w.tick();
    expect(store.states.get('acme-example')).toMatchObject({ state: 'idle' });
  });

  test('external reconciliation clears obsolete running/due state when converged while preserving independent or newer outstanding work', async () => {
    let t = 3_000_000;
    const heads = new Map<string, string>([['acme-example', B], ['beta-example', C], ['gamma-example', C]]);
    const commits = new Map<string, string>([['acme-example', A], ['beta-example', A], ['gamma-example', A]]);
    const jobs = new Map<string, JobStatus>();
    const aborted: string[] = [];
    const store = memoryNotifierStore({ lastCommit: id => commits.get(id) ?? null });
    store.upsert('beta-example', 'freshness', C);
    store.upsert('gamma-example', 'freshness', C);
    store.upsert('gamma-example', 'full', null);
    // Pre-seed a stale running row on a 4th already-converged source (takeover case).
    heads.set('delta-example', A);
    commits.set('delta-example', A);
    await store.writeState('delta-example', { state: 'running', firstDue: 'keep', attempts: 0 });

    const w = startCommitNotifier({
      resident: 'serve',
      log: () => {},
      pollMs: 3_000,
      quietMs: 400,
      firstSliceSeconds: 120,
      sliceSeconds: 120,
      maxConcurrent: 1,
      hostId: 'host-example',
      store,
      now: () => t,
      setInterval: () => 'interval',
      clearInterval: () => {},
      setTimeout: () => 'timer',
      clearTimeout: () => {},
      readFlag: async () => true,
      listSources: async () => ({
        sources: ['acme-example', 'beta-example', 'gamma-example', 'delta-example'].map(sourceId => ({
          sourceId,
          root: `/brains/${sourceId}`,
          gitDir: null,
          lastCommit: commits.get(sourceId) ?? null,
          kind: 'managed' as const,
        })),
        skipped: [],
      }),
      lastCommit: async (id: string) => commits.get(id) ?? null,
      revParse: async (root: string) => heads.get(root.split('/').pop()!)!,
      syncRunning: () => false,
      drainHeld: async () => false,
      startSync: async (id: string) => {
        const jobId = `job-${id}`;
        jobs.set(jobId, { state: 'running' });
        return { jobId };
      },
      jobStatus: (id: string) => jobs.get(id) ?? null,
      abortSync: (id: string) => { aborted.push(id); },
    });

    // Tick 1: delta-example's stale running row clears to idle immediately; acme starts; beta & gamma wait due behind cap.
    await w.tick();
    expect(store.states.get('delta-example')).toMatchObject({ state: 'idle', reason: null, first_due_at: null, attempts: 0 });
    expect(store.states.get('acme-example')?.state).toBe('running');
    expect(store.states.get('beta-example')?.state).toBe('due');
    expect(store.states.get('gamma-example')?.state).toBe('due');

    // External sync converges both beta and gamma to commit C while acme is still running (within its 120s slice):
    // - beta had ONLY a freshness marker for C -> obsolete due state must clear to idle immediately.
    // - gamma ALSO has an independent 'full' marker -> must stay due (never discard independent work!).
    commits.set('beta-example', C);
    commits.set('gamma-example', C);
    t += 30_000;
    await w.tick();
    expect(store.states.get('beta-example')).toMatchObject({ state: 'idle', reason: null, first_due_at: null, attempts: 0 });
    expect(store.states.get('gamma-example')).toMatchObject({ state: 'due' });
    expect(aborted).toEqual([]);

    // Newer commit lands on beta AFTER external sync covered C -> beta must become due again cleanly.
    heads.set('beta-example', D);
    t += 100_000; // acme now past 120s slice -> yields for waiting gamma/beta
    await w.tick();
    expect(store.states.get('beta-example')).toMatchObject({ state: 'due' });
    expect(aborted).toEqual(['job-acme-example']);
  });
});

describe('dual-engine (PGLite + PG16): Acceptance 4 — recovery, background non-following drain lease, interactive preservation', () => {
  test('origin=background fails fast on a held drain lease, cooperative yield preserves cursor & settles resumable, and interactive origin still follows', async () => withEnv({ GBRAIN_HOME: home }, async () => {
    for (const { name, engine } of engines) {
      const f = await managedFixture(engine, 'r18-rec');
      const local = await registerLocalWriter(engine, 'cli');

      // 4a: External holder owns the drain lease -> background delegated sync must fail fast (drain_lease_held), never trapping the single slot.
      let releaseLease!: () => void;
      let leaseHeld!: () => void;
      const leaseReady = new Promise<void>(r => { leaseHeld = r; });
      const leaseDone = withDrainLease(engine, f.id, { holder: { kind: 'job', id: 'ext-worker-1' } }, async () => {
        leaseHeld();
        await new Promise<void>(r => { releaseLease = r; });
        return { status: 'synced' } as never;
      });
      await leaseReady;
      const t0 = Date.now();
      let bgTerm: ReturnType<typeof getDelegatedSyncStatus>;
      try {
        const started = await startDelegatedSync(
          engine,
          { sourceId: f.id, noPull: true, timeoutSeconds: 60, origin: 'background' },
          `r18-bg-held-${name}-${randomUUID()}`,
          { registration: { id: local.id, credential: local.credential, lane: 'cli' } },
        );
        expect(started.ok).toBe(true);
        bgTerm = await waitForJob(started.jobId!, 8_000);
      } finally {
        releaseLease();
        await leaseDone;
      }
      expect(Date.now() - t0).toBeLessThan(8_000);
      expect(bgTerm!.state).toBe('done');
      expect(bgTerm!.drain).toMatchObject({ outcome: 'resumable', stop_reason: 'drain_lease_held' });

      // 4b: Interactive CLI origin (origin: 'interactive') preserves existing followDrainLease behavior and completes once holder releases.
      __resetDelegatedSyncForTests();
      let releaseCliLease!: () => void;
      let cliLeaseHeld!: () => void;
      const cliLeaseReady = new Promise<void>(r => { cliLeaseHeld = r; });
      const cliLeaseDone = withDrainLease(engine, f.id, { holder: { kind: 'job', id: 'ext-worker-cli' } }, async () => {
        cliLeaseHeld();
        await new Promise<void>(r => { releaseCliLease = r; });
        return { status: 'synced' } as never;
      });
      await cliLeaseReady;
      const cliStarted = await startDelegatedSync(
        engine,
        { sourceId: f.id, noPull: true, timeoutSeconds: 60, origin: 'interactive' },
        `r18-cli-follow-${name}-${randomUUID()}`,
        { registration: { id: local.id, credential: local.credential, lane: 'cli' } },
      );
      expect(cliStarted.ok).toBe(true);
      await Bun.sleep(400);
      // Still running (following, NOT failing fast like background!)
      expect(getDelegatedSyncStatus(cliStarted.jobId!).state).toBe('running');
      releaseCliLease();
      await cliLeaseDone;
      const cliTerm = await waitForJob(cliStarted.jobId!, 30_000);
      expect(cliTerm.state).toBe('done');
      expect(cliTerm.drain?.outcome).toBe('synced');

      // 4c: Cooperative yield via abortDelegatedSync(jobId, 'yield') settles as resumable/deadline, releases lease, and resuming finishes pending work.
      __resetDelegatedSyncForTests();
      const head2 = commitNote(f.root, 'notes/recovery-note.md', 'Recovery Note', 'Unique recovery keyword nebularesumed.');
      let enteredPass!: () => void;
      let releasePass!: () => void;
      const passEntered = new Promise<void>(r => { enteredPass = r; });
      const passRelease = new Promise<void>(r => { releasePass = r; });
      installFaultHook(async (point, ctx) => {
        if (point === 'sync:round_start' && ctx?.sourceId === f.id) {
          enteredPass();
          await passRelease;
        }
      });
      const started2 = await startDelegatedSync(
        engine,
        { sourceId: f.id, noPull: true, timeoutSeconds: 60, origin: 'background' },
        `r18-bg-yield-${name}-${randomUUID()}`,
        { registration: { id: local.id, credential: local.credential, lane: 'cli' } },
      );
      expect(started2.ok).toBe(true);
      await passEntered;
      (abortDelegatedSync as (id: string, reason?: string) => unknown)(started2.jobId!, 'yield');
      // Release the blocked fault shortly after yield so cooperative stop lands promptly (or within DEADLINE_PASS_GRACE_MS).
      setTimeout(() => releasePass(), 250);
      const yieldTerm = await waitForJob(started2.jobId!, 20_000);
      installFaultHook(undefined);
      expect(yieldTerm.state).toBe('done');
      expect(yieldTerm.drain).toMatchObject({ outcome: 'resumable', stop_reason: 'deadline' });

      // Resuming after interruption cleanly picks up the pending commit and converges.
      __resetDelegatedSyncForTests();
      const resumed = await startDelegatedSync(
        engine,
        { sourceId: f.id, noPull: true, timeoutSeconds: 60, origin: 'background' },
        `r18-bg-resume-${name}-${randomUUID()}`,
        { registration: { id: local.id, credential: local.credential, lane: 'cli' } },
      );
      const resumedTerm = await waitForJob(resumed.jobId!, 30_000);
      expect(resumedTerm.state).toBe('done');
      expect(resumedTerm.drain?.outcome).toBe('synced');
      expect(await searchable(engine, 'nebularesumed', 'notes/recovery-note')).toBe(true);
      const [row] = await engine.executeRaw<{ last_commit: string | null }>('SELECT last_commit FROM sources WHERE id=$1', [f.id]);
      expect(row?.last_commit).toBe(head2);
    }
  }), 240_000);
});

describe('dual-engine (PGLite + PG16): Acceptance 1 & 2 — live two-source preemption, progress preservation, and external reconciliation', () => {
  test('late-arriving source B converges while source A is held past sliceSeconds without losing A committed progress, and external sync clears due cleanly', async () => withEnv({ GBRAIN_HOME: home }, async () => {
    for (const { name, engine } of engines) {
      const a = await managedFixture(engine, 'r18-srca');
      const b = await managedFixture(engine, 'r18-srcb');
      const c = await managedFixture(engine, 'r18-srcc');
      await engine.setConfig('sync.on_commit', 'true');
      const lines: string[] = [];
      const watcher = startResidentNotifier(engine, {
        resident: 'serve',
        log: line => lines.push(line),
        pollMs: 250,
        quietMs: 200,
        firstSliceSeconds: 2,
        sliceSeconds: 2,
      })!;
      try {
        // Converge all 3 seed commits so none is on its firstSlice.
        await until(`${name}: seed A`, async () => searchable(engine, a.id, 'notes/seed-example'), 90_000, lines);
        await until(`${name}: seed B`, async () => searchable(engine, b.id, 'notes/seed-example'), 90_000, lines);
        await until(`${name}: seed C`, async () => searchable(engine, c.id, 'notes/seed-example'), 90_000, lines);
        await until(`${name}: all 3 sources idle in notifier after seed`, async () => {
          if (isDelegatedSyncRunning()) return false;
          const rows = await engine.executeRaw<{ state: string }>('SELECT state FROM sync_notifier_sources WHERE source_id IN ($1,$2,$3)', [a.id, b.id, c.id]);
          return rows.length === 3 && rows.every(r => r.state === 'idle');
        }, 30_000, lines);

        // Commit note 1 on A; after round 1 commits note 1, a 2nd commit lands on A so round 2 runs and is held,
        // proving A has REAL committed progress before yielding.
        let round1Seen = false;
        let round2Entered!: () => void;
        let releaseA!: () => void;
        let holdA = true;
        const round2Promise = new Promise<void>(r => { round2Entered = r; });
        const aReleasePromise = new Promise<void>(r => { releaseA = r; });
        let headA2 = '';
        installFaultHook(async (point, ctx) => {
          if (!holdA || ctx?.sourceId !== a.id) return;
          if (point === 'sync:round_start' && !round1Seen) {
            round1Seen = true;
            // Land a 2nd commit while round 1 runs so the pass enters round 2 after committing note 1.
            headA2 = commitNote(a.root, 'notes/alpha-part2.md', 'Alpha Part 2', 'Unique keyword quasarpart2.');
            return;
          }
          if (point === 'sync:round_start' && round1Seen) {
            round2Entered();
            await aReleasePromise;
          }
        });

        commitNote(a.root, 'notes/alpha-part1.md', 'Alpha Part 1', 'Unique keyword quasarpart1.');
        await round2Promise;
        // Verify A already committed part 1 durably before preemption!
        expect(await searchable(engine, 'quasarpart1', 'notes/alpha-part1')).toBe(true);

        // Late-arriving work on B while A holds the single slot solo.
        const headB = commitNote(b.root, 'notes/beta-update.md', 'Beta Update', 'Unique keyword pulsarbeta.');

        // B must converge even while A's hold is still active (A yields at sliceSeconds=2s; maxConcurrent remains 1).
        await until(`${name}: source B searchable despite A running`, async () => searchable(engine, 'pulsarbeta', 'notes/beta-update'), 60_000, lines);
        const [bRow] = await engine.executeRaw<{ last_commit: string | null }>('SELECT last_commit FROM sources WHERE id=$1', [b.id]);
        expect(bRow?.last_commit).toBe(headB);
        // A's committed part 1 progress is intact!
        expect(await searchable(engine, 'quasarpart1', 'notes/alpha-part1')).toBe(true);

        // Release A and verify A resumes and finishes part 2 cleanly.
        holdA = false;
        releaseA();
        await until(`${name}: source A part 2 searchable after release`, async () => searchable(engine, 'quasarpart2', 'notes/alpha-part2'), 60_000, lines);
        const [aRow] = await engine.executeRaw<{ last_commit: string | null }>('SELECT last_commit FROM sources WHERE id=$1', [a.id]);
        expect(aRow?.last_commit).toBe(headA2);
        await until(`${name}: runner idle after A`, async () => !isDelegatedSyncRunning(), 30_000, lines);

        // Acceptance 2 (real dual-engine external reconciliation):
        // Hold A again while C gets a commit + freshness marker; externally sync C via performManagedSync ->
        // C's sync_notifier_sources row must clear from 'due' back to 'idle' even while A is running!
        let holdA2Entered!: () => void;
        let releaseA2!: () => void;
        let holdA2 = true;
        const holdA2EnteredP = new Promise<void>(r => { holdA2Entered = r; });
        const holdA2ReleaseP = new Promise<void>(r => { releaseA2 = r; });
        installFaultHook(async (point, ctx) => {
          if (holdA2 && point === 'sync:round_start' && ctx?.sourceId === a.id) {
            holdA2Entered();
            await holdA2ReleaseP;
          }
        });
        commitNote(a.root, 'notes/alpha-part3.md', 'Alpha Part 3', 'Unique keyword quasarpart3.');
        await holdA2EnteredP;

        const headC = commitNote(c.root, 'notes/gamma-ext.md', 'Gamma Ext', 'Unique keyword externalsynced.');
        await upsertMarker(engine, { sourceId: c.id, intent: 'freshness', wantedHead: headC, requestedBy: 'notifier' });
        await until(`${name}: source C enters due while A runs`, async () => {
          const [r] = await engine.executeRaw<{ state: string }>('SELECT state FROM sync_notifier_sources WHERE source_id=$1', [c.id]);
          return r?.state === 'due';
        }, 15_000, lines);

        // External scheduled sync converges C while A still holds the notifier slot.
        const extRes = await performManagedSync(engine, { sourceId: c.id, noPull: true, noEmbed: true, noExtract: true });
        expect(extRes.status).toBe('synced');

        // Notifier must clear C back to state='idle' (with first_due_at cleared).
        await until(`${name}: source C clears from due to idle after external sync`, async () => {
          const [r] = await engine.executeRaw<{ state: string; first_due_at: string | null }>('SELECT state, first_due_at FROM sync_notifier_sources WHERE source_id=$1', [c.id]);
          return r?.state === 'idle' && r?.first_due_at === null;
        }, 30_000, lines);

        holdA2 = false;
        releaseA2();
        await until(`${name}: source A part 3 searchable`, async () => searchable(engine, 'quasarpart3', 'notes/alpha-part3'), 60_000, lines);
      } finally {
        installFaultHook(undefined);
        await watcher.stop();
        await engine.setConfig('sync.on_commit', 'false');
        await until(`${name}: runner idle`, async () => !isDelegatedSyncRunning(), 30_000, lines);
        __resetDelegatedSyncForTests();
      }
    }
  }), 360_000);
});

describe('dual-engine (PGLite + PG16): Acceptance 3 — truthful status (healthy running vs stalled vs waiting for capacity)', () => {
  test('readNotifierBlock and doctor commit_notifier distinguish healthy long-running, stalled running, and waiting-for-capacity sources', async () => withEnv({ GBRAIN_HOME: home }, async () => {
    for (const { name, engine } of engines) {
      const f = await managedFixture(engine, 'r18-stall');
      const waiting = await managedFixture(engine, 'r18-wait');
      await engine.setConfig('sync.on_commit', 'true');
      const hostId = engine.kind === 'pglite'
        ? (await import('../src/core/persistence/identity.ts')).hostIdFor(engine)
        : `host-${name}-${randomUUID().slice(0, 8)}`;
      const ownerPid = engine.kind === 'pglite' ? process.ppid : process.pid;
      if (engine.kind !== 'pglite') {
        expect(await claimLease(engine, { hostId, ownerId: `owner-${randomUUID()}`, kind: 'autopilot', pid: ownerPid, leaseMs: 120_000 })).toMatchObject({ owner: true });
      }
      await writeCoverage(engine, f.id, { head: D, mode: 'watch', ownerHostId: hostId, ownerKind: 'autopilot', ownerPid });
      await writeCoverage(engine, waiting.id, { head: C, mode: 'watch', ownerHostId: hostId, ownerKind: 'autopilot', ownerPid });

      // 3a: Stalled running job (state='running', attempts=0, reason=null, last_progress_at 12m old, no progressing drain lease).
      await writeState(engine, f.id, { state: 'running', firstDue: 'keep', attempts: 0, progress: true });
      await engine.executeRaw(
        `UPDATE sync_notifier_sources
            SET first_due_at = now() - interval '20 minutes',
                last_progress_at = now() - interval '12 minutes'
          WHERE source_id = $1`,
        [f.id],
      );
      const staleBlock = (await readNotifierBlock(engine, f.id))!;
      expect(staleBlock.resident?.live).toBe(true);
      expect(staleBlock.state).toBe('running');
      expect(staleBlock.attempts).toBe(0);
      expect(staleBlock.stalled).toBe(true);
      expect(staleBlock.fix?.argv).toEqual(['gbrain', 'sync', '--source', f.id, '--no-pull']);
      const [warnCheck] = (await commitNotifierEntry.run({ engine, args: [], sourceIds: [f.id], orphanRatioSourceId: undefined } as never)) as Array<{ name: string; status: string }>;
      expect(warnCheck).toMatchObject({ name: 'commit_notifier', status: 'warn' });

      // 3b: Healthy long-running job (same 12m-old notifier row, BUT live drain lease with recent started_at/progress) -> NOT stalled.
      await withDrainLease(engine, f.id, { holder: { kind: 'serve', id: 'active-1' } }, async () => {
        const activeBlock = (await readNotifierBlock(engine, f.id))!;
        expect(activeBlock.stalled).toBe(false);
        expect(activeBlock.fix).toBeNull();
        expect(activeBlock.drain_holder).toMatchObject({ kind: 'serve', id: 'active-1' });
        const remoteActive = (await readNotifierBlock(engine, f.id, { remote: true }))!;
        expect(remoteActive.drain_holder).toMatchObject({ kind: 'serve', id: null, pid: null, host: null });
        const [okCheck] = (await commitNotifierEntry.run({ engine, args: [], sourceIds: [f.id], orphanRatioSourceId: undefined } as never)) as Array<{ name: string; status: string }>;
        expect(okCheck).toMatchObject({ name: 'commit_notifier', status: 'ok' });
        return { status: 'synced' } as never;
      });

      // 3c: Stalled running job WITH live drain lease holder (acquired_at > HOLDER_STALL_MS old, 0 commits/saves) -> stalled=true.
      await withDrainLease(engine, f.id, { holder: { kind: 'serve', id: 'wedged-1' } }, async () => {
        const oldStarted = new Date(Date.now() - HOLDER_STALL_MS - 120_000).toISOString();
        await engine.executeRaw(
          `UPDATE gbrain_cycle_locks
              SET acquired_at = $2::timestamptz
            WHERE id = $1`,
          [`gbrain-sync:${f.id}`, oldStarted],
        );
        const wedgedBlock = (await readNotifierBlock(engine, f.id))!;
        expect(wedgedBlock.stalled).toBe(true);
        expect(wedgedBlock.drain_holder).toMatchObject({ kind: 'serve', id: 'wedged-1' });
        expect(wedgedBlock.fix?.argv).toEqual(['gbrain', 'sync', '--source', f.id, '--no-pull']);
        return { status: 'synced' } as never;
      });

      // 3d: Source waiting for capacity (state='due', attempts=0, first_due_at 1m old) -> NOT stalled (waiting != stalled).
      await writeState(engine, waiting.id, { state: 'due', firstDue: 'keep', attempts: 0 });
      await engine.executeRaw(
        `UPDATE sync_notifier_sources SET first_due_at = now() - interval '60 seconds' WHERE source_id = $1`,
        [waiting.id],
      );
      const waitingBlock = (await readNotifierBlock(engine, waiting.id))!;
      expect(waitingBlock.state).toBe('due');
      expect(waitingBlock.stalled).toBe(false);
      expect(waitingBlock.fix).toBeNull();
      const [waitingCheck] = (await commitNotifierEntry.run({ engine, args: [], sourceIds: [waiting.id], orphanRatioSourceId: undefined } as never)) as Array<{ name: string; status: string }>;
      expect(waitingCheck).toMatchObject({ name: 'commit_notifier', status: 'ok' });

      // 3e: Freshly started state='running' after long idle (last_progress_at 2h old, first_due_at now) -> NOT stalled.
      await engine.executeRaw(
        `UPDATE sync_notifier_sources
            SET first_due_at = now(),
                last_progress_at = now() - interval '2 hours'
          WHERE source_id = $1`,
        [f.id],
      );
      const freshBlock = (await readNotifierBlock(engine, f.id))!;
      expect(freshBlock.stalled).toBe(false);
      expect(freshBlock.fix).toBeNull();

      // 3f: Classic lock row (withRefreshingLock, no drain_lease_beacon -> kind='unknown') held 12m -> NOT stalled.
      await withRefreshingLock(engine, `gbrain-sync:${f.id}`, async () => {
        const oldStarted = new Date(Date.now() - HOLDER_STALL_MS - 120_000).toISOString();
        await engine.executeRaw(
          `UPDATE gbrain_cycle_locks SET acquired_at = $2::timestamptz WHERE id = $1`,
          [`gbrain-sync:${f.id}`, oldStarted],
        );
        const classicLockBlock = (await readNotifierBlock(engine, f.id))!;
        expect(classicLockBlock.drain_holder?.kind).toBe('unknown');
        expect(classicLockBlock.stalled).toBe(false);
        expect(classicLockBlock.fix).toBeNull();
      }, { ttlMinutes: 2 });

      // 3g: Multi-source startup: waited 20m in due, then transitioned to running (progress: true stamps last_progress_at=now) -> NOT stalled.
      await writeState(engine, f.id, { state: 'running', firstDue: 'keep', attempts: 0, progress: true });
      await engine.executeRaw(
        `UPDATE sync_notifier_sources SET first_due_at = now() - interval '20 minutes' WHERE source_id = $1`,
        [f.id],
      );
      const startupBlock = (await readNotifierBlock(engine, f.id))!;
      expect(startupBlock.stalled).toBe(false);
      expect(startupBlock.fix).toBeNull();

      // 3h: Post-lease tail: 12m-old notifier row, no drain lease, recent managed cursor checkpoint 30s ago -> NOT stalled.
      await engine.executeRaw(
        `UPDATE sync_notifier_sources
            SET first_due_at = now() - interval '20 minutes',
                last_progress_at = now() - interval '12 minutes'
          WHERE source_id = $1`,
        [f.id],
      );
      const ckptFp = `r18-tail-${randomUUID().slice(0, 8)}`;
      await engine.executeRaw(
        `INSERT INTO op_checkpoints (op, fingerprint, completed_keys, updated_at)
         VALUES ('managed-sync', $1, jsonb_build_array(jsonb_build_object('sourceId', $2::text)), now() - interval '30 seconds')`,
        [ckptFp, f.id],
      );
      const tailBlock = (await readNotifierBlock(engine, f.id))!;
      expect(tailBlock.stalled).toBe(false);
      expect(tailBlock.fix).toBeNull();
      await engine.executeRaw(`DELETE FROM op_checkpoints WHERE op = 'managed-sync' AND fingerprint = $1`, [ckptFp]);

      // 3i: detectLiveAutopilotForSync never treats a running-stalled autopilot (state='running', reason=null, no progressing lease) as live/healthy.
      await engine.executeRaw(
        `UPDATE sync_notifier_sources
            SET first_due_at = now() - interval '20 minutes',
                last_progress_at = now() - interval '12 minutes'
          WHERE source_id = $1`,
        [f.id],
      );
      const liveAutopilot = await detectLiveAutopilotForSync(engine, f.id, {
        probeLocal: () => ({ live: false, reason: 'not_running' }),
      });
      expect(liveAutopilot).toBeNull();

      await engine.setConfig('sync.on_commit', 'false');
    }
  }), 180_000);
});

describe('review regression guards: drainHeld deferral, drain_lease_held settle, revParse/marker failure safety, and full-marker yield preservation', () => {
  test('handleCapacityDeferral skips preempting running victim when waiting candidate drain lease is live or stalled, and settleRunningJob keeps drain_lease_held due', async () => {
    let clock = 10_000;
    const heads: Record<string, string | null> = { 'acme-example': B, 'beta-example': A };
    const commits: Record<string, string | null> = { 'acme-example': A, 'beta-example': A };
    let drainState: boolean | 'stalled' = true;
    let acmeDrainHeld = false;
    const aborted: string[] = [];
    const statuses = new Map<string, JobStatus>();
    let nextId = 1;
    const store = memoryNotifierStore();

    const notifier = startCommitNotifier({
      resident: 'autopilot',
      hostId: 'host-guard',
      store,
      now: () => clock,
      pollMs: 60_000,
      quietMs: 0,
      maxConcurrent: 1,
      sliceSeconds: 120,
      readFlag: async () => true,
      listSources: async () => [
        { sourceId: 'acme-example', root: '/tmp/acme-guard', gitDir: null, kind: 'managed', lastCommit: commits['acme-example'] },
        { sourceId: 'beta-example', root: '/tmp/beta-guard', gitDir: null, kind: 'managed', lastCommit: commits['beta-example'] },
      ],
      revParse: async (root) => {
        const h = root.endsWith('acme-guard') ? heads['acme-example'] : heads['beta-example'];
        if (!h) throw new Error('git rev-parse failed');
        return h;
      },
      lastCommit: async (id) => commits[id] ?? null,
      drainHeld: async (id) => id === 'beta-example' ? drainState : acmeDrainHeld,
      startSync: async () => {
        const jobId = `guard-job-${nextId++}`;
        statuses.set(jobId, { state: 'running' });
        return { jobId };
      },
      abortSync: (id) => { aborted.push(id); },
      jobStatus: (id) => statuses.get(id) ?? null,
      setTimeout: () => ({}),
      clearTimeout: () => {},
      setInterval: () => ({}),
      clearInterval: () => {},
      log: () => {},
    });

    try {
      await notifier.tick();
      expect(statuses.has('guard-job-1')).toBe(true);

      // Source B becomes due past A's sliceSeconds, but B's drain lease is live -> A must NOT be preempted.
      heads['beta-example'] = B;
      clock += 130_000;
      await notifier.tick();
      expect(aborted).toEqual([]);
      expect(notifier.decisions.some(d => d.source === 'beta-example' && d.decision === 'defer_drain_lease')).toBe(true);

      // Source B's drain lease is stalled -> B records drain_holder_stalled failure and A is STILL not preempted.
      drainState = 'stalled';
      clock += 1_000;
      await notifier.tick();
      expect(aborted).toEqual([]);
      expect(store.states.get('beta-example')).toMatchObject({ state: 'retry', reason: 'drain_holder_stalled', attempts: 1 });

      // Settling A's running job with drain_lease_held transitions A back to due without retry failure or attempt increment.
      acmeDrainHeld = true;
      statuses.set('guard-job-1', { state: 'done', outcome: 'resumable', reason: 'drain_lease_held', committed: false });
      clock += 1_000;
      await notifier.tick();
      expect(store.states.get('acme-example')).toMatchObject({ state: 'due', attempts: 0 });
      expect(notifier.decisions.some(d => d.source === 'acme-example' && d.decision === 'defer_drain_lease')).toBe(true);
    } finally {
      await notifier.stop();
    }
  });

  test('reconcileConvergedSources preserves durable retry/due state when revParse returns null or dueMarkers fails', async () => {
    let clock = 50_000;
    let revResult: string | null = null;
    let failMarkers = false;
    const store = memoryNotifierStore();
    await store.writeState('acme-example', {
      state: 'retry',
      reason: 'sync_failed',
      firstDue: 'keep',
      attempts: 2,
      nextRetryInMs: 60_000,
      error: { code: 'sync_failed', message: 'boom', tracePath: null },
    });
    const origDueMarkers = store.dueMarkers.bind(store);
    store.dueMarkers = async (ids) => {
      if (failMarkers) throw new Error('transient marker read failure');
      return origDueMarkers(ids);
    };

    const notifier = startCommitNotifier({
      resident: 'autopilot',
      hostId: 'host-revparse',
      store,
      now: () => clock,
      pollMs: 60_000,
      quietMs: 0,
      maxConcurrent: 1,
      sliceSeconds: 120,
      readFlag: async () => true,
      listSources: async () => [{ sourceId: 'acme-example', root: '/tmp/acme-rev', gitDir: null, kind: 'managed', lastCommit: A }],
      revParse: async () => {
        if (!revResult) throw new Error('git rev-parse unavailable');
        return revResult;
      },
      lastCommit: async () => A,
      startSync: async () => ({ jobId: 'never' }),
      jobStatus: () => null,
      setTimeout: () => ({}),
      clearTimeout: () => {},
      setInterval: () => ({}),
      clearInterval: () => {},
      log: () => {},
    });

    try {
      // Transient revParse failure (null HEAD): durable retry state must NOT be wiped to idle.
      await notifier.tick();
      expect(store.states.get('acme-example')).toMatchObject({ state: 'retry', attempts: 2, last_error_code: 'sync_failed' });

      // Now revParse works (HEAD == A), BUT dueMarkers fails transiently: durable retry state must STILL not be wiped.
      revResult = A;
      failMarkers = true;
      clock += 65_000;
      await notifier.tick();
      expect(store.states.get('acme-example')).toMatchObject({ state: 'retry', attempts: 2, last_error_code: 'sync_failed' });

      // Once both revParse and dueMarkers succeed with HEAD == last_commit and 0 markers, reconciliation clears to idle.
      failMarkers = false;
      clock += 65_000;
      await notifier.tick();
      expect(store.states.get('acme-example')).toMatchObject({ state: 'idle', first_due_at: null, attempts: 0 });
    } finally {
      await notifier.stop();
    }
  });

  test('yielded full delegated sync preserves pending full marker on PGLite and PG16 until completed, and non-drain partial syncOutcome stays resumable', () => withEnv({ GBRAIN_HOME: home }, async () => {
    expect(syncOutcome({ status: 'partial', reason: 'timeout' })).toBe('resumable');
    expect(syncOutcome({ status: 'synced' })).toBe('synced');

    for (const { name, engine } of engines) {
      __resetDelegatedSyncForTests();
      const f = await managedFixture(engine, `full-${name}`);
      const reg = await registerLocalWriter(engine, 'cli');
      const localReg = { id: reg.id, credential: reg.credential, lane: 'cli' as const };

      // Baseline initial sync so we have a committed source.
      const init = await startDelegatedSync(engine, { sourceId: f.id, noPull: true, timeoutSeconds: 60, origin: 'background' }, `init-${randomUUID()}`, { registration: localReg });
      expect(init.ok).toBe(true);
      expect((await waitForJob(init.jobId!)).state).toBe('done');

      // Upsert a full marker and pause the full run at round start, then yield it.
      commitNote(f.root, 'notes/full-doc-a.md', 'Full Doc A', 'First full-sync doc.');
      commitNote(f.root, 'notes/full-doc-b.md', 'Full Doc B', 'Second full-sync doc.');
      await upsertMarker(engine, { sourceId: f.id, intent: 'full', wantedHead: null, requestedBy: 'sync_trigger' });

      let hitResolve!: () => void;
      const hitP = new Promise<void>(r => { hitResolve = r; });
      let releaseHold!: () => void;
      const holdP = new Promise<void>(r => { releaseHold = r; });
      let hitCount = 0;
      installFaultHook(async (point, ctx) => {
        if (point === 'sync:round_start' && ctx?.sourceId === f.id && hitCount === 0) {
          hitCount++;
          hitResolve();
          await holdP;
        }
      });

      try {
        const fullStart = await startDelegatedSync(engine, { sourceId: f.id, noPull: true, full: true, timeoutSeconds: 60, origin: 'background' }, `full-yield-${randomUUID()}`, { registration: localReg });
        expect(fullStart.ok).toBe(true);
        await hitP;
        abortDelegatedSync(fullStart.jobId!, 'yield');
        setTimeout(() => releaseHold(), 150);
        const yieldedStatus = await waitForJob(fullStart.jobId!, 20_000);
        expect(yieldedStatus.state).toBe('done');
        expect(yieldedStatus.drain?.outcome).toBe('resumable');
        // Pending full marker MUST still exist because the yielded run did not complete, and cooperative yield must NOT persist a bogus managed-sync-failure row!
        const remainingMarkers = await readDueMarkers(engine, [f.id]);
        expect(remainingMarkers.some(m => m.intent === 'full')).toBe(true);
        const bogusFailures = await engine.executeRaw<{ fingerprint: string }>(
          `SELECT fingerprint FROM op_checkpoints WHERE op = 'managed-sync-failure' AND fingerprint LIKE $1`,
          [`${f.id}:%`],
        );
        expect(bogusFailures).toEqual([]);
      } finally {
        releaseHold?.();
        installFaultHook(undefined);
      }

      // Subsequent completed full run settles the full marker cleanly.
      const finishStart = await startDelegatedSync(engine, { sourceId: f.id, noPull: true, full: true, timeoutSeconds: 60, origin: 'background' }, `full-done-${randomUUID()}`, { registration: localReg });
      expect(finishStart.ok).toBe(true);
      const finishedStatus = await waitForJob(finishStart.jobId!);
      expect(finishedStatus.state).toBe('done');
      expect(finishedStatus.drain?.outcome).toBe('synced');
      const markersAfter = await readDueMarkers(engine, [f.id]);
      expect(markersAfter.some(m => m.intent === 'full')).toBe(false);

      // Non-abort error thrown during a yield MUST fail the job (state='error'), never silently convert to resumable.
      __resetDelegatedSyncForTests();
      commitNote(f.root, 'notes/yield-err-doc.md', 'Yield Err', 'Trigger non-abort error during yield.');
      let errHit!: () => void;
      const errHitP = new Promise<void>(r => { errHit = r; });
      let errRelease!: () => void;
      const errReleaseP = new Promise<void>(r => { errRelease = r; });
      installFaultHook(async (point, ctx) => {
        if (point === 'sync:round_start' && ctx?.sourceId === f.id) {
          errHit();
          await errReleaseP;
          throw new Error('simulated non-abort db failure');
        }
      });
      try {
        const errStart = await startDelegatedSync(engine, { sourceId: f.id, noPull: true, timeoutSeconds: 60, origin: 'background' }, `err-yield-${randomUUID()}`, { registration: localReg });
        expect(errStart.ok).toBe(true);
        await errHitP;
        abortDelegatedSync(errStart.jobId!, 'yield');
        setTimeout(() => errRelease(), 50);
        const errStatus = await waitForJob(errStart.jobId!, 20_000);
        expect(errStatus.state).toBe('error');
        expect(errStatus.jobError).toContain('simulated non-abort db failure');
      } finally {
        errRelease?.();
        installFaultHook(undefined);
      }

      // runnerStart.drainHeld treats aged classic lock (kind='unknown') as held (true), never 'stalled'.
      const prodOpts = residentNotifierOptions(engine, { resident: 'serve', log: () => {} });
      await withRefreshingLock(engine, `gbrain-sync:${f.id}`, async () => {
        const oldStarted = new Date(Date.now() - HOLDER_STALL_MS - 120_000).toISOString();
        await engine.executeRaw(`UPDATE gbrain_cycle_locks SET acquired_at = $2::timestamptz WHERE id = $1`, [`gbrain-sync:${f.id}`, oldStarted]);
        expect(await prodOpts.drainHeld!(f.id)).toBe(true);
      }, { ttlMinutes: 2 });
    }
  }), 180_000);

  test('delegatedStatusToJobStatus uses filesImported/pagesAffectedTotal (not planned diff counts) for non-drain committed, and refreshSources/lease regain rescan markers before reconciling', async () => {
    const zeroProgress = delegatedStatusToJobStatus({
      ok: true, protocol: 2, state: 'done',
      result: {
        status: 'partial', reason: 'checkpoint_unavailable',
        added: 2, modified: 5, deleted: 0, unchanged: 0, errors: 0,
        filesImported: 0, pagesAffected: [], pagesAffectedTotal: 0, durationMs: 100,
      } as never,
    });
    expect(zeroProgress).toEqual({ state: 'done', outcome: 'resumable', committed: false, reason: 'checkpoint_unavailable' });

    const realProgress = delegatedStatusToJobStatus({
      ok: true, protocol: 2, state: 'done',
      result: {
        status: 'partial', reason: 'timeout',
        added: 0, modified: 0, deleted: 0, unchanged: 0, errors: 0,
        filesImported: 1, pagesAffected: ['notes/a'], pagesAffectedTotal: 1, durationMs: 100,
      } as never,
    });
    expect(realProgress).toEqual({ state: 'done', outcome: 'resumable', committed: true, reason: 'timeout' });

    let clock = 100_000;
    let includeBeta = false;
    const store = memoryNotifierStore();
    await store.writeState('beta-example', {
      state: 'retry', reason: 'sync_failed', firstDue: 'keep', attempts: 2, nextRetryInMs: 60_000,
      error: { code: 'sync_failed', message: 'prior failure', tracePath: null },
    });
    store.upsert('beta-example', 'full', null);

    const notifier = startCommitNotifier({
      resident: 'autopilot',
      hostId: 'host-fresh-marker',
      store,
      now: () => clock,
      pollMs: 60_000,
      quietMs: 0,
      maxConcurrent: 1,
      sliceSeconds: 120,
      readFlag: async () => true,
      listSources: async () => [
        { sourceId: 'acme-example', root: '/tmp/acme-fm', gitDir: null, kind: 'managed', lastCommit: A },
        ...(includeBeta ? [{ sourceId: 'beta-example', root: '/tmp/beta-fm', gitDir: null, kind: 'managed' as const, lastCommit: A }] : []),
      ],
      revParse: async () => A,
      lastCommit: async () => A,
      startSync: async () => ({ jobId: 'never' }),
      jobStatus: () => null,
      setTimeout: () => ({}),
      clearTimeout: () => {},
      setInterval: () => ({}),
      clearInterval: () => {},
      log: () => {},
    });

    try {
      await notifier.tick();
      clock += 25_000;
      notifier.nudge();
      await notifier.tick();
      includeBeta = true;
      clock += 6_000;
      await notifier.tick();
      expect(store.states.get('beta-example')).toMatchObject({ state: 'retry', attempts: 2, last_error_code: 'sync_failed' });
    } finally {
      await notifier.stop();
    }
  });
});
