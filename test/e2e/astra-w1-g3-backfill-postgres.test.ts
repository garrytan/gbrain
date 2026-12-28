/**
 * GST-6560 (Astra W1: G3) — Real Postgres 16 E2E test suite for 24h per-source
 * embed-backfill spend enforcement under concurrency, paid failures, retries,
 * worker interruption, and rolling charge-time windows.
 *
 * Runs against real Postgres 16 (DATABASE_URL) with ZERO real API calls.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { getEngine, hasDatabase, setupDB, teardownDB } from './helpers.ts';
import { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { MinionQueue } from '../../src/core/minions/queue.ts';
import { MinionWorker } from '../../src/core/minions/worker.ts';
import { makeEmbedBackfillHandler } from '../../src/core/minions/handlers/embed-backfill.ts';
import { submitEmbedBackfill } from '../../src/core/embed-backfill-submit.ts';
import {
  resolveSyncEmbedBackfill,
  formatSyncEmbedBackfillOutcome,
} from '../../src/core/sync-embed-backfill.ts';
import { getCurrentBudgetTracker } from '../../src/core/ai/gateway.ts';
import { BudgetExhausted } from '../../src/core/budget/budget-tracker.ts';
import { beginBackfillAttempt, readEmbedBackfill24hLedger } from '../../src/core/embed-backfill-spend.ts';
import { buildJobContext } from '../../src/core/minions/job-context.ts';
import { jobSpendAuthorization, runWithJobSpend } from '../../src/core/minions/spend-authorization.ts';
import type { EmbedStaleResult } from '../../src/core/embed-stale.ts';

const describeE2E = hasDatabase() ? describe : describe.skip;
const SOURCE = 'g3-spend-example';
const HOUR = 60 * 60 * 1000;
const MIN = 60 * 1000;
const budgetKey = `embed-backfill:${SOURCE}`;

async function resetSourceState() {
  const engine = getEngine();
  await engine.executeRaw('DELETE FROM mcp_spend_reservations WHERE budget_key = $1', [budgetKey]);
  await engine.executeRaw("DELETE FROM minion_jobs WHERE name = 'embed-backfill'");
  await engine.executeRaw(
    "DELETE FROM config WHERE key IN ('embed.backfill_max_usd', 'embed.backfill_max_usd_per_source_24h', 'spend.posture', 'embed.backfill_cooldown_min', 'pricing.overrides')",
  );
}

function ledger(nowMs = Date.now()) {
  return readEmbedBackfill24hLedger(getEngine(), SOURCE, { nowMs, defaultJobCapUsd: 10 });
}

async function claim(queue: MinionQueue, token: string) {
  const job = await queue.claim(token, 60_000, 'default', ['embed-backfill']);
  if (!job) throw new Error('expected a waiting backfill');
  const signal = new AbortController().signal;
  return { job, ctx: buildJobContext(getEngine(), queue, job, token, signal, signal) };
}

async function startBackfill(opts: { remove_on_complete?: boolean; remove_on_fail?: boolean } = {}) {
  const engine = getEngine();
  const queue = new MinionQueue(engine);
  await queue.add('embed-backfill', { sourceId: SOURCE, maxCostUsd: 4 }, opts);
  const { job, ctx } = await claim(queue, 'first');
  const attempt = await beginBackfillAttempt(engine, ctx, SOURCE, 2, 25, 10);
  return { queue, id: job.id, attempt };
}

describeE2E('E2E (Postgres 16): Astra W1 G3 — real-USD 24h embed-backfill spend cap', () => {
  beforeAll(async () => {
    await setupDB();
    await getEngine().executeRaw(
      "INSERT INTO sources (id, name, config) VALUES ($1, $1, '{}'::jsonb) ON CONFLICT (id) DO NOTHING",
      [SOURCE],
    );
  });

  afterAll(async () => {
    await resetSourceState();
    await teardownDB();
  });

  beforeEach(async () => {
    await resetSourceState();
  });

  test('G3-1: reverses the inverted $2.50 cap — blocks 1x $2.50 job and admits 3x $0.10 jobs ($0.30 total)', async () => {
    const engine = getEngine();
    await engine.setConfig('embed.backfill_max_usd_per_source_24h', '2.50');
    await engine.setConfig('embed.backfill_max_usd', '5.00');
    const now = Date.now();
    const finished = new Date(now - 30 * MIN).toISOString();

    // Case A: 1 completed job that spent $2.50 (replaces old broken count=1 < 2.50!)
    await engine.executeRaw(
      `INSERT INTO minion_jobs (name, status, submission_authority, claim_generation, data, result, progress, created_at, started_at, finished_at, updated_at)
       VALUES ('embed-backfill', 'completed', '{"kind":"trusted_local"}'::jsonb, 0, $1::text::jsonb, $2::text::jsonb, $3::text::jsonb, $4::timestamptz, $4::timestamptz, $4::timestamptz, $4::timestamptz)`,
      [
        JSON.stringify({ sourceId: SOURCE, reason: 'seed' }),
        JSON.stringify({ status: 'ok', spentUsd: 2.5 }),
        JSON.stringify({
          spentUsd: 2.5,
          spend_attempts: [
            {
              attempt: 1,
              execution_id: 'exec-1',
              started_at: finished,
              updated_at: finished,
              charged_at: finished,
              settled_at: finished,
              spent_usd: 2.5,
              reserved_usd: 2.5,
              settled: true,
              outcome: 'ok',
            },
          ],
        }),
        finished,
      ],
    );

    const blocked = await submitEmbedBackfill(engine, SOURCE, {
      reason: 'test-cap-hit',
      cooldownMinOverride: 0,
      nowMs: now,
    });
    expect(blocked.status).toBe('spend_capped');
    if (blocked.status === 'spend_capped') {
      expect(blocked.spend24hUsd).toBeCloseTo(2.5, 4);
      expect((blocked as any).settled24hUsd).toBeCloseTo(2.5, 4);
      expect((blocked as any).reservedUsd).toBeCloseTo(0, 4);
      expect((blocked as any).unknownCostUsd).toBeCloseTo(0, 4);
      expect((blocked as any).jobStarted).toBe(false);
      expect((blocked as any).nextRecheckAt).toBeTruthy();
    }

    // Case B: 3 completed jobs of $0.10 each ($0.30 total) under $2.50 cap -> MUST submit!
    await resetSourceState();
    await engine.setConfig('embed.backfill_max_usd_per_source_24h', '2.50');
    await engine.setConfig('embed.backfill_max_usd', '5.00');
    for (let i = 0; i < 3; i++) {
      const ts = new Date(now - (40 + i) * MIN).toISOString();
      await engine.executeRaw(
        `INSERT INTO minion_jobs (name, status, submission_authority, claim_generation, data, result, progress, created_at, started_at, finished_at, updated_at)
         VALUES ('embed-backfill', 'completed', '{"kind":"trusted_local"}'::jsonb, 0, $1::text::jsonb, $2::text::jsonb, $3::text::jsonb, $4::timestamptz, $4::timestamptz, $4::timestamptz, $4::timestamptz)`,
        [
          JSON.stringify({ sourceId: SOURCE, reason: `seed-${i}` }),
          JSON.stringify({ status: 'ok', spentUsd: 0.1 }),
          JSON.stringify({
            spentUsd: 0.1,
            spend_attempts: [
              {
                attempt: 1,
                execution_id: `exec-${i}`,
                started_at: ts,
                updated_at: ts,
                charged_at: ts,
                settled_at: ts,
                spent_usd: 0.1,
                reserved_usd: 0.5,
                settled: true,
                outcome: 'ok',
              },
            ],
          }),
          ts,
        ],
      );
    }

    const admitted = await submitEmbedBackfill(engine, SOURCE, {
      reason: 'test-under-cap',
      cooldownMinOverride: 0,
      nowMs: now,
    });
    expect(admitted.status).toBe('submitted');
    if (admitted.status === 'submitted') {
      const [row] = await engine.executeRaw<{ data: { maxCostUsd?: number; reservedBudgetUsd?: number } }>(
        'SELECT data FROM minion_jobs WHERE id = $1',
        [admitted.jobId],
      );
      // Persisted cap clamped to min(jobCap=5.00, remaining24h=2.20) = 2.20!
      expect(row.data.maxCostUsd).toBeCloseTo(2.2, 4);
    }
  });

  test('G3-2: two competing Postgres connections racing across a bucket boundary with $0.01 left admit at most 1 job and make 0 over-budget calls', async () => {
    const engine = getEngine();
    await engine.setConfig('embed.backfill_max_usd_per_source_24h', '2.50');
    await engine.setConfig('embed.backfill_max_usd', '5.00');

    // Align two timestamps across a 5-minute bucket boundary so idempotency keys differ!
    const bucketEdge = Math.floor(Date.now() / (5 * MIN)) * (5 * MIN);
    const tsBeforeBucket = bucketEdge - 1000;
    const tsAfterBucket = bucketEdge + 1000;
    const settledTs = new Date(tsBeforeBucket - 30 * MIN).toISOString();

    await engine.executeRaw(
      `INSERT INTO minion_jobs (name, status, submission_authority, claim_generation, data, result, progress, created_at, started_at, finished_at, updated_at)
       VALUES ('embed-backfill', 'completed', '{"kind":"trusted_local"}'::jsonb, 0, $1::text::jsonb, $2::text::jsonb, $3::text::jsonb, $4::timestamptz, $4::timestamptz, $4::timestamptz, $4::timestamptz)`,
      [
        JSON.stringify({ sourceId: SOURCE, reason: 'seed-249' }),
        JSON.stringify({ status: 'ok', spentUsd: 2.49 }),
        JSON.stringify({
          spentUsd: 2.49,
          spend_attempts: [
            {
              attempt: 1,
              execution_id: 'exec-249',
              started_at: settledTs,
              updated_at: settledTs,
              charged_at: settledTs,
              settled_at: settledTs,
              spent_usd: 2.49,
              reserved_usd: 2.5,
              settled: true,
              outcome: 'ok',
            },
          ],
        }),
        settledTs,
      ],
    );

    const connA = new PostgresEngine();
    const connB = new PostgresEngine();
    await connA.connect({ database_url: process.env.DATABASE_URL! });
    await connB.connect({ database_url: process.env.DATABASE_URL! });
    try {
      const [resA, resB] = await Promise.all([
        submitEmbedBackfill(connA, SOURCE, {
          reason: 'race-a',
          cooldownMinOverride: 0,
          nowMs: tsBeforeBucket,
        }),
        submitEmbedBackfill(connB, SOURCE, {
          reason: 'race-b',
          cooldownMinOverride: 0,
          nowMs: tsAfterBucket,
        }),
      ]);

      const submitted = [resA, resB].filter(r => r.status === 'submitted');
      expect(submitted).toHaveLength(1);
      const winner = submitted[0];
      expect(winner.status).toBe('submitted');

      // Run the winner on a real worker and assert the BudgetTracker cap is <= $0.01
      // and refuses an over-budget call BEFORE any provider call runs!
      let observedCap: number | undefined;
      let providerCalls = 0;
      const runStale = async (): Promise<EmbedStaleResult> => {
        const tracker = getCurrentBudgetTracker();
        observedCap = tracker?.snapshot().maxCostUsd;
        if (tracker) {
          // Attempting to reserve $0.026 (over the $0.01 headroom) MUST throw before dispatch!
          expect(() =>
            tracker.reserve({
              modelId: 'openai:text-embedding-3-large',
              kind: 'embed',
              estimatedInputTokens: 200_000, // ~$0.026 > $0.01
              maxOutputTokens: 0,
            }),
          ).toThrow(/exceeds --max-cost|budget|cap/i);
        } else {
          providerCalls++;
        }
        return {
          embedded: 0,
          chunksProcessed: 0,
          pagesProcessed: 0,
          invalidated: 0,
          lastCursor: null,
          done: true,
          aborted: false,
          remaining: 0,
          blocked: 0,
          complete: true,
        };
      };

      const queue = new MinionQueue(engine);
      const worker = new MinionWorker(engine, { pollInterval: 25 });
      worker.register('embed-backfill', makeEmbedBackfillHandler(engine, { runStale }));
      const running = worker.start();
      try {
        for (let i = 0; i < 200; i++) {
          const j = await queue.getJob((winner as any).jobId);
          if (j?.status === 'completed' || j?.status === 'failed' || j?.status === 'dead') break;
          await new Promise(r => setTimeout(r, 25));
        }
      } finally {
        worker.stop();
        await running;
      }

      const winnerJob = await queue.getJob((winner as any).jobId);
      expect(winnerJob?.status).toBe('completed');
      expect(observedCap).toBeDefined();
      expect(observedCap!).toBeLessThanOrEqual(0.010001);
      expect(providerCalls).toBe(0);
    } finally {
      await connA.disconnect();
      await connB.disconnect();
    }
  });

  test('G3-3: paid throw on Attempt 1 followed by $0 retry on Attempt 2 preserves Attempt 1 spend in 24h ledger', async () => {
    const engine = getEngine();
    await engine.setConfig('embed.backfill_max_usd_per_source_24h', '1.50');
    await engine.setConfig('embed.backfill_max_usd', '5.00');
    await engine.setConfig(
      'pricing.overrides',
      JSON.stringify({ 'openai:text-embedding-3-large': { input: 100.0 } }),
    );

    const sub = await submitEmbedBackfill(engine, SOURCE, {
      reason: 'retry-test',
      cooldownMinOverride: 0,
    });
    expect(sub.status).toBe('submitted');
    if (sub.status !== 'submitted') return;
    await engine.executeRaw('UPDATE minion_jobs SET backoff_delay = 10, max_attempts = 2 WHERE id = $1', [
      sub.jobId,
    ]);

    let callNum = 0;
    const runStale = async (): Promise<EmbedStaleResult> => {
      callNum++;
      const tracker = getCurrentBudgetTracker();
      if (callNum === 1) {
        // Spend $1.20 (12,000 tokens @ $100/MTok override), then throw!
        tracker?.record({
          modelId: 'openai:text-embedding-3-large',
          kind: 'embed',
          inputTokens: 12_000,
          outputTokens: 0,
        });
        throw new Error('simulated mid-run transient failure after $1.20 spend');
      }
      // Attempt 2: spends $0 and completes cleanly!
      return {
        embedded: 0,
        chunksProcessed: 0,
        pagesProcessed: 0,
        invalidated: 0,
        lastCursor: null,
        done: true,
        aborted: false,
        remaining: 0,
        blocked: 0,
        complete: true,
      };
    };

    const queue = new MinionQueue(engine);
    const worker = new MinionWorker(engine, { pollInterval: 25 });
    worker.register('embed-backfill', makeEmbedBackfillHandler(engine, { runStale }));
    const running = worker.start();
    try {
      for (let i = 0; i < 300; i++) {
        const j = await queue.getJob(sub.jobId);
        if (j?.status === 'completed' || j?.status === 'dead' || j?.status === 'failed') break;
        await new Promise(r => setTimeout(r, 25));
      }
    } finally {
      worker.stop();
      await running;
    }

    expect(callNum).toBe(2);
    const finishedJob = await queue.getJob(sub.jobId);
    expect(finishedJob?.status).toBe('completed');

    // Now lower cap to $1.00 -> MUST be spend_capped because Attempt 1 spent $1.20!
    await engine.setConfig('embed.backfill_max_usd_per_source_24h', '1.00');
    const afterRetry = await submitEmbedBackfill(engine, SOURCE, {
      reason: 'after-retry-check',
      cooldownMinOverride: 0,
    });
    expect(afterRetry.status).toBe('spend_capped');
    if (afterRetry.status === 'spend_capped') {
      expect(afterRetry.spend24hUsd).toBeCloseTo(1.2, 3);
    }
  });

  test('G3-4: 25-hour-old job charged today counts in rolling 24h window; interrupted worker retains bounded unknown hold', async () => {
    const engine = getEngine();
    await engine.setConfig('embed.backfill_max_usd_per_source_24h', '1.50');
    await engine.setConfig('embed.backfill_max_usd', '5.00');
    const now = Date.now();
    const created25hAgo = new Date(now - 25 * HOUR).toISOString();
    const charged30mAgo = new Date(now - 30 * MIN).toISOString();

    // Job queued 25h ago, retried & charged $1.60 30 minutes ago!
    await engine.executeRaw(
      `INSERT INTO minion_jobs (name, status, submission_authority, claim_generation, data, result, progress, created_at, started_at, finished_at, updated_at)
       VALUES ('embed-backfill', 'completed', '{"kind":"trusted_local"}'::jsonb, 0, $1::text::jsonb, $2::text::jsonb, $3::text::jsonb, $4::timestamptz, $5::timestamptz, $5::timestamptz, $5::timestamptz)`,
      [
        JSON.stringify({ sourceId: SOURCE, reason: 'old-queued-recent-charge' }),
        JSON.stringify({ status: 'ok', spentUsd: 1.6 }),
        JSON.stringify({
          spentUsd: 1.6,
          spend_attempts: [
            {
              attempt: 2,
              execution_id: 'exec-recent',
              started_at: charged30mAgo,
              updated_at: charged30mAgo,
              charged_at: charged30mAgo,
              settled_at: charged30mAgo,
              spent_usd: 1.6,
              reserved_usd: 2.0,
              settled: true,
              outcome: 'ok',
            },
          ],
        }),
        created25hAgo,
        charged30mAgo,
      ],
    );

    const cappedByRecentCharge = await submitEmbedBackfill(engine, SOURCE, {
      reason: 'check-rolling-charge-ts',
      cooldownMinOverride: 0,
      nowMs: now,
    });
    expect(cappedByRecentCharge.status).toBe('spend_capped');

    // Now test interrupted worker (unsettled attempt on dead row: $0.20 observed, $1.00 reserved -> $0.80 unknown!)
    await resetSourceState();
    await engine.setConfig('embed.backfill_max_usd_per_source_24h', '0.90');
    await engine.setConfig('embed.backfill_max_usd', '1.00');
    await engine.executeRaw(
      `INSERT INTO minion_jobs (name, status, submission_authority, claim_generation, data, progress, created_at, started_at, finished_at, updated_at)
       VALUES ('embed-backfill', 'dead', '{"kind":"trusted_local"}'::jsonb, 0, $1::text::jsonb, $2::text::jsonb, $3::timestamptz, $3::timestamptz, $3::timestamptz, $3::timestamptz)`,
      [
        JSON.stringify({ sourceId: SOURCE, reason: 'crash-test', maxCostUsd: 1.0, reservedBudgetUsd: 1.0 }),
        JSON.stringify({
          spentUsd: 0.2,
          spend_attempts: [
            {
              attempt: 1,
              execution_id: 'exec-crash',
              started_at: charged30mAgo,
              updated_at: charged30mAgo,
              charged_at: charged30mAgo,
              spent_usd: 0.2,
              reserved_usd: 1.0,
              settled: false,
            },
          ],
        }),
        charged30mAgo,
      ],
    );

    const crashedOutcome = await resolveSyncEmbedBackfill(engine, SOURCE, {
      reason: 'check-crash-unknown',
      autoSubmitDisabled: false,
    });
    expect(crashedOutcome.status).toBe('skipped');
    if (crashedOutcome.status === 'skipped') {
      expect(crashedOutcome.reason).toBe('spend_capped');
      expect((crashedOutcome as any).settled_24h_usd).toBeCloseTo(0.2, 4);
      expect((crashedOutcome as any).unknown_cost_usd).toBeCloseTo(0.8, 4);
      expect((crashedOutcome as any).unknown_cost_jobs).toBe(1);
      expect((crashedOutcome as any).reserved_usd).toBeCloseTo(0, 4);
      expect((crashedOutcome as any).job_started).toBe(false);
      const formatted = formatSyncEmbedBackfillOutcome(crashedOutcome);
      expect(formatted).toMatch(/settled/i);
      expect(formatted).toMatch(/unknown/i);
      expect(formatted).toMatch(/consent|approval/i);
    }
  });

  test('G3-5: disabled caps (off/unlimited) and spend.posture=tokenmax honor operator overrides without NaN', async () => {
    const engine = getEngine();
    const now = Date.now();
    const ts = new Date(now - 30 * MIN).toISOString();

    await engine.executeRaw(
      `INSERT INTO minion_jobs (name, status, submission_authority, claim_generation, data, result, progress, created_at, started_at, finished_at, updated_at)
       VALUES ('embed-backfill', 'completed', '{"kind":"trusted_local"}'::jsonb, 0, $1::text::jsonb, $2::text::jsonb, $3::text::jsonb, $4::timestamptz, $4::timestamptz, $4::timestamptz, $4::timestamptz)`,
      [
        JSON.stringify({ sourceId: SOURCE, reason: 'big-seed' }),
        JSON.stringify({ status: 'ok', spentUsd: 50.0 }),
        JSON.stringify({
          spentUsd: 50.0,
          spend_attempts: [
            {
              attempt: 1,
              execution_id: 'exec-50',
              started_at: ts,
              updated_at: ts,
              charged_at: ts,
              settled_at: ts,
              spent_usd: 50.0,
              reserved_usd: 50.0,
              settled: true,
              outcome: 'ok',
            },
          ],
        }),
        ts,
      ],
    );

    // Disabled daily cap -> admits!
    await engine.setConfig('embed.backfill_max_usd_per_source_24h', 'off');
    const offRes = await submitEmbedBackfill(engine, SOURCE, {
      reason: 'cap-off',
      cooldownMinOverride: 0,
      nowMs: now,
    });
    expect(offRes.status).toBe('submitted');

    // Reset waiting job, test tokenmax with finite $2.50 cap -> admits with spendCapBypassed: true
    await engine.executeRaw("DELETE FROM minion_jobs WHERE status = 'waiting'");
    await engine.setConfig('embed.backfill_max_usd_per_source_24h', '2.50');
    await engine.setConfig('spend.posture', 'tokenmax');
    const tmRes = await submitEmbedBackfill(engine, SOURCE, {
      reason: 'tokenmax-test',
      cooldownMinOverride: 0,
      nowMs: now + 5 * MIN,
    });
    expect(tmRes.status).toBe('submitted');
    if (tmRes.status === 'submitted') {
      expect(tmRes.spendCapBypassed).toBe(true);
    }
  });

  test('G3-6: embedStaleForSource returning budgetExhausted settles cleanly as budget_exhausted without stall retry', async () => {
    const engine = getEngine();
    await engine.setConfig('embed.backfill_max_usd_per_source_24h', '5.00');
    await engine.setConfig('embed.backfill_max_usd', '2.00');

    const submitted = await submitEmbedBackfill(engine, SOURCE, { reason: 'budget-return-test', cooldownMinOverride: 0 });
    expect(submitted.status).toBe('submitted');
    const jobId = (submitted as { jobId: number }).jobId;
    const handler = makeEmbedBackfillHandler(engine, {
      runStale: async (): Promise<EmbedStaleResult> => {
        const tracker = getCurrentBudgetTracker();
        tracker?.record({ modelId: 'openai:text-embedding-3-large', kind: 'embed', inputTokens: 5_769_230, outputTokens: 0 });
        return {
          embedded: 4,
          chunksProcessed: 4,
          pagesProcessed: 1,
          invalidated: 0,
          failures: 0,
          lastCursor: null,
          done: false,
          aborted: false,
          remaining: 10,
          blocked: 0,
          complete: false,
          budgetExhausted: new BudgetExhausted('budget hit', { reason: 'cost', spent: 0.75, cap: 0.75 }),
        };
      },
    });
    const queue = new MinionQueue(engine);
    const worker = new MinionWorker(engine, { pollInterval: 25 });
    worker.register('embed-backfill', handler);
    const running = worker.start();
    let finalStatus: string | undefined;
    try {
      for (let i = 0; i < 400; i++) {
        const j = await queue.getJob(jobId);
        if (j?.status === 'completed' || j?.status === 'failed' || j?.status === 'dead') { finalStatus = j.status; break; }
        await new Promise(r => setTimeout(r, 25));
      }
    } finally {
      await worker.stop();
      await running;
    }

    expect(finalStatus).toBe('completed');
    const [row] = await engine.executeRaw<{ status: string; result: any; progress: any }>(
      'SELECT status, result, progress FROM minion_jobs WHERE id = $1',
      [jobId],
    );
    expect(row.status).toBe('completed');
    expect(row.result.status).toBe('budget_exhausted');
    expect(row.result.embedded).toBe(4);
    expect(row.result.spentUsd).toBeGreaterThan(0.7);
    expect(row.progress.stall).toBeUndefined();
    expect(row.progress.spend_attempts[0].settled).toBe(true);
    expect(row.progress.spend_attempts[0].outcome).toBe('budget_exhausted');
  });

  test('G3-7: retries deduct prior job spend from jobCap/persistedCap across 24h boundary and preserve explicit 0 reservedBudgetUsd', async () => {
    const engine = getEngine();
    const now = Date.now();
    const olderThan24h = new Date(now - 26 * HOUR).toISOString();

    // Job with prior settled $6 spend from 26h ago (outside 24h daily window, but still same job!)
    const [jobRow] = await engine.executeRaw<{ id: number }>(
      `INSERT INTO minion_jobs (name, status, attempts_started, attempts_made, submission_authority, claim_generation, data, progress, created_at, updated_at)
       VALUES ('embed-backfill', 'waiting', 1, 1, '{"kind":"trusted_local"}'::jsonb, 0, $1::text::jsonb, $2::text::jsonb, $3::timestamptz, now())
       RETURNING id`,
      [
        JSON.stringify({ sourceId: SOURCE, maxCostUsd: 10.0, reservedBudgetUsd: 10.0 }),
        JSON.stringify({
          spentUsd: 6.0,
          spend_attempts: [
            {
              attempt: 1,
              execution_id: 'old-attempt-1',
              started_at: olderThan24h,
              updated_at: olderThan24h,
              charged_at: olderThan24h,
              settled_at: olderThan24h,
              spent_usd: 6.0,
              reserved_usd: 10.0,
              settled: true,
              outcome: 'failed',
            },
          ],
        }),
        olderThan24h,
      ],
    );
    await engine.executeRaw("UPDATE minion_jobs SET status = 'active', claim_generation = 1 WHERE id = $1", [jobRow.id]);

    const attempt2 = await beginBackfillAttempt(
      engine,
      { id: jobRow.id, attempts_made: 1, data: { sourceId: SOURCE, maxCostUsd: 10.0, reservedBudgetUsd: 10.0 }, updateProgress: async () => {} } as any,
      SOURCE,
      10.0,
      25.0,
      10.0,
    );
    // Daily window has $25 headroom, but this job already spent $6 -> remaining job cap is $4!
    expect(attempt2.capUsd).toBeCloseTo(4.0, 4);

    // Explicit 0 reservedBudgetUsd on a waiting job must reserve $0, not fall back to $10 default
    await resetSourceState();
    await engine.executeRaw(
      `INSERT INTO minion_jobs (name, status, submission_authority, claim_generation, data, created_at, updated_at)
       VALUES ('embed-backfill', 'waiting', '{"kind":"trusted_local"}'::jsonb, 0, $1::text::jsonb, now(), now())`,
      [JSON.stringify({ sourceId: SOURCE, maxCostUsd: 0, reservedBudgetUsd: 0 })],
    );
    const ledger = await readEmbedBackfill24hLedger(engine, SOURCE, { nowMs: Date.now(), defaultJobCapUsd: 10.0 });
    expect(ledger.reservedUsd).toBe(0);
    expect(ledger.totalAccountedUsd).toBe(0);
  });

  test('G3-8: retrying a legacy live row without spend_attempts preserves progress.spentUsd in ledger and carryover', async () => {
    const engine = getEngine();
    const recent = new Date(Date.now() - 15 * MIN).toISOString();
    const [legacyRow] = await engine.executeRaw<{ id: number }>(
      `INSERT INTO minion_jobs (name, status, attempts_started, attempts_made, submission_authority, claim_generation, data, progress, created_at, started_at, updated_at)
       VALUES ('embed-backfill', 'waiting', 1, 1, '{"kind":"trusted_local"}'::jsonb, 0, $1::text::jsonb, $2::text::jsonb, $3::timestamptz, $3::timestamptz, $3::timestamptz)
       RETURNING id`,
      [
        JSON.stringify({ sourceId: SOURCE, maxCostUsd: 10.0 }),
        JSON.stringify({ spentUsd: 6.0 }),
        recent,
      ],
    );
    await engine.executeRaw("UPDATE minion_jobs SET status = 'active', claim_generation = 1, updated_at = $2::timestamptz WHERE id = $1", [legacyRow.id, recent]);

    const retry = await beginBackfillAttempt(
      engine,
      { id: legacyRow.id, attempts_made: 1, data: { sourceId: SOURCE, maxCostUsd: 10.0 }, updateProgress: async () => {} } as any,
      SOURCE,
      10.0,
      8.0,
      10.0,
    );
    // Daily cap is $8 and legacy row already spent $6 -> daily headroom is $2, remaining job cap is $4 -> min($4, $2) = $2
    expect(retry.capUsd).toBeCloseTo(2.0, 4);

    const [updated] = await engine.executeRaw<{ progress: any }>('SELECT progress FROM minion_jobs WHERE id = $1', [legacyRow.id]);
    expect(updated.progress.spend_attempts).toHaveLength(2);
    expect(updated.progress.spend_attempts[0]).toMatchObject({
      execution_id: 'legacy-carryover',
      spent_usd: 6.0,
      settled: true,
      outcome: 'legacy_carryover',
    });
    expect(updated.progress.spend_attempts[1].reserved_usd).toBeCloseTo(2.0, 4);
  });

  test('G3-9 (R51 Blocker 3): interrupted hold expires 24h after interruption/finished_at, not earlier progress save', async () => {
    const engine = getEngine();
    const now = Date.now();
    // Last progress save was 24h05m ago (outside 24h), but worker died / job was cancelled 23h50m ago (INSIDE 24h!)
    const savedBeforeCutoff = new Date(now - (24 * HOUR + 5 * MIN)).toISOString();
    const interruptedInsideWindow = new Date(now - (23 * HOUR + 50 * MIN)).toISOString();

    await engine.executeRaw(
      `INSERT INTO minion_jobs (name, status, submission_authority, claim_generation, data, progress, created_at, started_at, finished_at, updated_at)
       VALUES ('embed-backfill', 'cancelled', '{"kind":"trusted_local"}'::jsonb, 0, $1::text::jsonb, $2::text::jsonb, $3::timestamptz, $3::timestamptz, $4::timestamptz, $4::timestamptz)`,
      [
        JSON.stringify({ sourceId: SOURCE, maxCostUsd: 2.0, reservedBudgetUsd: 2.0 }),
        JSON.stringify({
          spentUsd: 0.25,
          spend_attempts: [
            {
              attempt: 1,
              execution_id: 'interrupted-hold-exec',
              started_at: savedBeforeCutoff,
              updated_at: savedBeforeCutoff,
              charged_at: savedBeforeCutoff,
              spent_usd: 0.25,
              reserved_usd: 2.0,
              settled: false,
            },
          ],
        }),
        savedBeforeCutoff,
        interruptedInsideWindow,
      ],
    );

    const ledger = await readEmbedBackfill24hLedger(engine, SOURCE, { nowMs: now, defaultJobCapUsd: 10.0 });
    // The $0.25 settled before 24h aged out, but the $1.75 unknown hold MUST remain until interruptedInsideWindow + 24h!
    expect(ledger.unknownCostUsd).toBeCloseTo(1.75, 4);
    expect(ledger.unknownCostJobs).toBe(1);
    expect(ledger.totalAccountedUsd).toBeCloseTo(1.75, 4);
  });

  test('G3-10 (R51 Blocker 4): beginBackfillAttempt enforces live claim token under real Postgres reclaim/cancel race', async () => {
    const engine = getEngine();
    const queue = new MinionQueue(engine);
    const submitted = await submitEmbedBackfill(engine, SOURCE, { reason: 'claim-fence-race', cooldownMinOverride: 0 });
    expect(submitted.status).toBe('submitted');
    const jobId = (submitted as { jobId: number }).jobId;

    // Claim the job as Worker A (lock_token = token-A)
    await engine.executeRaw(
      "UPDATE minion_jobs SET status = 'active', claim_generation = 1, lock_token = 'token-A', lock_until = now() + interval '5 minutes' WHERE id = $1",
      [jobId],
    );
    const [claimedRow] = await engine.executeRaw<any>('SELECT * FROM minion_jobs WHERE id = $1', [jobId]);
    const workerACtx = buildJobContext(
      engine,
      queue,
      { ...claimedRow, timeout_at: null },
      'token-A',
      new AbortController().signal,
      new AbortController().signal,
    );

    // Simulate reclaim by Worker B (lock_token advances to token-B, claim_generation = 2) before Worker A enters beginBackfillAttempt
    await engine.executeRaw(
      "UPDATE minion_jobs SET status = 'active', claim_generation = 2, lock_token = 'token-B', progress = $2::text::jsonb WHERE id = $1",
      [jobId, JSON.stringify({ spend_attempts: [{ attempt: 2, execution_id: 'worker-b-exec', started_at: new Date().toISOString(), updated_at: new Date().toISOString(), charged_at: new Date().toISOString(), spent_usd: 0, reserved_usd: 5, settled: false }] })],
    );

    // Worker A with stale token-A MUST be refused admission and MUST NOT overwrite Worker B's progress!
    await expect(beginBackfillAttempt(engine, workerACtx, SOURCE, 10.0, 25.0, 10.0)).rejects.toThrow(/claim|active/i);
    const [afterRow] = await engine.executeRaw<{ progress: any }>('SELECT progress FROM minion_jobs WHERE id = $1', [jobId]);
    expect(afterRow.progress.spend_attempts).toHaveLength(1);
    expect(afterRow.progress.spend_attempts[0].execution_id).toBe('worker-b-exec');

    // Also test cancelled job (non-active): Worker B with its old token MUST be refused admission once cancelled!
    await engine.executeRaw("UPDATE minion_jobs SET status = 'cancelled', finished_at = now() WHERE id = $1", [jobId]);
    const workerBCtx = buildJobContext(
      engine,
      queue,
      { ...claimedRow, timeout_at: null },
      'token-B',
      new AbortController().signal,
      new AbortController().signal,
    );
    await expect(beginBackfillAttempt(engine, workerBCtx, SOURCE, 10.0, 25.0, 10.0)).rejects.toThrow(/claim|active/i);
  });

  test('a spend-authorized handler cannot book an attempt after another worker reclaims the job', async () => {
    const engine = getEngine();
    const queue = new MinionQueue(engine);
    const spendAuthorization = jobSpendAuthorization({ consented_effects: ['paid'], cap_usd: 5, cap_source: 'user', via: 'max_usd' },
      { command: 'jobs submit embed-backfill' });
    await queue.add('embed-backfill', { sourceId: SOURCE }, {}, { spendAuthorization });
    const first = await claim(queue, 'first');
    await engine.executeRaw("UPDATE minion_jobs SET lock_until = now() - interval '1 hour' WHERE id = $1", [first.job.id]);
    await queue.handleStalled(0);
    const second = await claim(queue, 'second');
    expect(second.job.id).toBe(first.job.id);
    await beginBackfillAttempt(engine, second.ctx, SOURCE, 2, 25, 10);
    const before = await queue.getJob(first.job.id);
    await expect(runWithJobSpend(engine, first.job, first.ctx, async ctx => {
      expect(ctx.spend?.record.group_id).toBe(spendAuthorization.group_id);
      return beginBackfillAttempt(engine, ctx, SOURCE, 2, 25, 10);
    })).rejects.toThrow(/claim|active/i);
    expect((await queue.getJob(first.job.id))?.progress).toEqual(before?.progress);
  });

  for (const removal of ['removeJob', 'remove_on_complete', 'remove_on_fail', 'prune']) {
    test(`${removal} preserves charges and interrupted holds until their 24h expiry`, async () => {
      const engine = getEngine();
      const { queue, id, attempt } = await startBackfill({
        remove_on_complete: removal === 'remove_on_complete', remove_on_fail: removal === 'remove_on_fail',
      });
      const clean = removal === 'remove_on_complete' || removal === 'removeJob';
      await attempt.save(0.2);
      await attempt.save(0.75, {}, clean ? 'success' : undefined);
      if (clean) await queue.completeJob(id, 'first', { spentUsd: 0.75 });
      else if (removal === 'prune') await queue.cancelJob(id);
      else await queue.failJob(id, 'first', 'interrupted', 'dead');
      if (removal === 'removeJob') expect(await queue.removeJob(id)).toBe(true);
      if (removal === 'prune') expect(await queue.prune({ olderThan: new Date(Date.now() + MIN) })).toBe(1);
      expect(await queue.getJob(id)).toBeNull();
      const now = Date.now();
      const retained = await ledger(now + 23 * HOUR);
      expect(retained.settled24hUsd).toBeCloseTo(0.75, 6);
      expect(retained.unknownCostUsd).toBeCloseTo(clean ? 0 : 1.25, 6);
      expect(retained.reservedUsd).toBe(0);
      expect((await ledger(now + 24 * HOUR + MIN)).totalAccountedUsd).toBe(0);
      const rows = await engine.executeRaw<{ provider: string; status: string; actual: number; job_id: number | null; client_id: string | null }>(
        `SELECT provider, status, actual_cents::float AS actual, job_id, client_id FROM mcp_spend_reservations
         WHERE budget_key = $1 ORDER BY provider, actual_cents`, [budgetKey]);
      expect(rows).toEqual([
        { provider: 'embed-backfill:charge', status: 'settled', actual: 20, job_id: null, client_id: null },
        { provider: 'embed-backfill:charge', status: 'settled', actual: 55, job_id: null, client_id: null },
        { provider: 'embed-backfill:hold', status: clean ? 'settled' : 'expired', actual: 75, job_id: null, client_id: null },
      ]);
    });
  }

  for (const legacy of [true, false]) {
    test(`retry and reclaim do not revive a 25h-old interrupted ${legacy ? 'legacy' : 'durable'} hold`, async () => {
      const engine = getEngine();
      const { queue, id } = await startBackfill();
      const old = new Date(Date.now() - 25 * HOUR).toISOString();
      await engine.executeRaw(
        `UPDATE minion_jobs SET status = 'dead', finished_at = $2, updated_at = $2, lock_token = NULL,
          progress = jsonb_set(progress, '{spend_attempts,0,updated_at}', to_jsonb($2::timestamptz)) WHERE id = $1`, [id, old]);
      if (legacy) await engine.executeRaw('DELETE FROM mcp_spend_reservations WHERE budget_key = $1', [budgetKey]);
      else await engine.executeRaw(`UPDATE mcp_spend_reservations SET created_at = $2::timestamptz,
        expires_at = $2::timestamptz + interval '24 hours' WHERE budget_key = $1`, [budgetKey, old]);
      expect((await queue.retryJob(id))?.status).toBe('waiting');
      const { ctx } = await claim(queue, 'retry');
      const next = await beginBackfillAttempt(engine, ctx, SOURCE, 4, 3, 10);
      await next.save(0, {}, 'success');
      await queue.completeJob(id, 'retry');
      expect((await ledger()).totalAccountedUsd).toBe(0);
      expect(next.capUsd).toBe(2);
      const [row] = await engine.executeRaw<{ at: string }>(
        `SELECT progress #>> '{spend_attempts,0,interrupted_at}' AS at FROM minion_jobs WHERE id = $1`, [id]);
      expect(new Date(row.at).getTime()).toBe(Date.parse(old));
    });
  }

  test('deleting a progress-only interrupted job preserves only unexpired amounts at their original times', async () => {
    const engine = getEngine();
    const { queue, id, attempt } = await startBackfill();
    await attempt.save(0.5);
    await engine.executeRaw('DELETE FROM mcp_spend_reservations WHERE budget_key = $1', [budgetKey]);
    const now = Date.now();
    const charged = new Date(now - 22 * HOUR).toISOString();
    const interrupted = new Date(now - 20 * HOUR).toISOString();
    await engine.executeRaw(
      `UPDATE minion_jobs SET status = 'dead', finished_at = $2, lock_token = NULL,
       progress = jsonb_set(progress, '{spend_attempts,0,charges,0,at}', to_jsonb($3::text)) WHERE id = $1`,
      [id, interrupted, charged]);
    expect(await queue.removeJob(id)).toBe(true);
    expect(await ledger(now)).toMatchObject({ settled24hUsd: 0.5, unknownCostUsd: 1.5, totalAccountedUsd: 2 });
    expect((await ledger(now + 2 * HOUR)).totalAccountedUsd).toBe(1.5);
    expect((await ledger(now + 4 * HOUR)).totalAccountedUsd).toBe(0);
  });

  test('a deleted job’s durable charge constrains competing submissions across a bucket boundary', async () => {
    const engine = getEngine();
    const { queue, id, attempt } = await startBackfill();
    await attempt.save(1.99, {}, 'success');
    await queue.completeJob(id, 'first');
    await queue.removeJob(id);
    await engine.setConfig('embed.backfill_max_usd_per_source_24h', '2');
    const boundary = Math.ceil(Date.now() / (5 * MIN)) * 5 * MIN;
    const other = new PostgresEngine();
    await other.connect({ database_url: process.env.DATABASE_URL! });
    try {
      const results = await Promise.all([engine, other].map((db, i) => submitEmbedBackfill(db, SOURCE, {
        reason: 'durable-race', cooldownMinOverride: 0, nowMs: boundary + (i ? 1 : -1),
      })));
      expect(results.filter(r => r.status === 'submitted')).toHaveLength(1);
      expect((await ledger(boundary + 1)).reservedUsd).toBeCloseTo(0.01, 6);
    } finally {
      await other.disconnect();
    }
  });

  for (const branch of ['ordinary', 'co-runner'] as const) {
    test(`stalled ${branch} reclaim anchors newly interrupted hold to reclaim time, blocking competing reservations in (progress+24h, reclaim+24h) after retry and cleanup`, async () => {
      const engine = getEngine();
      const queue = new MinionQueue(engine);
      const workerToken = branch === 'co-runner' ? 'co-worker:claim-1' : 'solo-worker:claim-1';
      await queue.add('embed-backfill', { sourceId: SOURCE, maxCostUsd: 2 }, { max_stalled: 3 });
      const { job, ctx } = await claim(queue, workerToken);
      let siblingId: number | null = null;
      try {
        if (branch === 'co-runner') {
          const sibling = await queue.add('sync', { sourceId: SOURCE });
          siblingId = sibling.id;
          const claimedSibling = await queue.claim('co-worker:claim-2', 60_000, 'default', ['sync']);
          expect(claimedSibling?.id).toBe(siblingId);
        }

        const attempt = await beginBackfillAttempt(engine, ctx, SOURCE, 2, 25, 10);
        await attempt.save(0.4);

        // Simulate 2h between last saved progress (before possible unreported provider spend) and reclaim.
        const progressMs = Date.now() - 2 * HOUR;
        const progressIso = new Date(progressMs).toISOString();
        await engine.executeRaw(
          `UPDATE minion_jobs
              SET created_at = $2::timestamptz,
                  started_at = $2::timestamptz,
                  updated_at = $2::timestamptz,
                  lock_until = now() - interval '1 hour',
                  progress = jsonb_set(
                    jsonb_set(
                      jsonb_set(
                        jsonb_set(progress, '{spend_attempts,0,started_at}', to_jsonb($2::text)),
                        '{spend_attempts,0,updated_at}', to_jsonb($2::text)
                      ),
                      '{spend_attempts,0,charged_at}', to_jsonb($2::text)
                    ),
                    '{spend_attempts,0,charges,0,at}', to_jsonb($2::text)
                  )
            WHERE id = $1`,
          [job.id, progressIso],
        );
        await engine.executeRaw(
          `UPDATE mcp_spend_reservations
              SET created_at = $2::timestamptz,
                  settled_at = CASE WHEN settled_at IS NOT NULL THEN $2::timestamptz ELSE NULL END,
                  expires_at = $2::timestamptz + interval '24 hours'
            WHERE budget_key = $1`,
          [budgetKey, progressIso],
        );
        if (siblingId !== null) {
          await engine.executeRaw("UPDATE minion_jobs SET lock_until = now() - interval '1 hour' WHERE id = $1", [siblingId]);
        }

        const stalled = await queue.handleStalled(0);
        const reclaimed = stalled.requeued.find(j => j.id === job.id);
        expect(reclaimed).toBeDefined();
        expect(stalled.dead.find(j => j.id === job.id)).toBeUndefined();
        expect(reclaimed!.finished_at).toBeNull();
        if (branch === 'co-runner') {
          expect(reclaimed!.stalled_counter).toBe(0);
          expect(reclaimed!.error_text).toContain('worker_stalled_with_co_runners: co-worker');
        } else {
          expect(reclaimed!.stalled_counter).toBe(1);
        }

        const reclaimMs = reclaimed!.updated_at.getTime();
        expect(reclaimMs).toBeGreaterThan(progressMs + HOUR);

        // Verify interrupted_at & durable hold expiry anchored to reclaim transition, not earlier progress save.
        const [afterReclaim] = await engine.executeRaw<{ at: string | null }>(
          `SELECT progress #>> '{spend_attempts,0,interrupted_at}' AS at FROM minion_jobs WHERE id = $1`,
          [job.id],
        );
        expect(afterReclaim.at).not.toBeNull();
        expect(Math.abs(Date.parse(afterReclaim.at!) - reclaimMs)).toBeLessThan(1000);

        // Retry completes cleanly with $0 spend, then job row is cleaned up.
        const retried = await claim(queue, 'retry-worker:claim-2');
        expect(retried.job.id).toBe(job.id);
        const retryAttempt = await beginBackfillAttempt(engine, retried.ctx, SOURCE, 2, 25, 10);
        await retryAttempt.save(0, {}, 'success');
        await queue.completeJob(job.id, 'retry-worker:claim-2', { spentUsd: 0 });
        expect(await queue.removeJob(job.id)).toBe(true);
        expect(await queue.getJob(job.id)).toBeNull();

        // Controlled clock inside the gap (progress + 24h < gapNow < reclaim + 24h):
        // the $0.40 charge from progressMs has aged out, but the $1.60 unknown hold MUST block competing reservations.
        await engine.setConfig('embed.backfill_max_usd_per_source_24h', '1.50');
        await engine.setConfig('embed.backfill_max_usd', '5.00');
        const gapNow = progressMs + 24 * HOUR + 30 * MIN;
        expect(gapNow).toBeLessThan(reclaimMs + 24 * HOUR - 30 * MIN);

        const gapLedger = await ledger(gapNow);
        expect(gapLedger.settled24hUsd).toBe(0);
        expect(gapLedger.unknownCostUsd).toBeCloseTo(1.6, 4);
        expect(gapLedger.unknownCostJobs).toBe(1);

        const blocked = await submitEmbedBackfill(engine, SOURCE, {
          reason: `competing-in-gap-${branch}`,
          cooldownMinOverride: 0,
          nowMs: gapNow,
        });
        expect(blocked.status).toBe('spend_capped');

        // After reclaim + 24h, the hold expires cleanly and a new reservation is admitted.
        const afterWindow = reclaimMs + 24 * HOUR + MIN;
        expect((await ledger(afterWindow)).totalAccountedUsd).toBe(0);
        const admitted = await submitEmbedBackfill(engine, SOURCE, {
          reason: `competing-after-window-${branch}`,
          cooldownMinOverride: 0,
          nowMs: afterWindow,
        });
        expect(admitted.status).toBe('submitted');
      } finally {
        if (siblingId !== null) {
          await engine.executeRaw('DELETE FROM minion_jobs WHERE id = $1', [siblingId]);
        }
      }
    });
  }

  test('previously interrupted holds retain their original expiry across subsequent cancel, retry, and cleanup transitions', async () => {
    const engine = getEngine();
    const { queue, id, attempt } = await startBackfill();
    await attempt.save(0.4);
    await engine.executeRaw("UPDATE minion_jobs SET lock_until = now() - interval '1 hour' WHERE id = $1", [id]);
    const stalled = await queue.handleStalled(0);
    expect(stalled.requeued.map(j => j.id)).toContain(id);

    // Backdate the already-recorded first interruption and its frozen durable hold to 4h ago.
    const firstInterruptMs = Date.now() - 4 * HOUR;
    const firstInterruptIso = new Date(firstInterruptMs).toISOString();
    await engine.executeRaw(
      `UPDATE minion_jobs
          SET progress = jsonb_set(progress, '{spend_attempts,0,interrupted_at}', to_jsonb($2::text))
        WHERE id = $1`,
      [id, firstInterruptIso],
    );
    await engine.executeRaw(
      `UPDATE mcp_spend_reservations
          SET expires_at = $2::timestamptz + interval '24 hours'
        WHERE budget_key = $1 AND provider = 'embed-backfill:hold'`,
      [budgetKey, firstInterruptIso],
    );

    // Trigger subsequent transitions NOW (4h later): cancelJob -> removeJob.
    // Must preserve original firstInterruptMs expiry and never extend to now() + 24h!
    const cancelled = await queue.cancelJob(id);
    expect(cancelled?.status).toBe('cancelled');
    const [afterCancel] = await engine.executeRaw<{ at: string; finished_at: Date }>(
      `SELECT progress #>> '{spend_attempts,0,interrupted_at}' AS at, finished_at FROM minion_jobs WHERE id = $1`,
      [id],
    );
    expect(Date.parse(afterCancel.at)).toBe(firstInterruptMs);
    expect(afterCancel.finished_at.getTime()).toBeGreaterThan(firstInterruptMs + 3 * HOUR);

    expect(await queue.removeJob(id)).toBe(true);
    const [holdRow] = await engine.executeRaw<{ status: string; expires_at: Date }>(
      `SELECT status, expires_at FROM mcp_spend_reservations WHERE budget_key = $1 AND provider = 'embed-backfill:hold'`,
      [budgetKey],
    );
    expect(holdRow.status).toBe('expired');
    expect(holdRow.expires_at.getTime()).toBe(firstInterruptMs + 24 * HOUR);

    await engine.setConfig('embed.backfill_max_usd_per_source_24h', '1.50');
    await engine.setConfig('embed.backfill_max_usd', '5.00');
    // Still blocked 5m before original expiry:
    expect((await ledger(firstInterruptMs + 24 * HOUR - 5 * MIN)).unknownCostUsd).toBeCloseTo(1.6, 4);
    expect((await submitEmbedBackfill(engine, SOURCE, {
      reason: 'before-original-expiry',
      cooldownMinOverride: 0,
      nowMs: firstInterruptMs + 24 * HOUR - 5 * MIN,
    })).status).toBe('spend_capped');

    // Expired 5m after original expiry (nearly 4h BEFORE cancel+24h!):
    const afterOriginal = firstInterruptMs + 24 * HOUR + 5 * MIN;
    expect(afterOriginal).toBeLessThan(afterCancel.finished_at.getTime() + 24 * HOUR - 3 * HOUR);
    expect((await ledger(afterOriginal)).unknownCostUsd).toBe(0);
    expect((await submitEmbedBackfill(engine, SOURCE, {
      reason: 'after-original-expiry',
      cooldownMinOverride: 0,
      nowMs: afterOriginal,
    })).status).toBe('submitted');

    // Also verify dead -> retryJob -> cancelJob -> removeJob preserves original interrupted expiry.
    await resetSourceState();
    const deadCase = await startBackfill();
    await deadCase.attempt.save(0.4);
    await deadCase.queue.failJob(deadCase.id, 'first', 'fatal', 'dead');
    const deadInterruptMs = Date.now() - 4 * HOUR;
    const deadInterruptIso = new Date(deadInterruptMs).toISOString();
    await engine.executeRaw(
      `UPDATE minion_jobs
          SET finished_at = $2::timestamptz,
              updated_at = $2::timestamptz,
              progress = jsonb_set(progress, '{spend_attempts,0,interrupted_at}', to_jsonb($2::text))
        WHERE id = $1`,
      [deadCase.id, deadInterruptIso],
    );
    await engine.executeRaw(
      `UPDATE mcp_spend_reservations
          SET expires_at = $2::timestamptz + interval '24 hours'
        WHERE budget_key = $1 AND provider = 'embed-backfill:hold'`,
      [budgetKey, deadInterruptIso],
    );
    expect((await deadCase.queue.retryJob(deadCase.id))?.status).toBe('waiting');
    expect((await deadCase.queue.cancelJob(deadCase.id))?.status).toBe('cancelled');
    expect(await deadCase.queue.removeJob(deadCase.id)).toBe(true);
    const [deadHold] = await engine.executeRaw<{ status: string; expires_at: Date }>(
      `SELECT status, expires_at FROM mcp_spend_reservations WHERE budget_key = $1 AND provider = 'embed-backfill:hold'`,
      [budgetKey],
    );
    expect(deadHold.status).toBe('expired');
    expect(deadHold.expires_at.getTime()).toBe(deadInterruptMs + 24 * HOUR);
  });
});
