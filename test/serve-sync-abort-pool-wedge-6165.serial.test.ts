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
    const progressedA = await executeClaimedGroup(fakeEngineA as never, rowsA, {
      hostId: 'host-1',
      lane: laneState,
      policy: { deadlines: false, budgetMs: 30_000, maxAttempts: 2 } as never,
      prepare: async (row, _reads, _tx, clock) => {
        if (row.id === 'p1') return { kind: 'noop' } as never;
        // Abort the lane while member 2 prepares so member 1 survives as a prefix and hits outer awaitLaneBegin.
        void closeLaneRun(runId, 100, { abort: true });
        const sig = clock?.signal;
        if (sig?.aborted) throw sig.reason;
        await new Promise<void>((_, reject) => {
          sig?.addEventListener('abort', () => reject(sig.reason), { once: true });
        });
        throw new Error('unreachable');
      },
      settled: () => undefined,
    });
    expect(progressedA).toBe(false);
    expect(releasedA).toEqual([
      { id: 'p2', reason: 'group_member_waiting' },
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

        const settledSnap = poolHealthSnapshot(engine);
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
