/**
 * #11912: a Postgres deferred HNSW build (`gbrain migrate embeddings`, graduation to Postgres) ran at whatever
 * maintenance_work_mem its session had, 64 MB on a default server, so pgvector built most of a large graph on disk
 * (about 4x slower per vector), and gbrain's pools drop the NOTICE that says so. The build now says what the graph
 * needs when the session falls short, and raises its own session up to the budget in GBRAIN_HNSW_BUILD_MEMORY.
 *
 * Imports only buildDeferredAnnIndexes and drives it with a Postgres-shaped engine that records the reserved
 * connection's SQL, so the test runs without a database and fails against the build that never sized its session.
 */
import { describe, expect, test } from 'bun:test';
import { buildDeferredAnnIndexes } from '../src/core/embedding-ann-build.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { withEnv } from './helpers/with-env.ts';

const DEF = 'CREATE INDEX idx_chunks_embedding ON content_chunks USING hnsw (embedding vector_cosine_ops)';
const BUDGET_ENV = 'GBRAIN_HNSW_BUILD_MEMORY';

/** Megabytes of a Postgres size string, as pg_size_bytes reads it (enough for the sizes these tests use). */
const sizeMb = (size: string) => {
  const m = /^(\d+)\s*(MB|GB)$/i.exec(size);
  return m ? Number(m[1]) * (m[2]!.toUpperCase() === 'GB' ? 1024 : 1) : null;
};

/** 20,000 embedded 1,024-dim chunks: a graph of about 100 MB, past a default 64 MB session; `budget` is GBRAIN_HNSW_BUILD_MEMORY. */
const build = (sessionMb: number, budget: string | undefined) => withEnv({ [BUDGET_ENV]: budget }, () => buildWith(sessionMb));

async function buildWith(sessionMb: number) {
  const sql: string[] = [];
  const logs: string[] = [];
  let built = false;
  const conn = {
    executeRaw: async (text: string, params?: unknown[]) => {
      sql.push(text.replace(/\s+/g, ' ').trim());
      if (text.includes('atttypmod AS dims')) return [{ rows: 20_000, type: 'vector', dims: 1024 }];
      if (text.includes("current_setting('maintenance_work_mem')")) {
        const budget = String(params?.[0] ?? '');
        return [{ mb: sessionMb, budget_mb: budget ? sizeMb(budget) : null }];
      }
      if (text.startsWith('CREATE INDEX CONCURRENTLY')) built = true;
      return [];
    },
  };
  const engine = {
    kind: 'postgres',
    executeRaw: async (text: string) => (text.includes('indisvalid') && built ? [{ valid: true }] : []),
    withReservedConnection: async <T>(fn: (c: typeof conn) => Promise<T>) => fn(conn),
  } as unknown as BrainEngine;
  let pending = [{ name: 'idx_chunks_embedding', def: DEF }];
  const result = await buildDeferredAnnIndexes(engine, {
    targetDims: 1024,
    readPending: async () => pending,
    writePending: async next => { pending = next; },
    log: line => logs.push(line),
    monitorIntervalMs: 3_600_000,
  });
  const at = (pattern: RegExp) => sql.findIndex(s => pattern.test(s));
  return { result, sql, logs, at };
}

describe('Postgres deferred HNSW build memory (#11912)', () => {
  test('a session short of the graph says what the build needs and leaves the session alone without a budget', async () => {
    const { result, sql, logs } = await build(64, undefined);
    expect(result.built).toEqual(['idx_chunks_embedding']);
    expect(sql.some(s => s.startsWith('SET maintenance_work_mem'))).toBe(false);
    const warning = logs.find(l => l.includes('maintenance_work_mem'));
    expect(warning).toContain('20000 vectors');
    expect(warning).toContain('100 MB');
    expect(warning).toContain('64 MB');
    expect(warning).toContain(`${BUDGET_ENV}=1GB`);
  });

  test('a budget raises only the build session to what the graph needs, before the build, and restores it after', async () => {
    const { sql, logs, at } = await build(64, '4GB');
    expect(sql).toContain("SET maintenance_work_mem = '100MB'");
    expect(at(/^SET maintenance_work_mem/)).toBeLessThan(at(/^CREATE INDEX CONCURRENTLY/));
    expect(at(/^RESET maintenance_work_mem/)).toBeGreaterThan(at(/^CREATE INDEX CONCURRENTLY/));
    expect(logs.some(l => l.includes('maintenance_work_mem'))).toBe(false);
  });

  test('a budget below the graph raises the session to the budget and still says what the build needs', async () => {
    const { sql, logs } = await build(64, '80MB');
    expect(sql).toContain("SET maintenance_work_mem = '80MB'");
    expect(logs.find(l => l.includes('maintenance_work_mem'))).toContain('80 MB');
  });

  test('a session that already holds the graph is neither raised nor warned about', async () => {
    const { sql, logs } = await build(2048, '4GB');
    expect(sql.some(s => /^(SET|RESET) maintenance_work_mem/.test(s))).toBe(false);
    expect(logs.some(l => l.includes('maintenance_work_mem'))).toBe(false);
  });
});
