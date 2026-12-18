/**
 * #12127: markPrunedHistory computes successor_pruned in a single linear pass
 * (running-max window CTE over kept and pruned ids) instead of a correlated
 * max(id) subquery per removed id, shared by engine-sql/version-prune.ts and
 * page-state/versions.ts with zero schema changes.
 *
 * 1. Protects: exact successor_pruned and version_history_gap_at parity across
 *    --keep N, middle/run prunes, segmented versions, repeated prunes, full-page
 *    prunes, interleaved pages, holding-page prunes, and overlapping/duplicate
 *    pruned id inputs; O(1) page_versions scans in EXPLAIN ANALYZE on both
 *    PGLite and PostgreSQL.
 * 2. Fails when: markPrunedHistory regresses to per-deleted-id correlated
 *    subqueries (scan loops scale with pruned count) or drops/misplaces
 *    successor_pruned marks across pages or prune paths.
 * 3. Runs on PGLite and PostgreSQL when DATABASE_URL is set.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { applyHistoryPrune, planHistoryPrune } from '../src/core/page-state/history-prune.ts';
import { pruneInlineVersionsById } from '../src/core/page-state/versions.ts';
import { markPrunedHistory, pruneHoldingPageVersions } from '../src/core/engine-sql/version-prune.ts';
import { asOwner } from './helpers/owner-tier.ts';
import { testBackends } from './helpers/test-backends.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';

interface PlanNode {
  'Node Type'?: string;
  'Relation Name'?: string;
  'Actual Loops'?: number;
  Plans?: PlanNode[];
}

function parseExplainPlan(rows: Array<Record<string, unknown>>): PlanNode {
  const raw = rows[0]?.['QUERY PLAN'];
  const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
  const entry = Array.isArray(parsed) ? parsed[0] : parsed;
  if (!entry || typeof entry !== 'object' || !('Plan' in entry)) {
    throw new Error(`Unexpected EXPLAIN JSON shape: ${JSON.stringify(rows)}`);
  }
  return (entry as { Plan: PlanNode }).Plan;
}

function countTableScanLoops(node: PlanNode, relation: string): number {
  let loops = 0;
  if (node['Relation Name'] === relation && node['Node Type'] !== 'ModifyTable') {
    loops += Number(node['Actual Loops'] ?? 0);
  }
  if (Array.isArray(node.Plans)) {
    for (const child of node.Plans) loops += countTableScanLoops(child, relation);
  }
  return loops;
}

/** Pure oracle for the original correlated max(k.id) < d.id semantics. */
function expectedMarksAfterPrune(
  rowsBefore: Array<{ id: number; page_id: number; successor_pruned: boolean | null }>,
  pageId: number,
  prunedIds: readonly number[],
): Array<{ id: number; page_id: number; successor_pruned: boolean | null }> {
  const prunedSet = new Set(prunedIds);
  const keptForPage = rowsBefore
    .filter(r => r.page_id === pageId && !prunedSet.has(r.id))
    .map(r => r.id)
    .sort((a, b) => a - b);
  const newlyMarked = new Set<number>();
  for (const d of prunedIds) {
    let pred: number | null = null;
    for (const k of keptForPage) {
      if (k < d) pred = k;
      else break;
    }
    if (pred !== null) newlyMarked.add(pred);
  }
  return rowsBefore
    .filter(r => !(r.page_id === pageId && prunedSet.has(r.id)))
    .map(r => (r.page_id === pageId && newlyMarked.has(r.id) ? { ...r, successor_pruned: true } : r))
    .sort((a, b) => a.id - b.id);
}

