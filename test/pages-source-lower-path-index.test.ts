/**
 * #11202 (GST-6927): on Windows, `assertSyncPageOrigin`, `assertOriginUnclaimed`,
 * and `SYNC_STATEMENTS.origin_pages_folded` match `pages.source_path` with
 * `lower(replace(source_path, chr(92), '/')) = ANY($2::text[])`. Without an
 * expression index on `(source_id, lower(replace(source_path, chr(92), '/')))`
 * with `WHERE source_path IS NOT NULL`, every synced file scans every page of
 * the source twice (O(N^2) sync).
 *
 * The migration is found by name, never by hardcoded number, so renumbering on
 * landing keeps these assertions valid. PGLite runs in the unit lane; real
 * Postgres runs via test/e2e/pages-source-lower-path-index-postgres.test.ts.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { SYNC_STATEMENTS } from '../src/core/engine-sql/managed-sync-store.ts';
import { MIGRATIONS, runMigrations } from '../src/core/migrate.ts';
import { ORIGIN_UNCLAIMED_WIN32_SQL } from '../src/core/persistence/origin-guard.ts';
import { PAGES_SOURCE_LOWER_PATH_INDEX, SYNC_ORIGIN_PAGES_WIN32_SQL } from '../src/core/persistence/sync-origin.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { LATEST_SCHEMA_VERSION } from '../src/core/schema-migrations/latest.generated.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';

const MIGRATION_NAME = 'pages_source_lower_path_index';
const INDEX_NAME = PAGES_SOURCE_LOWER_PATH_INDEX.name;
const migration = MIGRATIONS.find(m => m.name === MIGRATION_NAME);

interface PlanNode {
  'Node Type': string;
  'Relation Name'?: string;
  'Index Name'?: string;
  'Actual Rows'?: number;
  'Actual Loops'?: number;
  'Rows Removed by Filter'?: number;
  Plans?: PlanNode[];
}

function flattenPlan(raw: PlanNode[] | string): PlanNode[] {
  const parsed = (typeof raw === 'string' ? JSON.parse(raw) : raw) as Array<{ Plan: PlanNode }>;
  const nodes: PlanNode[] = [];
  const walk = (node: PlanNode) => {
    nodes.push(node);
    node.Plans?.forEach(walk);
  };
  walk(parsed[0]!.Plan);
  return nodes;
}

async function explainDirect(engine: BrainEngine, sql: string, params: unknown[]): Promise<PlanNode[]> {
  return engine.transaction(async tx => {
    const [row] = await tx.executeRaw<{ 'QUERY PLAN': PlanNode[] | string }>(`EXPLAIN (ANALYZE, FORMAT JSON) ${sql}`, params);
    return flattenPlan(row!['QUERY PLAN']);
  });
}

async function explainGeneric(engine: BrainEngine, stmtName: string, paramTypes: string, sql: string, executeArgsSql: string): Promise<PlanNode[]> {
  return engine.transaction(async tx => {
    await tx.executeRaw('SET LOCAL plan_cache_mode = force_generic_plan');
    await tx.executeRaw(`PREPARE ${stmtName} (${paramTypes}) AS ${sql}`);
    try {
      const [row] = await tx.executeRaw<{ 'QUERY PLAN': PlanNode[] | string }>(`EXPLAIN (ANALYZE, FORMAT JSON) EXECUTE ${stmtName}(${executeArgsSql})`);
      return flattenPlan(row!['QUERY PLAN']);
    } finally {
      await tx.executeRaw(`DEALLOCATE ${stmtName}`);
    }
  });
}

function hasIndexNode(nodes: readonly PlanNode[], indexName: string): boolean {
  return nodes.some(n => (n['Node Type'] === 'Index Scan' || n['Node Type'] === 'Index Only Scan' || n['Node Type'] === 'Bitmap Index Scan') && n['Index Name'] === indexName);
}

function hasPagesSeqScan(nodes: readonly PlanNode[]): boolean {
  return nodes.some(n => n['Node Type'] === 'Seq Scan' && n['Relation Name'] === 'pages');
}

function pagesRowsExamined(nodes: readonly PlanNode[]): number {
  return nodes
    .filter(n => n['Relation Name'] === 'pages')
    .reduce((sum, n) => sum + ((n['Actual Rows'] ?? 0) + (n['Rows Removed by Filter'] ?? 0)) * (n['Actual Loops'] ?? 1), 0);
}

describe('#11202 Windows sync origin lower(path) expression index migration module', () => {
  test('is registered once in the online-index shape and stays DDL-only', () => {
    expect(MIGRATIONS.filter(m => m.name === MIGRATION_NAME)).toHaveLength(1);
    expect(migration).toMatchObject({ idempotent: true, transaction: false, sql: '' });
    // pregate-literal: LATEST_SCHEMA_VERSION=352 master's latest before this migration, so a renumber stays above it
    expect(migration!.version).toBeGreaterThan(352);
    expect(migration!.version).toBeLessThanOrEqual(LATEST_SCHEMA_VERSION);
    expect(typeof migration!.handler).toBe('function');
    expect(PAGES_SOURCE_LOWER_PATH_INDEX.sql).toContain("lower(replace(source_path, chr(92), '/'))");
    expect(PAGES_SOURCE_LOWER_PATH_INDEX.sql).toContain('WHERE source_path IS NOT NULL');
    expect(PAGES_SOURCE_LOWER_PATH_INDEX.sql).not.toMatch(/deleted_at\s+IS\s+NULL/i);
    expect(PAGES_SOURCE_LOWER_PATH_INDEX.sql).not.toMatch(/ALTER TABLE|ADD COLUMN|UPDATE /i);
  });

  test('keeps sync-origin, origin-guard, and managed-sync-store folded SQL aligned', () => {
    expect(SYNC_STATEMENTS.origin_pages_folded.sql).toBe(SYNC_ORIGIN_PAGES_WIN32_SQL);
    expect(ORIGIN_UNCLAIMED_WIN32_SQL).toContain("lower(replace(source_path,chr(92),'/'))=ANY($2::text[])");
  });

  test('fails without recording itself applied while another session builds the index', async () => {
    const engine = {
      kind: 'postgres',
      executeRaw: async (sql: string) => sql.includes('pg_stat_progress_create_index') ? [{ valid: false, building: true }] : [],
    } as unknown as BrainEngine;
    await expect(migration!.handler!(engine)).rejects.toThrow(`${INDEX_NAME} is being built by another session; rerun the migration once it finishes`);
  });
});

for (const backend of testBackends()) {
  describe(`[${backend}] #11202 pages_source_lower_path_idx lifecycle and query plans`, () => {
    let engine: BrainEngine;
    let closePostgres: (() => Promise<void>) | undefined;
    const SRC_A = `win-origin-a-${backend}`;
    const SRC_B = `win-origin-b-${backend}`;

    beforeAll(async () => {
      if (backend === 'pglite') {
        engine = new PGLiteEngine();
        await engine.connect({});
        await engine.initSchema();
      } else {
        const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
        engine = pg.engine;
        closePostgres = pg.close;
      }
      await engine.executeRaw('INSERT INTO sources(id, name) VALUES ($1, $1), ($2, $2) ON CONFLICT DO NOTHING', [SRC_A, SRC_B]);
      // Synthetic 2,000-row corpus: mixed backslashes/slashes, mixed casing, 5% soft-deleted tombstones, plus NULL source_path rows.
      await engine.executeRaw(
        `INSERT INTO pages (source_id, slug, type, title, compiled_truth, source_path, deleted_at)
         SELECT
           CASE WHEN g <= 1800 THEN $1 ELSE $2 END,
           'docs/unit-' || (g % 10) || '/item-' || g,
           'note',
           'Synthetic Item ' || g,
           repeat('x', 900),
           CASE
             WHEN g % 25 = 0 THEN NULL
             WHEN g % 2 = 0 THEN 'Docs' || chr(92) || 'Unit_' || (g % 10) || chr(92) || '2026' || chr(92) || 'Item_' || g || '.md'
             ELSE 'Docs/Unit_' || (g % 10) || '/2026/Item_' || g || '.md'
           END,
           CASE WHEN g % 20 = 1 THEN now() - interval '1 hour' ELSE NULL END
         FROM generate_series(1, 2000) AS g`,
        [SRC_A, SRC_B],
      );
      await engine.executeRaw('ANALYZE pages');
    }, 180_000);

    afterAll(async () => {
      if (closePostgres) await closePostgres();
      else await engine?.disconnect();
    }, 60_000);

    test('initSchema creates a valid expression index without a deleted_at filter', async () => {
      const rows = await engine.executeRaw<{ indexdef: string; valid: boolean }>(
        `SELECT i.indexdef, x.indisvalid AS valid
           FROM pg_indexes i
           JOIN pg_index x ON x.indexrelid = to_regclass(i.indexname)
          WHERE i.tablename = 'pages' AND i.indexname = $1`,
        [INDEX_NAME],
      );
      expect(rows).toHaveLength(1);
      expect(rows[0]!.valid).toBe(true);
      expect(rows[0]!.indexdef).toContain("(source_id, lower(replace(source_path, chr(92), '/'::text)))");
      expect(rows[0]!.indexdef).toContain('WHERE (source_path IS NOT NULL)');
      expect(rows[0]!.indexdef).not.toContain('deleted_at');
    });

    test('assertSyncPageOrigin and assertOriginUnclaimed Windows lookups use the index under both custom and generic plans', async () => {
      // Live backslash row (g=42 -> Docs\Unit_2\2026\Item_42.md) + soft-deleted forward-slash tombstone (g=41 -> Docs/Unit_1/2026/Item_41.md).
      const targetLive = 'docs/unit_2/2026/item_42.md';
      const targetTombstone = 'docs/unit_1/2026/item_41.md';

      // Direct parameterized plans
      const originPlan = await explainDirect(engine, SYNC_ORIGIN_PAGES_WIN32_SQL, [SRC_A, [targetLive, targetTombstone]]);
      expect(hasIndexNode(originPlan, INDEX_NAME)).toBe(true);
      expect(hasPagesSeqScan(originPlan)).toBe(false);
      expect(pagesRowsExamined(originPlan)).toBeLessThanOrEqual(4);

      const guardPlan = await explainDirect(engine, ORIGIN_UNCLAIMED_WIN32_SQL, [SRC_A, [targetLive, targetTombstone], -1]);
      expect(hasIndexNode(guardPlan, INDEX_NAME)).toBe(true);
      expect(hasPagesSeqScan(guardPlan)).toBe(false);
      expect(pagesRowsExamined(guardPlan)).toBeLessThanOrEqual(4);

      // Generic prepared plans (plan_cache_mode = force_generic_plan)
      const originGeneric = await explainGeneric(
        engine,
        'win_sync_origin_probe',
        'text, text[]',
        SYNC_ORIGIN_PAGES_WIN32_SQL,
        `'${SRC_A}', ARRAY['${targetLive}', '${targetTombstone}']::text[]`,
      );
      expect(hasIndexNode(originGeneric, INDEX_NAME)).toBe(true);
      expect(hasPagesSeqScan(originGeneric)).toBe(false);
      expect(pagesRowsExamined(originGeneric)).toBeLessThanOrEqual(4);

      const guardGeneric = await explainGeneric(
        engine,
        'win_origin_guard_probe',
        'text, text[], integer',
        ORIGIN_UNCLAIMED_WIN32_SQL,
        `'${SRC_A}', ARRAY['${targetLive}', '${targetTombstone}']::text[], -1`,
      );
      expect(hasIndexNode(guardGeneric, INDEX_NAME)).toBe(true);
      expect(hasPagesSeqScan(guardGeneric)).toBe(false);
      expect(pagesRowsExamined(guardGeneric)).toBeLessThanOrEqual(4);

      // Semantic correctness: sync-origin returns BOTH live and tombstone across mixed case/slashes and isolates sources; origin-guard returns live only and excludes self id.
      const originRows = await engine.executeRaw<{ id: number; slug: string; source_path: string; deleted_at: unknown }>(
        SYNC_ORIGIN_PAGES_WIN32_SQL,
        [SRC_A, [targetLive, targetTombstone, 'docs/unit_2/2026/item_1802.md']],
      );
      expect(originRows.map(r => r.slug).sort()).toEqual(['docs/unit-1/item-41', 'docs/unit-2/item-42']);
      expect(originRows.find(r => r.slug === 'docs/unit-1/item-41')!.deleted_at).not.toBeNull();
      expect(originRows.find(r => r.slug === 'docs/unit-2/item-42')!.deleted_at).toBeNull();

      const liveId = originRows.find(r => r.slug === 'docs/unit-2/item-42')!.id;
      const guardOther = await engine.executeRaw<{ slug: string; source_path: string }>(
        ORIGIN_UNCLAIMED_WIN32_SQL,
        [SRC_A, [targetLive, targetTombstone], -1],
      );
      expect(guardOther.map(r => r.slug)).toEqual(['docs/unit-2/item-42']);

      const guardSelf = await engine.executeRaw<{ slug: string; source_path: string }>(
        ORIGIN_UNCLAIMED_WIN32_SQL,
        [SRC_A, [targetLive, targetTombstone], liveId],
      );
      expect(guardSelf).toEqual([]);
    });

    test('dropping the index forces full scan and re-running the migration restores indexed plans and online semantics', async () => {
      const targetLive = 'docs/unit_2/2026/item_42.md';

      // Re-running on an already-valid index is a no-op (keeps OID unchanged).
      const [oidBefore] = await engine.executeRaw<{ oid: string }>('SELECT to_regclass($1)::oid::text AS oid', [INDEX_NAME]);
      await migration!.handler!(engine);
      const [oidAfter] = await engine.executeRaw<{ oid: string }>('SELECT to_regclass($1)::oid::text AS oid', [INDEX_NAME]);
      expect(oidAfter?.oid).toBe(oidBefore?.oid);

      // Without the index, both Windows lookups scan every page of the source (either Seq Scan or idx_pages_source_id with Filter over all 1,800 rows).
      await engine.executeRaw(`DROP INDEX ${INDEX_NAME}`);
      const unindexedOrigin = await explainDirect(engine, SYNC_ORIGIN_PAGES_WIN32_SQL, [SRC_A, [targetLive]]);
      expect(hasIndexNode(unindexedOrigin, INDEX_NAME)).toBe(false);
      expect(pagesRowsExamined(unindexedOrigin)).toBeGreaterThanOrEqual(1800);

      const unindexedGuard = await explainDirect(engine, ORIGIN_UNCLAIMED_WIN32_SQL, [SRC_A, [targetLive], -1]);
      expect(hasIndexNode(unindexedGuard, INDEX_NAME)).toBe(false);
      expect(pagesRowsExamined(unindexedGuard)).toBeGreaterThanOrEqual(1800);

      // Upgrade replay via runMigrations rebuilds the index and restores schema version (un-spied so future migrations with SET/RESET stay unaffected).
      const latest = await engine.getConfig('version');
      await engine.setConfig('version', String(migration!.version - 1));
      await runMigrations(engine);
      expect(await engine.getConfig('version')).toBe(latest);

      // On Postgres, verify this migration's handler itself builds CONCURRENTLY with no session SET/RESET.
      if (backend === 'postgres') {
        await engine.executeRaw(`DROP INDEX ${INDEX_NAME}`);
        const reservedStatements: string[] = [];
        const reserve = engine.withReservedConnection.bind(engine);
        engine.withReservedConnection = (async (fn: Parameters<BrainEngine['withReservedConnection']>[0], opts?: Parameters<BrainEngine['withReservedConnection']>[1]) =>
          reserve(conn => fn({
            ...conn,
            executeRaw: async (sql: string, params?: unknown[]) => {
              reservedStatements.push(sql);
              return conn.executeRaw(sql, params);
            },
          }), opts)) as BrainEngine['withReservedConnection'];
        try {
          await migration!.handler!(engine);
        } finally {
          engine.withReservedConnection = reserve;
        }
        expect(reservedStatements.some(sql => sql.includes(`CREATE INDEX CONCURRENTLY IF NOT EXISTS ${INDEX_NAME}`))).toBe(true);
        expect(reservedStatements.filter(sql => /^(SET|RESET)\b/i.test(sql.trim()))).toEqual([]);
      }

      // On Postgres, verify an INVALID concurrent-build remnant is dropped and rebuilt valid.
      if (backend === 'postgres') {
        await engine.executeRaw(`UPDATE pg_index SET indisvalid = false WHERE indexrelid = '${INDEX_NAME}'::regclass`);
        const [invalidRow] = await engine.executeRaw<{ valid: boolean }>('SELECT indisvalid AS valid FROM pg_index WHERE indexrelid = to_regclass($1)', [INDEX_NAME]);
        expect(invalidRow?.valid).toBe(false);
        await migration!.handler!(engine);
        const [recoveredRow] = await engine.executeRaw<{ valid: boolean }>('SELECT indisvalid AS valid FROM pg_index WHERE indexrelid = to_regclass($1)', [INDEX_NAME]);
        expect(recoveredRow?.valid).toBe(true);
      }

      await engine.executeRaw('ANALYZE pages');
      const rebuiltOrigin = await explainDirect(engine, SYNC_ORIGIN_PAGES_WIN32_SQL, [SRC_A, [targetLive]]);
      expect(hasIndexNode(rebuiltOrigin, INDEX_NAME)).toBe(true);
      expect(hasPagesSeqScan(rebuiltOrigin)).toBe(false);
      expect(pagesRowsExamined(rebuiltOrigin)).toBeLessThanOrEqual(4);

      const rebuiltGuard = await explainDirect(engine, ORIGIN_UNCLAIMED_WIN32_SQL, [SRC_A, [targetLive], -1]);
      expect(hasIndexNode(rebuiltGuard, INDEX_NAME)).toBe(true);
      expect(hasPagesSeqScan(rebuiltGuard)).toBe(false);
      expect(pagesRowsExamined(rebuiltGuard)).toBeLessThanOrEqual(4);
    }, 120_000);
  });
}
