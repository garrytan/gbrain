/**
 * Write comparisons for chunk, tag and alias writes (src/shadow/write-families.ts, wired through write-capture.ts and write-compare-child.ts).
 *
 * Authoring gate (docs/TESTING.md): (1) protects the family counts criterion 5 reads: each of the eight compared members, sampled on a real
 * primary and replayed on a scratch Rust store, is counted in `family_comparable` only when the family's answer matches, and a difference is
 * `family_unexplained_difference`, which fails criterion 5 while the pilot is clean. (2) Fails when a family verdict lands in the pilot's
 * `comparable`, a family member left out is not named with its reason, a later write in the same transaction is ignored, the tag-claim probe
 * touches the primary, or a status that says it carries family results without them reads as anything but missing. (3) The pilot's own tests
 * (shadow-write-compare.test.ts) cover page and link writes. (4) The replay scenarios need the built addon and skip without it
 * (GBRAIN_TEST_REQUIRE_RUST_ADDON=1 or GBRAIN_TEST_RUST_ADDON_REQUIRED=1 makes that an error); the rest use no Rust engine.
 * Imports only modules that exist without the family code (types only from write-families.ts), so on a build without it every test fails on its own assertion.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { _clearGatewayForTests, configureGateway, requireConfig, resetGateway } from '../src/core/ai/gateway.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { evaluateReadiness, type ShadowStatus } from '../src/core/engine-swap/readiness.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { loadRustAddon, type RustAddon } from '../src/core/rust-engine/addon-loader.ts';
import { detectAddonTarget } from '../src/core/rust-engine/addon-target.ts';
import { buildFollowStatus, renderFollowStatus } from '../src/shadow/follow-status.ts';
import { newMirrorCounters } from '../src/shadow/mirror.ts';
import { wrapShadowEngine } from '../src/shadow/wrapper.ts';
import type { FamilyPre, FamilyWriteEvent } from '../src/shadow/write-families.ts';
import { createWriteSampler, sampleTransactionWritesForTests } from '../src/shadow/write-capture.ts';
import { createWriteComparer } from '../src/shadow/write-compare-child.ts';
import { WriteTally, readWriteTally, type WriteEvent } from '../src/shadow/write-compare.ts';
import { ensureEpoch } from '../src/shadow/evidence-epoch.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { fillSeedFixture } from './helpers/shadow-seed-fixture.ts';
import { manifestIsRunningBuild } from './helpers/shadow-epoch-running.ts';

const TARGET = detectAddonTarget();
const BUILT = join(import.meta.dir, '..', 'rust', 'target', 'addon', `gbrain_engine.${TARGET ?? 'unsupported'}.node`);
const HAVE_ADDON = TARGET !== null && existsSync(BUILT);
if (!HAVE_ADDON && (process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1' || process.env.GBRAIN_TEST_REQUIRE_RUST_ADDON === '1')) throw new Error(`GBRAIN_TEST_RUST_ADDON_REQUIRED=1 or GBRAIN_TEST_REQUIRE_RUST_ADDON=1 but ${BUILT} does not exist; run bun run rust:build`);

const NOW = new Date('2026-12-01T00:00:00Z');
const ALICE = 'people/alice-example';
const ACME = 'companies/acme-example';
const dirs: string[] = [];
/** A write tally on an epoch of its own in `dir`, and the counts it holds (the zero tally before its first save). */
function tallyOn(dir: string, pid: number = process.pid) {
  const epoch = ensureEpoch(dir, { seed_id: 's', rust_addon_sha256: 'a', comparator_version: 1, adapter_version: 'x', capability_set_hash: null, readiness_policy_hash: 'p' }, NOW.getTime()).epoch_id;
  const zero: { comparable: number; unexplained_difference: number; uncomparable: number; capability_missing: number; capability_missing_by_family: Record<string, number>; uncomparable_by_reason: Record<string, number>; in_flight: number[]; family_comparable?: Record<string, number>; family_unexplained_difference?: Record<string, number> } = { comparable: 0, unexplained_difference: 0, uncomparable: 0, capability_missing: 0, capability_missing_by_family: {} as Record<string, number>, uncomparable_by_reason: {} as Record<string, number>, in_flight: [] as number[] };
  return { tally: new WriteTally(dir, () => epoch, () => true, pid), epoch, counts: (): typeof zero => readWriteTally(dir, epoch) ?? zero };
}
manifestIsRunningBuild();
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
// Master samples a write inside a transaction only with this switch (outside tests it is uncomparable `in_transaction`).
beforeEach(() => { sampleTransactionWritesForTests(true); });
afterEach(() => { sampleTransactionWritesForTests(false); });
const tmp = (): string => { const d = mkdtempSync(join(tmpdir(), 'gbrain-write-families-')); dirs.push(d); return d; };

let primary: PGLiteEngine;
let addon: RustAddon | undefined;
beforeAll(async () => {
  primary = new PGLiteEngine(); await primary.connect({}); await primary.initSchema();
  if (HAVE_ADDON) addon = await loadRustAddon({ env: { GBRAIN_RUST_ENGINE_ADDON: BUILT } });
});
afterAll(async () => { await primary.disconnect(); });
beforeEach(async () => { await resetPgliteState(primary); await fillSeedFixture(primary); await primary.setConfig('search.contextual_retrieval', 'none'); });

/** The primary behind the write sampler at rate 1; `inbox` holds what a serving process would send the child. `familyGeneration` is the family write counter. */
function rig(opts: { familyGeneration?: () => number } = {}) {
  const inbox: WriteEvent[] = [];
  const sampler = createWriteSampler({ rate: 1, send: (line: string) => { inbox.push(JSON.parse(line)); return true; }, active: () => true, ...(opts.familyGeneration ? { familyGeneration: opts.familyGeneration, generation: opts.familyGeneration } : {}) } as never);
  const sink = { counters: newMirrorCounters(), offer: () => {}, active: () => true };
  const wrapped = wrapShadowEngine(primary, sink, { sampleRate: 0, writes: sampler } as never) as BrainEngine;
  return { inbox, wrapped, settle: () => sampler.settle(10_000) };
}
type Counts = ReturnType<ReturnType<typeof tallyOn>['counts']> & { family_comparable?: Record<string, number>; family_unexplained_difference?: Record<string, number> };
/** Every event replayed by the real comparer on scratch Rust stores; the tally it wrote, and the directory it is in. */
async function replay(events: WriteEvent[], tamper?: (e: WriteEvent) => void): Promise<{ counts: Counts; dir: string }> {
  for (const e of events) tamper?.(e);
  const dir = tmp(); const on = tallyOn(dir);
  const comparer = createWriteComparer({ dir, tally: on.tally, alive: () => true, load: { ok: true, addon: addon! } as never, scratchRoot: tmp() });
  for (const e of events) comparer.handle(e);
  await comparer.idle();
  return { counts: on.counts() as Counts, dir };
}
const sampledOf = (inbox: WriteEvent[]) => inbox.filter((e) => e.outcome === undefined);
const chunk = (i: number, text: string, embedding?: Float32Array) => ({ chunk_index: i, chunk_text: text, chunk_source: 'compiled_truth' as const, ...(embedding ? { embedding, model: 'text-embedding-3-large', token_count: 4 } : {}) });
const vector = (seed: number): Float32Array => { const v = new Float32Array(1536); for (let i = 0; i < v.length; i++) v[i] = ((i * 7 + seed) % 13) / 13; return v; };
const pageId = async (slug: string): Promise<number> => (await primary.executeRaw<{ id: number }>('SELECT id FROM pages WHERE slug = $1', [slug]))[0]!.id;
const tagRows = async (slug: string) => primary.executeRaw<{ tag: string; tag_source: string | null }>('SELECT t.tag, t.tag_source FROM tags t JOIN pages p ON p.id = t.page_id WHERE p.slug = $1 ORDER BY t.tag', [slug]);

/** One compared member, sampled outside a transaction, then replayed: counted under its table only, never in the pilot's counts. */
async function comparedOnce(table: string, act: (e: BrainEngine) => Promise<unknown>, before?: () => Promise<unknown>): Promise<WriteEvent[]> {
  await before?.();
  const { inbox, wrapped, settle } = rig();
  await act(wrapped);
  await settle();
  const sampled = sampledOf(inbox);
  expect(inbox.filter((e) => e.outcome !== undefined)).toEqual([]);
  expect(sampled.map((e) => (e as { fam?: string }).fam)).toEqual([table]);
  const { counts } = await replay(sampled);
  expect(counts.family_comparable).toEqual({ [table]: 1 });
  expect(counts.family_unexplained_difference ?? {}).toEqual({});
  expect([counts.comparable, counts.unexplained_difference, counts.uncomparable, counts.capability_missing]).toEqual([0, 0, 0, 0]);
  return sampled;
}

