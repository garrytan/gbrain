/**
 * BrainEngine parity — the stale-fact backfill (`gbrain embed --stale --facts`, core/embed-facts.ts).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: on every engine arm (PGLite always; Postgres with DATABASE_URL; the Rust arm with GBRAIN_TEST_RUST_ARM=1)
 *    the preview counts the same stale facts, an approved run embeds the same facts with the same result, a fact
 *    that changes while its batch is out at the provider is not overwritten, and the facts embedding column reads
 *    the same shape.
 *  - Regression: the backfill ran its census, batch read, source checks, config lock and vector install through
 *    `executeRaw`, which the Rust engine refuses, so `gbrain embed --stale --facts` failed on a Rust brain with
 *    `engine_capability_missing` (member executeRaw, capability raw_sql), even as a dry run.
 *  - Why existing coverage misses it: the backfill's tests (fact-embedding-oversized-7211, embedding-recovery) run
 *    on PGLite and Postgres only, and the parity cases could not call the raw statements.
 *  - Seam: the embedding provider is the gateway's test transport (`__setEmbedTransportForTests`), which returns
 *    vectors of halfvec-exact values. The race case changes a fact from inside that transport, between the batch
 *    read and the install, with `setConsolidatedFactValidUntil` (a future close keeps the fact eligible).
 */
