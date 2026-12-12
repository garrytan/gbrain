/**
 * Parity for the stale-fact embedding scan (`gbrain embed --stale --facts`) when a withdrawal
 * names a fact that already exists.
 *
 * Both cases seed a withdrawn fact and an unwithdrawn control, then read the census and one batch.
 * Master's SQL (src/core/facts/embedding-stale-members.ts) counts only the control in the census,
 * and its batch returns every stale candidate in the window with `not_withdrawn` set per row, so the
 * withdrawn fact comes back flagged `not_withdrawn: false` and the caller (embed-facts.ts) drops it.
 *
 *  - The first case records the withdrawal through `insertFactWithdrawal` on every arm, so each
 *    engine hashes the claim with its own fingerprint.
 *  - The second case is the shadow-seed regression for the native Own-33 predicate: the Rust arm
 *    binds an en_US seed fingerprint context and imports the withdrawal row with the en_US hash
 *    literal, so the Rust scan must match on the configured current-and-legacy fingerprint forms
 *    and not substitute its own fold. The SQL arms record the same claim with insertFactWithdrawal.
 *
 * The facts exist before the withdrawal, so a passing result cannot be explained by insertFact's
 * withdrawal write guard expiring the fact on insertion; each case asserts both facts stay active.
 */
import { expect } from 'bun:test';
import { __setEmbedTransportForTests, configureGateway, resetGateway } from '../../src/core/ai/gateway.ts';
import { embedStaleFacts } from '../../src/core/embed-facts.ts';
import { readFactsEmbeddingDim } from '../../src/core/embedding-dim-check.ts';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { parityArms } from './harness.ts';
import { isCapabilityRefusal } from './arm-capabilities.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { detectAddonTarget } from '../../src/core/rust-engine/addon-target.ts';
import { RustEngine } from '../../src/core/rust-engine.ts';
import type { BrainEngine } from '../../src/core/engine.ts';

// Fail, never skip, when a lane asks for the Rust arm and the addon is missing.
const target = detectAddonTarget();
const addonPath = process.env.GBRAIN_TEST_RUST_ENGINE_ADDON
  ?? join(import.meta.dir, '..', '..', 'rust', 'target', 'addon', `gbrain_engine.${target ?? 'unsupported'}.node`);
