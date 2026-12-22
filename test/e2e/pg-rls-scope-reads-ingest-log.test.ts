/**
 * Live PostgreSQL 16 E2E proof for Workstream 1B:
 * - All promoted user-facing ScopedRead methods (pages, aliases, links, tags, files, chunks, facts, ontology,
 *   takes, stats, health, ingest_log, code_edges, salience) enforce app.scopes under a real NOBYPASSRLS role.
 * - #12791 remote get_ingest_log refills past dropped rows under strict RLS (both getIngestLog + remotePageAccess).
 * - Sibling diary callers (buildEntityCard, entity_timeline, find_conflicts, ontology_get/conflicts) enforce
 *   case-insensitive diary exclusion before LIMIT and RLS scope binding.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { OperationContext } from '../../src/core/ops/contract.ts';
import { operationsByName } from '../../src/core/operations.ts';
import { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { buildEntityCard } from '../../src/core/verbs/entity-card.ts';
import { hasDatabase, setupDB, teardownDB } from './helpers.ts';

const backend = process.env.GBRAIN_TEST_BACKEND ?? 'postgres-direct';
const role = `gbrain_ws1b_rls_${randomUUID().replaceAll('-', '')}`;

function makeCtx(engine: BrainEngine, opts: { remote?: boolean; sourceId?: string; sourceIds?: string[] } = {}): OperationContext {
  return {
    engine,
    config: {} as OperationContext['config'],
    logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as OperationContext['logger'],
    dryRun: false,
    sourceId: opts.sourceId ?? 'src-a',
    ...(opts.sourceIds ? { auth: { allowedSources: opts.sourceIds } as OperationContext['auth'] } : {}),
    remote: opts.remote as unknown as boolean,
  };
}

async function seedPage(
  engine: BrainEngine,
  opts: {
    slug: string;
    title: string;
    type: string;
    sourceId: string;
    path?: string;
    compiledTruth?: string;
    effectiveDate?: string | null;
    frontmatter?: Record<string, unknown>;
  },
): Promise<number> {
  const rows = await engine.executeRaw<{ id: number }>(
    `INSERT INTO pages (source_id, slug, type, title, source_path, compiled_truth, effective_date, frontmatter)
     VALUES ($1, $2, $3, $4, $5, $6, $7::timestamptz, $8::text::jsonb)
     RETURNING id`,
    [
      opts.sourceId,
      opts.slug,
      opts.type,
      opts.title,
      opts.path ?? `${opts.slug}.md`,
      opts.compiledTruth ?? `# ${opts.title}`,
      opts.effectiveDate ?? null,
      JSON.stringify(opts.frontmatter ?? {}),
    ],
  );
  return Number(rows[0]!.id);
}

async function asRole<T>(engine: BrainEngine, fn: (tx: BrainEngine) => Promise<T>, scopes?: string): Promise<T> {
  return engine.transaction(async (tx) => {
    await tx.executeRaw(`SET LOCAL ROLE ${role}`);
    if (scopes !== undefined) await tx.executeRaw(`SELECT set_config('app.scopes', $1, true)`, [scopes]);
    return fn(tx);
  });
}

(hasDatabase() ? describe : describe.skip)(`Workstream 1B: PG16 NOBYPASSRLS scoped reads, #12791 & sibling diary filters [${backend}]`, () => {
  let engine: PostgresEngine;
  let savedFlag: string | undefined;
  let roleCreated = false;
  const rlsTables: string[] = [];
  const openTables: string[] = [];

  const PAGE_SCOPED_TABLES = [
    'pages', 'content_chunks', 'links', 'tags', 'files', 'facts', 'takes',
    'page_versions', 'ingest_log', 'slug_aliases', 'code_edges_chunk', 'code_edges_symbol', 'timeline_entries',
  ];

  const todayIso = new Date().toISOString().slice(0, 10);
  const recentPubDate = new Date(Date.now() - 10 * 86_400_000).toISOString().slice(0, 10);
  const recentDiaryDate = new Date(Date.now() - 1 * 86_400_000).toISOString().slice(0, 10);

  beforeAll(async () => {
    engine = await setupDB();
    for (const id of ['default', 'src-a', 'src-b']) {
      await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1) ON CONFLICT (id) DO NOTHING', [id]);
    }

    // Seed parallel data in src-a (authorized) and src-b (forbidden cross-scope canary).
    for (const src of ['src-a', 'src-b'] as const) {
      const pAlice = await seedPage(engine, {
        slug: 'people/alice-rls',
        title: `Alice RLS ${src}`,
        type: 'person',
        sourceId: src,
        path: `people/alice-${src}.md`,
        compiledTruth: `Alice RLS ${src} is VP at Acme Example.`,
      });
      const pBeta = await seedPage(engine, {
        slug: 'companies/beta-rls',
        title: `Beta RLS ${src}`,
        type: 'company',
        sourceId: src,
        path: `companies/beta-${src}.md`,
        compiledTruth: `Beta RLS ${src} builds widgets.`,
      });
      await seedPage(engine, {
        slug: 'notes/orphan-rls',
        title: `Orphan ${src}`,
        type: 'note',
        sourceId: src,
      });
      await seedPage(engine, {
        slug: 'notes/public-meeting',
        title: `Public Meeting ${src}`,
        type: 'note',
        sourceId: src,
      });
      await seedPage(engine, {
        slug: `Life/Diary/${recentDiaryDate}`,
        title: `Mixed Diary ${src}`,
        type: 'diary',
        sourceId: src,
        compiledTruth: `Alice RLS ${src} moved to Mars.`,
      });

      await engine.executeRaw(
        `INSERT INTO slug_aliases (source_id, alias_slug, canonical_slug) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
        [src, `people/alice-old-${src}`, 'people/alice-rls'],
      );
      await engine.addLink('people/alice-rls', 'companies/beta-rls', `works at ${src}`, 'works_at', undefined, undefined, undefined, { fromSourceId: src, toSourceId: src });
      await engine.addTag('people/alice-rls', `tag-${src}`, { sourceId: src });
      await engine.upsertFile({
        source_id: src,
        page_slug: 'people/alice-rls',
        page_id: pAlice,
        filename: `doc-${src}.pdf`,
        storage_path: `files/${src}/doc.pdf`,
        mime_type: 'application/pdf',
        size_bytes: 128,
        content_hash: `hash-${src}`,
      });
      await engine.upsertChunks('people/alice-rls', [{
        chunk_index: 0,
        chunk_text: `chunk text for ${src}`,
        chunk_source: 'compiled_truth',
      }], { sourceId: src, pageId: pAlice, sealChunkerVersion: 4 });
      await engine.executeRaw(`UPDATE pages SET text_projection_revision = knowledge_revision WHERE id = $1`, [pAlice]);
      const chunkRows = await engine.executeRaw<{ id: number }>(
        `SELECT id FROM content_chunks WHERE page_id = $1 LIMIT 1`,
        [pAlice],
      );
      const chunkId = Number(chunkRows[0]!.id);
      await engine.addCodeEdges([{
        from_chunk_id: chunkId,
        to_chunk_id: null,
        from_symbol_qualified: `mod.fnA_${src}`,
        to_symbol_qualified: `mod.fnB_${src}`,
        edge_type: 'calls',
        edge_metadata: {},
        source_id: src,
      }]);

      await engine.createVersion('people/alice-rls', { sourceId: src, reason: `init-${src}` });

      // Facts + supersession + trajectory + ontology
      await engine.executeRaw(
        `INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, dimension, value, value_hash, dim_status, confidence, source, source_markdown_slug, valid_from, claim_metric, claim_value, source_session)
         VALUES
           ($1, 'people/alice-rls', $2, 'fact', 'world', 'role', $3, $4, 'active', 0.7, 'notes/public-meeting', 'notes/public-meeting', '2026-06-01T00:00:00Z', 'arr', 100, $5),
           ($1, 'people/alice-rls', $6, 'fact', 'world', 'role', $7, $8, 'active', 0.95, $9, $9, '2026-06-25T00:00:00Z', NULL, NULL, $5)`,
        [
          src,
          `role: Founder ${src}`,
          `Founder ${src}`,
          `vh-pub-${src}`,
          `sess-${src}`,
          `role: Secret Diary Role ${src}`,
          `Secret Diary Role ${src}`,
          `vh-diary-${src}`,
          `Life/Diary/${recentDiaryDate}`,
        ],
      );
      // Seed a superseded fact (listSupersessions) and a 2-source non-diary conflict (findOntologyConflicts) per source.
      const [{ id: newStageId }] = await engine.executeRaw<{ id: number }>(
        `INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, dimension, value, value_hash, dim_status, confidence, source, source_markdown_slug, valid_from)
         VALUES ($1, 'people/alice-rls', $2, 'fact', 'world', 'stage', $3, $4, 'active', 0.8, 'notes/public-meeting', 'notes/public-meeting', '2026-01-01T00:00:00Z')
         RETURNING id`,
        [src, `stage: Series A ${src}`, `Series A ${src}`, `vh-sa-${src}`],
      );
      await engine.executeRaw(
        `INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, dimension, value, value_hash, dim_status, confidence, source, source_markdown_slug, valid_from, expired_at, superseded_by)
         VALUES ($1, 'people/alice-rls', $2, 'fact', 'world', 'stage', $3, $4, 'superseded', 0.7, 'notes/public-meeting', 'notes/public-meeting', '2025-01-01T00:00:00Z', now(), $5)`,
        [src, `stage: Seed ${src}`, `Seed ${src}`, `vh-seed-${src}`, Number(newStageId)],
      );
      await engine.executeRaw(
        `INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, dimension, value, value_hash, dim_status, confidence, source, source_markdown_slug, valid_from)
         VALUES
           ($1, 'people/alice-rls', $2, 'fact', 'world', 'hq', $3, $4, 'active', 0.8, 'notes/public-meeting', 'notes/public-meeting', '2026-02-01T00:00:00Z'),
           ($1, 'people/alice-rls', $5, 'fact', 'world', 'hq', $6, $7, 'active', 0.8, 'companies/beta-rls', 'companies/beta-rls', '2026-02-02T00:00:00Z')`,
        [
          src,
          `hq: Austin ${src}`, `Austin ${src}`, `vh-hq1-${src}`,
          `hq: Boston ${src}`, `Boston ${src}`, `vh-hq2-${src}`,
        ],
      );

      // Takes (1 resolved take for scorecard/calibration + 1 unresolved old take for stale takes)
      await engine.addTakesBatch([
        {
          page_id: pBeta,
          row_num: 1,
          claim: `Market prediction for ${src}`,
          kind: 'bet',
          holder: `holder-${src}`,
          weight: 0.8,
          since_date: '2026-06-01',
          source: 'notes/public-meeting',
        },
        {
          page_id: pBeta,
          row_num: 2,
          claim: `Open stale prediction for ${src}`,
          kind: 'prediction',
          holder: `holder-${src}`,
          weight: 0.6,
          since_date: '2024-01-01',
          source: 'notes/public-meeting',
        },
      ]);
      const takeVec = '[' + Array.from({ length: 1536 }, (_, i) => (i === 0 ? 1 : 0)).join(',') + ']';
      await engine.executeRaw(
        `UPDATE takes SET resolved_at = now(), resolved_outcome = true, resolved_quality = 'correct', embedding = $2::vector WHERE page_id = $1 AND row_num = 1`,
        [pBeta, takeVec],
      );

      // Timeline entries (public + mixed-case diary)
      await engine.addTimelineEntry('people/alice-rls', {
        date: recentPubDate,
        source: 'notes/public-meeting',
        summary: `public-event-${src}`,
        detail: '',
      }, { sourceId: src });
      for (let i = 1; i <= 5; i++) {
        await engine.addTimelineEntry('people/alice-rls', {
          date: recentDiaryDate,
          source: `Life/Diary/${recentDiaryDate}`,
          summary: `diary-event-${src}-${i}`,
          detail: '',
        }, { sourceId: src });
      }

      // Ingest log: 1 visible row behind 25 deleted-inbox rows
      await engine.logIngest({
        source_id: src,
        source_type: 'git_sync',
        source_ref: `/tmp/repo-${src} @ abc0001`,
        pages_updated: ['notes/public-meeting'],
        summary: `visible-ingest-${src}`,
      });
      for (let i = 0; i < 25; i++) {
        await engine.logIngest({
          source_id: src,
          source_type: 'git_sync',
          source_ref: `/tmp/repo-${src} @ ddd${String(i).padStart(4, '0')}`,
          pages_updated: ['notes/deleted-inbox'],
          summary: `dropped-ingest-${src}-${i}`,
        });
      }
    }

    // Create real non-owner NOBYPASSRLS role with ZERO default app.scopes (strict fail-closed).
    await engine.executeRaw(`CREATE ROLE ${role} NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS`);
    roleCreated = true;
    await engine.executeRaw(`GRANT USAGE ON SCHEMA public TO ${role}`);
    await engine.executeRaw(`GRANT SELECT ON ALL TABLES IN SCHEMA public TO ${role}`);

    const allTables = await engine.executeRaw<{ tablename: string }>(
      `SELECT tablename FROM pg_tables WHERE schemaname = 'public'`,
    );
    const scopeExpr = (col: string) =>
      `(current_setting('app.scopes', true) = '*' OR ${col} = ANY(string_to_array(current_setting('app.scopes', true), ',')))`;

    for (const { tablename } of allTables) {
      if (PAGE_SCOPED_TABLES.includes(tablename)) {
        await engine.executeRaw(`ALTER TABLE ${tablename} ENABLE ROW LEVEL SECURITY`);
        rlsTables.push(tablename);
        const policyExpr = ['content_chunks', 'links', 'tags', 'takes', 'page_versions', 'timeline_entries'].includes(tablename)
          ? tablename === 'links'
            ? `EXISTS (SELECT 1 FROM pages pf WHERE pf.id = from_page_id AND ${scopeExpr('pf.source_id')})`
            : `EXISTS (SELECT 1 FROM pages p WHERE p.id = page_id AND ${scopeExpr('p.source_id')})`
          : scopeExpr('source_id');
        await engine.executeRaw(`CREATE POLICY ${role}_${tablename} ON ${tablename} FOR SELECT TO ${role} USING (${policyExpr})`);
      } else {
        openTables.push(tablename);
        await engine.executeRaw(`CREATE POLICY ${role}_open_${tablename} ON ${tablename} FOR SELECT TO ${role} USING (true)`).catch(() => {});
      }
    }

    savedFlag = process.env.GBRAIN_RLS_SCOPE_BINDING;
    process.env.GBRAIN_RLS_SCOPE_BINDING = '1';
  });

  afterAll(async () => {
    if (savedFlag === undefined) delete process.env.GBRAIN_RLS_SCOPE_BINDING;
    else process.env.GBRAIN_RLS_SCOPE_BINDING = savedFlag;
    if (engine && roleCreated) {
      for (const t of rlsTables) {
        await engine.executeRaw(`DROP POLICY IF EXISTS ${role}_${t} ON ${t}`).catch(() => {});
        await engine.executeRaw(`ALTER TABLE ${t} DISABLE ROW LEVEL SECURITY`).catch(() => {});
      }
      for (const t of openTables) {
        await engine.executeRaw(`DROP POLICY IF EXISTS ${role}_open_${t} ON ${t}`).catch(() => {});
      }
      await engine.executeRaw(`REVOKE ALL PRIVILEGES ON ALL TABLES IN SCHEMA public FROM ${role}`).catch(() => {});
      await engine.executeRaw(`REVOKE USAGE ON SCHEMA public FROM ${role}`).catch(() => {});
      await engine.executeRaw(`DROP ROLE IF EXISTS ${role}`).catch(() => {});
    }
    if (engine) await teardownDB();
  });

  test('promoted ScopedRead methods enforce app.scopes=src-a under NOBYPASSRLS (zero src-b leaks) and fail closed when flag=0', async () => {
    const res = await asRole(engine, async (tx) => {
      const slugsByPath = await tx.resolveSlugsByPaths(['people/alice-src-a.md', 'people/alice-src-b.md'], { sourceId: 'src-a' });
      const resolvedSlugs = await tx.resolveSlugs('alice-rls', { sourceId: 'src-a' });
      const fuzzy = await tx.findByTitleFuzzy('Alice RLS src-a', undefined, 0.3, 'src-a');
      const versions = await tx.getVersions('people/alice-rls', { sourceId: 'src-a' });
      const aliasDetailed = await tx.resolveSlugWithAliasDetailed('people/alice-old-src-a', 'src-a');
      const aliasCross = await tx.resolveSlugWithAliasDetailed('people/alice-old-src-b', 'src-a');
      const graph = await tx.traverseGraph('people/alice-rls', 2, { sourceId: 'src-a' });
      const paths = await tx.traversePathsDetailed('people/alice-rls', { sourceId: 'src-a', depth: 2 });
      const orphans = await tx.findOrphanPages({ sourceId: 'src-a' });
      const tags = await tx.getTags('people/alice-rls', { sourceId: 'src-a' });
      const fileA = await tx.getFile('src-a', 'files/src-a/doc.pdf');
      const chunks = await tx.getChunksWithEmbeddings('people/alice-rls', { sourceId: 'src-a' });
      const staleChars = await tx.sumStaleChunkChars({ sourceId: 'src-a' });
      const factsEnt = await tx.listFactsByEntity('src-a', 'people/alice-rls');
      const factsSince = await tx.listFactsSince('src-a', new Date('2020-01-01T00:00:00Z'));
      const factsKeyset = await tx.listFactsKeyset('src-a', null);
      const factsSess = await tx.listFactsBySession('src-a', 'sess-src-a');
      const supersessions = await tx.listSupersessions('src-a');
      const unconsolidated = await tx.countUnconsolidatedFacts('src-a');
      const candDups = await tx.findCandidateDuplicates('src-a', 'people/alice-rls', 'Founder src-a');
      const traj = await tx.findTrajectory({ entitySlug: 'people/alice-rls', sourceId: 'src-a', remote: false });
      const factsHealth = await tx.getFactsHealth('src-a');
      const ontology = await tx.getOntology('people/alice-rls', { sourceId: 'src-a', excludeDiary: true });
      const dims = await tx.discoverOntologyDimensions({ sourceId: 'src-a' });
      const ontConflicts = await tx.findOntologyConflicts({ sourceId: 'src-a', excludeDiary: true });
      const takes = await tx.listTakes({ sourceId: 'src-a' });
      const takesSearch = await tx.searchTakes('Market prediction', { sourceId: 'src-a' });
      const queryVec = new Float32Array(1536);
      queryVec[0] = 1;
      const takesVec = await tx.searchTakesVector(queryVec, { sourceId: 'src-a', limit: 5 });
      const staleTakesCnt = await tx.countStaleTakes({ sourceId: 'src-a' });
      const staleTakes = await tx.listStaleTakes({ sourceId: 'src-a' });
      const scorecard = await tx.getScorecard({ sourceId: 'src-a' }, undefined);
      const calCurve = await tx.getCalibrationCurve({ sourceId: 'src-a' }, undefined);
      const stats = await tx.getStats({ sourceId: 'src-a' });
      const health = await tx.getHealth({ sourceId: 'src-a' });
      const ingestRows = await tx.getIngestLog({ limit: 5, sourceIds: ['src-a'] });
      const callers = await tx.getCallersOf('mod.fnB_src-a', { sourceId: 'src-a' });
      const callees = await tx.getCalleesOf('mod.fnA_src-a', { sourceId: 'src-a' });
      const salience = await tx.getRecentSalience({ sourceId: 'src-a', days: 30, limit: 10 });
      const enrich = await tx.listEnrichCandidates({ sourceId: 'src-a', types: ['person'], thinThreshold: 1000, order: 'updated', limit: 10 });
      const anomalies = await tx.findAnomalies({ sourceId: 'src-a', since: todayIso, lookback_days: 7 });

      return {
        slugsByPath: [...slugsByPath.entries()],
        resolvedSlugs,
        fuzzy,
        versionsCount: versions.length,
        aliasDetailed,
        aliasCross,
        graphSlugs: graph.map(g => g.slug),
        pathsCount: paths.paths.length,
        orphans: orphans.map(o => o.slug),
        tags,
        fileA: fileA?.filename ?? null,
        chunksCount: chunks.length,
        staleChars,
        factsEntCount: factsEnt.length,
        factsSinceCount: factsSince.length,
        factsKeysetCount: factsKeyset.length,
        factsSessCount: factsSess.length,
        supersessionsFacts: supersessions.map(f => f.fact),
        unconsolidated,
        candDupsCount: candDups.length,
        trajCount: traj.length,
        factsHealthActive: factsHealth.total_active,
        ontology: ontology.map(o => ({ dim: o.dimension, val: o.value, src: o.source })),
        dims: dims.map(d => d.dimension),
        ontConflictsDims: ontConflicts.map(c => ({ dim: c.dimension, vals: c.values.map(v => v.value) })),
        takes: takes.map(t => t.claim),
        takesSearch: takesSearch.map(t => t.claim),
        takesVec: takesVec.map(t => t.claim),
        staleTakesCnt,
        staleTakesCount: staleTakes.length,
        scorecardTotal: scorecard.total_bets,
        calCurveCount: calCurve.length,
        statsPages: stats.page_count,
        healthPages: health.page_count,
        ingestSources: [...new Set(ingestRows.map(r => r.source_id))],
        callers: callers.map(c => c.from_symbol_qualified),
        callees: callees.map(c => c.to_symbol_qualified),
        salienceCount: salience.length,
        enrichSlugs: enrich.map(e => e.slug),
        anomaliesLen: anomalies.length,
      };
    });

    expect(res.slugsByPath).toEqual([['people/alice-src-a.md', 'people/alice-rls']]);
    expect(res.resolvedSlugs).toContain('people/alice-rls');
    expect(res.fuzzy?.slug).toBe('people/alice-rls');
    expect(res.versionsCount).toBeGreaterThanOrEqual(1);
    expect(res.aliasDetailed).toEqual({ canonical_slug: 'people/alice-rls', source_id: 'src-a' });
    expect(res.aliasCross).toBeNull();
    expect(res.graphSlugs).toContain('companies/beta-rls');
    expect(res.pathsCount).toBeGreaterThanOrEqual(1);
    expect(res.orphans).toContain('notes/orphan-rls');
    expect(res.tags).toEqual(['tag-src-a']);
    expect(res.fileA).toBe('doc-src-a.pdf');
    expect(res.chunksCount).toBe(1);
    expect(res.staleChars).toBeGreaterThan(0);
    expect(res.factsEntCount).toBe(5);
    expect(res.factsSinceCount).toBe(5);
    expect(res.factsKeysetCount).toBe(5);
    expect(res.factsSessCount).toBe(2);
    expect(res.supersessionsFacts.length).toBeGreaterThanOrEqual(1);
    expect(res.supersessionsFacts.every(f => f.includes('src-a'))).toBe(true);
    expect(res.unconsolidated).toBeGreaterThanOrEqual(5);
    expect(res.candDupsCount).toBeGreaterThanOrEqual(0);
    expect(res.trajCount).toBeGreaterThanOrEqual(1);
    expect(res.factsHealthActive).toBe(5);
    expect(res.ontology.find(o => o.dim === 'role')).toEqual({ dim: 'role', val: 'Founder src-a', src: 'notes/public-meeting' });
    expect(res.dims).toContain('role');
    expect(res.ontConflictsDims.map(c => c.dim)).toEqual(['hq']);
    expect(res.ontConflictsDims[0]!.vals.every(v => v.includes('src-a'))).toBe(true);
    expect(res.takes).toContain('Market prediction for src-a');
    expect(res.takes.every(c => c.includes('src-a'))).toBe(true);
    expect(res.takesSearch).toContain('Market prediction for src-a');
    expect(res.takesSearch.every(c => c.includes('src-a'))).toBe(true);
    expect(res.takesVec).toContain('Market prediction for src-a');
    expect(res.takesVec.every(c => c.includes('src-a'))).toBe(true);
    expect(res.staleTakesCnt).toBeGreaterThanOrEqual(1);
    expect(res.staleTakesCount).toBeGreaterThanOrEqual(1);
    expect(res.scorecardTotal).toBe(1);
    expect(res.calCurveCount).toBeGreaterThanOrEqual(1);
    expect(res.statsPages).toBe(5);
    expect(res.healthPages).toBe(5);
    expect(res.ingestSources).toEqual(['src-a']);
    expect(res.callers).toEqual(['mod.fnA_src-a']);
    expect(res.callees).toEqual(['mod.fnB_src-a']);
    expect(res.salienceCount).toBeGreaterThanOrEqual(0);
    expect(res.enrichSlugs).toContain('people/alice-rls');
    expect(res.anomaliesLen).toBeGreaterThanOrEqual(0);

    // Control: with GBRAIN_RLS_SCOPE_BINDING=0 and empty app.scopes, strict NOBYPASSRLS admits zero rows.
    process.env.GBRAIN_RLS_SCOPE_BINDING = '0';
    try {
      const zero = await asRole(engine, async (tx) => ({
        tags: await tx.getTags('people/alice-rls', { sourceId: 'src-a' }),
        takes: await tx.listTakes({ sourceId: 'src-a' }),
        facts: await tx.listFactsByEntity('src-a', 'people/alice-rls'),
        ingest: await tx.getIngestLog({ limit: 5, sourceIds: ['src-a'] }),
        stats: (await tx.getStats({ sourceId: 'src-a' })).page_count,
      }), '');
      expect(zero).toEqual({ tags: [], takes: [], facts: [], ingest: [], stats: 0 });
    } finally {
      process.env.GBRAIN_RLS_SCOPE_BINDING = '1';
    }
  });

  test('#12791 remote get_ingest_log & sibling diary filters work end-to-end under strict NOBYPASSRLS RLS', async () => {
    const out = await asRole(engine, async (tx) => {
      const rCtx = makeCtx(tx, { remote: true, sourceId: 'src-a' });
      const ingest = await operationsByName.get_ingest_log.handler(rCtx, { limit: 5 }) as Array<{ summary: string; source_id: string }>;
      const card = await buildEntityCard(tx, 'src-a', 'people/alice-rls', { remote: true });
      const tl = await operationsByName.entity_timeline.handler(rCtx, { slug: 'people/alice-rls', limit: 1 }) as {
        found: boolean;
        events: Array<{ text: string }>;
      };
      const conf = await operationsByName.find_conflicts.handler(rCtx, { slug: 'people/alice-rls' }) as {
        found: boolean;
        conflicts: Array<{ attribute: string }>;
      };
      const ont = await operationsByName.ontology_get.handler(rCtx, { entity: 'people/alice-rls' }) as Array<{ value: string }>;
      return { ingest, card, tl, conf, ont };
    });

    expect(out.ingest.map(r => r.summary)).toEqual(['visible-ingest-src-a']);
    expect(out.ingest.every(r => r.source_id === 'src-a')).toBe(true);
    expect(out.card.found).toBe(true);
    expect(out.card.card!.open_threads.map(t => t.text)).toEqual(['public-event-src-a']);
    expect(out.card.card!.last_touched.last_timeline_date?.slice(0, 10)).toBe(recentPubDate);
    expect(out.tl.found).toBe(true);
    expect(out.tl.events.map(e => e.text)).toEqual(['public-event-src-a']);
    expect(out.conf.found).toBe(true);
    expect(out.conf.conflicts.find(c => c.attribute === 'dimension:role')).toBeUndefined();
    expect(out.ont.find(o => o.value.includes('Founder src-a'))).toBeDefined();
    expect(out.ont.some(o => o.value.includes('Secret Diary Role'))).toBe(false);
  });

  test('#12791 remote get_ingest_log does not abort scoped read tx with 25P02 when reader role lacks SELECT on config and owner_only_marks', async () => {
    const pw = 'rls_test_pw_12791';
    await engine.executeRaw(`ALTER ROLE ${role} WITH LOGIN PASSWORD '${pw}'`);
    const roleUrl = new URL(process.env.DATABASE_URL!);
    roleUrl.username = role;
    roleUrl.password = pw;
    const readerEngine = new PostgresEngine();
    await readerEngine.connect({ database_url: roleUrl.toString(), poolSize: 2 });
    await engine.executeRaw(`REVOKE SELECT ON TABLE config FROM ${role}`);
    await engine.executeRaw(`REVOKE SELECT ON TABLE owner_only_marks FROM ${role}`).catch(() => {});
    try {
      const [{ u }] = await readerEngine.executeRaw<{ u: string }>('SELECT current_user AS u');
      expect(u).toBe(role);
      await expect(readerEngine.executeRaw('SELECT 1 FROM config LIMIT 1')).rejects.toThrow(/permission denied/i);
      const rCtx = makeCtx(readerEngine, { remote: true, sourceId: 'src-a' });
      const ingest = await operationsByName.get_ingest_log.handler(rCtx, { limit: 5 }) as Array<{ summary: string; source_id: string }>;
      expect(ingest.map(r => r.summary)).toEqual(['visible-ingest-src-a']);
      expect(ingest.every(r => r.source_id === 'src-a')).toBe(true);
    } finally {
      await readerEngine.disconnect();
      await engine.executeRaw(`GRANT SELECT ON TABLE config TO ${role}`);
      await engine.executeRaw(`GRANT SELECT ON TABLE owner_only_marks TO ${role}`).catch(() => {});
      await engine.executeRaw(`ALTER ROLE ${role} WITH NOLOGIN`);
    }
  });

  test('findOrphanPages under RLS preserves cross-source reachability when !scopeInbound and isolates when scopeInbound=true', async () => {
    const crossInId = await seedPage(engine, {
      slug: 'notes/cross-inbound-rls',
      title: 'Cross Inbound RLS',
      type: 'note',
      sourceId: 'src-a',
    });
    const crossOutId = await seedPage(engine, {
      slug: 'notes/cross-outbound-rls',
      title: 'Cross Outbound RLS',
      type: 'note',
      sourceId: 'src-a',
    });
    const [{ id: srcBBetaId }] = await engine.executeRaw<{ id: number }>(
      `SELECT id FROM pages WHERE source_id = 'src-b' AND slug = 'companies/beta-rls'`,
    );
    await engine.executeRaw(
      `INSERT INTO links (from_page_id, to_page_id, link_type, link_source)
       VALUES ($1, $2, 'mentions', 'markdown'), ($3, $1, 'mentions', 'markdown')
       ON CONFLICT DO NOTHING`,
      [Number(srcBBetaId), crossInId, crossOutId],
    );

    try {
      const localInbound = await asRole(engine, tx => tx.findOrphanPages({ sourceId: 'src-a', mode: 'inbound' }));
      const localIslanded = await asRole(engine, tx => tx.findOrphanPages({ sourceId: 'src-a', mode: 'islanded' }));
      const remoteInbound = await asRole(engine, tx => tx.findOrphanPages({ sourceId: 'src-a', mode: 'inbound', scopeInbound: true }));
      const remoteIslanded = await asRole(engine, tx => tx.findOrphanPages({ sourceId: 'src-a', mode: 'islanded', scopeInbound: true }));

      const slugsOf = (rows: Array<{ slug: string; source_id?: string }>) => rows.map(r => r.slug);
      expect(localInbound.every(r => r.source_id === 'src-a')).toBe(true);
      expect(slugsOf(localInbound)).toContain('notes/orphan-rls');
      expect(slugsOf(localInbound)).not.toContain('notes/cross-inbound-rls');
      expect(slugsOf(localIslanded)).toContain('notes/orphan-rls');
      expect(slugsOf(localIslanded)).not.toContain('notes/cross-inbound-rls');
      expect(slugsOf(localIslanded)).not.toContain('notes/cross-outbound-rls');

      expect(remoteInbound.every(r => r.source_id === 'src-a')).toBe(true);
      expect(slugsOf(remoteInbound)).toContain('notes/cross-inbound-rls');
      expect(slugsOf(remoteIslanded)).toContain('notes/cross-inbound-rls');
      expect(slugsOf(remoteIslanded)).toContain('notes/cross-outbound-rls');
    } finally {
      await engine.executeRaw(`DELETE FROM links WHERE from_page_id IN ($1, $2) OR to_page_id IN ($1, $2)`, [crossInId, crossOutId]);
      await engine.executeRaw(`DELETE FROM pages WHERE id IN ($1, $2)`, [crossInId, crossOutId]);
    }
  });
});
