/**
 * C1 journal parity: the managed-source movement read (persistence/sync-movement.ts `readSourceMovement`), which the
 * writer status a `remember` or `put_pages` write reports while it waits runs, on every arm (PGLite always; Postgres
 * with DATABASE_URL; Rust through test/engine-parity/harness.ts).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: the movement bindings are the active sources bound to a worktree, in source id order, each with its
 *    worktree, source incarnation and the worktree's owner host (null when unowned); a source with no binding is
 *    omitted, and `sourceIds` narrows the list. A movement read for sources with no binding is empty. Per binding, the
 *    movement rows are the newest committed managed-sync completion under the incarnation, the count and age of
 *    queued or running managed-sync requests, the worktree's head unfinished request (running first) and the git
 *    hold summary's counters.
 *  - Regression: on a Rust brain the binding read and the three per-binding reads sent raw SQL through `executeRaw`,
 *    which the Rust engine never serves, so the movement read refused.
 *  - Why existing coverage misses it: test/sync-movement.test.ts drives the read on PGLite only, and no parity file
 *    calls it.
 *  - Seam: none. Real engines; bindings are seeded through the typed worktree claim store, requests through the typed
 *    journal members and the hold summary through `insertOpCheckpointIfAbsent`. Worktree ids and
 *    incarnations differ per engine, so the case compares them by identity with the seeded values.
 *
 * Strict: a typed `engine_capability_missing` from any call fails the case, and the trailing tally pin fails when the
 * Rust arm stops comparing a case.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { RustEngine } from '../../src/core/rust-engine.ts';
import type { AdmitJobSpec } from '../../src/core/engine-sql/jobs.ts';
import { decideCoalesce } from '../../src/core/minions/idempotency-coalesce.ts';
import { APPLICATION_AUTHORITY } from '../../src/core/minions/submission-authority.ts';
import { LIVE_SYNC_JOB_SQL, MOVEMENT_HEAD_SQL, MOVEMENT_HOLD_SQL, MOVEMENT_WATERMARK_SQL } from '../../src/core/engine-sql/applied-watermark-reads.ts';
import { HOST_CHECKOUT_BINDINGS_SQL, listHostCheckoutBindings, SOURCE_BINDINGS_MOVEMENT_SQL } from '../../src/core/engine-sql/doctor-persistence.ts';
import { setEngineHostId } from '../../src/core/persistence/identity.ts';
import { liveSyncJob, readSourceMovement } from '../../src/core/persistence/sync-movement.ts';
import { readLivePassRows } from '../../src/core/persistence/sync-pass-row.ts';
import { readCheckoutHeads, readPassReadings } from '../../src/core/persistence/sync-pass-readers.ts';
import { readLiveSyncPassRows } from '../../src/core/engine-sql/sync-hold-store.ts';
import { listManagedSyncBacklogHeaders } from '../../src/core/engine-sql/doctor-checkpoints.ts';
import { readManagedSyncBacklog } from '../../src/core/persistence/sync-drain.ts';
import { parityArms, rustArmTally } from './harness.ts';
import { rustArmRequested } from './rust-arm.ts';
import { seedHostBinding, seedSource, seedSourceBinding, seedWorktree } from './persistence-fixtures.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

const HOST = 'c1000000-0000-4000-8000-00000000b001';
const WRITER = 'c1000000-0000-4000-8000-00000000b002';
const KEYS = [`principal:local_cli:${WRITER}`, 'brain'];
const TOKEN = 'c1000000-0000-4000-8000-00000000b003';
const COMMITTED = 'c1000000-0000-4000-8000-00000000b0c1';
const QUEUED = 'c1000000-0000-4000-8000-00000000b0c2';
const RUNNING = 'c1000000-0000-4000-8000-00000000b0c3';
const PLAIN = 'c1000000-0000-4000-8000-00000000b0c4';
const HOST_HERE = 'c1000000-0000-4000-8000-00000000b0e1';
const HOST_ELSEWHERE = 'c1000000-0000-4000-8000-00000000b0e2';

/** One fixture tree for every arm: a Git checkout with one commit (at `repo` inside the worktree path) and a plain directory. */
const FIXTURE = mkdtempSync(join(tmpdir(), 'c1-journal-movement-'));
const WORKTREE_PATH = join(FIXTURE, 'worktree');
const PLAIN_PATH = join(FIXTURE, 'plain');
mkdirSync(join(WORKTREE_PATH, 'repo'), { recursive: true });
mkdirSync(PLAIN_PATH);
const gitIn = (...args: string[]) => execFileSync('git', ['-C', join(WORKTREE_PATH, 'repo'), '-c', 'user.email=t@example.com', '-c', 'user.name=T', ...args], { encoding: 'utf8' }).trim();
gitIn('init', '-q');
gitIn('commit', '-q', '--allow-empty', '-m', 'seed');
const CHECKOUT_HEAD = gitIn('rev-parse', 'HEAD');
afterAll(() => rmSync(FIXTURE, { recursive: true, force: true }));

