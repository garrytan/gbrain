import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import type { BrainEngine } from '../src/core/engine.ts';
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

const engines: BrainEngine[] = [];
const closers: Array<() => Promise<void>> = [];

describe('Part 5 legacy SQL read and repair paths', () => {
  beforeAll(async () => {
    for (const backend of testBackends()) {
      if (backend === 'postgres') {
        const { engine, close } = await isolatedPersistencePostgres(requirePostgresTestDatabase());
        engines.push(engine);
        closers.push(close);
        continue;
      }
      const engine = new PGLiteEngine();
      await engine.connect({});
      await engine.initSchema();
      engines.push(engine);
      closers.push(() => engine.disconnect());
    }
  }, 120_000);

  afterAll(async () => { for (const close of closers) await close(); });

  test('sync tombstone scan retains SQL result', async () => {
    for (const engine of engines) expect(await readUnreviewedSyncTombstones(engine, 1)).toEqual([]);
  });

  test('synopsis-tier read retains SQL result', async () => {
    for (const engine of engines) expect(await readSynopsisTierConfig(engine)).toMatchObject({ synopsis_sources: [] });
  });

  test('closed-loop retry read retains SQL result', async () => {
    for (const engine of engines) expect(await closedLoopWithActiveFact(engine, null, 1)).toBeNull();
  });

  test('two-pass hydration retains SQL result', async () => {
    for (const engine of engines) expect(await hydrateChunks(engine, [1])).toEqual([]);
  });

  test('near-symbol anchors retain SQL result', async () => {
    for (const engine of engines) expect(await expandAnchors(engine, [], { nearSymbol: 'example.symbol' })).toEqual([]);
  });

  test('open-twin scan finds no twin of a missing page', async () => {
    for (const engine of engines) expect(await openTwins(engine, [{ source_id: 'default', slug: 'missing' }], [], () => '')).toEqual({ count: 0, twins: [], commands: [] });
  });

  test('moved-page fallback queries retain SQL values', async () => {
    for (const engine of engines) {
      expect(await listLivePagesByFileName(engine, 'default', 1, 'missing.md')).toEqual([]);
      expect(await listLivePagesSharingFrontmatterId(engine, 'default', 1)).toEqual([]);
    }
  });

  test('lineage and embedding helpers retain SQL values', async () => {
    for (const engine of engines) {
      expect(await readConceptInputRows(engine, [])).toEqual([]);
      expect(await readAtomLineageRows(engine, ['default'], [])).toEqual([]);
      expect(await listUnembeddedChunkPages(engine, [])).toEqual([]);
    }
  });

  test('existing guarded helper entries retain empty SQL results', async () => {
    const selection = { source_id: 'default', created_before: new Date(0).toISOString(), classes: [], ids: null, ids_file: null, after: 0, undo: null };
    for (const engine of engines) {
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
  });

  test('additional real helper entries retain empty SQL results', async () => {
    const scope = { brain_id: 'host', source_ids: ['default'] };
    for (const engine of engines) {
      expect(await probePrefix(engine, 'missing/', undefined)).toEqual({ count: 0, sample: [] });
      expect((await planLineage(engine, ['default'])).changes).toEqual([]);
      await scanLabelled(engine, ['default'], () => { throw new Error('empty fixture should not visit'); });
      expect((await windowDependents(engine, [])).counts).toEqual({ derived_from: 0, atom: 0, concept: 0, life_chronicle: 0 });
      expect(await reembedding(engine, [])).toEqual([]);
    }
  });

  test('seeded legacy queries reach their SQL branches', async () => {
    const scope = { brain_id: 'part5-fixture', source_ids: ['default'] };
    for (const engine of engines) {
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
  });

  test('final real helpers retain SQL results', async () => {
    const scope = { brain_id: 'host', source_ids: ['default'] };
    const ledger = { path: '', lines: [], unreadable: 0, record() {} };
    const pair = { source_id: 'default', old: { page_id: 1, slug: 'old', revision: '1', path: 'old.md' }, survivor: { page_id: 2, slug: 'new', revision: '1', path: 'new.md' }, old_blob: '', move_commit: '', evidence: 'same_commit' as const, evidence_commit: '', observed_at: '' };
    const tie = { source_id: 'default', id: 1, entity_slug: 'missing', take_id: 1, valid_from: '2020-01-01T00:00:00Z', partners: [] };
    for (const engine of engines) {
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
  });

  test('seeded repair paths retain SQL shapes and write effects', async () => {
    for (const engine of engines) {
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

  test('operation-level guards retain SQL results', async () => {
    const selection = { source_id: 'default', created_before: new Date(0).toISOString(), classes: [], ids: null, ids_file: null, after: 0, undo: null };
    const row = { source_id: 'default', page_id: 1, content_hash: 'missing', extractor_version: 2, slug: 'missing', state: 'pending' } as ChronicleLedgerRow;
    for (const engine of engines) {
      expect(await planWindow(engine, selection, 1, null)).toEqual([]);
      expect(await tightenDatabaseFacts(engine, 'default', [])).toEqual([]);
      expect(await claimChronicleRow(engine, row)).toBeNull();
      expect((await runClaimConflicts(engine, { dryRun: true })).status).toBeDefined();
    }
  });

  test('legacy raw-read helpers preserve callback mode and accept real engines', async () => {
    for (const engine of engines) {
      await engine.executeRaw(`INSERT INTO pages(source_id,slug,type,title,compiled_truth)
        VALUES('default','part5/callback','part5-callback','callback','fixture')`);
      const legacyCallback: EngineRawRead = async <R = Record<string, unknown>>(statement: string, params?: unknown[]) => engine.executeRaw<R>(statement, params);
      expect(await countConversationPipelinePages(legacyCallback, ['part5-callback'], [])).toBe(1);
      expect(await countConversationPipelinePages(engine, [], [])).toBe(0);
      expect(await countLegacyUnknownBySource(engine, null)).toEqual([
        { source_id: 'default', n: expect.any(Number) },
      ]);
      expect(await readPurgeSourceLocalPath(engine, 'default')).toBeNull();
      expect(await listGitEffectsCarryingReason(engine, 'default', 'x', 'x', 'x')).toEqual([]);
    }
  });
});
