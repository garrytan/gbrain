/**
 * Windows normalized origin lookups (`assertSyncPageOrigin` in sync-origin.ts and
 * `assertOriginUnclaimed` in origin-guard.ts) filter on:
 *   `source_id = $1 AND lower(replace(source_path, chr(92), '/')) = ANY($2::text[])`
 *
 * Migration v350 adds `pages_source_lower_path_idx` without `deleted_at IS NULL` so
 * both live origin-guard checks and tombstone-aware sync-origin lookups use an Index Scan
 * (including under generic prepared plans) instead of scanning the entire `pages` table.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { freshBrainFactory } from './helpers/persistence-request-fixture.ts';
import { testBackends } from './helpers/test-backends.ts';

const databaseUrl = process.env.DATABASE_URL;
const INDEX_NAME = 'pages_source_lower_path_idx';

interface PlanNode {
  'Node Type'?: string;
  'Relation Name'?: string;
  'Index Name'?: string;
  Plans?: PlanNode[];
}

function walkPlan(node: PlanNode | undefined, out: PlanNode[] = []): PlanNode[] {
  if (!node) return out;
  out.push(node);
  for (const child of node.Plans ?? []) walkPlan(child, out);
  return out;
}

for (const kind of testBackends()) {
  describe(`v350 ${INDEX_NAME} (${kind})`, () => {
    let factory: Awaited<ReturnType<typeof freshBrainFactory>>;

    beforeAll(async () => {
      factory = await freshBrainFactory(kind, databaseUrl);
    }, 120_000);

    afterAll(async () => {
      await factory?.dispose();
    });

    test('creates pages_source_lower_path_idx and plans Windows origin-lookup and origin-guard queries as index scans', async () => {
      const engine = await factory.fresh();
      const idxRows = await engine.executeRaw<{ indexname: string; indexdef: string }>(
        `SELECT indexname, indexdef FROM pg_indexes WHERE tablename = 'pages' AND indexname = $1`,
        [INDEX_NAME],
      );
      expect(idxRows).toHaveLength(1);
      expect(idxRows[0]!.indexdef.toLowerCase()).toContain("lower(replace(source_path, chr(92), '/'::text))");
      expect(idxRows[0]!.indexdef.toLowerCase()).not.toContain('deleted_at');

      // Seed enough pages (with mixed slashes, mixed case, and soft-deleted tombstones)
      // so the planner prefers an index scan over a sequential scan.
      await engine.executeRaw(
        `INSERT INTO sources (id, name) VALUES ('docs', 'Docs') ON CONFLICT (id) DO NOTHING`,
      );
      await engine.executeRaw(
        `INSERT INTO pages (slug, title, type, source_id, source_path, deleted_at)
         SELECT
           'docs/p-' || g::text,
           'Page ' || g::text,
           'note',
           'docs',
           CASE WHEN g % 2 = 0
                THEN 'Dept_' || (g % 10)::text || '\\2026\\File_' || g::text || '.md'
                ELSE 'Dept_' || (g % 10)::text || '/2026/File_' || g::text || '.md'
           END,
           CASE WHEN g % 20 = 0 THEN now() ELSE NULL END
         FROM generate_series(1, 2500) AS g`,
      );
      await engine.executeRaw('ANALYZE pages');

      // 1. sync-origin.ts Windows predicate (includes tombstones) — parameterized plan.
      const syncExplain = await engine.executeRaw<{ 'QUERY PLAN': Array<{ Plan: PlanNode }> }>(
        `EXPLAIN (FORMAT JSON)
         SELECT id, slug, source_path, deleted_at
         FROM pages
         WHERE source_id = $1 AND lower(replace(source_path, chr(92), '/')) = ANY($2::text[])`,
        ['docs', ['dept_0/2026/file_20.md']],
      );
      const syncNodes = walkPlan(syncExplain[0]?.['QUERY PLAN']?.[0]?.Plan);
      expect(syncNodes.some(n => n['Index Name'] === INDEX_NAME)).toBe(true);
      expect(syncNodes.some(n => n['Node Type'] === 'Seq Scan' && n['Relation Name'] === 'pages')).toBe(false);

      // Confirm tombstone row (g=20 -> deleted_at IS NOT NULL) is actually returned.
      const tombstoneHits = await engine.executeRaw<{ slug: string; deleted_at: unknown }>(
        `SELECT slug, deleted_at
         FROM pages
         WHERE source_id = $1 AND lower(replace(source_path, chr(92), '/')) = ANY($2::text[])`,
        ['docs', ['dept_0/2026/file_20.md']],
      );
      expect(tombstoneHits).toHaveLength(1);
      expect(tombstoneHits[0]!.deleted_at).not.toBeNull();

      // 2. origin-guard.ts Windows predicate (live pages only).
      const guardExplain = await engine.executeRaw<{ 'QUERY PLAN': Array<{ Plan: PlanNode }> }>(
        `EXPLAIN (FORMAT JSON)
         SELECT slug, source_path
         FROM pages
         WHERE source_id = $1 AND deleted_at IS NULL AND lower(replace(source_path, chr(92), '/')) = ANY($2::text[]) AND id <> $3
         ORDER BY slug`,
        ['docs', ['dept_3/2026/file_33.md'], -1],
      );
      const guardNodes = walkPlan(guardExplain[0]?.['QUERY PLAN']?.[0]?.Plan);
      expect(guardNodes.some(n => n['Index Name'] === INDEX_NAME)).toBe(true);
      expect(guardNodes.some(n => n['Node Type'] === 'Seq Scan' && n['Relation Name'] === 'pages')).toBe(false);

      // 3. Generic prepared plan check (Postgres switches to a generic plan after 5 executions;
      //    WHERE source_path IS NOT NULL must still be implied by strict lower(replace(...)) = ANY($2)).
      await engine.transaction(async tx => {
        await tx.executeRaw('SET LOCAL plan_cache_mode = force_generic_plan');
        await tx.executeRaw(
          `PREPARE win_origin_lookup (text, text[]) AS
           SELECT id, slug, source_path, deleted_at
           FROM pages
           WHERE source_id = $1 AND lower(replace(source_path, chr(92), '/')) = ANY($2::text[])`,
        );
        try {
          const genericExplain = await tx.executeRaw<{ 'QUERY PLAN': Array<{ Plan: PlanNode }> }>(
            `EXPLAIN (FORMAT JSON) EXECUTE win_origin_lookup('docs', ARRAY['dept_0/2026/file_20.md'])`,
          );
          const genericNodes = walkPlan(genericExplain[0]?.['QUERY PLAN']?.[0]?.Plan);
          expect(genericNodes.some(n => n['Index Name'] === INDEX_NAME)).toBe(true);
          expect(genericNodes.some(n => n['Node Type'] === 'Seq Scan' && n['Relation Name'] === 'pages')).toBe(false);
        } finally {
          await tx.executeRaw('DEALLOCATE win_origin_lookup');
        }
      });
    }, 60_000);
  });
}
