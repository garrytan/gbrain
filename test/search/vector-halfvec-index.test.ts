/**
 * HALFVEC-289839 / DEFAULT-290115 / AUTOPLAN-290144 unit & PGLite tests:
 * - Strict PG pg_get_indexdef parser & closed WHERE predicate allowlist (zero function calls)
 * - Typed deferred-ANN recipe (parseDeferredAnnIndexes & deferredAnnHnswTarget)
 * - Config & env precedence, validation, and Stage-1-only SQL (zero Stage-2 rerank SQL)
 * - Resource-gated default-ON eligibility derived strictly from shared_buffers (zero arbitrary row-count cutoff)
 * - Fail-closed disk headroom (with 16 GiB auto cap) and /dev/shm DSM headroom guards
 * - Single-builder pg_try_advisory_lock(289839) serialization & bounded 3-attempt retry
 * - Opt-out persisted BEFORE drop on rollback + transiently-INVALID schema-replay guard
 * - Old-install (pgvector < 0.7), 3072d rollback refusal, and PGLite fallback/refusal
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import {
  HALFVEC_CHUNK_INDEX_NAME,
  MIN_VECTOR_HALFVEC_VERSION,
  PGVECTOR_HNSW_HALFVEC_MAX_DIMS,
  halfvecChunkIndexSql,
  parseHalfvecChunkIndexDef,
  stripChunkEmbeddingHnswIndexSql,
  supportsHalfvec,
} from '../../src/core/vector-index.ts';
import {
  buildDeferredAnnIndexes,
  canonicalChunkAnnIndex,
  deferredAnnHnswTarget,
  halfvecChunkAnnIndex,
  parseDeferredAnnIndexes,
  partitionDependentChunkAnnIndexes,
} from '../../src/core/embedding-ann-build.ts';
import { loadConfigWithEngine, type GBrainConfig } from '../../src/core/config.ts';
import { vectorPlanCheck } from '../../src/commands/doctor/checks/vector-plan.ts';
import {
  VECTOR_HALFVEC_INDEX_ENV,
  VECTOR_HALFVEC_INDEX_KEY,
  VECTOR_HALFVEC_STATE_KEY,
  _resetVectorHalfvecIndexForTests,
  halfvecStatementForms,
  invalidateHalfvecCatalogCache,
  isFullCorpusHalfvecWhere,
  readVectorHalfvecIndex,
  resolveInitialHalfvecStage1,
  resolvePostgresHalfvecStage1,
  resolveVectorHalfvecIndex,
} from '../../src/core/search/vector-halfvec-index.ts';
import { searchConfigValueRefusal } from '../../src/core/search/config-values.ts';
import { buildVectorSearchStatement, type VectorSearchStatementInput } from '../../src/core/search/vector-statement.ts';
import { FILE_CONFIG_BY_ENGINE, MERGED_CONFIG_BY_ENGINE } from '../../src/core/published-config.ts';
import { WAVE_CHECKS } from '../../src/commands/doctor/wave-checks.ts';
import { MIGRATION_STATE_KEY } from '../../src/core/embedding-migration.ts';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { PREWARM_SHARED_BUFFERS_SHARE } from '../../src/core/vector-prewarm.ts';
import {
  HALFVEC_AUTO_CACHE_SHARE,
  HALFVEC_AUTO_MAX_INDEX_BYTES,
  HALFVEC_BUILD_ADVISORY_LOCK_KEY,
  HALFVEC_BUILD_MAX_ATTEMPTS,
  buildHalfvecChunkIndex,
  checkHalfvecDiskHeadroom,
  checkHalfvecDsmHeadroom,
  dropHalfvecChunkIndex,
  evaluateHalfvecAutoEligibility,
  inspectHalfvecChunkIndexState,
  isClientTargetLocal,
  makeConnBackedEngine,
  parseHalfvecRetryAttempts,
  stripCanonicalChunkEmbeddingIndexIfHalfvecOnly,
  withHalfvecBuildAdvisoryLock,
} from '../../src/core/vector-halfvec-lifecycle.ts';
import {
  EMBEDDING_MIGRATION_STATE_KEY,
  advancePendingHalfvecIndexBuild,
  applyHalfvecChunkIndexMigration,
  checkIncompatibleHalfvecMigrationInFlight,
} from '../../src/core/postgres-engine/vector-halfvec-upgrade.ts';
import { withEnv } from '../helpers/with-env.ts';
import { OperationError } from '../../src/core/ops/contract.ts';
import { ConnectionManager } from '../../src/core/connection-manager.ts';
import { createReadOnlyEngine } from '../../src/core/read-only-engine.ts';

const col1024 = { name: 'embedding', type: 'vector' as const, dimensions: 1024, embeddingModel: 'voyage:voyage-4' };
const col3072 = { name: 'embedding', type: 'vector' as const, dimensions: 3072, embeddingModel: 'openai:text-embedding-3-large' };

function buildStmt(
  overrides: Partial<VectorSearchStatementInput['opts']> = {},
  extra: Partial<Pick<VectorSearchStatementInput, 'dialect' | 'limit' | 'offset' | 'scope' | 'halfvecStage1'>> & { embeddingLength?: number } = {},
) {
  const len = extra.embeddingLength ?? extra.halfvecStage1?.dims ?? 3;
  const vec = new Float32Array(len);
  vec[0] = 1;
  return buildVectorSearchStatement({
    dialect: extra.dialect ?? 'postgres',
    embedding: vec,
    limit: extra.limit ?? 10,
    offset: extra.offset ?? 0,
    opts: { embeddingColumn: col1024, ...overrides },
    scope: extra.scope,
    halfvecStage1: extra.halfvecStage1,
  });
}

afterEach(() => {
  _resetVectorHalfvecIndexForTests();
});

describe('HALFVEC-289839 version, strict DDL parser & closed WHERE allowlist', () => {
  test('supportsHalfvec enforces pgvector >= 0.7.0', () => {
    expect(supportsHalfvec(undefined)).toBe(false);
    expect(supportsHalfvec('')).toBe(false);
    expect(supportsHalfvec('0.5.1')).toBe(false);
    expect(supportsHalfvec('0.6.2')).toBe(false);
    expect(supportsHalfvec('0.7.0')).toBe(true);
    expect(supportsHalfvec('0.7.4')).toBe(true);
    expect(supportsHalfvec('0.8.7')).toBe(true);
    expect(supportsHalfvec('1.0.0')).toBe(true);
  });

  test('parseHalfvecChunkIndexDef accepts PG16 pg_get_indexdef and hand-written forms', () => {
    const pgCanon = 'CREATE INDEX idx_chunks_embedding_halfvec ON public.content_chunks USING hnsw (((embedding)::halfvec(1024)) halfvec_cosine_ops)';
    expect(parseHalfvecChunkIndexDef(pgCanon)).toEqual({
      name: 'idx_chunks_embedding_halfvec',
      table: 'content_chunks',
      column: 'embedding',
      dims: 1024,
      opclass: 'halfvec_cosine_ops',
      withClause: undefined,
      whereClause: undefined,
    });

    const pgWithOptions = "CREATE INDEX idx_chunks_embedding_hv ON public.content_chunks USING hnsw (((embedding)::halfvec(1024)) halfvec_cosine_ops) WITH (m='16', ef_construction='64') WHERE (embedding IS NOT NULL)";
    expect(parseHalfvecChunkIndexDef(pgWithOptions)).toEqual({
      name: 'idx_chunks_embedding_hv',
      table: 'content_chunks',
      column: 'embedding',
      dims: 1024,
      opclass: 'halfvec_cosine_ops',
      withClause: "WITH (m='16', ef_construction='64')",
      whereClause: 'WHERE (embedding IS NOT NULL)',
    });

    const supabaseSchema = 'CREATE INDEX idx_chunks_embedding_halfvec ON public.content_chunks USING hnsw (((embedding)::extensions.halfvec(1536)) extensions.halfvec_cosine_ops)';
    expect(parseHalfvecChunkIndexDef(supabaseSchema)?.dims).toBe(1536);

    const handWritten = 'CREATE INDEX IF NOT EXISTS idx_chunks_embedding_halfvec ON content_chunks USING hnsw ((embedding::halfvec(1024)) halfvec_cosine_ops)';
    expect(parseHalfvecChunkIndexDef(handWritten)?.dims).toBe(1024);
  });

  test('parseHalfvecChunkIndexDef & halfvecChunkIndexSql reject arbitrary expressions, WHERE function calls, wrong tables/columns, and injections', () => {
    const bad = [
      'CREATE INDEX idx_chunks_embedding ON public.content_chunks USING hnsw (embedding vector_cosine_ops)',
      'CREATE INDEX idx_facts_hv ON public.facts USING hnsw (((embedding)::halfvec(1024)) halfvec_cosine_ops)',
      'CREATE INDEX idx_img_hv ON public.content_chunks USING hnsw (((embedding_image)::halfvec(1024)) halfvec_cosine_ops)',
      'CREATE INDEX idx_l2_hv ON public.content_chunks USING hnsw (((embedding)::halfvec(1024)) halfvec_l2_ops)',
      'CREATE INDEX idx_zero ON public.content_chunks USING hnsw (((embedding)::halfvec(0)) halfvec_cosine_ops)',
      `CREATE INDEX idx_wide ON public.content_chunks USING hnsw (((embedding)::halfvec(${PGVECTOR_HNSW_HALFVEC_MAX_DIMS + 1})) halfvec_cosine_ops)`,
      'CREATE INDEX idx_semi ON public.content_chunks USING hnsw (((embedding)::halfvec(1024)) halfvec_cosine_ops); DROP TABLE pages',
      'CREATE INDEX idx_comment ON public.content_chunks USING hnsw (((embedding)::halfvec(1024)) halfvec_cosine_ops) WHERE embedding IS NOT NULL -- pwn',
      'CREATE INDEX idx_fn ON public.content_chunks USING hnsw ((my_fn(embedding)::halfvec(1024)) halfvec_cosine_ops)',
      'CREATE INDEX BadCaps ON public.content_chunks USING hnsw (((embedding)::halfvec(1024)) halfvec_cosine_ops)',
      // Eng Outside F7: arbitrary function calls inside WHERE executed under statement_timeout = 0
      'CREATE INDEX idx_sleep ON public.content_chunks USING hnsw (((embedding)::halfvec(1024)) halfvec_cosine_ops) WHERE (pg_sleep(10) IS NULL)',
      'CREATE INDEX idx_evil_fn ON public.content_chunks USING hnsw (((embedding)::halfvec(1024)) halfvec_cosine_ops) WHERE (evil_fn() = 1)',
      'CREATE INDEX idx_or ON public.content_chunks USING hnsw (((embedding)::halfvec(1024)) halfvec_cosine_ops) WHERE (embedding IS NOT NULL OR true)',
    ];
    for (const def of bad) {
      expect(parseHalfvecChunkIndexDef(def)).toBeNull();
    }
    expect(() => halfvecChunkIndexSql(1024, { whereClause: 'WHERE (pg_sleep(10) IS NULL)' })).toThrow();
    expect(() => halfvecChunkIndexSql(1024, { whereClause: 'WHERE true; DROP TABLE pages' })).toThrow();
    expect(halfvecChunkIndexSql(1024, { whereClause: 'WHERE (embedding IS NOT NULL)' })).toContain('WHERE (embedding IS NOT NULL)');
  });

  test('halfvecChunkIndexSql enforces bounds and sink guards', () => {
    expect(MIN_VECTOR_HALFVEC_VERSION).toBe('0.7.0');
    expect(halfvecChunkIndexSql(1024)).toBe(
      'CREATE INDEX idx_chunks_embedding_halfvec ON content_chunks USING hnsw (((embedding)::halfvec(1024)) halfvec_cosine_ops)',
    );
    expect(halfvecChunkIndexSql(1024, { concurrently: true, ifNotExists: true })).toBe(
      'CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_chunks_embedding_halfvec ON content_chunks USING hnsw (((embedding)::halfvec(1024)) halfvec_cosine_ops)',
    );
    expect(stripChunkEmbeddingHnswIndexSql('CREATE INDEX IF NOT EXISTS idx_chunks_embedding ON content_chunks USING hnsw (embedding vector_cosine_ops);')).not.toContain('CREATE INDEX');
    expect(() => halfvecChunkIndexSql(0)).toThrow();
    expect(() => halfvecChunkIndexSql(PGVECTOR_HNSW_HALFVEC_MAX_DIMS + 1)).toThrow();
    expect(() => halfvecChunkIndexSql(1024, { name: 'bad;drop' })).toThrow();
  });

  test('isFullCorpusHalfvecWhere only admits unconditional or embedding IS NOT NULL predicates', () => {
    expect(isFullCorpusHalfvecWhere(undefined)).toBe(true);
    expect(isFullCorpusHalfvecWhere('WHERE (embedding IS NOT NULL)')).toBe(true);
    expect(isFullCorpusHalfvecWhere('WHERE ((embedding IS NOT NULL))')).toBe(true);
    expect(isFullCorpusHalfvecWhere("WHERE (chunk_source = 'compiled_truth')")).toBe(false);
    expect(isFullCorpusHalfvecWhere('WHERE (embedding IS NOT NULL AND page_id > 10)')).toBe(false);
  });
});

describe('HALFVEC-289839 typed deferred-ANN recipe (parseDeferredAnnIndexes & deferredAnnHnswTarget)', () => {
  test('parses PG16 pg_get_indexdef halfvec expression index and canonicalizes DDL', () => {
    const pgDef = "CREATE INDEX idx_chunks_embedding_hv ON public.content_chunks USING hnsw (((embedding)::halfvec(1024)) halfvec_cosine_ops) WITH (m='16', ef_construction='64')";
    const parsed = parseDeferredAnnIndexes([{ name: 'idx_chunks_embedding_hv', def: pgDef }]);
    expect(parsed).toEqual([{
      name: 'idx_chunks_embedding_hv',
      def: "CREATE INDEX idx_chunks_embedding_hv ON content_chunks USING hnsw (((embedding)::halfvec(1024)) halfvec_cosine_ops) WITH (m='16', ef_construction='64')",
      recipe: 'chunks_embedding_halfvec',
      dims: 1024,
    }]);
    expect(deferredAnnHnswTarget(pgDef)).toEqual({ table: 'content_chunks', column: 'embedding' });
    expect(deferredAnnHnswTarget(parsed[0]!.def)).toEqual({ table: 'content_chunks', column: 'embedding' });
  });

  test('preserves column-index shape unchanged and rejects mismatched recipe/dims/tables', () => {
    const colEntry = canonicalChunkAnnIndex();
    expect(parseDeferredAnnIndexes([colEntry])).toEqual([colEntry]);
    expect(deferredAnnHnswTarget(colEntry.def)).toEqual({ table: 'content_chunks', column: 'embedding' });

    const hvEntry = halfvecChunkAnnIndex(1024);
    expect(parseDeferredAnnIndexes([hvEntry])).toEqual([hvEntry]);
    expect(parseDeferredAnnIndexes([hvEntry], ['facts'])).toEqual([]);
    expect(parseDeferredAnnIndexes([{ ...hvEntry, recipe: 'column' }])).toEqual([]);
    expect(parseDeferredAnnIndexes([{ ...hvEntry, dims: 512 }])).toEqual([]);
    expect(parseDeferredAnnIndexes([{ name: 'wrong_name', def: hvEntry.def }])).toEqual([]);
    expect(parseDeferredAnnIndexes([{ name: 'idx_evil', def: 'CREATE INDEX idx_evil ON content_chunks USING hnsw ((evil(embedding)) halfvec_cosine_ops)' }])).toEqual([]);
  });
});

describe('HALFVEC-289839 / AUTOPLAN-290144 config, env precedence & resource-gated eligibility', () => {
  test('defaults ON for resource-eligible Postgres installs and supports explicit opt-out and opt-in', () => {
    withEnv({ [VECTOR_HALFVEC_INDEX_ENV]: undefined }, () => {
      expect(readVectorHalfvecIndex(null)).toEqual({ enabled: true, via: null });
      expect(readVectorHalfvecIndex({ search: { vector_halfvec_index: false } })).toEqual({ enabled: false, via: 'config' });
      expect(readVectorHalfvecIndex({ search: { vector_halfvec_index: true } })).toEqual({ enabled: true, via: 'config' });
    });
    withEnv({ [VECTOR_HALFVEC_INDEX_ENV]: 'false' }, () => {
      expect(readVectorHalfvecIndex({ search: { vector_halfvec_index: true } })).toEqual({ enabled: false, via: 'env' });
    });
    withEnv({ [VECTOR_HALFVEC_INDEX_ENV]: '0' }, () => {
      expect(resolveVectorHalfvecIndex({}, null)).toBe(false);
    });
  });

  test('config set validation refuses invalid booleans and round-trips through loadConfigWithEngine', async () => {
    expect(searchConfigValueRefusal(VECTOR_HALFVEC_INDEX_KEY, 'true')).toBeNull();
    expect(searchConfigValueRefusal(VECTOR_HALFVEC_INDEX_KEY, 'false')).toBeNull();
    for (const bad of ['1', '0', 'yes', 'on', 'TRUE', 'maybe']) {
      expect(searchConfigValueRefusal(VECTOR_HALFVEC_INDEX_KEY, bad)).not.toBeNull();
    }
    const merged = await loadConfigWithEngine(
      { getConfig: async (k: string) => (k === VECTOR_HALFVEC_INDEX_KEY ? 'false' : null) },
      { engine: 'postgres' } as GBrainConfig,
    );
    withEnv({ [VECTOR_HALFVEC_INDEX_ENV]: undefined }, () => {
      expect(readVectorHalfvecIndex(merged)).toEqual({ enabled: false, via: 'config' });
    });
  });

  test('evaluateHalfvecAutoEligibility derives strictly from measured fp32 index size vs shared_buffers cache budget (zero arbitrary row cutoff)', () => {
    const base = {
      halfvec_supported: true,
      column_type: 'vector',
      column_dims: 1024,
      embedded_chunks_estimate: 1000,
      table_bytes: 10_000_000,
      shared_buffers_bytes: 128 * 1024 * 1024, // 50% budget = 64 MiB
      fp32_index: { name: 'idx_chunks_embedding', valid: true, ready: true, bytes: 40 * 1024 * 1024, def: '' },
    };
    expect(HALFVEC_AUTO_CACHE_SHARE).toBe(0.5);

    // Small warm brain fitting inside 50% of shared_buffers stays fp32-only
    const small = evaluateHalfvecAutoEligibility(base, { enabled: true, via: null });
    expect(small.eligible).toBe(false);
    expect(small.reason).toBe('below_size_threshold');
    expect(small.threshold_bytes).toBe(64 * 1024 * 1024);

    // Same 40 MiB index on a constrained 64 MiB shared_buffers server (32 MiB budget) auto-enables
    const constrained = evaluateHalfvecAutoEligibility({ ...base, shared_buffers_bytes: 64 * 1024 * 1024 }, { enabled: true, via: null });
    expect(constrained.eligible).toBe(true);
    expect(constrained.reason).toBe('exceeds_cache_threshold');
    expect(constrained.threshold_bytes).toBe(32 * 1024 * 1024);

    // Unknown shared_buffers fails closed instead of falling back to an arbitrary cutoff
    const unknownCache = evaluateHalfvecAutoEligibility({ ...base, shared_buffers_bytes: null }, { enabled: true, via: null });
    expect(unknownCache.eligible).toBe(false);
    expect(unknownCache.reason).toBe('cache_capacity_unknown');
    expect(unknownCache.threshold_bytes).toBeNull();

    // 2,001..4,000 dims auto-enables unconditionally (fp32 HNSW cannot exist)
    const wide = evaluateHalfvecAutoEligibility({ ...base, column_dims: 3072, fp32_index: null, embedded_chunks_estimate: 0, table_bytes: 0 }, { enabled: true, via: null });
    expect(wide.eligible).toBe(true);
    expect(wide.reason).toBe('dims_above_fp32_cap');

    // Explicit opt-in overrides size gate; explicit opt-out overrides everything
    expect(evaluateHalfvecAutoEligibility(base, { enabled: true, via: 'config' }).reason).toBe('explicit_opt_in');
    expect(evaluateHalfvecAutoEligibility({ ...base, column_dims: 3072 }, { enabled: false, via: 'env' }).reason).toBe('opted_out');
  });
});

describe('HALFVEC-289839 / AUTOPLAN-290144 Stage-1-only SQL statement shape (zero Stage-2 rerank)', () => {
  test('default OFF is byte-identical to baseline and never references halfvec', () => {
    const base = buildStmt();
    expect(base.halfvecActive).toBeUndefined();
    expect(base.sql).not.toContain('halfvec');
    expect(base.indexWalkSql).not.toContain('halfvec');
    expect(base.exactSql).not.toContain('halfvec');
  });

  test('active halfvec emits TOAST-bounded Stage-1 halfvec ANN with zero Stage-2 fp32 rerank SQL and keeps exactSql/scopeScanSql fp32', () => {
    const off = buildStmt({ excludePrivate: true, sourceIds: ['a', 'b'], language: 'ts', detail: 'low' }, { scope: { share: 0.2, chunks: 50_000 }, embeddingLength: 1024 });
    const on = buildStmt(
      { excludePrivate: true, sourceIds: ['a', 'b'], language: 'ts', detail: 'low' },
      { scope: { share: 0.2, chunks: 50_000 }, halfvecStage1: { dims: 1024 } },
    );

    expect(on.halfvecActive).toBe(true);
    expect(on.params).toEqual(off.params);
    expect(on.innerLimitIdx).toBe(off.innerLimitIdx);

    // Stage-1 index walk orders by halfvec expression WITHOUT projecting cc.embedding in ann SELECT
    expect(on.indexWalkSql).toContain('SELECT cc.id, cc.page_id, cc.body_generation');
    expect(on.indexWalkSql).toContain('ORDER BY (cc."embedding"::halfvec(1024)) <=> $1::text::halfvec(1024)');
    expect(on.indexWalkSql).toContain('1 - ((c."embedding"::halfvec(1024)) <=> $1::text::halfvec(1024)) AS hv_score');
    // Stage-2 fp32 rerank CTEs, row_number(), and placeholder scores are completely deleted (COO 260626340020064256)
    for (const removed of ['halfvec_ranked', 'walk_ranked', 'row_number()', '1000000.0', 'rerank_score', 'fp32_score']) {
      expect(on.indexWalkSql).not.toContain(removed);
      expect(on.sql).not.toContain(removed);
    }

    // Joined path uses direct Stage-1 halfvec cosine without second CTE or lateral fp32 rerank
    expect(on.sql).toContain('WITH hnsw_candidates AS');
    expect(on.sql).toContain('1 - ((cc."embedding"::halfvec(1024)) <=> $1::text::halfvec(1024)) AS raw_score');
    expect(on.sql).toContain('ORDER BY (cc."embedding"::halfvec(1024)) <=> $1::text::halfvec(1024)');

    // Exact fallback, scopeScanSql, and hasMoreSql remain canonical fp32
    expect(on.exactSql).toBe(off.exactSql);
    expect(on.scopeScanSql).toBe(off.scopeScanSql);
    expect(on.hasMoreSql).toBe(off.hasMoreSql);
  });

  test('falls back on embedding/dims mismatch, enables 3072d indexing, and ignores PGLite / embedding_image', () => {
    const mismatch = buildStmt({}, { embeddingLength: 512, halfvecStage1: { dims: 1024 } });
    expect(mismatch.halfvecActive).toBeUndefined();
    expect(mismatch.sql).not.toContain('halfvec');

    const off3072 = buildStmt({ embeddingColumn: col3072 });
    const on3072 = buildStmt({ embeddingColumn: col3072 }, { halfvecStage1: { dims: 3072 } });
    expect(off3072.indexed).toBe(false);
    expect(on3072.indexed).toBe(true);
    expect(on3072.halfvecActive).toBe(true);
    expect(on3072.indexWalkSql).toContain('(cc."embedding"::halfvec(3072)) <=> $1::text::halfvec(3072)');

    const pglite = buildStmt({}, { dialect: 'pglite', halfvecStage1: { dims: 1024 } });
    expect(pglite.halfvecActive).toBeUndefined();

    const img = buildStmt(
      { embeddingColumn: { name: 'embedding_image', type: 'vector', dimensions: 1024, embeddingModel: 'voyage:voyage-multimodal-3' } },
      { halfvecStage1: { dims: 1024 } },
    );
    expect(img.halfvecActive).toBeUndefined();
  });
});

describe('HALFVEC-289839 runtime Postgres capability probe & fallback', () => {
  function mockPgEngine(catalogRow: Record<string, unknown>, queries: string[]) {
    return {
      kind: 'postgres' as const,
      executeRaw: async <T = unknown>(sql: string): Promise<T[]> => {
        queries.push(sql);
        if (sql.includes('AS indexdef')) {
          const defs = (catalogRow.valid_hnsw_defs as string[] | undefined) ?? [];
          return defs.map(indexdef => ({ ...catalogRow, indexdef }) as T);
        }
        return [];
      },
    };
  }

  test('explicit opt-out performs ZERO catalog queries; default ON activates with zero config flags when valid index exists', async () => {
    const queries: string[] = [];
    const eng = mockPgEngine({}, queries);
    MERGED_CONFIG_BY_ENGINE.set(eng, { engine: 'postgres', search: { vector_halfvec_index: false } } as never);
    expect(await resolvePostgresHalfvecStage1(eng, { vectorHalfvecIndex: false })).toBeUndefined();
    expect(await resolvePostgresHalfvecStage1(eng, undefined)).toBeUndefined();
    expect(queries.length).toBe(0);

    const defaultQueries: string[] = [];
    const defaultEng = mockPgEngine({
      extversion: '0.8.7',
      has_halfvec_type: true,
      col_type: 'vector',
      col_dims: 1024,
      valid_hnsw_defs: ['CREATE INDEX idx_chunks_embedding_halfvec ON public.content_chunks USING hnsw (((embedding)::halfvec(1024)) halfvec_cosine_ops)'],
    }, defaultQueries);
    MERGED_CONFIG_BY_ENGINE.set(defaultEng, { engine: 'postgres' } as never);
    expect(await resolvePostgresHalfvecStage1(defaultEng, undefined)).toEqual({ dims: 1024 });
    expect(defaultQueries.length).toBe(1);
  });

  test('falls back cleanly on pgvector < 0.7, missing index, dim mismatch, or narrow partial WHERE', async () => {
    const cases = [
      { extversion: '0.6.2', has_halfvec_type: false, col_type: 'vector', col_dims: 1024, valid_hnsw_defs: ['CREATE INDEX idx_chunks_embedding_halfvec ON public.content_chunks USING hnsw (((embedding)::halfvec(1024)) halfvec_cosine_ops)'] },
      { extversion: '0.8.7', has_halfvec_type: true, col_type: 'vector', col_dims: 1024, valid_hnsw_defs: ['CREATE INDEX idx_chunks_embedding ON public.content_chunks USING hnsw (embedding vector_cosine_ops)'] },
      { extversion: '0.8.7', has_halfvec_type: true, col_type: 'vector', col_dims: 1024, valid_hnsw_defs: ['CREATE INDEX idx_chunks_embedding_halfvec ON public.content_chunks USING hnsw (((embedding)::halfvec(1536)) halfvec_cosine_ops)'] },
      { extversion: '0.8.7', has_halfvec_type: true, col_type: 'vector', col_dims: 1024, valid_hnsw_defs: ["CREATE INDEX idx_chunks_embedding_halfvec ON public.content_chunks USING hnsw (((embedding)::halfvec(1024)) halfvec_cosine_ops) WHERE (chunk_source = 'compiled_truth')"] },
    ];
    for (const row of cases) {
      const queries: string[] = [];
      const eng = mockPgEngine(row, queries);
      expect(await resolvePostgresHalfvecStage1(eng, { vectorHalfvecIndex: true })).toBeUndefined();
      expect(queries.length).toBe(1);
    }
  });

  test('activates on valid matching halfvec index, caches probe, and invalidates on DDL', async () => {
    const queries: string[] = [];
    const row = {
      extversion: '0.8.7',
      has_halfvec_type: true,
      col_type: 'vector',
      col_dims: 1024,
      valid_hnsw_defs: [
        'CREATE INDEX idx_chunks_embedding ON public.content_chunks USING hnsw (embedding vector_cosine_ops)',
        'CREATE INDEX idx_chunks_embedding_halfvec ON public.content_chunks USING hnsw (((embedding)::halfvec(1024)) halfvec_cosine_ops)',
      ],
    };
    const eng = mockPgEngine(row, queries);
    expect(await resolvePostgresHalfvecStage1(eng, { vectorHalfvecIndex: true })).toEqual({ dims: 1024 });
    expect(await resolvePostgresHalfvecStage1(eng, { vectorHalfvecIndex: true })).toEqual({ dims: 1024 });
    expect(queries.length).toBe(1);

    invalidateHalfvecCatalogCache(eng);
    expect(await resolvePostgresHalfvecStage1(eng, { vectorHalfvecIndex: true })).toEqual({ dims: 1024 });
    expect(queries.filter(q => q.includes('AS indexdef')).length).toBe(2);
  });
});

describe('HALFVEC-289839 PGLite compatibility & refusals', () => {
  let engine: PGLiteEngine;

  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({ embedding_dimensions: 64 } as never);
    await engine.initSchema();
  }, 60_000);

  afterAll(async () => {
    await engine.disconnect();
  });

  test('PGLite refuses halfvec lifecycle commands cleanly and skips deferred halfvec ANN without crashing', async () => {
    await expect(inspectHalfvecChunkIndexState(engine)).rejects.toThrow(OperationError);
    await expect(buildHalfvecChunkIndex(engine)).rejects.toThrow(OperationError);
    await expect(dropHalfvecChunkIndex(engine)).rejects.toThrow(OperationError);
    try {
      await inspectHalfvecChunkIndexState(engine);
    } catch (e) {
      expect((e as OperationError).canonicalCode).toBe('vector_halfvec_unsupported_engine');
    }

    let pending = [halfvecChunkAnnIndex(64)];
    const res = await buildDeferredAnnIndexes(engine, {
      targetDims: 64,
      readPending: async () => pending,
      writePending: async next => { pending = next; },
      log: () => {},
    });
    expect(res.built).toEqual([]);
    expect(res.skipped_unsupported).toEqual([HALFVEC_CHUNK_INDEX_NAME]);
    expect(pending).toEqual([]);

    const hits = await engine.searchVector(new Float32Array(64).fill(0.1), { limit: 5, vectorHalfvecIndex: true });
    expect(Array.isArray(hits)).toBe(true);
  }, 60_000);
});

describe('AUTOPLAN-290144 lifecycle preconditions: fail-closed disk & /dev/shm, advisory lock, bounded retry, rollback opt-out & schema-replay guard', () => {
  function mockPgLifecycle(opts: {
    extversion?: string | null;
    hasHalfvecType?: boolean;
    colType?: string;
    colDims?: number;
    rowEst?: number;
    hasRows?: boolean;
    tableBytes?: number;
    sharedBuffersBytes?: number | null;
    mwmBytes?: number;
    maxParallelWorkers?: number;
    upgradeState?: string | null;
    indexes?: Array<{ name: string; valid: boolean; ready: boolean; bytes: number; def: string }>;
    activeBuildPid?: number;
    advisoryLockAcquired?: boolean;
    reservedOpts?: Array<Record<string, unknown> | undefined>;
    ddl?: string[];
    configMap?: Map<string, string>;
    configEventOrder?: string[];
  }) {
    const ddl = opts.ddl ?? [];
    const reservedOpts = opts.reservedOpts ?? [];
    const configMap = opts.configMap ?? new Map<string, string>();
    const configEventOrder = opts.configEventOrder ?? [];
    const engRef = {
      kind: 'postgres' as const,
      getConfig: async (k: string) => configMap.get(k) ?? null,
      setConfig: async (k: string, v: string) => {
        configMap.set(k, v);
        configEventOrder.push(`setConfig:${k}=${v}`);
      },
      executeRaw: async <T = unknown>(sql: string, params?: unknown[]): Promise<T[]> => {
        if (sql.trim().startsWith('SELECT value FROM config WHERE key =')) {
          const k = String(params?.[0] ?? '');
          const v = configMap.get(k);
          return v !== undefined ? [{ value: v } as T] : [];
        }
        if (sql.includes('INSERT INTO config (key, value)')) {
          const k = String(params?.[0] ?? '');
          const v = String(params?.[1] ?? '');
          configMap.set(k, v);
          configEventOrder.push(`setConfig:${k}=${v}`);
          return [];
        }
        if (sql.includes('has_halfvec_type')) {
          return [{
            extversion: opts.extversion === undefined ? '0.8.7' : opts.extversion,
            has_halfvec_type: opts.hasHalfvecType ?? true,
            col_type: opts.colType ?? 'vector',
            col_dims: opts.colDims ?? 1024,
            row_est: opts.rowEst ?? 50_000,
            has_rows: opts.hasRows ?? true,
            table_bytes: opts.tableBytes ?? 200_000_000,
            shared_buffers_bytes: opts.sharedBuffersBytes === undefined ? 128 * 1024 * 1024 : opts.sharedBuffersBytes,
            maintenance_work_mem_bytes: opts.mwmBytes ?? 64 * 1024 * 1024,
            max_parallel_maintenance_workers: opts.maxParallelWorkers ?? 0,
            upgrade_state: configMap.get(VECTOR_HALFVEC_STATE_KEY) ?? opts.upgradeState ?? null,
          } as T];
        }
        if (sql.includes('pg_relation_size(')) return (opts.indexes ?? []) as T[];
        if (sql.includes('pg_stat_activity')) {
          return opts.activeBuildPid ? [{ pid: opts.activeBuildPid, query: 'CREATE INDEX CONCURRENTLY', application_name: 'gbrain' } as T] : [];
        }
        if (sql.includes('i.indisvalid AS valid')) {
          const hit = (opts.indexes ?? []).find(i => i.name === HALFVEC_CHUNK_INDEX_NAME || i.name === 'idx_chunks_embedding');
          return hit ? [{ valid: hit.valid } as T] : [];
        }
        if (sql.includes('AS mwm')) {
          return [{
            mwm: opts.mwmBytes ?? 64 * 1024 * 1024,
            workers: opts.maxParallelWorkers ?? 0,
            dsm_type: 'posix',
            server_addr: '172.17.0.2',
          } as T];
        }
        return [];
      },
      withReservedConnection: async <T>(fn: (c: { executeRaw: (s: string, params?: unknown[]) => Promise<unknown[]> }) => Promise<T>, ro?: Record<string, unknown>): Promise<T> => {
        reservedOpts.push(ro);
        return fn({
          executeRaw: async (s: string, params?: unknown[]) => {
            if (s.includes('pg_try_advisory_lock')) {
              return [{ locked: opts.advisoryLockAcquired ?? true }];
            }
            if (s.includes('pg_advisory_unlock')) return [{ pg_advisory_unlock: true }];
            if (s.startsWith('SET ') || s.startsWith('RESET ') || s.includes('CREATE INDEX') || s.includes('DROP INDEX')) {
              ddl.push(s);
              if (s.includes('DROP INDEX')) configEventOrder.push(`ddl:${s}`);
              return [];
            }
            return engRef.executeRaw(s, params);
          },
        });
      },
    };
    return engRef;
  }

  test('refuses pgvector 0.6.2 (42704 prevention) with vector_halfvec_extension_unsupported and zero DDL', async () => {
    const ddl: string[] = [];
    const eng = mockPgLifecycle({ extversion: '0.6.2', hasHalfvecType: false, ddl });
    let err: unknown;
    try { await buildHalfvecChunkIndex(eng as never); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(OperationError);
    expect((err as OperationError).canonicalCode).toBe('vector_halfvec_extension_unsupported');
    expect((err as OperationError).message).toContain(MIN_VECTOR_HALFVEC_VERSION);
    expect(ddl).toEqual([]);
  });

  test('refuses active build locks, advisory lock contention, narrow partial index, and 3072d --restore-fp32-index without dropping or mutating config', async () => {
    const ddlLock: string[] = [];
    const locked = mockPgLifecycle({ activeBuildPid: 999, ddl: ddlLock });
    await expect(buildHalfvecChunkIndex(locked as never, { availableDiskBytes: 2 * 1024 ** 3 })).rejects.toThrow(/pid 999/);
    expect(ddlLock).toEqual([]);

    // Advisory lock held by another builder skips background upgrade cleanly and refuses manual build
    const ddlAdv: string[] = [];
    const advBusy = mockPgLifecycle({
      advisoryLockAcquired: false,
      ddl: ddlAdv,
      indexes: [{ name: 'idx_chunks_embedding', valid: true, ready: true, bytes: 200_000_000, def: 'CREATE INDEX idx_chunks_embedding ON public.content_chunks USING hnsw (embedding vector_cosine_ops)' }],
    });
    const skippedAdv = await advancePendingHalfvecIndexBuild(advBusy as never, { availableDiskBytes: 2 * 1024 ** 3 });
    expect(skippedAdv.status).toBe('skipped');
    expect(skippedAdv.reason).toBe('build_lock_held');
    expect(ddlAdv).toEqual([]);
    await expect(buildHalfvecChunkIndex(advBusy as never, { availableDiskBytes: 2 * 1024 ** 3 })).rejects.toThrow(new RegExp(String(HALFVEC_BUILD_ADVISORY_LOCK_KEY)));
    expect(ddlAdv).toEqual([]);

    const ddlPartial: string[] = [];
    const partial = mockPgLifecycle({
      ddl: ddlPartial,
      indexes: [{
        name: HALFVEC_CHUNK_INDEX_NAME, valid: true, ready: true, bytes: 1000,
        def: "CREATE INDEX idx_chunks_embedding_halfvec ON public.content_chunks USING hnsw (((embedding)::halfvec(1024)) halfvec_cosine_ops) WHERE (chunk_source = 'compiled_truth')",
      }],
    });
    await expect(buildHalfvecChunkIndex(partial as never, { availableDiskBytes: 2 * 1024 ** 3 })).rejects.toThrow(/partial index/);
    expect(ddlPartial).toEqual([]);

    const ddl3072: string[] = [];
    const cfg3072 = new Map<string, string>();
    const pg3072 = mockPgLifecycle({
      colDims: 3072,
      ddl: ddl3072,
      configMap: cfg3072,
      indexes: [{
        name: HALFVEC_CHUNK_INDEX_NAME, valid: true, ready: true, bytes: 1000,
        def: 'CREATE INDEX idx_chunks_embedding_halfvec ON public.content_chunks USING hnsw (((embedding)::halfvec(3072)) halfvec_cosine_ops)',
      }],
    });
    await expect(dropHalfvecChunkIndex(pg3072 as never, { restoreFp32Index: true })).rejects.toThrow(/2000-dimension/);
    expect(ddl3072).toEqual([]);
    expect(cfg3072.size).toBe(0);
  });

  test('rollback persists explicit opt-out BEFORE running DROP INDEX CONCURRENTLY so background builder never re-creates it', async () => {
    const order: string[] = [];
    const cfgMap = new Map<string, string>();
    const reservedOpts: Array<Record<string, unknown> | undefined> = [];
    const eng = mockPgLifecycle({
      configMap: cfgMap,
      configEventOrder: order,
      reservedOpts,
      indexes: [{
        name: HALFVEC_CHUNK_INDEX_NAME, valid: true, ready: true, bytes: 1000,
        def: 'CREATE INDEX idx_chunks_embedding_halfvec ON public.content_chunks USING hnsw (((embedding)::halfvec(1024)) halfvec_cosine_ops)',
      }],
    });
    const res = await dropHalfvecChunkIndex(eng as never);
    expect(res.dropped_halfvec_index).toBe(true);
    expect(res.persisted_opt_out).toBe(true);
    expect(reservedOpts).toEqual([{ selfContained: true }]);
    expect(cfgMap.get(VECTOR_HALFVEC_INDEX_KEY)).toBe('false');
    expect(cfgMap.get(VECTOR_HALFVEC_STATE_KEY)).toBe('opted_out');
    const optOutIdx = order.findIndex(e => e === `setConfig:${VECTOR_HALFVEC_INDEX_KEY}=false`);
    const dropIdx = order.findIndex(e => e.startsWith('ddl:DROP INDEX CONCURRENTLY'));
    expect(optOutIdx).toBeGreaterThanOrEqual(0);
    expect(dropIdx).toBeGreaterThan(optOutIdx);

    // Subsequent background builder sees persisted opt-out and does nothing
    const afterDrop = await advancePendingHalfvecIndexBuild(eng as never, { availableDiskBytes: 10 * 1024 ** 3 });
    expect(afterDrop).toEqual({ status: 'skipped', reason: 'opted_out' });
  });

  test('stripCanonicalChunkEmbeddingIndexIfHalfvecOnly strips fp32 index on halfvec-only brains even when halfvec is transiently INVALID', async () => {
    const schema = 'CREATE INDEX IF NOT EXISTS idx_chunks_embedding ON content_chunks USING hnsw (embedding vector_cosine_ops);';
    const hvValid = await stripCanonicalChunkEmbeddingIndexIfHalfvecOnly(
      async <T>() => [{ col_type: 'vector', col_dims: 1024, has_fp32: false, has_rows: true, upgrade_state: 'ready', indexdef: 'CREATE INDEX idx_chunks_embedding_halfvec ON public.content_chunks USING hnsw (((embedding)::halfvec(1024)) halfvec_cosine_ops)' } as T],
      schema,
    );
    expect(hvValid).not.toContain('CREATE INDEX');

    // Eng Outside F3: transiently INVALID halfvec index (interrupted rebuild) or post-zombie-sweep retry state STILL strips blocking fp32 CREATE INDEX
    const hvRetryAfterSweep = await stripCanonicalChunkEmbeddingIndexIfHalfvecOnly(
      async <T>() => [{ col_type: 'vector', col_dims: 1024, has_fp32: false, has_rows: true, upgrade_state: 'retry:1', indexdef: null } as T],
      schema,
    );
    expect(hvRetryAfterSweep).not.toContain('CREATE INDEX');

    const callableConn = Object.assign(
      () => { throw new Error('must call .unsafe(), not tagged-template function'); },
      {
        unsafe: async () => [{ col_type: 'vector', col_dims: 1024, has_fp32: false, has_rows: true, upgrade_state: 'ready', indexdef: 'CREATE INDEX idx_chunks_embedding_halfvec ON public.content_chunks USING hnsw (((embedding)::halfvec(1024)) halfvec_cosine_ops)' }],
      },
    );
    expect(await stripCanonicalChunkEmbeddingIndexIfHalfvecOnly(callableConn, schema)).not.toContain('CREATE INDEX');

    const dual = await stripCanonicalChunkEmbeddingIndexIfHalfvecOnly(
      async <T>() => [{ col_type: 'vector', col_dims: 1024, has_fp32: true, has_rows: true, upgrade_state: 'ready', indexdef: 'CREATE INDEX idx_chunks_embedding_halfvec ON public.content_chunks USING hnsw (((embedding)::halfvec(1024)) halfvec_cosine_ops)' } as T],
      schema,
    );
    expect(dual).toBe(schema);
  });

  test('fail-closed disk headroom (unknown, insufficient, auto size cap) and /dev/shm DSM headroom guards prevent DDL', async () => {
    const ddl: string[] = [];
    const cfgMap = new Map<string, string>();
    const eng = mockPgLifecycle({
      ddl,
      configMap: cfgMap,
      mwmBytes: 3 * 1024 ** 3, // 3 GiB maintenance_work_mem (GBRA-1876 incident)
      maxParallelWorkers: 2,
      indexes: [{ name: 'idx_chunks_embedding', valid: true, ready: true, bytes: 300 * 1024 * 1024, def: 'CREATE INDEX idx_chunks_embedding ON public.content_chunks USING hnsw (embedding vector_cosine_ops)' }],
    });

    // 1) Unknown free disk on remote/container host FAILS CLOSED (zero DDL)
    const unknownDisk = await checkHalfvecDiskHeadroom(eng as never, { embedded_chunks_estimate: 50_000, estimated_halfvec_bytes: 100 * 1024 * 1024 });
    expect(unknownDisk.ok).toBe(false);
    expect(unknownDisk.reason).toBe('disk_headroom_unverified');
    const upgUnknown = await advancePendingHalfvecIndexBuild(eng as never);
    expect(upgUnknown.status).toBe('deferred_disk');
    expect(upgUnknown.reason).toBe('disk_headroom_unverified');
    expect(ddl).toEqual([]);

    // 2) Absolute auto-build size cap (16 GiB) FAILS CLOSED
    const overCap = await checkHalfvecDiskHeadroom(
      eng as never,
      { embedded_chunks_estimate: 5_000_000, estimated_halfvec_bytes: HALFVEC_AUTO_MAX_INDEX_BYTES + 1024 },
      { availableDiskBytes: 100 * 1024 ** 3, maxAutoIndexBytes: HALFVEC_AUTO_MAX_INDEX_BYTES },
    );
    expect(overCap.ok).toBe(false);
    expect(overCap.reason).toBe('exceeds_auto_size_cap');

    // 3) Insufficient disk headroom refuses both manual and background build
    let diskErr: unknown;
    try { await buildHalfvecChunkIndex(eng as never, { availableDiskBytes: 10 * 1024 * 1024 }); } catch (e) { diskErr = e; }
    expect(diskErr).toBeInstanceOf(OperationError);
    expect((diskErr as OperationError).canonicalCode).toBe('vector_halfvec_insufficient_disk');
    expect(ddl).toEqual([]);

    // 4) maintenance_work_mem (3 GiB) >= /dev/shm (2 GiB) FAILS CLOSED with vector_halfvec_insufficient_shm
    const dsmCheck = await checkHalfvecDsmHeadroom(
      eng as never,
      { embedded_chunks_estimate: 50_000, maintenance_work_mem_bytes: 3 * 1024 ** 3, max_parallel_maintenance_workers: 2 },
      { shmAvailableBytes: 2 * 1024 ** 3 },
    );
    expect(dsmCheck.ok).toBe(false);
    expect(dsmCheck.reason).toBe('maintenance_work_mem_exceeds_shm');

    let shmErr: unknown;
    try {
      await buildHalfvecChunkIndex(eng as never, { availableDiskBytes: 10 * 1024 ** 3, shmAvailableBytes: 2 * 1024 ** 3 });
    } catch (e) { shmErr = e; }
    expect(shmErr).toBeInstanceOf(OperationError);
    expect((shmErr as OperationError).canonicalCode).toBe('vector_halfvec_insufficient_shm');
    expect(ddl).toEqual([]);

    const upgDsm = await advancePendingHalfvecIndexBuild(eng as never, { availableDiskBytes: 10 * 1024 ** 3, shmAvailableBytes: 2 * 1024 ** 3 });
    expect(upgDsm.status).toBe('deferred_dsm');
    expect(cfgMap.get(VECTOR_HALFVEC_STATE_KEY)).toBe('deferred_dsm');
    expect(ddl).toEqual([]);

    // 5) Remote parallel build with unverified /dev/shm and maintenance_work_mem >= 64 MiB fails closed
    const remoteDsm = await checkHalfvecDsmHeadroom(eng as never, { embedded_chunks_estimate: 50_000, maintenance_work_mem_bytes: 128 * 1024 * 1024, max_parallel_maintenance_workers: 2 });
    expect(remoteDsm.ok).toBe(false);
    expect(remoteDsm.reason).toBe('dsm_shm_unverified');

    // 6) Bounded retry stops cleanly at HALFVEC_BUILD_MAX_ATTEMPTS (3)
    expect(parseHalfvecRetryAttempts('retry:2')).toBe(2);
    expect(parseHalfvecRetryAttempts('failed_exhausted')).toBe(HALFVEC_BUILD_MAX_ATTEMPTS);
    cfgMap.set(VECTOR_HALFVEC_STATE_KEY, 'failed_exhausted');
    const exhausted = await advancePendingHalfvecIndexBuild(eng as never, { availableDiskBytes: 10 * 1024 ** 3, shmAvailableBytes: 8 * 1024 ** 3 });
    expect(exhausted.status).toBe('skipped');
    expect(exhausted.reason).toBe('retry_exhausted');
    expect(ddl).toEqual([]);

    // 7) Opt-out and pgvector 0.6.2 skip background upgrade & v359 cleanly with zero DDL
    cfgMap.clear();
    expect(await advancePendingHalfvecIndexBuild(eng as never, { env: { [VECTOR_HALFVEC_INDEX_ENV]: '0' } })).toEqual({ status: 'skipped', reason: 'opted_out' });
    await applyHalfvecChunkIndexMigration(eng as never, { env: { [VECTOR_HALFVEC_INDEX_ENV]: '0' } });
    const pg062 = mockPgLifecycle({ extversion: '0.6.2', hasHalfvecType: false, ddl });
    expect((await advancePendingHalfvecIndexBuild(pg062 as never)).reason).toBe('extension_unsupported');
    await applyHalfvecChunkIndexMigration(pg062 as never);
    expect(ddl).toEqual([]);
  });

  test('partitionDependentChunkAnnIndexes preserves halfvec-only, 3072d, and PGLite semantics', () => {
    const hv = { name: HALFVEC_CHUNK_INDEX_NAME, def: 'CREATE INDEX idx_chunks_embedding_halfvec ON public.content_chunks USING hnsw (((embedding)::halfvec(1024)) halfvec_cosine_ops)' };
    const fp = { name: 'idx_chunks_embedding', def: 'CREATE INDEX idx_chunks_embedding ON public.content_chunks USING hnsw (embedding vector_cosine_ops)' };

    expect(partitionDependentChunkAnnIndexes('postgres', 1024, [hv], ['content_chunks']).deferred.map(d => d.name)).toEqual([HALFVEC_CHUNK_INDEX_NAME]);
    expect(partitionDependentChunkAnnIndexes('postgres', 1024, [fp, hv], ['content_chunks']).deferred.map(d => d.name)).toEqual(['idx_chunks_embedding', HALFVEC_CHUNK_INDEX_NAME]);
    expect(partitionDependentChunkAnnIndexes('postgres', 3072, [fp, hv], ['content_chunks']).deferred).toMatchObject([{ name: HALFVEC_CHUNK_INDEX_NAME, dims: 3072, recipe: 'chunks_embedding_halfvec' }]);
    expect(partitionDependentChunkAnnIndexes('pglite', 1024, [hv], ['content_chunks']).deferred.map(d => d.name)).toEqual(['idx_chunks_embedding']);
  });

  test('doctor vectorPlanCheck on 3072d column checks pgvector >= 0.7.0, recommends halfvec build, and WAVE_CHECKS counts all halfvec warns', async () => {
    const makeFakePg = (dims: number, hvState: string | null, extversion: string | null = '0.8.0') => ({
      kind: 'postgres' as const,
      getConfig: async (k: string) => (k === VECTOR_HALFVEC_STATE_KEY ? hvState : null),
      readChunkVectorColumn: async () => ({ type: 'vector', dims }),
      executeRaw: async <T = unknown>(sql: string): Promise<T[]> => {
        if (sql.includes('pg_extension')) return extversion ? [{ extversion } as T] : [];
        if (sql.includes('atttypmod')) return [{ dims } as T];
        if (sql.includes('pg_stats')) return [{ reltuples: 25000, null_frac: 0 } as T];
        if (sql.includes('indisvalid')) return [] as T[];
        if (sql.includes('embedded_text_hash')) return [{ sampled: 100, stale: 0 } as T];
        return [];
      },
      explainVectorSearch: async () => ({ Plan: { 'Node Type': 'Seq Scan', 'Relation Name': 'content_chunks' } }),
    });

    const check3072 = await vectorPlanCheck(makeFakePg(3072, null, '0.8.0') as never, { column: col3072, env: {} });
    expect(check3072.status).toBe('warn');
    expect(check3072.message).toContain('gbrain embeddings halfvec build');
    expect(check3072.message).not.toContain('vector_cosine_ops');

    // pgvector < 0.7.0 cannot build halfvec on 3072d -> skips cleanly as not_indexed
    const check3072OldPgv = await vectorPlanCheck(makeFakePg(3072, null, '0.6.2') as never, { column: col3072, env: {} });
    expect(check3072OldPgv.status).toBe('ok');
    expect((check3072OldPgv.details as Record<string, unknown>)?.outcome).toBe('skipped');
    expect((check3072OldPgv.details as Record<string, unknown>)?.reason).toBe('not_indexed');

    const checkDsm = await vectorPlanCheck(makeFakePg(1024, 'deferred_dsm') as never, { column: col1024, env: {} });
    expect(checkDsm.status).toBe('warn');
    expect((checkDsm.details as Record<string, unknown>)?.outcome).toBe('halfvec_deferred_dsm');

    const checkExhausted = await vectorPlanCheck(makeFakePg(1024, 'failed_exhausted') as never, { column: col1024, env: {} });
    expect(checkExhausted.status).toBe('warn');
    expect((checkExhausted.details as Record<string, unknown>)?.outcome).toBe('halfvec_retry_exhausted');

    const waveEntry = WAVE_CHECKS.find(w => w.id === 'vector_plan');
    expect(waveEntry).toBeDefined();
    for (const outcome of ['halfvec_deferred_disk', 'halfvec_deferred_dsm', 'halfvec_retry_exhausted', 'halfvec_fallback', 'index_unused', 'legacy_guard']) {
      expect(waveEntry!.count({ outcome })).toBe(1);
    }
    expect(waveEntry!.count({ outcome: 'ok' })).toBe(0);
  });

  test('Pass 1 hardening: INVALID 0-byte stub never bypasses disk guard or 16 GiB cap; pool=1 never deadlocks; tx-pooler/macOS/42501/DDL-conn/opt-out all guarded', async () => {
    // 1) INVALID 0-byte halfvec stub must NOT collapse estimated_halfvec_bytes to 0 (uses fp32 / 2 measured ratio)
    const sixtyGib = 60 * 1024 ** 3;
    const invalidStubPg = mockPgLifecycle({
      rowEst: 8_000_000,
      tableBytes: 40 * 1024 ** 3,
      indexes: [
        { name: 'idx_chunks_embedding', valid: true, ready: true, bytes: sixtyGib, def: 'CREATE INDEX idx_chunks_embedding ON public.content_chunks USING hnsw (embedding vector_cosine_ops)' },
        { name: HALFVEC_CHUNK_INDEX_NAME, valid: false, ready: true, bytes: 0, def: 'CREATE INDEX idx_chunks_embedding_halfvec ON public.content_chunks USING hnsw (((embedding)::halfvec(1024)) halfvec_cosine_ops)' },
      ],
    });
    const stubStatus = await inspectHalfvecChunkIndexState(invalidStubPg as never);
    expect(stubStatus.estimated_halfvec_bytes).toBe(Math.ceil(sixtyGib / 2));
    expect(stubStatus.estimated_peak_temp_bytes).toBe(sixtyGib + Math.ceil(sixtyGib / 2));
    const stubCap = await checkHalfvecDiskHeadroom(invalidStubPg as never, stubStatus, { maxAutoIndexBytes: HALFVEC_AUTO_MAX_INDEX_BYTES, availableDiskBytes: 200 * 1024 ** 3 });
    expect(stubCap.ok).toBe(false);
    expect(stubCap.reason).toBe('exceeds_auto_size_cap');

    // 2) GBRAIN_POOL_SIZE=1 self-deadlock proof: pool queries THROW while reserved conn is held
    let reservedHeld = false;
    let idxBuilt = false;
    const cfgMap = new Map<string, string>();
    const singleConnPool = {
      kind: 'postgres' as const,
      getConfig: async (k: string) => {
        if (reservedHeld) throw new Error('DEADLOCK: pool.getConfig called while sole connection reserved');
        return cfgMap.get(k) ?? null;
      },
      setConfig: async (k: string, v: string) => {
        if (reservedHeld) throw new Error('DEADLOCK: pool.setConfig called while sole connection reserved');
        cfgMap.set(k, v);
      },
      executeRaw: async <T = unknown>(sql: string, params?: unknown[]): Promise<T[]> => {
        if (reservedHeld) throw new Error(`DEADLOCK: pool.executeRaw called while sole connection reserved: ${sql}`);
        return runSql(sql, params) as T[];
      },
      withReservedConnection: async <T>(fn: (c: { executeRaw: <R = unknown>(s: string, params?: unknown[]) => Promise<R[]> }) => Promise<T>) => {
        reservedHeld = true;
        try {
          return await fn({ executeRaw: async <R = unknown>(s: string, params?: unknown[]) => runSql(s, params) as R[] });
        } finally {
          reservedHeld = false;
        }
      },
    };
    const runSql = (sql: string, params?: unknown[]): unknown[] => {
      if (sql.includes('pg_try_advisory_lock')) return [{ locked: true }];
      if (sql.includes('pg_advisory_unlock')) return [{ pg_advisory_unlock: true }];
      if (sql.trim().startsWith('SELECT value FROM config')) { const v = cfgMap.get(String(params?.[0] ?? '')); return v !== undefined ? [{ value: v }] : []; }
      if (sql.includes('INSERT INTO config')) { cfgMap.set(String(params?.[0] ?? ''), String(params?.[1] ?? '')); return []; }
      if (sql.includes('CREATE INDEX CONCURRENTLY')) { idxBuilt = true; return []; }
      if (sql.includes('DROP INDEX CONCURRENTLY')) { idxBuilt = false; return []; }
      if (sql.includes('has_halfvec_type')) {
        return [{ extversion: '0.8.7', has_halfvec_type: true, col_type: 'vector', col_dims: 1024, row_est: 50_000, has_rows: true, table_bytes: 200_000_000, shared_buffers_bytes: 128 * 1024 * 1024, maintenance_work_mem_bytes: 64 * 1024 * 1024, max_parallel_maintenance_workers: 0, upgrade_state: cfgMap.get(VECTOR_HALFVEC_STATE_KEY) ?? null }];
      }
      if (sql.includes('pg_relation_size(')) {
        return [
          { name: 'idx_chunks_embedding', valid: true, ready: true, bytes: 200_000_000, def: 'CREATE INDEX idx_chunks_embedding ON public.content_chunks USING hnsw (embedding vector_cosine_ops)' },
          ...(idxBuilt ? [{ name: HALFVEC_CHUNK_INDEX_NAME, valid: true, ready: true, bytes: 70_000_000, def: 'CREATE INDEX idx_chunks_embedding_halfvec ON public.content_chunks USING hnsw (((embedding)::halfvec(1024)) halfvec_cosine_ops)' }] : []),
        ];
      }
      if (sql.includes('i.indisvalid AS valid')) return idxBuilt ? [{ valid: true }] : [];
      if (sql.includes('AS mwm')) return [{ mwm: 64 * 1024 * 1024, workers: 0, dsm_type: 'posix', server_addr: '127.0.0.1' }];
      return [];
    };
    const singleUpg = await advancePendingHalfvecIndexBuild(singleConnPool as never, { availableDiskBytes: 2 * 1024 ** 3 });
    expect(singleUpg.status).toBe('ready');
    expect(singleUpg.built).toBe(true);
    const singleDrop = await dropHalfvecChunkIndex(singleConnPool as never);
    expect(singleDrop.dropped_halfvec_index).toBe(true);
    expect(singleDrop.persisted_opt_out).toBe(true);

    // 3) Transaction-mode pooler (prepare === false, no direct route) fails closed with zero session lock/SET
    const txPoolDdl: string[] = [];
    const txPoolEng = {
      ...mockPgLifecycle({
        ddl: txPoolDdl,
        indexes: [{ name: 'idx_chunks_embedding', valid: true, ready: true, bytes: 200_000_000, def: 'CREATE INDEX idx_chunks_embedding ON public.content_chunks USING hnsw (embedding vector_cosine_ops)' }],
      }),
      sql: { options: { prepare: false } },
    };
    const txSkipped = await advancePendingHalfvecIndexBuild(txPoolEng as never, { availableDiskBytes: 2 * 1024 ** 3 });
    expect(txSkipped.status).toBe('skipped');
    expect(txSkipped.reason).toBe('transaction_pooler_unsupported');
    expect(txPoolDdl).toEqual([]);

    // 4) checkHalfvecDsmHeadroom: 42501 on data_directory fails closed (even on darwin/linux loopback tunnels),
    //    verified local data_directory allows darwin non_posix_dsm, mwm < 64 MiB passes below_remote_shm_floor, null workers fails closed
    const nonSuperPg = {
      kind: 'postgres' as const,
      executeRaw: async (sql: string) => {
        if (sql.includes('data_directory')) throw Object.assign(new Error('permission denied to examine "data_directory"'), { code: '42501' });
        if (sql.includes('AS mwm')) return [{ mwm: 64 * 1024 * 1024, workers: 2, dsm_type: 'posix', server_addr: '127.0.0.1' }];
        return [];
      },
    };
    const nonSuperDarwinClosed = await checkHalfvecDsmHeadroom(nonSuperPg as never, { embedded_chunks_estimate: 50_000 }, { platform: 'darwin' });
    expect(nonSuperDarwinClosed.ok).toBe(false);
    expect(nonSuperDarwinClosed.source).toBe('unverified');
    expect(nonSuperDarwinClosed.reason).toBe('dsm_shm_unverified');
    const nonSuperLinuxClosed = await checkHalfvecDsmHeadroom(nonSuperPg as never, { embedded_chunks_estimate: 50_000 }, { platform: 'linux' });
    expect(nonSuperLinuxClosed.ok).toBe(false);
    expect(nonSuperLinuxClosed.source).toBe('unverified');
    expect(nonSuperLinuxClosed.reason).toBe('dsm_shm_unverified');
    const nonSuperSmallMwm = await checkHalfvecDsmHeadroom(nonSuperPg as never, { embedded_chunks_estimate: 50_000 }, { platform: 'linux', maintenanceWorkMemBytes: 32 * 1024 * 1024 });
    expect(nonSuperSmallMwm.ok).toBe(true);
    expect(nonSuperSmallMwm.source).toBe('below_remote_shm_floor');
    const localVerifiedMacPg = {
      kind: 'postgres' as const,
      executeRaw: async (sql: string) => {
        if (sql.includes('data_directory')) return [{ data_directory: '/tmp' }];
        if (sql.includes('AS mwm')) return [{ mwm: 64 * 1024 * 1024, workers: 2, dsm_type: 'posix', server_addr: '127.0.0.1' }];
        return [];
      },
    };
    const macOk = await checkHalfvecDsmHeadroom(localVerifiedMacPg as never, { embedded_chunks_estimate: 50_000 }, { platform: 'darwin' });
    expect(macOk.ok).toBe(true);
    expect(macOk.source).toBe('non_posix_dsm');
    const serialOk = await checkHalfvecDsmHeadroom(nonSuperPg as never, { embedded_chunks_estimate: 50_000 }, { maxParallelMaintenanceWorkers: 0, shmAvailableBytes: 1024 });
    expect(serialOk.ok).toBe(true);
    expect(serialOk.source).toBe('serial_build');
    const nullWorkersFailClosed = await checkHalfvecDsmHeadroom({ kind: 'postgres' as const, executeRaw: async () => [] } as never, { embedded_chunks_estimate: 50_000 });
    expect(nullWorkersFailClosed.ok).toBe(false);
    expect(nullWorkersFailClosed.reason).toBe('dsm_shm_unverified');

    // Dual-pool DDL connection has 256MB mwm while read pool has 32MB; /dev/shm = 128MB must defer on DDL conn
    const dualDdlSql: string[] = [];
    const dualBase = mockPgLifecycle({
      mwmBytes: 32 * 1024 * 1024,
      maxParallelWorkers: 2,
      ddl: dualDdlSql,
      indexes: [{ name: 'idx_chunks_embedding', valid: true, ready: true, bytes: 200_000_000, def: 'CREATE INDEX idx_chunks_embedding ON public.content_chunks USING hnsw (embedding vector_cosine_ops)' }],
    });
    const dualPg = {
      ...dualBase,
      withReservedConnection: async <T>(fn: (c: { executeRaw: (s: string, params?: unknown[]) => Promise<unknown[]> }) => Promise<T>) => fn({
        executeRaw: async (s: string, params?: unknown[]) => {
          if (s.includes('pg_try_advisory_lock')) return [{ locked: true }];
          if (s.includes('pg_advisory_unlock')) return [{ pg_advisory_unlock: true }];
          if (s.includes('AS mwm')) return [{ mwm: 256 * 1024 * 1024, workers: 2, dsm_type: 'posix', server_addr: '127.0.0.1' }];
          if (s.includes('CREATE INDEX') || s.includes('DROP INDEX')) { dualDdlSql.push(s); return []; }
          return dualBase.executeRaw(s, params);
        },
      }),
    };
    const dualRes = await advancePendingHalfvecIndexBuild(dualPg as never, { availableDiskBytes: 2 * 1024 ** 3, shmAvailableBytes: 128 * 1024 * 1024 });
    expect(dualRes.status).toBe('deferred_dsm');
    expect(dualDdlSql).toEqual([]);

    // 5) --disk-limit-mb fails closed when pg_database_size errors or returns null
    const errDbSizePg = { kind: 'postgres' as const, executeRaw: async () => { throw new Error('restricted'); } };
    const limFail = await checkHalfvecDiskHeadroom(errDbSizePg as never, { embedded_chunks_estimate: 50_000, estimated_halfvec_bytes: 100_000_000 }, { diskLimitBytes: 10 * 1024 ** 3 });
    expect(limFail.ok).toBe(false);
    expect(limFail.reason).toBe('disk_headroom_unverified');

    // 6) buildHalfvecChunkIndex --drop-fp32-index refuses env opt-out and re-enables DB opt-out before dropping fp32
    const envOptOutDdl: string[] = [];
    const envOptOutEng = mockPgLifecycle({ ddl: envOptOutDdl });
    await expect(buildHalfvecChunkIndex(envOptOutEng as never, { dropFp32Index: true, env: { [VECTOR_HALFVEC_INDEX_ENV]: '0' }, availableDiskBytes: 2 * 1024 ** 3 })).rejects.toThrow(/Refusing --drop-fp32-index/);
    expect(envOptOutDdl).toEqual([]);

    // 7) Retry attempts are NOT reset by deferred_disk, and aborted signal skips cleanly
    const retryMap = new Map<string, string>([[VECTOR_HALFVEC_STATE_KEY, 'retry:2']]);
    const retryPg = mockPgLifecycle({
      configMap: retryMap,
      indexes: [{ name: 'idx_chunks_embedding', valid: true, ready: true, bytes: 200_000_000, def: 'CREATE INDEX idx_chunks_embedding ON public.content_chunks USING hnsw (embedding vector_cosine_ops)' }],
    });
    const defWithRetry = await advancePendingHalfvecIndexBuild(retryPg as never, { availableDiskBytes: 1024 });
    expect(defWithRetry.status).toBe('deferred_disk');
    expect(retryMap.get(VECTOR_HALFVEC_STATE_KEY)).toBe('retry:2');
    const ac = new AbortController();
    ac.abort();
    const abortedRes = await advancePendingHalfvecIndexBuild(retryPg as never, { signal: ac.signal, availableDiskBytes: 2 * 1024 ** 3 });
    expect(abortedRes.status).toBe('skipped');
    expect(abortedRes.reason).toBe('aborted');
  });

  test('Pass 2 fixes (B1, B2, B3, guards, COO Proof b): prototype sql preserved, dedicated DDL client fail-closed, file-vs-DB opt-out split, migration deferrals, & inTransaction opt-out', async () => {
    // B1: makeConnBackedEngine uses Object.create(root) so prototype getter sql (like PostgresEngine) survives
    class ProtoPgEngine {
      kind = 'postgres' as const;
      private _sql = { options: { host: 'db.remote.example.com' } };
      get sql() { return this._sql; }
      async withReservedConnection<T>(fn: (c: { executeRaw: <R = unknown>(s: string) => Promise<R[]> }) => Promise<T>) {
        return fn({ executeRaw: async () => [] });
      }
      async executeRaw<T = unknown>() { return [] as T[]; }
    }
    const protoEng = new ProtoPgEngine();
    const wrapped = makeConnBackedEngine(protoEng as never, {
      executeRaw: async <T = unknown>(sql: string): Promise<T[]> => {
        if (sql.includes('data_directory')) return [{ data_directory: '/tmp', server_addr: '127.0.0.1' } as T];
        return [];
      },
    });
    expect(isClientTargetLocal(protoEng)).toBe(false);
    expect(isClientTargetLocal(wrapped)).toBe(false);
    const wrappedDisk = await checkHalfvecDiskHeadroom(wrapped, { embedded_chunks_estimate: 50_000, estimated_halfvec_bytes: 50_000_000 });
    expect(wrappedDisk.ok).toBe(false);
    expect(wrappedDisk.source).toBe('unverified');
    // Positive local 127.0.0.1 control: identical mock payload succeeds via local statfs when client target is local
    const localWrapped = makeConnBackedEngine({
      kind: 'postgres' as const,
      sql: { options: { host: '127.0.0.1' } },
      executeRaw: async <T = unknown>() => [] as T[],
    } as never, {
      executeRaw: async <T = unknown>(sql: string): Promise<T[]> => {
        if (sql.includes('data_directory')) return [{ data_directory: '/tmp', server_addr: '127.0.0.1' } as T];
        return [];
      },
    });
    expect(isClientTargetLocal(localWrapped)).toBe(true);
    const localDisk = await checkHalfvecDiskHeadroom(localWrapped, { embedded_chunks_estimate: 50_000, estimated_halfvec_bytes: 50_000_000 });
    expect(localDisk.source).toBe('statfs');
    // Multi-host array and connectionManager.resolveDirectUrl() remote hosts fail closed too
    expect(isClientTargetLocal({ sql: { options: { host: ['127.0.0.1', 'db-replica.example.com'] } } })).toBe(false);
    expect(isClientTargetLocal({
      sql: { options: { host: '127.0.0.1' } },
      connectionManager: { resolveDirectUrl: () => 'postgres://db.remote.example.com:5432/gbrain' },
    })).toBe(false);

    // B2 + Option A: short_lived dual-pool routes through openDedicatedDdlClient({ skipStartupWorkMem: true }) and fails closed if null or prepare=false
    const dedicatedSqls: string[] = [];
    const dedicatedClientOpts: unknown[] = [];
    let dedicatedClosed = false;
    const shortLivedEng = {
      ...mockPgLifecycle({
        indexes: [{ name: 'idx_chunks_embedding', valid: true, ready: true, bytes: 200_000_000, def: 'CREATE INDEX idx_chunks_embedding ON public.content_chunks USING hnsw (embedding vector_cosine_ops)' }],
      }),
      sql: { options: { prepare: false } },
      withReservedConnection: async () => {
        throw new Error('must NOT call withReservedConnection when openDedicatedDdlClient exists');
      },
      connectionManager: {
        isDualPoolActive: () => true,
        hasDirectDdlRoute: () => true,
        openDedicatedDdlClient: async (opts?: { skipStartupWorkMem?: boolean }) => {
          dedicatedClientOpts.push(opts);
          return ({
          sql: {
            options: { prepare: true },
            reserve: async () => ({
              unsafe: async (s: string) => {
                dedicatedSqls.push(s);
                if (s.includes('pg_try_advisory_lock')) return [{ locked: true }];
                if (s.includes('pg_advisory_unlock')) return [{ pg_advisory_unlock: true }];
                return [];
              },
              release: () => {},
            }),
          },
          close: async () => { dedicatedClosed = true; },
        });
        },
      },
    };
    const lockRes = await withHalfvecBuildAdvisoryLock(shortLivedEng as never, async conn => {
      await conn.executeRaw('SELECT 1');
      return 'ok';
    });
    expect(lockRes).toEqual({ acquired: true, value: 'ok' });
    expect(dedicatedClosed).toBe(true);
    expect(dedicatedSqls.some(s => s.includes('pg_try_advisory_lock'))).toBe(true);

    // Kill-switched / tx-pooler openDedicatedDdlClient() -> null fails closed without touching withReservedConnection
    const nullDedicatedEng = {
      kind: 'postgres' as const,
      sql: { options: { prepare: false } },
      withReservedConnection: async () => { throw new Error('must not fall back to tx-pooler withReservedConnection'); },
      connectionManager: {
        isDualPoolActive: () => false,
        hasDirectDdlRoute: () => false,
        openDedicatedDdlClient: async () => null,
      },
    };
    const deniedLock = await withHalfvecBuildAdvisoryLock(nullDedicatedEng as never, async () => 'nope');
    expect(deniedLock).toEqual({ acquired: false, reason: 'transaction_pooler_unsupported' });

    // B3: DB-plane opt-out in MERGED_CONFIG_BY_ENGINE does NOT falsely block --drop-fp32-index,
    // while explicit file-plane opt-out in FILE_CONFIG_BY_ENGINE DOES refuse, and DB write error fails closed before drop
    const b3Map = new Map<string, string>([[VECTOR_HALFVEC_INDEX_KEY, 'false']]);
    const b3Ddl: string[] = [];
    const b3Eng = mockPgLifecycle({
      configMap: b3Map,
      ddl: b3Ddl,
      indexes: [
        { name: 'idx_chunks_embedding', valid: true, ready: true, bytes: 200_000_000, def: 'CREATE INDEX idx_chunks_embedding ON public.content_chunks USING hnsw (embedding vector_cosine_ops)' },
        { name: HALFVEC_CHUNK_INDEX_NAME, valid: true, ready: true, bytes: 100_000_000, def: 'CREATE INDEX idx_chunks_embedding_halfvec ON public.content_chunks USING hnsw (((embedding)::halfvec(1024)) halfvec_cosine_ops)' },
      ],
    });
    MERGED_CONFIG_BY_ENGINE.set(b3Eng, { engine: 'postgres', search: { vector_halfvec_index: false } } as GBrainConfig);
    FILE_CONFIG_BY_ENGINE.set(b3Eng, { engine: 'postgres' } as GBrainConfig);
    const reenabled = await buildHalfvecChunkIndex(b3Eng as never, { dropFp32Index: true, availableDiskBytes: 2 * 1024 ** 3 });
    expect(reenabled.dropped_fp32_index).toBe(true);
    expect(b3Map.get(VECTOR_HALFVEC_INDEX_KEY)).toBe('true');
    expect(MERGED_CONFIG_BY_ENGINE.get(b3Eng)?.search?.vector_halfvec_index).toBe(true);

    // File-plane opt-out DOES refuse --drop-fp32-index
    FILE_CONFIG_BY_ENGINE.set(b3Eng, { engine: 'postgres', search: { vector_halfvec_index: false } } as GBrainConfig);
    await expect(buildHalfvecChunkIndex(b3Eng as never, { dropFp32Index: true, availableDiskBytes: 2 * 1024 ** 3 })).rejects.toThrow(/config file/);

    // File-plane opt-out in FILE_CONFIG_BY_ENGINE stops v359/upgrade even before MERGED_CONFIG_BY_ENGINE is populated
    const preConnectEng = mockPgLifecycle({
      indexes: [{ name: 'idx_chunks_embedding', valid: true, ready: true, bytes: 200_000_000, def: 'CREATE INDEX idx_chunks_embedding ON public.content_chunks USING hnsw (embedding vector_cosine_ops)' }],
    });
    FILE_CONFIG_BY_ENGINE.set(preConnectEng, { engine: 'postgres', search: { vector_halfvec_index: false } } as GBrainConfig);
    const preConnectSkip = await advancePendingHalfvecIndexBuild(preConnectEng as never, { availableDiskBytes: 2 * 1024 ** 3 });
    expect(preConnectSkip).toEqual({ status: 'skipped', reason: 'opted_out' });

    // Real DB error (non-42P01) reading search.vector_halfvec_index fails closed BEFORE dropping fp32
    const errDropDdl: string[] = [];
    const errDropBase = mockPgLifecycle({
      ddl: errDropDdl,
      indexes: [
        { name: 'idx_chunks_embedding', valid: true, ready: true, bytes: 200_000_000, def: 'CREATE INDEX idx_chunks_embedding ON public.content_chunks USING hnsw (embedding vector_cosine_ops)' },
        { name: HALFVEC_CHUNK_INDEX_NAME, valid: true, ready: true, bytes: 100_000_000, def: 'CREATE INDEX idx_chunks_embedding_halfvec ON public.content_chunks USING hnsw (((embedding)::halfvec(1024)) halfvec_cosine_ops)' },
      ],
    });
    const errDropEng = {
      ...errDropBase,
      withReservedConnection: async <T>(fn: (c: { executeRaw: (s: string, params?: unknown[]) => Promise<unknown[]> }) => Promise<T>) => fn({
        executeRaw: async (s: string, params?: unknown[]) => {
          if (s.trim().startsWith('SELECT value FROM config')) throw Object.assign(new Error('permission denied for table config'), { code: '42501' });
          if (s.includes('pg_try_advisory_lock')) return [{ locked: true }];
          if (s.includes('pg_advisory_unlock')) return [{ pg_advisory_unlock: true }];
          if (s.includes('DROP INDEX')) { errDropDdl.push(s); return []; }
          return errDropBase.executeRaw(s, params);
        },
      }),
    };
    await expect(buildHalfvecChunkIndex(errDropEng as never, { dropFp32Index: true, availableDiskBytes: 2 * 1024 ** 3 })).rejects.toThrow(/Refusing to drop idx_chunks_embedding/);
    expect(errDropDdl).toEqual([]);

    // Guard #1: dropHalfvecChunkIndex --restore-fp32-index fails closed when custom invalid fp32 index has restricted pg_stat_activity
    const restFp32Ddl: string[] = [];
    const restFp32Base = mockPgLifecycle({
      ddl: restFp32Ddl,
      indexes: [
        { name: 'idx_custom_fp32', valid: false, ready: true, bytes: 0, def: 'CREATE INDEX idx_custom_fp32 ON public.content_chunks USING hnsw (embedding vector_cosine_ops)' },
        { name: HALFVEC_CHUNK_INDEX_NAME, valid: true, ready: true, bytes: 100_000_000, def: 'CREATE INDEX idx_chunks_embedding_halfvec ON public.content_chunks USING hnsw (((embedding)::halfvec(1024)) halfvec_cosine_ops)' },
      ],
    });
    const restFp32Eng = {
      ...restFp32Base,
      executeRaw: async <T = unknown>(s: string, params?: unknown[]): Promise<T[]> => {
        if (s.includes('pg_stat_activity')) return [{ pid: 901, query: '<insufficient privilege>', application_name: null, state: null } as T];
        if (s.includes('pg_stat_progress_create_index')) return [{ pid: 901, command: 'CREATE INDEX CONCURRENTLY', index_relid: null } as T];
        return restFp32Base.executeRaw<T>(s, params);
      },
      withReservedConnection: async <T>(fn: (c: { executeRaw: (s: string, params?: unknown[]) => Promise<unknown[]> }) => Promise<T>) => fn({
        executeRaw: async (s: string, params?: unknown[]) => {
          if (s.includes('pg_try_advisory_lock')) return [{ locked: true }];
          if (s.includes('pg_advisory_unlock')) return [{ pg_advisory_unlock: true }];
          if (s.includes('pg_stat_activity')) return [{ pid: 901, query: '<insufficient privilege>', application_name: null, state: null }];
          if (s.includes('pg_stat_progress_create_index')) return [{ pid: 901, command: 'CREATE INDEX CONCURRENTLY', index_relid: null }];
          if (s.includes('DROP INDEX') || s.includes('CREATE INDEX')) { restFp32Ddl.push(s); return []; }
          return restFp32Base.executeRaw(s, params);
        },
      }),
    };
    await expect(dropHalfvecChunkIndex(restFp32Eng as never, { restoreFp32Index: true })).rejects.toThrow(/idx_custom_fp32.*restricted/);
    expect(restFp32Ddl).toEqual([]);

    // readDbHalfvecConfig catch fails closed on DB read error so explicit opt-out is never bypassed
    const errCfgEng = {
      kind: 'postgres' as const,
      executeRaw: async (sql: string) => {
        if (sql.includes('FROM config')) throw new Error('temporary config table read failure');
        if (sql.includes('pg_extension')) return [{ extversion: '0.8.0', has_halfvec_type: true, col_type: 'vector', col_dims: 1024, indexdef: 'CREATE INDEX idx_chunks_embedding_halfvec ON public.content_chunks USING hnsw (((embedding)::halfvec(1024)) halfvec_cosine_ops)' }];
        return [];
      },
    };
    expect(await resolvePostgresHalfvecStage1(errCfgEng as never, {}, { env: {} })).toBeUndefined();

    // Guard #4b: resolvePostgresHalfvecStage1 inside inTransaction respects cached DB opt-out (never bypasses)
    const txOptOutEng = {
      kind: 'postgres' as const,
      getConfig: async (k: string) => (k === VECTOR_HALFVEC_INDEX_KEY ? 'false' : null),
      executeRaw: async (sql: string) => {
        if (sql.includes('FROM config')) return [{ value: 'false' }];
        if (sql.includes('pg_extension')) return [{ extversion: '0.8.0', has_halfvec_type: true, col_type: 'vector', col_dims: 1024, indexdef: 'CREATE INDEX idx_chunks_embedding_halfvec ON public.content_chunks USING hnsw (((embedding)::halfvec(1024)) halfvec_cosine_ops)' }];
        return [];
      },
    };
    // Warm catalog via explicit vectorHalfvecIndex: true, then read DB opt-out, then verify inTransaction fails closed
    expect(await resolvePostgresHalfvecStage1(txOptOutEng as never, { vectorHalfvecIndex: true })).toEqual({ dims: 1024 });
    expect(await resolvePostgresHalfvecStage1(txOptOutEng as never, {}, { env: {} })).toBeUndefined();
    expect(await resolvePostgresHalfvecStage1(txOptOutEng as never, {}, { env: {}, inTransaction: true })).toBeUndefined();

    // COO 260681099900981248 Proof (b): incompatible migrations defer automatic halfvec construction cleanly
    expect(EMBEDDING_MIGRATION_STATE_KEY).toBe(MIGRATION_STATE_KEY);
    expect(HALFVEC_AUTO_CACHE_SHARE).toBe(PREWARM_SHARED_BUFFERS_SHARE);
    const migDdl: string[] = [];
    const embMigMap = new Map<string, string>([[MIGRATION_STATE_KEY, JSON.stringify({ to_model: 'openai:text-embedding-3-large', to_dims: 3072 })]]);
    const embMigEng = mockPgLifecycle({
      configMap: embMigMap,
      ddl: migDdl,
      indexes: [{ name: 'idx_chunks_embedding', valid: true, ready: true, bytes: 200_000_000, def: 'CREATE INDEX idx_chunks_embedding ON public.content_chunks USING hnsw (embedding vector_cosine_ops)' }],
    });
    expect(await checkIncompatibleHalfvecMigrationInFlight(embMigEng as never)).toBe('embedding_migration_in_flight');
    expect(await advancePendingHalfvecIndexBuild(embMigEng as never, { availableDiskBytes: 2 * 1024 ** 3 })).toEqual({
      status: 'skipped',
      reason: 'embedding_migration_in_flight',
    });
    expect(migDdl).toEqual([]);

    const schemaLockBase = mockPgLifecycle({
      ddl: migDdl,
      indexes: [{ name: 'idx_chunks_embedding', valid: true, ready: true, bytes: 200_000_000, def: 'CREATE INDEX idx_chunks_embedding ON public.content_chunks USING hnsw (embedding vector_cosine_ops)' }],
    });
    const schemaLockEng = {
      ...schemaLockBase,
      executeRaw: async <T = unknown>(s: string, params?: unknown[]): Promise<T[]> => {
        if (s.includes('FROM pg_locks')) {
          expect(s).toContain('l.database = (SELECT oid FROM pg_database WHERE datname = current_database())');
          return [{ pid: 4242 } as T];
        }
        return schemaLockBase.executeRaw<T>(s, params);
      },
    };
    expect(await checkIncompatibleHalfvecMigrationInFlight(schemaLockEng as never)).toBe('schema_migration_in_flight');
    expect(await advancePendingHalfvecIndexBuild(schemaLockEng as never, { availableDiskBytes: 2 * 1024 ** 3 })).toEqual({
      status: 'skipped',
      reason: 'schema_migration_in_flight',
    });

    const chunkIdxBase = mockPgLifecycle({
      ddl: migDdl,
      indexes: [{ name: 'idx_chunks_embedding', valid: true, ready: true, bytes: 200_000_000, def: 'CREATE INDEX idx_chunks_embedding ON public.content_chunks USING hnsw (embedding vector_cosine_ops)' }],
    });
    const chunkIdxEng = {
      ...chunkIdxBase,
      executeRaw: async <T = unknown>(s: string, params?: unknown[]): Promise<T[]> => {
        if (s.includes('pg_stat_progress_create_index')) {
          expect(s).toContain('datname = current_database()');
          return [{ pid: 5151, relid: 12345 } as T];
        }
        return chunkIdxBase.executeRaw<T>(s, params);
      },
    };
    expect(await checkIncompatibleHalfvecMigrationInFlight(chunkIdxEng as never)).toBe('content_chunks_index_build_in_progress');
    expect(await advancePendingHalfvecIndexBuild(chunkIdxEng as never, { availableDiskBytes: 2 * 1024 ** 3 })).toEqual({
      status: 'skipped',
      reason: 'content_chunks_index_build_in_progress',
    });
    // Fail-closed when pg_locks or pg_stat_progress_create_index is genuinely inaccessible (e.g. 42501 / query error)
    const deniedLocksEng = {
      ...chunkIdxBase,
      executeRaw: async <T = unknown>(s: string, params?: unknown[]): Promise<T[]> => {
        if (s.includes('FROM pg_locks')) throw new Error('permission denied for view pg_locks');
        return chunkIdxBase.executeRaw<T>(s, params);
      },
    };
    expect(await checkIncompatibleHalfvecMigrationInFlight(deniedLocksEng as never)).toBe('schema_migration_in_flight');
    const deniedProgEng = {
      ...chunkIdxBase,
      executeRaw: async <T = unknown>(s: string, params?: unknown[]): Promise<T[]> => {
        if (s.includes('pg_stat_progress_create_index')) throw new Error('permission denied for view pg_stat_progress_create_index');
        return chunkIdxBase.executeRaw<T>(s, params);
      },
    };
    expect(await checkIncompatibleHalfvecMigrationInFlight(deniedProgEng as never)).toBe('content_chunks_index_build_in_progress');
    expect(migDdl).toEqual([]);

    // Option A #1: withSessionDdlConnection passes { skipStartupWorkMem: true } and ConnectionManager honors it on direct URLs
    expect(dedicatedClientOpts).toEqual([{ skipStartupWorkMem: true }]);
    const cm = new ConnectionManager({
      url: 'postgresql://pooler.example.com:6543/gbrain_test',
      directUrl: 'postgresql://db.direct.example.com:5432/gbrain_test',
    });
    (cm as unknown as { ddl: () => Promise<{ options: { prepare: boolean } }> }).ddl = async () => ({ options: { prepare: true } });
    const defaultClient = await cm.openDedicatedDdlClient();
    const skippedClient = await cm.openDedicatedDdlClient({ skipStartupWorkMem: true });
    try {
      expect(defaultClient).not.toBeNull();
      expect(defaultClient!.startupWorkMem).toBe(true);
      expect(((defaultClient!.sql.options as { connection?: Record<string, unknown> }).connection ?? {}).maintenance_work_mem).toBe('256MB');
      expect(skippedClient).not.toBeNull();
      expect(skippedClient!.startupWorkMem).toBe(false);
      expect(((skippedClient!.sql.options as { connection?: Record<string, unknown> }).connection ?? {}).maintenance_work_mem).toBeUndefined();
    } finally {
      await defaultClient?.close().catch(() => {});
      await skippedClient?.close().catch(() => {});
      await cm.disconnect().catch(() => {});
    }

    // Option A #2: isClientTargetLocal reads allowlisted connectedDatabaseUrl & describeMode().direct_host on read-only proxies with zero violations
    const violations: string[] = [];
    const roRemote = createReadOnlyEngine({
      kind: 'postgres' as const,
      connectedDatabaseUrl: 'postgresql://db.remote.example.com:5432/gbrain_test',
      connectionManager: { describeMode: () => ({ mode: 'single (non-supabase)', kill_switch_active: false, direct_pool_size: 3, direct_profile: 'short_lived' }) },
      executeRaw: async () => [],
    } as never, 'connect:read_only', { onViolation: err => violations.push(err.member) });
    expect(isClientTargetLocal(roRemote)).toBe(false);

    const roTunnelDirectRemote = createReadOnlyEngine({
      kind: 'postgres' as const,
      connectedDatabaseUrl: 'postgresql://127.0.0.1:5432/gbrain_test',
      connectionManager: { describeMode: () => ({ mode: 'split', direct_host: 'db.remote.example.com', kill_switch_active: false, direct_pool_size: 3, direct_profile: 'short_lived' }) },
      executeRaw: async () => [],
    } as never, 'connect:read_only', { onViolation: err => violations.push(err.member) });
    expect(isClientTargetLocal(roTunnelDirectRemote)).toBe(false);

    const roLocal = createReadOnlyEngine({
      kind: 'postgres' as const,
      connectedDatabaseUrl: 'postgresql://127.0.0.1:5432/gbrain_test',
      connectionManager: { describeMode: () => ({ mode: 'split', direct_host: '127.0.0.1', kill_switch_active: false, direct_pool_size: 3, direct_profile: 'short_lived' }) },
      executeRaw: async () => [],
    } as never, 'connect:read_only', { onViolation: err => violations.push(err.member) });
    expect(isClientTargetLocal(roLocal)).toBe(true);

    const roUnverified = createReadOnlyEngine({
      kind: 'postgres' as const,
      executeRaw: async () => [],
    } as never, 'connect:read_only', { onViolation: err => violations.push(err.member) });
    expect(isClientTargetLocal(roUnverified)).toBe(false);
    expect(violations).toEqual([]);

    // Real ConnectionManager with explicit ports on directUrl (127.0.0.1:5432, localhost:5432, [::1]:5432) stays local; remote stays remote
    for (const [directUrl, expected] of [
      ['postgresql://127.0.0.1:5432/gbrain_test', true],
      ['postgresql://localhost:5432/gbrain_test', true],
      ['postgresql://[::1]:5432/gbrain_test', true],
      ['postgresql://db.remote.example.com:5432/gbrain_test', false],
    ] as const) {
      const realCm = new ConnectionManager({ url: 'postgresql://127.0.0.1:6432/gbrain_test', directUrl });
      try {
        const eng = { kind: 'postgres' as const, connectedDatabaseUrl: 'postgresql://127.0.0.1:6432/gbrain_test', connectionManager: realCm, executeRaw: async () => [] };
        expect(isClientTargetLocal(eng as never)).toBe(expected);
        const roEng = createReadOnlyEngine(eng as never, 'connect:read_only', { onViolation: err => violations.push(err.member) });
        expect(isClientTargetLocal(roEng)).toBe(expected);
      } finally {
        await realCm.disconnect().catch(() => {});
      }
    }
    expect(violations).toEqual([]);

    // Bounded-tx probe: SQLSTATE 57014 from extra.db rethrows instead of being swallowed into 25P02
    const txCancelEng = { kind: 'postgres' as const, executeRaw: async () => { throw new Error('outer executeRaw must not be called when extra.db is passed'); } };
    const txDb = {
      executeRaw: async (sql: string) => {
        if (sql.includes('FROM config')) return [];
        const err = Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' });
        throw err;
      },
    };
    await expect(resolvePostgresHalfvecStage1(txCancelEng as never, undefined, { db: txDb as never })).rejects.toMatchObject({ code: '57014' });

    // p7 Wave 1 regression: halfvecStatementForms null override + expired TTL rollback + resolveInitialHalfvecStage1
    const col1024 = { name: 'embedding', type: 'vector' as const, dimensions: 1024, embeddingModel: 'test:1024' };
    const forms = halfvecStatementForms({ dims: 1024 }, (chunkManifest, halfvecStage1) => buildVectorSearchStatement({
      dialect: 'postgres',
      embedding: new Float32Array(1024).fill(0.1),
      limit: 10,
      offset: 0,
      opts: { embeddingColumn: col1024 },
      chunkManifest,
      halfvecStage1,
    }));
    expect(forms(true).halfvecActive).toBe(true);
    expect(forms(true, null).halfvecActive).toBeUndefined();
    expect(forms(true, null).sql).not.toContain('::halfvec(');
    expect(forms(true, { dims: 1024 }).halfvecActive).toBe(true);

    // Expired TTL on <=2000d must NOT resurrect stale cached dims after out-of-band drop or DB opt-out
    let activeInDb = true;
    let dbOptOut = false;
    const ttlEng = {
      kind: 'postgres' as const,
      executeRaw: async (sql: string) => {
        if (sql.includes('FROM config')) return dbOptOut ? [{ key: VECTOR_HALFVEC_INDEX_KEY, value: 'false' }] : [];
        return activeInDb
          ? [{ extversion: '0.8.0', has_halfvec_type: true, col_type: 'vector', col_dims: 1024, indexdef: 'CREATE INDEX idx_chunks_embedding_halfvec ON public.content_chunks USING hnsw (((embedding)::halfvec(1024)) halfvec_cosine_ops)' }]
          : [{ extversion: '0.8.0', has_halfvec_type: true, col_type: 'vector', col_dims: 1024, indexdef: null }];
      },
    };
    const origNow = performance.now;
    let fakeNow = 10_000;
    performance.now = () => fakeNow;
    try {
      let boundedCalls = 0;
      const boundedDb = { executeRaw: async (sql: string, params?: unknown[]) => { boundedCalls++; return ttlEng.executeRaw(sql); } };
      // Cold <=2000d skips boundedDb completely
      expect(await resolveInitialHalfvecStage1(ttlEng as never, 1024, undefined, false, boundedDb as never)).toBeUndefined();
      expect(boundedCalls).toBe(0);
      // Warm cache via live bounded attempt probe
      expect(await resolvePostgresHalfvecStage1(ttlEng as never, undefined, { db: boundedDb as never })).toEqual({ dims: 1024 });
      expect(await resolveInitialHalfvecStage1(ttlEng as never, 1024, undefined, false, boundedDb as never)).toEqual({ dims: 1024 });
      // Advance past 60s TTL and drop index out-of-band: resolveInitialHalfvecStage1 must NOT return stale { dims: 1024 }
      fakeNow += 65_000;
      activeInDb = false;
      const initAfterDrop = await resolveInitialHalfvecStage1(ttlEng as never, 1024, undefined, false, boundedDb as never);
      expect(initAfterDrop).toBeUndefined();
      // And even if initialHalfvec were non-null, passing live ?? null inside runVectorAttempt overrides to fp32
      const liveAfterDrop = await resolvePostgresHalfvecStage1(ttlEng as never, undefined, { db: boundedDb as never });
      expect(liveAfterDrop).toBeUndefined();
      const dropForms = halfvecStatementForms({ dims: 1024 }, (m, hv) => buildVectorSearchStatement({
        dialect: 'postgres', embedding: new Float32Array(1024).fill(0.1), limit: 10, offset: 0, opts: { embeddingColumn: col1024 }, chunkManifest: m, halfvecStage1: hv,
      }));
      expect(dropForms(true, liveAfterDrop ?? null).halfvecActive).toBeUndefined();

      // Re-warm, expire TTL, then fail probe: expired cache is cleared so inTransaction never resurrects stale dims
      activeInDb = true;
      fakeNow += 65_000;
      expect(await resolvePostgresHalfvecStage1(ttlEng as never, undefined, { db: boundedDb as never })).toEqual({ dims: 1024 });
      fakeNow += 65_000;
      const failDb = { executeRaw: async (sql: string) => { if (sql.includes('FROM config')) return []; throw new Error('transient'); } };
      expect(await resolvePostgresHalfvecStage1(ttlEng as never, undefined, { db: failDb as never })).toBeUndefined();
      expect(await resolvePostgresHalfvecStage1(ttlEng as never, undefined, { inTransaction: true })).toBeUndefined();

      // Cold >2000d calls boundedDb, returns { dims: 3072 } on valid catalog, falls back on 57014, rethrows capability refusal
      const eng3072 = { kind: 'postgres' as const, executeRaw: async () => { throw new Error('outer must not run'); } };
      const ok3072Db = {
        executeRaw: async (sql: string) => sql.includes('FROM config')
          ? []
          : [{ extversion: '0.8.0', has_halfvec_type: true, col_type: 'vector', col_dims: 3072, indexdef: 'CREATE INDEX idx_chunks_embedding_halfvec ON public.content_chunks USING hnsw (((embedding)::halfvec(3072)) halfvec_cosine_ops)' }],
      };
      expect(await resolveInitialHalfvecStage1(eng3072 as never, 3072, undefined, false, ok3072Db as never)).toEqual({ dims: 3072 });

      const engTimeout = { kind: 'postgres' as const, executeRaw: async () => { throw new Error('outer must not run'); } };
      const timeoutDb = {
        executeRaw: async (sql: string) => {
          if (sql.includes('FROM config')) return [];
          throw Object.assign(new Error('statement timeout'), { code: '57014' });
        },
      };
      expect(await resolveInitialHalfvecStage1(engTimeout as never, 3072, undefined, false, timeoutDb as never)).toBeUndefined();

      const engCap = { kind: 'postgres' as const, executeRaw: async () => { throw new Error('outer must not run'); } };
      const capDb = {
        executeRaw: async () => { throw Object.assign(new Error('missing'), { code: 'engine_capability_missing' }); },
      };
      await expect(resolveInitialHalfvecStage1(engCap as never, 3072, undefined, false, capDb as never)).rejects.toMatchObject({ code: 'engine_capability_missing' });

      // DB opt-out after TTL expiry
      activeInDb = true;
      dbOptOut = false;
      fakeNow += 65_000;
      expect(await resolvePostgresHalfvecStage1(ttlEng as never, undefined, { db: boundedDb as never })).toEqual({ dims: 1024 });
      fakeNow += 65_000;
      dbOptOut = true;
      expect(await resolveInitialHalfvecStage1(ttlEng as never, 1024, undefined, false, boundedDb as never)).toBeUndefined();
      expect(await resolvePostgresHalfvecStage1(ttlEng as never, undefined, { db: boundedDb as never })).toBeUndefined();
    } finally {
      performance.now = origNow;
    }
  });

  test('buildDeferredAnnIndexes rethrows transient pg_extension probe error instead of clearing pending halfvec index', async () => {
    let pending = [halfvecChunkAnnIndex(1024)];
    const writes: number[] = [];
    const pgTransientErr = {
      kind: 'postgres' as const,
      executeRaw: async (sql: string) => {
        if (sql.includes('indisvalid')) return [];
        if (sql.includes('pg_extension')) throw Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' });
        return [];
      },
    };
    await expect(buildDeferredAnnIndexes(pgTransientErr as never, {
      targetDims: 1024,
      readPending: async () => pending,
      writePending: async next => { pending = next; writes.push(next.length); },
      log: () => {},
    })).rejects.toMatchObject({ code: '57014' });
    expect(pending).toHaveLength(1);
    expect(pending[0]?.name).toBe(HALFVEC_CHUNK_INDEX_NAME);
    expect(writes).toEqual([]);

    // Genuine older pgvector (<0.7.0) returns null/false rows without throwing and still records skipped_unsupported
    let pendingOld = [halfvecChunkAnnIndex(1024)];
    const pgOld = {
      kind: 'postgres' as const,
      executeRaw: async (sql: string) => {
        if (sql.includes('indisvalid')) return [];
        if (sql.includes('pg_extension')) return [{ extversion: '0.6.0', has_type: false }];
        return [];
      },
    };
    const oldRes = await buildDeferredAnnIndexes(pgOld as never, {
      targetDims: 1024,
      readPending: async () => pendingOld,
      writePending: async next => { pendingOld = next; },
      log: () => {},
    });
    expect(oldRes.skipped_unsupported).toEqual([HALFVEC_CHUNK_INDEX_NAME]);
    expect(pendingOld).toEqual([]);
  });

  test('FORCE RLS disk cap, unreadable mwm DSM override, graduation seed config, and search modes --reset exclusions', async () => {
    // 1) inspectHalfvecChunkIndexState computes estFromTable under FORCE RLS (row_security_active=true, reltuples=0, has_rows=false)
    const rls40GiB = {
      kind: 'postgres' as const,
      executeRaw: async (sql: string) => {
        if (sql.includes('pg_extension')) {
          return [{
            extversion: '0.8.0',
            has_halfvec_type: true,
            col_type: 'vector',
            col_dims: 3072,
            row_est: 0,
            has_rows: false,
            row_security_active: true,
            table_bytes: 40 * 1024 ** 3,
            shared_buffers_bytes: 512 * 1024 ** 2,
            maintenance_work_mem_bytes: 64 * 1024 ** 2,
            max_parallel_maintenance_workers: 2,
            upgrade_state: 'pending',
          }];
        }
        return [];
      },
    };
    const rlsStatus = await inspectHalfvecChunkIndexState(rls40GiB as never);
    expect(rlsStatus.estimated_halfvec_bytes).toBeGreaterThan(16 * 1024 ** 3);
    const rlsDisk = await checkHalfvecDiskHeadroom(rls40GiB as never, rlsStatus, {
      availableDiskBytes: 200 * 1024 ** 3,
      maxAutoIndexBytes: 16 * 1024 ** 3,
    });
    expect(rlsDisk.ok).toBe(false);
    expect(rlsDisk.source).toBe('size_cap');
    expect(rlsDisk.reason).toBe('exceeds_auto_size_cap');

    // 2) checkHalfvecDsmHeadroom fails closed when mwmBytes is unreadable even with shmAvailableBytes (--shm-mb)
    const unreadableMwmPg = {
      kind: 'postgres' as const,
      executeRaw: async () => { throw new Error('permission denied for setting'); },
    };
    const dsmNullMwm = await checkHalfvecDsmHeadroom(
      unreadableMwmPg as never,
      { embedded_chunks_estimate: 50_000, maintenance_work_mem_bytes: null, max_parallel_maintenance_workers: 2 },
      { shmAvailableBytes: 128 * 1024 * 1024 },
    );
    expect(dsmNullMwm.ok).toBe(false);
    expect(dsmNullMwm.reason).toBe('dsm_shm_unverified');

    // 3) GRADUATION_INVENTORY config rowFilter & SEED_CONFIG_KEYS exclude search.vector_halfvec_state
    const { GRADUATION_INVENTORY } = await import('../../src/core/persistence/graduation-inventory.ts');
    const configEntry = GRADUATION_INVENTORY.entries.find(e => e.relation === 'config');
    expect(configEntry?.rowFilter).toContain(VECTOR_HALFVEC_STATE_KEY);

    // 4) checkSearchMode and search modes --reset ignore search.vector_halfvec_index and search.vector_halfvec_state
    const { checkSearchMode } = await import('../../src/commands/doctor/checks/search-eval.ts');
    const { runSearch } = await import('../../src/commands/search.ts');
    const cfg = new Map<string, string>([
      ['search.mode', 'balanced'],
      [VECTOR_HALFVEC_INDEX_KEY, 'false'],
      [VECTOR_HALFVEC_STATE_KEY, 'opted_out'],
      ['search.tokenBudget', '42'],
    ]);
    const modeEngine = {
      kind: 'pglite' as const,
      getConfig: async (k: string) => cfg.get(k) ?? null,
      listConfigKeys: async (prefix: string) => [...cfg.keys()].filter(k => k.startsWith(prefix)),
      unsetConfig: async (k: string) => (cfg.delete(k) ? 1 : 0),
    };
    const docBefore = await checkSearchMode(modeEngine as never);
    expect(docBefore.message).toContain('search.tokenBudget');
    expect(docBefore.message).not.toContain(VECTOR_HALFVEC_INDEX_KEY);
    expect(docBefore.message).not.toContain(VECTOR_HALFVEC_STATE_KEY);

    const origLog = console.log;
    console.log = () => {};
    try {
      await runSearch(modeEngine as never, ['modes', '--reset']);
    } finally {
      console.log = origLog;
    }
    expect(cfg.has('search.tokenBudget')).toBe(false);
    expect(cfg.get(VECTOR_HALFVEC_INDEX_KEY)).toBe('false');
    expect(cfg.get(VECTOR_HALFVEC_STATE_KEY)).toBe('opted_out');

    const docAfter = await checkSearchMode(modeEngine as never);
    expect(docAfter.message).toContain('no per-key overrides');

    // 5) Missing or ambiguous visibility evidence fails closed in applyHalfvecChunkIndexMigration (zero CREATE/DROP DDL)
    for (const badProbe of [
      [],
      [{ has_rows: false, row_security_active: null, heap_bytes: 0 }],
      [{ has_rows: false, row_security_active: false, heap_bytes: null }],
      [{ has_rows: null, row_security_active: false, heap_bytes: 0 }],
    ]) {
      const ddlIssued: string[] = [];
      const ambiguousEng = {
        kind: 'postgres' as const,
        getConfig: async () => null,
        executeRaw: async (sql: string) => {
          if (sql.includes('CREATE INDEX') || sql.includes('DROP INDEX')) { ddlIssued.push(sql); return []; }
          if (sql.includes('pg_extension')) {
            return [{
              extversion: '0.8.7', has_halfvec_type: true, col_type: 'vector', col_dims: 3072,
              row_est: 0, has_rows: false, row_security_active: false, table_bytes: 0,
              shared_buffers_bytes: 128 * 1024 * 1024, maintenance_work_mem_bytes: 64 * 1024 * 1024,
              max_parallel_maintenance_workers: 0, upgrade_state: null,
            }];
          }
          if (sql.includes('AS has_rows')) return badProbe;
          return [];
        },
        withReservedConnection: async () => { ddlIssued.push('reserved_ddl'); },
      };
      await applyHalfvecChunkIndexMigration(ambiguousEng as never, { env: { [VECTOR_HALFVEC_INDEX_ENV]: '1' } });
      expect(ddlIssued).toEqual([]);
    }

    // Ambiguous status.row_security_active (null) also fails closed even when probe reports false/0
    const statusAmbDdl: string[] = [];
    const statusAmbEng = {
      kind: 'postgres' as const,
      getConfig: async () => null,
      executeRaw: async (sql: string) => {
        if (sql.includes('CREATE INDEX') || sql.includes('DROP INDEX')) { statusAmbDdl.push(sql); return []; }
        if (sql.includes('pg_extension')) {
          return [{
            extversion: '0.8.7', has_halfvec_type: true, col_type: 'vector', col_dims: 3072,
            row_est: 0, has_rows: false, row_security_active: null, table_bytes: 0,
            shared_buffers_bytes: 128 * 1024 * 1024, maintenance_work_mem_bytes: 64 * 1024 * 1024,
            max_parallel_maintenance_workers: 0, upgrade_state: null,
          }];
        }
        if (sql.includes('AS has_rows')) return [{ has_rows: false, row_security_active: false, heap_bytes: 0 }];
        return [];
      },
      withReservedConnection: async () => { statusAmbDdl.push('reserved_ddl'); },
    };
    await applyHalfvecChunkIndexMigration(statusAmbEng as never, { env: { [VECTOR_HALFVEC_INDEX_ENV]: '1' } });
    expect(statusAmbDdl).toEqual([]);
  });
});
