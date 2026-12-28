/**
 * Parity for the stale-fact embedding scan (`gbrain embed --stale --facts`) when a withdrawal
 * names a fact that already exists.
 *
 * Each case seeds a withdrawn fact and an unwithdrawn control, then reads the census and one batch.
 * The SQL (src/core/facts/embedding-stale-members.ts) counts only the control in the census, and its
 * batch returns every stale candidate in the window with `not_withdrawn` set per row, so the withdrawn
 * fact comes back flagged `not_withdrawn: false` and the caller (embed-facts.ts) drops it.
 *
 * The facts exist before the withdrawal, so a passing result cannot be explained by insertFact's
 * withdrawal write guard expiring the fact on insertion; each case asserts both facts stay active.
 */
import { expect } from 'bun:test';
import { __setEmbedTransportForTests, configureGateway, resetGateway } from '../../src/core/ai/gateway.ts';
import { embedStaleFacts } from '../../src/core/embed-facts.ts';
import { readFactsEmbeddingDim } from '../../src/core/embedding-dim-check.ts';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import type { BrainEngine } from '../../src/core/engine.ts';

const { parityTest } = parityArms(testBackends());
const ENTITY = 'people/seeded-withdrawal';
const WITHDRAWN = 'Alpha\u0085Beta.';
const CONTROL = 'Unwithdrawn control fact';
const E2E_MODEL = 'openai:text-embedding-3-small';
const WITHDRAWN_AT = '2026-03-04T05:06:07.000Z';

async function seedFacts(e: BrainEngine) {
  await e.setConfig('embedding_model', 'm1');
  await e.setConfig('embedding_dimensions', '2');
  const withdrawn = await e.insertFact({ fact: WITHDRAWN, entity_slug: ENTITY, visibility: 'private', source: 'chat' }, { source_id: 'default' });
  const control = await e.insertFact({ fact: CONTROL, entity_slug: ENTITY, visibility: 'private', source: 'chat' }, { source_id: 'default' });
  return { withdrawn: String(withdrawn.id), control: String(control.id) };
}

/**
 * The census and the batch, comparable across arms. Normalized (each named): fact ids -> 'withdrawn' /
 * 'control' (per-arm sequence ids; Postgres sequences keep counting across resets); `version` -> its
 * type (an opaque token, compared only within
 * one engine). Every other field stays raw.
 */
async function scan(e: BrainEngine, ids: { withdrawn: string; control: string }) {
  const label = (id: string) => (id === ids.withdrawn ? 'withdrawn' : id === ids.control ? 'control' : `other:${id}`);
  const rows = await e.listFactsByEntity('default', ENTITY, { activeOnly: false });
  expect(rows.find((row) => String(row.id) === ids.withdrawn)?.expired_at).toBeNull();
  expect(rows.find((row) => String(row.id) === ids.control)?.expired_at).toBeNull();
  const query = { sourceId: 'default', model: 'm1', dims: 2, afterId: '0', lastId: ids.control, limit: 10 };
  const census = await e.readStaleFactEmbeddingCensus(query);
  const batch = await e.listStaleFactEmbeddingBatch(query);
  return {
    census: { count: census.count, lastId: label(census.lastId) },
    batch: batch.map((row) => ({ id: label(row.id), fact: row.fact, version: typeof row.version, not_withdrawn: row.not_withdrawn })),
  };
}

parityTest('a withdrawal recorded after the fact keeps it out of the stale-embedding census and flags it in the batch beside an eligible control', { methods: ['readStaleFactEmbeddingCensus', 'listStaleFactEmbeddingBatch', 'insertFactWithdrawal'] }, async (e) => {
  const ids = await seedFacts(e);
  expect(await e.insertFactWithdrawal('default', 'private', WITHDRAWN, '*', WITHDRAWN_AT)).toBe(true);
  return scan(e, ids);
});

/**
 * The census and the batch beside a withdrawn fact and a control, with both facts asserted still active (the
 * withdrawal is recorded after the facts exist, so the insert guard did not expire them). Normalized as scan().
 */