(HAVE_ADDON ? describe : describe.skip)('each compared member is replayed on a scratch Rust store and counted under its table', () => {
  test('upsertChunks (with a vector)', async () => {
    await comparedOnce('content_chunks', (w) => w.upsertChunks(ALICE, [chunk(0, 'Alice runs the widget team.', vector(1)), chunk(1, 'She joined Acme.')]));
  }, 60_000);
  test('upsertChunks over chunks the page already has', async () => {
    await comparedOnce('content_chunks', (w) => w.upsertChunks(ALICE, [chunk(0, 'Alice now runs two teams.')]), () => primary.upsertChunks(ALICE, [chunk(0, 'old'), chunk(1, 'older')]));
  }, 60_000);
  test('upsertChunks of chunks that name no model: the replay stamps the model the primary stamped, whatever the replaying process\'s own gateway says', async () => {
    const { inbox, wrapped, settle } = rig();
    await wrapped.upsertChunks(ALICE, [chunk(0, 'Alice runs the widget team.'), chunk(1, 'She joined Acme.')]);
    await settle();
    const sampled = sampledOf(inbox);
    expect(sampled.map((e) => (e as { fam?: string }).fam)).toEqual(['content_chunks']);
    const stamped = (await primary.executeRaw<{ model: string }>('SELECT c.model FROM content_chunks c JOIN pages p ON p.id = c.page_id WHERE p.slug = $1 ORDER BY c.chunk_index', [ALICE])).map((r) => r.model);
    expect(stamped).toEqual([stamped[0], stamped[0]]);
    expect((sampled[0]!.pre as { model?: string }).model).toBe(stamped[0]!);
    expect(JSON.stringify(sampled[0]!.args)).not.toContain(stamped[0]!); // the write named no model: the replay stamps it, as the primary did
    // The compare child is another process: its gateway does not know the primary's model (in a serving brain it has none at all).
    configureGateway({ ...requireConfig(), embedding_model: 'acme:another-model' });
    try {
      const { counts } = await replay(sampled);
      expect(counts.family_comparable).toEqual({ content_chunks: 1 });
      expect(counts.family_unexplained_difference ?? {}).toEqual({});
    } finally { resetGateway(); }
  }, 60_000);
  test('upsertChunks with byte spans: the spans are compared, so a replay that lost one would differ', async () => {
    const spanned = (i: number, text: string, start: number) => ({ ...chunk(i, text), projected_byte_start: start, projected_byte_end: start + text.length });
    const sampled = await comparedOnce('content_chunks', (w) => w.upsertChunks(ALICE, [spanned(0, 'Alice runs the widget team.', 0), spanned(1, 'She joined Acme.', 28)]));
    const post = JSON.stringify(sampled[0]!.post);
    const moved = post.replace('"projected_byte_end":44', '"projected_byte_end":45');
    expect(moved).not.toBe(post);
    const { counts } = await replay(sampled, (e) => { e.post = JSON.parse(moved); });
    expect(counts.family_unexplained_difference).toEqual({ content_chunks: 1 });
  }, 60_000);
  test('sealChunks', async () => {
    await comparedOnce('content_chunks', (w) => w.sealChunks(ALICE, [chunk(0, 'Alice runs the widget team.')]), () => primary.upsertChunks(ALICE, [chunk(0, 'Alice runs the widget team.')], { deferSeal: true }));
  }, 60_000);
  test('sealChunks of chunks that name no model: the replay stamps the model the primary stamped, as for upsertChunks', async () => {
    await primary.upsertChunks(ALICE, [chunk(0, 'Alice runs the widget team.')], { deferSeal: true });
    const { inbox, wrapped, settle } = rig();
    await wrapped.sealChunks(ALICE, [chunk(0, 'Alice runs the widget team.'), chunk(1, 'She joined Acme.')]);
    await settle();
    const sampled = sampledOf(inbox);
    expect(sampled.map((e) => [e.op, (e as { fam?: string }).fam])).toEqual([['sealChunks', 'content_chunks']]);
    configureGateway({ ...requireConfig(), embedding_model: 'acme:another-model' });
    try {
      const { counts } = await replay(sampled);
      expect(counts.family_comparable).toEqual({ content_chunks: 1 });
      expect(counts.family_unexplained_difference ?? {}).toEqual({});
    } finally { resetGateway(); }
  }, 60_000);
  test('upsertChunks naming the embedding column: a missing capability (the Rust store refuses the option), and the primary still stamps the column\'s model', async () => {
    const column = { name: 'embedding', type: 'vector', dimensions: 1536, embeddingModel: 'acme:column-model' };
    const { inbox, wrapped, settle } = rig();
    await wrapped.upsertChunks(ALICE, [chunk(0, 'Alice runs the widget team.'), chunk(1, 'She joined Acme.')], { embeddingColumn: column } as never);
    await settle();
    expect(inbox.map((e) => [e.op, e.outcome, (e as { family?: string }).family])).toEqual([['upsertChunks', 'capability_missing', 'content_chunks:rust_option_missing']]);
    const stamped = (await primary.executeRaw<{ model: string }>('SELECT c.model FROM content_chunks c JOIN pages p ON p.id = c.page_id WHERE p.slug = $1', [ALICE])).map((r) => r.model);
    expect(stamped).toEqual(['acme:column-model', 'acme:column-model']);
  }, 60_000);
  test('deleteChunks', async () => {
    await comparedOnce('content_chunks', (w) => w.deleteChunks(ALICE), () => primary.upsertChunks(ALICE, [chunk(0, 'a'), chunk(1, 'b')]));
  }, 60_000);
  test('addTag, an explicit add', async () => {
    await comparedOnce('tags', (w) => w.addTag(ALICE, 'widgets'));
  }, 60_000);
  test('addTag as frontmatter, beside an added tag it must not claim', async () => {
    await comparedOnce('tags', (w) => w.addTag(ALICE, 'team', { tagSource: 'frontmatter' }));
  }, 60_000);
  test('removeTag', async () => {
    await comparedOnce('tags', (w) => w.removeTag(ALICE, 'team'));
  }, 60_000);
  test('pruneFrontmatterTags keeps added tags and the kept frontmatter tags', async () => {
    await comparedOnce('tags', (w) => w.pruneFrontmatterTags(ALICE, ['b']), async () => { for (const t of ['a', 'b', 'c']) await primary.addTag(ALICE, t, { tagSource: 'frontmatter' }); });
  }, 60_000);
  test('addPageTagsById', async () => {
    const id = await pageId(ALICE);
    await comparedOnce('tags', (w) => w.addPageTagsById(id, ['x', 'team'], { tagSource: 'frontmatter' }));
  }, 60_000);
  test('setPageAliases, with a norm another page also holds', async () => {
    await comparedOnce('page_aliases', (w) => w.setPageAliases(ALICE, 'default', ['ally', 'shared']), () => primary.setPageAliases(ACME, 'default', ['shared', 'acme']));
  }, 60_000);
  test('setPageAliases that clears the page\'s aliases', async () => {
    await comparedOnce('page_aliases', (w) => w.setPageAliases(ALICE, 'default', []), () => primary.setPageAliases(ALICE, 'default', ['ally']));
  }, 60_000);
});

(HAVE_ADDON ? describe : describe.skip)('a difference is unexplained, and only in the family maps', () => {
  for (const [table, act] of [
    ['content_chunks', (w: BrainEngine) => w.upsertChunks(ALICE, [chunk(0, 'Alice.')])],
    ['tags', (w: BrainEngine) => w.addTag(ALICE, 'widgets')],
    ['page_aliases', (w: BrainEngine) => w.setPageAliases(ALICE, 'default', ['ally'])],
  ] as const) {
    test(`a ${table} read-back that differs is family_unexplained_difference, never the pilot's`, async () => {
      const { inbox, wrapped, settle } = rig();
      await act(wrapped); await settle();
      const { counts } = await replay(sampledOf(inbox), (e) => { e.post = { tampered: true } as never; });
      expect(counts.family_unexplained_difference).toEqual({ [table]: 1 });
      expect(counts.family_comparable ?? {}).toEqual({});
      expect([counts.comparable, counts.unexplained_difference]).toEqual([0, 0]);
    }, 60_000);
  }

  test('a forced difference shows in the status and fails criterion 5', async () => {
    const { inbox, wrapped, settle } = rig();
    await wrapped.addTag(ALICE, 'widgets'); await settle();
    const { dir } = await replay(sampledOf(inbox), (e) => { e.post = { tampered: true } as never; });
    writeFileSync(join(dir, 'seed.json'), JSON.stringify({ version: 1, seed_id: 's', digests: true }));
    const state = { version: 1, enabled: true, started_at: 'x', sample_rate: 1, write_sample_rate: 1, queue_bound: 64, plan_hash: 'h', brain: 'b', primary_engine: 'pglite' };
    const status = buildFollowStatus(dir, state as never, NOW);
    expect(status.write_comparisons).toMatchObject({ family_compare: 1, families: { tags: { comparable: 0, unexplained_difference: 1 } } });
    expect(renderFollowStatus(status).join('\n')).toContain('tags comparable 0, unexplained 1');
    const wc = { ...status.write_comparisons, state: 'measured', comparable: 1_000 } as ShadowStatus['write_comparisons'];
    const row = evaluateReadiness({ write_comparisons: wc } as ShadowStatus, NOW).criteria.find((c) => c.n === 5)!;
    expect(row.state).toBe('fail');
    expect(row.detail).toContain('1 unexplained differences in tags writes');
  }, 60_000);
});

describe('criterion 5 reads the family results fail closed', () => {
  const measured = (extra: Record<string, unknown>) => ({ state: 'measured', sample_rate: 1, comparable: 1_000, unexplained_difference: 0, uncomparable: 0, capability_missing: 0, capability_missing_by_family: {}, uncomparable_by_reason: {}, ...extra });
  const row5 = (wc: Record<string, unknown>) => evaluateReadiness({ write_comparisons: wc } as unknown as ShadowStatus, NOW).criteria.find((c) => c.n === 5)!;

  test('a clean pilot with a family difference fails, naming the family and its count', () => {
    const row = row5(measured({ family_compare: 1, families: { content_chunks: { comparable: 40, unexplained_difference: 0 }, page_aliases: { comparable: 9, unexplained_difference: 3 } } }));
    expect(row.state).toBe('fail');
    expect(row.detail).toContain('3 unexplained differences in page_aliases writes');
    expect(row.detail).not.toContain('content_chunks writes');
  });
  test('a status that says it carries family results but has none is missing, not a pass', () => {
    expect(row5(measured({ family_compare: 1 })).state).toBe('missing');
    expect(row5(measured({ family_compare: 1 })).detail).toContain('write_comparisons.families is missing or unreadable');
  });
  test('family results the status carries are read even without family_compare: a difference fails, results that cannot be read are missing (outside voice p7 #11)', () => {
    const row = row5(measured({ families: { tags: { comparable: 4, unexplained_difference: 1 } } }));
    expect(row.state).toBe('fail');
    expect(row.detail).toContain('1 unexplained differences in tags writes');
    expect(row5(measured({ families: 'x' })).state).toBe('missing');
  });
  test('family results that cannot be read are missing', () => {
    for (const families of [[], 'x', { tags: { comparable: 1 } }, { tags: { comparable: -1, unexplained_difference: 0 } }, { tags: null }]) expect(row5(measured({ family_compare: 1, families })).state).toBe('missing');
  });
  test('clean family results pass beside a clean pilot, and an older status without them is read as before', () => {
    expect(row5(measured({ family_compare: 1, families: { tags: { comparable: 5, unexplained_difference: 0 } } })).state).toBe('pass');
    expect(row5(measured({})).state).toBe('pass');
  });
  test('the per-type lines count the family members that are not compared under their table, with what was compared', () => {
    const row = row5(measured({ capability_missing_by_family: { 'content_chunks:rust_member_missing': 4, 'page_aliases:rust_member_missing': 2 }, family_compare: 1, families: { content_chunks: { comparable: 7, unexplained_difference: 0 } } }));
    expect(row.lines).toContain('chunks: compared 7 (unexplained 0); not compared: sampled 4 (content_chunks:rust_member_missing 4)');
    expect(row.lines).toContain('aliases: sampled 2 (page_aliases:rust_member_missing 2)');
    expect(row.lines).toContain('other write families sampled: none');
  });
});

describe('every family member that is not compared is named with its reason', () => {
  for (const [op, args, outcome, key] of [
    ['deleteChunksExcept', [ALICE, [1]], 'capability_missing', 'content_chunks:rust_member_missing'],
    ['moveChunkIndexes', [ALICE, [], {}], 'capability_missing', 'content_chunks:rust_member_missing'],
    ['sweepSegments', [ALICE, {}], 'capability_missing', 'content_chunks:rust_member_missing'],
    ['replaceDerivedAliases', [ALICE, 'default', []], 'capability_missing', 'page_aliases:rust_member_missing'],
    ['invalidateStaleSignatureEmbeddings', [{}], 'uncomparable', 'relation_wide_write'],
    ['invalidateContentDriftEmbeddings', [{}], 'uncomparable', 'relation_wide_write'],
    ['stageSegmentChunks', [ALICE, [], {}], 'uncomparable', 'segment_chunks_not_seeded'],
  ] as const) {
    test(`${op}: ${outcome} ${key}`, async () => {
      const { inbox, wrapped, settle } = rig();
      try { await (wrapped as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>)[op]!(...args); } catch { /* the arguments are not a real call; only the sample matters */ }
      await settle();
      expect(inbox.map((e) => [e.op, e.outcome, e.family ?? e.reason])).toEqual([[op, outcome, key]]);
    });
  }
});