for (const kind of testBackends()) {
  describe(`history prune linear successor-mark CTE (${kind})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;

    beforeAll(async () => {
      if (kind === 'postgres') {
        ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      } else {
        engine = new PGLiteEngine();
        await engine.connect({ engine: 'pglite' } as never);
        await engine.initSchema();
        close = () => engine.disconnect();
      }
    }, 120_000);

    afterAll(async () => {
      await close();
    });

    const put = (slug: string, body = 'body', type = 'note') =>
      asOwner(engine, tx => tx.putPage(slug, { type, title: slug, compiled_truth: body }));

    async function insertInlineVersion(pageId: number, label: string, snapshotAt?: string): Promise<number> {
      const [row] = await engine.executeRaw<{ id: number }>(
        `INSERT INTO page_versions (page_id, compiled_truth, frontmatter, timeline, title, type, tags, snapshot_at)
         VALUES ($1, $2, '{}'::jsonb, '', 'title', 'note', '[]'::jsonb, COALESCE($3::timestamptz, now()))
         RETURNING id`,
        [pageId, label, snapshotAt ?? null],
      );
      return Number(row!.id);
    }

    async function insertSegmentedVersion(pageId: number, generation: number, snapshotAt?: string): Promise<number> {
      const [row] = await engine.executeRaw<{ id: number }>(
        `INSERT INTO page_versions (page_id, compiled_truth, frontmatter, timeline, title, type, tags, body_storage, body_generation, body_bytes, content_hash, snapshot_at)
         VALUES ($1, NULL, '{}'::jsonb, NULL, 'title', 'note', '[]'::jsonb, 'segmented', $2, 1024, $3, COALESCE($4::timestamptz, now()))
         RETURNING id`,
        [pageId, generation, `hash-${generation}`, snapshotAt ?? null],
      );
      return Number(row!.id);
    }

    async function readVersionMarks(pageIds: number[]) {
      const rows = await engine.executeRaw<{ id: number; page_id: number; successor_pruned: boolean | null }>(
        'SELECT id, page_id, successor_pruned FROM page_versions WHERE page_id = ANY($1::int[]) ORDER BY id',
        [pageIds],
      );
      return rows.map(r => ({
        id: Number(r.id),
        page_id: Number(r.page_id),
        successor_pruned: r.successor_pruned === null ? null : Boolean(r.successor_pruned),
      }));
    }

    test('matches correlated predecessor oracle across interleaved pages, tied/out-of-order dates, segmented versions, repeated prunes, and full prune', async () => {
      const slugA = `notes/cte-oracle-a-${kind}`;
      const slugB = `notes/cte-oracle-b-${kind}`;
      const pageA = await put(slugA, 'live-a');
      const pageB = await put(slugB, 'live-b');
      const scope = [pageA.id, pageB.id];

      // Interleave versions of page A and page B with tied and out-of-order snapshot_at timestamps,
      // plus a segmented version in the middle of page A's history.
      const idsA: number[] = [];
      idsA.push(await insertInlineVersion(pageA.id, 'a0', '2026-01-10T00:00:00Z'));
      await insertInlineVersion(pageB.id, 'b0', '2026-01-10T00:00:00Z');
      idsA.push(await insertInlineVersion(pageA.id, 'a1', '2026-01-05T00:00:00Z'));
      idsA.push(await insertInlineVersion(pageA.id, 'a2', '2026-01-05T00:00:00Z'));
      await insertInlineVersion(pageB.id, 'b1', '2026-01-06T00:00:00Z');
      idsA.push(await insertInlineVersion(pageA.id, 'a3', '2026-01-12T00:00:00Z'));
      const segA = await insertSegmentedVersion(pageA.id, 1, '2026-01-08T00:00:00Z');
      idsA.push(segA);
      idsA.push(await insertInlineVersion(pageA.id, 'a4', '2026-01-11T00:00:00Z'));
      await insertInlineVersion(pageB.id, 'b2', '2026-01-11T00:00:00Z');
      idsA.push(await insertInlineVersion(pageA.id, 'a5', '2026-01-13T00:00:00Z'));
      idsA.push(await insertInlineVersion(pageA.id, 'a6', '2026-01-14T00:00:00Z'));
      idsA.push(await insertInlineVersion(pageA.id, 'a7', '2026-01-15T00:00:00Z'));

      let expected = await readVersionMarks(scope);

      // Step 1: prune the oldest two versions of page A (no kept predecessor -> 0 rows marked).
      const plan1 = await planHistoryPrune(engine, { slug: slugA, versionIds: [idsA[0]!, idsA[1]!] });
      expect(await applyHistoryPrune(engine, plan1)).toEqual({ pages: 1, versions: 2, unchanged_pages: 0 });
      expected = expectedMarksAfterPrune(expected, pageA.id, [idsA[0]!, idsA[1]!]);
      expect(await readVersionMarks(scope)).toEqual(expected);

      // Step 2: prune a contiguous run immediately after the segmented version (segA must be marked).
      const plan2 = await planHistoryPrune(engine, { slug: slugA, versionIds: [idsA[5]!, idsA[6]!] });
      expect(await applyHistoryPrune(engine, plan2)).toEqual({ pages: 1, versions: 2, unchanged_pages: 0 });
      expected = expectedMarksAfterPrune(expected, pageA.id, [idsA[5]!, idsA[6]!]);
      expect(await readVersionMarks(scope)).toEqual(expected);
      expect(expected.find(r => r.id === segA)?.successor_pruned).toBe(true);

      // Step 3: prune a version after an already-marked predecessor and another single middle version.
      const plan3 = await planHistoryPrune(engine, { slug: slugA, versionIds: [idsA[3]!, idsA[7]!] });
      expect(await applyHistoryPrune(engine, plan3)).toEqual({ pages: 1, versions: 2, unchanged_pages: 0 });
      expected = expectedMarksAfterPrune(expected, pageA.id, [idsA[3]!, idsA[7]!]);
      expect(await readVersionMarks(scope)).toEqual(expected);

      // Step 4: prune the remaining inline versions of page A via --keep 0 (segmented version stays).
      const plan4 = await planHistoryPrune(engine, { slug: slugA, keep: 0 });
      const applied4 = await applyHistoryPrune(engine, plan4);
      expect(applied4).toEqual({ pages: 1, versions: 2, unchanged_pages: 0 });
      expected = expectedMarksAfterPrune(expected, pageA.id, plan4.pages[0]!.version_ids);
      expect(await readVersionMarks(scope)).toEqual(expected);

      // Step 5: page B's versions and version_history_gap_at were never touched.
      const [pageARow] = await engine.executeRaw<{ gap: unknown }>('SELECT version_history_gap_at AS gap FROM pages WHERE id = $1', [pageA.id]);
      const [pageBRow] = await engine.executeRaw<{ gap: unknown }>('SELECT version_history_gap_at AS gap FROM pages WHERE id = $1', [pageB.id]);
      expect(pageARow!.gap).not.toBeNull();
      expect(pageBRow!.gap).toBeNull();
      expect((await readVersionMarks([pageB.id])).every(r => r.successor_pruned === null)).toBe(true);
    });

    test('markPrunedHistory handles empty input, duplicate ids, strict k.id < d.id boundary, and holding-page prune', async () => {
      const slug = `notes/cte-edges-${kind}`;
      const page = await put(slug, 'live');
      const v1 = await insertInlineVersion(page.id, 'v1');
      const v2 = await insertInlineVersion(page.id, 'v2');
      const v3 = await insertInlineVersion(page.id, 'v3');

      // Empty pruned list is a no-op and does not set version_history_gap_at.
      await engine.transaction(tx => markPrunedHistory(tx, page.id, []));
      const [beforeGap] = await engine.executeRaw<{ gap: unknown }>('SELECT version_history_gap_at AS gap FROM pages WHERE id = $1', [page.id]);
      expect(beforeGap!.gap).toBeNull();

      // Direct call with duplicate ids and an id still present in page_versions:
      // strict k.id < d.id must mark v1 (not v2 itself) when d = v2.
      await engine.transaction(tx => markPrunedHistory(tx, page.id, [v2, v2]));
      const marks = await readVersionMarks([page.id]);
      expect(marks).toEqual([
        { id: v1, page_id: page.id, successor_pruned: true },
        { id: v2, page_id: page.id, successor_pruned: null },
        { id: v3, page_id: page.id, successor_pruned: null },
      ]);
      const [afterGap] = await engine.executeRaw<{ gap: unknown }>('SELECT version_history_gap_at AS gap FROM pages WHERE id = $1', [page.id]);
      expect(afterGap!.gap).not.toBeNull();
    });

    test('versions.ts pruneInlineVersionsById (--keep 5 on 305 versions) scans page_versions O(1) times under EXPLAIN ANALYZE', async () => {
      const slug = `notes/cte-plan-keep-${kind}`;
      const noiseSlug = `notes/cte-plan-noise-${kind}`;
      const page = await put(slug, 'live');
      const noise = await put(noiseSlug, 'noise');

      await engine.executeRaw(
        `INSERT INTO page_versions (page_id, compiled_truth, frontmatter, timeline, title, type, tags)
         SELECT $1, 'v-' || g, '{}'::jsonb, '', 'title', 'note', '[]'::jsonb FROM generate_series(1, 305) g`,
        [page.id],
      );
      await engine.executeRaw(
        `INSERT INTO page_versions (page_id, compiled_truth, frontmatter, timeline, title, type, tags)
         SELECT $1, 'n-' || g, '{}'::jsonb, '', 'title', 'note', '[]'::jsonb FROM generate_series(1, 200) g`,
        [noise.id],
      );
      await engine.executeRaw('ANALYZE page_versions');

      const plan = await planHistoryPrune(engine, { slug, keep: 5 });
      expect(plan.totals.versions).toBe(300);

      let explainPlan: PlanNode | null = null;
      const deleted = await engine.transaction(async tx => {
        const spyTx = Object.create(tx) as BrainEngine;
        spyTx.executeRaw = (async <T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]> => {
          if (sql.includes('successor_pruned')) {
            const rows = await tx.executeRaw<Record<string, unknown>>(`EXPLAIN (ANALYZE, FORMAT JSON) ${sql}`, params);
            explainPlan = parseExplainPlan(rows);
            return [];
          }
          return tx.executeRaw<T>(sql, params);
        }) as BrainEngine['executeRaw'];
        return pruneInlineVersionsById(
          spyTx,
          { pageId: page.id, sourceId: 'default', slug, keep: 5 },
          plan.pages[0]!.version_ids,
        );
      });

      expect(deleted).toBe(300);
      expect(explainPlan).not.toBeNull();
      const scanLoops = countTableScanLoops(explainPlan!, 'page_versions');
      expect(scanLoops).toBeLessThanOrEqual(4);

      const remaining = await readVersionMarks([page.id]);
      expect(remaining).toHaveLength(5);
      expect(remaining.every(r => r.successor_pruned === null)).toBe(true);
    }, 60_000);

    test('both versions.ts (interleaved prune) and engine-sql/version-prune.ts (holding-page prune) scan page_versions O(1) times', async () => {
      // Part A: interleaved deletions via page-state/versions.ts pruneInlineVersionsById (125 kept predecessors marked).
      const slugInterleaved = `notes/cte-plan-interleaved-${kind}`;
      const pageInterleaved = await put(slugInterleaved, 'live');
      const inserted = await engine.executeRaw<{ id: number }>(
        `INSERT INTO page_versions (page_id, compiled_truth, frontmatter, timeline, title, type, tags)
         SELECT $1, 'iv-' || g, '{}'::jsonb, '', 'title', 'note', '[]'::jsonb FROM generate_series(1, 250) g
         RETURNING id`,
        [pageInterleaved.id],
      );
      const allIds = inserted.map(r => Number(r.id)).sort((a, b) => a - b);
      const toPrune = allIds.filter((_, idx) => idx % 2 === 1); // 125 even-1-based positions removed -> 125 predecessors marked
      const beforeInterleaved = await readVersionMarks([pageInterleaved.id]);
      await engine.executeRaw('ANALYZE page_versions');

      let interleavedPlan: PlanNode | null = null;
      const deletedInterleaved = await engine.transaction(async tx => {
        const spyTx = Object.create(tx) as BrainEngine;
        spyTx.executeRaw = (async <T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]> => {
          if (sql.includes('successor_pruned')) {
            const rows = await tx.executeRaw<Record<string, unknown>>(`EXPLAIN (ANALYZE, FORMAT JSON) ${sql}`, params);
            interleavedPlan = parseExplainPlan(rows);
            return [];
          }
          return tx.executeRaw<T>(sql, params);
        }) as BrainEngine['executeRaw'];
        return pruneInlineVersionsById(
          spyTx,
          { pageId: pageInterleaved.id, sourceId: 'default', slug: slugInterleaved },
          toPrune,
        );
      });

      expect(deletedInterleaved).toBe(125);
      expect(interleavedPlan).not.toBeNull();
      expect(countTableScanLoops(interleavedPlan!, 'page_versions')).toBeLessThanOrEqual(4);
      expect(await readVersionMarks([pageInterleaved.id])).toEqual(
        expectedMarksAfterPrune(beforeInterleaved, pageInterleaved.id, toPrune),
      );

      // Part B: holding-page prune via engine-sql/version-prune.ts (100 oldest pruned out of 120, keeping 1 segmented older row to mark).
      const slugHolding = `notes/cte-plan-holding-${kind}`;
      const pageHolding = await put(slugHolding, 'live');
      const segHead = await insertSegmentedVersion(pageHolding.id, 1);
      await engine.executeRaw(
        `INSERT INTO page_versions (page_id, compiled_truth, frontmatter, timeline, title, type, tags)
         SELECT $1, 'hv-' || g, '{}'::jsonb, '', 'title', 'note', '[]'::jsonb FROM generate_series(1, 120) g`,
        [pageHolding.id],
      );
      await engine.executeRaw('ANALYZE page_versions');

      let holdingPlan: PlanNode | null = null;
      const deletedHolding = await engine.transaction(async tx => {
        const spyTx = Object.create(tx) as BrainEngine;
        spyTx.executeRaw = (async <T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]> => {
          if (sql.includes('successor_pruned')) {
            const rows = await tx.executeRaw<Record<string, unknown>>(`EXPLAIN (ANALYZE, FORMAT JSON) ${sql}`, params);
            holdingPlan = parseExplainPlan(rows);
            return [];
          }
          return tx.executeRaw<T>(sql, params);
        }) as BrainEngine['executeRaw'];
        return pruneHoldingPageVersions(spyTx, pageHolding.id);
      });

      expect(deletedHolding).toBe(100);
      expect(holdingPlan).not.toBeNull();
      expect(countTableScanLoops(holdingPlan!, 'page_versions')).toBeLessThanOrEqual(4);
      const holdingMarks = await readVersionMarks([pageHolding.id]);
      expect(holdingMarks).toHaveLength(21); // 1 segmented + 20 remaining inline
      expect(holdingMarks.find(r => r.id === segHead)?.successor_pruned).toBe(true);
      expect(holdingMarks.filter(r => r.id !== segHead).every(r => r.successor_pruned === null)).toBe(true);
    }, 60_000);
  });
}
