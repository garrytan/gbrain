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
import { afterAll, expect } from 'bun:test';
import { __setEmbedTransportForTests, configureGateway, resetGateway } from '../../src/core/ai/gateway.ts';
import { embedStaleFacts } from '../../src/core/embed-facts.ts';
import { readFactsEmbeddingDim } from '../../src/core/embedding-dim-check.ts';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { createSource, parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { detectAddonTarget } from '../../src/core/rust-engine/addon-target.ts';
import { RustEngine } from '../../src/core/rust-engine.ts';
import { registerLocalWriterValue, withVerifiedLocalRegistration } from '../../src/core/persistence/identity.ts';
import type { BrainEngine } from '../../src/core/engine.ts';

// Fail, never skip, when a lane asks for the Rust arm and the addon is missing.
const target = detectAddonTarget();
const addonPath = process.env.GBRAIN_TEST_RUST_ENGINE_ADDON
  ?? join(import.meta.dir, '..', '..', 'rust', 'target', 'addon', `gbrain_engine.${target ?? 'unsupported'}.node`);
const haveAddon = target !== null && existsSync(addonPath);
if (!haveAddon && (process.env.GBRAIN_TEST_REQUIRE_RUST_ADDON === '1' || process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1' || process.env.GBRAIN_TEST_RUST_ARM === '1')) {
  throw new Error(`GBRAIN_TEST_RUST_ARM=1 (or GBRAIN_TEST_REQUIRE_RUST_ADDON=1) needs the Rust addon, and ${addonPath} does not exist; run bun run rust:build`);
}

const { parityTest, selected } = parityArms(testBackends());
// The end-to-end case below must run the whole command on every selected arm: a typed refusal is a failure, not a pass.
const backfillReached = new Set<string>();
const BACKFILL_CASES = ['one install', 'registered writer', 'oversized'] as const;
async function strictBackfill<T>(label: typeof BACKFILL_CASES[number], backend: string, body: () => Promise<T>): Promise<T> {
  try { const result = await body(); backfillReached.add(`${backend}:${label}`); return result; }
  catch (error) {
    if ((error as { code?: unknown } | null)?.code === 'engine_capability_missing') throw new Error(`embedStaleFacts: typed refusal is a parity failure (${(error as Error).message})`);
    throw error;
  }
}
afterAll(() => { for (const backend of selected()) for (const label of BACKFILL_CASES) expect(backfillReached.has(`${backend}:${label}`), `${backend}: embedStaleFacts case "${label}" not reached`).toBe(true); });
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

/** A stubbed embedding provider of the column's width; `sent` collects every text it was given. */
function stubProvider(dims: number): { sent: string[]; restore: () => void } {
  configureGateway({ embedding_model: E2E_MODEL, embedding_dimensions: dims, env: { OPENAI_API_KEY: 'test-key' } });
  const sent: string[] = [];
  __setEmbedTransportForTests((async ({ values }: { values: string[] }) => {
    sent.push(...values);
    return { values, usage: { tokens: values.length }, warnings: [], embeddings: values.map(() => Array(dims).fill(0.25)) };
  }) as never);
  return { sent, restore: () => { __setEmbedTransportForTests(null); resetGateway(); } };
}

/**
 * The real caller, end to end (gbrain embed --stale --facts): embedStaleFacts on each arm with a stubbed provider, a
 * withdrawn fact and two eligible stale controls. The eligible facts embed, the withdrawn one is skipped (never sent to
 * the provider, still stale), and the batch installs through ONE installFactEmbeddings call, so the install's config
 * and source checks run once per batch, not once per fact (p3 outside-voice #6).
 */
parityTest('embedStaleFacts embeds the eligible stale facts in one install call and skips a withdrawn one', { methods: ['readStaleFactEmbeddingCensus', 'listStaleFactEmbeddingBatch', 'installFactEmbeddings', 'insertFactWithdrawal', 'readSourceMembership', 'readFactsEmbeddingColumn', 'listOversizedStaleFacts', 'lockFactEmbeddingConfig'] }, async (e, backend) => strictBackfill('one install', backend, async () => {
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
}));

/**
 * The same command under a registered CLI writer (the CLI's own path): the writer grant is read through
 * readLocalWriterRow (no raw read), the source through readSourceMembership. A source-wide grant embeds the eligible
 * facts; a grant restricted to slug prefixes is refused before any provider call.
 */
const WRITER = { id: '7b71b000-0000-4000-8000-00000000e3b1', credential: 'embed-facts-writer-credential-0123456789', lane: 'cli' as const };
const RESTRICTED = { id: '7b71b000-0000-4000-8000-00000000e3b2', credential: 'embed-facts-restricted-credential-012345', lane: 'cli' as const };
parityTest('embedStaleFacts under a registered CLI writer embeds with a source-wide grant and is refused with slug prefixes', { methods: ['readLocalWriterRow', 'readSourceMembership', 'installFactEmbeddings', 'lockFactEmbeddingConfig', 'insertLocalWriterRow'] }, async (e, backend) => strictBackfill('registered writer', backend, async () => {
  const dims = (await readFactsEmbeddingDim(e)).dims!;
  const provider = stubProvider(dims);
  try {
    await e.setConfig('embedding_model', E2E_MODEL);
    await e.setConfig('embedding_dimensions', String(dims));
    await e.insertFact({ fact: CONTROL, entity_slug: ENTITY, visibility: 'private', source: 'chat' }, { source_id: 'default' });
    await registerLocalWriterValue(e, WRITER, { sourceIds: ['*'], scopes: ['read', 'write'], operations: null, slugPrefixes: null });
    await registerLocalWriterValue(e, RESTRICTED, { sourceIds: ['*'], scopes: ['read', 'write'], operations: null, slugPrefixes: ['notes/'] });
    const refusal = await withVerifiedLocalRegistration(e, RESTRICTED, () => embedStaleFacts(e, { sourceId: 'default', yes: true, maxCostUsd: 1 }))
      .then(() => null, (error: unknown) => error as { code?: string; message?: string });
    expect({ code: refusal?.code, message: refusal?.message }).toEqual({ code: 'permission_denied', message: 'Fact backfill requires a trusted source-wide CLI grant' });
    expect(provider.sent).toEqual([]); // the refused writer never reaches the provider
    const result = await withVerifiedLocalRegistration(e, WRITER, () => embedStaleFacts(e, { sourceId: 'default', yes: true, maxCostUsd: 1 }));
    expect(result.embedded).toBe(1);
    expect(provider.sent).toEqual([CONTROL]);
    return { embedded: result.embedded, failures: result.failures, stopped: result.stopped, sent: provider.sent };
  } finally {
    provider.restore();
  }
}));

/**
 * The oversized read and the config lock, called directly and through the command: a stale fact longer than the limit
 * is listed (by id, with its source and page slug), a withdrawn one and a short control are not, and `sourceId` narrows.
 * The command's preview counts the oversized fact as refused, not as embeddable.
 */
parityTest('listOversizedStaleFacts lists the stale facts over the limit, not a withdrawn or short one, and the command skips them', { methods: ['listOversizedStaleFacts', 'lockFactEmbeddingConfig', 'insertFactWithdrawal', 'insertFacts'] }, async (e, backend) => strictBackfill('oversized', backend, async () => {
  await createSource(e, backend, 'other');
  const long = (word: string) => `${word} claim `.repeat(60);
  const { ids } = await e.insertFacts([
    { fact: long('Oversized'), source: 'chat', visibility: 'private', row_num: 1, source_markdown_slug: 'memory/oversized', entity_slug: ENTITY },
    { fact: long('Withdrawn oversized'), source: 'chat', visibility: 'private', row_num: 2, source_markdown_slug: 'memory/oversized', entity_slug: ENTITY },
    { fact: 'Short control', source: 'chat', visibility: 'private', row_num: 3, source_markdown_slug: 'memory/oversized', entity_slug: ENTITY },
  ], { source_id: 'default' });
  expect(ids).toHaveLength(3);
  await e.insertFact({ fact: long('Other source oversized'), entity_slug: ENTITY, visibility: 'private', source: 'chat' }, { source_id: 'other' });
  expect(await e.insertFactWithdrawal('default', 'private', long('Withdrawn oversized'), '*', WITHDRAWN_AT)).toBe(true);
  const shape = (rows: Array<{ id: string; source_id: string; slug: string | null; fact: string }>) =>
    rows.map(row => ({ fact: row.fact.split(' claim ')[0], source_id: row.source_id, slug: row.slug, idIsText: typeof row.id === 'string' })).sort((a, b) => a.fact.localeCompare(b.fact));
  const scoped = await e.listOversizedStaleFacts({ sourceId: 'default', model: 'm1', dims: 2, maxTokens: 100 });
  const all = await e.listOversizedStaleFacts({ model: 'm1', dims: 2, maxTokens: 100 });
  const none = await e.listOversizedStaleFacts({ sourceId: 'default', model: 'm1', dims: 2, maxTokens: 100_000 });
  expect(shape(scoped)).toEqual([{ fact: 'Oversized', source_id: 'default', slug: 'memory/oversized', idIsText: true }]);
  expect(shape(all)).toEqual([{ fact: 'Other source oversized', source_id: 'other', slug: null, idIsText: true },
    { fact: 'Oversized', source_id: 'default', slug: 'memory/oversized', idIsText: true }]);
  expect(none).toEqual([]);
  await e.transaction(async tx => { await tx.lockFactEmbeddingConfig(); });
  await e.setConfig('embedding_model', E2E_MODEL);
  await e.setConfig('embedding_dimensions', String((await readFactsEmbeddingDim(e)).dims!));
  // No `yes`: a preview. The 64-token floor makes the long fact oversized for the command too; the short control stays embeddable.
  const before = process.env.GBRAIN_MAX_CHUNK_TOKENS;
  process.env.GBRAIN_MAX_CHUNK_TOKENS = '64';
  const preview = await embedStaleFacts(e, { sourceId: 'default' }).finally(() => { if (before === undefined) delete process.env.GBRAIN_MAX_CHUNK_TOKENS; else process.env.GBRAIN_MAX_CHUNK_TOKENS = before; });
  expect({ dryRun: preview.dryRun, total: preview.total_stale, refused: preview.refused_oversized, wouldEmbed: preview.would_embed }).toEqual({ dryRun: true, total: 2, refused: 1, wouldEmbed: 1 });
  return { scoped: shape(scoped), all: shape(all), none, preview: { total: preview.total_stale, refused: preview.refused_oversized, samples: preview.refused_samples.length, wouldEmbed: preview.would_embed } };
}));