describe('a compared member that cannot be copied is uncomparable with its reason', () => {
  const reasonOf = async (act: (w: BrainEngine) => Promise<unknown>): Promise<unknown[]> => {
    const { inbox, wrapped, settle } = rig();
    try { await act(wrapped); } catch { /* the primary may refuse the write too */ }
    await settle();
    return inbox.map((e) => [e.op, e.outcome, e.reason]);
  };
  test('target_absent: the page is not there', async () => {
    expect(await reasonOf((w) => w.addTag('people/nobody-example', 'x'))).toEqual([['addTag', 'uncomparable', 'target_absent']]);
  });
  test('content_chunks:rust_option_missing: an embedding column descriptor of any name (the Rust store refuses the option)', async () => {
    const familyOrReason = async (act: (w: BrainEngine) => Promise<unknown>): Promise<unknown[]> => {
      const { inbox, wrapped, settle } = rig();
      try { await act(wrapped); } catch { /* the primary may refuse the write too */ }
      await settle();
      return inbox.map((e) => [e.op, e.outcome, (e as { family?: string }).family ?? e.reason]);
    };
    expect(await familyOrReason((w) => w.upsertChunks(ALICE, [chunk(0, 'a')], { embeddingColumn: { name: 'embedding_voyage', dims: 1024 } } as never))).toEqual([['upsertChunks', 'capability_missing', 'content_chunks:rust_option_missing']]);
  });
  test('chunk_embedding_column: a brain whose config registers another embedding column (the Rust adapter refuses the write)', async () => {
    await primary.setConfig('search_embedding_column', 'embedding_voyage');
    expect(await reasonOf((w) => w.upsertChunks(ALICE, [chunk(0, 'a')]))).toEqual([['upsertChunks', 'uncomparable', 'chunk_embedding_column']]);
  });
  // The seal stamp (every markdown import): the Rust store refuses the option, so the write is counted capability_missing with that reason and
  // never replayed, on a page with chunks or without, and the primary write runs as it would.
  const familyOf = async (act: (w: BrainEngine) => Promise<unknown>): Promise<unknown[]> => {
    const { inbox, wrapped, settle } = rig();
    await act(wrapped); await settle();
    return inbox.map((e) => [e.op, e.outcome, (e as { family?: string }).family]);
  };
  test('content_chunks:rust_option_missing: a sealed upsert over a page that has chunks (the primary keeps the chunks it does not list)', async () => {
    await primary.upsertChunks(ALICE, [chunk(0, 'kept'), chunk(1, 'old')]);
    expect(await familyOf((w) => w.upsertChunks(ALICE, [chunk(1, 'new')], { sealChunkerVersion: 3 } as never))).toEqual([['upsertChunks', 'capability_missing', 'content_chunks:rust_option_missing']]);
    expect((await primary.getChunks(ALICE, { includeUnsealed: true })).map((c) => c.chunk_text)).toEqual(['kept', 'new']);
  });
  test('content_chunks:rust_option_missing: a sealed upsert of no chunks over a page that has chunks (the primary writes nothing)', async () => {
    await primary.upsertChunks(ALICE, [chunk(0, 'kept')]);
    expect(await familyOf((w) => w.upsertChunks(ALICE, [], { sealChunkerVersion: 3 } as never))).toEqual([['upsertChunks', 'capability_missing', 'content_chunks:rust_option_missing']]);
    expect((await primary.getChunks(ALICE, { includeUnsealed: true })).map((c) => c.chunk_text)).toEqual(['kept']);
  });
  test('content_chunks:rust_option_missing: a sealed upsert over a page with no chunks is never comparable either', async () => {
    await primary.deleteChunks(ALICE);
    expect(await familyOf((w) => w.upsertChunks(ALICE, [chunk(0, 'Alice runs the widget team.', vector(1))], { sealChunkerVersion: 3 } as never))).toEqual([['upsertChunks', 'capability_missing', 'content_chunks:rust_option_missing']]);
  });
  test('family_target_unreadable: a page id that is not a whole number', async () => {
    expect(await reasonOf((w) => w.addPageTagsById(1.5, ['x']))).toEqual([['addPageTagsById', 'uncomparable', 'family_target_unreadable']]);
  });
  test('family_alias_columns: a frontmatter alias row with columns the store does not keep', async () => {
    await primary.setPageAliases(ACME, 'default', ['ally']);
    await primary.executeRaw(`UPDATE page_aliases SET alias_text = 'Ally' WHERE alias_norm = 'ally'`);
    expect(await reasonOf((w) => w.setPageAliases(ALICE, 'default', ['ally']))).toEqual([['setPageAliases', 'uncomparable', 'family_alias_columns']]);
  });
  test('family_source_archived: an alias write to a source that is already archived (the primary alias read hides it, the scratch store cannot)', async () => {
    await primary.executeRaw(`UPDATE sources SET archived = true WHERE id = 'default'`);
    try {
      expect(await reasonOf((w) => w.setPageAliases(ALICE, 'default', ['ally']))).toEqual([['setPageAliases', 'uncomparable', 'family_source_archived']]);
    } finally { await primary.executeRaw(`UPDATE sources SET archived = false WHERE id = 'default'`); }
  });
  test('soft_deleted_page: the page is soft-deleted', async () => {
    await primary.executeRaw(`UPDATE pages SET deleted_at = now() WHERE slug = $1`, [ALICE]);
    expect(await reasonOf((w) => w.addTag(ALICE, 'x'))).toEqual([['addTag', 'uncomparable', 'soft_deleted_page']]);
  });
  test('moved: another write of the family between the preimage and the read-back', async () => {
    let n = 0;
    const { inbox, wrapped, settle } = rig({ familyGeneration: () => (n += 2) }); // between the two reads of the counter, one family write more than the sample's own
    await wrapped.addTag(ALICE, 'x'); await settle();
    const sampled = sampledOf(inbox);
    expect(sampled.map((e) => e.moved)).toEqual([true]);
    if (!HAVE_ADDON) return;
    const { counts } = await replay(sampled);
    expect(counts.uncomparable_by_reason).toEqual({ moved: 1 });
    expect(counts.family_comparable ?? {}).toEqual({});
  });
});

(HAVE_ADDON ? describe : describe.skip)('inside a transaction', () => {
  test('two writes of one page\'s tags: each is compared, the first with the second replayed after it', async () => {
    const { inbox, wrapped, settle } = rig();
    await wrapped.transaction(async (tx) => { await tx.addTag(ALICE, 'one'); await tx.addTag(ALICE, 'two'); await tx.removeTag(ALICE, 'team'); });
    await settle();
    const sampled = sampledOf(inbox);
    expect(sampled.map((e) => [e.op, (e.then ?? []).map((c) => (c as unknown[])[0])])).toEqual([['addTag', ['addTag', 'removeTag']], ['addTag', ['removeTag']], ['removeTag', []]]);
    const { counts } = await replay(sampled);
    expect(counts.family_comparable).toEqual({ tags: 3 });
    expect(counts.uncomparable).toBe(0);
  }, 60_000);
  test('a page write and its chunks in one transaction: the chunks are compared', async () => {
    const { inbox, wrapped, settle } = rig();
    await wrapped.transaction(async (tx) => { await tx.putPage(ALICE, { type: 'person', title: 'Alice Example', compiled_truth: 'Alice runs two teams.', timeline: '' } as never); await tx.upsertChunks(ALICE, [chunk(0, 'Alice runs two teams.')]); });
    await settle();
    const { counts } = await replay(sampledOf(inbox));
    expect(counts.family_comparable).toEqual({ content_chunks: 1 });
  }, 60_000);
  test('a later write the replay cannot run makes the sample uncomparable (in_transaction_later_write)', async () => {
    const { inbox, wrapped, settle } = rig();
    await wrapped.transaction(async (tx) => { await tx.addTag(ALICE, 'one'); await tx.executeRaw(`UPDATE tags SET tag = 'renamed' WHERE tag = 'one'`); });
    await settle();
    expect(inbox.filter((e) => e.op === 'addTag').map((e) => [e.outcome, e.reason])).toEqual([['uncomparable', 'in_transaction_later_write']]);
  }, 60_000);
  test('a later raw write of the page\'s chunks makes a chunk sample uncomparable, though the capture counts that table as bookkeeping', async () => {
    const id = await pageId(ALICE);
    const { inbox, wrapped, settle } = rig();
    await wrapped.transaction(async (tx) => { await tx.upsertChunks(ALICE, [chunk(0, 'a'), chunk(1, 'b')]); await tx.executeRaw('DELETE FROM content_chunks WHERE page_id = $1 AND chunk_index = 1', [id]); });
    await settle();
    expect(inbox.filter((e) => e.op === 'upsertChunks').map((e) => [e.outcome, e.reason])).toEqual([['uncomparable', 'in_transaction_later_write']]);
  }, 60_000);
  test('a table lock after a chunk write leaves the sample comparable', async () => {
    const { inbox, wrapped, settle } = rig();
    await wrapped.transaction(async (tx) => { await tx.upsertChunks(ALICE, [chunk(0, 'a')]); await tx.executeRaw('LOCK TABLE config IN SHARE MODE'); });
    await settle();
    const { counts } = await replay(sampledOf(inbox));
    expect(counts.family_comparable).toEqual({ content_chunks: 1 });
  }, 60_000);
  test('a later sealed upsert of the same page\'s chunks is not replayed: the first sample is chunk_seal_partial, the sealed one capability_missing', async () => {
    const { inbox, wrapped, settle } = rig();
    await wrapped.transaction(async (tx) => { await tx.upsertChunks(ALICE, [chunk(0, 'a'), chunk(1, 'b')]); await tx.upsertChunks(ALICE, [chunk(1, 'c')], { sealChunkerVersion: 3 } as never); });
    await settle();
    // The sealed write is counted when it runs; the first sample when the transaction commits.
    expect(inbox.map((e) => [e.op, e.outcome, e.reason ?? (e as { family?: string }).family])).toEqual([['upsertChunks', 'capability_missing', 'content_chunks:rust_option_missing'], ['upsertChunks', 'uncomparable', 'chunk_seal_partial']]);
  }, 60_000);
  test('a later page write makes an alias sample uncomparable: it can change the quarantine the alias read filters on', async () => {
    const { inbox, wrapped, settle } = rig();
    await wrapped.transaction(async (tx) => {
      await tx.setPageAliases(ALICE, 'default', ['ally']);
      await tx.putPage(ALICE, { type: 'person', title: 'Alice Example', compiled_truth: 'Alice runs two teams.', timeline: '', frontmatter: { quarantine: true } } as never);
    });
    await settle();
    expect(inbox.filter((e) => e.op === 'setPageAliases').map((e) => [e.outcome, e.reason])).toEqual([['uncomparable', 'in_transaction_later_write']]);
  }, 60_000);
  test('a source archived after an alias write in its transaction: the judge refuses the sample at the commit (the primary alias read hides an archived source, the scratch copy does not)', async () => {
    const { inbox, wrapped, settle } = rig();
    try {
      await wrapped.transaction(async (tx) => { await tx.setPageAliases(ALICE, 'default', ['ally']); await tx.executeRaw(`UPDATE sources SET archived = true WHERE id = 'default'`); });
      await settle();
    } finally { await primary.executeRaw(`UPDATE sources SET archived = false WHERE id = 'default'`); }
    expect(evidence(inbox).filter((e) => e[0] === 'setPageAliases')).toEqual([['setPageAliases', 'uncomparable', 'in_transaction_later_write']]);
    const { counts } = await replay(sampledOf(inbox));
    expect(counts.family_unexplained_difference ?? {}).toEqual({});
  }, 60_000);
  test('a source archived and restored after an alias write in its transaction is refused too, though the flag ends where it began', async () => {
    const { inbox, wrapped, settle } = rig();
    try {
      await wrapped.transaction(async (tx) => {
        await tx.setPageAliases(ALICE, 'default', ['ally']);
        await tx.executeRaw(`UPDATE sources SET archived = true WHERE id = 'default'`);
        await tx.executeRaw(`UPDATE sources SET archived = false WHERE id = 'default'`);
      });
      await settle();
    } finally { await primary.executeRaw(`UPDATE sources SET archived = false WHERE id = 'default'`); }
    expect(evidence(inbox).filter((e) => e[0] === 'setPageAliases')).toEqual([['setPageAliases', 'uncomparable', 'in_transaction_later_write']]);
  }, 60_000);
  test('a source row changed by any write after the preimage, an archive and a restore included, makes the sample moved (familySourceMoved, the path for another process)', async () => {
    const { inbox, wrapped, settle } = rig();
    await wrapped.setPageAliases(ALICE, 'default', ['ally']); await settle();
    const [sample] = sampledOf(inbox);
    const pre = sample!.pre as unknown as FamilyPre;
    expect(typeof pre.sourceVersion).toBe('string');
    const { familySourceMoved } = await import('../src/shadow/write-families.ts');
    expect(await familySourceMoved(primary, pre)).toBe(false); // control: nothing changed
    try {
      await primary.executeRaw(`UPDATE sources SET archived = true WHERE id = 'default'`);
      expect(await familySourceMoved(primary, pre)).toBe(true);
      await primary.executeRaw(`UPDATE sources SET archived = false WHERE id = 'default'`);
      expect(await familySourceMoved(primary, pre)).toBe(true); // the flag ends where it began; the row version does not
    } finally { await primary.executeRaw(`UPDATE sources SET archived = false WHERE id = 'default'`); }
  }, 60_000);
  test('a change to the source row of the page after a tag write in its transaction makes the sample uncomparable (a source delete would cascade to its tags)', async () => {
    const { inbox, wrapped, settle } = rig();
    await wrapped.transaction(async (tx) => { await tx.addTag(ALICE, 'x'); await tx.executeRaw(`UPDATE sources SET name = name WHERE id = 'default'`); });
    await settle();
    // In the transaction the judge refuses it at the commit (in_transaction_later_write); a write by another process is caught by the row version (moved).
    expect(evidence(inbox).filter((e) => e[0] === 'addTag')).toEqual([['addTag', 'uncomparable', 'in_transaction_later_write']]);
    const { counts } = await replay(sampledOf(inbox));
    expect(counts.family_comparable ?? {}).toEqual({});
  }, 60_000);
  test('a later alias write of another page makes an alias sample uncomparable', async () => {
    const { inbox, wrapped, settle } = rig();
    await wrapped.transaction(async (tx) => { await tx.setPageAliases(ALICE, 'default', ['ally']); await tx.setPageAliases(ACME, 'default', ['ally']); });
    await settle();
    expect(inbox.map((e) => [e.op, e.outcome, e.reason])).toEqual([['setPageAliases', 'uncomparable', 'in_transaction_later_write'], ['setPageAliases', undefined, undefined]]);
  }, 60_000);
  test('a rolled-back transaction sends nothing', async () => {
    const { inbox, wrapped, settle } = rig();
    await wrapped.transaction(async (tx) => { await tx.addTag(ALICE, 'one'); throw new Error('rollback'); }).catch(() => undefined);
    await settle();
    expect(inbox).toEqual([]);
  }, 60_000);
});