/** Admits one waiting Minions job; returns its id. */
const admitJob = (engine: BrainEngine, name: string, data: Record<string, unknown>) => engine.admitJob({
  insert: {
    name, queue: 'default', status: 'waiting', priority: 0, data, max_attempts: 3, backoff_type: 'exponential', backoff_delay: 1000,
    backoff_jitter: 0.2, delay_until: null, parent_job_id: null, on_child_fail: 'fail_parent', max_children: null, timeout_ms: null,
    lock_duration_ms: null, remove_on_complete: false, remove_on_fail: false, idempotency_key: null, quiet_hours: null, stagger_key: null,
    private_queue_owner_job_id: null, private_queue_owner_token: null, private_queue_lease_until: null,
    submission_authority: APPLICATION_AUTHORITY, spend_authorization: null, max_stalled: null,
  },
  paramCoalesce: null, quotaMaxWaiting: null, backpressure: null, maxSpawnDepth: 5,
} satisfies AdmitJobSpec, { decide: (tx, row) => decideCoalesce(tx, row, APPLICATION_AUTHORITY) }).then(out => Number(out.row.id));

/** Claims the job `id` (the only waiting job named `name`) with a live lock: the Rust store's claim, or the claim columns on a SQL brain. */
async function claimJob(engine: BrainEngine, backend: string, id: number, name: string): Promise<void> {
  if (backend === 'rust') {
    const brain = (engine as RustEngine).openStore('readLiveSyncJobId').brain;
    const claimed = await brain.claimNextJob({ lockToken: `tok-${id}`, lockDurationMs: 60_000, queue: 'default', names: [name], suspectMark: 'watchdog_suspect',
      handlerTimeouts: {}, handlerLockDurations: {}, legacySpend: { groupId: '00000000-0000-4000-8000-000000000001', capUsd: 5 } });
    expect(Number(claimed.id)).toBe(id);
    return;
  }
  await engine.executeRaw(`UPDATE minion_jobs SET status='active', started_at=now(), updated_at=now(), lock_token=$2, lock_until=now() + interval '1 minute', claim_generation=claim_generation + 1 WHERE id=$1`, [id, `tok-${id}`]);
}

/** Admits one queued request on `worktreeId` for `sourceId`; returns its journal id. */
async function admit(engine: BrainEngine, sourceId: string, incarnation: string, worktreeId: string, requestId: string, kind: string): Promise<string> {
  await engine.lockPersistenceCounters(KEYS);
  return (await engine.insertWriteRequest({
    principalKind: 'local_cli', principalId: WRITER, requestId, operation: 'put', sourceId,
    sourceIncarnation: incarnation, pageId: null, slug: `notes/${requestId}`, worktreeId, topologyGeneration: null,
    digest: 'd'.repeat(64), intent: { kind, slug: `notes/${requestId}` }, authority: { scopes: ['write'] }, intentBytes: 100,
    terminalReservation: 4096, targetKind: 'page', protocolVersion: 1, admitterVersion: 'parity', admitterHostId: null, counterKeys: KEYS,
    clientRequestId: null, state: 'queued', deferredRefreshId: null,
  })).id;
}

/** The typed refusal as a failure, not an expected stop. */
async function strictly<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code === 'engine_capability_missing') throw new Error(`typed refusal is a parity failure: ${(error as Error).message}`);
    throw error;
  }
}

