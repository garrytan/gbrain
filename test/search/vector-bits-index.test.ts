/**
 * The sign-bit vector index: which searches may walk it, what their statement tests inside the scan, and what stops or
 * allows a build on a database nobody can look into. On real Postgres: test/e2e/vector-bits-index-postgres.test.ts.
 */
import { describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { advanceBitsIndexBuild } from '../../src/core/postgres-engine/vector-bits-build.ts';
import { searchFilteredWalk } from '../../src/core/search/filtered-walk.ts';
import { searchConfigValueRefusal } from '../../src/core/search/config-values.ts';
import { invalidateBitsPlan, resolveBitsDims } from '../../src/core/search/vector-bits-index.ts';
import { BITS_WALK_ATTEMPT_BUDGET_MS, createVectorCascadeState, searchIndexWalk, VectorFallbackAdmission, type VectorPoolAttempt } from '../../src/core/search/vector-pool.ts';
import { BITS_OPEN_WALK_OVERFETCH, BITS_WALK_OVERFETCH, buildVectorSearchStatement, type VectorSearchStatementInput } from '../../src/core/search/vector-statement.ts';
import { runVectorPrewarm } from '../../src/core/vector-prewarm.ts';
import { bitsChunkIndexSql, halfvecChunkIndexSql, parseBitsChunkIndexDims } from '../../src/core/vector-index.ts';

const DIMS = 3;
const column = { name: 'embedding', type: 'vector' as const, dimensions: DIMS, embeddingModel: 'test:model' };
const def = (dims: number, name = 'idx_chunks_embedding_bits') => `CREATE INDEX ${name} ON public.content_chunks USING hnsw (((binary_quantize(embedding))::bit(${dims})) bit_hamming_ops)`;
const HAMMING = '<~>';

function build(opts: Partial<VectorSearchStatementInput['opts']> = {}, input: Partial<VectorSearchStatementInput> = {}) {
  return buildVectorSearchStatement({ dialect: 'postgres', embedding: new Float32Array([1, 0, 0]), limit: 10, offset: 0, opts: { embeddingColumn: column, ...opts }, bitsDims: DIMS, ...input });
}
/** One small source: the walk of the full index would read far past its window. */
const SMALL = { sourceId: 'small' }, small = { scope: { share: 0.1 } };
const scan = (sql: string) => sql.slice(sql.indexOf('WITH ann AS'), sql.indexOf('walk_hits AS'));

describe('the index definition', () => {
  test('only a full index over the bits of every chunk vector counts', () => {
    expect(parseBitsChunkIndexDims(def(1024))).toBe(1024);
    expect(parseBitsChunkIndexDims(def(1024, 'made_by_hand'))).toBe(1024);
    expect(parseBitsChunkIndexDims(def(1024).replaceAll('bit_hamming_ops', 'extensions.bit_hamming_ops').replace('binary_quantize', 'extensions.binary_quantize'))).toBe(1024);
    expect(parseBitsChunkIndexDims(`${def(1024)} WHERE (page_id > 5)`)).toBeNull();
    expect(parseBitsChunkIndexDims(def(1024).replace('bit_hamming_ops', 'bit_jaccard_ops'))).toBeNull();
    expect(parseBitsChunkIndexDims(def(1024).replace('embedding)', 'embedding_image)'))).toBeNull();
    expect(parseBitsChunkIndexDims(halfvecChunkIndexSql(1024))).toBeNull();
    expect(parseBitsChunkIndexDims('CREATE INDEX idx_chunks_embedding ON public.content_chunks USING hnsw (embedding vector_cosine_ops)')).toBeNull();
  });

  test('dimensions past the index limit are refused', () => {
    expect(bitsChunkIndexSql(1024)).toContain('CREATE INDEX CONCURRENTLY');
    for (const dims of [0, 2001, 10.5]) expect(() => bitsChunkIndexSql(dims)).toThrow('dims must be');
  });
});

describe('the statement', () => {
  test('a search over most of the brain scores fewer rows and looks up only the nearest; one small source or a filter takes more', () => {
    for (const stmt of [build(), build({ excludePrivate: true }), build({ sourceId: 'big' }, { scope: { share: 0.9 } })]) {
      expect(stmt.bitsWalk).toBe(true);
      expect(stmt.indexWalkOverfetch).toBe(BITS_OPEN_WALK_OVERFETCH);
      expect(scan(stmt.indexWalkSql!)).toContain(HAMMING);
      expect(scan(stmt.indexWalkSql!)).not.toContain('deleted_at');
      expect(stmt.indexWalkSql).toContain('FROM (SELECT * FROM ann ORDER BY distance, id) ann');
    }
    expect(build(SMALL, small).indexWalkOverfetch).toBe(BITS_WALK_OVERFETCH);
    expect(build(SMALL, small).bitsWalk).toBe(true);
    expect(build({ type: 'note' }, { filterShare: 0.5 }).bitsWalk).toBe(true);
    expect(build({ afterDate: '2026-01-01' }, { filterShare: 0.05 }).bitsWalk).toBe(true);
  });

  test('the walk orders the bits; every other statement stays what it was without the index', () => {
    const bits = build(SMALL, small), plain = build(SMALL, { ...small, bitsDims: undefined });
    expect(bits.bitsWalk).toBe(true);
    expect(scan(bits.indexWalkSql!)).toContain(`(binary_quantize(cc."embedding")::bit(3)) ${HAMMING} binary_quantize($1::text::vector)::bit(3)`);
    expect(scan(bits.indexWalkSql!)).toContain(`* ${BITS_WALK_OVERFETCH}`);
    expect(plain.bitsWalk).toBeUndefined();
    expect(plain.indexWalkSql).not.toContain('binary_quantize');
    expect([bits.sql, bits.exactSql, bits.hasMoreSql, bits.params]).toEqual([plain.sql, plain.exactSql, plain.hasMoreSql, plain.params]);
  });

  test('visibility, sources, types, dates and excluded pages are tested inside the scan and once more after it', () => {
    const sql = build({ excludePrivate: true, sourceIds: ['a', 'b'], types: ['note'], afterDate: '2026-01-01', exclude_slugs: ['x/y'] }, { filterShare: 0.06, scope: { share: 0.5 } }).filteredWalkSql!;
    const inside = scan(sql), after = sql.slice(sql.indexOf('walk_hits AS'));
    for (const rule of ['p.deleted_at IS NULL', 's.archived', 'quarantine', 'visibility', 'p.source_id = ANY', 'p.type', 'effective_date', 'p.slug']) {
      expect([rule, inside.includes(rule)]).toEqual([rule, true]);
      expect([rule, after.includes(rule)]).toEqual([rule, true]);
    }
  });

  test('the bits win over a half-precision index', () => {
    expect(build(SMALL, { ...small, halfvecStage1: { dims: DIMS } }).indexWalkSql).not.toContain('halfvec');
    expect(build(SMALL, { ...small, halfvecStage1: { dims: DIMS } }).indexWalkSql).toContain(HAMMING);
  });

  test('no bits for other dimensions, another column, the legacy guard, iterative scans off, or PGLite', () => {
    const cases = [
      build(SMALL, { ...small, bitsDims: 4 }), build({ ...SMALL, embeddingColumn: { ...column, type: 'halfvec' } }, small), build({ ...SMALL, embeddingColumn: { ...column, name: 'embedding_other' } }, small),
      build({ ...SMALL, vectorLegacyGuard: true }, small), build({ ...SMALL, hnswIterativeScan: 'off' }, small), build(SMALL, { ...small, dialect: 'pglite' }),
    ];
    for (const stmt of cases) {
      expect(stmt.bitsWalk).toBeUndefined();
      expect(`${stmt.indexWalkSql} ${stmt.filteredWalkSql}`).not.toContain('binary_quantize');
    }
  });

  test('a filtered walk over the bits takes one quick look, then its whole window', async () => {
    const windows = async (bitsWalk: boolean) => {
      const seen: number[] = [];
      await searchFilteredWalk({ filterShare: 0.04, innerLimit: 500, bitsWalk }, 5, async (attempt: VectorPoolAttempt) => { seen.push(attempt.innerLimit); return { rows: Array.from({ length: 5 }, () => ({})), candidatePool: attempt.innerLimit }; });
      return seen;
    };
    expect(await windows(true)).toEqual([20, 500]);
    expect((await windows(false)).length).toBeGreaterThan(2);
  });

  test('a walk of one small source over the bits has its own budget, and the walk cooldown neither stops it nor starts from it', async () => {
    const timeout = Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' });
    const walk = async (stmt: ReturnType<typeof build>, admission: VectorFallbackAdmission, answer: 'rows' | 'timeout') => {
      const budgets: number[] = [];
      const cascade = createVectorCascadeState({}, { admission });
      const rows = await searchIndexWalk(stmt, 1, async attempt => {
        budgets.push(attempt.remainingMs);
        if (answer === 'timeout') throw timeout;
        return { rows: [{}], candidatePool: attempt.innerLimit };
      }, cascade);
      return { budgets, rows, timedOut: cascade.walkTimedOut };
    };
    const admission = new VectorFallbackAdmission(), plain = build(SMALL, { ...small, bitsDims: undefined }), bitsWalk = build(SMALL, small);
    for (let i = 0; i < 5; i++) expect(await walk(bitsWalk, admission, 'timeout')).toMatchObject({ rows: null, timedOut: true });
    expect(admission.isWalkBypassActive()).toBe(false);
    for (let i = 0; i < 5; i++) await walk(plain, admission, 'timeout');
    expect(admission.isWalkBypassActive()).toBe(true);
    expect((await walk(plain, admission, 'rows')).budgets).toEqual([]);
    const bits = await walk(bitsWalk, admission, 'rows');
    expect(bits.rows).toHaveLength(1);
    expect(bits.budgets).toEqual([BITS_WALK_ATTEMPT_BUDGET_MS]);
  });
});

describe('which searches use it', () => {
  const rows = (over: Record<string, unknown> = {}) => [{ extversion: '0.8.2', setting: null, dims: 1024, ...over }];
  const engineWith = (answer: () => Promise<unknown[]>, kind: BrainEngine['kind'] = 'postgres') => {
    const engine = { kind, reads: 0, executeRaw: async () => { engine.reads++; return answer(); } };
    return engine as unknown as BrainEngine & { reads: number };
  };
  const embedding = { embeddingColumn: { ...column, dimensions: 1024 } };

  test('a complete index with the column\'s dimensions, unless the setting is off', async () => {
    const asked = async (over: Record<string, unknown>) => resolveBitsDims(engineWith(async () => rows(over)), 1024, embedding, false);
    expect(await asked({})).toBe(1024);
    expect(await asked({ setting: 'true' })).toBe(1024);
    expect(await asked({ setting: 'false' })).toBeUndefined();
    expect(await asked({ dims: 768 })).toBeUndefined();
    expect(await asked({ extversion: '0.7.4' })).toBeUndefined();
    expect(await resolveBitsDims(engineWith(async () => []), 1024, embedding, false)).toBeUndefined();
  });

  test('it asks once for many searches, and again after a change', async () => {
    const engine = engineWith(async () => rows());
    await Promise.all(Array.from({ length: 5 }, () => resolveBitsDims(engine, 1024, embedding, false)));
    expect(await resolveBitsDims(engine, 1024, embedding, false)).toBe(1024);
    expect(engine.reads).toBe(1);
    invalidateBitsPlan(engine);
    await resolveBitsDims(engine, 1024, embedding, false);
    expect(engine.reads).toBe(2);
  });

  test('a failed read leaves the search on the index it used before; inside a transaction nothing is read', async () => {
    expect(await resolveBitsDims(engineWith(async () => { throw new Error('statement timeout'); }), 1024, embedding, false)).toBeUndefined();
    const engine = engineWith(async () => rows());
    expect(await resolveBitsDims(engine, 1024, embedding, true)).toBeUndefined();
    expect(engine.reads).toBe(0);
    await resolveBitsDims(engine, 1024, embedding, false);
    expect(await resolveBitsDims(engine, 1024, embedding, true)).toBe(1024);
  });

  test('PGLite and columns too wide for the index are never asked about', async () => {
    const lite = engineWith(async () => rows(), 'pglite'), wide = engineWith(async () => rows());
    expect(await resolveBitsDims(lite, 1024, embedding, false)).toBeUndefined();
    expect(await resolveBitsDims(wide, 3072, { embeddingColumn: { ...column, dimensions: 3072 } }, false)).toBeUndefined();
    expect([lite.reads, wide.reads]).toEqual([0, 0]);
    expect(await advanceBitsIndexBuild(lite)).toMatchObject({ status: 'skipped', reason: 'not_postgres' });
  });

  test('the setting takes true or false only', () => {
    expect(searchConfigValueRefusal('search.vector_bits_index', 'false')).toBeNull();
    expect(searchConfigValueRefusal('search.vector_bits_index', 'maybe')).not.toBeNull();
  });
});

describe('loading it into memory', () => {
  test('gbrain embeddings prewarm loads the sign-bit index alone when all vector indexes together do not fit', async () => {
    const GB = 1024 ** 3;
    const loaded = async (bitsBytes: number, sharedBuffers: number) => {
      const seen: unknown[] = [];
      const engine = {
        kind: 'postgres',
        async executeRaw(sql: string, params?: unknown[]) {
          if (sql.includes('pg_relation_size')) return [{ index: 'idx_chunks_embedding', table: 'content_chunks', bytes: 7 * GB, def: 'CREATE INDEX idx_chunks_embedding ON public.content_chunks USING hnsw (embedding vector_cosine_ops)' }, { index: 'idx_chunks_embedding_bits', table: 'content_chunks', bytes: bitsBytes, def: def(1024) }];
          if (sql.includes('shared_buffers')) return [{ shared_buffers: sharedBuffers, effective_cache_size: null, extension_version: '1.2', extension_available: true }];
          if (sql.includes('pg_prewarm(')) seen.push(params?.[0]);
          return [{ blocks: 1 }];
        },
        transaction: async (fn: (e: BrainEngine) => Promise<unknown>) => fn(engine as unknown as BrainEngine),
      };
      await runVectorPrewarm(engine as unknown as BrainEngine);
      return seen;
    };
    expect(await loaded(GB / 2, 8 * GB)).toEqual(['idx_chunks_embedding_bits']);
    expect(await loaded(GB / 2, 32 * GB)).toEqual(['idx_chunks_embedding', 'idx_chunks_embedding_bits']);
    await expect(loaded(5 * GB, 8 * GB)).rejects.toThrow('more than the');
  });
});