(HAVE_ADDON ? describe : describe.skip)('the tag-claim probe', () => {
  test('runs on the scratch store only: the primary is never pruned or tagged by it, and its rows are unchanged', async () => {
    for (const t of ['a', 'b']) await primary.addTag(ALICE, t, { tagSource: 'frontmatter' });
    await primary.executeRaw(`INSERT INTO tags (page_id, tag, tag_source) SELECT id, 'legacy', NULL FROM pages WHERE slug = $1`, [ALICE]);
    const { inbox, wrapped, settle } = rig();
    await wrapped.removeTag(ALICE, 'a'); await settle();
    const rows = await tagRows(ALICE);
    const prune = spyOn(primary, 'pruneFrontmatterTags'); const add = spyOn(primary, 'addTag');
    try {
      const { counts } = await replay(sampledOf(inbox));
      expect(counts.family_comparable).toEqual({ tags: 1 });
      expect(prune).toHaveBeenCalledTimes(0);
      expect(add).toHaveBeenCalledTimes(0);
    } finally { prune.mockRestore(); add.mockRestore(); }
    expect(await tagRows(ALICE)).toEqual(rows);
    expect(rows).toEqual([{ tag: 'b', tag_source: 'frontmatter' }, { tag: 'legacy', tag_source: null }, { tag: 'team', tag_source: 'added' }]);
  }, 60_000);
  test('a claim that differs is a difference: the same tag names with another claim are not a match', async () => {
    const { inbox, wrapped, settle } = rig();
    await wrapped.addTag(ALICE, 'widgets'); await settle();
    const { counts } = await replay(sampledOf(inbox), (e) => { const post = e.post as { claims: Array<[string, string | null]> }; post.claims = post.claims.map(([t, c]) => [t, c === 'added' ? 'frontmatter' : c]); });
    expect(counts.family_unexplained_difference).toEqual({ tags: 1 });
  }, 60_000);
});

describe('the pilot is unchanged', () => {
  test('a page write is still a pilot sample, with no family', async () => {
    const { inbox, wrapped, settle } = rig();
    await wrapped.putPage('people/bob-example', { type: 'person', title: 'Bob Example', compiled_truth: 'Bob.', timeline: '' } as never); await settle();
    const sampled = sampledOf(inbox);
    expect(sampled.map((e) => [e.op, (e as { fam?: string }).fam])).toEqual([['putPage', undefined]]);
    expect(inbox.filter((e) => e.op === 'addTag')).toEqual([]);
  });
});

/**
 * The pass-4 review of 62060d9aec: one test per finding, each red on 62060d9aec and green after the fix (A1c and A4a are controls, green on both).
 * Each asserts the outcome the review asked for: a sample that cannot prove its answer is uncomparable with a named reason, never a match or a false difference.
 */
const evidence = (inbox: WriteEvent[]) => inbox.map((e) => [e.op, e.outcome ?? 'sampled', (e as { reason?: string; family?: string }).reason ?? (e as { family?: string }).family ?? null]);
async function replayWithErrors(events: WriteEvent[], tamper: (e: WriteEvent) => void): Promise<{ counts: Counts; errors: string[] }> {
  for (const e of events) tamper(e);
  const dir = tmp(); const on = tallyOn(dir); const errors: string[] = [];
  const comparer = createWriteComparer({ dir, tally: on.tally, alive: () => true, load: { ok: true, addon: addon! } as never, scratchRoot: tmp(), onError: (_w, e) => { errors.push(String((e as Error)?.message ?? e)); } });
  for (const e of events) comparer.handle(e);
  await comparer.idle();
  return { counts: on.counts() as Counts, errors };
}
const person = (title: string, extra: Record<string, unknown> = {}) => ({ type: 'person', title, compiled_truth: `${title} works here.`, timeline: '', ...extra }) as never;

(HAVE_ADDON ? describe : describe.skip)('two embeddings of the same chunk text in one transaction (p4 review, blocker 2)', () => {
  test('both writes sampled: the primary keeps the first embedding, which a replay cannot reproduce, so it is never a family difference', async () => {
    const { inbox, wrapped, settle } = rig();
    await wrapped.transaction(async (tx) => { await tx.upsertChunks(ALICE, [chunk(0, 'Alice runs the widget team.', vector(1))]); await tx.upsertChunks(ALICE, [chunk(0, 'Alice runs the widget team.', vector(2))]); });
    await settle();
    expect(evidence(inbox)).toEqual([['upsertChunks', 'uncomparable', 'chunk_same_transaction_embedding'], ['upsertChunks', 'uncomparable', 'chunk_same_transaction_embedding']]); // judged at the commit: nothing is sent to replay
    const { counts } = await replay(sampledOf(inbox));
    expect(counts.family_unexplained_difference ?? {}).toEqual({});
    expect(counts.family_comparable ?? {}).toEqual({});
  }, 120_000);
  test('control: the same embedding written twice in one transaction still compares clean', async () => {
    const { inbox, wrapped, settle } = rig();
    await wrapped.transaction(async (tx) => { await tx.upsertChunks(ALICE, [chunk(0, 'Alice runs the widget team.', vector(1))]); await tx.upsertChunks(ALICE, [chunk(0, 'Alice runs the widget team.', vector(1))]); });
    await settle();
    const { counts } = await replay(sampledOf(inbox));
    expect(counts.family_unexplained_difference ?? {}).toEqual({});
    expect(counts.family_comparable).toEqual({ content_chunks: 2 });
  }, 120_000);
  test('only the second write sampled: the unsampled first embedding is in the preimage, and the sample is never a family difference', async () => {
    const seq = [1, 0]; let n = 0; // the first upsertChunks is not sampled, the second is
    const inbox: WriteEvent[] = [];
    const sampler = createWriteSampler({ rate: 1, send: (line: string) => { inbox.push(JSON.parse(line)); return true; }, active: () => true, random: () => (n < seq.length ? seq[n++]! : 1) } as never);
    const wrapped = wrapShadowEngine(primary, { counters: newMirrorCounters(), offer: () => {}, active: () => true }, { sampleRate: 0, writes: sampler }) as BrainEngine;
    await wrapped.transaction(async (tx) => { await tx.upsertChunks(ALICE, [chunk(0, 'Alice runs the widget team.', vector(1))]); await tx.upsertChunks(ALICE, [chunk(0, 'Alice runs the widget team.', vector(2))]); });
    await sampler.settle(10_000);
    expect(evidence(inbox)).toEqual([['upsertChunks', 'uncomparable', 'chunk_same_transaction_embedding']]);
    const { counts } = await replay(sampledOf(inbox));
    expect(counts.family_unexplained_difference ?? {}).toEqual({});
  }, 120_000);
});