describe('engine parity: C1 journal source movement', () => {
  parityTest('the movement bindings list each bound source in id order with its worktree owner', {
    methods: ['listSourceBindingsForMovement'],
    timeout: 60000,
  }, async (engine, backend) => {
    const owned = await seedWorktree(engine, HOST);
    const unowned = await seedWorktree(engine, null);
    const seeded = {
      'c1mv-alpha': { incarnation: await seedSource(engine, backend, 'c1mv-alpha'), worktree: owned },
      'c1mv-beta': { incarnation: await seedSource(engine, backend, 'c1mv-beta'), worktree: unowned },
      'c1mv-gamma': { incarnation: await seedSource(engine, backend, 'c1mv-gamma'), worktree: owned },
    };
    await seedSource(engine, backend, 'c1mv-unbound');
    for (const [id, s] of Object.entries(seeded)) await seedSourceBinding(engine, id, s.incarnation, s.worktree, id);
    const ours = (id: string) => id.startsWith('c1mv-');
    const shape = (rows: Awaited<ReturnType<typeof engine.listSourceBindingsForMovement>>) => rows.filter(r => ours(r.source_id)).map(r => {
      const s = seeded[r.source_id as keyof typeof seeded];
      return {
        source_id: r.source_id,
        worktree: r.worktree_id.toLowerCase() === s?.worktree.toLowerCase() ? (s.worktree === owned ? 'owned' : 'unowned') : r.worktree_id,
        incarnation: String(r.source_incarnation).toLowerCase() === s?.incarnation.toLowerCase(),
        owner_host_id: r.owner_host_id === null ? null : r.owner_host_id.toLowerCase(),
      };
    });
    const answers = {
      all: shape(await strictly(() => engine.listSourceBindingsForMovement(null))),
      narrowed: shape(await strictly(() => engine.listSourceBindingsForMovement(['c1mv-gamma', 'c1mv-beta', 'c1mv-unbound']))),
      unbound: await strictly(() => engine.listSourceBindingsForMovement(['c1mv-unbound'])),
      movementUnbound: await strictly(() => readSourceMovement(engine, { sourceIds: ['c1mv-unbound'] })),
    };
    expect(answers).toEqual({
      all: [
        { source_id: 'c1mv-alpha', worktree: 'owned', incarnation: true, owner_host_id: HOST },
        { source_id: 'c1mv-beta', worktree: 'unowned', incarnation: true, owner_host_id: null },
        { source_id: 'c1mv-gamma', worktree: 'owned', incarnation: true, owner_host_id: HOST },
      ],
      narrowed: [
        { source_id: 'c1mv-beta', worktree: 'unowned', incarnation: true, owner_host_id: null },
        { source_id: 'c1mv-gamma', worktree: 'owned', incarnation: true, owner_host_id: HOST },
      ],
      unbound: [],
      movementUnbound: [],
    });
    return answers;
  });

  parityTest('the per-binding movement rows give the managed-sync watermark, the running head and the hold summary', {
    methods: ['readSourceMovementRows'],
    timeout: 60000,
  }, async (engine, backend) => {
    const worktree = await seedWorktree(engine, HOST);
    const idle = await seedWorktree(engine, null);
    const incarnation = await seedSource(engine, backend, 'c1mv-rows');
    const quiet = await seedSource(engine, backend, 'c1mv-quiet');
    await seedSourceBinding(engine, 'c1mv-rows', incarnation, worktree, 'rows');
    await seedSourceBinding(engine, 'c1mv-quiet', quiet, idle, 'quiet');
    // A committed managed-sync receipt, a queued one, a running one (the head) and a queued request of another kind.
    const committed = await admit(engine, 'c1mv-rows', incarnation, worktree, COMMITTED, 'managed_sync_import');
    await engine.stampWriteClaim(committed, TOKEN, 60_000, JSON.stringify({ phase: 'parity' }));
    await engine.completeWriteRow({
      id: committed, state: 'committed', outcome: { status: 'parity' }, errorCode: null, errorMessage: null, consumerVersion: 'parity',
      consumerHostId: null, errorDetail: null, resultBytes: 0, counterKeys: KEYS, intentBytes: 100, retainedBytes: 800,
      terminalReservation: 4096, probePurges: false,
    });
    await admit(engine, 'c1mv-rows', incarnation, worktree, QUEUED, 'managed_sync_import');
    const running = await admit(engine, 'c1mv-rows', incarnation, worktree, RUNNING, 'managed_sync_delete');
    await engine.stampWriteClaim(running, TOKEN, 60_000, JSON.stringify({ phase: 'parity', token: TOKEN }));
    await admit(engine, 'c1mv-rows', incarnation, worktree, PLAIN, 'remember');
    await engine.insertOpCheckpointIfAbsent('sync-hold-summary', `c1mv-rows:${incarnation}`,
      [{ source_id: 'c1mv-rows', incarnation, count: 3, stale: 1, stalled: 1, fences: 0, concurrent: 2 }]);
    const shape = (rows: Awaited<ReturnType<typeof engine.readSourceMovementRows>>) => ({
      watermark: rows.watermark && {
        last_commit_at: rows.watermark.last_commit_at !== null && rows.watermark.last_commit_at !== undefined,
        admitted: Number(rows.watermark.admitted),
        admitted_since: rows.watermark.admitted_since !== null && rows.watermark.admitted_since !== undefined,
      },
      head: rows.head && {
        request_id: rows.head.request_id, state: rows.head.state,
        claim_phase: typeof rows.head.claim_phase === 'string' ? JSON.parse(rows.head.claim_phase) : rows.head.claim_phase,
        execution_token: rows.head.execution_token, claim_lapsed: rows.head.claim_lapsed, publication_started: rows.head.publication_started,
      },
      hold: rows.hold && {
        count: rows.hold.count, stalled: rows.hold.stalled, fences: rows.hold.fences, concurrent: rows.hold.concurrent,
        updated_at: rows.hold.updated_at !== null && rows.hold.updated_at !== undefined,
      },
    });
    const answers = {
      busy: shape(await strictly(() => engine.readSourceMovementRows({ source_id: 'c1mv-rows', worktree_id: worktree, source_incarnation: incarnation }))),
      quiet: shape(await strictly(() => engine.readSourceMovementRows({ source_id: 'c1mv-quiet', worktree_id: idle, source_incarnation: quiet }))),
    };
    expect(answers).toEqual({
      busy: {
        watermark: { last_commit_at: true, admitted: 2, admitted_since: true },
        head: { request_id: RUNNING, state: 'running', claim_phase: { phase: 'parity', token: TOKEN }, execution_token: TOKEN, claim_lapsed: false, publication_started: false },
        hold: { count: 3, stalled: 1, fences: 0, concurrent: 2, updated_at: true },
      },
      quiet: { watermark: { last_commit_at: false, admitted: 0, admitted_since: false }, head: null, hold: null },
    });
    return answers;
  });

  parityTest('the live pass rows are each source\'s pass row at its current incarnation', {
    methods: ['readLiveSyncPassRows'],
    timeout: 60000,
  }, async (engine, backend) => {
    const alpha = await seedSource(engine, backend, 'c1pr-alpha');
    await seedSource(engine, backend, 'c1pr-beta');
    const gamma = await seedSource(engine, backend, 'c1pr-gamma');
    await seedSource(engine, backend, 'c1pr-delta');
    const pass = (sourceId: string, incarnation: string, outcome: string, stopReason: string | null) => ({
      source_id: sourceId, incarnation, lease_token: 'c1000000-0000-4000-8000-00000000b0d1',
      obligations: { baseline_commit: null, mismatch: {}, not_converged_streak: 0, faults: {} },
      telemetry: { pass_id: `pass-${sourceId}`, target: 'HEAD', started_at: '2026-01-01T00:00:00.000Z', ended_at: '2026-01-01T00:01:00.000Z', kind: 'full', round: 2,
        outcome, stop_reason: stopReason, candidates: 4, settled: 3, remaining: 1, counts: {}, duration_ms: null, timings_ms: {} },
    });
    // alpha and gamma hold a row at their current incarnation; beta's row names an earlier incarnation; delta has none.
    await engine.insertOpCheckpointIfAbsent('managed-sync-pass', `c1pr-alpha:${alpha}`, [pass('c1pr-alpha', alpha, 'synced', null)]);
    await engine.insertOpCheckpointIfAbsent('managed-sync-pass', 'c1pr-beta:00000000-0000-4000-8000-0000000000aa', [pass('c1pr-beta', 'earlier', 'synced', null)]);
    await engine.insertOpCheckpointIfAbsent('managed-sync-pass', `c1pr-gamma:${gamma}`, [pass('c1pr-gamma', gamma, 'blocked', 'git_hold')]);
    const ids = ['c1pr-alpha', 'c1pr-beta', 'c1pr-gamma', 'c1pr-delta'];
    const shape = (rows: Awaited<ReturnType<typeof readLivePassRows>>) => [...rows].filter(([id]) => id.startsWith('c1pr-')).sort(([a], [b]) => a.localeCompare(b))
      .map(([id, row]) => ({ id, pass_id: row.value.telemetry.pass_id, outcome: row.value.telemetry.outcome, stop_reason: row.value.telemetry.stop_reason,
        incarnation: row.value.incarnation === (id === 'c1pr-alpha' ? alpha : gamma), stamped: !Number.isNaN(Date.parse(row.updated_at)) && !Number.isNaN(Date.parse(row.read_at ?? '')) }));
    const answers = {
      narrowed: shape(await strictly(() => readLivePassRows(engine, ids))),
      all: shape(await strictly(() => readLivePassRows(engine))),
      none: (await strictly(() => readLivePassRows(engine, []))).size,
      readings: (await strictly(() => readPassReadings(engine, { sourceIds: ids, head: false }))).map(r => ({ source_id: r.source_id, nothing_pending: r.health.nothing_pending, reason: r.health.reason ?? null })),
    };
    const rows = [
      { id: 'c1pr-alpha', pass_id: 'pass-c1pr-alpha', outcome: 'synced', stop_reason: null, incarnation: true, stamped: true },
      { id: 'c1pr-gamma', pass_id: 'pass-c1pr-gamma', outcome: 'blocked', stop_reason: 'git_hold', incarnation: true, stamped: true },
    ];
    expect(answers).toMatchObject({ narrowed: rows, all: rows, none: 0 });
    expect(answers.readings.map(r => r.source_id)).toEqual(['c1pr-alpha', 'c1pr-gamma']);
    return answers;
  });

  parityTest('the backlog headers are the unfinished managed-sync cursors of registered sources at their incarnation', {
    methods: ['listManagedSyncBacklogHeaders'],
    timeout: 60000,
  }, async (engine, backend) => {
    const cur = await seedSource(engine, backend, 'c1bl-cur');
    await seedSource(engine, backend, 'c1bl-none');
    await seedSource(engine, backend, 'c1bl-stale');
    await seedSource(engine, backend, 'c1bl-done');
    const notDone = await seedSource(engine, backend, 'c1bl-notdone');
    const arch = await seedSource(engine, backend, 'c1bl-arch');
    await engine.archiveSource('c1bl-arch', 24);
    const cursor = (sourceId: string, extra: Record<string, unknown>) => engine.insertOpCheckpointIfAbsent('managed-sync', `c1bl:${sourceId}`,
      [{ sourceId, runId: `run-${sourceId}`, index: 2, total: 7, processingOptions: { noEmbed: true }, ...extra }]);
    // Kept: the current incarnation, no incarnation recorded, done recorded as the text 'false', an archived source.
    await cursor('c1bl-cur', { incarnation: cur });
    await cursor('c1bl-none', {});
    await cursor('c1bl-notdone', { incarnation: notDone, done: 'false' });
    await cursor('c1bl-arch', { incarnation: arch });
    // Dropped: an earlier incarnation, a finished cursor, a source that is not registered.
    await cursor('c1bl-stale', { incarnation: '00000000-0000-4000-8000-0000000000aa' });
    await cursor('c1bl-done', { done: true });
    await cursor('c1bl-unknown', {});
    const ids = ['c1bl-cur', 'c1bl-none', 'c1bl-stale', 'c1bl-done', 'c1bl-notdone', 'c1bl-arch', 'c1bl-unknown'];
    // The SQL engines return the headers in no set order (the caller only maps them), so the case sorts them.
    const headers = (await strictly(() => engine.listManagedSyncBacklogHeaders())).filter(h => String(h.sourceId).startsWith('c1bl-'))
      .sort((a, b) => String(a.sourceId).localeCompare(String(b.sourceId)))
      .map(h => ({ sourceId: h.sourceId, index: h.index, total: h.total, done: (h.done ?? null) as unknown, incarnation: (h as { incarnation?: string }).incarnation ?? null }));
    const backlog = (await strictly(() => readManagedSyncBacklog(engine, ids))).sort((a, b) => a.source_id.localeCompare(b.source_id))
      .map(b => ({ source_id: b.source_id, remaining: b.remaining, rate_pages_per_min: b.rate_pages_per_min, resume_command: b.resume_command }));
    const answers = {
      headers: headers.map(h => ({ ...h, incarnation: h.incarnation === null ? null : h.incarnation === ({ 'c1bl-cur': cur, 'c1bl-notdone': notDone, 'c1bl-arch': arch } as Record<string, string>)[String(h.sourceId)] })),
      backlog,
    };
    expect(answers).toEqual({
      headers: [
        { sourceId: 'c1bl-arch', index: 2, total: 7, done: null, incarnation: true },
        { sourceId: 'c1bl-cur', index: 2, total: 7, done: null, incarnation: true },
        { sourceId: 'c1bl-none', index: 2, total: 7, done: null, incarnation: null },
        { sourceId: 'c1bl-notdone', index: 2, total: 7, done: 'false', incarnation: true },
      ],
      backlog: ['c1bl-arch', 'c1bl-cur', 'c1bl-none', 'c1bl-notdone'].map(id => ({ source_id: id, remaining: 5, rate_pages_per_min: null,
        resume_command: `gbrain sync --source ${id} --no-pull --no-embed` })),
    });
    return answers;
  });

  parityTest('the checkout bindings are each bound source\'s worktree path on the host, and its HEAD is read there', {
    methods: ['listHostCheckoutBindings'],
    timeout: 60000,
  }, async (engine, backend) => {
    // alpha: bound, checked out here (a Git checkout); beta: bound, checked out only on another host;
    // gamma: no binding; delta: bound, checked out here in a directory Git cannot read.
    const alpha = await seedSource(engine, backend, 'c1ch-alpha');
    const beta = await seedSource(engine, backend, 'c1ch-beta');
    await seedSource(engine, backend, 'c1ch-gamma');
    const delta = await seedSource(engine, backend, 'c1ch-delta');
    const [wa, wb, wd] = [await seedWorktree(engine, HOST_HERE), await seedWorktree(engine, HOST_ELSEWHERE), await seedWorktree(engine, HOST_HERE)];
    await seedSourceBinding(engine, 'c1ch-alpha', alpha, wa, 'repo');
    await seedSourceBinding(engine, 'c1ch-beta', beta, wb, 'repo');
    await seedSourceBinding(engine, 'c1ch-delta', delta, wd, '');
    await seedHostBinding(engine, wa, HOST_HERE, WORKTREE_PATH);
    await seedHostBinding(engine, wb, HOST_ELSEWHERE, WORKTREE_PATH);
    await seedHostBinding(engine, wd, HOST_HERE, PLAIN_PATH);
    const ids = ['c1ch-alpha', 'c1ch-beta', 'c1ch-gamma', 'c1ch-delta'];
    // The SQL engines return the rows in no set order (the caller keys them by source), so the case sorts them.
    const sorted = (rows: Array<{ source_id: string; local_path: string; relative_path: string }>) => rows
      .map(r => ({ source_id: r.source_id, local_path: r.local_path, relative_path: r.relative_path })).sort((a, b) => a.source_id.localeCompare(b.source_id));
    // The caller reads the host id from the engine; a view carries this case's host so the engine itself is not changed.
    const view = { listHostCheckoutBindings: engine.listHostCheckoutBindings.bind(engine), readLiveSyncPassRows: engine.readLiveSyncPassRows.bind(engine) };
    setEngineHostId(view, HOST_HERE);
    const answers = {
      here: sorted(await strictly(() => engine.listHostCheckoutBindings(ids, HOST_HERE))),
      elsewhere: sorted(await strictly(() => engine.listHostCheckoutBindings([...ids, 'c1ch-beta'], HOST_ELSEWHERE))),
      none: await strictly(() => engine.listHostCheckoutBindings(['c1ch-gamma'], HOST_HERE)),
      heads: Object.fromEntries([...(await strictly(() => readCheckoutHeads(view, ids)))].map(([id, head]) => [id, head === CHECKOUT_HEAD ? 'checkout_head' : head])),
    };
    expect(answers).toEqual({
      here: [
        { source_id: 'c1ch-alpha', local_path: WORKTREE_PATH, relative_path: 'repo' },
        { source_id: 'c1ch-delta', local_path: PLAIN_PATH, relative_path: '' },
      ],
      elsewhere: [{ source_id: 'c1ch-beta', local_path: WORKTREE_PATH, relative_path: 'repo' }],
      none: [],
      heads: { 'c1ch-alpha': 'checkout_head', 'c1ch-beta': null, 'c1ch-gamma': null, 'c1ch-delta': null },
    });
    return answers;
  });

  parityTest('the live sync job is the active sync job with a live lock that names the source, or drains its checkout', {
    methods: ['readLiveSyncJobId'],
    timeout: 60000,
  }, async (engine, backend) => {
    await seedSource(engine, backend, 'c1lj-alpha');
    await seedSource(engine, backend, 'c1lj-beta', '/var/tmp/c1lj-beta-checkout');
    await seedSource(engine, backend, 'c1lj-gamma');
    await seedSource(engine, backend, 'c1lj-delta');
    // Claim each job before the next is admitted, so each claim takes the one waiting job of its name.
    const byId = await admitJob(engine, 'sync', { sourceId: 'c1lj-alpha' });
    await claimJob(engine, backend, byId, 'sync');
    const byCheckout = await admitJob(engine, 'sync', { repoPath: '/var/tmp/c1lj-beta-checkout' });
    await claimJob(engine, backend, byCheckout, 'sync');
    const other = await admitJob(engine, 'c1lj-other', { sourceId: 'c1lj-delta' });
    await claimJob(engine, backend, other, 'c1lj-other');
    await admitJob(engine, 'sync', { source_id: 'c1lj-gamma' }); // waiting: no live lock
    const answers = {
      alpha: await strictly(() => engine.readLiveSyncJobId('c1lj-alpha')) === byId,
      beta: await strictly(() => engine.readLiveSyncJobId('c1lj-beta')) === byCheckout,
      gamma: await strictly(() => engine.readLiveSyncJobId('c1lj-gamma')),
      delta: await strictly(() => engine.readLiveSyncJobId('c1lj-delta')),
      viaCaller: await strictly(() => liveSyncJob(engine, 'c1lj-alpha', null)) === byId,
    };
    expect(answers).toEqual({ alpha: true, beta: true, gamma: null, delta: null, viaCaller: true });
    return answers;
  });
});