import { afterEach, describe, expect } from 'bun:test';
import { createSource, parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import type { BrainEngine, NewFact } from '../../src/core/engine.ts';
import { __setEmbedTransportForTests, configureGateway, resetGateway } from '../../src/core/ai/gateway.ts';
import { embedStaleFacts, type EmbedFactsResult } from '../../src/core/embed-facts.ts';
import { readFactsEmbeddingDim } from '../../src/core/embedding-dim-check.ts';

const { parityTest } = parityArms(testBackends());

const MODEL = 'openai:text-embedding-3-small';
const DIMS = 1536;
let calls: string[][] = [];
let during: (() => Promise<void>) | null = null;

/** The model and width `gbrain init` records, and a provider that answers each text with a vector of exact halves. */
async function configure(engine: BrainEngine): Promise<void> {
  await engine.setConfig('embedding_model', MODEL);
  await engine.setConfig('embedding_dimensions', String(DIMS));
  configureGateway({ embedding_model: MODEL, embedding_dimensions: DIMS, env: { OPENAI_API_KEY: 'test-key' } });
  calls = [];
  during = null;
  __setEmbedTransportForTests((async ({ values }: { values: string[] }) => {
    calls.push([...values]);
    if (during) { const run = during; during = null; await run(); }
    return { values, usage: { tokens: values.length }, warnings: [],
      embeddings: values.map((value) => Array.from({ length: DIMS }, (_, i) => (i === value.length % DIMS ? 0.5 : 0.25))) };
  }) as never);
}

afterEach(() => {
  __setEmbedTransportForTests(null);
  resetGateway();
});

async function fact(engine: BrainEngine, text: string, extra: Partial<NewFact> = {}, sourceId = 'default'): Promise<number> {
  return (await engine.insertFact({ fact: text, source: 'chat', ...extra }, { source_id: sourceId })).id;
}

/** The result without the run's cost, which only the pricing table decides. */
function observed(result: EmbedFactsResult) {
  const { cost_usd: _cost, ...rest } = result;
  return rest;
}

const stale = (engine: BrainEngine, sourceId = 'default') =>
  engine.countStaleFactEmbeddings({ model: MODEL, dims: DIMS, sourceId });

describe('engine parity: stale-fact backfill', () => {
  parityTest('readFactsEmbeddingDim reads the facts vector column as halfvec at the configured width', { methods: ['readFactsEmbeddingColumn'] }, async (engine) => {
    await configure(engine);
    const shape = await readFactsEmbeddingDim(engine);
    expect(shape).toEqual({ exists: true, dims: DIMS, columnType: 'halfvec' });
    return shape;
  });

  parityTest('the preview counts the stale facts of one source and embeds nothing', {
    methods: ['readSourceIncarnationArchived', 'readStaleFactEmbeddingCensus', 'listOversizedStaleFacts'],
  }, async (engine, backend) => {
    await configure(engine);
    await createSource(engine, backend, 'other');
    const current = Array.from({ length: DIMS }, (_, i) => (i === 'embedded'.length ? 0.5 : 0.25));
    await fact(engine, 'embedded', { embedding: new Float32Array(current), embedding_model: MODEL });
    await fact(engine, 'no vector yet');
    await fact(engine, 'another model', { embedding: new Float32Array(current), embedding_model: 'model-b' });
    await fact(engine, 'other source', {}, 'other');
    const preview = await embedStaleFacts(engine, { sourceId: 'default', maxFacts: 1 });
    expect(preview).toMatchObject({ dryRun: true, total_stale: 2, would_embed: 1, remaining: 2, stopped: 'preview' });
    expect(calls).toEqual([]);
    return { preview: observed(preview), stale: await stale(engine), other: await stale(engine, 'other') };
  });

  parityTest('an approved run embeds every stale fact in id order, in batches, and leaves none stale', {
    methods: ['readStaleFactEmbeddingCensus', 'listStaleFactEmbeddingBatch', 'installFactEmbeddings', 'readFactsEmbeddingColumn', 'lockSourceShared'],
  }, async (engine) => {
    await configure(engine);
    for (const text of ['first fact', 'second, longer fact', 'third', 'fourth fact here']) await fact(engine, text);
    const run = await embedStaleFacts(engine, { sourceId: 'default', yes: true, maxCostUsd: 1, batchSize: 3 });
    expect(run).toMatchObject({ dryRun: false, total_stale: 4, attempted: 4, embedded: 4, failures: 0, remaining: 0, stopped: 'complete' });
    expect(calls).toEqual([['first fact', 'second, longer fact', 'third'], ['fourth fact here']]);
    const again = await embedStaleFacts(engine, { sourceId: 'default', yes: true, maxCostUsd: 1 });
    expect(again).toMatchObject({ total_stale: 0, attempted: 0, embedded: 0, stopped: 'complete' });
    return { run: observed(run), again: observed(again), calls, stale: await stale(engine) };
  });

  parityTest('a fact that changes while its batch is at the provider keeps its row; the run stops failed', {
    methods: ['listStaleFactEmbeddingBatch', 'installFactEmbeddings', 'setConsolidatedFactValidUntil'],
  }, async (engine) => {
    await configure(engine);
    const first = await fact(engine, 'stays the same');
    const moved = await fact(engine, 'changes during the call');
    const successor = await fact(engine, 'its successor', { valid_from: new Date('2099-01-01T00:00:00Z'), embedding: new Float32Array(DIMS).fill(0.25), embedding_model: MODEL });
    during = () => engine.setConsolidatedFactValidUntil(successor, moved);
    const run = await embedStaleFacts(engine, { sourceId: 'default', yes: true, maxCostUsd: 1 });
    expect(run).toMatchObject({ total_stale: 2, attempted: 2, embedded: 1, failures: 1, stopped: 'failed', remaining: 1 });
    expect(run.failure_samples).toEqual(['Fact state changed during embedding; changed rows were not overwritten. Rerun the scoped preview.']);
    const retry = await embedStaleFacts(engine, { sourceId: 'default', yes: true, maxCostUsd: 1 });
    expect(retry).toMatchObject({ total_stale: 1, embedded: 1, remaining: 0, stopped: 'complete' });
    return { first: first > 0, run: observed(run), retry: observed(retry), stale: await stale(engine) };
  });

  parityTest('the backfill refuses an unknown source and a model the database does not record', {
    methods: ['readSourceIncarnationArchived'],
  }, async (engine) => {
    await configure(engine);
    await fact(engine, 'pending');
    await engine.setConfig('embedding_model', 'model-b');
    const drift = await embedStaleFacts(engine, { sourceId: 'default', yes: true, maxCostUsd: 1 }).then(() => null, (e: Error) => e.message);
    expect(drift).toBe('Embedding configuration differs from the database; finish the reviewed model migration first');
    const unknown = await embedStaleFacts(engine, { sourceId: 'no-such-source' }).then(() => null, (e: Error) => e.message);
    expect(unknown).toBe('Fact backfill requires an active registered source');
    expect(calls).toEqual([]);
    return { drift, unknown, stale: (await engine.countStaleFactEmbeddings({ model: 'model-b', dims: DIMS, sourceId: 'default' })).count };
  });

  parityTest('the members count, page and install stale facts under their version and configuration guards', {
    methods: ['readStaleFactEmbeddingCensus', 'listStaleFactEmbeddingBatch', 'installFactEmbeddings'],
  }, async (engine) => {
    await configure(engine);
    const ids: string[] = [];
    for (const text of ['one', 'two', 'three']) ids.push(String(await fact(engine, text)));
    const scan = { sourceId: 'default', model: MODEL, dims: DIMS };
    const census = await engine.readStaleFactEmbeddingCensus(scan);
    expect(census).toEqual({ count: 3, lastId: ids[2] });
    const page = await engine.listStaleFactEmbeddingBatch({ ...scan, afterId: ids[0], lastId: census.lastId, limit: 1 });
    expect(page.map(r => [r.id, r.fact])).toEqual([[ids[1], 'two']]);
    const [row] = await engine.listStaleFactEmbeddingBatch({ ...scan, afterId: '0', lastId: census.lastId, limit: 1 });
    const embedding = `[${Array.from({ length: DIMS }, () => 0.25).join(',')}]`;
    const install = (expect: { model: string; dims: string }, version: string) => engine.transaction(tx =>
      tx.installFactEmbeddings({ ...scan, columnType: 'halfvec', expect, rows: [{ id: row.id, version, embedding }] }));
    const current = { model: MODEL, dims: String(DIMS) };
    const drifted = await install({ model: 'model-b', dims: String(DIMS) }, row.version);
    const outdated = await install(current, `${row.version}-old`);
    const installed = await install(current, row.version);
    const repeated = await install(current, row.version);
    expect([drifted, outdated, installed, repeated]).toEqual([
      { status: 'config_changed' }, { status: 'installed', installed: 0 },
      { status: 'installed', installed: 1 }, { status: 'installed', installed: 0 },
    ]);
    const after = await engine.readStaleFactEmbeddingCensus(scan);
    expect(after).toEqual({ count: 2, lastId: ids[2] });
    // Fact ids come from each engine's own sequence, so the result records counts and texts, not ids.
    return { census: census.count, page: page.map(r => r.fact), drifted, outdated, installed, repeated, after: after.count };
  });
});