async function scanPair(e: BrainEngine, ids: { withdrawn: string; control: string }) {
  const label = (id: string) => (id === ids.withdrawn ? 'withdrawn' : id === ids.control ? 'control' : `other:${id}`);
  const rows = await e.readFactPreimages('default', [Number(ids.withdrawn), Number(ids.control)]);
  expect(rows.map((row) => row.expired_at)).toEqual([null, null]);
  const last = String(Math.max(Number(ids.withdrawn), Number(ids.control)));
  const query = { sourceId: 'default', model: 'm1', dims: 2, afterId: '0', lastId: last, limit: 10 };
  const census = await e.readStaleFactEmbeddingCensus(query);
  const batch = await e.listStaleFactEmbeddingBatch(query);
  return {
    census: { count: census.count, lastId: label(census.lastId) },
    batch: batch.map((row) => ({ id: label(row.id), fact: row.fact, version: typeof row.version, not_withdrawn: row.not_withdrawn })),
  };
}

// Forget's one rule (withdrawalCoversRowSql) on the scope page: the scope page's own withdrawal covers a fact on it.
parityTest('a scope-page withdrawal keeps a scope-page fact out of the stale-embedding census and flags it in the batch beside an eligible control', { methods: ['readStaleFactEmbeddingCensus', 'listStaleFactEmbeddingBatch', 'insertFactWithdrawal', 'insertFacts', 'readFactPreimages'] }, async (e) => {
  await e.setConfig('embedding_model', 'm1');
  await e.setConfig('embedding_dimensions', '2');
  const { ids } = await e.insertFacts([
    { fact: 'Scope page withdrawn fact', source: 'chat', visibility: 'private', row_num: 1, source_markdown_slug: 'memory/scope' },
    { fact: 'Scope page control fact', source: 'chat', visibility: 'private', row_num: 2, source_markdown_slug: 'memory/scope' },
  ], { source_id: 'default' });
  expect(await e.insertFactWithdrawal('default', 'private', 'Scope page withdrawn fact', 'memory/scope', WITHDRAWN_AT)).toBe(true);
  const out = await scanPair(e, { withdrawn: String(ids[0]), control: String(ids[1]) });
  expect(out).toEqual({
    census: { count: 1, lastId: 'control' },
    batch: [
      { id: 'withdrawn', fact: 'Scope page withdrawn fact', version: 'string', not_withdrawn: false },
      { id: 'control', fact: 'Scope page control fact', version: 'string', not_withdrawn: true },
    ],
  });
  return out;
});

// Forget's one rule on an unbacked name key (an entity with no `/` and no page): a withdrawal under any subject but
// an owned memory page covers the fact, and a member page's withdrawal does not.
parityTest('an unbacked-name withdrawal under another subject keeps the fact out of the stale-embedding census, and a member-page withdrawal does not', { methods: ['readStaleFactEmbeddingCensus', 'listStaleFactEmbeddingBatch', 'insertFactWithdrawal', 'readFactPreimages'] }, async (e) => {
  await e.setConfig('embedding_model', 'm1');
  await e.setConfig('embedding_dimensions', '2');
  const withdrawn = await e.insertFact({ fact: 'Unbacked name withdrawn fact', entity_slug: 'bob-example', visibility: 'private', source: 'chat' }, { source_id: 'default' });
  const control = await e.insertFact({ fact: 'Unbacked name control fact', entity_slug: 'bob-example', visibility: 'private', source: 'chat' }, { source_id: 'default' });
  expect(await e.insertFactWithdrawal('default', 'private', 'Unbacked name withdrawn fact', 'people/carol-example', WITHDRAWN_AT)).toBe(true);
  expect(await e.insertFactWithdrawal('default', 'private', 'Unbacked name control fact', 'memory/members/alice-example', WITHDRAWN_AT)).toBe(true);
  const out = await scanPair(e, { withdrawn: String(withdrawn.id), control: String(control.id) });
  expect(out).toEqual({
    census: { count: 1, lastId: 'control' },
    batch: [
      { id: 'withdrawn', fact: 'Unbacked name withdrawn fact', version: 'string', not_withdrawn: false },
      { id: 'control', fact: 'Unbacked name control fact', version: 'string', not_withdrawn: true },
    ],
  });
  return out;
});