// The binding read moved behind the engine member; its text must stay the statement sync-movement.ts ran.
test('the movement binding read is the statement sync-movement.ts ran', () => {
  expect(SOURCE_BINDINGS_MOVEMENT_SQL).toBe(`SELECT b.source_id, b.worktree_id::text AS worktree_id, b.source_incarnation::text AS source_incarnation, w.owner_host_id::text AS owner_host_id
    FROM persistence_source_bindings b JOIN sources s ON s.id=b.source_id AND s.incarnation=b.source_incarnation
    JOIN persistence_worktrees w ON w.id=b.worktree_id WHERE ($1::text[] IS NULL OR b.source_id=ANY($1::text[])) ORDER BY b.source_id`);
});

// The three per-binding statements moved behind the engine member; their text must stay the statements sync-movement.ts ran.
test('the per-binding movement statements are the ones sync-movement.ts ran', () => {
  expect(MOVEMENT_WATERMARK_SQL).toBe(`SELECT
        (SELECT r.completed_at FROM persistence_requests r WHERE r.worktree_id=$1::uuid AND r.state='committed' AND r.source_incarnation=$2::uuid
           AND COALESCE(r.intent->>'kind','') LIKE 'managed_sync_%' ORDER BY r.completed_at DESC LIMIT 1) AS last_commit_at,
        (SELECT count(*) FROM persistence_requests r WHERE r.worktree_id=$1::uuid AND r.state IN ('queued','running') AND COALESCE(r.intent->>'kind','') LIKE 'managed_sync_%') AS admitted,
        (SELECT min(r.created_at) FROM persistence_requests r WHERE r.worktree_id=$1::uuid AND r.state IN ('queued','running') AND COALESCE(r.intent->>'kind','') LIKE 'managed_sync_%') AS admitted_since`);
  expect(MOVEMENT_HEAD_SQL).toBe(`SELECT request_id::text AS request_id, state, claim_phase, execution_token::text AS execution_token,
        (claim_expires_at IS NOT NULL AND claim_expires_at < now()) AS claim_lapsed, publication_started
      FROM persistence_requests WHERE worktree_id=$1::uuid AND state IN ('queued','running','recovering') ORDER BY (state <> 'running'), sequence LIMIT 1`);
  expect(MOVEMENT_HOLD_SQL).toBe(`SELECT (completed_keys->0->>'count')::int AS count, (completed_keys->0->>'stalled')::int AS stalled,
        (completed_keys->0->>'fences')::int AS fences, (completed_keys->0->>'concurrent')::int AS concurrent, updated_at
      FROM op_checkpoints WHERE op='sync-hold-summary' AND completed_keys->0->>'source_id'=$1 AND completed_keys->0->>'incarnation'=$2 LIMIT 1`);
});