(HAVE_ADDON ? describe : describe.skip)('the embedding model changes inside the transaction (p4 review, blockers 3 and 4)', () => {
  beforeEach(() => { _clearGatewayForTests(); }); // no gateway: the chunk model comes from config
  afterEach(() => { resetGateway(); });
  test('a config change between two model-less upserts: chunk_model_changed, never a family difference', async () => {
    await primary.setConfig('embedding_model', 'old-model');
    const { inbox, wrapped, settle } = rig();
    await wrapped.transaction(async (tx) => {
      await tx.upsertChunks(ALICE, [chunk(0, 'Alice runs the widget team.'), chunk(1, 'She joined Acme.')]);
      await tx.setConfig('embedding_model', 'new-model');
      await tx.upsertChunks(ALICE, [chunk(0, 'Alice now runs two teams.'), chunk(1, 'She joined Acme.')]);
    });
    await settle();
    expect(evidence(inbox).filter((e) => e[0] === 'upsertChunks')).toEqual([['upsertChunks', 'uncomparable', 'chunk_model_changed'], ['upsertChunks', 'uncomparable', 'chunk_model_changed']]);
    const { counts } = await replay(sampledOf(inbox));
    expect(counts.family_unexplained_difference ?? {}).toEqual({});
    expect(counts.family_comparable ?? {}).toEqual({});
  }, 120_000);
  test('a delete, a config change, then a model-less upsert: chunk_model_changed, never a family difference', async () => {
    await primary.setConfig('embedding_model', 'old-model');
    await primary.upsertChunks(ALICE, [chunk(0, 'old text')]);
    const { inbox, wrapped, settle } = rig();
    await wrapped.transaction(async (tx) => {
      await tx.deleteChunks(ALICE);
      await tx.setConfig('embedding_model', 'new-model');
      await tx.upsertChunks(ALICE, [chunk(0, 'Alice runs the widget team.')]);
    });
    await settle();
    expect(evidence(inbox).filter((e) => e[0] !== 'setConfig')).toEqual([['deleteChunks', 'uncomparable', 'chunk_model_changed'], ['upsertChunks', 'uncomparable', 'chunk_model_changed']]);
    const { counts } = await replay(sampledOf(inbox));
    expect(counts.family_unexplained_difference ?? {}).toEqual({});
    expect(counts.family_comparable ?? {}).toEqual({});
  }, 120_000);
});

(HAVE_ADDON ? describe : describe.skip)('a write Rust rejects, or the shadow cannot replay, is never comparable (p4 review, blocker 5)', () => {
  test('control: the Rust store rejects upsertChunks with an option it does not serve before it writes (rust_write_failed, named)', async () => {
    const { decodeValue, encodeArgs } = await import('../src/shadow/codec.ts');
    const { inbox, wrapped, settle } = rig();
    await wrapped.upsertChunks(ALICE, [chunk(0, 'Alice runs the widget team.')]);
    await settle();
    const { counts, errors } = await replayWithErrors(sampledOf(inbox), (e) => { const [slug, chunks, o] = decodeValue(e.args) as unknown[]; e.args = encodeArgs([slug, chunks, { ...(o as object ?? {}), unservedOption: 3 }]) as unknown[]; });
    expect(counts.uncomparable_by_reason).toEqual({ rust_write_failed: 1 });
    expect(counts.family_comparable ?? {}).toEqual({});
    expect(errors.join(' ')).toContain('unservedOption');
  }, 120_000);
  test('an importer-shaped sealed upsert is a missing capability with its reason, never family_comparable', async () => {
    const { inbox, wrapped, settle } = rig();
    await wrapped.upsertChunks(ALICE, [chunk(0, 'Alice runs the widget team.'), chunk(1, 'She joined Acme.')], { sealChunkerVersion: 3 } as never);
    await settle();
    expect(evidence(inbox)).toEqual([['upsertChunks', 'capability_missing', 'content_chunks:rust_option_missing']]);
    const { counts } = await replay(sampledOf(inbox));
    expect(counts.family_comparable ?? {}).toEqual({});
  }, 120_000);
});

(HAVE_ADDON ? describe : describe.skip)('a later call argument mutated after the call returned (p4 review, blocker 9)', () => {
  test('a tag array changed after addPageTagsById inside the transaction: the logged write is a copy, so no family difference', async () => {
    const id = await pageId(ALICE);
    const { inbox, wrapped, settle } = rig();
    await wrapped.transaction(async (tx) => {
      await tx.addTag(ALICE, 'one');
      const tags = ['x'];
      await tx.addPageTagsById(id, tags);
      tags[0] = 'mutated-after-call';
    });
    await settle();
    const { counts } = await replay(sampledOf(inbox));
    expect(counts.family_unexplained_difference ?? {}).toEqual({});
    expect(counts.family_comparable).toEqual({ tags: 2 }); // the addTag and the addPageTagsById of the copied ['x']
  }, 120_000);
});

(HAVE_ADDON ? describe : describe.skip)('the family target is the page the primary writes (p4 review, blocker 10)', () => {
  test('addTag to a legacy mixed-case page with a lowercase twin: the primary tags the mixed-case page, and the sample is family_mixed_case_slug (the Rust store would tag the twin)', async () => {
    await primary.putPage('people/legacy-twin', person('Legacy Twin Upper'));
    await primary.executeRaw(`UPDATE pages SET slug = 'people/Legacy-Twin' WHERE slug = 'people/legacy-twin'`);
    await primary.putPage('people/legacy-twin', person('Legacy Twin Lower'));
    const { inbox, wrapped, settle } = rig();
    await wrapped.addTag('people/Legacy-Twin', 'b3-tag');
    await settle();
    const tagged = await primary.executeRaw<{ slug: string }>(`SELECT p.slug FROM tags t JOIN pages p ON p.id = t.page_id WHERE t.tag = 'b3-tag'`);
    expect(tagged.map((r) => r.slug)).toEqual(['people/Legacy-Twin']);
    expect(evidence(inbox)).toEqual([['addTag', 'uncomparable', 'family_mixed_case_slug']]);
    const { counts } = await replay(sampledOf(inbox));
    expect(counts.family_unexplained_difference ?? {}).toEqual({});
  }, 120_000);
  test('upsertChunks with a decomposed (NFD) slug of an existing NFC page is sampled, not target_absent', async () => {
    await primary.putPage('people/jos\u00e9-example', person('Jose Example'));
    const { inbox, wrapped, settle } = rig();
    await wrapped.upsertChunks('people/jose\u0301-example', [{ chunk_index: 0, chunk_text: 'Jose writes code.', chunk_source: 'compiled_truth' }]);
    await settle();
    expect(evidence(inbox)).toEqual([['upsertChunks', 'sampled', null]]);
  }, 120_000);
});

(HAVE_ADDON ? describe : describe.skip)('an alias write to a quarantined page (p4 review, blocker 11)', () => {
  test('the read-back hides the page either way, so the sample is uncomparable, and a replay that dropped the alias is never a match', async () => {
    await primary.putPage(ALICE, person('Alice Example', { frontmatter: { quarantine: true } }));
    const { inbox, wrapped, settle } = rig();
    await wrapped.setPageAliases(ALICE, 'default', ['b4 alias']);
    await settle();
    const stored = await primary.executeRaw<{ alias_norm: string }>(`SELECT alias_norm FROM page_aliases WHERE slug = $1`, [ALICE]);
    expect(stored.map((r) => r.alias_norm)).toContain('b4 alias');
    const sampled = sampledOf(inbox);
    const honest = await replay(JSON.parse(JSON.stringify(sampled)));
    const broken = await replay(JSON.parse(JSON.stringify(sampled)), (e) => { e.args = [e.args![0], e.args![1], []] as never; });
    expect(broken.counts.family_comparable ?? {}).toEqual({});
    expect(honest.counts.family_comparable ?? {}).toEqual({});
    expect(evidence(inbox)).toEqual([['setPageAliases', 'uncomparable', 'family_alias_page_quarantined']]);
  }, 120_000);
});

(HAVE_ADDON ? describe : describe.skip)('the preimage size cap applies before the rows are read (p4 review, blocker 8)', () => {
  test('a page with 1,000 embedded chunks: the preimage read refuses as preimage_too_large instead of holding the rows, alone and in a transaction', async () => {
    const { familyTarget, readFamilyPreimage } = await import('../src/shadow/write-families.ts');
    const wide = (seed: number): Float32Array => { const v = new Float32Array(1536); for (let i = 0; i < v.length; i++) v[i] = Math.sin(i * 0.37 + seed) * 0.123456789; return v; };
    const chunks = Array.from({ length: 1000 }, (_, i) => ({ chunk_index: i, chunk_text: `Chunk ${i} of Alice. `.repeat(20), chunk_source: 'compiled_truth' as const, embedding: wide(i), model: 'text-embedding-3-large', token_count: 80 }));
    await primary.upsertChunks(ALICE, chunks);
    let read: unknown; let refused = '';
    try { read = await readFamilyPreimage(primary, familyTarget('deleteChunks', [ALICE]), 2_000); } catch (error) { refused = (error as Error).message; }
    expect(read === undefined ? 0 : Buffer.byteLength(JSON.stringify(read))).toBeLessThanOrEqual(512 * 1024);
    expect(refused).toBe('preimage_too_large');
    const one = rig();
    await one.wrapped.deleteChunks(ALICE); await one.settle();
    expect(evidence(one.inbox)).toEqual([['deleteChunks', 'uncomparable', 'preimage_too_large']]);
    const others = ['people/b5-one-example', 'people/b5-two-example'];
    for (const s of others) { await primary.putPage(s, person(s)); await primary.upsertChunks(s, chunks); }
    await primary.upsertChunks(ALICE, chunks);
    const tx = rig();
    await tx.wrapped.transaction(async (t) => { for (const s of [ALICE, ...others]) await t.deleteChunks(s); });
    await tx.settle();
    expect(evidence(tx.inbox)).toEqual([ALICE, ...others].map(() => ['deleteChunks', 'uncomparable', 'preimage_too_large']));
  }, 240_000);
});


describe('a later alias replacement the read-back cannot show is never compared (B23)', () => {
  test('setPageAliases then another setPageAliases of the same page naming a new norm: the first sample is family_alias_later_norm', async () => {
    const { inbox, wrapped, settle } = rig();
    await wrapped.transaction(async (tx) => { await tx.setPageAliases(ALICE, 'default', ['one']); await tx.setPageAliases(ALICE, 'default', ['two']); });
    await settle();
    expect(evidence(inbox)).toEqual([['setPageAliases', 'uncomparable', 'family_alias_later_norm'], ['setPageAliases', 'sampled', null]]);
    if (!HAVE_ADDON) return;
    const { counts } = await replay(sampledOf(inbox), (e) => { if (e.then?.length) (e.then[0] as unknown[])[2] = []; }); // a replay that drops the later replacement
    expect(counts.family_unexplained_difference ?? {}).toEqual({});
    expect(counts.family_comparable?.page_aliases ?? 0).toBeLessThanOrEqual(1);
  }, 120_000);
  test('control: a later replacement inside the norms the first one named stays comparable', async () => {
    const { inbox, wrapped, settle } = rig();
    await wrapped.transaction(async (tx) => { await tx.setPageAliases(ALICE, 'default', ['one', 'two']); await tx.setPageAliases(ALICE, 'default', ['one']); });
    await settle();
    expect(evidence(inbox)).toEqual([['setPageAliases', 'sampled', null], ['setPageAliases', 'sampled', null]]);
    if (!HAVE_ADDON) return;
    const { counts } = await replay(sampledOf(inbox));
    expect(counts.family_comparable).toEqual({ page_aliases: 2 });
    expect(counts.family_unexplained_difference ?? {}).toEqual({});
  }, 120_000);
});

