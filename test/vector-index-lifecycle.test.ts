import { describe, expect, test } from 'bun:test';
import {
  chunkEmbeddingIndexSql,
  applyChunkEmbeddingIndexPolicy,
  PGVECTOR_HNSW_VECTOR_MAX_DIMS,
  PGVECTOR_HNSW_HALFVEC_MAX_DIMS,
  hnswIndexExpected,
  checkActiveBuild,
  dropZombieIndexes,
  dropAndRebuild,
  isSupabaseAutoMaintenance,
  type ActiveBuildInfo,
  type IndexSpec,
} from '../src/core/vector-index.ts';

describe('chunkEmbeddingIndexSql — pre-v0.30.1 contract', () => {
  test('emits CREATE INDEX for dims ≤ 2000', () => {
    const sql = chunkEmbeddingIndexSql(1536);
    expect(sql).toContain('CREATE INDEX IF NOT EXISTS idx_chunks_embedding');
    expect(sql).toContain('hnsw');
  });

  test('emits skip-comment for dims > 2000 (Voyage 3072)', () => {
    const sql = chunkEmbeddingIndexSql(3072);
    expect(sql).toContain('skipped');
    expect(sql).not.toContain('CREATE INDEX');
  });

  test('boundary at exactly PGVECTOR_HNSW_VECTOR_MAX_DIMS (2000)', () => {
    const at = chunkEmbeddingIndexSql(PGVECTOR_HNSW_VECTOR_MAX_DIMS);
    expect(at).toContain('CREATE INDEX');
    const above = chunkEmbeddingIndexSql(PGVECTOR_HNSW_VECTOR_MAX_DIMS + 1);
    expect(above).toContain('skipped');
  });
});

describe('hnswIndexExpected', () => {
  test('matches pgvector caps for vector and halfvec columns', () => {
    expect(hnswIndexExpected('vector', PGVECTOR_HNSW_VECTOR_MAX_DIMS)).toBe(true);
    expect(hnswIndexExpected('vector', PGVECTOR_HNSW_VECTOR_MAX_DIMS + 1)).toBe(false);
    expect(hnswIndexExpected('halfvec', PGVECTOR_HNSW_HALFVEC_MAX_DIMS)).toBe(true);
    expect(hnswIndexExpected('halfvec', PGVECTOR_HNSW_HALFVEC_MAX_DIMS + 1)).toBe(false);
  });
});

describe('applyChunkEmbeddingIndexPolicy', () => {
  test('replaces the canonical index SQL', () => {
    const input = `BEFORE\nCREATE INDEX IF NOT EXISTS idx_chunks_embedding ON content_chunks USING hnsw (embedding vector_cosine_ops);\nAFTER`;
    const out = applyChunkEmbeddingIndexPolicy(input, 1536);
    expect(out).toContain('idx_chunks_embedding');
    const out2 = applyChunkEmbeddingIndexPolicy(input, 3072);
    expect(out2).toContain('skipped');
  });
});

describe('checkActiveBuild', () => {
  test('PGLite returns active: false', async () => {
    const fakeEngine = { kind: 'pglite' as const } as never;
    const r = await checkActiveBuild(fakeEngine, 'idx_chunks_embedding');
    expect(r.active).toBe(false);
  });

  test('Postgres with no active builds returns active: false', async () => {
    const fakeEngine = {
      kind: 'postgres' as const,
      executeRaw: async () => [],
    } as never;
    const r = await checkActiveBuild(fakeEngine, 'idx_chunks_embedding');
    expect(r.active).toBe(false);
  });

  test('Postgres with an active build returns the row', async () => {
    const fakeEngine = {
      kind: 'postgres' as const,
      executeRaw: async () => [
        { pid: 12345, query: 'CREATE INDEX CONCURRENTLY idx_chunks_embedding ON ...', application_name: 'gbrain' },
      ],
    } as never;
    const r = await checkActiveBuild(fakeEngine, 'idx_chunks_embedding');
    expect(r.active).toBe(true);
    expect(r.pid).toBe(12345);
    expect(r.application_name).toBe('gbrain');
  });

  test('query failure returns active: false (best-effort)', async () => {
    const fakeEngine = {
      kind: 'postgres' as const,
      executeRaw: async () => { throw new Error('permission denied'); },
    } as never;
    const r = await checkActiveBuild(fakeEngine, 'idx_chunks_embedding');
    expect(r.active).toBe(false);
  });
});