// The live pass row read moved behind the engine member readLiveSyncPassRows; its text and binds must stay the ones sync-pass-row.ts sent.
test('the live pass row read is the statement readLivePassRows ran', async () => {
  const calls: Array<{ sql: string; params: unknown }> = [];
  await readLiveSyncPassRows({ executeRaw: async (sql: string, params?: unknown[]) => { calls.push({ sql, params }); return []; } } as never, ['a', 'b']);
  await readLiveSyncPassRows({ executeRaw: async (sql: string, params?: unknown[]) => { calls.push({ sql, params }); return []; } } as never, null);
  const sql = `SELECT s.id AS source_id, c.completed_keys->0 AS value, c.updated_at, now() AS read_at FROM sources s
       JOIN op_checkpoints c ON c.op=$1 AND c.fingerprint=s.id||':'||s.incarnation::text
      WHERE ($2::text[] IS NULL OR s.id=ANY($2::text[]))`;
  expect(calls).toEqual([{ sql, params: ['managed-sync-pass', ['a', 'b']] }, { sql, params: ['managed-sync-pass', null] }]);
});

// The backlog header read moved behind the engine member listManagedSyncBacklogHeaders; its text must stay the statement readManagedSyncBacklog ran.
test('the backlog header read is the statement readManagedSyncBacklog ran', async () => {
  const calls: Array<{ sql: string; params: unknown }> = [];
  const headers = await listManagedSyncBacklogHeaders(async (sql: string, params?: unknown[]) => { calls.push({ sql, params }); return [{ header: { sourceId: 'a', index: 1, total: 2 } }] as never; });
  expect(headers).toEqual([{ sourceId: 'a', index: 1, total: 2 }]);
  expect(calls).toEqual([{ sql: `SELECT completed_keys->0 AS header FROM op_checkpoints WHERE op='managed-sync' AND COALESCE(completed_keys->0->>'done','false')<>'true'
      AND EXISTS (SELECT 1 FROM sources s WHERE s.id = completed_keys->0->>'sourceId'
        AND s.incarnation::text = COALESCE(completed_keys->0->>'incarnation', s.incarnation::text))`, params: undefined }]);
});