const haveAddon = target !== null && existsSync(addonPath);
if (!haveAddon && (process.env.GBRAIN_TEST_REQUIRE_RUST_ADDON === '1' || process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1' || process.env.GBRAIN_TEST_RUST_ARM === '1')) {
  throw new Error(`GBRAIN_TEST_RUST_ARM=1 (or GBRAIN_TEST_REQUIRE_RUST_ADDON=1) needs the Rust addon, and ${addonPath} does not exist; run bun run rust:build`);
}

const { parityTest } = parityArms(testBackends());
const ENTITY = 'people/seeded-withdrawal';
const WITHDRAWN = 'Alpha\u0085Beta.';
const CONTROL = 'Unwithdrawn control fact';
const E2E_MODEL = 'openai:text-embedding-3-small';
// `Alpha\u0085Beta.` under the en_US current fingerprint. This is a Unicode collision witness:
// the native fold must not substitute its own fingerprint for the seeded one.
const EN_US_WITHDRAWN_HASH = 'aa0ba198c62bb24a1ec70caff7f8a53d7e423117ac7cb452e1d5e77251bba9ec';
const WITHDRAWN_AT = '2026-03-04T05:06:07.000Z';
// The seed import carries Postgres's own text form of the same instant, as a shadow seed reads it.
const SEEDED_WITHDRAWN_AT = '2026-03-04 05:06:07+00';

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
 * type (Postgres and PGLite answer `xmin::text`, Rust an opaque write token; it is compared only within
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

parityTest('a seeded en_US withdrawal keeps an already-active fact out of the stale-embedding census and flags it in the batch beside an eligible control', { methods: ['readStaleFactEmbeddingCensus', 'listStaleFactEmbeddingBatch'] }, async (e) => {
  if (e instanceof RustEngine) {
    // Match the shadow-seed consumer contract: bind the source fold before import.
    const seed = 'part7-seeded-embedding-withdrawal';
    const store = e.openStore(seed);
    await store.configureSeedFingerprintContext(seed, 'en-us-v1');
    const ids = await seedFacts(e);
    await store.importRelation(seed, 'fact_withdrawals', [{
      source_id: 'default', visibility: 'private', subject: '*', fact_hash: EN_US_WITHDRAWN_HASH, withdrawn_at: SEEDED_WITHDRAWN_AT,
    }]);
    return scan(e, ids);
  }
  // The SQL arms have no seed import: record the same claim, hashed by the engine's own fingerprint.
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
parityTest('embedStaleFacts embeds the eligible stale facts in one install call and skips a withdrawn one (the Rust arm stops on raw_sql)', { methods: ['readStaleFactEmbeddingCensus', 'listStaleFactEmbeddingBatch', 'installFactEmbeddings', 'insertFactWithdrawal'] }, async (e, backend) => {
  if (backend === 'rust') return rustBackfillStop(e);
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

/**
 * The end-to-end case above stops the Rust arm at its first raw read, before any install. This case installs through the
 * member directly, with typed members only: the batch the scan lists, one embedding for the eligible control, and the
 * source's incarnation read back. The withdrawn fact is left out of the install, so it stays stale and flagged.
 */
parityTest('installFactEmbeddings installs the eligible control and leaves the withdrawn fact stale', { methods: ['readStaleFactEmbeddingCensus', 'listStaleFactEmbeddingBatch', 'installFactEmbeddings', 'insertFactWithdrawal', 'readSourceIncarnation'] }, async (e) => {
  const DIMS = 1536;
  await e.setConfig('embedding_model', 'm1');
  await e.setConfig('embedding_dimensions', String(DIMS));
  const withdrawn = await e.insertFact({ fact: WITHDRAWN, entity_slug: ENTITY, visibility: 'private', source: 'chat' }, { source_id: 'default' });
  const control = await e.insertFact({ fact: CONTROL, entity_slug: ENTITY, visibility: 'private', source: 'chat' }, { source_id: 'default' });
  expect(await e.insertFactWithdrawal('default', 'private', WITHDRAWN, '*', WITHDRAWN_AT)).toBe(true);
  const label = (id: string) => (id === String(withdrawn.id) ? 'withdrawn' : id === String(control.id) ? 'control' : `other:${id}`);
  const query = { sourceId: 'default', model: 'm1', dims: DIMS, afterId: '0', lastId: String(control.id), limit: 10 };
  const summary = async () => {
    const census = await e.readStaleFactEmbeddingCensus(query);
    const batch = await e.listStaleFactEmbeddingBatch(query);
    return { census: { count: census.count, lastId: label(census.lastId) }, batch: batch.map((row) => ({ id: label(row.id), not_withdrawn: row.not_withdrawn })) };
  };
  const before = await summary();
  const eligible = (await e.listStaleFactEmbeddingBatch(query)).filter((row) => row.not_withdrawn);
  expect(eligible.map((row) => label(row.id))).toEqual(['control']);
  const source = await e.readSourceIncarnation('default');
  const installed = await e.installFactEmbeddings({
    sourceId: 'default', incarnation: source!.incarnation, model: 'm1', dims: DIMS, columnType: 'halfvec', expect: { model: 'm1', dims: String(DIMS) },
    rows: eligible.map((row) => ({ id: row.id, version: row.version, embedding: `[${Array(DIMS).fill(0.25).join(',')}]` })),
  });
  expect(installed).toEqual({ installed: 1 });
  const after = await summary();
  expect(after.batch.map((row) => row.id)).toEqual(['withdrawn']);
  return { before, installed, after };
});

/**
 * The Rust arm of the end-to-end case (p6/outside-voice#8). Not converted in this PR: embedStaleFacts reads the source,
 * the writer grant, the column shape and the config locks with `engine.executeRaw` (src/core/embed-facts.ts), as
 * master's command did, so the Rust engine refuses its first raw read before any provider call or install. The harness
 * would count any typed refusal as a pass, including one from a fixture read, so this arm seeds with typed members only
 * and owns the stop: the refusal must be the typed raw_sql one, raised inside embedStaleFacts, with nothing sent to the
 * provider and no install. A Rust arm that completes the command fails here, so converting it updates this case.
 */
async function rustBackfillStop(e: BrainEngine): Promise<never> {
  const sent: string[] = [];
  const installs: number[] = [];
  const counted = new Proxy(e, { get: (t, k) => {
    const v = Reflect.get(t, k, t);
    if (k === 'installFactEmbeddings') return (q: { rows: unknown[] }) => { installs.push(q.rows.length); return (v as (q: unknown) => Promise<unknown>).call(t, q); };
    return typeof v === 'function' ? v.bind(t) : v;
  } });
  configureGateway({ embedding_model: E2E_MODEL, embedding_dimensions: 1536, env: { OPENAI_API_KEY: 'test-key' } });
  __setEmbedTransportForTests((async ({ values }: { values: string[] }) => {
    sent.push(...values);
    return { values, usage: { tokens: values.length }, warnings: [], embeddings: values.map(() => Array(1536).fill(0.25)) };
  }) as never);
  try {
    await e.setConfig('embedding_model', E2E_MODEL);
    await e.setConfig('embedding_dimensions', '1536');
    await e.insertFact({ fact: WITHDRAWN, entity_slug: ENTITY, visibility: 'private', source: 'chat' }, { source_id: 'default' });
    await e.insertFact({ fact: CONTROL, entity_slug: ENTITY, visibility: 'private', source: 'chat' }, { source_id: 'default' });
    expect(await e.insertFactWithdrawal('default', 'private', WITHDRAWN, '*', WITHDRAWN_AT)).toBe(true);
    await embedStaleFacts(counted, { sourceId: 'default', yes: true, maxCostUsd: 1 });
    throw new Error('[rust] embedStaleFacts completed, but the command still reads with engine.executeRaw and must stop on the typed raw_sql refusal');
  } catch (error) {
    const frames = String((error as Error | null)?.stack ?? '').split('\n').slice(1);
    expect({ code: (error as { code?: unknown } | null)?.code, namesRawSql: isCapabilityRefusal(error, 'raw_sql'),
      raisedInCommand: frames.some(frame => /\bat embedStaleFacts \(.*embed-facts\.ts:/.test(frame)), sent, installs })
      .toEqual({ code: 'engine_capability_missing', namesRawSql: true, raisedInCommand: true, sent: [], installs: [] });
    throw error;
  } finally {
    __setEmbedTransportForTests(null);
    resetGateway();
  }
}
