import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { requirePostgresTestDatabase } from './helpers/test-backends.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import type { PostgresEngine } from '../src/core/postgres-engine.ts';
import { isEngineCapabilityRefusal } from '../src/core/engine-capability-refusal.ts';
import { readUnreviewedSyncTombstones } from '../src/core/persistence/sync-delete-tombstones.ts';
import { readSynopsisTierConfig } from '../src/core/synopsis-sweep.ts';
import { closedLoopWithActiveFact } from '../src/core/persistence/loop-fact-retirement.ts';
import { expandAnchors, hydrateChunks } from '../src/core/search/two-pass.ts';
import { openTwins } from '../src/core/access/open-twins.ts';
import { hasSegmentedHistory, listLivePagesByFileName, listLivePagesBySourcePaths, listLivePagesSharingFrontmatterId } from '../src/core/persistence/moved-pages.ts';
import { readConceptInputRows, readAtomLineageRows } from '../src/core/repair/visibility.ts';
import { listUnembeddedChunkPages } from '../src/core/repair/private-labels.ts';
import { restorableAtoms, keptCounts } from '../src/core/repair/atoms-restore.ts';
import { symbolLanguages, supportedChunkIds } from '../src/core/code-intel/recursive-walk.ts';
import { staleAtoms } from '../src/core/repair/stale-atoms.ts';
import { planEvents, planAliases, planNamed } from '../src/core/repair/visibility.ts';
import { countReasons } from '../src/core/repair/open-facts.ts';
import { planWindow } from '../src/core/repair/open-facts.ts';
import { probePrefix } from '../src/core/schema-pack/sync.ts';
import { countLivePagesAtPathPrefix } from '../src/core/schema-pack/lint-rules.ts';
import { runSetCrMode } from '../src/commands/sources.ts';
import { pairLocked } from '../src/core/repair/moved-pages.ts';
import { planRestore } from '../src/core/repair/private-labels.ts';
import { restoreConsolidationTie } from '../src/core/repair/consolidate-ties.ts';
import { planLineage } from '../src/core/repair/visibility.ts';
import { scanLabelled, windowDependents, reembedding } from '../src/core/repair/private-labels.ts';
import { tightenDatabaseFacts } from '../src/core/repair/visibility.ts';
import { runClaimConflicts } from '../src/core/facts/claim-conflicts.ts';
import { claimChronicleRow } from '../src/core/chronicle/execute.ts';
import type { ChronicleLedgerRow } from '../src/core/chronicle/contract.ts';
import { countConversationPipelinePages, countLegacyUnknownBySource } from '../src/core/engine-sql/doctor-facts-trust.ts';
import type { EngineRawRead } from '../src/core/engine-sql/cli-reads-ops.ts';
import { readPurgeSourceLocalPath, listGitEffectsCarryingReason } from '../src/core/engine-sql/facts-purge.ts';
import { chunk, installChunks } from './engine-parity/chunk-fixtures.ts';
import { createSource } from './engine-parity/harness.ts';
import { openRustBrain, removeBrainDir, rustArmRequested, type RustBrainDir } from './engine-parity/rust-arm.ts';
import { memoryBrain } from './helpers/setup-serves-box.ts';

const productRequested = process.env.RUN_PART5_LEGACY_PRODUCT_TESTS === '1';
if (process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1' && !productRequested) {
  throw new Error('Required legacy-product lane needs RUN_PART5_LEGACY_PRODUCT_TESTS=1; refusing to skip');
}
const postgresUrl = productRequested ? requirePostgresTestDatabase() : null;
if (productRequested && !rustArmRequested()) {
  throw new Error('RUN_PART5_LEGACY_PRODUCT_TESTS=1 requires GBRAIN_TEST_RUST_ARM=1; requested product arms never skip');
}

let sql: PGLiteEngine;
let postgres: PostgresEngine;
let closePostgres: () => Promise<void>;
let rust: RustBrainDir;

interface Refusal { code?: string; reason?: string; detail?: string }

async function refusalOf(run: () => Promise<unknown>): Promise<Refusal> {
  try {
    await run();
  } catch (error) {
    expect(isEngineCapabilityRefusal(error)).toBe(true);
    return error as Refusal;
  }
  throw new Error('expected the Rust product path to refuse');
}