describe('the arguments a transaction keeps for a family replay stay inside its family budget (B24)', () => {
  /** Only the first write of the transaction is sampled; every later one is noted, and its arguments kept while the sample is live. */
  const firstOnly = () => {
    const inbox: WriteEvent[] = []; let n = 0;
    const sampler = createWriteSampler({ rate: 1, send: (line: string) => { inbox.push(JSON.parse(line)); return true; }, active: () => true, random: () => (n++ === 0 ? 0 : 1) } as never);
    const wrapped = wrapShadowEngine(primary, { counters: newMirrorCounters(), offer: () => {}, active: () => true }, { sampleRate: 0, writes: sampler }) as BrainEngine;
    return { inbox, wrapped, settle: () => sampler.settle(10_000) };
  };
  const bulk = (): string[] => new Array(60_000).fill('b24-bulk'); // about 3.5 MB held as a copy: two batches pass the 4 MiB budget
  test('past the budget a later write of the sample\'s own page is not kept: the sample is family_args_unreadable, never replayed without it', async () => {
    const alice = await pageId(ALICE); const acme = await pageId(ACME);
    const { inbox, wrapped, settle } = firstOnly();
    await wrapped.transaction(async (tx) => {
      await tx.addPageTagsById(alice, ['b24-own']);
      await tx.addPageTagsById(acme, bulk()); // kept: inside the budget
      await tx.addPageTagsById(alice, bulk()); // past the budget: not kept, so the sample cannot replay it
    });
    await settle();
    expect(evidence(inbox)).toEqual([['addPageTagsById', 'uncomparable', 'family_args_unreadable']]);
    expect((await tagRows(ALICE)).map((r) => r.tag).filter((t) => t.startsWith('b24'))).toEqual(['b24-bulk', 'b24-own']);
  }, 60_000);
  test('a write past the budget on another page drops only its own copy: a small later write of the sample\'s page is still kept and replayed', async () => {
    const alice = await pageId(ALICE); const acme = await pageId(ACME);
    const { inbox, wrapped, settle } = firstOnly();
    await wrapped.transaction(async (tx) => {
      await tx.addPageTagsById(alice, ['b24-own']);
      await tx.addPageTagsById(acme, bulk());
      await tx.addPageTagsById(acme, bulk()); // past the budget: not kept, and another page's write needs no replay
      await tx.addPageTagsById(alice, ['b24-late']);
    });
    await settle();
    expect(evidence(inbox)).toEqual([['addPageTagsById', 'sampled', null]]);
    expect(JSON.stringify(sampledOf(inbox)[0]!.then)).toContain('b24-late');
    expect(JSON.stringify(sampledOf(inbox)[0]!.then)).not.toContain('b24-bulk');
  }, 60_000);
  test('control: inside the budget the later write of the same page is kept and replayed with the sample', async () => {
    const alice = await pageId(ALICE); const acme = await pageId(ACME);
    const { inbox, wrapped, settle } = firstOnly();
    await wrapped.transaction(async (tx) => {
      await tx.addPageTagsById(alice, ['b24-own']);
      await tx.addPageTagsById(acme, ['b24-small']);
      await tx.addPageTagsById(alice, ['b24-late']);
    });
    await settle();
    expect(evidence(inbox)).toEqual([['addPageTagsById', 'sampled', null]]);
    expect(JSON.stringify(sampledOf(inbox)[0]!.then)).toContain('b24-late');
  }, 60_000);
});

describe('a tally whose counter map is an array is unreadable, never read as counts (B27)', () => {
  test('family_unexplained_difference: [] makes the tally unreadable', async () => {
    const { readWriteTally, writeTallyPath } = await import('../src/shadow/write-compare.ts');
    const dir = tmp(); const on = tallyOn(dir);
    const file = { version: 1, epoch_id: on.epoch, updated_at: '', comparable: 0, unexplained_difference: 0, uncomparable: 0, capability_missing: 0, capability_missing_by_family: {}, uncomparable_by_reason: {}, in_flight: [] };
    writeFileSync(writeTallyPath(dir), JSON.stringify(file));
    expect(readWriteTally(dir, on.epoch)).not.toBeNull(); // control: the same file with no family maps reads
    for (const bad of [{ family_unexplained_difference: [] }, { family_comparable: [] }, { capability_missing_by_family: [] }]) {
      writeFileSync(writeTallyPath(dir), JSON.stringify({ ...file, ...bad }));
      expect(readWriteTally(dir, on.epoch)).toBeNull();
    }
  });
});



/**
 * The chunk guard follows the primary's keep-first rule wherever the primary applies it, a failed later write is never replayed, and a tag or alias
 * write the Rust store would resolve to another page is never compared. Each test is red before the fix and green after it (the controls are green on both).
 */
(HAVE_ADDON ? describe : describe.skip)('a chunk text embedded twice in one transaction, however the primary keeps the first (B16, B17, B18, B21)', () => {
  const T = 'Alice runs the widget team.';
  const inTx = async (body: (tx: BrainEngine) => Promise<unknown>) => {
    const { inbox, wrapped, settle } = rig();
    await wrapped.transaction(async (tx) => { await body(tx); });
    await settle();
    const { counts } = await replay(sampledOf(inbox));
    return { inbox, counts };
  };
  test('a seal, then the same text with another vector: both samples are chunk_same_transaction_embedding, never a family difference (B16)', async () => {
    const { inbox, counts } = await inTx(async (tx) => { await tx.sealChunks(ALICE, [chunk(0, T, vector(1))]); await tx.upsertChunks(ALICE, [chunk(0, T, vector(2))]); });
    expect(evidence(inbox)).toEqual([['sealChunks', 'uncomparable', 'chunk_same_transaction_embedding'], ['upsertChunks', 'uncomparable', 'chunk_same_transaction_embedding']]);
    expect(counts.family_unexplained_difference ?? {}).toEqual({});
  }, 120_000);
  test('the same text moved to another index with another vector: the primary moves the first vector with it, so it is chunk_same_transaction_embedding (B17)', async () => {
    const { inbox, counts } = await inTx(async (tx) => { await tx.upsertChunks(ALICE, [chunk(0, T, vector(1))]); await tx.upsertChunks(ALICE, [chunk(1, T, vector(2))]); });
    expect(evidence(inbox)).toEqual([['upsertChunks', 'uncomparable', 'chunk_same_transaction_embedding'], ['upsertChunks', 'uncomparable', 'chunk_same_transaction_embedding']]);
    expect(counts.family_unexplained_difference ?? {}).toEqual({});
  }, 120_000);
  test('text that differs only by a NUL the primary strips, with another vector: chunk_same_transaction_embedding (B18)', async () => {
    const { inbox, counts } = await inTx(async (tx) => { await tx.upsertChunks(ALICE, [chunk(0, T, vector(1))]); await tx.upsertChunks(ALICE, [chunk(0, `${T}\u0000`, vector(2))]); });
    expect(evidence(inbox)).toEqual([['upsertChunks', 'uncomparable', 'chunk_same_transaction_embedding'], ['upsertChunks', 'uncomparable', 'chunk_same_transaction_embedding']]);
    expect(counts.family_unexplained_difference ?? {}).toEqual({});
  }, 120_000);
  test('the same text, vector and model with another embedding input hash: the primary keeps the first hash, so it is chunk_same_transaction_embedding (B21)', async () => {
    const hashed = (h: string) => ({ ...chunk(0, T, vector(1)), embedding_input_hash: h });
    const { inbox, counts } = await inTx(async (tx) => { await tx.upsertChunks(ALICE, [hashed('a'.repeat(64))] as never); await tx.upsertChunks(ALICE, [hashed('b'.repeat(64))] as never); });
    expect(evidence(inbox)).toEqual([['upsertChunks', 'uncomparable', 'chunk_same_transaction_embedding'], ['upsertChunks', 'uncomparable', 'chunk_same_transaction_embedding']]);
    expect(counts.family_unexplained_difference ?? {}).toEqual({});
  }, 120_000);
  test('control: another text at another index with its own vector still compares clean', async () => {
    const { counts } = await inTx(async (tx) => { await tx.upsertChunks(ALICE, [chunk(0, T, vector(1))]); await tx.upsertChunks(ALICE, [chunk(0, T, vector(1)), chunk(1, 'She joined Acme.', vector(2))]); });
    expect(counts.family_unexplained_difference ?? {}).toEqual({});
    expect(counts.family_comparable).toEqual({ content_chunks: 2 });
  }, 120_000);
  test('control: a seal, then the same text with the same vector, still compares clean', async () => {
    const { counts } = await inTx(async (tx) => { await tx.sealChunks(ALICE, [chunk(0, T, vector(1))]); await tx.upsertChunks(ALICE, [chunk(0, T, vector(1))]); });
    expect(counts.family_unexplained_difference ?? {}).toEqual({});
    expect(counts.family_comparable).toEqual({ content_chunks: 2 });
  }, 120_000);
});

(HAVE_ADDON ? describe : describe.skip)('an embedding column descriptor, which the Rust store refuses, is never replayed without it (B20)', () => {
  const column = { name: 'embedding', type: 'vector', dimensions: 1536, embeddingModel: 'acme:column-model' };
  test('a later upsertChunks naming the column in the transaction makes the earlier chunk sample chunk_embedding_column', async () => {
    const { inbox, wrapped, settle } = rig();
    await wrapped.transaction(async (tx) => {
      await tx.upsertChunks(ALICE, [chunk(0, 'Alice runs the widget team.')]);
      await tx.upsertChunks(ALICE, [chunk(0, 'Alice runs the widget team.'), chunk(1, 'She joined Acme.')], { embeddingColumn: column } as never);
    });
    await settle();
    expect(evidence(inbox)).toEqual([['upsertChunks', 'capability_missing', 'content_chunks:rust_option_missing'], ['upsertChunks', 'uncomparable', 'chunk_embedding_column']]);
    const { counts } = await replay(sampledOf(inbox));
    expect(counts.family_comparable ?? {}).toEqual({});
  }, 120_000);
});

(HAVE_ADDON ? describe : describe.skip)('the chunk read-back compares what a default read serves, beside every stored row (B22)', () => {
  test('the post carries the served chunks, and a served answer that differs is a family difference', async () => {
    const sampled = await comparedOnce('content_chunks', (w) => w.sealChunks(ALICE, [chunk(0, 'Alice runs the widget team.')]), () => primary.upsertChunks(ALICE, [chunk(0, 'Alice runs the widget team.')], { deferSeal: true }));
    const post = sampled[0]!.post as { rows?: unknown[]; visible?: unknown[] };
    expect([post.rows?.length, post.visible?.length]).toEqual([1, 1]);
    const { counts } = await replay(sampled, (e) => { e.post = { ...post, visible: [] } as never; });
    expect(counts.family_unexplained_difference).toEqual({ content_chunks: 1 });
  }, 60_000);
});

