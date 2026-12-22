/**
 * #13159 part 1: what an embed-backfill attempt leaves behind when its worker goes away.
 *
 * Since #11489 an attempt reserved the whole per-job cap ($10) and an attempt that never settled counted as fully
 * spent, so the next worker ran the same job under a $0 cap, embedded nothing and completed it, and three restarts used
 * up the source's $25 daily cap, also with a local model that costs nothing. An attempt now holds what its sent calls
 * can cost, written before each call goes out.
 *
 * The real queue, handler and drain on PGLite, and on Postgres with DATABASE_URL. A worker goes away while the fake
 * provider holds its call open; nothing it does afterwards is awaited until the test ends.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { __setEmbedTransportForTests, configureGateway, embed, resetGateway, withBudgetTracker } from '../src/core/ai/gateway.ts';
import { BudgetTracker } from '../src/core/budget/budget-tracker.ts';
import { beginBackfillAttempt, readEmbedBackfill24hLedger } from '../src/core/embed-backfill-spend.ts';
import { submitEmbedBackfill } from '../src/core/embed-backfill-submit.ts';
import { makeEmbedBackfillHandler } from '../src/core/minions/handlers/embed-backfill.ts';
import { buildJobContext } from '../src/core/minions/job-context.ts';
import { MinionQueue } from '../src/core/minions/queue.ts';
import { releaseShutdownClaim } from '../src/core/minions/worker-shutdown.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';

const PRICED = 'openai:text-embedding-3-large'; // $0.13 per million tokens
const FREE = 'ollama:nomic-embed-text';
const UNPRICED = 'openai:example-embed-without-a-price';
const PAGES = 4;
/** A first run on fresh pages also probes the embedder once before it seals their projections. */
const CALLS = PAGES + 1;
const TOKENS_PER_CALL = 40;
const CALL_USD = TOKENS_PER_CALL * 0.13 / 1_000_000;
const HOUR = 3_600_000;