describe('isSupabaseAutoMaintenance', () => {
  test('true for application_name containing "supabase"', () => {
    expect(isSupabaseAutoMaintenance({ active: true, application_name: 'supabase-cron' })).toBe(true);
    expect(isSupabaseAutoMaintenance({ active: true, application_name: 'postgres-meta' })).toBe(true);
  });

  test('false for gbrain', () => {
    expect(isSupabaseAutoMaintenance({ active: true, application_name: 'gbrain-worker' })).toBe(false);
  });

  test('false when not active', () => {
    expect(isSupabaseAutoMaintenance({ active: false })).toBe(false);
  });
});

describe('dropZombieIndexes', () => {
  test('PGLite: no-op returns dropped: []', async () => {
    const fakeEngine = { kind: 'pglite' as const } as never;
    const r = await dropZombieIndexes(fakeEngine);
    expect(r.dropped).toEqual([]);
  });

  test('Postgres: no zombies returns dropped: []', async () => {
    const fakeEngine = {
      kind: 'postgres' as const,
      executeRaw: async () => [],
    } as never;
    const r = await dropZombieIndexes(fakeEngine);
    expect(r.dropped).toEqual([]);
  });

  test('Postgres: drops invalid indexes, names them in result', async () => {
    let dropCalls = 0;
    const fakeEngine = {
      kind: 'postgres' as const,
      executeRaw: async (sql: string) => {
        if (sql.includes('pg_stat_activity')) return []; // no active builds
        if (sql.includes('pg_index')) {
          return [
            { indexname: 'zombie_idx_a', tablename: 'content_chunks' },
            { indexname: 'zombie_idx_b', tablename: 'pages' },
          ];
        }
        if (sql.startsWith('DROP INDEX')) {
          dropCalls++;
          return [];
        }
        return [];
      },
    } as never;
    const r = await dropZombieIndexes(fakeEngine);
    expect(r.dropped).toEqual(['zombie_idx_a', 'zombie_idx_b']);
    expect(dropCalls).toBe(2);
  });

  test('Postgres: skips zombie when active build present', async () => {
    const fakeEngine = {
      kind: 'postgres' as const,
      executeRaw: async (sql: string) => {
        if (sql.includes('pg_stat_activity')) {
          return [{ pid: 555, query: 'CREATE INDEX zombie_idx_a ...', application_name: 'gbrain' }];
        }
        if (sql.includes('pg_index')) {
          return [{ indexname: 'zombie_idx_a', tablename: 'content_chunks' }];
        }
        return [];
      },
    } as never;
    const r = await dropZombieIndexes(fakeEngine);
    expect(r.dropped).toEqual([]);
  });

  test('Postgres: uses DROP INDEX CONCURRENTLY on reserved connection with lock_timeout and fails closed when pg_stat_activity is restricted', async () => {
    const reservedSqls: string[] = [];
    const okEngine = {
      kind: 'postgres' as const,
      executeRaw: async (sql: string) => {
        if (sql.includes('pg_index')) return [{ indexname: 'idx_chunks_embedding_halfvec', tablename: 'content_chunks' }];
        return [];
      },
      withReservedConnection: async <T>(fn: (c: { executeRaw: (s: string) => Promise<unknown[]> }) => Promise<T>) => {
        return fn({
          executeRaw: async (s: string) => { reservedSqls.push(s); return []; },
        });
      },
    } as never;
    const r1 = await dropZombieIndexes(okEngine);
    expect(r1.dropped).toEqual(['idx_chunks_embedding_halfvec']);
    expect(reservedSqls.some(s => s.includes('DROP INDEX CONCURRENTLY IF EXISTS "idx_chunks_embedding_halfvec"'))).toBe(true);
    expect(reservedSqls.some(s => s.includes("SET lock_timeout = '5s'"))).toBe(true);
    expect(reservedSqls.some(s => s === 'RESET lock_timeout')).toBe(true);

    // Idle other-role '<insufficient privilege>' in pg_stat_activity + clean 0-row
    // pg_stat_progress_create_index clears restricted so non-superuser zombie cleanup works
    const nonSuperDrops: string[] = [];
    const nonSuperIdleOtherRole = {
      kind: 'postgres' as const,
      executeRaw: async (sql: string) => {
        if (sql.includes('pg_index')) return [{ indexname: 'idx_chunks_embedding_halfvec', tablename: 'content_chunks' }];
        if (sql.includes('pg_stat_activity')) return [{ pid: 888, query: '<insufficient privilege>', application_name: null, state: null }];
        if (sql.includes('pg_stat_progress_create_index')) {
          expect(sql).toContain('datname = current_database()');
          return [];
        }
        if (sql.includes('DROP INDEX')) nonSuperDrops.push(sql);
        return [];
      },
    } as never;
    const rIdle = await dropZombieIndexes(nonSuperIdleOtherRole);
    expect(rIdle.dropped).toEqual(['idx_chunks_embedding_halfvec']);
    expect(nonSuperDrops.length).toBe(1);

    // Fail-closed when pg_stat_activity hides another backend's query AND progress view errors
    const restrictedDrops: string[] = [];
    const restrictedEngine = {
      kind: 'postgres' as const,
      executeRaw: async (sql: string) => {
        if (sql.includes('pg_index')) return [{ indexname: 'idx_chunks_embedding_halfvec', tablename: 'content_chunks' }];
        if (sql.includes('pg_stat_activity')) return [{ pid: 888, query: '<insufficient privilege>', application_name: null, state: null }];
        if (sql.includes('pg_stat_progress_create_index')) throw new Error('permission denied for view pg_stat_progress_create_index');
        if (sql.includes('DROP INDEX')) restrictedDrops.push(sql);
        return [];
      },
    } as never;
    const r2 = await dropZombieIndexes(restrictedEngine);
    expect(r2.dropped).toEqual([]);
    expect(restrictedDrops).toEqual([]);

    // Detects active build via pg_stat_progress_create_index even if pg_stat_activity did not match query text
    const progDrops: string[] = [];
    const progEngine = {
      kind: 'postgres' as const,
      executeRaw: async (sql: string) => {
        if (sql.includes('pg_index')) return [{ indexname: 'idx_chunks_embedding_halfvec', tablename: 'content_chunks' }];
        if (sql.includes('pg_stat_progress_create_index')) return [{ pid: 999, command: 'CREATE INDEX CONCURRENTLY' }];
        if (sql.includes('DROP INDEX')) progDrops.push(sql);
        return [];
      },
    } as never;
    const r3 = await dropZombieIndexes(progEngine);
    expect(r3.dropped).toEqual([]);
    expect(progDrops).toEqual([]);

    // PG16/17 hidden rows clear restricted on clean 0-row progress view, and fail closed on progress error or index_relid: null
    const pg16IdleCleared = await checkActiveBuild({
      kind: 'postgres' as const,
      executeRaw: async (sql: string) => sql.includes('pg_stat_activity') ? [{ pid: 777, query: '<insufficient privilege>', application_name: null, state: null }] : [],
    } as never, 'idx_chunks_embedding_halfvec');
    expect(pg16IdleCleared).toEqual({ active: false });

    const pg16ProgError = await checkActiveBuild({
      kind: 'postgres' as const,
      executeRaw: async (sql: string) => {
        if (sql.includes('pg_stat_activity')) return [{ pid: 777, query: '<insufficient privilege>', application_name: null, state: null }];
        if (sql.includes('pg_stat_progress_create_index')) throw new Error('permission denied');
        return [];
      },
    } as never, 'idx_chunks_embedding_halfvec');
    expect(pg16ProgError).toEqual({ active: false, restricted: true });

    const progNullRelid = await checkActiveBuild({
      kind: 'postgres' as const,
      executeRaw: async (sql: string) => sql.includes('pg_stat_progress_create_index') ? [{ pid: 778, command: 'CREATE INDEX', index_relid: null }] : [],
    } as never, 'idx_chunks_embedding_halfvec');
    expect(progNullRelid).toEqual({ active: false, restricted: true });

    // Even if pg_stat_activity returned [], an unreadable pg_stat_progress_create_index fails closed
    const progDeniedEmptyAct = await checkActiveBuild({
      kind: 'postgres' as const,
      executeRaw: async (sql: string) => {
        if (sql.includes('pg_stat_progress_create_index')) throw new Error('permission denied for view pg_stat_progress_create_index');
        return [];
      },
    } as never, 'idx_chunks_embedding_halfvec');
    expect(progDeniedEmptyAct).toEqual({ active: false, restricted: true });

    // Transaction-mode pooler (prepare === false) skips session SET lock_timeout in dropZombieIndexes
    const txSqls: string[] = [];
    const txEngine = {
      kind: 'postgres' as const,
      sql: { options: { prepare: false } },
      executeRaw: async (sql: string) => {
        if (sql.includes('pg_index')) return [{ indexname: 'idx_chunks_embedding_halfvec', tablename: 'content_chunks' }];
        if (sql.startsWith('DROP INDEX')) txSqls.push(sql);
        return [];
      },
      withReservedConnection: async () => { throw new Error('must not send session SET lock_timeout over tx pooler'); },
    } as never;
    const r4 = await dropZombieIndexes(txEngine);
    expect(r4.dropped).toEqual(['idx_chunks_embedding_halfvec']);
    expect(txSqls).toEqual(['DROP INDEX CONCURRENTLY IF EXISTS "idx_chunks_embedding_halfvec"']);

    // B2: short_lived dual-pool uses openDedicatedDdlClient() and never falls back to withReservedConnection/this.sql
    const dedicatedDrops: string[] = [];
    let closedDedicated = false;
    const dualEngine = {
      kind: 'postgres' as const,
      sql: { options: { prepare: false } },
      executeRaw: async (sql: string) => {
        if (sql.includes('pg_index')) return [{ indexname: 'idx_chunks_embedding_halfvec', tablename: 'content_chunks' }];
        return [];
      },
      withReservedConnection: async () => { throw new Error('must prefer openDedicatedDdlClient'); },
      connectionManager: {
        isDualPoolActive: () => true,
        hasDirectDdlRoute: () => true,
        openDedicatedDdlClient: async () => ({
          sql: {
            options: { prepare: true },
            reserve: async () => ({
              unsafe: async (s: string) => { dedicatedDrops.push(s); return []; },
              release: () => {},
            }),
          },
          close: async () => { closedDedicated = true; },
        }),
      },
    } as never;
    const r5 = await dropZombieIndexes(dualEngine);
    expect(r5.dropped).toEqual(['idx_chunks_embedding_halfvec']);
    expect(closedDedicated).toBe(true);
    expect(dedicatedDrops.some(s => s.includes("SET lock_timeout = '5s'"))).toBe(true);
    expect(dedicatedDrops.some(s => s.includes('DROP INDEX CONCURRENTLY IF EXISTS "idx_chunks_embedding_halfvec"'))).toBe(true);
  });
});

