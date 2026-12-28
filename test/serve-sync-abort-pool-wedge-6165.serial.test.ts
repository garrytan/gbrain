/**
 * GST-6165 / #6383: aborting a serve-delegated managed sync on its deadline mid-import
 * must cancel in-flight Postgres reads/transactions, release lane transactions, skip
 * post-abort ghost/tail work, never corrupt the driver's busy/reserved pool state, keep
 * DB-backed HTTP endpoints (/admin/api/stats, /health?deep=1) responsive, and allow
 * SIGTERM shutdown (shutdownDelegatedSync + engine.disconnect) to finish cleanly.
 *
 * Covers both hermetic unit assertions and real Postgres 16 integration assertions
 * (gated on DATABASE_URL and listed in test/postgres-unit-arms.txt).
 */
import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import postgres from '#postgres';
import { buildServeHttpApp } from '../src/commands/serve-http.ts';
import type { SyncResult } from '../src/commands/sync.ts';
import { hardenedGitStream } from '../src/core/hardened-git.ts';
import { withBoundedReadSession } from '../src/core/persistence/bounded-reads.ts';
import { installFaultHook } from '../src/core/persistence/fault-points.ts';
import { registerLocalWriter } from '../src/core/persistence/identity.ts';
import type { WriteRequest } from '../src/core/persistence/model.ts';
import { claimWorktree } from '../src/core/persistence/ownership.ts';
import { disposePersistenceConsumer, startPersistenceConsumer } from '../src/core/persistence/service.ts';
import { runDrain } from '../src/core/persistence/sync-drain.ts';
import { executeClaimedGroup } from '../src/core/persistence/group-publish.ts';
import { getWriteRequestById } from '../src/core/persistence/journal.ts';
import { isConfirmedCallerAbort } from '../src/core/persistence/sync-pass-run.ts';
import { performSync } from '../src/commands/sync/perform.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { readDeadlineSignal } from '../src/core/read-deadline.ts';
import { requestSignal } from '../src/core/request-signal.ts';
import { runReservedSession, type AbortableReservedHandle } from '../src/core/postgres-engine/transaction-abort.ts';
import { awaitLaneBegin, awaitLaneTurn, closeLaneRun, LaneAbort, laneClaimed, laneFinished, laneOf, laneTask, openLanes } from '../src/core/persistence/sync-lanes.ts';
import { poolHealthSnapshot } from '../src/core/postgres-engine/pool-stats.ts';
import {
  __resetDelegatedSyncForTests,
  getDelegatedSyncStatus,
  shutdownDelegatedSync,
  startDelegatedSync,
} from '../src/core/serve-sync-runner.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { withEnv } from './helpers/with-env.ts';