// The checkout binding read moved behind the engine member listHostCheckoutBindings; its text and binds must stay the ones readCheckoutHeads sent.
test('the checkout binding read is the statement readCheckoutHeads ran', async () => {
  const calls: Array<{ sql: string; params: unknown }> = [];
  await listHostCheckoutBindings((async (sql: string, params?: unknown[]) => { calls.push({ sql, params }); return []; }) as never, ['a', 'b'], HOST_HERE);
  expect(HOST_CHECKOUT_BINDINGS_SQL).toBe(`SELECT b.source_id, h.local_path, b.relative_path
    FROM persistence_source_bindings b JOIN persistence_host_bindings h ON h.worktree_id=b.worktree_id AND h.host_id=$2::uuid
    WHERE b.source_id=ANY($1::text[])`);
  expect(calls).toEqual([{ sql: HOST_CHECKOUT_BINDINGS_SQL, params: [['a', 'b'], HOST_HERE] }]);
});

// The live sync job read moved behind the engine member; its text must stay the statement liveSyncJob ran.
test('the live sync job read is the statement liveSyncJob ran', () => {
  expect(LIVE_SYNC_JOB_SQL).toBe(`SELECT id FROM minion_jobs WHERE name='sync' AND status='active' AND lock_until > now() AND queue <> 'gbrain-drain-lease'
    AND (COALESCE(data->>'sourceId', data->>'source_id')=$1 OR (COALESCE(data->>'sourceId', data->>'source_id') IS NULL
      AND (data->>'repoPath' IS NULL AND $1='default' OR data->>'repoPath'=(SELECT local_path FROM sources WHERE id=$1)))) ORDER BY started_at LIMIT 1`);
});

// Every read must run on the Rust store: a refusal fails here and in the case.
test('the Rust arm compares every C1 journal movement case, refusing none', () => {
  if (!rustArmRequested()) return;
  const tally = rustArmTally('test/engine-parity/c1-journal-movement.test.ts');
  expect({ compared: tally.compared, refused: tally.refused, diverged: tally.diverged }).toEqual({ compared: 6, refused: 0, diverged: 0 });
});
