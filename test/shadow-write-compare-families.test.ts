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
 * Imports only modules that exist without the family code, so on a build without it every test fails on its own assertion.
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
import { MAX_READBACKS, copyArgs, createWriteSampler } from '../src/shadow/write-capture.ts';
import { createWriteComparer } from '../src/shadow/write-compare-child.ts';
import type { WriteEvent } from '../src/shadow/write-compare.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { fillSeedFixture } from './helpers/shadow-seed-fixture.ts';
import { tallyOn } from './helpers/shadow-write-compare-scenarios.ts';

const TARGET = detectAddonTarget();
const BUILT = join(import.meta.dir, '..', 'rust', 'target', 'addon', `gbrain_engine.${TARGET ?? 'unsupported'}.node`);
const HAVE_ADDON = TARGET !== null && existsSync(BUILT);
if (!HAVE_ADDON && (process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1' || process.env.GBRAIN_TEST_REQUIRE_RUST_ADDON === '1')) throw new Error(`GBRAIN_TEST_RUST_ADDON_REQUIRED=1 or GBRAIN_TEST_REQUIRE_RUST_ADDON=1 but ${BUILT} does not exist; run bun run rust:build`);

const NOW = new Date('2026-12-01T00:00:00Z');
const ALICE = 'people/alice-example';
const ACME = 'companies/acme-example';
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const tmp = (): string => { const d = mkdtempSync(join(tmpdir(), 'gbrain-write-families-')); dirs.push(d); return d; };

let primary: PGLiteEngine;
let addon: RustAddon | undefined;
beforeAll(async () => {
  primary = new PGLiteEngine(); await primary.connect({}); await primary.initSchema();
  if (HAVE_ADDON) addon = await loadRustAddon({ env: { GBRAIN_RUST_ENGINE_ADDON: BUILT } });
});
afterAll(async () => { await primary.disconnect(); });
beforeEach(async () => { await resetPgliteState(primary); await fillSeedFixture(primary); await primary.setConfig('search.contextual_retrieval', 'none'); });

/**
 * The primary behind the write sampler at rate 1; `inbox` holds what a serving process would send the child. `gen` is the family write counter.
 * Chunk writes are deferred in production (`chunk_family_deferred`); the rig turns the `chunkFamily` seam on so the kept chunk comparison stays tested,
 * and `chunkFamily: false` is the production sampler. Tag and alias writes are deferred too (`tag_alias_family_deferred`): `tagAliasFamily` works the same way.
 */
function rig(opts: { familyGeneration?: () => number; chunkFamily?: boolean; tagAliasFamily?: boolean; follow?: boolean } = {}) {
  const inbox: WriteEvent[] = [];
  const sampler = createWriteSampler({ rate: 1, chunkFamily: opts.chunkFamily ?? true, tagAliasFamily: opts.tagAliasFamily ?? true, send: (line: string) => { inbox.push(JSON.parse(line)); return true; }, active: () => true, ...(opts.familyGeneration ? { familyGeneration: opts.familyGeneration, generation: opts.familyGeneration } : {}) } as never);
  const sink = { counters: newMirrorCounters(), offer: () => {}, active: () => true };
  const wrapped = wrapShadowEngine(primary, sink, { sampleRate: 0, writes: sampler, ...(opts.follow ? { follow: { sink: { publish: () => {} } } } : {}) } as never) as BrainEngine;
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
  test('upsertChunks naming the embedding column with its own model: the replay stamps that model, which wins over the gateway on the primary', async () => {
    const column = { name: 'embedding', type: 'vector', dimensions: 1536, embeddingModel: 'acme:column-model' };
    const [e] = await comparedOnce('content_chunks', (w) => w.upsertChunks(ALICE, [chunk(0, 'Alice runs the widget team.'), chunk(1, 'She joined Acme.')], { embeddingColumn: column } as never));
    const stamped = (await primary.executeRaw<{ model: string }>('SELECT c.model FROM content_chunks c JOIN pages p ON p.id = c.page_id WHERE p.slug = $1', [ALICE])).map((r) => r.model);
    expect(stamped).toEqual(['acme:column-model', 'acme:column-model']);
    expect(JSON.stringify(e!.args)).not.toContain('embeddingColumn');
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
  test('chunk_embedding_column: a vector column the store does not keep', async () => {
    expect(await reasonOf((w) => w.upsertChunks(ALICE, [chunk(0, 'a')], { embeddingColumn: { name: 'embedding_voyage', dims: 1024 } } as never))).toEqual([['upsertChunks', 'uncomparable', 'chunk_embedding_column']]);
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
  test('a source archived after an alias write marks the sample moved: the primary alias read hides an archived source, the scratch copy does not', async () => {
    const { inbox, wrapped, settle } = rig();
    try {
      await wrapped.transaction(async (tx) => { await tx.setPageAliases(ALICE, 'default', ['ally']); await tx.executeRaw(`UPDATE sources SET archived = true WHERE id = 'default'`); });
      await settle();
    } finally { await primary.executeRaw(`UPDATE sources SET archived = false WHERE id = 'default'`); }
    const sampled = sampledOf(inbox);
    expect(sampled.map((e) => [e.op, e.moved])).toEqual([['setPageAliases', true]]);
    const { counts } = await replay(sampled);
    expect(counts.uncomparable_by_reason).toEqual({ moved: 1 });
    expect(counts.family_unexplained_difference ?? {}).toEqual({});
  }, 60_000);
  test('a source archived and restored after an alias write marks the sample moved, though the flag ends where it began', async () => {
    const { inbox, wrapped, settle } = rig();
    try {
      await wrapped.transaction(async (tx) => {
        await tx.setPageAliases(ALICE, 'default', ['ally']);
        await tx.executeRaw(`UPDATE sources SET archived = true WHERE id = 'default'`);
        await tx.executeRaw(`UPDATE sources SET archived = false WHERE id = 'default'`);
      });
      await settle();
    } finally { await primary.executeRaw(`UPDATE sources SET archived = false WHERE id = 'default'`); }
    const sampled = sampledOf(inbox);
    expect(sampled.map((e) => [e.op, e.moved])).toEqual([['setPageAliases', true]]);
    const { counts } = await replay(sampled);
    expect(counts.uncomparable_by_reason).toEqual({ moved: 1 });
  }, 60_000);
  test('a change to the source row of the page after a tag write marks the sample moved (a source delete would cascade to its tags)', async () => {
    const { inbox, wrapped, settle } = rig();
    await wrapped.transaction(async (tx) => { await tx.addTag(ALICE, 'x'); await tx.executeRaw(`UPDATE sources SET name = name WHERE id = 'default'`); });
    await settle();
    const sampled = sampledOf(inbox);
    expect(sampled.map((e) => [e.op, e.moved])).toEqual([['addTag', true]]);
    const { counts } = await replay(sampled);
    expect(counts.uncomparable_by_reason).toEqual({ moved: 1 });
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
    const sampler = createWriteSampler({ rate: 1, chunkFamily: true, tagAliasFamily: true, send: (line: string) => { inbox.push(JSON.parse(line)); return true; }, active: () => true, random: () => (n < seq.length ? seq[n++]! : 1) } as never);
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
  test('control: the Rust store rejects upsertChunks with sealChunkerVersion before it writes (rust_write_failed, named)', async () => {
    const { decodeValue, encodeArgs } = await import('../src/shadow/codec.ts');
    const { inbox, wrapped, settle } = rig();
    await wrapped.upsertChunks(ALICE, [chunk(0, 'Alice runs the widget team.')]);
    await settle();
    const { counts, errors } = await replayWithErrors(sampledOf(inbox), (e) => { const [slug, chunks, o] = decodeValue(e.args) as unknown[]; e.args = encodeArgs([slug, chunks, { ...(o as object ?? {}), sealChunkerVersion: 3 }]) as unknown[]; });
    expect(counts.uncomparable_by_reason).toEqual({ rust_write_failed: 1 });
    expect(counts.family_comparable ?? {}).toEqual({});
    expect(errors.join(' ')).toContain('sealChunkerVersion');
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
  test('addTag to a legacy mixed-case page with a lowercase twin: the preimage is the mixed-case page, and no family difference', async () => {
    await primary.putPage('people/legacy-twin', person('Legacy Twin Upper'));
    await primary.executeRaw(`UPDATE pages SET slug = 'people/Legacy-Twin' WHERE slug = 'people/legacy-twin'`);
    await primary.putPage('people/legacy-twin', person('Legacy Twin Lower'));
    const { inbox, wrapped, settle } = rig();
    await wrapped.addTag('people/Legacy-Twin', 'b3-tag');
    await settle();
    const tagged = await primary.executeRaw<{ slug: string }>(`SELECT p.slug FROM tags t JOIN pages p ON p.id = t.page_id WHERE t.tag = 'b3-tag'`);
    expect(tagged.map((r) => r.slug)).toEqual(['people/Legacy-Twin']);
    const sampled = sampledOf(inbox);
    expect((sampled[0]?.pre as { target?: { slug: string } } | undefined)?.target?.slug).toBe('people/Legacy-Twin');
    const { counts } = await replay(sampled);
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

describe('family samples hold at most half the serving budget (p4 review, blocker 12)', () => {
  test('a burst of family sample lines cannot fill the outstanding-sample budget: the next page sample is still accepted', async () => {
    const { EventEmitter } = await import('node:events');
    const { PassThrough } = await import('node:stream');
    const { ShadowSupervisor } = await import('../src/shadow/supervisor.ts');
    class HeldPipeChild extends EventEmitter { // the child is busy replaying: its pipe holds every line and reports no drain
      stdin = Object.assign(new EventEmitter(), { writable: true, destroyed: false, writableLength: 0, unref() {}, write: (_line: string, _cb: (error?: Error | null) => void): boolean => false, end: () => {} });
      stdout = Object.assign(new PassThrough(), { unref() {} });
      pid = 4343;
      unref() {}
      kill() { return true; }
    }
    const sup = new ShadowSupervisor({ dir: tmp(), argv: ['g'], spawn: (() => new HeldPipeChild()) as never, recordFault: () => {}, stillEnabled: () => true, owedWindowMs: 0, retryMs: 10 } as never); // default maxBufferedBytes (8 MiB)
    try {
      const famLine = (i: number) => `${JSON.stringify({ t: 'write', op: 'upsertChunks', fam: 'content_chunks', i, pad: 'x'.repeat(500 * 1024) })}\n`;
      let accepted = 0;
      for (let i = 0; i < 20; i++) { if (sup.send(famLine(i))) accepted++; await new Promise((r) => setImmediate(r)); }
      expect(accepted).toBeLessThan(20);
      expect(sup.send(`${JSON.stringify({ t: 'write', op: 'putPage', args: [ALICE], pre: { pages: [] }, post: { pages: [] } })}\n`)).toBe(true);
    } finally { sup.stop(); }
  }, 60_000);
});

/**
 * Pass-5 review fixes (Ember ruling EMBER-lane14:1413-PST). Each test is red on 3cd23eba13 and green after the fix, except the controls.
 * 1. Protects: chunk writes are deferred, never compared; a sampled write runs the arguments as they were at the call (B19); a later alias
 *    replacement the read-back cannot show is never compared (B23); the arguments a transaction keeps stay inside its family budget (B24); a tally
 *    with an array for a counter map is unreadable (B27); family lines are charged by their bytes, not their characters (B28).
 * 2. Regression it catches: a chunk write compared again before the chunk-guard follow-up; a primary write that commits what the caller changed
 *    after the call; a page_aliases match for a replacement no answer covers; a bulk import's batches kept until the commit; a tally that loses
 *    keys on save; a CJK family line that fills more than half the serving budget.
 * 3. Existing tests cover the compared members with the `chunkFamily` seam on; none drives the production sampler on a chunk write.
 * 4. Seams: `chunkFamily: false` is the production sampler; `random` picks which writes are sampled; the supervisor runs over a held pipe.
 */
describe('chunk writes are deferred: each of the nine members is uncomparable chunk_family_deferred, never compared', () => {
  for (const [op, args] of [
    ['upsertChunks', [ALICE, [chunk(0, 'Alice runs the widget team.')]]],
    ['sealChunks', [ALICE, [chunk(0, 'Alice runs the widget team.')]]],
    ['deleteChunks', [ALICE]],
    ['deleteChunksExcept', [ALICE, [1]]],
    ['moveChunkIndexes', [ALICE, [], {}]],
    ['sweepSegments', [ALICE, {}]],
    ['invalidateStaleSignatureEmbeddings', [{}]],
    ['invalidateContentDriftEmbeddings', [{}]],
    ['stageSegmentChunks', [ALICE, [], {}]],
  ] as const) {
    test(`${op}: one uncomparable chunk_family_deferred, no sample`, async () => {
      const { inbox, wrapped, settle } = rig({ chunkFamily: false });
      try { await (wrapped as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>)[op]!(...args); } catch { /* the arguments need not be a real call; only the sample matters */ }
      await settle();
      expect(inbox.map((e) => [e.op, e.outcome, (e as { reason?: string }).reason ?? (e as { family?: string }).family])).toEqual([[op, 'uncomparable', 'chunk_family_deferred']]);
      expect(sampledOf(inbox)).toEqual([]);
    });
  }
  test('the primary chunk write still runs, and inside a transaction the deferral holds while a tag write beside it is sampled', async () => {
    const { inbox, wrapped, settle } = rig({ chunkFamily: false });
    await wrapped.transaction(async (tx) => { await tx.upsertChunks(ALICE, [chunk(0, 'Alice runs the widget team.')]); await tx.addTag(ALICE, 'deferral-tag'); });
    await settle();
    expect(evidence(inbox)).toEqual([['upsertChunks', 'uncomparable', 'chunk_family_deferred'], ['addTag', 'sampled', null]]);
    expect((await primary.executeRaw<{ t: string }>('SELECT c.chunk_text AS t FROM content_chunks c JOIN pages p ON p.id = c.page_id WHERE p.slug = $1', [ALICE])).map((r) => r.t)).toEqual(['Alice runs the widget team.']);
  });
  test('the swap report\'s chunks line leads with the deferred count', () => {
    const row = evaluateReadiness({ write_comparisons: { state: 'measured', sample_rate: 1, comparable: 1_000, unexplained_difference: 0, uncomparable: 7, capability_missing: 0, capability_missing_by_family: {}, uncomparable_by_reason: { chunk_family_deferred: 7 }, family_compare: 1, families: {} } } as unknown as ShadowStatus, NOW).criteria.find((c) => c.n === 5)!;
    expect(row.lines).toContain('chunks: deferred 7 (chunk_family_deferred, not compared); not sampled');
  });
});

/**
 * Tag and alias deferral (EMBER-lane14:1545-PST, option B).
 * 1. Contract: each sampled write of the five tag and alias members is one uncomparable `tag_alias_family_deferred` line, sent before its family
 *    code runs, inside a transaction or outside one: the primary connection sees exactly the statements the unwrapped engine sends for the same
 *    calls (no preimage, no savepoint, no pre-commit fence, no read-back transaction), and the child gets no family line, so no probe runs.
 *    The swap report never reads the deferral as capability_missing or as missing evidence in criterion 5.
 * 2. Regression it catches: a deferred tag or alias write that still reads its preimage or fence on the caller's transaction (the p6 open
 *    blockers stay out of production), or a deferral counted against the swap.
 * 3. Existing tests cover the compared members with the `tagAliasFamily` seam on; none drives the production sampler on a tag or alias write.
 * 4. Seams: `tagAliasFamily: false` is the production sampler; executeRaw and transaction are observed on the primary instance (PGLite
 *    transaction engines inherit both from it).
 */
describe('tag and alias writes are deferred: each of the five members is uncomparable tag_alias_family_deferred and sends no shadow statement', () => {
  /** Every executeRaw text and transaction open on the primary (and the transaction engines that inherit from it) while `body` runs. */
  async function statementsOf(body: () => Promise<unknown>): Promise<string[]> {
    const seen: string[] = [];
    const target = primary as unknown as { executeRaw: Function; transaction: Function };
    const realRaw = target.executeRaw; const realTx = target.transaction;
    target.executeRaw = function observedRaw(this: unknown, sql: string, ...rest: unknown[]) { seen.push(`raw ${String(sql).replace(/\s+/g, ' ').trim()}`); return realRaw.call(this, sql, ...rest); };
    target.transaction = function observedTx(this: unknown, ...rest: unknown[]) { seen.push('transaction'); return realTx.apply(this, rest); };
    try { await body(); } finally { delete (primary as unknown as { executeRaw?: unknown }).executeRaw; delete (primary as unknown as { transaction?: unknown }).transaction; }
    return seen;
  }
  const calls = (id: number): Array<[string, unknown[]]> => [
    ['addTag', [ALICE, 'deferred-tag']],
    ['removeTag', [ALICE, 'deferred-tag']],
    ['pruneFrontmatterTags', [ALICE, ['deferred-keep']]],
    ['addPageTagsById', [id, ['deferred-by-id']]],
    ['setPageAliases', [ALICE, 'default', ['deferred-alias']]],
  ];
  const call = (e: BrainEngine, op: string, args: unknown[]) => (e as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>)[op]!(...args);
  for (const inTx of [false, true]) {
    test(`${inTx ? 'inside' : 'outside'} a transaction: five uncomparable tag_alias_family_deferred lines, no family line, and the statements of the unwrapped engine`, async () => {
      const id = await pageId(ALICE);
      const run = (e: BrainEngine) => inTx
        ? e.transaction(async (tx) => { for (const [op, args] of calls(id)) await call(tx, op, args); })
        : (async () => { for (const [op, args] of calls(id)) await call(e, op, args); })();
      const plain = await statementsOf(() => run(primary));
      const after = { tags: (await tagRows(ALICE)).map((r) => r.tag) };
      await resetPgliteState(primary); await fillSeedFixture(primary); await primary.setConfig('search.contextual_retrieval', 'none');
      const { inbox, wrapped, settle } = rig({ tagAliasFamily: false });
      const shadowed = await statementsOf(async () => { await run(wrapped); await settle(); });
      expect(shadowed).toEqual(plain);
      expect(shadowed.filter((s) => s.includes('shadow'))).toEqual([]);
      expect({ tags: (await tagRows(ALICE)).map((r) => r.tag) }).toEqual(after);
      expect(evidence(inbox)).toEqual(calls(id).map(([op]) => [op, 'uncomparable', 'tag_alias_family_deferred']));
      expect(inbox.filter((e) => (e as { fam?: unknown }).fam !== undefined)).toEqual([]);
      expect(sampledOf(inbox)).toEqual([]);
      if (!HAVE_ADDON) return;
      const { counts } = await replay(inbox);
      expect(counts).toMatchObject({ comparable: 0, unexplained_difference: 0, uncomparable: 5, capability_missing: 0, uncomparable_by_reason: { tag_alias_family_deferred: 5 } });
      expect(counts.capability_missing_by_family).toEqual({});
      expect(counts.family_comparable ?? {}).toEqual({});
      expect(counts.family_unexplained_difference ?? {}).toEqual({});
    }, 120_000);
  }
  test('control: the same production sampler still samples a page write with a deferred tag write after it in one transaction', async () => {
    const { inbox, wrapped, settle } = rig({ tagAliasFamily: false });
    const cur = await primary.getPage(ALICE); const id = await pageId(ALICE);
    await wrapped.transaction(async (tx) => {
      await tx.putPage(ALICE, { type: cur!.type, title: cur!.title, compiled_truth: `${cur!.compiled_truth}\nDeferred beside.`, timeline: cur!.timeline ?? '' } as never);
      await tx.addPageTagsById(id, ['deferred-beside']); // a later write the page sample allows (write-capture.ts LATER_WRITES)
    });
    await settle();
    expect(evidence(inbox)).toEqual([['addPageTagsById', 'uncomparable', 'tag_alias_family_deferred'], ['putPage', 'sampled', null]]); // the page sample is sent after the commit
  });
  test('the swap report never reads a family deferral as capability_missing or as missing: criterion 5 passes and the tags and aliases lines lead with it', () => {
    const doc = { write_comparisons: { state: 'measured', sample_rate: 1, comparable: 1_000, unexplained_difference: 0, uncomparable: 12, capability_missing: 0, capability_missing_by_family: {},
      uncomparable_by_reason: { chunk_family_deferred: 7, tag_alias_family_deferred: 5 }, family_compare: 1, families: {} } } as unknown as ShadowStatus;
    const row = evaluateReadiness(doc, NOW).criteria.find((c) => c.n === 5)!;
    expect(row.state).toBe('pass');
    expect(row.lines).toContain('chunks: deferred 7 (chunk_family_deferred, not compared); not sampled');
    expect(row.lines).toContain('tags: deferred 5 with aliases (tag_alias_family_deferred, not compared); not sampled');
    expect(row.lines).toContain('aliases: deferred (tag_alias_family_deferred, counted on the tags line, not compared); not sampled');
    expect(JSON.stringify(row)).not.toContain('capability_missing_by_family');
    expect(row.detail).not.toMatch(/sampled so far: .*(tags|page_aliases)/);
    expect(row.detail).not.toContain('no evidence');
  });
  test('control: without a deferral the tags and aliases lines say nothing about it', () => {
    const doc = { write_comparisons: { state: 'measured', sample_rate: 1, comparable: 1_000, unexplained_difference: 0, uncomparable: 0, capability_missing: 0, capability_missing_by_family: {},
      uncomparable_by_reason: {}, family_compare: 1, families: {} } } as unknown as ShadowStatus;
    const row = evaluateReadiness(doc, NOW).criteria.find((c) => c.n === 5)!;
    expect(row.lines).toContain('tags: not sampled');
    expect(row.lines).toContain('aliases: not sampled');
  });
});

describe('a sampled write runs the arguments as they were at the call (B19)', () => {
  test('a caller array changed after the call does not change the committed tags, nor the sample', async () => {
    const id = await pageId(ALICE);
    const { inbox, wrapped, settle } = rig();
    const tags = ['ov1-original'];
    const p = wrapped.addPageTagsById(id, tags);
    tags[0] = 'ov1-mutated';
    await p; await settle();
    expect((await tagRows(ALICE)).map((r) => r.tag).filter((t) => t.startsWith('ov1'))).toEqual(['ov1-original']);
    expect(JSON.stringify(sampledOf(inbox).map((e) => e.args))).toContain('ov1-original');
    expect(JSON.stringify(inbox)).not.toContain('ov1-mutated');
  });
  test('control: the unwrapped engine with the same caller commits the original tag', async () => {
    const id = await pageId(ALICE);
    const tags = ['ov1-original'];
    const p = primary.addPageTagsById(id, tags);
    tags[0] = 'ov1-mutated';
    await p;
    expect((await tagRows(ALICE)).map((r) => r.tag).filter((t) => t.startsWith('ov1'))).toEqual(['ov1-original']);
  });
  test('an argument that cannot be copied is passed as given at once, and the sample is uncomparable uncopyable_args', async () => {
    const { inbox, wrapped, settle } = rig();
    class Names extends Array<string> {}
    const tags = Names.from(['ov1-instance']) as string[];
    await wrapped.addTag(ALICE, 'ov1-plain');
    await wrapped.addPageTagsById(await pageId(ALICE), tags);
    await settle();
    expect(evidence(inbox).sort()).toEqual([['addPageTagsById', 'uncomparable', 'uncopyable_args'], ['addTag', 'sampled', null]]); // the uncomparable one is sent at once, the sample after its read-back
    expect((await tagRows(ALICE)).map((r) => r.tag).filter((t) => t.startsWith('ov1'))).toEqual(['ov1-instance', 'ov1-plain']);
  });
  test('a call queued behind a sampled tag write runs the arguments as they were at the call, not as the caller changed them while it waited', async () => {
    const id = await pageId(ALICE);
    const { inbox, wrapped, settle } = rig();
    await wrapped.transaction(async (tx) => {
      const first = tx.addTag(ALICE, 'qd-gate'); // sampled: holds the transaction's gate while it reads its preimage
      const tags = ['qd-original'];
      const second = tx.addPageTagsById(id, tags); // queued behind that gate
      tags[0] = 'qd-mutated';
      await Promise.all([first, second]);
    });
    await settle();
    expect((await tagRows(ALICE)).map((r) => r.tag).filter((t) => t.startsWith('qd'))).toEqual(['qd-gate', 'qd-original']);
    expect(JSON.stringify(inbox)).not.toContain('qd-mutated');
  });
  test('a call queued behind a sampled page write runs the arguments as they were at the call', async () => {
    const id = await pageId(ALICE);
    const { wrapped, settle } = rig();
    const current = await primary.getPage(ALICE);
    await wrapped.transaction(async (tx) => {
      const first = tx.putPage(ALICE, { type: current!.type, title: current!.title, compiled_truth: `${current!.compiled_truth}\nQueued edit.`, timeline: current!.timeline ?? '' } as never);
      const tags = ['qp-original'];
      const second = tx.addPageTagsById(id, tags);
      tags[0] = 'qp-mutated';
      await Promise.all([first, second]);
    });
    await settle();
    expect((await tagRows(ALICE)).map((r) => r.tag).filter((t) => t.startsWith('qp'))).toEqual(['qp-original']);
  });
  // A followed write inside a transaction first reads the rows it will delete (follow.ts plan), then runs: later than the call, sampled or not (outside voice p7 #1).
  const pruneWithChangedKeep = async (engine: BrainEngine) => {
    await primary.addPageTagsById(await pageId(ALICE), ['fk-retain', 'fk-drop'], { tagSource: 'frontmatter' });
    await engine.transaction(async (tx) => {
      const keep = ['fk-retain'];
      const pruned = tx.pruneFrontmatterTags(ALICE, keep);
      keep[0] = 'fk-mutated';
      await pruned;
    });
    return (await tagRows(ALICE)).map((r) => r.tag).filter((t) => t.startsWith('fk'));
  };
  test('a deferred tag write that waits for its own follow pre-read runs the arguments as they were at the call', async () => {
    const { inbox, wrapped, settle } = rig({ tagAliasFamily: false, follow: true });
    expect(await pruneWithChangedKeep(wrapped)).toEqual(['fk-retain']);
    await settle();
    expect(evidence(inbox)).toEqual([['pruneFrontmatterTags', 'uncomparable', 'tag_alias_family_deferred']]);
  });
  test('a followed write with no sampler that waits for its own pre-read runs the arguments as they were at the call', async () => {
    const sink = { counters: newMirrorCounters(), offer: () => {}, active: () => true };
    const wrapped = wrapShadowEngine(primary, sink, { sampleRate: 0, follow: { sink: { publish: () => {} } } } as never) as BrainEngine;
    expect(await pruneWithChangedKeep(wrapped)).toEqual(['fk-retain']);
  });
  test('control: the unwrapped engine, same prune, keeps the tag the call named', async () => {
    expect(await pruneWithChangedKeep(primary)).toEqual(['fk-retain']);
  });
  test('a followed write that waits for its pre-read copies the arguments it can, though another argument cannot be copied (outside voice p7 #3)', async () => {
    const wrapped = wrapShadowEngine(primary, { counters: newMirrorCounters(), offer: () => {}, active: () => true }, { sampleRate: 0, follow: { sink: { publish: () => {} } } } as never) as BrainEngine;
    class PruneOptions { readonly sourceId = 'default'; }
    await primary.addPageTagsById(await pageId(ALICE), ['fk-retain', 'fk-drop'], { tagSource: 'frontmatter' });
    await wrapped.transaction(async (tx) => {
      const keep = ['fk-retain'];
      const pruned = tx.pruneFrontmatterTags(ALICE, keep, Object.freeze(new PruneOptions()));
      keep[0] = 'fk-mutated';
      await pruned;
    });
    expect((await tagRows(ALICE)).map((r) => r.tag).filter((t) => t.startsWith('fk'))).toEqual(['fk-retain']);
  });
  test('a statement sent on the transaction\'s driver handle and queued behind a pre-read is sent with its values as they were at the call (outside voice p7 #2)', async () => {
    const wrapped = wrapShadowEngine(primary, { counters: newMirrorCounters(), offer: () => {}, active: () => true }, { sampleRate: 0, follow: { sink: { publish: () => {} } } } as never) as BrainEngine;
    await wrapped.transaction(async (tx) => {
      const pruned = tx.pruneFrontmatterTags(ALICE, ['fk-retain']); // its pre-read holds the transaction's lane
      const params = ['l14-driver-held', 'driver-original'];
      const sent = (tx as unknown as { db: { query(text: string, params: unknown[]): Promise<unknown> } }).db.query('INSERT INTO config (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value', params);
      params[1] = 'driver-mutated';
      await Promise.all([pruned, sent]);
    });
    expect((await primary.executeRaw<{ value: string }>('SELECT value FROM config WHERE key = $1', ['l14-driver-held'])).map((r) => r.value)).toEqual(['driver-original']);
  });
  test('a queued call keeps a Date subclass as the caller gave it, so its own toJSON still decides what is stored (outside voice p7 #4)', async () => {
    const { wrapped, settle } = rig();
    class DateOnly extends Date { override toJSON(): string { return this.toISOString().slice(0, 10); } }
    const current = await primary.getPage(ALICE);
    await wrapped.transaction(async (tx) => {
      const first = tx.addTag(ALICE, 'dq-gate'); // sampled: holds the transaction's gate while it reads its preimage
      const second = tx.putPage(ALICE, { type: current!.type, title: current!.title, compiled_truth: current!.compiled_truth, timeline: current!.timeline ?? '', frontmatter: { ...(current!.frontmatter ?? {}), due: new DateOnly('2030-01-02T00:00:00Z') } } as never);
      await Promise.all([first, second]);
    });
    await settle();
    expect((await primary.getPage(ALICE))!.frontmatter?.due).toBe('2030-01-02');
  });
  test('copyArgs copies the built-in classes, passes a subclass of them as given, and still copies the values around one it cannot copy', () => {
    class Stamp extends Date {}
    class Names extends Map<string, string> {}
    const stamp = new Stamp(0); const names = new Names(); const plain = new Date(0); const list = ['a'];
    const out = copyArgs([stamp, names, plain, list, new Set(['s']), new Map([['k', 'v']]), Buffer.from('b'), new Uint8Array([1])]);
    expect(out.complete).toBe(false);
    expect(out.args[0]).toBe(stamp);
    expect(out.args[1]).toBe(names);
    expect(out.args[2]).not.toBe(plain); expect(out.args[2]).toEqual(plain);
    expect(out.args[3]).not.toBe(list); expect(out.args[3]).toEqual(list);
    for (const i of [4, 5, 6, 7]) expect(Object.getPrototypeOf(out.args[i])).toBe(Object.getPrototypeOf([undefined, undefined, undefined, undefined, new Set(), new Map(), Buffer.alloc(0), new Uint8Array()][i]));
  });
  test('a followed write after the transaction takes a store bound to its connection opens no pre-read savepoint, so no store statement can be rolled back with one (outside voice p7 #1)', async () => {
    const reasons: string[] = [];
    const publish = (batch: { items: Array<{ reason?: string }> }) => { for (const item of batch.items) if (item.reason) reasons.push(item.reason); };
    const wrapped = wrapShadowEngine(primary, { counters: newMirrorCounters(), offer: () => {}, active: () => true }, { sampleRate: 0, follow: { sink: { publish } } } as never) as BrainEngine;
    const target = primary as unknown as { transaction: Function };
    const realTx = target.transaction; let opened = 0;
    target.transaction = function countedTx(this: unknown, ...rest: unknown[]) { opened++; return realTx.apply(this, rest); };
    const run = async (store: boolean) => {
      opened = 0; reasons.length = 0;
      await wrapped.transaction(async (tx) => { if (store) await tx.writerAdminStore(); await tx.pruneFrontmatterTags(ALICE, ['fk-retain']); });
      return { opened, escaped: reasons.includes('tx_store_escaped') };
    };
    try {
      expect(await run(false)).toEqual({ opened: 2, escaped: false }); // control: the transaction and the pre-read's savepoint
      expect(await run(true)).toEqual({ opened: 1, escaped: true });
    } finally { delete (primary as unknown as { transaction?: unknown }).transaction; }
  });
  // A Date with its own toJSON, and one detached buffer beside other values (outside voice p8 #3 and #4).
  const followOnly = () => wrapShadowEngine(primary, { counters: newMirrorCounters(), offer: () => {}, active: () => true }, { sampleRate: 0, follow: { sink: { publish: () => {} } } } as never) as BrainEngine;
  const dueDate = () => { const d = new Date('2030-01-02T00:00:00Z') as Date & { toJSON: () => string }; d.toJSON = () => '2030-01-02'; return d; };
  const detached = () => { const b = new ArrayBuffer(4); const u = new Uint8Array(b); structuredClone(b, { transfer: [b] }); return u; };
  const heldPut = async (frontmatterOf: (fm: Record<string, unknown>) => Record<string, unknown>, after: (fm: Record<string, unknown>) => void) => {
    const current = await primary.getPage(ALICE);
    await followOnly().transaction(async (tx) => {
      const pruned = tx.pruneFrontmatterTags(ALICE, ['fk-retain']); // its pre-read holds the transaction's lane
      const fm = frontmatterOf({ ...(current!.frontmatter ?? {}) });
      const put = tx.putPage(ALICE, { type: current!.type, title: current!.title, compiled_truth: current!.compiled_truth, timeline: current!.timeline ?? '', frontmatter: fm } as never);
      after(fm);
      await Promise.all([pruned, put]);
    });
    return (await primary.getPage(ALICE))!.frontmatter as Record<string, unknown>;
  };
  test('a sampled page write keeps a Date with its own toJSON as the caller gave it, so the page stores what that toJSON says (outside voice p8 #3)', async () => {
    const { inbox, wrapped, settle } = rig({ tagAliasFamily: false, chunkFamily: false });
    const current = await primary.getPage(ALICE);
    await wrapped.putPage(ALICE, { type: current!.type, title: current!.title, compiled_truth: current!.compiled_truth, timeline: current!.timeline ?? '', frontmatter: { ...(current!.frontmatter ?? {}), due: dueDate() } } as never);
    await settle();
    expect((await primary.getPage(ALICE))!.frontmatter?.due).toBe('2030-01-02');
    expect(evidence(inbox)).toEqual([['putPage', 'uncomparable', 'uncopyable_args']]);
  });
  test('a page write held behind a pre-read keeps a Date with its own toJSON as the caller gave it (outside voice p8 #3)', async () => {
    expect((await heldPut((fm) => ({ ...fm, due: dueDate() }), () => {})).due).toBe('2030-01-02');
  });
  test('control: the unwrapped engine stores what the Date\'s own toJSON says', async () => {
    const current = await primary.getPage(ALICE);
    await primary.putPage(ALICE, { type: current!.type, title: current!.title, compiled_truth: current!.compiled_truth, timeline: current!.timeline ?? '', frontmatter: { ...(current!.frontmatter ?? {}), due: dueDate() } } as never);
    expect((await primary.getPage(ALICE))!.frontmatter?.due).toBe('2030-01-02');
  });
  test('a held page write with one value the copy cannot read still keeps every other value as it was at the call (outside voice p8 #4)', async () => {
    expect((await heldPut((fm) => ({ ...fm, bad: detached(), l14e: 'orig' }), (fm) => { fm.l14e = 'mutated'; })).l14e).toBe('orig');
  });
  test('copyArgs passes a built-in value with any own property as given, and the copy is not whole (outside voice p8 #3)', () => {
    const map = new Map([['k', 'v']]) as Map<string, string> & { note?: string }; map.note = 'n';
    const bytes = new Uint8Array([1]) as Uint8Array & { tag?: string }; bytes.tag = 't';
    const keyed = new Set(['s']); (keyed as unknown as Record<symbol, number>)[Symbol('k')] = 1;
    const hidden = new Date(0); Object.defineProperty(hidden, 'note', { value: 1, enumerable: false });
    const named = Buffer.from('b'); Object.defineProperty(named, 'constructor', { value: Buffer });
    const buffer = new ArrayBuffer(2) as ArrayBuffer & { note?: number }; buffer.note = 1;
    for (const v of [dueDate(), map, bytes, keyed, hidden, named, buffer]) {
      const list = ['x'];
      const out = copyArgs([v, list]);
      expect(out.complete).toBe(false);
      expect(out.args[0]).toBe(v);
      expect(out.args[1]).not.toBe(list); expect(out.args[1]).toEqual(list);
    }
  });
  test('copyArgs still copies a typed array whose only own keys are its elements, with its own class', () => {
    const values = [new Uint8Array([1, 2, 3]), new Float64Array([1.5]), new BigInt64Array([2n]), new Uint8Array(0), Buffer.from('bc'), new Map([['k', 'v']]), new Date(0)];
    const out = copyArgs(values);
    expect(out.complete).toBe(true);
    values.forEach((v, i) => { expect(out.args[i]).not.toBe(v); expect(Object.getPrototypeOf(out.args[i])).toBe(Object.getPrototypeOf(v)); expect(out.args[i]).toEqual(v); });
  });
  test('copyArgs never reads a constructor or species a typed array names: one with its own constructor is passed as given, and a class species is never asked', () => {
    let calls = 0;
    const own = new Uint8Array([1, 2, 3]);
    Object.defineProperty(own, 'constructor', { get() { calls++; return { [Symbol.species]: Float64Array }; } });
    const ownBuffer = new ArrayBuffer(4); Object.defineProperty(ownBuffer, 'constructor', { get() { calls++; return ArrayBuffer; } });
    const a = copyArgs([own]); const b = copyArgs([ownBuffer]);
    expect([a.complete, a.args[0] === own, b.complete, b.args[0] === ownBuffer]).toEqual([false, true, false, true]);
    Object.defineProperty(Uint8Array, Symbol.species, { configurable: true, get() { calls++; return Float64Array; } });
    try {
      const plain = new Uint8Array([4, 5]);
      const c = copyArgs([plain]);
      expect(c.complete).toBe(true);
      expect(Object.prototype.toString.call(c.args[0])).toBe('[object Uint8Array]');
      expect(Array.from(c.args[0] as Uint8Array)).toEqual([4, 5]);
    } finally { delete (Uint8Array as unknown as Record<symbol, unknown>)[Symbol.species]; }
    expect(calls).toBe(0);
  });
  test('copyArgs never copies a DataView, a resizable buffer or a detached view, and still copies the values around them (outside voice p8 #4)', () => {
    for (const v of [new DataView(new ArrayBuffer(4)), new ArrayBuffer(4, { maxByteLength: 8 }), detached()]) {
      const list = ['x'];
      const out = copyArgs([v, list]);
      expect(out.complete).toBe(false);
      expect(out.args[0]).toBe(v);
      expect(out.args[1]).not.toBe(list); expect(out.args[1]).toEqual(list);
    }
  });
  test('copyArgs passes as given only a value a read throws on, and copies the others (outside voice p8 #4)', () => {
    const throws = new Proxy({}, { ownKeys() { throw new Error('unreadable'); } });
    const list = ['x']; const plain = { a: 1 };
    const out = copyArgs([list, throws, plain]);
    expect(out.complete).toBe(false);
    expect(out.args[1]).toBe(throws);
    expect(out.args[0]).not.toBe(list); expect(out.args[0]).toEqual(list);
    expect(out.args[2]).not.toBe(plain); expect(out.args[2]).toEqual(plain);
  });
  test('a pre-read that waited for a nested transaction which took a store opens no savepoint, so no store statement can be rolled back with one (outside voice p8 #1)', async () => {
    const reasons: string[] = [];
    const publish = (batch: { items: Array<{ reason?: string }> }) => { for (const item of batch.items) if (item.reason) reasons.push(item.reason); };
    const wrapped = wrapShadowEngine(primary, { counters: newMirrorCounters(), offer: () => {}, active: () => true }, { sampleRate: 0, follow: { sink: { publish } } } as never) as BrainEngine;
    const target = primary as unknown as { transaction: Function };
    const realTx = target.transaction; let opened = 0;
    target.transaction = function countedTx(this: unknown, ...rest: unknown[]) { opened++; return realTx.apply(this, rest); };
    const run = async (store: boolean) => {
      opened = 0; reasons.length = 0;
      await wrapped.transaction(async (tx) => {
        const nested = tx.transaction(async () => { if (store) await tx.writerAdminStore(); });
        const pruned = tx.pruneFrontmatterTags(ALICE, ['fk-retain']); // waits for the nested transaction, then reads
        await Promise.all([nested, pruned]);
      });
      return { opened, escaped: reasons.includes('tx_store_escaped') };
    };
    try {
      expect(await run(false)).toEqual({ opened: 3, escaped: false }); // control: the transaction, the nested one and the pre-read's savepoint
      expect(await run(true)).toEqual({ opened: 2, escaped: true }); // no savepoint after the store
    } finally { delete (primary as unknown as { transaction?: unknown }).transaction; }
  });
  test('control: the unwrapped engine, same queued calls, commits the original tag', async () => {
    const id = await pageId(ALICE);
    await primary.transaction(async (tx) => {
      const first = tx.addTag(ALICE, 'qd-gate');
      const tags = ['qd-original'];
      const second = tx.addPageTagsById(id, tags);
      tags[0] = 'qd-mutated';
      await Promise.all([first, second]);
    });
    expect((await tagRows(ALICE)).map((r) => r.tag).filter((t) => t.startsWith('qd'))).toEqual(['qd-gate', 'qd-original']);
  });
});

describe('guards, passing on master too: a store the transaction handed out never loses a write to a sample (p6 outside voice 1)', () => {
  /** Holds the first preimage read of a sampled family write open (its savepoint still open) until `release` runs; `reached` resolves when it is there. */
  function holdPreimage() {
    let reached!: () => void; let release!: () => void; let hooked = false;
    const at = new Promise<void>((r) => { reached = r; }); const go = new Promise<void>((r) => { release = r; });
    const real = primary.executeRaw;
    (primary as unknown as { executeRaw: unknown }).executeRaw = async function held(this: unknown, sql: string, ...rest: unknown[]) {
      const out = await (real as Function).call(this, sql, ...rest);
      if (!hooked && typeof sql === 'string' && sql.includes('shadow_rows')) { hooked = true; reached(); await go; }
      return out;
    };
    return { at, release, restore: () => { delete (primary as unknown as { executeRaw?: unknown }).executeRaw; } };
  }
  test('a config swap through tx.writerAdminStore() while a sampled tag write runs commits, and the sample is uncomparable', async () => {
    const { inbox, wrapped, settle } = rig();
    await primary.setConfig('ov1.setting', 'before');
    const hold = holdPreimage();
    try {
      await wrapped.transaction(async (tx) => {
        const store = await tx.writerAdminStore();
        const tag = tx.addTag(ALICE, 'ov1-store-tag');
        await Promise.race([hold.at, tag]); // the store write goes out while the sample reads its preimage, if it reads one
        await store.swapConfigValue('ov1.setting', 'after', 'before');
        hold.release();
        await tag;
      });
    } finally { hold.restore(); }
    await settle();
    expect(await primary.getConfig('ov1.setting')).toBe('after');
    expect((await tagRows(ALICE)).map((r) => r.tag)).toContain('ov1-store-tag');
    expect(evidence(inbox).filter((e) => e[0] === 'addTag')).toEqual([['addTag', 'uncomparable', 'tx_store_escaped']]);
  });
  test('a store taken after a sampled tag write leaves that sample uncomparable at the commit', async () => {
    const { inbox, wrapped, settle } = rig();
    await primary.setConfig('ov1.later', 'before');
    await wrapped.transaction(async (tx) => {
      await tx.addTag(ALICE, 'ov1-later-tag');
      const store = await tx.writerAdminStore();
      await store.swapConfigValue('ov1.later', 'after', 'before');
    });
    await settle();
    expect(await primary.getConfig('ov1.later')).toBe('after');
    expect(evidence(inbox).filter((e) => e[0] === 'addTag')).toEqual([['addTag', 'uncomparable', 'tx_store_escaped']]);
  });
  test('control: the unwrapped engine, same calls, commits the config swap', async () => {
    await primary.setConfig('ov1.setting', 'before');
    await primary.transaction(async (tx) => {
      const store = await tx.writerAdminStore();
      const tag = tx.addTag(ALICE, 'ov1-store-tag');
      await store.swapConfigValue('ov1.setting', 'after', 'before');
      await tag;
    });
    expect(await primary.getConfig('ov1.setting')).toBe('after');
  });
  /** A putPage of Alice with one more line; the page is read before the transaction (PGLite has one connection, so a read on `primary` waits behind it). */
  const pageEdit = async () => { const cur = await primary.getPage(ALICE); return (tx: BrainEngine, note: string) => tx.putPage(ALICE, { type: cur!.type, title: cur!.title, compiled_truth: `${cur!.compiled_truth}\n${note}`, timeline: cur!.timeline ?? '' } as never); };
  /** Holds the first statement that carries `marker` until `release` runs. */
  function holdStatement(marker: string) {
    let reached!: () => void; let release!: () => void; let hooked = false;
    const at = new Promise<void>((r) => { reached = r; }); const go = new Promise<void>((r) => { release = r; });
    const real = primary.executeRaw;
    (primary as unknown as { executeRaw: unknown }).executeRaw = async function held(this: unknown, sql: string, ...rest: unknown[]) {
      const out = await (real as Function).call(this, sql, ...rest);
      if (!hooked && typeof sql === 'string' && sql.includes(marker)) { hooked = true; reached(); await go; }
      return out;
    };
    return { at, release, restore: () => { delete (primary as unknown as { executeRaw?: unknown }).executeRaw; } };
  }
  test('a store taken before a sampled page write: the config swap and the page commit, and the page sample opens no savepoint (uncomparable)', async () => {
    const { inbox, wrapped, settle } = rig();
    await primary.setConfig('ov1.page', 'before');
    const edit = await pageEdit();
    const hold = holdStatement('shadow write preimage');
    try {
      await wrapped.transaction(async (tx) => {
        const store = await tx.writerAdminStore();
        const page = edit(tx, 'OV1 page edit.');
        await Promise.race([hold.at, page]);
        await store.swapConfigValue('ov1.page', 'after', 'before');
        hold.release();
        await page;
      });
    } finally { hold.restore(); }
    await settle();
    expect(await primary.getConfig('ov1.page')).toBe('after');
    expect((await primary.getPage(ALICE))!.compiled_truth).toContain('OV1 page edit.');
    expect(evidence(inbox).filter((e) => e[0] === 'putPage')).toEqual([['putPage', 'uncomparable', 'tx_store_escaped']]);
  });
  test('a store getter called while a sampled page write holds its preimage savepoint: the config swap commits', async () => {
    const { inbox, wrapped, settle } = rig();
    await primary.setConfig('ov1.page.during', 'before');
    const edit = await pageEdit();
    const hold = holdStatement('shadow write preimage');
    try {
      await wrapped.transaction(async (tx) => {
        const page = edit(tx, 'OV1 during edit.');
        await Promise.race([hold.at, page]);
        const store = tx.writerAdminStore();
        hold.release();
        await (await store).swapConfigValue('ov1.page.during', 'after', 'before');
        await page;
      });
    } finally { hold.restore(); }
    await settle();
    expect(await primary.getConfig('ov1.page.during')).toBe('after');
    expect((await primary.getPage(ALICE))!.compiled_truth).toContain('OV1 during edit.');
    expect(evidence(inbox).filter((e) => e[0] === 'putPage')).toEqual([['putPage', 'uncomparable', 'tx_store_escaped']]);
  });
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
    const sampler = createWriteSampler({ rate: 1, tagAliasFamily: true, send: (line: string) => { inbox.push(JSON.parse(line)); return true; }, active: () => true, random: () => (n++ === 0 ? 0 : 1) } as never);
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

describe('a transaction\'s page samples stay inside its budget: arguments and preimage are charged (OV4)', () => {
  /** A body of `size` characters: twice that in bytes held as the argument or the preimage row (and about as much again encoded); a sample line past 512 KB is not sent, so the sent ones stay under it. */
  const big = (n: number, size = 200_000): string => `ov4 ${n} ` + 'p'.repeat(size);
  const statuses = (inbox: WriteEvent[]) => evidence(inbox).filter((e) => e[0] === 'putPage').map((e) => e[2] ?? 'sampled');
  test('eight large page writes in one transaction: the samples past the budget are preimage_too_large and keep nothing; every page commits', async () => {
    const { inbox, wrapped, settle } = rig();
    await wrapped.transaction(async (tx) => { for (let i = 0; i < 8; i++) await tx.putPage(`notes/ov4-${i}`, { type: 'note', title: `OV4 ${i}`, compiled_truth: big(i), timeline: '' } as never); });
    await settle();
    const got = statuses(inbox);
    expect(got.length).toBe(8);
    expect(got.filter((r) => r === 'preimage_too_large').length).toBeGreaterThan(0);
    expect(got.filter((r) => r === 'sampled').length).toBeGreaterThan(0);
    for (let i = 0; i < 8; i++) expect((await primary.getPage(`notes/ov4-${i}`))!.compiled_truth).toBe(big(i));
  }, 60_000);
  test('small writes to eight large pages: the preimages are charged, and the samples past the budget are preimage_too_large', async () => {
    for (let i = 0; i < 8; i++) await primary.putPage(`notes/ov4-pre-${i}`, { type: 'note', title: `OV4 ${i}`, compiled_truth: big(i, 300_000), timeline: '' } as never);
    const { inbox, wrapped, settle } = rig();
    await wrapped.transaction(async (tx) => { for (let i = 0; i < 8; i++) await tx.putPage(`notes/ov4-pre-${i}`, { type: 'note', title: `OV4 ${i} edited`, compiled_truth: 'short', timeline: '' } as never); });
    await settle();
    const got = statuses(inbox);
    expect(got.length).toBe(8);
    expect(got.filter((r) => r === 'preimage_too_large').length).toBeGreaterThan(0);
    for (let i = 0; i < 8; i++) expect((await primary.getPage(`notes/ov4-pre-${i}`))!.compiled_truth).toBe('short');
  }, 60_000);
  test('control: eight small page writes in one transaction are all sampled', async () => {
    const { inbox, wrapped, settle } = rig();
    await wrapped.transaction(async (tx) => { for (let i = 0; i < 8; i++) await tx.putPage(`notes/ov4-small-${i}`, { type: 'note', title: `OV4 ${i}`, compiled_truth: `small ${i}`, timeline: '' } as never); });
    await settle();
    expect(statuses(inbox)).toEqual(new Array(8).fill('sampled'));
  }, 60_000);
});

describe('a sampler runs at most MAX_READBACKS read-backs at once; one past it is readback_busy (OV6)', () => {
  /** Holds every read-back (its getLinks call on the primary) until `release` runs. */
  function holdReadBacks() {
    let release!: () => void; const go = new Promise<void>((r) => { release = r; });
    const real = primary.getLinks;
    (primary as unknown as { getLinks: unknown }).getLinks = async function held(this: unknown, ...a: unknown[]) { await go; return (real as Function).apply(this, a); };
    return { release, restore: () => { delete (primary as unknown as { getLinks?: unknown }).getLinks; } };
  }
  test('MAX_READBACKS + 3 sampled page writes while every read-back is held: 3 are readback_busy, the rest are sampled, and every page commits', async () => {
    const { inbox, wrapped, settle } = rig();
    const n = MAX_READBACKS + 3;
    const hold = holdReadBacks();
    try {
      for (let i = 0; i < n; i++) await wrapped.putPage(`notes/ov6-${i}`, { type: 'note', title: `OV6 ${i}`, compiled_truth: `ov6 ${i}`, timeline: '' } as never);
    } finally { hold.release(); hold.restore(); }
    await settle();
    const got = evidence(inbox).filter((e) => e[0] === 'putPage');
    expect(got.filter((e) => e[2] === 'readback_busy').length).toBe(3);
    expect(got.filter((e) => e[1] === 'sampled').length).toBe(MAX_READBACKS);
    for (let i = 0; i < n; i++) expect((await primary.getPage(`notes/ov6-${i}`))!.title).toBe(`OV6 ${i}`);
  }, 60_000);
  test('control: the same writes with nothing held are all sampled', async () => {
    const { inbox, wrapped, settle } = rig();
    for (let i = 0; i < MAX_READBACKS + 3; i++) { await wrapped.putPage(`notes/ov6c-${i}`, { type: 'note', title: `OV6 ${i}`, compiled_truth: `ov6 ${i}`, timeline: '' } as never); await settle(); }
    expect(evidence(inbox).filter((e) => e[0] === 'putPage').every((e) => e[1] === 'sampled')).toBe(true);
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

describe('family sample lines are charged by their bytes, not their characters (B28)', () => {
  test('a CJK family line under half the budget in characters but over it in bytes is refused; the same length in ASCII is accepted', async () => {
    const { EventEmitter } = await import('node:events');
    const { PassThrough } = await import('node:stream');
    const { ShadowSupervisor } = await import('../src/shadow/supervisor.ts');
    class HeldPipeChild extends EventEmitter {
      stdin = Object.assign(new EventEmitter(), { writable: true, destroyed: false, writableLength: 0, unref() {}, write: (_line: string, _cb: (error?: Error | null) => void): boolean => false, end: () => {} });
      stdout = Object.assign(new PassThrough(), { unref() {} });
      pid = 4344;
      unref() {}
      kill() { return true; }
    }
    const famLine = (pad: string) => `${JSON.stringify({ t: 'write', op: 'addTag', fam: 'tags', pad })}\n`;
    const CHARS = 1_500_000; // 1.5 M characters: under the 4 MiB family half of the default 8 MiB in characters, about 4.5 MB in UTF-8 when each is CJK
    for (const [pad, accepted] of [['\u6f22'.repeat(CHARS), false], ['x'.repeat(CHARS), true]] as const) {
      const sup = new ShadowSupervisor({ dir: tmp(), argv: ['g'], spawn: (() => new HeldPipeChild()) as never, recordFault: () => {}, stillEnabled: () => true, owedWindowMs: 0, retryMs: 10 } as never);
      try { expect(sup.send(famLine(pad))).toBe(accepted); } finally { sup.stop(); }
    }
  }, 60_000);
});