function expectRawSqlMember(error: Refusal, member: string): void {
  expect(error.code).toBe('engine_capability_missing');
  expect(error.reason).toBe('raw_sql');
  expect(error.detail).toBe(`member=${member} capability=raw_sql outcome=none written=nothing`);
}

type ArmName = 'pglite' | 'postgres' | 'rust';

/** PGLite, Postgres and Rust engines on new, empty stores, closed after `run`, so a seeded case leaves the shared engines as they were. */
async function withFreshArms(run: (arms: ReadonlyArray<{ name: ArmName; engine: BrainEngine }>) => Promise<void>): Promise<void> {
  const fresh = await memoryBrain();
  const isolated = await isolatedPersistencePostgres(postgresUrl!);
  const brain = await openRustBrain();
  try {
    await run([{ name: 'pglite', engine: fresh }, { name: 'postgres', engine: isolated.engine }, { name: 'rust', engine: brain.engine }]);
  } finally {
    await fresh.disconnect();
    await isolated.close();
    await brain.engine.disconnect();
    removeBrainDir(brain.dir);
  }
}

if (!productRequested) describe('Part 5 legacy SQL behavior smoke', () => {
  let engine: PGLiteEngine;

  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
  });

  afterAll(async () => { await engine?.disconnect(); });

  test('seeded repair paths read and repair a real consolidation row', async () => {
    const [page] = await engine.executeRaw<{ id: number }>(`INSERT INTO pages(source_id,slug,type,title,compiled_truth,source_path)
      VALUES('default','part5/default-seed','note','Part 5 default seed','fixture','part5/default-seed.md') RETURNING id`);
    expect(await countLivePagesAtPathPrefix(engine, 'part5/default-')).toBe(1);
    expect(await listLivePagesBySourcePaths(engine, 'default', ['part5/default-seed.md'], -1)).toEqual([{
      id: page!.id, slug: 'part5/default-seed', revision: expect.any(String), source_path: 'part5/default-seed.md',
    }]);
    const [take] = await engine.executeRaw<{ id: number }>(`INSERT INTO takes(page_id,row_num,claim,kind,holder,weight,since_date,source,active)
      VALUES($1,1,'fixture','fact','self',1,'2026-01-01','fixture',true) RETURNING id`, [page!.id]);
    const validFrom = '2026-01-01T00:00:00Z';
    const [fact] = await engine.executeRaw<{ id: number }>(`INSERT INTO facts(source_id,entity_slug,fact,source,valid_from,valid_until,consolidated_into)
      VALUES('default','part5/default-seed','fixture','fixture',$1::timestamptz,$1::timestamptz,$2) RETURNING id`, [validFrom, take!.id]);
    expect(await restoreConsolidationTie(engine, { source_id: 'default', id: fact!.id, entity_slug: 'part5/default-seed', take_id: take!.id, valid_from: validFrom, partners: [] })).toBe(true);
    expect(await engine.executeRaw<{ valid_until: string | null }>('SELECT valid_until::text AS valid_until FROM facts WHERE id=$1', [fact!.id]))
      .toEqual([{ valid_until: null }]);
  });

  test('legacy raw-read helpers execute their real callback and engine paths', async () => {
    await engine.executeRaw(`INSERT INTO pages(source_id,slug,type,title,compiled_truth)
      VALUES('default','part5/default-callback','part5-callback','callback','fixture')`);
    const legacyCallback: EngineRawRead = async <R = Record<string, unknown>>(statement: string, params?: unknown[]) => engine.executeRaw<R>(statement, params);
    expect(await countConversationPipelinePages(legacyCallback, ['part5-callback'], [])).toBe(1);
    expect(await countConversationPipelinePages(engine, [], [])).toBe(0);
    expect(await countLegacyUnknownBySource(engine, null)).toEqual([{ source_id: 'default', n: expect.any(Number) }]);
    expect(await readPurgeSourceLocalPath(engine, 'default')).toBeNull();
    expect(await listGitEffectsCarryingReason(engine, 'default', 'x', 'x', 'x')).toEqual([]);
  });
});