const baseResult: SyncResult = {
  status: 'partial',
  reason: 'writer_pending',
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

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function git(root: string, ...args: string[]): string {
  return execFileSync('git', ['-C', root, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

afterEach(() => {
  installFaultHook(undefined);
  __resetDelegatedSyncForTests();
});

afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

describe('serve-sync abort bounds (unit)', () => {
  test('runDrain abandons an unresponsive pass after deadlineGraceMs on caller signal abort even without deadlineAtMs', async () => {
    const ac = new AbortController();
    let passSignal: AbortSignal | undefined;
    const started = Date.now();
    setTimeout(() => ac.abort(new Error('deadline')), 40);
    const result = await Promise.race([
      runDrain({
        signal: ac.signal,
        deadlineGraceMs: 60,
        pass: signal => {
          passSignal = signal;
          return new Promise<SyncResult>(() => undefined);
        },
      }),
      new Promise<'hung'>(resolve => setTimeout(() => resolve('hung'), 1_500)),
    ]);
    expect(result).not.toBe('hung');
    if (result !== 'hung') {
      expect(result.drain).toMatchObject({ outcome: 'resumable', stop_reason: 'deadline' });
    }
    expect(passSignal?.aborted).toBe(true);
    // gstack-timing-ok: proves runDrain abandons on caller abort after deadlineGraceMs instead of hanging 1.5s
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  test('closeLaneRun with abort wakes a lane waiting in awaitLaneBegin immediately instead of blocking for maxMs', async () => {
    const worktreeId = randomUUID();
    const run = randomUUID();
    openLanes(worktreeId, run, 4, null);
    const prevReqId = randomUUID();
    const row = {
      id: randomUUID(),
      worktree_id: worktreeId,
      principal_kind: 'local_cli',
      principal_id: 'cli-1',
      request_id: randomUUID(),
      intent: { kind: 'managed_sync_import', lane: run, after: prevReqId },
    } as unknown as WriteRequest;
    const state = laneOf(row)!;
    expect(state).not.toBeNull();
    const release = laneTask(state);
    laneClaimed(state, [{ ...row, request_id: prevReqId } as WriteRequest]);

    const started = Date.now();
    const waiting = awaitLaneBegin(state, [row], 10_000).finally(() => {
      laneFinished(state, [{ ...row, request_id: prevReqId } as WriteRequest]);
      release();
    });
    const closed = closeLaneRun(run, 5_000, { abort: true });
    await expect(waiting).rejects.toBeInstanceOf(LaneAbort);
    await closed;
    // gstack-timing-ok: proves closeLaneRun({ abort: true }) wakes awaitLaneBegin immediately instead of waiting maxMs=10s
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  test('hardenedGitStream kills a slow git child immediately when signal aborts', async () => {
    const repo = makeTempDir('gbrain-git-abort-');
    git(repo, 'init', '-q');
    writeFileSync(join(repo, 'a.md'), '# A\n');
    git(repo, 'add', '.');
    git(repo, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', 'commit', '-qm', 'init');

    const ac = new AbortController();
    const started = Date.now();
    setTimeout(() => ac.abort(new Error('deadline')), 50);
    // Keep git cat-file --batch waiting on stdin until aborted or timeoutMs expires.
    const slowStdin = {
      async *[Symbol.asyncIterator]() {
        await new Promise<void>(() => undefined);
        yield Buffer.alloc(0);
      },
    };
    const outcome = await hardenedGitStream(repo, ['cat-file', '--batch'], {
      stdin: slowStdin,
      timeoutMs: 10_000,
      signal: ac.signal,
    }).then(() => 'resolved', (err: unknown) => err);
    // gstack-timing-ok: proves hardenedGitStream SIGKILLs the git child on abort instead of waiting for timeoutMs=10s
    expect(Date.now() - started).toBeLessThan(1_500);
    expect(outcome instanceof Error && outcome.name === 'AbortError').toBe(true);
  });

  test('executeClaimedGroup releases every claimed row cleanly when signal or lane.abort is already aborted at entry', async () => {
    for (const [ordered, viaLane] of [[true, false], [true, true], [false, false]] as const) {
      const released: Array<{ id: string; reason: string }> = [];
      const fakeEngine = {
        kind: 'postgres',
        releaseUnpublishedClaim: async (input: { id: string; reason: string }) => {
          released.push({ id: input.id, reason: input.reason });
        },
        renewClaimLeases: async () => ['r1', 'r2'],
        executeRaw: async () => [],
      };
      const worktreeId = randomUUID();
      const runId = randomUUID();
      const mkRow = (id: string) => ({
        id,
        request_id: randomUUID(),
        principal_kind: 'local_cli',
        principal_id: 'cli-1',
        source_id: 'src-a',
        worktree_id: worktreeId,
        operation: 'put_page',
        slug: `notes/${id}`,
        execution_token: randomUUID(),
        intent: ordered ? { kind: 'managed_sync_import', group: `${runId}:0`, lane: runId, run_id: runId } : { kind: 'batch', batch_id: 'b-1' },
      }) as unknown as WriteRequest;
      const rows = [mkRow('r1'), mkRow('r2')];
      const alreadyAborted = new AbortController();
      alreadyAborted.abort(new Error('deadline'));
      let laneState = undefined as ReturnType<typeof laneOf> | undefined;
      if (viaLane) {
        openLanes(worktreeId, runId, 2, null);
        laneState = laneOf(rows[0]!);
        expect(laneState).not.toBeNull();
        await closeLaneRun(runId, 100, { abort: true });
      }
      let prepareCalls = 0;
      const progressed = await executeClaimedGroup(fakeEngine as never, rows, {
        hostId: 'host-1',
        signal: viaLane ? undefined : alreadyAborted.signal,
        lane: laneState ?? undefined,
        prepare: async () => {
          prepareCalls++;
          throw new Error('must not prepare after abort');
        },
        settled: () => undefined,
      });
      expect(progressed).toBe(false);
      expect(prepareCalls).toBe(0);
      expect(released).toEqual([
        { id: 'r1', reason: 'group_member_waiting' },
        { id: 'r2', reason: 'group_member_waiting' },
      ]);
    }
  });

  test('runReservedSession refuses a handle without discard (releasing it once) and bounds a stalled cancel acknowledgement', async () => {
    // Missing discard must refuse with postgres_cancellation_unavailable and release the handle cleanly even if signal is pre-aborted.
    let releases = 0;
    const noDiscard = {
      unsafe: () => Object.assign(Promise.resolve([]), { cancel: async () => undefined }),
      release: () => { releases++; },
    } as unknown as AbortableReservedHandle;
    const preAborted = new AbortController();
    preAborted.abort(new Error('deadline'));
    const err = await runReservedSession(noDiscard, async () => 'ok', { signal: preAborted.signal, cancelSettleMs: () => 50 })
      .then(() => null, (e: unknown) => e as { reasonCode?: string });
    expect(err?.reasonCode).toBe('postgres_cancellation_unavailable');
    expect(releases).toBe(1);

    // If SQL settles while pending.cancel() stalls, runReservedSession must bound cancellation by cancelSettleMs and discard.
    let discarded = false;
    let releasedAfterStall = 0;
    let resolveQuery!: (rows: unknown[]) => void;
    const stalledCancelHandle: AbortableReservedHandle = {
      unsafe: () => Object.assign(
        new Promise<unknown[]>(r => { resolveQuery = r; }),
        { cancel: () => new Promise<void>(() => undefined) },
      ),
      discard: () => { discarded = true; },
      release: () => { releasedAfterStall++; },
    };
    const callAc = new AbortController();
    const started = Date.now();
    await runReservedSession(stalledCancelHandle, async executeRaw => {
      const p = executeRaw('SELECT 1', [], { signal: callAc.signal });
      callAc.abort(new Error('caller_gone'));
      resolveQuery([{ ok: 1 }]);
      await p;
    }, { cancelSettleMs: () => 60 });
    // gstack-timing-ok: proves a stalled pending.cancel() settles within cancelSettleMs=60ms instead of hanging
    expect(Date.now() - started).toBeLessThan(800);
    expect(discarded).toBe(true);
    expect(releasedAfterStall).toBe(0);
  });

  test('executeClaimedGroup catches LaneAbort on outer prefix awaitLaneBegin and stops if abort lands during markDispatched', async () => {
    // Case A: member 0 prepared ok, member 1 aborted mid-prep -> outer prefix awaitLaneBegin throws LaneAbort; member 0 must be released cleanly.
    const releasedA: Array<{ id: string; reason: string }> = [];
    const worktreeId = randomUUID();
    const runId = randomUUID();
    const prevReqId = randomUUID();
    openLanes(worktreeId, runId, 2, null);
    const rowsA = ['p1', 'p2'].map((id, idx) => ({
      id,
      request_id: randomUUID(),
      principal_kind: 'local_cli',
      principal_id: 'cli-1',
      source_id: 'src-a',
      worktree_id: worktreeId,
      operation: 'put_page',
      slug: `notes/${id}`,
      execution_token: randomUUID(),
      intent: idx === 0
        ? { kind: 'managed_sync_import', group: `${runId}:1`, lane: runId, run_id: runId, after: prevReqId }
        : { kind: 'managed_sync_import', group: `${runId}:1`, lane: runId, run_id: runId },
    })) as unknown as WriteRequest[];
    const laneState = laneOf(rowsA[0]!)!;
    laneClaimed(laneState, [{ ...rowsA[0]!, request_id: prevReqId } as WriteRequest]);
    const fakeEngineA = {
      kind: 'postgres',
      releaseUnpublishedClaim: async (input: { id: string; reason: string }) => { releasedA.push({ id: input.id, reason: input.reason }); },
      executeRaw: async (sql: string, params?: unknown[]) => {
        if (sql.includes('claim_expires_at') && Array.isArray(params?.[0])) {
          return (params[0] as string[]).map(id => ({ id }));
        }
        return [];
      },
    };
    // Member p2 expires its 40ms preparation deadline so p1 survives as a live prefix and enters outer
    // awaitLaneBegin (waiting on prevReqId); closeLaneRun({ abort: true }) then fires LaneAbort and releases p1.
    const closeTimer = setTimeout(() => { void closeLaneRun(runId, 200, { abort: true }); }, 100);
    const progressedA = await executeClaimedGroup(fakeEngineA as never, rowsA, {
      hostId: 'host-1',
      lane: laneState,
      policy: { deadlines: true, syncMs: 40, maintenanceMs: 40, ceilingMs: 5_000, maxAttempts: 5, transientRetries: 5 },
      prepare: async row => {
        if (row.id === 'p1') return { kind: 'noop' } as never;
        await new Promise(r => setTimeout(r, 200));
        return { kind: 'noop' } as never;
      },
      settled: () => undefined,
    }).finally(() => clearTimeout(closeTimer));
    expect(progressedA).toBe(false);
    expect(releasedA).toEqual([
      { id: 'p2', reason: 'preparation_deadline' },
      { id: 'p1', reason: 'group_member_waiting' },
    ]);

    // Case B: stop arrives during markDispatched -> wave must not call prepare() and must release all rows.
    const releasedB: string[] = [];
    const acB = new AbortController();
    let prepareCallsB = 0;
    const fakeEngineB = {
      kind: 'postgres',
      releaseUnpublishedClaim: async (input: { id: string }) => { releasedB.push(input.id); },
      renewClaimLeases: async () => ['m1'],
      markDispatched: async () => { acB.abort(new Error('shutdown')); },
      executeRaw: async (sql: string) => {
        if (sql.includes('claim_phase')) acB.abort(new Error('shutdown'));
        return [];
      },
    };
    const rowB = {
      id: 'm1',
      request_id: randomUUID(),
      principal_kind: 'local_cli',
      principal_id: 'cli-1',
      source_id: 'src-a',
      worktree_id: randomUUID(),
      operation: 'put_page',
      slug: 'notes/m1',
      execution_token: randomUUID(),
      intent: { kind: 'batch', batch_id: 'b-2' },
    } as unknown as WriteRequest;
    const progressedB = await executeClaimedGroup(fakeEngineB as never, [rowB], {
      hostId: 'host-1',
      signal: acB.signal,
      prepare: async () => { prepareCallsB++; return { kind: 'noop' } as never; },
      settled: () => undefined,
    });
    expect(progressedB).toBe(false);
    expect(prepareCallsB).toBe(0);
    expect(releasedB).toEqual(['m1']);
  });

  test('executeClaimedGroup races wave preparation against stop without charging attempts and preserves ordered cut invariant', async () => {
    // Case A (targeted#2): unresponsive preparer ignores abort even with deadlines disabled; stop must settle immediately,
    // release uncharged, and register the still-running promise behind leftRunning.
    const releasedA: Array<{ id: string; reason: string; charge?: boolean }> = [];
    const abandonedA: Promise<unknown>[] = [];
    let releaseDeferred!: () => void;
    const deferred = new Promise<void>(resolve => { releaseDeferred = resolve; });
    const acA = new AbortController();
    const fakeEngineA = {
      kind: 'postgres',
      releaseUnpublishedClaim: async (input: { id: string; reason: string; charge?: boolean }) => {
        releasedA.push({ id: input.id, reason: input.reason, charge: input.charge });
      },
      renewClaimLeases: async () => ['u1'],
      executeRaw: async () => [],
    };
    const rowA = {
      id: 'u1',
      request_id: randomUUID(),
      principal_kind: 'local_cli',
      principal_id: 'cli-1',
      source_id: 'src-a',
      worktree_id: randomUUID(),
      operation: 'put_page',
      slug: 'notes/u1',
      execution_token: randomUUID(),
      intent: { kind: 'batch', batch_id: 'b-unresponsive' },
    } as unknown as WriteRequest;
    let enteredPrep!: () => void;
    const prepEntered = new Promise<void>(resolve => { enteredPrep = resolve; });
    const startedA = Date.now();
    const runA = executeClaimedGroup(fakeEngineA as never, [rowA], {
      hostId: 'host-1',
      signal: acA.signal,
      policy: { deadlines: false, budgetMs: 30_000, maxAttempts: 2 } as never,
      leftRunning: (work, blocksRoot) => { if (blocksRoot) abandonedA.push(work); },
      prepare: async () => {
        enteredPrep();
        await deferred;
        return { kind: 'noop' } as never;
      },
      settled: () => undefined,
    });
    await prepEntered;
    acA.abort(new Error('consumer_stop'));
    const progressedA = await runA;
    // gstack-timing-ok: proves executeClaimedGroup does not block on an unresponsive preparer after stop
    expect(Date.now() - startedA).toBeLessThan(1_000);
    expect(progressedA).toBe(false);
    expect(releasedA).toEqual([{ id: 'u1', reason: 'group_member_waiting', charge: false }]);
    expect(abandonedA.length).toBe(1);
    releaseDeferred();
    await Promise.allSettled(abandonedA);

    // Case B (adversarial-native#1): ordered sync group where member 3 hits preparation deadline (cut=3),
    // members 0 & 2 already prepared ok, member 1 is still in flight, then stop fires -> member 2 must NOT
    // overtake member 1 and all remaining claims are released cleanly.
    const releasedB: Array<{ id: string; reason: string }> = [];
    const acB = new AbortController();
    let releaseM1!: () => void;
    const m1Pending = new Promise<void>(resolve => { releaseM1 = resolve; });
    let m1Entered!: () => void;
    const m1Ready = new Promise<void>(resolve => { m1Entered = resolve; });
    let m3Expired!: () => void;
    const m3Done = new Promise<void>(resolve => { m3Expired = resolve; });
    const runIdB = randomUUID();
    const rowsB = ['o0', 'o1', 'o2', 'o3'].map(id => ({
      id,
      request_id: randomUUID(),
      principal_kind: 'local_cli',
      principal_id: 'cli-1',
      source_id: 'src-a',
      worktree_id: randomUUID(),
      operation: 'put_page',
      slug: `notes/${id}`,
      execution_token: randomUUID(),
      intent: { kind: 'managed_sync_import', group: `${runIdB}:0`, run_id: runIdB },
    })) as unknown as WriteRequest[];
    const fakeEngineB = {
      kind: 'postgres',
      releaseUnpublishedClaim: async (input: { id: string; reason: string }) => { releasedB.push({ id: input.id, reason: input.reason }); },
      renewClaimLeases: async () => rowsB.map(r => r.id),
      executeRaw: async (sql: string, params?: unknown[]) => {
        if (sql.includes('claim_expires_at') && Array.isArray(params?.[0])) return (params[0] as string[]).map(id => ({ id }));
        return [];
      },
    };
    const runB = executeClaimedGroup(fakeEngineB as never, rowsB, {
      hostId: 'host-1',
      signal: acB.signal,
      policy: { deadlines: true, syncMs: 500, maintenanceMs: 500, ceilingMs: 5_000, maxAttempts: 5, transientRetries: 5 },
      prepare: async row => {
        if (row.id === 'o0' || row.id === 'o2') return { kind: 'noop' } as never;
        if (row.id === 'o1') { m1Entered(); await m1Pending; return { kind: 'noop' } as never; }
        // Trigger o3's preparation_deadline (setting cut = 3) while o1 is still in flight!
        await new Promise(r => setTimeout(r, 20));
        m3Expired();
        throw Object.assign(new Error('preparation deadline'), { code: 'preparation_deadline' });
      },
      settled: () => { throw new Error('must not publish or settle any member after stop'); },
    });
    await m1Ready;
    await m3Done;
    // Allow o3's catch to invoke prep.expire() -> cut = 3, then fire stop while o1 is still in flight.
    await new Promise(r => setTimeout(r, 20));
    acB.abort(new Error('deadline'));
    const progressedB = await runB;
    releaseM1();
    await Promise.race([m3Done, new Promise(r => setTimeout(r, 200))]);
    expect(progressedB).toBe(false);
    expect(new Set(releasedB.map(r => r.id))).toEqual(new Set(['o0', 'o1', 'o2', 'o3']));
  });

  test('closeLaneRun aborts in-flight lane wait and shortens remaining teardown bound when signal fires mid-close', async () => {
    const worktreeId = randomUUID();
    const run = randomUUID();
    openLanes(worktreeId, run, 4, null);
    const prevReqId = randomUUID();
    const row = {
      id: randomUUID(),
      worktree_id: worktreeId,
      principal_kind: 'local_cli',
      principal_id: 'cli-1',
      request_id: randomUUID(),
      intent: { kind: 'managed_sync_import', lane: run, after: prevReqId },
    } as unknown as WriteRequest;
    const state = laneOf(row)!;
    const releaseTask = laneTask(state);
    laneClaimed(state, [{ ...row, request_id: prevReqId } as WriteRequest]);

    const ac = new AbortController();
    const started = Date.now();
    // Start closeLaneRun with abort: false and a 90s default bound; fire signal at 60ms without releasing task.
    const waiting = awaitLaneBegin(state, [row], 10_000);
    const closing = closeLaneRun(run, 90_000, { abort: false, signal: ac.signal, abortMaxMs: 200 });
    setTimeout(() => ac.abort(new Error('deadline_mid_close')), 60);

    const err = await waiting.then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(LaneAbort);
    expect((err as LaneAbort).reason).toBe('aborted');
    await closing;
    releaseTask();
    laneFinished(state, [{ ...row, request_id: prevReqId } as WriteRequest]);
    // gstack-timing-ok: proves mid-close abort shortens the 90s closeLaneRun bound to abortMaxMs=200ms
    expect(Date.now() - started).toBeLessThan(1_500);
  });

  test('isConfirmedCallerAbort normalizes Postgres 57014 user cancel and discard errors without masking independent DB errors', () => {
    const live = new AbortController();
    const aborted = new AbortController();
    aborted.abort(new Error('deadline'));

    const userCancel = Object.assign(new Error('canceling statement due to user request'), { code: '57014' });
    const localizedTimeout = Object.assign(new Error('annulation de la requete pour cause de depassement de delai'), { code: '57014' });
    const markedLocalizedCancel = Object.assign(new Error('annulation de la requete'), { code: '57014' });
    Object.defineProperty(markedLocalizedCancel, Symbol.for('gbrain.callerCancelled'), { value: true });
    const stmtTimeout = Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' });
    const destroyed = Object.assign(new Error('write CONNECTION_DESTROYED'), { code: 'CONNECTION_DESTROYED' });
    const closed = Object.assign(new Error('write CONNECTION_CLOSED'), { code: 'CONNECTION_CLOSED' });
    const uniqueViolation = Object.assign(new Error('duplicate key value'), { code: '23505' });

    expect(isConfirmedCallerAbort(new DOMException('aborted', 'AbortError'), aborted.signal)).toBe(true);
    expect(isConfirmedCallerAbort(userCancel, aborted.signal)).toBe(true);
    expect(isConfirmedCallerAbort(markedLocalizedCancel, aborted.signal)).toBe(true);
    expect(isConfirmedCallerAbort(destroyed, aborted.signal)).toBe(true);
    expect(isConfirmedCallerAbort(closed, aborted.signal)).toBe(true);
    expect(isConfirmedCallerAbort(stmtTimeout, aborted.signal)).toBe(false);
    expect(isConfirmedCallerAbort(localizedTimeout, aborted.signal)).toBe(false);
    expect(isConfirmedCallerAbort(uniqueViolation, aborted.signal)).toBe(false);
    expect(isConfirmedCallerAbort(userCancel, live.signal)).toBe(false);
    expect(isConfirmedCallerAbort(userCancel, undefined)).toBe(false);
  });

  test('withBoundedReadSession forwards session signal to PGLite fallback raw reads even without timeoutMs', async () => {
    const ac = new AbortController();
    const seenSignals: Array<AbortSignal | undefined> = [];
    const fakePglite = {
      kind: 'pglite',
      executeRaw: async (_sql: string, _params?: unknown[], opts?: { signal?: AbortSignal }) => {
        seenSignals.push(opts?.signal);
        if (opts?.signal?.aborted) throw new DOMException('aborted', 'AbortError');
        return [{ ok: 1 }];
      },
    };
    const err = await withBoundedReadSession(fakePglite as never, async view => {
      await view.executeRaw('SELECT 1');
      ac.abort(new Error('deadline'));
      return await view.executeRaw('SELECT 2');
    }, ac.signal).then(() => null, (e: unknown) => e);

    expect(err instanceof Error && err.name === 'AbortError').toBe(true);
    expect(seenSignals.length).toBe(2);
    expect(seenSignals[0]).toBe(ac.signal);
    expect(seenSignals[1]).toBe(ac.signal);
  });

  test('executeClaimedGroup cancels parked markDispatched and skips publishGroup when abort fires during holdClaimForPublication', async () => {
    // Subcase A: abort lands while markDispatched is parked on SQL -> cancels via prepStopSignal and releases claims uncharged.
    {
      const ac = new AbortController();
      const sqlLog: Array<{ sql: string; hadSignal: boolean }> = [];
      const releases: Array<{ id: string; token: string | null; reason: string; charge: boolean }> = [];
      const fakeEngine = {
        kind: 'postgres',
        releaseUnpublishedClaim: async (args: { id: string; token: string | null; reason: string; charge: boolean }) => {
          releases.push(args);
        },
        executeRaw: async (sql: string, _params?: unknown[], opts?: { signal?: AbortSignal }) => {
          sqlLog.push({ sql, hadSignal: Boolean(opts?.signal) });
          if (sql.includes('SET claim_phase=jsonb_set')) {
            return await new Promise((_resolve, reject) => {
              opts?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true });
              queueMicrotask(() => ac.abort(new Error('deadline')));
            });
          }
          return [];
        },
      };
      const row = {
        id: randomUUID(),
        request_id: randomUUID(),
        principal_kind: 'local_cli',
        principal_id: 'writer-1',
        source_id: 'src-a',
        source_incarnation: randomUUID(),
        worktree_id: randomUUID(),
        operation: 'submit_job',
        slug: 'notes/mark-dispatch-abort',
        execution_token: randomUUID(),
        state: 'running',
        intent: { kind: 'managed_sync_import', group: 'run-md:0', run_id: 'run-md' },
        authority: { version: 1, principal: { kind: 'local_cli', id: 'writer-1' }, remote: false },
        preparation_attempts: 0,
      } as unknown as WriteRequest;

      const progressed = await executeClaimedGroup(fakeEngine as never, [row], {
        hostId: 'host-1',
        signal: ac.signal,
        prepare: async () => { throw new Error('must not prepare after cancelled markDispatched'); },
        settled: () => undefined,
      });
      expect(progressed).toBe(false);
      expect(sqlLog.some(entry => entry.sql.includes('SET claim_phase=jsonb_set') && entry.hadSignal)).toBe(true);
      expect(releases).toEqual([{ id: row.id, token: row.execution_token, reason: 'group_member_waiting', charge: false }]);
    }

    // Subcase B: abort lands during holdClaimForPublication's renewGroupClaims -> never enters publishGroup and releases live rows.
    {
      const ac = new AbortController();
      let renewSawSignal = false;
      let publishedAttempts = 0;
      const releases: Array<{ id: string; token: string | null; reason: string; charge: boolean }> = [];
      const fakeEngine = {
        kind: 'postgres',
        releaseUnpublishedClaim: async (args: { id: string; token: string | null; reason: string; charge: boolean }) => {
          releases.push(args);
        },
        executeRaw: async (sql: string, _params?: unknown[], opts?: { signal?: AbortSignal }) => {
          if (sql.includes('SET claim_expires_at=')) {
            renewSawSignal = Boolean(opts?.signal);
            ac.abort(new Error('deadline'));
            throw new DOMException('aborted', 'AbortError');
          }
          if (sql.includes('SELECT * FROM persistence_worktrees') || sql.includes('FROM persistence_worktrees')) {
            publishedAttempts++;
            return [];
          }
          return [];
        },
        transaction: async () => {
          publishedAttempts++;
          throw new Error('must not enter publication transaction after abort in holdClaimForPublication');
        },
      };
      const row = {
        id: randomUUID(),
        request_id: randomUUID(),
        principal_kind: 'local_cli',
        principal_id: 'writer-1',
        source_id: 'src-a',
        source_incarnation: randomUUID(),
        worktree_id: randomUUID(),
        operation: 'submit_job',
        slug: 'notes/pub-stamp-abort',
        execution_token: randomUUID(),
        state: 'running',
        intent: { kind: 'put_pages', group: 'batch-1' },
        authority: { version: 1, principal: { kind: 'local_cli', id: 'writer-1' }, remote: false },
        preparation_attempts: 0,
      } as unknown as WriteRequest;

      const progressed = await executeClaimedGroup(fakeEngine as never, [row], {
        hostId: 'host-1',
        signal: ac.signal,
        publication: { ceilingMs: 5_000 },
        prepare: async () => ({ observedRevision: null, noop: true, apply: async () => ({ ok: true }) } as never),
        settled: () => undefined,
      });
      expect(progressed).toBe(false);
      expect(renewSawSignal).toBe(true);
      expect(publishedAttempts).toBe(0);
      expect(releases).toEqual([{ id: row.id, token: row.execution_token, reason: 'group_member_waiting', charge: false }]);
    }
  });

  test('performSync skips outer changedSlugs/listPages post-sync queries when caller signal is aborted before or during tail', async () => {
    // Subcase A: already aborted when performSync finishes routing.
    {
      let listPagesCalled = 0;
      const ac = new AbortController();
      ac.abort(new Error('deadline'));
      const fakeEngine = {
        kind: 'pglite',
        executeRaw: async (sql: string) => {
          if (sql.includes('clock_timestamp')) return [{ at: new Date().toISOString() }];
          if (sql.includes('persistence_brain')) return [{ enabled: false }];
          if (sql.includes('sources')) return [{ id: 'src-a', config: {}, local_path: null }];
          if (sql.includes('sync_state')) return [];
          return [];
        },
        listPages: async () => {
          listPagesCalled++;
          return [];
        },
      };
      const res = await performSync(fakeEngine as never, {
        sourceId: 'src-a',
        noPull: true,
        noEmbed: true,
        noExtract: true,
        signal: ac.signal,
      });
      expect(res.reason).toBe('timeout');
      expect(listPagesCalled).toBe(0);
    }

    // Subcase B: abort arrives DURING changedSlugs -> propagates signal into tail context and skips syncIdentityDecisions + privacy notice.
    {
      const pglite = new PGLiteEngine();
      await pglite.connect({});
      await pglite.initSchema();
      try {
        const ac = new AbortController();
        // Plain-folder sync (no .git) returns status='synced' with empty pagesAffected, exercising changedSlugs().
        const folder = makeTempDir('gbrain-tail-abort-');
        writeFileSync(join(folder, 'seed.md'), '---\ntitle: Seed\n---\nBody\n');
        await pglite.executeRaw("INSERT INTO sources(id, name, local_path, config) VALUES('src-tail', 'src-tail', $1, '{}')", [folder]);

        let listPagesCalls = 0;
        let listPagesSawSignal = false;
        let identityCalled = false;
        let privacyCalledAfterAbort = false;
        const wrapped = new Proxy(pglite, {
          get(target, key) {
            if (key === 'listPages') {
              return async (...args: Parameters<PGLiteEngine['listPages']>) => {
                listPagesCalls++;
                listPagesSawSignal = Boolean(requestSignal() && readDeadlineSignal());
                ac.abort(new Error('deadline-mid-tail'));
                return await target.listPages(...args);
              };
            }
            if (key === 'listIdentityDecisions') {
              return async (...args: Parameters<PGLiteEngine['listIdentityDecisions']>) => {
                identityCalled = true;
                return await target.listIdentityDecisions(...args);
              };
            }
            if (key === 'readIgnoredPrivacyLabelPages') {
              return async (...args: Parameters<PGLiteEngine['readIgnoredPrivacyLabelPages']>) => {
                if (ac.signal.aborted) privacyCalledAfterAbort = true;
                return await target.readIgnoredPrivacyLabelPages(...args);
              };
            }
            const value = Reflect.get(target, key, target);
            return typeof value === 'function' ? value.bind(target) : value;
          },
        });
        const err = await performSync(wrapped, {
          sourceId: 'src-tail',
          repoPath: folder,
          noPull: true,
          noEmbed: true,
          noExtract: true,
          signal: ac.signal,
        }).then(() => null, (e: unknown) => e);
        expect((err as Error | null)?.message).toBe('deadline-mid-tail');
        expect(listPagesCalls).toBe(1);
        expect(listPagesSawSignal).toBe(true);
        expect(identityCalled).toBe(false);
        expect(privacyCalledAfterAbort).toBe(false);
      } finally {
        await pglite.disconnect();
      }
    }
  });
});

const DATABASE_URL = process.env.DATABASE_URL;

describe.skipIf(!DATABASE_URL)('serve-sync deadline abort and pool health (Postgres)', () => {
  test('vendored driver onopen never hands a connection with an active ordinary query to a queued reserve or begin', async () => {
    const sql = postgres(DATABASE_URL!, { max: 1, idle_timeout: 5 });
    try {
      const holder = await sql.reserve();
      const readPool = () =>
        (sql as unknown as { pool?: { open: number; queued: number; completed: number; inflight_oldest_ms: number } }).pool;
      let ordinaryDoneAt = 0;
      // Call execute() and yield a macrotask so the ordinary query enters queries[] ahead of reserve().
      const ordinary = sql.unsafe('SELECT pg_sleep(0.35), 1 AS v').execute().then(rows => {
        ordinaryDoneAt = performance.now();
        return rows;
      });
      // gstack-timing-ok: postgres.js Query.handle() defers enqueue behind await 1; yielding ensures ordinary queues before reserve()
      await new Promise(r => setTimeout(r, 10));
      expect(readPool()?.queued).toBe(1);
      // Queue a reserve() right behind the ordinary query while max:1 is checked out.
      const started = performance.now();
      const reservedDuringOrdinary = sql.reserve().then(async conn => {
        const reservedAt = performance.now();
        const completedWhenReserved = readPool()?.completed ?? 0;
        const rows = await conn.unsafe('SELECT 2 AS v');
        conn.release();
        return { reservedAfterMs: reservedAt - started, completedWhenReserved, rows };
      });
      expect(readPool()?.queued).toBe(2);
      // Also queue a transaction behind it to ensure BEGIN is never corrupted by ordinary's ReadyForQuery('I').
      const txResult = sql.begin(async tx => {
        const rows = await tx.unsafe('SELECT 3 AS v');
        return rows[0]?.v;
      });

      holder.release();

      const [ordRows, resInfo, txVal] = await Promise.all([ordinary, reservedDuringOrdinary, txResult]);
      expect(ordRows[0]?.v).toBe(1);
      expect(ordinaryDoneAt).toBeGreaterThan(0);
      // gstack-timing-ok: without the onopen() guard, reserve() steals the busy socket at ~10ms while pg_sleep(0.35) is still running
      expect(resInfo.reservedAfterMs).toBeGreaterThanOrEqual(300);
      expect(resInfo.completedWhenReserved).toBeGreaterThanOrEqual(2);
      expect(resInfo.rows[0]?.v).toBe(2);
      expect(txVal).toBe(3);
      expect(readPool()?.inflight_oldest_ms).toBe(0);
    } finally {
      await sql.end({ timeout: 2 });
    }
  }, 15_000);

  test('withBoundedReadSession cancels its in-flight Postgres read and frees its reserved connection on abort', async () => {
    const { engine, close } = await isolatedPersistencePostgres(DATABASE_URL!, 'instance', 2);
    try {
      const ac = new AbortController();
      setTimeout(() => ac.abort(new Error('deadline')), 150);

      const started = Date.now();
      const err = await withBoundedReadSession(
        engine,
        async session => {
          return await session.executeRaw('SELECT pg_sleep(10)', [], { timeoutMs: 30_000, signal: ac.signal });
        },
        ac.signal,
      ).then(() => null, (e: unknown) => e);

      const elapsed = Date.now() - started;
      expect(err).not.toBeNull();
      // gstack-timing-ok: proves withBoundedReadSession cancels pg_sleep(10) on abort instead of waiting 10s+
      expect(elapsed).toBeLessThan(2_500);

      // Discarding the aborted reservation must clear checked_out synchronously before the TCP close event arrives.
      const immediateSnap = poolHealthSnapshot(engine);
      expect(immediateSnap?.checked_out).toBe(0);

      // Ordinary pooled queries and pool stats must be completely clean immediately after abort.
      const probeStart = Date.now();
      const rows = await engine.executeRaw<{ ok: number }>('SELECT 1 AS ok');
      expect(rows[0]?.ok).toBe(1);
      // gstack-timing-ok: proves the pool slot is immediately usable after abort with no wedge delay
      expect(Date.now() - probeStart).toBeLessThan(1_000);
      const snap = poolHealthSnapshot(engine);
      expect(snap?.checked_out).toBe(0);
      expect(snap?.waiters).toBe(0);
    } finally {
      await close();
    }
  }, 20_000);

  test('awaitLaneTurn aborts promptly on closeLaneRun({ abort: true }) and on consumer stop / engine disconnect', async () => {
    const { engine, close } = await isolatedPersistencePostgres(DATABASE_URL!, 'instance', 3);
    try {
      const laneHome = makeTempDir('gbrain-lane-abort-');
      const repo = join(laneHome, 'repo');
      mkdirSync(repo, { recursive: true });
      git(repo, 'init', '-q');
      const run = randomUUID();
      const prevReqId = randomUUID();
      const currReqId = randomUUID();
      const sourceId = 'lane-abort-src';
      await withEnv({ GBRAIN_HOME: laneHome }, async () => {
        await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
        await engine.executeRaw(`INSERT INTO sources(id, name, local_path, config) VALUES($1, $1, $2, '{}')`, [sourceId, repo]);
        await claimWorktree(engine, sourceId, repo);
      });
      const [binding] = await engine.executeRaw<{ worktree_id: string; source_incarnation: string }>(
        'SELECT worktree_id::text, source_incarnation::text FROM persistence_source_bindings WHERE source_id=$1',
        [sourceId],
      );
      const worktreeId = binding!.worktree_id;
      // Insert a running predecessor request so awaitLaneTurn would otherwise poll until maxMs.
      await engine.executeRaw(
        `INSERT INTO persistence_requests(id, request_id, principal_kind, principal_id, source_id, source_incarnation, worktree_id, operation, slug, digest, intent, authority, state, terminal_reservation, intent_bytes)
         VALUES($1::uuid, $2::uuid, 'local_cli', 'cli-1', $3, $4::uuid, $5::uuid, 'submit_job', 'notes/a', 'd1', '{}'::jsonb, '{}'::jsonb, 'running', 1024, 64)`,
        [randomUUID(), prevReqId, sourceId, binding!.source_incarnation, worktreeId],
      );

      openLanes(worktreeId, run, 4, null);
      const row = {
        id: randomUUID(),
        worktree_id: worktreeId,
        principal_kind: 'local_cli',
        principal_id: 'cli-1',
        request_id: currReqId,
        intent: { kind: 'managed_sync_import', lane: run, after: prevReqId },
      } as unknown as WriteRequest;
      const state = laneOf(row)!;
      const release = laneTask(state);

      const started = Date.now();
      let enteredTx!: () => void;
      const inTx = new Promise<void>(resolve => { enteredTx = resolve; });
      const laneTx = engine.transaction(async tx => {
        enteredTx();
        await awaitLaneTurn(tx, state, [row], 4_000);
      }).finally(release);

      await inTx;
      const closePromise = closeLaneRun(run, 5_000, { abort: true });
      await expect(laneTx).rejects.toBeInstanceOf(LaneAbort);
      await closePromise;

      // gstack-timing-ok: proves awaitLaneTurn aborts immediately on closeLaneRun({ abort: true }) instead of waiting maxMs=4s
      expect(Date.now() - started).toBeLessThan(2_000);
      const snap = poolHealthSnapshot(engine);
      expect(snap?.checked_out).toBe(0);
    } finally {
      await close();
    }
  }, 20_000);

  test('vendored driver never pipelines begin({ early }) behind an in-flight ordinary query without an intervening reserve()', async () => {
    const sql = postgres(DATABASE_URL!, { max: 1, idle_timeout: 5, max_pipeline: 8 } as Parameters<typeof postgres>[1]);
    try {
      const holder = await sql.reserve();
      let ordinaryDoneAt = 0;
      const ordinary = sql.unsafe('SELECT pg_sleep(0.35), 1 AS v').execute().then(rows => {
        ordinaryDoneAt = performance.now();
        return rows;
      });
      // gstack-timing-ok: allow ordinary query to enter queries[] ahead of begin({ early })
      await new Promise(r => setTimeout(r, 15));
      const started = performance.now();
      let beginEnteredAt = 0;
      const abortedTx = sql.begin({ early: () => true }, async tx => {
        beginEnteredAt = performance.now();
        // Discard immediately on entry: if begin shared the socket with ordinary, this would kill ordinary!
        tx.discard();
        await tx.unsafe('SELECT 2 AS v');
      }).then(() => 'committed', () => 'aborted');
      // gstack-timing-ok: allow begin query to enqueue directly behind ordinary
      await new Promise(r => setTimeout(r, 15));
      holder.release();

      const [ordRows, txOutcome] = await Promise.all([ordinary, abortedTx]);
      expect(ordRows[0]?.v).toBe(1);
      expect(txOutcome).toBe('aborted');
      expect(ordinaryDoneAt).toBeGreaterThan(0);
      // gstack-timing-ok: begin({ early }) must wait for pg_sleep(0.35) to finish before claiming the socket
      expect(beginEnteredAt - started).toBeGreaterThanOrEqual(300);

      // Pool must recover immediately for the next ordinary query after discard.
      const probe = await sql.unsafe('SELECT 42 AS ok');
      expect(probe[0]?.ok).toBe(42);
    } finally {
      await sql.end({ timeout: 2 });
    }
  }, 15_000);

  test('vendored driver same-turn begin({ signal }) + immediate abort on a warm 1-slot pool never wedges the idle socket in full', async () => {
    const sql = postgres(DATABASE_URL!, { max: 1, idle_timeout: 5 });
    try {
      // Warm up the single connection so open.length === 1.
      const warm = await sql.unsafe('SELECT 1 AS ok');
      expect(warm[0]?.ok).toBe(1);
      const readPool = () =>
        (sql as unknown as { pool?: { open: number; full: number; busy: number; queued: number } }).pool;
      expect(readPool()?.open).toBe(1);

      // Start begin({ signal }) and abort synchronously in the SAME turn before Query.handle() runs.
      const ac = new AbortController();
      let entered = false;
      const txPromise = sql.begin({ signal: ac.signal }, async () => {
        entered = true;
        return 'unreachable';
      });
      ac.abort(new Error('same-turn-abort'));
      const err = await txPromise.then(() => null, (e: unknown) => e);
      expect(entered).toBe(false);
      expect((err as { code?: string } | null)?.code).toBe('57014');

      // Yield a tick so deferred Query.handle() microtask runs; open must remain 1 and full must stay 0.
      await Bun.sleep(20);
      expect(readPool()?.open).toBe(1);
      expect(readPool()?.full).toBe(0);
      expect(readPool()?.queued).toBe(0);

      // Next query on the 1-slot pool must succeed immediately (proves no permanent pool wedge).
      const started = Date.now();
      const probe = await sql.unsafe('SELECT 99 AS ok');
      expect(probe[0]?.ok).toBe(99);
      // gstack-timing-ok: proves warm 1-slot pool did not wedge after same-turn begin abort
      expect(Date.now() - started).toBeLessThan(1_000);
    } finally {
      await sql.end({ timeout: 2 });
    }
  }, 15_000);

  test('engine.transaction({ signal }) cancels a queued BEGIN on a saturated 1-slot pool without waiting for or discarding the socket', async () => {
    const { engine, close } = await isolatedPersistencePostgres(DATABASE_URL!, 'instance', 1);
    try {
      let releaseHolder!: () => void;
      const holderReady = new Promise<void>(resolve => { releaseHolder = resolve; });
      let enteredHolder!: () => void;
      const holderIn = new Promise<void>(resolve => { enteredHolder = resolve; });
      const holder = engine.transaction(async tx => {
        enteredHolder();
        await tx.executeRaw('SELECT 1 AS held');
        await holderReady;
        return 'holder-ok';
      });
      await holderIn;

      const ac = new AbortController();
      let fnEntered = false;
      const started = Date.now();
      setTimeout(() => ac.abort(new Error('deadline')), 60);
      const txErr = await engine.transaction(async () => {
        fnEntered = true;
        return 'unreachable';
      }, { signal: ac.signal }).then(() => null, (e: unknown) => e);

      // gstack-timing-ok: proves queued BEGIN rejects promptly on abort while holder still holds the 1-slot pool
      expect(Date.now() - started).toBeLessThan(1_000);
      expect(txErr instanceof Error && txErr.name === 'AbortError').toBe(true);
      expect(fnEntered).toBe(false);

      releaseHolder();
      expect(await holder).toBe('holder-ok');
      const probe = await engine.executeRaw<{ ok: number }>('SELECT 1 AS ok');
      expect(probe[0]?.ok).toBe(1);
      const snap = poolHealthSnapshot(engine);
      expect(snap?.checked_out).toBe(0);
      expect(snap?.waiters).toBe(0);
    } finally {
      await close();
    }
  }, 15_000);

  test('withBoundedReadSession on a 1-slot Postgres pool (PoolCapacityError fallback) cancels on the session signal alone', async () => {
    const { engine, close } = await isolatedPersistencePostgres(DATABASE_URL!, 'instance', 1);
    try {
      const ac = new AbortController();
      setTimeout(() => ac.abort(new Error('deadline')), 150);
      const started = Date.now();
      const err = await withBoundedReadSession(
        engine,
        // Deliberately omit per-call signal so cancellation relies solely on the session signal through the fallback view.
        view => view.executeRaw('SELECT pg_sleep(5)', [], { timeoutMs: 10_000 }),
        ac.signal,
      ).then(() => null, (e: unknown) => e);

      // gstack-timing-ok: proves 1-slot fallback cancels pg_sleep(5) on session signal instead of waiting 5s+
      expect(Date.now() - started).toBeLessThan(2_000);
      expect(err instanceof Error && err.name === 'AbortError').toBe(true);

      const probeStart = Date.now();
      const rows = await engine.executeRaw<{ ok: number }>('SELECT 1 AS ok');
      expect(rows[0]?.ok).toBe(1);
      // gstack-timing-ok: proves the 1-slot pool is immediately usable after session-signal cancel
      expect(Date.now() - probeStart).toBeLessThan(1_000);
    } finally {
      await close();
    }
  }, 15_000);

  test('executeClaimedGroup releases claims instead of falling back to single-path publishMutation when lane aborts inside awaitLaneTurn on a lane head', async () => {
    const { engine, close } = await isolatedPersistencePostgres(DATABASE_URL!, 'instance', 6);
    try {
      const home = makeTempDir('gbrain-lane-fallback-');
      const repo = join(home, 'repo');
      mkdirSync(repo, { recursive: true });
      git(repo, 'init', '-q');
      const sourceId = `lane-fb-${randomUUID().replace(/-/g, '').slice(0, 10)}`;
      await withEnv({ GBRAIN_HOME: home }, async () => {
        await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
        await engine.executeRaw(`INSERT INTO sources(id, name, local_path, config) VALUES($1, $1, $2, '{}')`, [sourceId, repo]);
        const binding = await claimWorktree(engine, sourceId, repo);
        await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
        const reg = await registerLocalWriter(engine, 'cli');
        const worktreeId = binding.worktree_id;
        const runId = randomUUID();
        const reqId = randomUUID();
        const writeId = randomUUID();
        const execToken = randomUUID();
        const intent = { kind: 'managed_sync_import', group: `${runId}:0`, lane: runId, run_id: runId };
        const authority = { version: 1, principal: { kind: 'local_cli', id: reg.id }, remote: false, sourceId, sourceIncarnation: binding.source_incarnation, scopes: ['write'], operations: ['submit_job'], slugPrefixes: null };
        await engine.executeRaw(
          `INSERT INTO persistence_requests(id, request_id, principal_kind, principal_id, source_id, source_incarnation, worktree_id, topology_generation, operation, slug, digest, intent, authority, state, execution_token, claim_expires_at, terminal_reservation, intent_bytes)
           VALUES($1::uuid, $2::uuid, 'local_cli', $9, $3, $4::uuid, $5::uuid, $10::bigint, 'submit_job', 'notes/lane-head', 'd-head', $6::text::jsonb, $7::text::jsonb, 'running', $8::uuid, now() + interval '60 seconds', 16384, 128)`,
          [writeId, reqId, sourceId, binding.source_incarnation, worktreeId, JSON.stringify(intent), JSON.stringify(authority), execToken, reg.id, String(binding.topology_generation)],
        );
        for (const key of ['brain', `principal:local_cli:${reg.id}`]) {
          await engine.executeRaw(
            `INSERT INTO persistence_counters(key, outstanding_count, intent_bytes, terminal_bytes) VALUES($1, 1, 128, 16384)
             ON CONFLICT (key) DO UPDATE SET outstanding_count = persistence_counters.outstanding_count + 1, intent_bytes = persistence_counters.intent_bytes + 128, terminal_bytes = persistence_counters.terminal_bytes + 16384`,
            [key],
          );
        }
        const row = await getWriteRequestById(engine, writeId);
        expect(row).not.toBeNull();

        openLanes(worktreeId, runId, 2, null);
        const laneState = laneOf(row!)!;
        expect(laneState).not.toBeNull();
        const releaseTask = laneTask(laneState);

        // Abort the lane run right at lane:applied (just before awaitLaneTurn on a lane head with no predecessor).
        let applyCalls = 0;
        let hitLaneApplied = false;
        installFaultHook(async name => {
          if (name === 'lane:applied') {
            hitLaneApplied = true;
            void closeLaneRun(runId, 500, { abort: true });
          }
        });

        const settledRows: WriteRequest[] = [];
        const progressed = await executeClaimedGroup(engine, [row!], {
          hostId: binding.owner_host_id!,
          lane: laneState,
          prepare: async () => ({
            observedRevision: null,
            noop: true,
            validate: async () => undefined,
            apply: async () => {
              applyCalls++;
              return { ok: true, slug: 'notes/lane-head' };
            },
          } as never),
          settled: r => { settledRows.push(r); },
        }).finally(releaseTask);

        expect(hitLaneApplied).toBe(true);
        expect(settledRows).toEqual([]);
        expect(progressed).toBe(false);
        // apply() ran once inside the rolled-back group tx and MUST NOT run a second time via single-path publishMutation.
        expect(applyCalls).toBe(1);
        const [after] = await engine.executeRaw<{ state: string; blocked_reason: string | null }>(
          'SELECT state, blocked_reason FROM persistence_requests WHERE id=$1::uuid',
          [writeId],
        );
        expect(after).toEqual({ state: 'queued', blocked_reason: 'group_member_waiting' });
      });
    } finally {
      await close();
    }
  }, 20_000);

  test('serve-sync 1s deadline abort mid-import frees Postgres pool so /admin/api/stats and /health?deep=1 answer 200 and SIGTERM disconnect settles fast', async () => {
    const home = makeTempDir('gbrain-serve-abort-home-');
    // Pool size 8 leaves long-hold capacity 8 - 3 = 5 >= 2 so resolveLanes opens real parallel sync lanes.
    const { engine, close } = await isolatedPersistencePostgres(DATABASE_URL!, 'instance', 8);
    let server: Server | undefined;
    try {
      await withEnv({ GBRAIN_HOME: home, GBRAIN_SYNC_BULK_SIZE: '4', GBRAIN_SYNC_LANES: '2' }, async () => {
        const sourceId = `abort-src-${randomUUID().replace(/-/g, '').slice(0, 12)}`;
        const repo = join(home, sourceId);
        mkdirSync(join(repo, 'notes'), { recursive: true });
        git(repo, 'init', '-q');
        for (let i = 0; i < 48; i++) {
          writeFileSync(join(repo, 'notes', `note-${String(i).padStart(2, '0')}.md`), `---\ntitle: Example Note ${i}\n---\nBody text for note ${i}.\n`);
        }
        git(repo, 'add', '.');
        git(repo, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', 'commit', '-qm', 'seed');

        await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
        await engine.executeRaw(`INSERT INTO sources(id, name, local_path, config) VALUES($1, $1, $2, '{}')`, [sourceId, repo]);
        await claimWorktree(engine, sourceId, repo);
        // Insert a ghost page (live page whose canonical file does not exist) to prove post-abort ghost scan is skipped.
        await engine.executeRaw(
          `INSERT INTO pages(slug, title, type, source_id, source_path, content_hash, compiled_truth)
           VALUES('notes/ghost-example', 'Ghost Example', 'note', $1, 'notes/ghost-example.md', 'h1', 'body')`,
          [sourceId],
        );
        await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
        // Seed a ghost-report row so countSyncGhosts would emit a ghost-page line if post-abort tail runs.
        await engine.executeRaw(
          `INSERT INTO op_checkpoints(op, fingerprint, completed_keys, updated_at)
           VALUES('sync-ghost-report', $1, $2::text::jsonb, now())
           ON CONFLICT (op, fingerprint) DO UPDATE SET completed_keys = EXCLUDED.completed_keys, updated_at = now()`,
          [sourceId, JSON.stringify([{ count: 1, truncated: false, samples: ['notes/ghost-example'], fix: { argv: ['gbrain', 'repair', 'ghost-pages', '--source', sourceId] } }])],
        );

        const reg = await registerLocalWriter(engine, 'cli');
        startPersistenceConsumer(engine, { engine: 'postgres', embedding_disabled: true });

        // Start real HTTP serve app (/health, /health?deep=1, /admin/api/stats).
        const app = express();
        server = await new Promise<Server>(resolve => {
          const s = app.listen(0, '127.0.0.1', () => resolve(s));
        });
        const addr = server.address();
        if (!addr || typeof addr === 'string') throw new Error('expected TCP address');
        const base = `http://127.0.0.1:${addr.port}`;
        const built = await buildServeHttpApp(app, engine, {
          port: addr.port,
          bind: '127.0.0.1',
          publicUrl: base,
          tokenTtl: 3600,
          enableDcr: false,
          logFullParams: false,
          suppressBootstrapToken: true,
        });
        const login = await fetch(`${base}/admin/login`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ token: built.bootstrapToken }),
        });
        expect(login.status).toBe(200);
        const cookie = login.headers.get('set-cookie')?.split(';')[0] ?? '';
        expect(cookie).toContain('gbrain_admin=');

        // Stall mid-import during a lane publication (holding open Postgres tx in awaitLaneTurn / before_commit)
        // so the 1s serve-sync deadline fires mid-import.
        let hitBeforeCommit = false;
        let releaseStall!: () => void;
        const stallReleased = new Promise<void>(resolve => { releaseStall = resolve; });
        installFaultHook(async name => {
          if (name === 'lane:applied' && !hitBeforeCommit) {
            hitBeforeCommit = true;
            await Promise.race([stallReleased, Bun.sleep(2_500)]);
          }
        });

        const startedAt = Date.now();
        const start = await startDelegatedSync(
          engine,
          { sourceId, noPull: true, noEmbed: true, noExtract: true, timeoutSeconds: 2, origin: 'background' },
          randomUUID(),
          { registration: { id: reg.id, credential: reg.credential, lane: 'cli' as const }, logLines: false },
        );
        expect(start.ok).toBe(true);

        // Wait for the delegated sync job to reach terminal state after the deadline abort fires mid-lane.
        let status = getDelegatedSyncStatus(start.jobId!);
        const waitDeadline = Date.now() + 9_000;
        while (status.ok && status.state !== 'done' && status.state !== 'error' && Date.now() < waitDeadline) {
          await Bun.sleep(50);
          status = getDelegatedSyncStatus(start.jobId!);
        }
        releaseStall();
        expect(hitBeforeCommit).toBe(true);
        expect(status.ok).toBe(true);
        if (status.ok) {
          expect(status.state).toBe('done');
          expect(status.drain?.stop_reason).toBe('deadline');
          // Post-abort ghost scan must NOT run after a deadline abort.
          expect(status.lines?.some(l => l.text.includes('ghost pages'))).toBe(false);
        }
        // gstack-timing-ok: proves the 1s deadline abort finishes end-to-end well before the old 30s+ hang
        expect(Date.now() - startedAt).toBeLessThan(7_500);

        // Both /admin/api/stats (DB-backed) AND /health?deep=1 (ordinary unsignalled pool probe) AND /health must respond fast!
        const [statsRes, deepRes, healthRes] = await Promise.all([
          fetch(`${base}/admin/api/stats`, { headers: { Cookie: cookie }, signal: AbortSignal.timeout(3_000) }),
          fetch(`${base}/health?deep=1`, { signal: AbortSignal.timeout(3_000) }),
          fetch(`${base}/health`, { signal: AbortSignal.timeout(3_000) }),
        ]);
        expect(statsRes.status).toBe(200);
        expect(deepRes.status).toBe(200);
        expect(healthRes.status).toBe(200);

        const liveSnap = poolHealthSnapshot(engine);
        expect(liveSnap?.waiters).toBe(0);
        expect(liveSnap?.checked_out ?? 0).toBeLessThan(8);

        // Clean shutdown (SIGTERM sequence): shutdownDelegatedSync + consumer stop must settle quickly with 0 leaked connections.
        const shutStart = Date.now();
        await shutdownDelegatedSync(2_000);
        await disposePersistenceConsumer(engine);
        // gstack-timing-ok: proves SIGTERM teardown settles promptly instead of hanging on open sync lanes
        expect(Date.now() - shutStart).toBeLessThan(3_000);

        // Allow any abandoned pass's final resumable-checkpoint save (~5ms) to settle, still failing hard on any wedged connection.
        let settledSnap = poolHealthSnapshot(engine);
        const settleEnd = Date.now() + 500;
        while (settledSnap && settledSnap.checked_out > 0 && Date.now() < settleEnd) {
          await Bun.sleep(20);
          settledSnap = poolHealthSnapshot(engine);
        }
        expect(settledSnap?.checked_out).toBe(0);
        expect(settledSnap?.waiters).toBe(0);
      });
    } finally {
      if (server) await new Promise<void>(resolve => server!.close(() => resolve()));
      await disposePersistenceConsumer(engine).catch(() => undefined);
      await close();
    }
  }, 30_000);
});