/**
 * The real caller, end to end (gbrain embed --stale --facts): embedStaleFacts on each arm with a stubbed provider, a
 * withdrawn fact and two eligible stale controls. The eligible facts embed, the withdrawn one is skipped (never sent to
 * the provider, still stale), and the batch installs through ONE installFactEmbeddings call, so the install's config
 * and source checks run once per batch, not once per fact (p3 outside-voice #6).
 */
parityTest('embedStaleFacts embeds the eligible stale facts in one install call and skips a withdrawn one', { methods: ['readStaleFactEmbeddingCensus', 'listStaleFactEmbeddingBatch', 'installFactEmbeddings', 'insertFactWithdrawal'] }, async (e) => {
  const dims = (await readFactsEmbeddingDim(e)).dims!;
  configureGateway({ embedding_model: E2E_MODEL, embedding_dimensions: dims, env: { OPENAI_API_KEY: 'test-key' } });
  const sent: string[] = [];
  __setEmbedTransportForTests((async ({ values }: { values: string[] }) => {
    sent.push(...values);
    return { values, usage: { tokens: values.length }, warnings: [], embeddings: values.map(() => Array(dims).fill(0.25)) };
  }) as never);
  const installs: number[] = [];
  // The caller's engine, with each transaction's installFactEmbeddings counted (every other member passes through).
  const counted = (target: BrainEngine, inTx: boolean): BrainEngine => new Proxy(target, { get: (t, k) => {
    const v = Reflect.get(t, k, t);
    if (inTx && k === 'installFactEmbeddings') return (q: { rows: unknown[] }) => { installs.push(q.rows.length); return (v as (q: unknown) => Promise<unknown>).call(t, q); };
    if (k === 'transaction') return (fn: (tx: BrainEngine) => Promise<unknown>, o?: unknown) => (v as (f: unknown, o?: unknown) => Promise<unknown>).call(t, (tx: BrainEngine) => fn(counted(tx, true)), o);
    return typeof v === 'function' ? v.bind(t) : v;
  } });
  try {
    await e.setConfig('embedding_model', E2E_MODEL);
    await e.setConfig('embedding_dimensions', String(dims));
    await e.insertFact({ fact: WITHDRAWN, entity_slug: ENTITY, visibility: 'private', source: 'chat' }, { source_id: 'default' });
    await e.insertFact({ fact: CONTROL, entity_slug: ENTITY, visibility: 'private', source: 'chat' }, { source_id: 'default' });
    await e.insertFact({ fact: `${CONTROL} two`, entity_slug: ENTITY, visibility: 'private', source: 'chat' }, { source_id: 'default' });
    expect(await e.insertFactWithdrawal('default', 'private', WITHDRAWN, '*', WITHDRAWN_AT)).toBe(true);
    const result = await embedStaleFacts(counted(e, false), { sourceId: 'default', yes: true, maxCostUsd: 1 });
    expect(result.attempted).toBeGreaterThan(0);
    expect(result.embedded).toBeGreaterThan(0);
    expect(installs).toEqual([2]);
    expect(sent).not.toContain(WITHDRAWN); // the withdrawn fact never reaches the provider
    expect(sent).toHaveLength(2);
    const again = await embedStaleFacts(e, { sourceId: 'default', yes: true, maxCostUsd: 1 });
    return {
      first: { attempted: result.attempted, embedded: result.embedded, failures: result.failures, remaining: result.remaining, stopped: result.stopped },
      sent: [...sent].sort(), installCalls: installs,
      again: { attempted: again.attempted, embedded: again.embedded, total_stale: again.total_stale },
    };
  } finally {
    __setEmbedTransportForTests(null);
    resetGateway();
  }
});