describe.skipIf(!productRequested)('Part 5 legacy refusal product paths', () => {
  beforeAll(async () => {
    sql = new PGLiteEngine();
    await sql.connect({});
    await sql.initSchema();
    ({ engine: postgres, close: closePostgres } = await isolatedPersistencePostgres(postgresUrl!));
    rust = await openRustBrain();
  }, 120_000);

  afterAll(async () => {
    await sql?.disconnect();
    await closePostgres?.();
    await rust?.engine.disconnect();
    if (rust) removeBrainDir(rust.dir);
  });

  test('sync tombstone scan retains SQL result and names its Rust loss', async () => {
    expect(await readUnreviewedSyncTombstones(sql, 1)).toEqual([]);
    expect(await readUnreviewedSyncTombstones(postgres, 1)).toEqual([]);
    expectRawSqlMember(await refusalOf(() => readUnreviewedSyncTombstones(rust.engine, 1)), 'listUnreviewedSyncTombstones');
  });

  test('synopsis-tier read retains SQL result and names its Rust loss', async () => {
    expect(await readSynopsisTierConfig(sql)).toMatchObject({ synopsis_sources: [] });
    expect(await readSynopsisTierConfig(postgres)).toMatchObject({ synopsis_sources: [] });
    expectRawSqlMember(await refusalOf(() => readSynopsisTierConfig(rust.engine)), 'readSynopsisTierSources');
  });

  test('closed-loop retry read retains SQL result and names its Rust loss', async () => {
    expect(await closedLoopWithActiveFact(sql, null, 1)).toBeNull();
    expect(await closedLoopWithActiveFact(postgres, null, 1)).toBeNull();
    expectRawSqlMember(await refusalOf(() => closedLoopWithActiveFact(rust.engine, null, 1)), 'closedLoopWithActiveFact');
  });

  test('two-pass hydration retains SQL result and the Rust engine serves it the same', async () => {
    expect(await hydrateChunks(sql, [1])).toEqual([]);
    expect(await hydrateChunks(postgres, [1])).toEqual([]);
    // listWalkChunkRows is a typed Rust member now, so the Rust answer is the PGLite answer, not a raw_sql refusal.
    expect(await hydrateChunks(rust.engine, [1])).toEqual(await hydrateChunks(sql, [1]));
    // The same reads on a seeded code page, on new engines so the shared ones stay empty for the cases below.
    await withFreshArms(async arms => {
      const seeded: Array<{ name: string; engine: BrainEngine; ids: number[] }> = [];
      for (const { name, engine } of arms) {
        await engine.putPage('part5/served-code', { type: 'code', page_kind: 'code', title: 'run (typescript)', compiled_truth: 'function run() {}', timeline: '' } as never);
        await installChunks(engine, 'part5/served-code', [chunk(0, 'function run() {}', { language: 'typescript', symbol_name: 'run', symbol_type: 'function', symbol_name_qualified: 'part5.served.run' })]);
        seeded.push({ name, engine, ids: (await engine.getChunks('part5/served-code')).map(c => c.id) });
      }
      // Chunk ids come from each engine's own sequence, so an answer is compared with ids replaced by their position in that engine's chunk list.
      const seen = async ({ engine, ids }: { engine: BrainEngine; ids: number[] }) => {
        const at = (id: number) => `chunk#${ids.indexOf(id)}`;
        return {
          hydrated: (await hydrateChunks(engine, ids)).map(r => ({ ...r, chunk_id: at(r.chunk_id), page_id: typeof r.page_id })),
          anchors: (await expandAnchors(engine, [], { nearSymbol: 'part5.served.run' })).map(a => ({ ...a, chunk_id: at(a.chunk_id) })),
          languages: await symbolLanguages(engine, 'part5.served.run', 'default'),
          supported: [...await supportedChunkIds(engine, ids)].map(at),
        };
      };
      const expected = await seen(seeded[0]!);
      expect(expected).toMatchObject({ hydrated: [{ slug: 'part5/served-code', chunk_id: 'chunk#0' }], anchors: [{ chunk_id: 'chunk#0', hop: 0, source: 'anchor' }], languages: ['typescript'], supported: ['chunk#0'] });
      for (const arm of seeded.slice(1)) expect(await seen(arm), arm.name).toEqual(expected);
    });
  });

  test('near-symbol anchors retain SQL result and the Rust engine serves it the same', async () => {
    expect(await expandAnchors(sql, [], { nearSymbol: 'example.symbol' })).toEqual([]);
    expect(await expandAnchors(postgres, [], { nearSymbol: 'example.symbol' })).toEqual([]);
    // listSymbolChunkIds is a typed Rust member now, so the Rust answer is the PGLite answer, not a raw_sql refusal.
    expect(await expandAnchors(rust.engine, [], { nearSymbol: 'example.symbol' })).toEqual(await expandAnchors(sql, [], { nearSymbol: 'example.symbol' }));
  });

  test('open-twin scan retains SQL result and the Rust engine serves it the same, through the typed members only', async () => {
    expect(await openTwins(sql, [{ source_id: 'default', slug: 'missing' }], [], () => '')).toEqual({ count: 0, twins: [], commands: [] });
    expect(await openTwins(postgres, [{ source_id: 'default', slug: 'missing' }], [], () => '')).toEqual({ count: 0, twins: [], commands: [] });
    // Not a refusal of any kind: reading the members through executeRaw would refuse naming executeRaw, a raw stub leak.
    expect(await openTwins(rust.engine, [{ source_id: 'default', slug: 'missing' }], [], () => '')).toEqual(await openTwins(sql, [{ source_id: 'default', slug: 'missing' }], [], () => ''));
    // The scan with an enabled member outside the change and a twin in another source, on new engines so the shared ones stay as they were.
    await withFreshArms(async arms => {
      const outcomes: Array<{ name: string; found: unknown }> = [];
      for (const { name, engine } of arms) {
        await createSource(engine, name, 'part5-twin-src');
        await engine.insertAccessMember({ id: 'part5-twin-reader', displayName: null, email: null, kind: 'person', groups: ['part5-twin-group'], bindTokenId: null });
        const note = { type: 'note' as const, title: 'Twin', compiled_truth: 'twin body', timeline: '', frontmatter: {} };
        await engine.putPage('part5/twin', note);
        // Only the member's group reads the twin, so the answer depends on the member's groups reaching the scan.
        await engine.putPage('part5/twin', { ...note, frontmatter: { readable_by: ['group:part5-twin-group'] } }, { sourceId: 'part5-twin-src' });
        outcomes.push({ name, found: await openTwins(engine, [{ source_id: 'default', slug: 'part5/twin' }], [], (source, slugs) => `cover ${source} ${slugs.join(',')}`) });
      }
      expect(outcomes[0]!.found).toEqual({
        count: 1, twins: [{ source_id: 'part5-twin-src', slug: 'part5/twin', twin_of: 'default:part5/twin' }], commands: ['cover part5-twin-src part5/twin'],
      });
      for (const outcome of outcomes.slice(1)) expect(outcome.found, outcome.name).toEqual(outcomes[0]!.found);
    });
  });

  test('moved-page fallback queries retain SQL values and name separate Rust losses', async () => {
    for (const engine of [sql, postgres]) {
      expect(await listLivePagesByFileName(engine, 'default', 1, 'missing.md')).toEqual([]);
      expect(await listLivePagesSharingFrontmatterId(engine, 'default', 1)).toEqual([]);
    }
    expectRawSqlMember(await refusalOf(() => listLivePagesByFileName(rust.engine, 'default', 1, 'missing.md')), 'listLivePagesByFileName');
    expectRawSqlMember(await refusalOf(() => listLivePagesSharingFrontmatterId(rust.engine, 'default', 1)), 'listLivePagesSharingFrontmatterId');
  });

  test('lineage and embedding helpers retain SQL values and name separate Rust losses', async () => {
    for (const engine of [sql, postgres]) {
      expect(await readConceptInputRows(engine, [])).toEqual([]);
      expect(await readAtomLineageRows(engine, ['default'], [])).toEqual([]);
      expect(await listUnembeddedChunkPages(engine, [])).toEqual([]);
    }
    expectRawSqlMember(await refusalOf(() => readConceptInputRows(rust.engine, [])), 'listConceptInputRows');
    expectRawSqlMember(await refusalOf(() => readAtomLineageRows(rust.engine, ['default'], [])), 'listAtomLineageRows');
    expectRawSqlMember(await refusalOf(() => listUnembeddedChunkPages(rust.engine, [])), 'listUnembeddedChunkPages');
  });

  test('existing guarded helper entries retain empty SQL results, with the served ones equal on Rust and the rest named Rust losses', async () => {
    const selection = { source_id: 'default', created_before: new Date(0).toISOString(), classes: [], ids: null, ids_file: null, after: 0, undo: null };
    for (const engine of [sql, postgres]) {
      expect(await restorableAtoms(engine, ['default'])).toEqual([]);
      expect(await keptCounts(engine, ['default'])).toEqual({ origin_gone: 0, replaced: 0, older_generation: 0 });
      expect(await symbolLanguages(engine, 'missing.symbol', 'default')).toEqual([]);
      expect(await supportedChunkIds(engine, [1])).toEqual(new Set());
      expect(await staleAtoms(engine, ['default'])).toEqual([]);
      expect((await planEvents(engine, ['default'])).changes).toEqual([]);
      expect((await planAliases(engine, ['default'])).changes).toEqual([]);
      expect((await planNamed(engine, ['default'], [])).changes).toEqual([]);
      expect(await countReasons(engine, selection)).toEqual({ eligible: {}, excluded: {} });
    }
    // listSymbolLanguages and listSupportedChunkIds are typed Rust members now: the Rust answer is the PGLite answer.
    expect(await symbolLanguages(rust.engine, 'missing.symbol', 'default')).toEqual(await symbolLanguages(sql, 'missing.symbol', 'default'));
    expect(await supportedChunkIds(rust.engine, [1])).toEqual(await supportedChunkIds(sql, [1]));
    const cases: Array<[string, () => Promise<unknown>]> = [
      ['listRestorableAtoms', () => restorableAtoms(rust.engine, ['default'])],
      ['countKeptAtomRetirements', () => keptCounts(rust.engine, ['default'])],
      ['listStaleAtoms', () => staleAtoms(rust.engine, ['default'])],
      ['listChronicleEventVisibilityRows', () => planEvents(rust.engine, ['default'])],
      ['listAliasOnlyPrivatePages', () => planAliases(rust.engine, ['default'])],
      ['listNamedVisibilityRows', () => planNamed(rust.engine, ['default'], [])],
      ['countOpenFactReasons', () => countReasons(rust.engine, selection)],
    ];
    for (const [member, run] of cases) expectRawSqlMember(await refusalOf(run), member);
  });

  test('additional real helper entries retain empty SQL results and named Rust losses', async () => {
    const scope = { brain_id: 'host', source_ids: ['default'] };
    for (const engine of [sql, postgres]) {
      expect(await probePrefix(engine, 'missing/', undefined)).toEqual({ count: 0, sample: [] });
      expect((await planLineage(engine, ['default'])).changes).toEqual([]);
      await scanLabelled(engine, ['default'], () => { throw new Error('empty fixture should not visit'); });
      expect((await windowDependents(engine, [])).counts).toEqual({ derived_from: 0, atom: 0, concept: 0, life_chronicle: 0 });
      expect(await reembedding(engine, [])).toEqual([]);
    }
    expectRawSqlMember(await refusalOf(() => probePrefix(rust.engine, 'missing/', undefined)), 'probeUntypedPathPrefix');
    expectRawSqlMember(await refusalOf(() => planLineage(rust.engine, ['default'])), 'listConceptLineageRows');
    expectRawSqlMember(await refusalOf(() => scanLabelled(rust.engine, ['default'], () => {})), 'listLabelledPages');
    expectRawSqlMember(await refusalOf(() => windowDependents(rust.engine, [])), 'listClearDependents');
    expectRawSqlMember(await refusalOf(() => reembedding(rust.engine, [{ entry: { page_id: 1 } }] as never)), 'listContextualRetrievalModes');
  });

  test('seeded legacy queries reach their SQL branches and retain exact Rust losses', async () => {
    const scope = { brain_id: 'part5-fixture', source_ids: ['default'] };
    for (const engine of [sql, postgres]) {
      const [old] = await engine.executeRaw<{ id: number }>(`INSERT INTO pages(source_id,slug,type,title,compiled_truth,frontmatter)
        VALUES('default','part5/frontmatter-old','note','old','fixture','{"id":"shared-part5"}'::jsonb) RETURNING id`);
      await engine.executeRaw(`INSERT INTO pages(source_id,slug,type,title,compiled_truth,frontmatter)
        VALUES('default','part5/frontmatter-sibling','note','sibling','fixture','{"id":"shared-part5"}'::jsonb),
          ('default','part5/frontmatter-other','note','other','fixture','{"id":"other-part5"}'::jsonb)`);
      expect(await listLivePagesSharingFrontmatterId(engine, 'default', old!.id)).toEqual([{ slug: 'part5/frontmatter-sibling' }]);

      const [restore] = await engine.executeRaw<{ id: number; revision: string }>(`INSERT INTO pages(source_id,slug,type,title,compiled_truth,frontmatter)
        VALUES('default','part5/restore','note','restore','fixture','{}'::jsonb) RETURNING id, knowledge_revision::text AS revision`);
      const ledger = { path: '', unreadable: 0, record() {}, lines: [{ at: '2026-01-01T00:00:00Z', brain_id: scope.brain_id, source_id: 'default', slug: 'part5/restore', page_id: restore!.id,
        revision_before: restore!.revision, request_id: 'part5-restore', removed: { access: 'private' }, phase: 'intent' }] };
      expect((await planRestore(engine, scope, { source_ids: ['default'], class: 'restore' }, ledger)).entries).toEqual([
        expect.objectContaining({ page_id: restore!.id, slug: 'part5/restore', labels: { access: 'private' } }),
      ]);

      const [cleared] = await engine.executeRaw<{ id: number; revision: string }>(`INSERT INTO pages(source_id,slug,type,title,compiled_truth,frontmatter)
        VALUES('default','part5/clear-origin','note','origin','fixture','{"access":"private","visibility":"private"}'::jsonb) RETURNING id, knowledge_revision::text AS revision`);
      const [dependent] = await engine.executeRaw<{ id: number }>(`INSERT INTO pages(source_id,slug,type,title,compiled_truth,frontmatter)
        VALUES('default','part5/clear-dependent','note','dependent','fixture','{"derived_from":"part5/clear-origin"}'::jsonb) RETURNING id`);
      const clear = { mode: 'clear' as const, class: 'alias-and-visibility' as const, brain_id: scope.brain_id, source_id: 'default', slug: 'part5/clear-origin', page_id: cleared!.id,
        revision: cleared!.revision, labels: { access: 'private', visibility: 'private' }, chars: 0, selection: { source_ids: ['default'], class: 'alias-and-visibility' as const } };
      expect(await windowDependents(engine, [clear] as never)).toEqual({ counts: { derived_from: 1, atom: 0, concept: 0, life_chronicle: 0 }, exposes: new Map([[cleared!.id, [dependent!.id]]]) });

      const [modePage] = await engine.executeRaw<{ id: number }>(`INSERT INTO pages(source_id,slug,type,title,compiled_truth,contextual_retrieval_mode)
        VALUES('default','part5/synopsis','note','synopsis','fixture','per_chunk_synopsis') RETURNING id`);
      const item = { entry: { page_id: modePage!.id } } as never;
      expect(await reembedding(engine, [item])).toEqual([item]);
    }
    expectRawSqlMember(await refusalOf(() => listLivePagesSharingFrontmatterId(rust.engine, 'default', 1)), 'listLivePagesSharingFrontmatterId');
    expectRawSqlMember(await refusalOf(() => planRestore(rust.engine, scope, { source_ids: ['default'], class: 'restore' }, { path: '', unreadable: 0, record() {}, lines: [{ brain_id: scope.brain_id, source_id: 'default', slug: 'x', page_id: 1, removed: { access: 'private' } }] })), 'listLiveLabelRows');
    expectRawSqlMember(await refusalOf(() => windowDependents(rust.engine, [{ mode: 'clear', page_id: 1, source_id: 'default', slug: 'x', labels: { access: 'private' } }] as never)), 'listClearDependents');
    expectRawSqlMember(await refusalOf(() => reembedding(rust.engine, [{ entry: { page_id: 1 } }] as never)), 'listContextualRetrievalModes');
  });

  test('final real helpers retain SQL results and exact named Rust losses', async () => {
    const scope = { brain_id: 'host', source_ids: ['default'] };
    const ledger = { path: '', lines: [], unreadable: 0, record() {} };
    const pair = { source_id: 'default', old: { page_id: 1, slug: 'old', revision: '1', path: 'old.md' }, survivor: { page_id: 2, slug: 'new', revision: '1', path: 'new.md' }, old_blob: '', move_commit: '', evidence: 'same_commit' as const, evidence_commit: '', observed_at: '' };
    const tie = { source_id: 'default', id: 1, entity_slug: 'missing', take_id: 1, valid_from: '2020-01-01T00:00:00Z', partners: [] };
    for (const engine of [sql, postgres]) {
      expect(await countLivePagesAtPathPrefix(engine, 'missing/')).toBe(0);
      expect(await hasSegmentedHistory(engine, 1)).toBe(false);
      expect(await listLivePagesBySourcePaths(engine, 'default', ['missing.md'], 1)).toEqual([]);
      expect(await pairLocked(engine, pair)).toBe('old changed');
      expect((await planRestore(engine, scope, { source_ids: ['default'], class: 'restore' }, ledger)).entries).toEqual([]);
      expect(await restoreConsolidationTie(engine, tie)).toBe(false);
      await engine.executeRaw("INSERT INTO sources(id,name) VALUES('part5-mode','part5-mode') ON CONFLICT (id) DO NOTHING");
      await runSetCrMode(engine, ['part5-mode', 'title']);
      expect(await engine.executeRaw<{ contextual_retrieval_mode: string | null }>("SELECT contextual_retrieval_mode FROM sources WHERE id='part5-mode'")).toEqual([{ contextual_retrieval_mode: 'title' }]);
    }
    expectRawSqlMember(await refusalOf(() => countLivePagesAtPathPrefix(rust.engine, 'missing/')), 'countLivePagesAtPathPrefix');
    expectRawSqlMember(await refusalOf(() => hasSegmentedHistory(rust.engine, 1)), 'hasSegmentedHistory');
    expectRawSqlMember(await refusalOf(() => listLivePagesBySourcePaths(rust.engine, 'default', ['missing.md'], 1)), 'listLivePagesBySourcePaths');
    expectRawSqlMember(await refusalOf(() => pairLocked(rust.engine, pair)), 'readLivePagesByIds');
    expectRawSqlMember(await refusalOf(() => planRestore(rust.engine, scope, { source_ids: ['default'], class: 'restore' }, ledger)), 'listLiveLabelRows');
    expectRawSqlMember(await refusalOf(() => restoreConsolidationTie(rust.engine, tie)), 'restoreConsolidationTie');
    expectRawSqlMember(await refusalOf(() => runSetCrMode(rust.engine, ['missing', 'title'])), 'setSourceContextualMode');
  });

  test('seeded repair paths retain SQL shapes and write effects', async () => {
    for (const engine of [sql, postgres]) {
      const [page] = await engine.executeRaw<{ id: number }>(`INSERT INTO pages(source_id,slug,type,title,compiled_truth,source_path)
        VALUES('default','part5/seed','note','Part 5 seed','fixture','part5/seed.md') RETURNING id`);
      expect(await countLivePagesAtPathPrefix(engine, 'part5/')).toBe(1);
      expect(await listLivePagesBySourcePaths(engine, 'default', ['part5/seed.md'], -1)).toEqual([{
        id: page!.id, slug: 'part5/seed', revision: expect.any(String), source_path: 'part5/seed.md',
      }]);
      const [take] = await engine.executeRaw<{ id: number }>(`INSERT INTO takes(page_id,row_num,claim,kind,holder,weight,since_date,source,active)
        VALUES($1,1,'fixture','fact','self',1,'2026-01-01','fixture',true) RETURNING id`, [page!.id]);
      const validFrom = '2026-01-01T00:00:00Z';
      const [fact] = await engine.executeRaw<{ id: number }>(`INSERT INTO facts(source_id,entity_slug,fact,source,valid_from,valid_until,consolidated_into)
        VALUES('default','part5/seed','fixture','fixture',$1::timestamptz,$1::timestamptz,$2) RETURNING id`, [validFrom, take!.id]);
      expect(await restoreConsolidationTie(engine, { source_id: 'default', id: fact!.id, entity_slug: 'part5/seed', take_id: take!.id, valid_from: validFrom, partners: [] })).toBe(true);
      expect(await engine.executeRaw<{ valid_until: string | null }>('SELECT valid_until::text AS valid_until FROM facts WHERE id=$1', [fact!.id]))
        .toEqual([{ valid_until: null }]);
    }
  });

  test('operation-level guards retain SQL results and named Rust losses, and the claim-conflict sweep answers alike on all three engines', async () => {
    const selection = { source_id: 'default', created_before: new Date(0).toISOString(), classes: [], ids: null, ids_file: null, after: 0, undo: null };
    const row = { source_id: 'default', page_id: 1, content_hash: 'missing', extractor_version: 2, slug: 'missing', state: 'pending' } as ChronicleLedgerRow;
    for (const engine of [sql, postgres]) {
      expect(await planWindow(engine, selection, 1, null)).toEqual([]);
      expect(await tightenDatabaseFacts(engine, 'default', [])).toEqual([]);
      expect(await claimChronicleRow(engine, row)).toBeNull();
      expect((await runClaimConflicts(engine, { dryRun: true })).status).toBeDefined();
    }
    // The claim-conflict sweep reads through typed members now, so the Rust engine answers it like the SQL engines.
    // Earlier tests in this file add other sources to some brains only, so the compare is on the shared default source.
    const conflictRun = async (engine: Parameters<typeof runClaimConflicts>[0]) => {
      const run = await runClaimConflicts(engine, { dryRun: true });
      return { status: run.status, warnings: run.warnings, default: run.sources.filter(entry => entry.source_id === 'default') };
    };
    const sqlConflicts = await conflictRun(sql);
    expect(sqlConflicts).toEqual({ status: 'complete', warnings: [], default: [{ source_id: 'default', status: 'complete', pairs: [], proposals_written: 0, already_proposed: 0, deferred: 0 }] });
    expect(await conflictRun(postgres)).toEqual(sqlConflicts);
    expect(await conflictRun(rust.engine)).toEqual(sqlConflicts);
    expectRawSqlMember(await refusalOf(() => planWindow(rust.engine, selection, 1, null)), 'listOpenFactsWindow');
    expectRawSqlMember(await refusalOf(() => tightenDatabaseFacts(rust.engine, 'default', [])), 'tightenDatabaseFactVisibility');
    expectRawSqlMember(await refusalOf(() => claimChronicleRow(rust.engine, row)), 'chronicleStore');
  });

  test('legacy raw-read helpers preserve callback mode and accept real engines', async () => {
    await sql.executeRaw(`INSERT INTO pages(source_id,slug,type,title,compiled_truth)
      VALUES('default','part5/callback','part5-callback','callback','fixture')`);
    const legacyCallback: EngineRawRead = async <R = Record<string, unknown>>(statement: string, params?: unknown[]) => sql.executeRaw<R>(statement, params);
    expect(await countConversationPipelinePages(legacyCallback, ['part5-callback'], [])).toBe(1);
    for (const engine of [sql, postgres]) {
      expect(await countConversationPipelinePages(engine, [], [])).toBe(0);
      expect(await countLegacyUnknownBySource(engine, null)).toEqual([
        { source_id: 'default', n: expect.any(Number) },
      ]);
      expect(await readPurgeSourceLocalPath(engine, 'default')).toBeNull();
      expect(await listGitEffectsCarryingReason(engine, 'default', 'x', 'x', 'x')).toEqual([]);
    }
    expectRawSqlMember(await refusalOf(() => countConversationPipelinePages(rust.engine, [], [])), 'countConversationPipelinePages');
    expectRawSqlMember(await refusalOf(() => countLegacyUnknownBySource(rust.engine, null)), 'countLegacyUnknownBySource');
    expectRawSqlMember(await refusalOf(() => readPurgeSourceLocalPath(rust.engine, 'default')), 'readPurgeSourceLocalPath');
    expectRawSqlMember(await refusalOf(() => listGitEffectsCarryingReason(rust.engine, 'default', 'x', 'x', 'x')), 'listGitEffectsCarryingReason');
  });
});
