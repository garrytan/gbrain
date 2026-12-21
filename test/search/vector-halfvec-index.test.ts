/**
 * HALFVEC-289839 unit & PGLite tests:
 * - Default-OFF zero-impact invariance (config, env, SQL, catalog probe)
 * - Strict config validation & precedence
 * - Strict PG pg_get_indexdef parser & typed deferred-ANN recipe (rejection of arbitrary SQL)
 * - Stage-1 halfvec ANN + bounded Stage-2 fp32 rerank SQL shape & exact/scopeScan fp32 preservation
 * - Old-install (pgvector < 0.7), missing/INVALID/dim-mismatched index, and PGLite fallback/refusal
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import {
  HALFVEC_CHUNK_INDEX_NAME,
  PGVECTOR_HNSW_HALFVEC_MAX_DIMS,
  halfvecChunkIndexSpec,
  halfvecChunkIndexSql,
  parseHalfvecChunkIndexDef,
  supportsHalfvec,
} from '../../src/core/vector-index.ts';
import {
  buildDeferredAnnIndexes,
  canonicalChunkAnnIndex,
  deferredAnnHnswTarget,
  halfvecChunkAnnIndex,
  parseDeferredAnnIndexes,
} from '../../src/core/embedding-ann-build.ts';
import {
  VECTOR_HALFVEC_INDEX_ENV,
  VECTOR_HALFVEC_INDEX_KEY,
  VECTOR_HALFVEC_RERANK_LIMIT_DEFAULT,
  VECTOR_HALFVEC_RERANK_LIMIT_ENV,
  VECTOR_HALFVEC_RERANK_LIMIT_KEY,
  _resetVectorHalfvecIndexForTests,
  invalidateHalfvecCatalogCache,
  isFullCorpusHalfvecWhere,
  readVectorHalfvecIndex,
  readVectorHalfvecRerankLimit,
  resolvePostgresHalfvecStage1,
  resolveVectorHalfvecIndex,
  resolveVectorHalfvecRerankLimit,
} from '../../src/core/search/vector-halfvec-index.ts';
import { searchConfigValueRefusal } from '../../src/core/search/config-values.ts';
import { buildVectorSearchStatement, type VectorSearchStatementInput } from '../../src/core/search/vector-statement.ts';
import { MERGED_CONFIG_BY_ENGINE } from '../../src/core/published-config.ts';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import {
  buildHalfvecChunkIndex,
  dropHalfvecChunkIndex,
  inspectHalfvecChunkIndexState,
} from '../../src/core/vector-halfvec-lifecycle.ts';
import { withEnv } from '../helpers/with-env.ts';
import { OperationError } from '../../src/core/ops/contract.ts';

const col1024 = { name: 'embedding', type: 'vector' as const, dimensions: 1024, embeddingModel: 'voyage:voyage-4' };
const col3072 = { name: 'embedding', type: 'vector' as const, dimensions: 3072, embeddingModel: 'openai:text-embedding-3-large' };

function buildStmt(
  overrides: Partial<VectorSearchStatementInput['opts']> = {},
  extra: Partial<Pick<VectorSearchStatementInput, 'dialect' | 'limit' | 'offset' | 'scope' | 'halfvecStage1'>> = {},
) {
  return buildVectorSearchStatement({
    dialect: extra.dialect ?? 'postgres',
    embedding: new Float32Array([1, 0, 0]),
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

describe('HALFVEC-289839 version & strict DDL parser', () => {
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

  test('parseHalfvecChunkIndexDef rejects arbitrary expressions, wrong tables/columns, and injections', () => {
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
    ];
    for (const def of bad) {
      expect(parseHalfvecChunkIndexDef(def)).toBeNull();
    }
  });

  test('halfvecChunkIndexSql and halfvecChunkIndexSpec enforce bounds and sink guards', () => {
    expect(halfvecChunkIndexSql(1024)).toBe(
      'CREATE INDEX idx_chunks_embedding_halfvec ON content_chunks USING hnsw (((embedding)::halfvec(1024)) halfvec_cosine_ops)',
    );
    expect(halfvecChunkIndexSql(1024, { concurrently: true, ifNotExists: true })).toBe(
      'CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_chunks_embedding_halfvec ON content_chunks USING hnsw (((embedding)::halfvec(1024)) halfvec_cosine_ops)',
    );
    expect(halfvecChunkIndexSpec(1024)).toEqual({
      name: HALFVEC_CHUNK_INDEX_NAME,
      table: 'content_chunks',
      column: 'embedding',
      using: 'hnsw (((embedding)::halfvec(1024)) halfvec_cosine_ops)',
    });
    expect(() => halfvecChunkIndexSql(0)).toThrow();
    expect(() => halfvecChunkIndexSql(4001)).toThrow();
    expect(() => halfvecChunkIndexSql(1024, { name: 'bad;drop' })).toThrow();
    expect(() => halfvecChunkIndexSql(1024, { whereClause: 'WHERE true; DROP TABLE pages' })).toThrow();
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
    // Rejected when table allowlist excludes content_chunks
    expect(parseDeferredAnnIndexes([hvEntry], ['facts'])).toEqual([]);
    // Rejected when recipe or dims mismatch
    expect(parseDeferredAnnIndexes([{ ...hvEntry, recipe: 'column' }])).toEqual([]);
    expect(parseDeferredAnnIndexes([{ ...hvEntry, dims: 512 }])).toEqual([]);
    expect(parseDeferredAnnIndexes([{ name: 'wrong_name', def: hvEntry.def }])).toEqual([]);
    expect(parseDeferredAnnIndexes([{ name: 'idx_evil', def: 'CREATE INDEX idx_evil ON content_chunks USING hnsw ((evil(embedding)) halfvec_cosine_ops)' }])).toEqual([]);
  });
});

describe('HALFVEC-289839 config, env precedence & validation', () => {
  test('defaults strictly OFF with rerank limit 100', () => {
    withEnv({ [VECTOR_HALFVEC_INDEX_ENV]: undefined, [VECTOR_HALFVEC_RERANK_LIMIT_ENV]: undefined }, () => {
      expect(readVectorHalfvecIndex(null)).toEqual({ enabled: false, via: null });
      expect(readVectorHalfvecRerankLimit(null)).toEqual({ limit: VECTOR_HALFVEC_RERANK_LIMIT_DEFAULT, via: null });
    });
  });

  test('env overrides config and config overrides default', () => {
    withEnv({ [VECTOR_HALFVEC_INDEX_ENV]: undefined, [VECTOR_HALFVEC_RERANK_LIMIT_ENV]: undefined }, () => {
      expect(readVectorHalfvecIndex({ search: { vector_halfvec_index: true } })).toEqual({ enabled: true, via: 'config' });
      expect(readVectorHalfvecRerankLimit({ search: { vector_halfvec_rerank_limit: 150 } })).toEqual({ limit: 150, via: 'config' });
    });
    withEnv({ [VECTOR_HALFVEC_INDEX_ENV]: 'false', [VECTOR_HALFVEC_RERANK_LIMIT_ENV]: '60' }, () => {
      expect(readVectorHalfvecIndex({ search: { vector_halfvec_index: true } })).toEqual({ enabled: false, via: 'env' });
      expect(readVectorHalfvecRerankLimit({ search: { vector_halfvec_rerank_limit: 150 } })).toEqual({ limit: 60, via: 'env' });
    });
    withEnv({ [VECTOR_HALFVEC_INDEX_ENV]: '1', [VECTOR_HALFVEC_RERANK_LIMIT_ENV]: '200' }, () => {
      const eng = {};
      expect(resolveVectorHalfvecIndex(eng, null)).toBe(true);
      expect(resolveVectorHalfvecRerankLimit(eng, null)).toBe(200);
    });
  });

  test('config set validation refuses invalid booleans and out-of-range rerank limits', () => {
    expect(searchConfigValueRefusal(VECTOR_HALFVEC_INDEX_KEY, 'true')).toBeNull();
    expect(searchConfigValueRefusal(VECTOR_HALFVEC_INDEX_KEY, 'false')).toBeNull();
    expect(searchConfigValueRefusal(VECTOR_HALFVEC_INDEX_KEY, 'maybe')).not.toBeNull();

    expect(searchConfigValueRefusal(VECTOR_HALFVEC_RERANK_LIMIT_KEY, '20')).toBeNull();
    expect(searchConfigValueRefusal(VECTOR_HALFVEC_RERANK_LIMIT_KEY, '100')).toBeNull();
    expect(searchConfigValueRefusal(VECTOR_HALFVEC_RERANK_LIMIT_KEY, '500')).toBeNull();
    expect(searchConfigValueRefusal(VECTOR_HALFVEC_RERANK_LIMIT_KEY, '19')).not.toBeNull();
    expect(searchConfigValueRefusal(VECTOR_HALFVEC_RERANK_LIMIT_KEY, '501')).not.toBeNull();
    expect(searchConfigValueRefusal(VECTOR_HALFVEC_RERANK_LIMIT_KEY, 'abc')).not.toBeNull();
    expect(searchConfigValueRefusal(VECTOR_HALFVEC_RERANK_LIMIT_KEY, '100.5')).not.toBeNull();
  });
});

describe('HALFVEC-289839 SQL statement shape', () => {
  test('default OFF is byte-identical to baseline and never references halfvec', () => {
    const base = buildStmt();
    expect(base.halfvecActive).toBeUndefined();
    expect(base.sql).not.toContain('halfvec');
    expect(base.indexWalkSql).not.toContain('halfvec');
    expect(base.exactSql).not.toContain('halfvec');
  });

  test('opt-in ON emits Stage-1 halfvec ANN + bounded Stage-2 fp32 rerank while keeping exactSql/scopeScanSql fp32', () => {
    const off = buildStmt({ excludePrivate: true, sourceIds: ['a', 'b'], language: 'ts', detail: 'low' }, { scope: { share: 0.2, chunks: 50_000 } });
    const on = buildStmt(
      { excludePrivate: true, sourceIds: ['a', 'b'], language: 'ts', detail: 'low' },
      { scope: { share: 0.2, chunks: 50_000 }, halfvecStage1: { dims: 1024, rerankLimit: 100 } },
    );

    expect(on.halfvecActive).toBe(true);
    expect(on.params).toEqual(off.params);
    expect(on.innerLimitIdx).toBe(off.innerLimitIdx);

    // Stage 1 uses (cc."embedding"::halfvec(1024)) <=> $1::text::halfvec(1024) (keeps $1 typed as text alongside $1::text::vector)
    expect(on.indexWalkSql).toContain('(cc."embedding"::halfvec(1024)) <=> $1::text::halfvec(1024)');
    expect(on.indexWalkSql).toContain('CASE WHEN p.walk_rank <= 100 THEN 1 - (c."embedding" <=> $1::text::vector) ELSE 1 - p.walk_distance END AS rerank_score');
    expect(on.indexWalkSql).toContain('walk_ranked AS MATERIALIZED');

    // Joined path uses halfvec Stage-1 + bounded lateral fp32 rerank
    expect(on.sql).toContain('WITH halfvec_joined AS');
    expect(on.sql).toContain('(cc."embedding"::halfvec(1024)) <=> $1::text::halfvec(1024)');
    expect(on.sql).toContain('WHERE ce.id = hj.chunk_id AND hj.ann_rank <= 100');
    expect(on.sql).toContain('1 - (ce."embedding" <=> $1::text::vector) AS fp32_score');

    // Exact fallback, scopeScanSql, and hasMoreSql remain canonical fp32
    expect(on.exactSql).toBe(off.exactSql);
    expect(on.scopeScanSql).toBe(off.scopeScanSql);
    expect(on.hasMoreSql).toBe(off.hasMoreSql);
  });

  test('rerank cap expands to limit when limit exceeds configured rerankLimit', () => {
    const stmt = buildStmt({}, { limit: 150, halfvecStage1: { dims: 1024, rerankLimit: 100 } });
    expect(stmt.indexWalkSql).toContain('p.walk_rank <= 150');
    expect(stmt.sql).toContain('hj.ann_rank <= 150');
  });

  test('3072d vector column becomes indexed when halfvecStage1 is active (<= 4000d cap)', () => {
    const off = buildStmt({ embeddingColumn: col3072 });
    const on = buildStmt({ embeddingColumn: col3072 }, { halfvecStage1: { dims: 3072, rerankLimit: 100 } });
    expect(off.indexed).toBe(false);
    expect(on.indexed).toBe(true);
    expect(on.halfvecActive).toBe(true);
    expect(on.indexWalkSql).toContain('(cc."embedding"::halfvec(3072)) <=> $1::text::halfvec(3072)');
  });

  test('ignored on PGLite and on non-embedding columns (embedding_image)', () => {
    const pglite = buildStmt({}, { dialect: 'pglite', halfvecStage1: { dims: 1024, rerankLimit: 100 } });
    expect(pglite.halfvecActive).toBeUndefined();
    expect(pglite.sql).not.toContain('halfvec');

    const img = buildStmt(
      { embeddingColumn: { name: 'embedding_image', type: 'vector', dimensions: 1024, embeddingModel: 'voyage:voyage-multimodal-3' } },
      { halfvecStage1: { dims: 1024, rerankLimit: 100 } },
    );
    expect(img.halfvecActive).toBeUndefined();
    expect(img.sql).not.toContain('halfvec');
  });
});

describe('HALFVEC-289839 runtime Postgres capability probe & fallback', () => {
  function mockPgEngine(catalogRow: Record<string, unknown>, queries: string[]) {
    return {
      kind: 'postgres' as const,
      executeRaw: async <T = unknown>(sql: string): Promise<T[]> => {
        queries.push(sql);
        if (sql.includes('valid_hnsw_defs')) return [catalogRow as T];
        return [];
      },
    };
  }

  test('default OFF performs ZERO catalog queries', async () => {
    const queries: string[] = [];
    const eng = mockPgEngine({}, queries);
    MERGED_CONFIG_BY_ENGINE.set(eng, { engine: 'postgres' } as never);
    expect(await resolvePostgresHalfvecStage1(eng, { vectorHalfvecIndex: false })).toBeUndefined();
    expect(await resolvePostgresHalfvecStage1(eng, undefined)).toBeUndefined();
    expect(queries.length).toBe(0);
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
    expect(await resolvePostgresHalfvecStage1(eng, { vectorHalfvecIndex: true, vectorHalfvecRerankLimit: 80 })).toEqual({ dims: 1024, rerankLimit: 80 });
    expect(await resolvePostgresHalfvecStage1(eng, { vectorHalfvecIndex: true, vectorHalfvecRerankLimit: 80 })).toEqual({ dims: 1024, rerankLimit: 80 });
    expect(queries.length).toBe(1);

    invalidateHalfvecCatalogCache(eng);
    expect(await resolvePostgresHalfvecStage1(eng, { vectorHalfvecIndex: true })).toEqual({ dims: 1024, rerankLimit: 100 });
    expect(queries.filter(q => q.includes('valid_hnsw_defs')).length).toBe(2);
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

    // Deferred halfvec ANN entry is cleanly skipped on PGLite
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

    // searchVector on PGLite ignores vectorHalfvecIndex: true cleanly
    const hits = await engine.searchVector(new Float32Array(64).fill(0.1), { limit: 5, vectorHalfvecIndex: true });
    expect(Array.isArray(hits)).toBe(true);
  }, 60_000);
});