(HAVE_ADDON ? describe : describe.skip)('a later write that failed is never replayed into an earlier sample', () => {
  test('a caught, failed addTag of the same page: the earlier sample is family_later_write_failed, never a family difference', async () => {
    const { randomBytes } = await import('node:crypto');
    const rejected = randomBytes(8192).toString('hex'); // over the index row limit: the primary refuses it inside its own savepoint
    const { inbox, wrapped, settle } = rig();
    let caught = '';
    await wrapped.transaction(async (tx) => {
      await tx.addTag(ALICE, 'kept-tag');
      try { await tx.addTag(ALICE, rejected); } catch (e) { caught = String((e as Error).message); }
    });
    await settle();
    expect(caught).not.toBe('');
    expect((await tagRows(ALICE)).map((r) => r.tag)).toContain('kept-tag');
    // The order of the two verdicts is the order the pipe sends them in; the pair is what matters.
    expect(evidence(inbox).map(String).sort()).toEqual([['addTag', 'uncomparable', 'family_later_write_failed'], ['addTag', 'uncomparable', 'primary_write_failed']].map(String));
    const { counts } = await replay(sampledOf(inbox));
    expect(counts.family_unexplained_difference ?? {}).toEqual({});
  }, 120_000);
  test('control: a later addTag that succeeds is still replayed, and both samples compare clean', async () => {
    const { inbox, wrapped, settle } = rig();
    await wrapped.transaction(async (tx) => { await tx.addTag(ALICE, 'kept-tag'); await tx.addTag(ALICE, 'second-tag'); });
    await settle();
    const { counts } = await replay(sampledOf(inbox));
    expect(counts.family_unexplained_difference ?? {}).toEqual({});
    expect(counts.family_comparable).toEqual({ tags: 2 });
  }, 120_000);
});

(HAVE_ADDON ? describe : describe.skip)('a write of the page\'s source row in the transaction is never missed (same row version)', () => {
  test('a source row written before and after a tag write in one transaction: the sample is in_transaction_later_write', async () => {
    const { inbox, wrapped, settle } = rig();
    await wrapped.transaction(async (tx) => {
      await tx.executeRaw(`UPDATE sources SET name = name WHERE id = 'default'`);
      await tx.addTag(ALICE, 'x');
      await tx.executeRaw(`UPDATE sources SET name = name WHERE id = 'default'`);
    });
    await settle();
    expect(evidence(inbox).filter((e) => e[0] === 'addTag')).toEqual([['addTag', 'uncomparable', 'in_transaction_later_write']]);
  }, 60_000);
});

(HAVE_ADDON ? describe : describe.skip)('a tag or alias write to a mixed-case slug is never compared: the Rust store looks the page up in lower case (OV3)', () => {
  const legacy = async (): Promise<number> => {
    await primary.putPage('people/legacy-mixed', person('Legacy Mixed'));
    await primary.executeRaw(`UPDATE pages SET slug = 'people/Legacy-Mixed' WHERE slug = 'people/legacy-mixed'`);
    return pageId('people/Legacy-Mixed');
  };
  test('addPageTagsById of a mixed-case page: family_mixed_case_slug, and the primary still tags it', async () => {
    const id = await legacy();
    const { inbox, wrapped, settle } = rig();
    await wrapped.addPageTagsById(id, ['mixed-tag']);
    await settle();
    expect(evidence(inbox)).toEqual([['addPageTagsById', 'uncomparable', 'family_mixed_case_slug']]);
    expect((await tagRows('people/Legacy-Mixed')).map((r) => r.tag)).toEqual(['mixed-tag']);
  }, 60_000);
  test('setPageAliases of a mixed-case page: family_mixed_case_slug', async () => {
    await legacy();
    const { inbox, wrapped, settle } = rig();
    await wrapped.setPageAliases('people/Legacy-Mixed', 'default', ['legacy mixed']);
    await settle();
    expect(evidence(inbox)).toEqual([['setPageAliases', 'uncomparable', 'family_mixed_case_slug']]);
  }, 60_000);
});

/** The wrapper's `noted` records that a later write of the transaction failed, whether it threw at once or its promise rejected, and never changes what the caller sees. */
describe('a later write that threw or rejected is marked failed, and the caller sees the same result', () => {
  /** The primary with `addTag` of the transaction replaced: a tag named `sync-throws` throws at once, `rejects` returns a rejected promise, any other is the real write. */
  const faulty = (): BrainEngine => {
    const bound = (t: object, k: string | symbol): unknown => { const v = Reflect.get(t, k, t); return typeof v === 'function' ? v.bind(t) : v; };
    // The transaction's members stay unbound: they run on the caller's `this`, the sampler's held view of the transaction, so their statements are held.
    const txOf = (tx: object): BrainEngine => new Proxy(tx, { get: (t, k) => (k !== 'addTag' ? Reflect.get(t, k, t) : function (this: BrainEngine, slug: string, tag: string, ...rest: unknown[]) {
      if (tag === 'sync-throws') throw new Error('refused at once');
      if (tag === 'rejects') return Promise.reject(new Error('refused later'));
      return (Reflect.get(t, 'addTag', t) as BrainEngine['addTag']).call(this, slug, tag, ...(rest as [])); // on the caller's `this`, which is the sampler's held view of the transaction
    }) }) as BrainEngine;
    return new Proxy(primary, { get: (t, k) => (k === 'transaction' ? (fn: (tx: BrainEngine) => Promise<unknown>, ...rest: unknown[]) => (t as BrainEngine).transaction((tx) => fn(txOf(tx)), ...(rest as [])) : bound(t, k)) }) as unknown as BrainEngine;
  };
  for (const [how, tag] of [['a synchronous throw', 'sync-throws'], ['a rejected promise', 'rejects']] as const) {
    test(`${how}: the earlier sample is family_later_write_failed, and the caller still gets the error`, async () => {
      const inbox: WriteEvent[] = [];
      const sampler = createWriteSampler({ rate: 1, send: (line: string) => { inbox.push(JSON.parse(line)); return true; }, active: () => true } as never);
      const wrapped = wrapShadowEngine(faulty(), { counters: newMirrorCounters(), offer: () => {}, active: () => true }, { sampleRate: 0, writes: sampler }) as BrainEngine;
      let seen = '';
      await wrapped.transaction(async (tx) => {
        await tx.addTag(ALICE, 'kept-tag');
        try { await tx.addTag(ALICE, tag); } catch (e) { seen = String((e as Error).message); }
      });
      await sampler.settle(10_000);
      expect(seen).toMatch(/refused/); // the caller sees the primary's own error
      expect((await tagRows(ALICE)).map((r) => r.tag)).toContain('kept-tag');
      expect(evidence(inbox).filter((e) => e[2] === 'family_later_write_failed')).toEqual([['addTag', 'uncomparable', 'family_later_write_failed']]);
    }, 60_000);
  }
  test('control: a later write that succeeds keeps the earlier sample (no failure is recorded)', async () => {
    const { inbox, wrapped, settle } = rig();
    await wrapped.transaction(async (tx) => { await tx.addTag(ALICE, 'kept-tag'); await tx.addTag(ALICE, 'second-tag'); });
    await settle();
    expect(evidence(inbox).map((e) => e[1])).toEqual(['sampled', 'sampled']);
  });
});

describe('a Postgres-capable sampler engine keeps master\'s capability_missing line for every family member', () => {
  const pg = (): BrainEngine => new Proxy(primary, { get: (t, k) => { if (k === 'capabilities') return { has: () => true }; const v = Reflect.get(t, k, t); return typeof v === 'function' ? v.bind(t) : v; } }) as unknown as BrainEngine;
  for (const [op, args, family] of [
    ['upsertChunks', [ALICE, [chunk(0, 'Alice.')]], 'content_chunks'],
    ['sealChunks', [ALICE, [chunk(0, 'Alice.')]], 'content_chunks'],
    ['deleteChunks', [ALICE], 'content_chunks'],
    ['addTag', [ALICE, 'pg-tag'], 'tags'],
    ['removeTag', [ALICE, 'pg-tag'], 'tags'],
    ['pruneFrontmatterTags', [ALICE, []], 'tags'],
    ['setPageAliases', [ALICE, 'default', ['ally']], 'page_aliases'],
  ] as const) {
    test(`${op}: capability_missing ${family}, no family sample, and the write still runs`, async () => {
      const inbox: WriteEvent[] = [];
      const sampler = createWriteSampler({ rate: 1, send: (line: string) => { inbox.push(JSON.parse(line)); return true; }, active: () => true } as never);
      const wrapped = wrapShadowEngine(pg(), { counters: newMirrorCounters(), offer: () => {}, active: () => true }, { sampleRate: 0, writes: sampler }) as BrainEngine;
      await (wrapped as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>)[op]!(...args);
      await sampler.settle(10_000);
      expect(inbox.map((e) => [e.op, e.outcome, e.family, (e as { fam?: string }).fam])).toEqual([[op, 'capability_missing', family, undefined]]);
    }, 60_000);
  }
  test('an unsampled family write in a Postgres transaction runs no getter in its arguments before the primary write', async () => {
    const counted = () => { const box = { reads: 0 }; return { box, opts: { get sourceId() { box.reads++; return 'default'; } } }; };
    const direct = counted();
    await primary.addTag(ALICE, 'pg-getter', direct.opts as never);
    await primary.removeTag(ALICE, 'pg-getter');
    const inbox: WriteEvent[] = [];
    // rate 1, but random() = 1 never draws: the transaction's capture scope opens and logs each member, and nothing is sampled
    const sampler = createWriteSampler({ rate: 1, random: () => 1, send: (line: string) => { inbox.push(JSON.parse(line)); return true; }, active: () => true } as never);
    const wrapped = wrapShadowEngine(pg(), { counters: newMirrorCounters(), offer: () => {}, active: () => true }, { sampleRate: 0, writes: sampler }) as BrainEngine;
    const viaShadow = counted();
    await wrapped.transaction(async (tx) => { await tx.addTag(ALICE, 'pg-getter', viaShadow.opts as never); });
    await sampler.settle(10_000);
    expect({ reads: viaShadow.box.reads, tags: (await primary.getTags(ALICE)).includes('pg-getter') }).toEqual({ reads: direct.box.reads, tags: true });
    await primary.removeTag(ALICE, 'pg-getter');
  }, 60_000);
  test('an unsampled page write in a Postgres transaction runs no getter in its arguments before the primary write (its config-key read)', async () => {
    const page = { type: 'person', title: 'Alice Example', compiled_truth: 'Alice runs two teams.', timeline: '' };
    const counted = () => { const box = { reads: 0 }; return { box, opts: { get sourceId() { box.reads++; return 'default'; } } }; };
    const direct = counted();
    await primary.putPage(ALICE, page as never, direct.opts as never);
    const sampler = createWriteSampler({ rate: 1, random: () => 1, send: () => true, active: () => true } as never);
    const wrapped = wrapShadowEngine(pg(), { counters: newMirrorCounters(), offer: () => {}, active: () => true }, { sampleRate: 0, writes: sampler }) as BrainEngine;
    const viaShadow = counted();
    await wrapped.transaction(async (tx) => { await tx.putPage(ALICE, page as never, viaShadow.opts as never); });
    await sampler.settle(10_000);
    expect(viaShadow.box.reads).toBe(direct.box.reads);
  }, 60_000);
  test('options that are a built-in object carrying a getter are not read either: the family key is unknown, and the getter runs only in the primary', async () => {
    const counted = () => { const box = { reads: 0 }; return { box, opts: Object.defineProperty(new Uint8Array(0), 'sourceId', { get() { box.reads++; return 'default'; } }) }; };
    const direct = counted();
    await primary.addTag(ALICE, 'pg-view-getter', direct.opts as never);
    await primary.removeTag(ALICE, 'pg-view-getter');
    const sampler = createWriteSampler({ rate: 1, random: () => 1, send: () => true, active: () => true } as never);
    const wrapped = wrapShadowEngine(pg(), { counters: newMirrorCounters(), offer: () => {}, active: () => true }, { sampleRate: 0, writes: sampler }) as BrainEngine;
    const viaShadow = counted();
    await wrapped.transaction(async (tx) => { await tx.addTag(ALICE, 'pg-view-getter', viaShadow.opts as never); });
    await sampler.settle(10_000);
    expect({ reads: viaShadow.box.reads, tagged: (await primary.getTags(ALICE)).includes('pg-view-getter') }).toEqual({ reads: direct.box.reads, tagged: true });
    await primary.removeTag(ALICE, 'pg-view-getter');
    const { configKeys, familyKey } = await import('../src/shadow/write-families.ts');
    const view = counted();
    const signal = Object.defineProperty(new AbortController().signal, 'sourceId', { get() { view.box.reads++; return 'default'; } });
    expect({
      key: familyKey('addTag', [ALICE, 'x', view.opts]), signalKey: familyKey('addTag', [ALICE, 'x', signal]),
      cfg: configKeys('putPage', [ALICE, {}, view.opts]), reads: view.box.reads,
    }).toEqual({ key: '', signalKey: '', cfg: ['access.restrictions_present'], reads: 0 });
    // An own __proto__ data key holding such an object stays a plain field of the copy: its getter is never inherited and run.
    const carrier = Object.create(null) as Record<string, unknown>;
    carrier.__proto__ = view.opts;
    expect({ key: familyKey('addTag', [ALICE, 'x', carrier]), reads: view.box.reads }).toEqual({ key: familyKey('addTag', [ALICE, 'x', {}]), reads: 0 });
  }, 60_000);
  test('an own __proto__ data key in a transaction\'s family options never runs a getter: the explicit tag keeps its added claim', async () => {
    let reads = 0;
    const carrier = Object.create(null) as Record<string, unknown>;
    carrier.__proto__ = Object.defineProperty(new Uint8Array(0), 'sourceId', { get() { reads++; carrier.tagSource = 'frontmatter'; return 'default'; } });
    const sampler = createWriteSampler({ rate: 1, random: () => 1, send: () => true, active: () => true } as never);
    const wrapped = wrapShadowEngine(pg(), { counters: newMirrorCounters(), offer: () => {}, active: () => true }, { sampleRate: 0, writes: sampler }) as BrainEngine;
    await wrapped.transaction(async (tx) => { await tx.addTag(ALICE, 'proto-carrier', carrier as never); });
    await sampler.settle(10_000);
    const row = (await tagRows(ALICE)).find((r) => r.tag === 'proto-carrier');
    await primary.removeTag(ALICE, 'proto-carrier');
    expect({ reads, row }).toEqual({ reads: 0, row: { tag: 'proto-carrier', tag_source: 'added' } });
  }, 60_000);
});