for (const kind of testBackends()) describe(`embed-backfill after its worker went away (${kind})`, () => {
  let engine: BrainEngine, queue: MinionQueue, close: (() => Promise<void>) | undefined;
  let claims = 0, sources = 0;
  let calls = 0;
  /** Runs inside each provider call; a pending promise keeps the call in flight. */
  let duringCall: (nth: number) => Promise<void> | void = () => {};
  const goneWorkers: Array<{ unblock: () => void; done: Promise<unknown> }> = [];

  beforeAll(async () => {
    if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); }
    queue = new MinionQueue(engine);
  }, 180_000);
  beforeEach(() => { calls = 0; duringCall = () => {}; useModel(PRICED); });
  afterEach(async () => {
    for (const worker of goneWorkers.splice(0)) { worker.unblock(); await worker.done; }
    await engine.executeRaw(`DELETE FROM minion_jobs WHERE name = 'embed-backfill'`);
    await engine.executeRaw(`DELETE FROM config WHERE key LIKE 'embed.backfill%'`);
  });
  afterAll(async () => {
    __setEmbedTransportForTests(null);
    resetGateway();
    if (close) await close(); else await engine.disconnect();
  });

  function useModel(model: string) {
    configureGateway({ embedding_model: model, embedding_dimensions: 1536, env: { OPENAI_API_KEY: 'example-not-a-key' } });
    __setEmbedTransportForTests((async (args: { values: string[] }) => {
      await duringCall(++calls);
      return { embeddings: args.values.map(() => Array.from({ length: 1536 }, (_, i) => (i === 0 ? 1 : 0))), usage: { tokens: TOKENS_PER_CALL } };
    }) as never);
  }

  async function staleSource(): Promise<string> {
    const id = `restart-example-${++sources}`;
    await engine.executeRaw(`INSERT INTO sources (id, name, config) VALUES ($1, $1, '{}'::jsonb)`, [id]);
    for (let i = 0; i < PAGES; i++) {
      const text = `Example note ${i} about the planning meeting of ${id}.`;
      await engine.putPage(`notes/example-${i}`, { type: 'note', title: `Example ${i}`, compiled_truth: text, timeline: '' } as never, { sourceId: id });
      await engine.upsertChunks(`notes/example-${i}`, [{ chunk_index: 0, chunk_text: text, chunk_source: 'compiled_truth' }] as never, { sourceId: id });
    }
    return id;
  }
  const missingVectors = async (source: string) => Number((await engine.executeRaw<{ n: string }>(
    'SELECT count(*) AS n FROM content_chunks c JOIN pages p ON p.id = c.page_id WHERE p.source_id = $1 AND c.embedding IS NULL', [source]))[0]!.n);
  const ledger = (source: string, nowMs = Date.now()) => readEmbedBackfill24hLedger(engine, source, { nowMs, defaultJobCapUsd: 10 });

  /** The row submitEmbedBackfill writes under the default caps, one page per batch. */
  const submit = (sourceId: string, capUsd = 10) => queue.add('embed-backfill', { sourceId, batchSize: 1, maxCostUsd: capUsd, reservedBudgetUsd: capUsd }, {},
    { allowProtectedSubmit: true, allowPgliteInlineWorker: true });

  async function claim() {
    const token = `worker-${++claims}`;
    const job = await queue.claim(token, 60_000, 'default', ['embed-backfill']);
    if (!job) throw new Error('expected a waiting embed-backfill');
    const signal = new AbortController().signal;
    return { job, token, ctx: buildJobContext(engine, queue, job, token, signal, signal) };
  }
  async function runNextWorker() {
    const { job, token, ctx } = await claim();
    const result = await makeEmbedBackfillHandler(engine)(ctx);
    await queue.completeJob(job.id, token, result as never);
    return { job, result };
  }

  /** A worker claims the job and goes away while its provider call number `onCall` is in flight. */
  async function workerGoesAway(how: 'restart' | 'crash', onCall = 3): Promise<number> {
    const { job, token, ctx } = await claim();
    const inFlight = Promise.withResolvers<void>();
    const unblock = Promise.withResolvers<void>();
    const first = calls;
    duringCall = async nth => {
      if (nth - first < onCall) return;
      inFlight.resolve();
      await unblock.promise;
      throw new Error('the worker is gone');
    };
    const done = makeEmbedBackfillHandler(engine)(ctx).catch(() => null);
    goneWorkers.push({ unblock: unblock.resolve, done });
    await inFlight.promise;
    duringCall = () => {};
    if (how === 'restart') expect(await releaseShutdownClaim(engine, job.id, token)).toBe(true);
    else {
      await engine.executeRaw(`UPDATE minion_jobs SET lock_until = now() - interval '1 hour' WHERE id = $1`, [job.id]);
      expect((await queue.handleStalled(0)).requeued.map(j => j.id)).toContain(job.id);
    }
    // A dead process refreshes neither its source lock nor its page lease.
    await engine.executeRaw(`DELETE FROM gbrain_cycle_locks WHERE id LIKE 'gbrain-embed-backfill:%' OR id LIKE 'embed-page:%'`);
    return job.id;
  }

  for (const how of ['restart', 'crash'] as const) for (const model of [PRICED, FREE]) {
    test(`${how}, ${model}: the next worker embeds the rest`, async () => {
      useModel(model);
      const source = await staleSource();
      await submit(source);
      const id = await workerGoesAway(how);
      const { job, result } = await runNextWorker();
      expect(job.id).toBe(id);
      expect(result).toMatchObject({ status: 'success', embedded: PAGES - 1 });
      expect(await missingVectors(source)).toBe(0);
      const after = await ledger(source);
      expect(after.settled24hUsd).toBeCloseTo(model === FREE ? 0 : CALLS * CALL_USD, 9);
      expect(after.reservedUsd).toBe(0);
    }, 60_000);
  }

  test('three stops in a day hold the calls that were in flight, not three job caps', async () => {
    for (const model of [FREE, PRICED]) {
      useModel(model);
      const source = await staleSource();
      for (let round = 0; round < 3; round++) {
        await submit(source);
        await queue.cancelJob(await workerGoesAway('restart', 1));
      }
      const { totalAccountedUsd, unknownCostUsd, unknownCostJobs, settled24hUsd } = await ledger(source);
      expect(settled24hUsd).toBe(0);
      if (model === FREE) expect(totalAccountedUsd).toBe(0);
      else {
        expect(unknownCostJobs).toBe(3);
        expect(unknownCostUsd).toBeGreaterThanOrEqual(3 * CALL_USD);
        expect(unknownCostUsd).toBeLessThan(0.35);
      }
      if (kind === 'postgres') {
        expect((await submitEmbedBackfill(engine, source, { reason: 'test', cooldownMinOverride: 0 })).status).toBe('submitted');
      }
    }
  }, 60_000);

  test('the hold covers every call before the provider sees it', async () => {
    const source = await staleSource();
    const { id } = await submit(source);
    const covered: number[] = [];
    let finished = 0;
    duringCall = async () => {
      const [row] = await engine.executeRaw<{ usd: number }>(
        `SELECT (estimated_cents / 100)::float AS usd FROM mcp_spend_reservations
          WHERE model = 'job:' || $1::bigint AND provider = 'embed-backfill:hold' AND status = 'pending'`, [id]);
      covered.push(row!.usd - ++finished * CALL_USD);
    };
    await runNextWorker();
    expect(covered).toHaveLength(CALLS);
    expect(Math.min(...covered)).toBeGreaterThanOrEqual(0);
  }, 60_000);

  describe('real caps', () => {
    /** An attempt that recorded `spentUsd` and then stopped. */
    async function stoppedAfterSpending(source: string, spentUsd: number) {
      await submit(source);
      const { job, token, ctx } = await claim();
      const attempt = await beginBackfillAttempt(engine, ctx, source, 10, 25, 10, { embeddingRateUsd: 0.13 });
      await attempt.save(spentUsd);
      expect(await releaseShutdownClaim(engine, job.id, token)).toBe(true);
    }

    test('recorded spend counts against the job cap after a restart', async () => {
      const source = await staleSource();
      await stoppedAfterSpending(source, 6);
      const { ctx } = await claim();
      const next = await beginBackfillAttempt(engine, ctx, source, 10, 25, 10, { embeddingRateUsd: 0.13 });
      expect(next.capUsd!).toBeLessThanOrEqual(4);
      expect(next.capUsd!).toBeGreaterThan(3.8);
    });

    test('a job that spent its whole cap embeds nothing more', async () => {
      const source = await staleSource();
      await stoppedAfterSpending(source, 10);
      const { result } = await runNextWorker();
      expect(result).toMatchObject({ status: 'budget_exhausted', embedded: 0 });
      expect(calls).toBe(0);
    });

    test('a cap that runs out during the drain stops it', async () => {
      const source = await staleSource();
      await submit(source, 0.00002);
      const { result } = await runNextWorker();
      expect(result.status).toBe('budget_exhausted');
      expect(calls).toBeGreaterThan(0);
      expect(calls).toBeLessThan(CALLS);
      expect((await ledger(source)).totalAccountedUsd).toBeLessThanOrEqual(0.00002);
    });

    test('a spent daily cap stops a priced model and not a free one', async () => {
      const source = await staleSource();
      await engine.setConfig('embed.backfill_max_usd_per_source_24h', '6');
      await stoppedAfterSpending(source, 6);
      const { result } = await runNextWorker();
      expect(result).toMatchObject({ status: 'budget_exhausted', embedded: 0, budgetCapUsd: 0 });
      if (kind === 'postgres') {
        expect((await submitEmbedBackfill(engine, source, { reason: 'test', cooldownMinOverride: 0 })).status).toBe('spend_capped');
      }

      useModel(FREE);
      if (kind === 'postgres') {
        expect((await submitEmbedBackfill(engine, source, { reason: 'test', cooldownMinOverride: 0 })).status).toBe('submitted');
      } else await submit(source, 0);
      expect((await runNextWorker()).result).toMatchObject({ status: 'success', embedded: PAGES, spentUsd: 0 });
      expect(await missingVectors(source)).toBe(0);
    }, 60_000);

    test('an interrupted hold still expires 24 hours after the stop', async () => {
      const source = await staleSource();
      await submit(source);
      await queue.cancelJob(await workerGoesAway('restart', 1));
      expect((await ledger(source, Date.now() + 23 * HOUR)).unknownCostUsd).toBeGreaterThan(0);
      expect((await ledger(source, Date.now() + 25 * HOUR)).unknownCostUsd).toBe(0);
    }, 60_000);

    test('a worker that lost its claim cannot raise its hold', async () => {
      const source = await staleSource();
      await submit(source);
      const { job, token, ctx } = await claim();
      const gone = await beginBackfillAttempt(engine, ctx, source, 10, 25, 10, { embeddingRateUsd: 0.13 });
      await gone.raiseHold(1);
      await releaseShutdownClaim(engine, job.id, token);
      const { ctx: nextCtx } = await claim();
      const next = await beginBackfillAttempt(engine, nextCtx, source, 10, 25, 10, { embeddingRateUsd: 0.13 });
      await gone.raiseHold(1.05); // within what the hold already covers
      await expect(gone.raiseHold(5)).rejects.toThrow(/no longer claimed/);
      expect(next.capUsd!).toBeCloseTo(10 - 1.1, 6);
    });

    test('a model without a known price keeps the whole cap held, since its calls may bill', async () => {
      useModel(UNPRICED);
      const source = await staleSource();
      await submit(source);
      await queue.cancelJob(await workerGoesAway('restart', 1));
      expect((await ledger(source)).unknownCostUsd).toBeCloseTo(10, 6);
    }, 60_000);

    test('an attempt without a cap keeps the default hold, since its calls reserve an estimate', async () => {
      await engine.setConfig('embed.backfill_max_usd', 'off');
      await engine.setConfig('embed.backfill_max_usd_per_source_24h', 'off');
      const source = await staleSource();
      await submit(source);
      await queue.cancelJob(await workerGoesAway('restart', 1));
      expect((await ledger(source)).unknownCostUsd).toBeGreaterThanOrEqual(10);
    }, 60_000);

    /** An attempt whose next `failures` hold writes fail. */
    async function attemptWithFailingHolds(source: string, failures: number) {
      const { job, token, ctx } = await claim();
      const flaky = new Proxy(engine, { get(target, key) {
        const value = Reflect.get(target, key);
        if (key !== 'executeRaw') return typeof value === 'function' ? value.bind(target) : value;
        return (sql: string, params?: unknown[]) => sql.includes('GREATEST(estimated_cents') && failures-- > 0
          ? Promise.reject(new Error('connection lost')) : target.executeRaw(sql, params);
      } });
      return { job, token, attempt: await beginBackfillAttempt(flaky, ctx, source, 10, 25, 10, { embeddingRateUsd: 0.13 }) };
    }

    test('a hold that was never written does not count against the next worker', async () => {
      const source = await staleSource();
      await submit(source);
      const { job, token, attempt } = await attemptWithFailingHolds(source, 1);
      await expect(attempt.raiseHold(1)).rejects.toThrow('connection lost');
      await attempt.save(0);
      await releaseShutdownClaim(engine, job.id, token);
      const { ctx } = await claim();
      expect((await beginBackfillAttempt(engine, ctx, source, 10, 25, 10, { embeddingRateUsd: 0.13 })).capUsd).toBe(10);
    });

    test('a smaller hold written after a failed one never lowers what the next worker counts', async () => {
      const source = await staleSource();
      await submit(source);
      const { job, token, ctx } = await claim();
      const writes: Array<PromiseWithResolvers<void>> = [];
      const slow = new Proxy(engine, { get(target, key) {
        const value = Reflect.get(target, key);
        if (key !== 'executeRaw') return typeof value === 'function' ? value.bind(target) : value;
        return async (sql: string, params?: unknown[]) => {
          if (sql.includes('GREATEST(estimated_cents') && writes.length < 2) {
            const gate = Promise.withResolvers<void>();
            writes.push(gate);
            await gate.promise;
          }
          return target.executeRaw(sql, params);
        };
      } });
      const attempt = await beginBackfillAttempt(slow, ctx, source, 10, 25, 10, { embeddingRateUsd: 0.13 });
      const write = async (nth: number) => { while (writes.length <= nth) await Bun.sleep(1); return writes[nth]!; };
      const failing = attempt.raiseHold(1);
      const larger = attempt.raiseHold(1.5);
      (await write(0)).reject(new Error('connection lost'));
      await expect(failing).rejects.toThrow('connection lost');
      const smaller = attempt.raiseHold(0.6);
      (await write(1)).resolve();
      await larger;
      await smaller;
      await releaseShutdownClaim(engine, job.id, token);
      const { ctx: nextCtx } = await claim();
      expect((await beginBackfillAttempt(engine, nextCtx, source, 10, 25, 10, { embeddingRateUsd: 0.13 })).capUsd!).toBeCloseTo(10 - 1.6, 6);
    });

    for (const kind of ['hold', 'progress'] as const) {
      test(`a ${kind} write whose reply was lost, landing after a larger hold, never lowers what the next worker counts`, async () => {
        const source = await staleSource();
        await submit(source);
        const { job, token, ctx } = await claim();
        let lost: [string, unknown[] | undefined] | undefined;
        const flaky = new Proxy(engine, { get(target, key) {
          const value = Reflect.get(target, key);
          if (key !== 'executeRaw') return typeof value === 'function' ? value.bind(target) : value;
          return async (sql: string, params?: unknown[]) => {
            if (!lost && sql.includes(kind === 'hold' ? 'GREATEST(estimated_cents' : `'embed-backfill:charge'`)) {
              lost = [sql, structuredClone(params)];
              throw new Error('connection lost');
            }
            return target.executeRaw(sql, params);
          };
        } });
        const attempt = await beginBackfillAttempt(flaky, ctx, source, 10, 25, 10, { embeddingRateUsd: 0.13 });
        await expect(kind === 'hold' ? attempt.raiseHold(0.6) : attempt.save(0)).rejects.toThrow('connection lost');
        await attempt.raiseHold(1.5);
        await engine.executeRaw(...lost!);
        await releaseShutdownClaim(engine, job.id, token);
        const { ctx: nextCtx } = await claim();
        expect((await beginBackfillAttempt(engine, nextCtx, source, 10, 25, 10, { embeddingRateUsd: 0.13 })).capUsd!).toBeCloseTo(10 - 1.6, 6);
      });
    }

    test('a worker whose source lock went to another job cannot spend beside it', async () => {
      const source = await staleSource();
      const dailyCap = CALL_USD * 3;
      await engine.setConfig('embed.backfill_max_usd_per_source_24h', String(dailyCap));
      await submit(source);
      const slow = await claim();
      const reached = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
      let paused = false;
      const delayed = new Proxy(engine, { get(target, key) {
        const value = Reflect.get(target, key);
        if (key !== 'executeRaw') return typeof value === 'function' ? value.bind(target) : value;
        return async (sql: string, params?: unknown[]) => {
          if (!paused && sql.includes('GREATEST(estimated_cents')) { paused = true; reached.resolve(); await resume.promise; }
          return target.executeRaw(sql, params);
        };
      } });
      const stopped = makeEmbedBackfillHandler(delayed)(slow.ctx).catch(() => null);
      goneWorkers.push({ unblock: resume.resolve, done: stopped });
      await reached.promise;
      await engine.executeRaw(`DELETE FROM gbrain_cycle_locks WHERE id LIKE 'gbrain-embed-backfill:%' OR id LIKE 'embed-page:%'`);
      await submit(source);
      await runNextWorker();
      const sent = calls;
      expect(sent).toBeGreaterThan(0);
      resume.resolve();
      await stopped;
      expect(calls).toBe(sent);
      expect((await ledger(source)).settled24hUsd).toBeLessThanOrEqual(dailyCap);
    }, 60_000);

    test('a hold that cannot be written stops the call, and a later write recovers', async () => {
      const source = await staleSource();
      await submit(source);
      const { attempt } = await attemptWithFailingHolds(source, 1);
      const tracker = new BudgetTracker({ label: 'example', maxCostUsd: 0.002, beforeDispatch: attempt.raiseHold });
      const send = () => withBudgetTracker(tracker, () => embed(['example']));
      await expect(send()).rejects.toThrow('connection lost');
      expect(calls).toBe(0);
      expect(tracker.hasRoomFor({ modelId: PRICED, kind: 'embed', estimatedInputTokens: 15_000, maxOutputTokens: 0 })).toBe(true);
      await send();
      expect(calls).toBe(1);

      await attempt.raiseHold(1);
      expect((await engine.executeRaw<{ usd: number }>(`SELECT (estimated_cents / 100)::float AS usd FROM mcp_spend_reservations
        WHERE budget_key = $1 AND status = 'pending'`, [`embed-backfill:${source}`]))[0]!.usd).toBeCloseTo(1.1, 6);
    });
  });
});