describe('dropAndRebuild — A3 atomic-swap', () => {
  test('PGLite: no-op returns rebuilt: false', async () => {
    const fakeEngine = { kind: 'pglite' as const } as never;
    const spec: IndexSpec = {
      name: 'idx_chunks_embedding',
      table: 'content_chunks',
      column: 'embedding',
      using: 'hnsw (embedding vector_cosine_ops)',
    };
    const r = await dropAndRebuild(fakeEngine, spec, { reason: 'test' });
    expect(r.rebuilt).toBe(false);
  });

  test('Postgres: bails when active build present (without --force)', async () => {
    const fakeEngine = {
      kind: 'postgres' as const,
      executeRaw: async (sql: string) => {
        if (sql.includes('pg_stat_activity')) {
          return [{ pid: 555, query: 'CREATE INDEX idx_chunks_embedding...', application_name: 'supabase' }];
        }
        return [];
      },
      withReservedConnection: async () => { throw new Error('should not be called'); },
      transaction: async () => { throw new Error('should not be called'); },
    } as never;
    const spec: IndexSpec = {
      name: 'idx_chunks_embedding',
      table: 'content_chunks',
      column: 'embedding',
      using: 'hnsw (embedding vector_cosine_ops)',
    };
    const r = await dropAndRebuild(fakeEngine, spec, { reason: 'auto' });
    expect(r.rebuilt).toBe(false);
  });

  test('temp name format: <name>_rebuild_<unix-ms>', async () => {
    let executedSql = '';
    const swap: string[] = [];
    const fakeEngine = {
      kind: 'postgres' as const,
      executeRaw: async () => [], // no active build
      withReservedConnection: async (fn: any) => fn({
        executeRaw: async (sql: string) => {
          executedSql = sql;
          return [];
        },
      }),
      transaction: async (fn: any) => {
        // The swap goes through the transaction engine's executeRaw, never its driver handle.
        await fn({ executeRaw: async (sql: string) => { swap.push(sql); return []; } });
      },
    } as never;
    const spec: IndexSpec = {
      name: 'idx_chunks_embedding',
      table: 'content_chunks',
      column: 'embedding',
      using: 'hnsw (embedding vector_cosine_ops)',
    };
    const r = await dropAndRebuild(fakeEngine, spec, { reason: 'test' });
    expect(r.rebuilt).toBe(true);
    expect(r.tempName).toMatch(/^idx_chunks_embedding_rebuild_\d+$/);
    expect(executedSql).toContain('CREATE INDEX CONCURRENTLY');
    expect(executedSql).toContain(r.tempName);
    expect(swap).toEqual(['DROP INDEX IF EXISTS idx_chunks_embedding', `ALTER INDEX ${r.tempName} RENAME TO idx_chunks_embedding`]);
  });
});
