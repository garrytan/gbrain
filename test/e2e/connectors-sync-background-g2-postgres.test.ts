/**
 * GST-6559 (G2 + AB + AO) independent tests:
 *   - Fail-closed SQL admission guard for nonterminal coalescing + payload helper checks.
 *   - Real Postgres 16 TWO-WORKER integration test (runs when DATABASE_URL is set):
 *       * Two real MinionWorker instances on Postgres 16.
 *       * --background --json emits one valid JSON doc distinguishing queued vs reused.
 *       * Identical nonterminal payload reuses the live job; different sourceId, windowDays
 *         (including 0), or embed creates a distinct job.
 *       * While Worker 1 holds the provider lock for Source A (windowDays: 30, embed: true),
 *         Worker 2 claims Source B (windowDays: 0, embed: false), hits lock contention,
 *         defers via JobDeferredError -> status='delayed' with attempts_made=0 (NEVER
 *         completed/already_in_progress), and after Worker 1 releases the lock, Source B runs
 *         to completion with its exact sourceId/windowDays/embed.
 *       * After Source A completes, resubmitting Source A in the same hour creates a brand-new
 *         job (never returns completed Job A).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getEngine, hasDatabase, setupDB, teardownDB } from './helpers.ts';
import { admitJobInTransaction } from '../../src/core/engine-sql/jobs.ts';
import { MinionQueue } from '../../src/core/minions/queue.ts';
import { MinionWorker } from '../../src/core/minions/worker.ts';
import { makeConnectorSyncHandler } from '../../src/core/minions/handlers/connector-sync.ts';
import { runConnectorSyncCmd } from '../../src/commands/connectors/sync.ts';
import { buildConnectorSyncJobPayload } from '../../src/core/connectors/job-payload.ts';
import { maybeDispatchConnectorSyncs } from '../../src/commands/autopilot-fanout.ts';
import { saveCredential } from '../../src/core/connectors/credentials.ts';
import { _resetCliExitVerdictForTests, currentExitCode } from '../../src/core/cli-force-exit.ts';
import { chatgptHandler, newFixtureState, startFixture } from '../fixtures/connectors/fixture-server.ts';

const describePG = hasDatabase() ? describe : describe.skip;

describe('GST-6559 G2: SQL admission fail-closed guard', () => {
  test('admitJobInTransaction refuses silent fallback to tx.admitJob when paramCoalesce.nonterminal is true', async () => {
    let fallbackCalled = false;
    const fakeCapabilityErr = Object.assign(new Error('sql refused'), { code: 'engine_capability_missing' });
    const fakeEngine = {
      kind: 'pglite',
      transaction: async <T>(fn: (tx: unknown) => Promise<T>) => fn({
        kind: 'pglite',
        executeRaw: async () => { throw fakeCapabilityErr; },
        admitJob: async () => { fallbackCalled = true; return { kind: 'inserted', row: {} }; },
      }),
    };
    await expect(admitJobInTransaction(fakeEngine as never, {
      insert: {
        name: 'connector-sync',
        queue: 'default',
        status: 'waiting',
        priority: 0,
        data: { provider: 'chatgpt', sourceId: 'src-a', __param_hash: 'h1' },
        max_attempts: 2,
        backoff_type: 'exponential',
        backoff_delay: 1000,
        backoff_jitter: 0,
        delay_until: null,
        parent_job_id: null,
        on_child_fail: 'continue',
        max_children: null,
        timeout_ms: null,
        lock_duration_ms: null,
        remove_on_complete: false,
        remove_on_fail: false,
        idempotency_key: null,
        quiet_hours: null,
        stagger_key: null,
        private_queue_owner_job_id: null,
        private_queue_owner_token: null,
        private_queue_lease_until: null,
        submission_authority: null,
        spend_authorization: null,
        max_stalled: null,
      },
      paramCoalesce: { paramHash: 'h1', maxAgeHours: null, nonterminal: true },
      maxSpawnDepth: 5,
    }, { decide: () => null } as never)).rejects.toThrow(/Nonterminal job coalescing requires SQL admission/i);
    expect(fallbackCalled).toBe(false);
  });

  test('buildConnectorSyncJobPayload preserves windowDays: 0 and embed booleans cleanly', () => {
    const a = buildConnectorSyncJobPayload({ provider: 'chatgpt', sourceId: 'src-a', brainId: 'host', windowDays: 30, embed: true, explicit: true });
    const b = buildConnectorSyncJobPayload({ provider: 'chatgpt', sourceId: 'src-b', windowDays: 0, embed: false, explicit: true });
    expect(a).toEqual({ provider: 'chatgpt', sourceId: 'src-a', brainId: 'host', full: false, embed: true, explicit: true, windowDays: 30 });
    expect(b).toEqual({ provider: 'chatgpt', sourceId: 'src-b', full: false, embed: false, explicit: true, windowDays: 0 });
  });

  test('maybeDispatchConnectorSyncs falls back to idempotency_key + maxPending:1 on non-SQL engines', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'gb-g2-rust-fb-'));
    const prevHome = process.env.GBRAIN_HOME;
    process.env.GBRAIN_HOME = tmp;
    try {
      saveCredential({ provider: 'chatgpt', strategy: 'browser-session', cookie: 'sessionKey=fb', savedAt: new Date(0).toISOString() });
      const fakeCapabilityErr = Object.assign(new Error('sql refused'), { code: 'engine_capability_missing' });
      const addCalls: Array<Record<string, unknown>> = [];
      const fakeQueue = {
        add: async (_name: string, _data: unknown, opts: Record<string, unknown>) => {
          addCalls.push(opts);
          if (opts.coalesce_nonterminal) {
            throw new Error('Nonterminal job coalescing requires SQL admission; this engine does not support it.', { cause: fakeCapabilityErr });
          }
          return { id: 77, coalesced: false };
        },
      };
      const fakeEngine = {
        getConfig: async (key: string) => {
          if (key === 'connectors.chatgpt.auto_sync') return 'true';
          if (key === 'connectors.source_id') return 'rust-src';
          return null;
        },
      };
      const res = await maybeDispatchConnectorSyncs(fakeEngine as never, fakeQueue as never, {
        slot: '2026-12-12T04',
        timeoutMs: 60_000,
        jsonMode: false,
        log: () => {},
        emit: () => {},
      });
      expect(res.dispatched).toEqual(['chatgpt']);
      expect(addCalls).toHaveLength(2);
      expect(addCalls[0]).toMatchObject({ coalesce_params: true, coalesce_nonterminal: true });
      expect(addCalls[1]).toMatchObject({ idempotency_key: 'connector-sync:chatgpt:rust-src:2026-12-12T04', maxPending: 1 });
    } finally {
      if (prevHome === undefined) delete process.env.GBRAIN_HOME;
      else process.env.GBRAIN_HOME = prevHome;
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describePG('GST-6559 G2: two concurrent Postgres 16 MinionWorkers with lock deferral & nonterminal coalescing', () => {
  let tmp: string;
  let prevHome: string | undefined;
  let srv: { port: number; stop: () => void; baseUrl: string } | null = null;

  beforeAll(async () => {
    await setupDB();
    const engine = getEngine();
    for (const id of ['g2-src-a', 'g2-src-b']) {
      await engine.executeRaw("INSERT INTO sources (id, name, config) VALUES ($1, $1, '{}'::jsonb) ON CONFLICT (id) DO NOTHING", [id]);
    }
    tmp = mkdtempSync(join(tmpdir(), 'gb-g2-pg-'));
    prevHome = process.env.GBRAIN_HOME;
    process.env.GBRAIN_HOME = join(tmp, 'home');
    saveCredential({ provider: 'chatgpt', strategy: 'browser-session', cookie: 'sessionKey=fixture-g2', savedAt: new Date(0).toISOString() });
    const nowSec = Math.floor(Date.now() / 1000);
    const state = newFixtureState([
      {
        id: 'g2-conv-1',
        title: 'G2 Concurrent Test Conversation',
        createTime: nowSec - 120,
        updateTime: nowSec - 60,
        turns: [{ role: 'user', text: 'Verify Postgres two-worker sync.' }, { role: 'assistant', text: 'Verified two-worker sync.' }],
      },
    ]);
    srv = startFixture(chatgptHandler(state));
  });

  afterAll(async () => {
    srv?.stop();
    srv = null;
    if (prevHome === undefined) delete process.env.GBRAIN_HOME;
    else process.env.GBRAIN_HOME = prevHome;
    rmSync(tmp, { recursive: true, force: true });
    await teardownDB();
  });

  async function captureBgJson(args: string[]): Promise<{ exit: number; doc: { results: Array<Record<string, unknown>> } }> {
    _resetCliExitVerdictForTests();
    const origLog = console.log;
    const chunks: string[] = [];
    console.log = (v: unknown) => { chunks.push(String(v)); };
    try {
      await runConnectorSyncCmd(getEngine(), args);
    } finally {
      console.log = origLog;
    }
    const raw = chunks.join('\n');
    return { exit: currentExitCode(), doc: JSON.parse(raw) };
  }

  test('identical nonterminal reuses, distinct source/options get own jobs, lock contention defers without completing empty, completed resubmission creates new job', async () => {
    const engine = getEngine();
    const queue = new MinionQueue(engine);

    // 1) Submit Source A with --window-days 30 --embed --background --json
    const subA1 = await captureBgJson(['chatgpt', '--source', 'g2-src-a', '--window-days', '30', '--embed', '--background', '--json']);
    expect(subA1.exit).toBe(0);
    expect(subA1.doc.results).toHaveLength(1);
    expect(subA1.doc.results[0]).toMatchObject({
      provider: 'chatgpt',
      source_id: 'g2-src-a',
      windowDays: 30,
      embed: true,
      status: 'queued',
      coalesced: false,
    });
    const jobAId = Number(subA1.doc.results[0].job_id);
    expect(jobAId).toBeGreaterThan(0);

    // 2) Identical nonterminal submission reuses jobAId!
    const subA2 = await captureBgJson(['chatgpt', '--source', 'g2-src-a', '--window-days', '30', '--embed', '--background', '--json']);
    expect(subA2.exit).toBe(0);
    expect(subA2.doc.results[0]).toMatchObject({
      status: 'reused',
      coalesced: true,
      job_id: jobAId,
    });

    // 3) Different source AND windowDays: 0 AND embed: false in the SAME hour gets its own job!
    const subB = await captureBgJson(['chatgpt', '--source', 'g2-src-b', '--window-days', '0', '--background', '--json']);
    expect(subB.exit).toBe(0);
    expect(subB.doc.results[0]).toMatchObject({
      provider: 'chatgpt',
      source_id: 'g2-src-b',
      windowDays: 0,
      embed: false,
      status: 'queued',
      coalesced: false,
    });
    const jobBId = Number(subB.doc.results[0].job_id);
    expect(jobBId).not.toBe(jobAId);

    // 4) Run TWO concurrent MinionWorker instances with a deterministic barrier on whichever
    //    source acquires the provider lock first, guaranteeing the other source hits lock
    //    contention and defers without completing empty!
    const observedRuns: Array<{ sourceId: string; embed: boolean; windowDays?: number }> = [];
    let releaseFirst!: () => void;
    const gateFirst = new Promise<void>((r) => { releaseFirst = r; });
    let firstHolder: string | null = null;
    let firstEntered!: (sourceId: string) => void;
    const waitFirstEntered = new Promise<string>((r) => { firstEntered = r; });

    const handler = makeConnectorSyncHandler(engine, {
      baseUrlOverride: srv!.baseUrl,
      sleep: async () => {},
      lockContentionRetryMs: 120,
      runIngest: async (eng, ingestOpts) => {
        const jobRow = await eng.executeRaw<{ data: Record<string, unknown> }>(
          "SELECT data FROM minion_jobs WHERE status = 'active' AND data->>'sourceId' = $1 LIMIT 1",
          [ingestOpts.sourceId],
        );
        observedRuns.push({
          sourceId: ingestOpts.sourceId,
          embed: Boolean(ingestOpts.embed),
          windowDays: jobRow[0]?.data?.windowDays as number | undefined,
        });
        if (firstHolder === null) {
          firstHolder = ingestOpts.sourceId;
          firstEntered(ingestOpts.sourceId);
          await gateFirst;
        }
        return {
          files: [{ path: ingestOpts.paths[0], format: 'chatgpt', sessions: [{ sessionId: 'g2-conv-1', pagesImported: 1, skipped: false }], skippedLines: 0, truncated: false, drift: false }],
          pages: { imported: 1, skipped: 0, errored: 0 },
          redactions: 0,
          partsDeleted: 0,
          cleanScan: true,
          driftFiles: 0,
        } as never;
      },
    });

    const w1 = new MinionWorker(engine, { pollInterval: 25, concurrency: 1 });
    const w2 = new MinionWorker(engine, { pollInterval: 25, concurrency: 1 });
    w1.register('connector-sync', handler);
    w2.register('connector-sync', handler);
    const p1 = w1.start();
    const p2 = w2.start();

    try {
      const winnerSource = await waitFirstEntered;
      const contenderJobId = winnerSource === 'g2-src-a' ? jobBId : jobAId;
      let sawDeferred = false;
      for (let i = 0; i < 200; i++) {
        const row = await queue.getJob(contenderJobId);
        if (row?.status === 'delayed') {
          expect(row.attempts_made).toBe(0);
          expect(row.error_text).toContain('provider_sync_in_progress');
          sawDeferred = true;
          break;
        }
        // gstack-timing-ok: polls Postgres minion_jobs until the live second worker transitions the contended job to delayed
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(sawDeferred).toBe(true);

      releaseFirst();
      for (let i = 0; i < 300; i++) {
        const [aRow, bRow] = await Promise.all([queue.getJob(jobAId), queue.getJob(jobBId)]);
        if (aRow?.status === 'completed' && bRow?.status === 'completed') break;
        // gstack-timing-ok: polls Postgres minion_jobs until both live workers finish after the lock barrier opens
        await new Promise((r) => setTimeout(r, 25));
      }

      const [finalA, finalB] = await Promise.all([queue.getJob(jobAId), queue.getJob(jobBId)]);
      expect(finalA?.status).toBe('completed');
      expect(finalB?.status).toBe('completed');
      expect((finalB?.result as Record<string, unknown>)?.status).toBe('success');
      expect((finalB?.result as Record<string, unknown>)?.status).not.toBe('already_in_progress');

      expect(observedRuns.find((r) => r.sourceId === 'g2-src-a')).toEqual({ sourceId: 'g2-src-a', embed: true, windowDays: 30 });
      expect(observedRuns.find((r) => r.sourceId === 'g2-src-b')).toEqual({ sourceId: 'g2-src-b', embed: false, windowDays: 0 });
    } finally {
      w1.stop();
      w2.stop();
      await Promise.all([p1, p2]);
    }

    // 5) Completed resubmission in the SAME hour MUST create a brand-new job (never reuse completed jobAId!).
    const subA3 = await captureBgJson(['chatgpt', '--source', 'g2-src-a', '--window-days', '30', '--embed', '--background', '--json']);
    expect(subA3.exit).toBe(0);
    expect(subA3.doc.results[0]).toMatchObject({
      status: 'queued',
      coalesced: false,
    });
    expect(Number(subA3.doc.results[0].job_id)).not.toBe(jobAId);
  }, 30_000);
});