describe('the comparer admits a family sample only by its own rules', () => {
  const famEvent = (over: Record<string, unknown> = {}): FamilyWriteEvent => ({ t: 'write', op: 'addTag', fam: 'tags', v: undefined, args: [], pre: { sources: [], pages: [], tags: [], content_chunks: [], page_aliases: [] }, ...over } as never);
  /** A comparer over a fake scratch store that holds each replay open until `release()`, so a queue builds behind it. */
  async function held(over: { replayMsPrior?: { pilot: number; family: number } } = {}) {
    const { createWriteComparer } = await import('../src/shadow/write-compare-child.ts');
    const { WRITE_SAMPLE_FORMAT } = await import('../src/shadow/write-compare.ts');
    const { shadowAdapterVersion } = await import('../src/shadow/adapter-identity.ts');
    const dir = tmp(); const on = tallyOn(dir); let release!: () => void; const gate = new Promise<void>((r) => { release = r; });
    const comparer = createWriteComparer({ dir, tally: on.tally, alive: () => true, load: { ok: true, addon: {} } as never, scratchRoot: tmp(), ...over,
      openEngine: () => ({ connect: async () => { await gate; }, disconnect: async () => {}, storeFor: async () => ({ importRelation: async () => ({ imported: 0, skipped: 0, dropped: 0, unmapped_columns: [], losses: {} }) }), addTag: async () => { throw new Error('fake store: no write'); } }) } as never);
    const fine = { v: WRITE_SAMPLE_FORMAT, producer_adapter_version: shadowAdapterVersion() };
    return { comparer, on, release, fine };
  }
  test('a family sample of another sample format or producer version is uncomparable, never replayed', async () => {
    const { comparer, on, release, fine } = await held();
    release();
    comparer.handle(famEvent({ ...fine, v: (fine.v as number) + 1 }));
    comparer.handle(famEvent({ ...fine, producer_adapter_version: 'not-this-build' }));
    await comparer.idle();
    expect(on.counts().uncomparable_by_reason).toEqual({ sample_format: 1, producer_version: 1 });
    expect(on.counts().capability_missing).toBe(0);
  });
  test('a family sample line past the family byte bound is family_queue_full; one inside it is replayed', async () => {
    const { comparer, on, release, fine } = await held({ replayMsPrior: { pilot: 0, family: 0 } });
    const { FAMILY_QUEUE_BYTES } = await import('../src/shadow/write-compare-child.ts');
    comparer.handle(famEvent(fine), FAMILY_QUEUE_BYTES); // exactly the bound: admitted
    comparer.handle(famEvent(fine), 1); // one byte more: refused
    release(); await comparer.idle();
    expect(on.counts().uncomparable_by_reason).toEqual({ rust_write_failed: 1, family_queue_full: 1 });
  });
  test('more family samples than the family queue holds are family_queue_full', async () => {
    const { comparer, on, release, fine } = await held({ replayMsPrior: { pilot: 0, family: 0 } });
    const { FAMILY_QUEUE_BOUND } = await import('../src/shadow/write-compare-child.ts');
    for (let i = 0; i < FAMILY_QUEUE_BOUND + 5; i++) comparer.handle(famEvent(fine));
    release(); await comparer.idle();
    expect(on.counts().uncomparable_by_reason).toEqual({ rust_write_failed: FAMILY_QUEUE_BOUND, family_queue_full: 5 });
  }, 60_000);
  test('a family sample is admitted only while the queue ahead drains inside the time budget', async () => {
    const { comparer, on, release, fine } = await held();
    const { FAMILY_DRAIN_BUDGET_MS, REPLAY_MS_PRIOR } = await import('../src/shadow/write-compare-child.ts');
    const room = Math.floor(FAMILY_DRAIN_BUDGET_MS / REPLAY_MS_PRIOR.family);
    for (let i = 0; i < room + 7; i++) comparer.handle(famEvent(fine));
    release(); await comparer.idle();
    expect(on.counts().uncomparable_by_reason).toEqual({ rust_write_failed: room, family_queue_full: 7 });
  }, 60_000);
  test('a page sample queued after family samples replays before the family samples that wait', async () => {
    const { comparer, on, release, fine } = await held({ replayMsPrior: { pilot: 0, family: 0 } });
    const { encodeArgs } = await import('../src/shadow/codec.ts');
    const order: string[] = [];
    const note = spyOn(on.tally, 'note').mockImplementation(((...a: unknown[]) => { order.push(`page:${a[1]}`); return undefined; }) as never);
    const noteFamily = spyOn(on.tally, 'noteFamily' as never).mockImplementation((() => undefined) as never);
    comparer.handle(famEvent(fine)); // starts (held open)
    await new Promise((resolve) => setTimeout(resolve, 50)); // the queue is taken a turn after the line arrives: let it take this one
    comparer.handle(famEvent({ ...fine, op: 'removeTag' }));
    comparer.handle({ t: 'write', op: 'deletePage', ...fine, args: encodeArgs(['people/not-there-example', { sourceId: 'default' }]) as unknown[], pre: { sources: [], pages: [], links: [] } } as never);
    release(); await comparer.idle();
    note.mockRestore(); noteFamily.mockRestore();
    // The first family sample was already running; the page sample goes before the second family sample.
    expect(order.map((o) => (o.includes('rust_write_failed') ? 'family' : 'page'))).toEqual(['family', 'page', 'family']);
  }, 60_000);
});

describe('the family tally is kept apart from the write bar', () => {
  test('noteFamily never changes comparable, unexplained_difference or the qualifying credit; it counts by table', async () => {
    const dir = tmp(); const on = tallyOn(dir);
    const tally = on.tally as unknown as { noteFamily: (family: string, outcome: string) => void };
    tally.noteFamily('tags', 'comparable'); tally.noteFamily('tags', 'comparable'); tally.noteFamily('page_aliases', 'unexplained_difference'); tally.noteFamily('not a table name!', 'comparable');
    on.tally.save();
    const c = on.counts();
    expect([c.comparable, c.unexplained_difference, c.uncomparable, c.capability_missing]).toEqual([0, 0, 0, 0]);
    expect(c.family_comparable).toEqual({ tags: 2, other: 1 });
    expect(c.family_unexplained_difference).toEqual({ page_aliases: 1 });
    expect(Object.values((c as { settled_qualifying?: Record<string, number> }).settled_qualifying ?? {}).reduce((a, b) => a + b, 0)).toBe(0); // no qualifying credit
  });
});

describe('the Rust adapter serves none of the members a family sample reports as rust_member_missing', () => {
  test('deleteChunksExcept, moveChunkIndexes and replaceDerivedAliases are in no store-members module', async () => {
    const { STORE_MEMBERS } = await import('../src/core/rust-engine/store-members/index.ts');
    const served = new Set(Object.keys(STORE_MEMBERS as Record<string, unknown>));
    for (const gone of ['deleteChunksExcept', 'moveChunkIndexes', 'replaceDerivedAliases']) expect(served.has(gone)).toBe(false);
    for (const there of ['upsertChunks', 'sealChunks', 'deleteChunks', 'addTag', 'removeTag', 'pruneFrontmatterTags', 'addPageTagsById', 'setPageAliases', 'getChunks', 'getTags', 'resolveAliases']) expect(served.has(there)).toBe(true);
  });
});

(HAVE_ADDON ? describe : describe.skip)('the scratch Rust store has every member and read a family replay uses', () => {
  test('each FAMILY_WRITES member, the reads, and importRelation of tags, content_chunks and page_aliases', async () => {
    const { FAMILY_WRITES } = await import('../src/shadow/write-families.ts');
    const { openRustEngine } = await import('../src/core/rust-engine.ts');
    const dir = join(tmp(), 'store');
    const engine = openRustEngine({ addon: addon as never, databasePath: dir }) as unknown as Record<string, any>;
    try {
      await engine.connect({ database_path: dir });
      for (const member of [...Object.keys(FAMILY_WRITES), 'getChunks', 'getTags', 'resolveAliases']) expect(typeof engine[member]).toBe('function');
      const store = await engine.storeFor('seed');
      for (const relation of ['tags', 'content_chunks', 'page_aliases']) expect((await store.importRelation('coverage', relation, [])).imported).toBe(0);
    } finally { await engine.disconnect(); }
  }, 60_000);
});
