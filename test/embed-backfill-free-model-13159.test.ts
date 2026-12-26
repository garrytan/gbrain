/**
 * #13159: a spend cap never holds back or stops an embedding model that costs nothing.
 *
 * An embed-backfill attempt that never settled counts as if it had spent its whole $10 job cap. A restarted job then ran
 * under a $0 cap and embedded nothing, and three restarts used up the source's $25 daily cap, also with a local model.
 *
 * The real queue, handler and drain on PGLite, and on Postgres with DATABASE_URL. A worker goes away while the fake
 * provider holds its call open; nothing it does afterwards is awaited until the test ends.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { __setEmbedTransportForTests, configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import { submitEmbedBackfill } from '../src/core/embed-backfill-submit.ts';
import { makeEmbedBackfillHandler } from '../src/core/minions/handlers/embed-backfill.ts';
import { buildJobContext } from '../src/core/minions/job-context.ts';
import { MinionQueue } from '../src/core/minions/queue.ts';
import { releaseShutdownClaim } from '../src/core/minions/worker-shutdown.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';

const PRICED = 'openai:text-embedding-3-large';
const FREE = 'ollama:nomic-embed-text';
const PAGES = 4;

for (const kind of testBackends()) describe(`embed-backfill with a free model (${kind})`, () => {
  let engine: BrainEngine, queue: MinionQueue, close: (() => Promise<void>) | undefined;
  let claims = 0, sources = 0, calls = 0;
  /** Runs inside each provider call; a pending promise keeps the call in flight. */
  let duringCall: () => Promise<void> | void = () => {};
  const goneWorkers: Array<{ unblock: () => void; done: Promise<unknown> }> = [];

  beforeAll(async () => {
    if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); }
    queue = new MinionQueue(engine);
  }, 180_000);
  beforeEach(() => { calls = 0; duringCall = () => {}; useModel(FREE); });
  afterEach(async () => {
    for (const worker of goneWorkers.splice(0)) { worker.unblock(); await worker.done; }
    await engine.executeRaw(`DELETE FROM minion_jobs WHERE name = 'embed-backfill'`);
  });
  afterAll(async () => {
    __setEmbedTransportForTests(null);
    resetGateway();
    if (close) await close(); else await engine.disconnect();
  });

  function useModel(model: string) {
    configureGateway({ embedding_model: model, embedding_dimensions: 1536, env: { OPENAI_API_KEY: 'example-not-a-key' } });
    __setEmbedTransportForTests((async (args: { values: string[] }) => {
      calls++;
      await duringCall();
      return { embeddings: args.values.map(() => Array.from({ length: 1536 }, (_, i) => (i === 0 ? 1 : 0))), usage: { tokens: 40 } };
    }) as never);
  }

  async function staleSource(): Promise<string> {
    const id = `free-example-${++sources}`;
    await engine.executeRaw(`INSERT INTO sources (id, name, config) VALUES ($1, $1, '{}'::jsonb)`, [id]);
    for (let i = 0; i < PAGES; i++) {
      const text = `Example note ${i} about the planning meeting of ${id}.`;
      await engine.putPage(`notes/example-${i}`, { type: 'note', title: `Example ${i}`, compiled_truth: text, timeline: '' } as never, { sourceId: id });
      await engine.upsertChunks(`notes/example-${i}`, [{ chunk_index: 0, chunk_text: text, chunk_source: 'compiled_truth' }] as never, { sourceId: id });
    }
    return id;
  }
  /** The row submitEmbedBackfill writes under the default caps. */
  const enqueue = (sourceId: string) => queue.add('embed-backfill', { sourceId, batchSize: 1, maxCostUsd: 10, reservedBudgetUsd: 10 }, {},
    { allowProtectedSubmit: true, allowPgliteInlineWorker: true });
  const submit = (sourceId: string) => submitEmbedBackfill(engine, sourceId, { reason: 'test', cooldownMinOverride: 0 });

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
    return result;
  }
  /** A worker claims the job and is restarted while its first provider call is in flight. */
  async function restartWorker(): Promise<number> {
    const { job, token, ctx } = await claim();
    const inFlight = Promise.withResolvers<void>(), unblock = Promise.withResolvers<void>();
    duringCall = async () => { inFlight.resolve(); await unblock.promise; throw new Error('the worker is gone'); };
    goneWorkers.push({ unblock: unblock.resolve, done: makeEmbedBackfillHandler(engine)(ctx).catch(() => null) });
    await inFlight.promise;
    duringCall = () => {};
    expect(await releaseShutdownClaim(engine, job.id, token)).toBe(true);
    // A dead process refreshes neither its source lock nor its page lease.
    await engine.executeRaw(`DELETE FROM gbrain_cycle_locks WHERE id LIKE 'gbrain-embed-backfill:%' OR id LIKE 'embed-page:%'`);
    return job.id;
  }

  test('the worker after a restart embeds the pages', async () => {
    await enqueue(await staleSource());
    await restartWorker();
    expect(await runNextWorker()).toMatchObject({ status: 'success', embedded: PAGES, spentUsd: 0 });
  }, 60_000);

  test('three restarts in a day stop a priced model and not a free one', async () => {
    const source = await staleSource();
    for (let round = 0; round < 3; round++) {
      await enqueue(source);
      await queue.cancelJob(await restartWorker());
    }
    calls = 0;
    useModel(PRICED);
    if (kind === 'postgres') expect((await submit(source)).status).toBe('spend_capped');
    await enqueue(source);
    expect(await runNextWorker()).toMatchObject({ status: 'budget_exhausted', embedded: 0 });
    expect(calls).toBe(0);

    useModel(FREE);
    if (kind === 'postgres') expect((await submit(source)).status).toBe('submitted');
    else await enqueue(source);
    expect(await runNextWorker()).toMatchObject({ status: 'success', embedded: PAGES, spentUsd: 0 });
  }, 60_000);
});
