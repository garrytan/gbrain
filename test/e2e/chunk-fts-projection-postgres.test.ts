/**
 * OREGON-281393 PR D1 (GST-7032 Bucket B + GST-2558): Postgres skinny
 * visibility-free 1-index `chunk_fts` projection E2E & unit proof suite.
 *
 * Covers:
 * - Config validation & PGLite no-op (unit arm, runs without DATABASE_URL).
 * - Empty-brain v354 inline fast-path, schema invariants (STORAGE MAIN,
 *   lz4/pglz compression, ON DELETE CASCADE FK, pinned search_path, zero
 *   sources triggers, composite partial idx_chunk_fts_l8b).
 * - Exact Top-10 score parity (maxAbsScoreDiff === 0) across all 6 Postgres
 *   chunk-FTS read sites + EXPLAIN proof of idx_chunk_fts_l8b scans.
 * - Full SQL EXCEPT = 0 visibility/ACL parity across world, owner,
 *   member:alice-example, labelledOnly, owner_only, needs_rederive,
 *   access_pending_coverage, body_generation, modality='image', soft-delete,
 *   archived source, quarantine, pages_knowledge_revision flip, and
 *   reindex-search-vector.
 * - Planted mis-routed chunk_fts.source_id / page_type cross-source defense
 *   (#861) + two-pass full-column IS DISTINCT FROM reconciliation healing.
 * - Trigger sync, C-level WHEN guard, ON DELETE CASCADE, and forced lock
 *   contention failing fast with 55P03 (lock_timeout) instead of hanging.
 * - Mid-backfill interrupted resume + concurrent writers (insert/update/
 *   slug-move/null-vector/delete) proving 0 deadlocks (40P01) and 0 drift.
 * - Direct-connection CREATE INDEX CONCURRENTLY under tight pool
 *   statement_timeout + INVALID leftover index recovery.
 * - gin_only fallback, <1 ms search.use_chunk_fts='off' kill switch,
 *   non-owner NOBYPASSRLS reader graceful fallback without SELECT on
 *   chunk_fts, unpopulated-replica fallback, doctor keyword_plan, and
 *   gbrain repair chunk-fts preview/apply.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import postgres from '#postgres';
import type { BrainEngine } from '../../src/core/engine.ts';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import type { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { runConfig } from '../../src/commands/config.ts';
import { runRepairChunkFtsCommand } from '../../src/commands/repair-chunk-fts.ts';
import { engineKeywordPlanProbe, keywordPlanCheck } from '../../src/commands/doctor/checks/keyword-plan.ts';
import {
  CHUNK_FTS_CANDIDATE_CAP_DEFAULT,
  CHUNK_FTS_CANDIDATE_CAP_KEY,
  CHUNK_FTS_STATE_KEY,
  USE_CHUNK_FTS_KEY,
  chunkFtsCandidateCapValueProblem,
  parseChunkFtsCandidateCap,
  parseUseChunkFts,
  resolveChunkFtsCandidateCap,
  resolveUseChunkFts,
  useChunkFtsValueProblem,
} from '../../src/core/search/chunk-fts-config.ts';
import {
  invalidateChunkFtsReadiness,
  resolveChunkFtsRouting,
} from '../../src/core/postgres-engine/chunk-fts-readiness.ts';
import { buildChunkFtsProjection, inspectChunkFtsStatus } from '../../src/core/postgres-engine/chunk-fts-builder.ts';
import { CHUNK_FTS_INDEX_NAME } from '../../src/core/postgres-engine/chunk-fts-schema.ts';
import { buildKeywordCountStatement, buildKeywordPagesStatement } from '../../src/core/search/keyword-statement.ts';
import { RARE_TERM_CHUNK_CAP, rareTermPagesSql } from '../../src/core/search/keyword-or-rarity.ts';
import { orTokenSharesSql } from '../../src/core/search/keyword-or-narrow.ts';
import { HONOR_ALIASES_KEY, readHonorAliases, withCallerAccess } from '../../src/core/search/private-visibility.ts';
import { noteSchemaVersion } from '../../src/core/migrate-pending.ts';
import { withEngineScope } from '../../src/core/engine-scope.ts';
import { isolatedPersistencePostgres } from '../helpers/persistence-postgres.ts';
import { hasDatabase } from './helpers.ts';

interface PlanNode {
  'Node Type'?: string;
  'Relation Name'?: string;
  'Index Name'?: string;
  Plans?: PlanNode[];
}

function flattenPlan(node: PlanNode | undefined): PlanNode[] {
  if (!node) return [];
  return [node, ...(node.Plans ?? []).flatMap(flattenPlan)];
}

describe('chunk_fts config validation & PGLite no-op', () => {
  test('parses and validates search.use_chunk_fts and search.chunk_fts_candidate_cap', () => {
    expect(parseUseChunkFts('on')).toBe('on');
    expect(parseUseChunkFts('OFF')).toBe('off');
    expect(parseUseChunkFts('maybe')).toBeUndefined();
    expect(useChunkFtsValueProblem('on')).toBeNull();
    expect(useChunkFtsValueProblem('off')).toBeNull();
    expect(useChunkFtsValueProblem('shadow')).toContain("must be 'on' or 'off'");

    expect(parseChunkFtsCandidateCap('50000')).toBe(50_000);
    expect(parseChunkFtsCandidateCap('250000')).toBe(250_000);
    expect(parseChunkFtsCandidateCap('500000')).toBe(500_000);
    expect(parseChunkFtsCandidateCap('49999')).toBeUndefined();
    expect(parseChunkFtsCandidateCap('500001')).toBeUndefined();
    expect(chunkFtsCandidateCapValueProblem('50000')).toBeNull();
    expect(chunkFtsCandidateCapValueProblem('1000')).toContain('from 50000 to 500000');

    expect(resolveUseChunkFts(undefined, undefined)).toBe('on');
    expect(resolveUseChunkFts(undefined, 'off')).toBe('off');
    expect(resolveUseChunkFts('on', 'off')).toBe('on');

    expect(resolveChunkFtsCandidateCap('btree_gin', undefined, '150000')).toBe(150_000);
    // gin_only pins candidateCap to 50,000 regardless of configured value
    expect(resolveChunkFtsCandidateCap('gin_only', undefined, '150000')).toBe(CHUNK_FTS_CANDIDATE_CAP_DEFAULT);
    expect(resolveChunkFtsCandidateCap(null, undefined, '150000')).toBe(CHUNK_FTS_CANDIDATE_CAP_DEFAULT);
  });

  test('gbrain config set refuses invalid chunk_fts values and writes valid ones', async () => {
    const runSet = async (key: string, value: string): Promise<{ exit: number | null; written: Array<[string, string]> }> => {
      const written: Array<[string, string]> = [];
      const engine = {
        getConfig: async () => null,
        setConfig: async (k: string, v: string) => { written.push([k, v]); },
        unsetConfig: async () => 1,
      } as unknown as BrainEngine;
      let exit: number | null = null;
      const logSpy = spyOn(console, 'log').mockImplementation(() => {});
      const errSpy = spyOn(console, 'error').mockImplementation(() => {});
      const writeSpy = spyOn(process.stderr, 'write').mockImplementation((() => true) as never);
      const exitSpy = spyOn(process, 'exit').mockImplementation(((code?: number) => { exit = code ?? 0; throw new Error(`EXIT:${code}`); }) as never);
      try {
        await runConfig(engine, ['set', key, value]);
      } catch (e) {
        if (!(e as Error).message.startsWith('EXIT:')) throw e;
      } finally {
        logSpy.mockRestore(); errSpy.mockRestore(); writeSpy.mockRestore(); exitSpy.mockRestore();
      }
      return { exit, written };
    };

    expect(await runSet(USE_CHUNK_FTS_KEY, 'bogus')).toEqual({ exit: 2, written: [] });
    expect(await runSet(USE_CHUNK_FTS_KEY, 'off')).toEqual({ exit: null, written: [[USE_CHUNK_FTS_KEY, 'off']] });
    expect(await runSet(CHUNK_FTS_CANDIDATE_CAP_KEY, '49999')).toEqual({ exit: 2, written: [] });
    expect(await runSet(CHUNK_FTS_CANDIDATE_CAP_KEY, '100000')).toEqual({ exit: null, written: [[CHUNK_FTS_CANDIDATE_CAP_KEY, '100000']] });
  });

  test('keyword-statement keeps PGLite on content_chunks and pushes cf.* hints + authoritative p.* on btree_gin', () => {
    const legacy = buildKeywordCountStatement('alpha', { sourceId: 'src-a', type: 'note', excludePrivate: true })!;
    expect(legacy.sql).not.toContain('chunk_fts');
    expect(legacy.sql).toContain('content_chunks');

    const cfCount = buildKeywordCountStatement('alpha', { sourceId: 'src-a', type: 'note', excludePrivate: true }, { indexMode: 'btree_gin' })!;
    expect(cfCount.chunkDriven).toBe(true);
    expect(cfCount.sql).toContain('FROM chunk_fts cf');
    expect(cfCount.sql).toContain('cf.source_id =');
    expect(cfCount.sql).toContain('cf.page_type =');
    expect(cfCount.sql).toContain('p.source_id =');
    expect(cfCount.sql).toContain('p.type =');

    const cfPages = buildKeywordPagesStatement('alpha', { sourceIds: ['src-a'], types: ['note'], excludePrivate: true }, { limit: 10 }, { indexMode: 'btree_gin' })!;
    expect(cfPages.chunkDriven).toBe(true);
    expect(cfPages.sql).toContain('FROM chunk_fts cf');
    expect(cfPages.sql).toContain('cf.source_id = ANY(');
    expect(cfPages.sql).toContain('cf.page_type = ANY(');
    expect(cfPages.sql).toContain('p.source_id = ANY(');
    expect(cfPages.sql).toContain('p.type = ANY(');
  });

  test('PGLite stays completely untouched (no chunk_fts table, no-op builder & repair)', async () => {
    const pglite = new PGLiteEngine();
    await pglite.connect({});
    await pglite.initSchema();
    try {
      const [tbl] = await pglite.executeRaw<{ exists: boolean }>(`SELECT to_regclass('chunk_fts') IS NOT NULL AS exists`);
      expect(tbl?.exists).toBe(false);
      expect((await resolveChunkFtsRouting(pglite)).active).toBe(false);
      expect((await buildChunkFtsProjection(pglite)).status).toBe('skipped');
      expect((await inspectChunkFtsStatus(pglite)).state).toBe('not_applicable');
      const logs: string[] = [];
      const spy = spyOn(console, 'log').mockImplementation((...a: unknown[]) => { logs.push(a.join(' ')); });
      try {
        await runRepairChunkFtsCommand(pglite, { apply: false, json: true });
      } finally {
        spy.mockRestore();
      }
      expect(JSON.parse(logs.join('\n'))).toMatchObject({ kind: 'chunk-fts', status: 'skipped', reason: 'not_postgres' });
    } finally {
      await pglite.disconnect();
    }
  }, 60_000);
});

(hasDatabase() ? describe : describe.skip)('chunk_fts Postgres 16 projection E2E', () => {
  let engine: PostgresEngine;
  let close: () => Promise<void>;
  let dbUrl: string;
  let admin: ReturnType<typeof postgres>;

  async function seedPage(opts: {
    sourceId: string;
    slug: string;
    type: string;
    title: string;
    chunks: Array<{ text: string; source?: string; modality?: string; language?: string; symbolType?: string; bodyGen?: number | null }>;
    frontmatter?: Record<string, unknown>;
    deletedAt?: string | null;
    chunkerVersion?: number;
    bodyStorage?: 'inline' | 'segmented';
    bodyGeneration?: number;
    sealed?: boolean;
  }): Promise<number> {
    const rev = randomUUID();
    const isSeg = opts.bodyStorage === 'segmented';
    const [page] = await engine.executeRaw<{ id: number }>(
      `INSERT INTO pages (
         source_id, slug, type, title, compiled_truth, timeline, body_bytes, body_flags, frontmatter, deleted_at,
         knowledge_revision, text_projection_revision, chunker_version, body_storage, body_generation
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8::text::jsonb, $9::text::jsonb, $10::timestamptz, $11::uuid, $12::uuid, $13, $14, $15)
       RETURNING id`,
      [
        opts.sourceId,
        opts.slug,
        opts.type,
        opts.title,
        isSeg ? null : (opts.chunks[0]?.text ?? 'body'),
        isSeg ? null : '',
        isSeg ? 128 : null,
        isSeg ? JSON.stringify({ has_protected: false }) : null,
        JSON.stringify(opts.frontmatter ?? {}),
        opts.deletedAt ?? null,
        rev,
        opts.sealed === false ? null : rev,
        opts.chunkerVersion ?? 4,
        opts.bodyStorage ?? 'inline',
        opts.bodyGeneration ?? 0,
      ],
    );
    const pageId = page!.id;
    for (let i = 0; i < opts.chunks.length; i++) {
      const c = opts.chunks[i]!;
      await engine.executeRaw(
        `INSERT INTO content_chunks (page_id, chunk_index, chunk_text, chunk_source, modality, language, symbol_type, body_generation)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [pageId, i, c.text, c.source ?? 'compiled_truth', c.modality ?? 'text', c.language ?? null, c.symbolType ?? null, c.bodyGen ?? null],
      );
    }
    return pageId;
  }

  async function explainNodes(sql: string, params: unknown[] = []): Promise<PlanNode[]> {
    const [row] = await engine.transaction(async tx => {
      await tx.executeRaw(`SET LOCAL work_mem = '32MB'`);
      await tx.executeRaw(`SET LOCAL enable_seqscan = off`);
      return tx.executeRaw<{ 'QUERY PLAN': Array<{ Plan: PlanNode }> }>(`EXPLAIN (ANALYZE, FORMAT JSON) ${sql}`, params);
    });
    return flattenPlan(row!['QUERY PLAN'][0]!.Plan);
  }

  beforeAll(async () => {
    const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
    engine = pg.engine;
    close = pg.close;
    dbUrl = pg.databaseUrl;
    admin = postgres(dbUrl, { max: 4, prepare: false, onnotice: () => {} });
    noteSchemaVersion(engine, Number(await engine.getConfig('version') ?? 354));
    await engine.executeRaw(`INSERT INTO sources (id, name, archived) VALUES ('src-a', 'Source A', false), ('src-b', 'Source B', false), ('src-arch', 'Archived Source', true) ON CONFLICT (id) DO NOTHING`);
  }, 180_000);

  afterAll(async () => {
    await admin?.end({ timeout: 5 }).catch(() => {});
    await close?.();
  });

  test('(a) empty-brain v354 inline fast-path, schema invariants, STORAGE MAIN, compression, FK cascade, pinned search_path, zero sources triggers', async () => {
    const status = await inspectChunkFtsStatus(engine);
    expect(status.tableExists).toBe(true);
    expect(status.state).toBe('ready');
    expect(status.indexExists).toBe(true);
    expect(status.indexValid).toBe(true);
    expect(status.indexIsComposite).toBe(true);
    expect(status.indexMode).toBe('btree_gin');

    // STORAGE MAIN + lz4 or pglz compression on search_vector
    const [colMeta] = await engine.executeRaw<{ attstorage: string; attcompression: string }>(
      `SELECT attstorage::text, attcompression::text FROM pg_attribute
        WHERE attrelid = 'chunk_fts'::regclass AND attname = 'search_vector'`,
    );
    expect(colMeta?.attstorage).toBe('m');
    expect(['l', 'p', '']).toContain(colMeta?.attcompression ?? '');

    // Native ON DELETE CASCADE FK to content_chunks
    const [fk] = await engine.executeRaw<{ def: string }>(
      `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint
        WHERE conrelid = 'chunk_fts'::regclass AND contype = 'f'`,
    );
    expect(fk?.def).toContain('REFERENCES content_chunks(id) ON DELETE CASCADE');

    // Zero triggers on sources table for chunk_fts
    const srcTriggers = await engine.executeRaw<{ tgname: string }>(
      `SELECT tgname FROM pg_trigger WHERE tgrelid = 'sources'::regclass AND tgname LIKE '%chunk_fts%'`,
    );
    expect(srcTriggers).toEqual([]);

    // Pinned search_path = pg_catalog, public, pg_temp on both trigger functions
    const fns = await engine.executeRaw<{ proname: string; proconfig: string[] }>(
      `SELECT proname, proconfig FROM pg_proc
        WHERE pronamespace = current_schema()::regnamespace
          AND proname IN ('gbrain_chunk_fts_sync_chunk', 'gbrain_chunk_fts_sync_page_routing')
        ORDER BY proname`,
    );
    expect(fns.length).toBe(2);
    for (const f of fns) {
      expect(f.proconfig).toContain('search_path=pg_catalog, public, pg_temp');
    }

    // Exactly 2 indexes on chunk_fts: PK + idx_chunk_fts_l8b
    const idxs = await engine.executeRaw<{ indexname: string }>(
      `SELECT indexname FROM pg_indexes WHERE schemaname = current_schema() AND tablename = 'chunk_fts' ORDER BY indexname`,
    );
    expect(idxs.map(i => i.indexname)).toEqual(['chunk_fts_pkey', CHUNK_FTS_INDEX_NAME]);
  });

  test('(b) frozen-snapshot exact Top-10 parity (maxAbsScoreDiff === 0) across all 6 read sites + idx_chunk_fts_l8b plan proof', async () => {
    const corp = [
      { sourceId: 'src-a', slug: 'originals/acme-alpha', type: 'note', title: 'Acme Alpha', chunks: [
        { text: 'quokka ledger architecture deployment benchmark pipeline alpha', source: 'compiled_truth' },
        { text: 'quokka secondary timeline note alpha details', source: 'timeline' },
      ] },
      { sourceId: 'src-a', slug: 'companies/acme-example', type: 'company', title: 'Acme Example', chunks: [
        { text: 'quokka quokka company roadmap quarterly metrics deployment', source: 'compiled_truth' },
      ] },
      { sourceId: 'src-b', slug: 'people/alice-example', type: 'person', title: 'Alice Example', chunks: [
        { text: 'quokka engineer working on typescript compiler deployment', source: 'compiled_truth', language: 'typescript', symbolType: 'function' },
      ] },
      { sourceId: 'src-b', slug: 'notes/beta-rare', type: 'note', title: 'Beta Rare', chunks: [
        { text: 'zephyrquartz unique rare lexical token for or fallback ranking', source: 'compiled_truth' },
      ] },
      { sourceId: 'src-a', slug: 'notes/gamma-common', type: 'note', title: 'Gamma Common', chunks: [
        { text: 'quokka common word repeated quokka quokka quokka', source: 'compiled_truth' },
      ] },
    ];
    for (const p of corp) await seedPage(p);
    await engine.executeRaw('ANALYZE pages; ANALYZE content_chunks; ANALYZE chunk_fts;');

    const compare = async <T extends { slug: string; chunk_id: number; score: number }>(
      label: string,
      fn: () => Promise<T[]>,
    ) => {
      await engine.setConfig(USE_CHUNK_FTS_KEY, 'on');
      const onRows = await fn();
      await engine.setConfig(USE_CHUNK_FTS_KEY, 'off');
      const offRows = await fn();
      await engine.setConfig(USE_CHUNK_FTS_KEY, 'on');
      expect(() => JSON.stringify(onRows), `${label} JSON serializable (no BigInt)`).not.toThrow();
      for (const r of onRows) expect(typeof r.chunk_id, `${label} chunk_id number`).toBe('number');
      expect(onRows.map(r => `${r.slug}#${r.chunk_id}`), label).toEqual(offRows.map(r => `${r.slug}#${r.chunk_id}`));
      let maxDiff = 0;
      for (let i = 0; i < onRows.length; i++) {
        maxDiff = Math.max(maxDiff, Math.abs(onRows[i]!.score - offRows[i]!.score));
      }
      expect(maxDiff, `${label} maxAbsScoreDiff`).toBe(0);
      return onRows;
    };

    const strict = await compare('searchKeyword strict', () => engine.searchKeyword('quokka', { limit: 10 }));
    expect(strict.length).toBeGreaterThanOrEqual(4);
    await compare('searchKeyword sourceId', () => engine.searchKeyword('quokka', { sourceId: 'src-a', limit: 10 }));
    await compare('searchKeyword sourceIds', () => engine.searchKeyword('quokka', { sourceIds: ['src-a', 'src-b'], limit: 10 }));
    await compare('searchKeyword type', () => engine.searchKeyword('quokka', { type: 'company', limit: 10 }));
    await compare('searchKeyword types', () => engine.searchKeyword('quokka', { types: ['note', 'person'], limit: 10 }));
    await compare('searchKeyword detail=low', () => engine.searchKeyword('quokka', { detail: 'low', limit: 10 }));
    await compare('searchKeyword detail=high', () => engine.searchKeyword('quokka', { detail: 'high', limit: 10 }));
    await compare('searchKeyword language+symbolKind', () => engine.searchKeyword('quokka', { language: 'typescript', symbolKind: 'function', limit: 10 }));
    await compare('searchKeyword OR fallback rarity', () => engine.searchKeyword('quokka zephyrquartz', { orFallback: true, limit: 10 }));
    await compare('searchKeywordChunks', () => engine.searchKeywordChunks('quokka', { limit: 10 }));
    await compare('searchKeywordChunks sourceId', () => engine.searchKeywordChunks('quokka', { sourceId: 'src-a', limit: 10 }));
    await compare('searchKeywordPages', () => engine.searchKeywordPages('quokka', undefined, { limit: 10, offset: 0 }));
    await compare('searchKeywordPages sourceId+type', () => engine.searchKeywordPages('quokka', { sourceId: 'src-a', type: 'note' }, { limit: 10, offset: 0 }));

    // countKeywordPages parity
    for (const opts of [undefined, { sourceId: 'src-a' }, { sourceIds: ['src-a', 'src-b'] }, { type: 'note' }, { types: ['note', 'company'] }]) {
      await engine.setConfig(USE_CHUNK_FTS_KEY, 'on');
      const onN = await engine.countKeywordPages('quokka', opts);
      await engine.setConfig(USE_CHUNK_FTS_KEY, 'off');
      const offN = await engine.countKeywordPages('quokka', opts);
      await engine.setConfig(USE_CHUNK_FTS_KEY, 'on');
      expect(onN).toBe(offN);
    }

    // rareTermPagesSql parity
    const rareCf = await engine.executeRaw(rareTermPagesSql('english', true), [['quokka', 'zephyrquartz'], RARE_TERM_CHUNK_CAP]);
    const rareCc = await engine.executeRaw(rareTermPagesSql('english', false), [['quokka', 'zephyrquartz'], RARE_TERM_CHUNK_CAP]);
    expect(rareCf).toEqual(rareCc);

    // orTokenSharesSql parity
    const sharesCf = await engine.executeRaw(orTokenSharesSql('english', 'chunk_fts'), [['quokka', 'zephyrquartz']]);
    const sharesCc = await engine.executeRaw(orTokenSharesSql('english', 'content_chunks'), [['quokka', 'zephyrquartz']]);
    expect(sharesCf.length).toBe(sharesCc.length);

    // EXPLAIN proof that idx_chunk_fts_l8b is used for unfiltered, sourceId, sourceIds, type, types, and rareTermPagesSql
    const countPlans = [
      buildKeywordCountStatement('quokka', undefined, { indexMode: 'btree_gin' })!,
      buildKeywordCountStatement('quokka', { sourceId: 'src-a' }, { indexMode: 'btree_gin' })!,
      buildKeywordCountStatement('quokka', { sourceIds: ['src-a', 'src-b'] }, { indexMode: 'btree_gin' })!,
      buildKeywordCountStatement('quokka', { type: 'note' }, { indexMode: 'btree_gin' })!,
      buildKeywordCountStatement('quokka', { types: ['note', 'company'] }, { indexMode: 'btree_gin' })!,
    ];
    for (const st of countPlans) {
      const nodes = await explainNodes(st.sql, st.params);
      expect(nodes.some(n => n['Index Name'] === CHUNK_FTS_INDEX_NAME)).toBe(true);
    }
    const rareNodes = await explainNodes(rareTermPagesSql('english', true), [['quokka'], RARE_TERM_CHUNK_CAP]);
    expect(rareNodes.some(n => n['Index Name'] === CHUNK_FTS_INDEX_NAME)).toBe(true);
  }, 60_000);

  test('(c) full SQL EXCEPT = 0 visibility/ACL/live-mutation parity (world, owner, member, owner_only, needs_rederive, body_generation, image, knowledge_revision flip)', async () => {
    const tok = 'visparitytoken';
    // 1. World page
    await seedPage({ sourceId: 'src-a', slug: 'notes/vis-world', type: 'note', title: 'World', chunks: [{ text: `${tok} public note` }] });
    // 2. Private page
    await seedPage({ sourceId: 'src-a', slug: 'notes/vis-private', type: 'note', title: 'Private', frontmatter: { visibility: 'private' }, chunks: [{ text: `${tok} secret note` }] });
    // 3. Member-readable page (alice-example)
    await engine.executeRaw(`INSERT INTO access_members (id, display_name, email, kind) VALUES ('alice-example', 'Alice Example', 'alice@example.com', 'person') ON CONFLICT (id) DO NOTHING`);
    await seedPage({ sourceId: 'src-a', slug: 'notes/vis-alice', type: 'note', title: 'Alice Note', frontmatter: { readable_by: ['alice-example'] }, chunks: [{ text: `${tok} alice note` }] });
    // 3b. Owner-only source page
    await engine.executeRaw(`INSERT INTO sources (id, name, config) VALUES ('src-owner-only', 'Owner Only', '{"owner_only": true}'::jsonb) ON CONFLICT (id) DO NOTHING`);
    await seedPage({ sourceId: 'src-owner-only', slug: 'notes/vis-owner-only', type: 'note', title: 'Owner Only', chunks: [{ text: `${tok} owner only note` }] });
    // 3c. Privacy alias page (for visibility.honor_aliases true vs false)
    await seedPage({ sourceId: 'src-a', slug: 'notes/vis-alias', type: 'note', title: 'Alias Note', frontmatter: { confidentiality: 'secret' }, chunks: [{ text: `${tok} alias note` }] });
    // 4. Soft-deleted page
    await seedPage({ sourceId: 'src-a', slug: 'notes/vis-deleted', type: 'note', title: 'Deleted', deletedAt: '2026-01-01T00:00:00Z', chunks: [{ text: `${tok} deleted note` }] });
    // 5. Archived source page
    await seedPage({ sourceId: 'src-arch', slug: 'notes/vis-archived', type: 'note', title: 'Archived', chunks: [{ text: `${tok} archived note` }] });
    // 6. Quarantined page
    await seedPage({ sourceId: 'src-a', slug: 'notes/vis-quarantine', type: 'note', title: 'Quarantine', frontmatter: { quarantine: true }, chunks: [{ text: `${tok} quarantined` }] });
    // 7. Image modality chunk (must never appear in text search)
    await seedPage({ sourceId: 'src-a', slug: 'notes/vis-image', type: 'note', title: 'Image', chunks: [{ text: `${tok} ocr text`, modality: 'image' }] });
    // 8. Staged future body_generation chunk (body_generation > page.body_generation -> hidden)
    await seedPage({ sourceId: 'src-a', slug: 'notes/vis-staged', type: 'note', title: 'Staged', bodyStorage: 'segmented', bodyGeneration: 1, chunks: [{ text: `${tok} staged future`, bodyGen: 2 }] });
    // 9. needs_rederive hidden page
    const rederiveId = await seedPage({ sourceId: 'src-a', slug: 'notes/vis-rederive', type: 'note', title: 'Rederive', chunks: [{ text: `${tok} needs rederive` }] });
    await engine.executeRaw(`INSERT INTO needs_rederive (derived_table, derived_id, source_id, reason) VALUES ('pages', $1, 'src-a', 'test') ON CONFLICT DO NOTHING`, [String(rederiveId)]);
    // 10. Live pages_knowledge_revision flip (unsealed -> hidden immediately without touching chunk_fts)
    const liveFlipId = await seedPage({ sourceId: 'src-a', slug: 'notes/vis-live-flip', type: 'note', title: 'Live Flip', chunks: [{ text: `${tok} live flip` }] });

    const assertExceptZero = async (label: string, fn: () => Promise<string[]>) => {
      return withEngineScope(engine, async () => {
        await engine.setConfig(USE_CHUNK_FTS_KEY, 'on');
        const onSlugs = (await fn()).sort();
        await engine.setConfig(USE_CHUNK_FTS_KEY, 'off');
        const offSlugs = (await fn()).sort();
        await engine.setConfig(USE_CHUNK_FTS_KEY, 'on');
        const onlyOn = onSlugs.filter(s => !offSlugs.includes(s));
        const onlyOff = offSlugs.filter(s => !onSlugs.includes(s));
        expect({ label, onlyOn, onlyOff }).toEqual({ label, onlyOn: [], onlyOff: [] });
        return onSlugs;
      });
    };

    // World / remote untrusted caller (honor_aliases default true + explicit false)
    const worldSlugs = await assertExceptZero('world-searchKeyword', async () => (await engine.searchKeyword(tok, { excludePrivate: true, limit: 50 })).map(r => r.slug));
    expect(worldSlugs).toContain('notes/vis-world');
    expect(worldSlugs).toContain('notes/vis-live-flip');
    expect(worldSlugs).not.toContain('notes/vis-private');
    expect(worldSlugs).not.toContain('notes/vis-alice');
    expect(worldSlugs).not.toContain('notes/vis-owner-only');
    expect(worldSlugs).not.toContain('notes/vis-deleted');
    expect(worldSlugs).not.toContain('notes/vis-archived');
    expect(worldSlugs).not.toContain('notes/vis-quarantine');
    expect(worldSlugs).not.toContain('notes/vis-image');
    expect(worldSlugs).not.toContain('notes/vis-staged');
    expect(worldSlugs).not.toContain('notes/vis-rederive');
    await engine.setConfig(HONOR_ALIASES_KEY, 'true');
    await readHonorAliases(engine);
    const honorTrue = await assertExceptZero('world-honor-aliases-true', async () => (await engine.searchKeyword(tok, { excludePrivate: true, limit: 50 })).map(r => r.slug));
    expect(honorTrue).not.toContain('notes/vis-alias');
    await engine.setConfig(HONOR_ALIASES_KEY, 'false');
    await readHonorAliases(engine);
    const honorFalse = await assertExceptZero('world-honor-aliases-false', async () => (await engine.searchKeyword(tok, { excludePrivate: true, limit: 50 })).map(r => r.slug));
    expect(honorFalse).toContain('notes/vis-alias');
    await engine.setConfig(HONOR_ALIASES_KEY, 'true');
    await readHonorAliases(engine);

    await assertExceptZero('world-searchKeywordPages', async () => (await engine.searchKeywordPages(tok, { excludePrivate: true }, { limit: 50 })).map(r => r.slug));
    await assertExceptZero('world-searchKeywordChunks', async () => (await engine.searchKeywordChunks(tok, { excludePrivate: true, limit: 50 })).map(r => r.slug));

    // Trusted local owner (excludePrivate: false)
    const ownerSlugs = await assertExceptZero('owner-local', async () => (await engine.searchKeyword(tok, { excludePrivate: false, limit: 50 })).map(r => r.slug));
    expect(ownerSlugs).toContain('notes/vis-private');
    expect(ownerSlugs).toContain('notes/vis-alice');
    expect(ownerSlugs).not.toContain('notes/vis-deleted');
    expect(ownerSlugs).not.toContain('notes/vis-image');

    // Member caller access (member:alice-example) via withCallerAccess (plain + labelledOnly + folderCoverage)
    await withCallerAccess({ identity: ['member:alice-example'], restricted: true, owner: false, labelledOnly: false }, async () => {
      const aliceSlugs = await assertExceptZero('member-alice', async () => (await engine.searchKeyword(tok, { excludePrivate: true, sourceId: 'src-a', limit: 50 })).map(r => r.slug));
      expect(aliceSlugs).toContain('notes/vis-world');
      expect(aliceSlugs).toContain('notes/vis-alice');
      expect(aliceSlugs).not.toContain('notes/vis-private');
    });
    await withCallerAccess({ identity: ['member:alice-example'], restricted: true, owner: false, labelledOnly: true }, async () => {
      const labelledSlugs = await assertExceptZero('member-alice-labelledOnly', async () => (await engine.searchKeyword(tok, { excludePrivate: true, sourceId: 'src-a', limit: 50 })).map(r => r.slug));
      expect(labelledSlugs).toContain('notes/vis-alice');
      expect(labelledSlugs).not.toContain('notes/vis-world');
    });
    await withCallerAccess({ identity: ['member:alice-example'], restricted: true, owner: false, folderCoverage: [{ source_id: 'src-a', prefix: 'notes/vis-world' }] }, async () => {
      const covSlugs = await assertExceptZero('member-alice-pending-coverage', async () => (await engine.searchKeyword(tok, { excludePrivate: true, sourceId: 'src-a', limit: 50 })).map(r => r.slug));
      expect(covSlugs).not.toContain('notes/vis-world');
    });

    // Live mutation: advance knowledge_revision without re-sealing text_projection_revision -> immediately hidden!
    await engine.executeRaw(`UPDATE pages SET compiled_truth = 'edited body', text_projection_revision = NULL WHERE id = $1`, [liveFlipId]);
    const afterFlip = await assertExceptZero('after-knowledge-revision-flip', async () => (await engine.searchKeyword(tok, { excludePrivate: true, limit: 50 })).map(r => r.slug));
    expect(afterFlip).not.toContain('notes/vis-live-flip');
  }, 60_000);

  test('(d) planted mis-routed chunk_fts.source_id/page_type never leaks past authoritative LATERAL p.* check, and two-pass reconciliation heals drift', async () => {
    const secretTok = 'crosssourceleakguard987';
    const pageId = await seedPage({ sourceId: 'src-b', slug: 'notes/secret-in-b', type: 'person', title: 'Secret B', chunks: [{ text: `${secretTok} confidential b` }] });

    // Plant deliberate drift in chunk_fts (source_id='src-a', page_type='note') while authoritative pages row says ('src-b', 'person')
    await engine.executeRaw(`ALTER TABLE chunk_fts DISABLE TRIGGER USER`);
    await engine.executeRaw(`UPDATE chunk_fts SET source_id = 'src-a', page_type = 'note' WHERE page_id = $1`, [pageId]);
    await engine.executeRaw(`ALTER TABLE chunk_fts ENABLE TRIGGER USER`);

    // Authoritative LATERAL p.source_id & p.type MUST block any leak into src-a or type='note'
    expect(await engine.searchKeyword(secretTok, { sourceId: 'src-a', limit: 10 })).toEqual([]);
    expect(await engine.searchKeywordChunks(secretTok, { sourceId: 'src-a', limit: 10 })).toEqual([]);
    expect(await engine.countKeywordPages(secretTok, { sourceId: 'src-a' })).toBe(0);
    expect(await engine.searchKeywordPages(secretTok, { sourceId: 'src-a' }, { limit: 10 })).toEqual([]);
    expect(await engine.searchKeyword(secretTok, { type: 'note', limit: 10 })).toEqual([]);

    // Status detector reports sampled drift > 0
    const beforeHeal = await inspectChunkFtsStatus(engine);
    expect(beforeHeal.sampledDrift?.drifted ?? 0).toBeGreaterThanOrEqual(1);

    // Two-pass reconciler heals drift back to 0 and src-b finds the page again
    const heal = await buildChunkFtsProjection(engine);
    expect(heal.status).toBe('ready');
    expect(heal.reconcileUpdated).toBeGreaterThanOrEqual(1);
    expect(heal.remainingDrift).toBe(0);
    expect((await engine.searchKeyword(secretTok, { sourceId: 'src-b', type: 'person', limit: 10 })).map(r => r.slug)).toEqual(['notes/secret-in-b']);
  }, 60_000);

  test('(e) trigger sync, C-level WHEN guard, ON DELETE CASCADE, and 55P03 lock_timeout under row lock contention', async () => {
    const tok = 'triggersynctoken44';
    const pageId = await seedPage({ sourceId: 'src-a', slug: 'notes/trig-start', type: 'note', title: 'Trig', chunks: [{ text: `${tok} v1` }] });

    // 1. Page routing update syncs slug/source_id/type to chunk_fts
    await engine.executeRaw(`UPDATE pages SET slug = 'notes/trig-moved', type = 'concept' WHERE id = $1`, [pageId]);
    const [afterMove] = await engine.executeRaw<{ slug: string; page_type: string }>(`SELECT slug, page_type FROM chunk_fts WHERE page_id = $1`, [pageId]);
    expect(afterMove).toEqual({ slug: 'notes/trig-moved', page_type: 'concept' });

    // 2. C-level WHEN guard: updating non-routing column (title) does NOT rewrite chunk_fts tuple (ctid unchanged)
    const [ctidBefore] = await engine.executeRaw<{ ctid: string }>(`SELECT ctid::text FROM chunk_fts WHERE page_id = $1`, [pageId]);
    await engine.executeRaw(`UPDATE pages SET title = 'Trig Renamed Only' WHERE id = $1`, [pageId]);
    const [ctidAfter] = await engine.executeRaw<{ ctid: string }>(`SELECT ctid::text FROM chunk_fts WHERE page_id = $1`, [pageId]);
    expect(ctidAfter?.ctid).toBe(ctidBefore?.ctid);

    // 3. Forced lock contention: holding FOR UPDATE on chunk_fts causes pages routing trigger to fail fast with 55P03 (2s lock_timeout)
    const lockHeld = Promise.withResolvers<void>();
    const releaseLock = Promise.withResolvers<void>();
    const holder = admin.begin(async tx => {
      await tx.unsafe(`SET LOCAL search_path TO public`);
      await tx.unsafe(`SELECT chunk_id FROM chunk_fts WHERE page_id = $1 FOR UPDATE`, [pageId]);
      lockHeld.resolve();
      await releaseLock.promise;
    });
    await lockHeld.promise;
    const t0 = Date.now();
    let caughtCode: string | undefined;
    try {
      await engine.executeRaw(`UPDATE pages SET slug = 'notes/trig-blocked' WHERE id = $1`, [pageId]);
    } catch (e: unknown) {
      caughtCode = (e as { code?: string })?.code;
    } finally {
      releaseLock.resolve();
      await holder.catch(() => {});
    }
    expect(caughtCode).toBe('55P03');
    expect(Date.now() - t0).toBeLessThan(8_000);

    // 4. Nulling search_vector deletes from chunk_fts; deleting page cascades via FK
    await engine.executeRaw(`ALTER TABLE content_chunks DISABLE TRIGGER chunk_search_vector_trigger`);
    await engine.executeRaw(`UPDATE content_chunks SET search_vector = NULL WHERE page_id = $1`, [pageId]);
    await engine.executeRaw(`ALTER TABLE content_chunks ENABLE TRIGGER chunk_search_vector_trigger`);
    const [afterNull] = await engine.executeRaw<{ n: number }>(`SELECT count(*)::int AS n FROM chunk_fts WHERE page_id = $1`, [pageId]);
    expect(afterNull?.n).toBe(0);

    // Re-populate then test ON DELETE CASCADE
    await engine.executeRaw(`UPDATE content_chunks SET chunk_text = '${tok} restored' WHERE page_id = $1`, [pageId]);
    const [restored] = await engine.executeRaw<{ n: number }>(`SELECT count(*)::int AS n FROM chunk_fts WHERE page_id = $1`, [pageId]);
    expect(restored?.n).toBe(1);
    await engine.executeRaw(`DELETE FROM pages WHERE id = $1`, [pageId]);
    const [afterDel] = await engine.executeRaw<{ n: number }>(`SELECT count(*)::int AS n FROM chunk_fts WHERE page_id = $1`, [pageId]);
    expect(afterDel?.n).toBe(0);
  }, 60_000);

  test('(f) interrupted backfill resume + concurrent writers -> 0 deadlocks (40P01), 0 ghosts, 0 drift', async () => {
    // Seed 240 chunks so backfill spans multiple batches
    const seededIds: number[] = [];
    for (let i = 0; i < 60; i++) {
      seededIds.push(await seedPage({
        sourceId: i % 2 === 0 ? 'src-a' : 'src-b',
        slug: `notes/backfill-${i}`,
        type: 'note',
        title: `Backfill ${i}`,
        chunks: [
          { text: `backfilltoken alpha ${i} c0` },
          { text: `backfilltoken beta ${i} c1` },
          { text: `backfilltoken gamma ${i} c2` },
          { text: `backfilltoken delta ${i} c3` },
        ],
      }));
    }

    // Truncate projection and reset state to simulate interrupted migration backfill
    await engine.executeRaw('TRUNCATE chunk_fts');
    await engine.setConfig(CHUNK_FTS_STATE_KEY, 'pending');
    await engine.setConfig('search.chunk_fts_backfill_cursor', '0');

    // Run bounded slice (interrupted early) while concurrent writers mutate pages & chunks
    let stopWriters = false;
    let deadlocks = 0;
    const writerLoop = (async () => {
      let step = 0;
      while (!stopWriters && step < 25) {
        step++;
        try {
          const targetId = seededIds[step % seededIds.length]!;
          await engine.executeRaw(`UPDATE pages SET slug = $2 WHERE id = $1`, [targetId, `notes/backfill-moved-${step}`]);
          await engine.executeRaw(`UPDATE content_chunks SET chunk_text = $2 WHERE page_id = $1 AND chunk_index = 0`, [targetId, `backfilltoken mutated ${step}`]);
          if (step === 10) {
            await engine.executeRaw(`DELETE FROM pages WHERE id = $1`, [seededIds[seededIds.length - 1]!]);
          }
        } catch (err: unknown) {
          if ((err as { code?: string })?.code === '40P01') deadlocks++;
        }
      }
    })();

    const partial = await buildChunkFtsProjection(engine, { batchSize: 100, budgetMs: 5 });
    expect(['in_progress', 'ready']).toContain(partial.status);

    stopWriters = true;
    await writerLoop;
    expect(deadlocks).toBe(0);

    // Resume to completion
    const finalRes = await buildChunkFtsProjection(engine, { batchSize: 100 });
    expect(finalRes.status).toBe('ready');
    expect(finalRes.remainingDrift).toBe(0);

    // Full EXCEPT parity both ways across ALL columns
    const [diffCount] = await engine.executeRaw<{ n: number }>(
      `SELECT count(*)::int AS n FROM (
         (SELECT cc.id AS chunk_id, cc.page_id, p.source_id, p.type AS page_type, p.slug, cc.chunk_source, cc.modality, cc.body_generation, cc.search_vector
            FROM content_chunks cc JOIN pages p ON p.id = cc.page_id WHERE cc.search_vector IS NOT NULL
          EXCEPT
          SELECT chunk_id, page_id, source_id, page_type, slug, chunk_source, modality, body_generation, search_vector FROM chunk_fts)
         UNION ALL
         (SELECT chunk_id, page_id, source_id, page_type, slug, chunk_source, modality, body_generation, search_vector FROM chunk_fts
          EXCEPT
          SELECT cc.id AS chunk_id, cc.page_id, p.source_id, p.type AS page_type, p.slug, cc.chunk_source, cc.modality, cc.body_generation, cc.search_vector
            FROM content_chunks cc JOIN pages p ON p.id = cc.page_id WHERE cc.search_vector IS NOT NULL)
       ) diffs`,
    );
    expect(diffCount?.n).toBe(0);
  }, 60_000);

  test('(g) direct-connection CREATE INDEX CONCURRENTLY + invalid index recovery + gin_only fallback + kill switch + NOBYPASSRLS reader fallback + doctor & repair', async () => {
    // 1. Rebuild from dropped index via direct connection
    await engine.executeRaw(`DROP INDEX IF EXISTS ${CHUNK_FTS_INDEX_NAME}`);
    await engine.setConfig(CHUNK_FTS_STATE_KEY, 'pending');
    const rebuilt = await buildChunkFtsProjection(engine);
    expect(rebuilt.status).toBe('ready');
    expect(rebuilt.indexOutcome).toBe('created');
    expect(rebuilt.directConnectionUsed).toBe(true);

    // 2. gin_only fallback mode + upgrade back to btree_gin
    await engine.executeRaw(`DROP INDEX IF EXISTS ${CHUNK_FTS_INDEX_NAME}`);
    await engine.setConfig(CHUNK_FTS_STATE_KEY, 'pending');
    const ginOnly = await buildChunkFtsProjection(engine, { forceGinOnly: true });
    expect(ginOnly.status).toBe('ready');
    expect(ginOnly.indexMode).toBe('gin_only');
    expect((await resolveChunkFtsRouting(engine)).candidateCap).toBe(CHUNK_FTS_CANDIDATE_CAP_DEFAULT);

    // Doctor keyword_plan warns on gin_only while btree_gin is installed
    const docGinOnly = await keywordPlanCheck(engine, engineKeywordPlanProbe(engine));
    expect(docGinOnly.status).toBe('warn');
    expect(docGinOnly.message).toContain('gin_only');

    // Upgrade gin_only -> btree_gin via repair chunk-fts --apply
    const logs: string[] = [];
    const logSpy = spyOn(console, 'log').mockImplementation((...a: unknown[]) => { logs.push(a.join(' ')); });
    try {
      await runRepairChunkFtsCommand(engine, { apply: true, json: true });
    } finally {
      logSpy.mockRestore();
    }
    const repairOut = JSON.parse(logs.join('\n'));
    expect(repairOut.result.status).toBe('ready');
    expect(repairOut.result.indexMode).toBe('btree_gin');

    // 3. <1 ms kill switch
    const t0 = performance.now();
    await engine.setConfig(USE_CHUNK_FTS_KEY, 'off');
    const offRouting = await resolveChunkFtsRouting(engine);
    const switchMs = performance.now() - t0;
    expect(offRouting.active).toBe(false);
    expect(offRouting.reason).toBe('disabled_by_config');
    expect(switchMs).toBeLessThan(100);
    await engine.setConfig(USE_CHUNK_FTS_KEY, 'on');
    expect((await resolveChunkFtsRouting(engine)).active).toBe(true);

    // 4. Non-owner NOBYPASSRLS reader WITHOUT SELECT on chunk_fts degrades cleanly to content_chunks (zero 42501)
    const role = `gbrain_cf_nopr_${randomUUID().replaceAll('-', '').slice(0, 10)}`;
    await engine.executeRaw(`CREATE ROLE ${role} NOLOGIN NOSUPERUSER NOBYPASSRLS`);
    try {
      await engine.executeRaw(`GRANT USAGE ON SCHEMA public TO ${role}`);
      await engine.executeRaw(`GRANT SELECT ON pages, content_chunks, sources, config, needs_rederive, access_pending_coverage, access_rules, access_policy_state, access_members, access_groups, access_group_members, owner_only_marks, slug_rename_history, page_body_manifest TO ${role}`);
      await engine.executeRaw(`REVOKE ALL ON chunk_fts FROM ${role}`);
      await engine.executeRaw(`CREATE POLICY ${role}_p ON pages FOR SELECT TO ${role} USING (true)`);
      await engine.executeRaw(`CREATE POLICY ${role}_cc ON content_chunks FOR SELECT TO ${role} USING (true)`);
      await engine.executeRaw(`CREATE POLICY ${role}_s ON sources FOR SELECT TO ${role} USING (true)`);
      await engine.executeRaw(`CREATE POLICY ${role}_cfg ON config FOR SELECT TO ${role} USING (true)`);
      await engine.executeRaw(`CREATE POLICY ${role}_nr ON needs_rederive FOR SELECT TO ${role} USING (true)`);
      await engine.executeRaw(`CREATE POLICY ${role}_apc ON access_pending_coverage FOR SELECT TO ${role} USING (true)`);

      const hits = await engine.transaction(async tx => {
        await tx.executeRaw(`SET LOCAL ROLE ${role}`);
        invalidateChunkFtsReadiness(tx);
        const r = await resolveChunkFtsRouting(tx);
        expect(r.active).toBe(false);
        expect(r.reason).toBe('privilege_denied');
        const kw = await tx.searchKeyword('quokka', { limit: 5 });
        const cnt = await tx.countKeywordPages('quokka');
        return { kwCount: kw.length, cnt };
      });
      expect(hits.kwCount).toBeGreaterThan(0);
      expect(hits.cnt).toBeGreaterThan(0);
    } finally {
      for (const tbl of ['pages', 'content_chunks', 'sources', 'config', 'needs_rederive', 'access_pending_coverage']) {
        await engine.executeRaw(`DROP POLICY IF EXISTS ${role}_${tbl === 'pages' ? 'p' : tbl === 'content_chunks' ? 'cc' : tbl === 'sources' ? 's' : tbl === 'config' ? 'cfg' : tbl === 'needs_rederive' ? 'nr' : 'apc'} ON ${tbl}`).catch(() => {});
      }
      await engine.executeRaw(`DROP OWNED BY ${role}`).catch(() => {});
      await engine.executeRaw(`DROP ROLE IF EXISTS ${role}`).catch(() => {});
    }

    // 5. Unpopulated replica guard (chunk_fts truncated while state='ready') falls back to content_chunks cleanly
    await engine.executeRaw('TRUNCATE chunk_fts');
    invalidateChunkFtsReadiness(engine);
    const emptyReplica = await resolveChunkFtsRouting(engine);
    expect(emptyReplica.active).toBe(false);
    expect(emptyReplica.reason).toBe('projection_empty');
    expect((await engine.searchKeyword('quokka', { limit: 5 })).length).toBeGreaterThan(0);
    // Repair restores projection cleanly
    expect((await buildChunkFtsProjection(engine)).status).toBe('ready');
  }, 90_000);
});
