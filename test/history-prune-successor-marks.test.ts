/**
 * After a prune of saved versions, `successor_pruned` is set on exactly the kept version before each removed one, and
 * finding those versions reads the page's history once, however many versions were removed.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  1. Contract: after `gbrain history prune` or a holding-page prune, a kept version is marked `successor_pruned` iff a
 *     removed version of its page had it as the newest kept version with a lower id; marks from earlier prunes stay; no
 *     other page's versions change; and the marking statement scans `page_versions` a fixed number of times.
 *  2. Regression: the statement ran `SELECT max(id) ... WHERE id < d.id` once per removed version. With the oldest
 *     versions removed, each run walked every older row, deleted ones included: pruning a page of 20,000 versions to 5
 *     spent 77 s in this one statement while holding the page lock. The scan-count tests fail on master.
 *  3. Existing coverage: pages-prune-history-9737 and first-day-fact-bindings check which versions are removed and that
 *     the page's gap is stamped, and page-change-reason-gbra217 sets the mark by hand to test its readers. None checks
 *     which rows a prune marks.
 *  4. Seam: none. The statement is taken from the prune functions through a wrapper over the transaction's `executeRaw`,
 *     which runs it under EXPLAIN ANALYZE; the expected marks are computed in the test from the ids before the prune.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { pruneHoldingPageVersions } from '../src/core/engine-sql/version-prune.ts';
import { pruneInlineVersionsById } from '../src/core/page-state/versions.ts';
import { testBackends } from './helpers/test-backends.ts';

interface PlanNode { 'Node Type': string; 'Relation Name'?: string; 'Actual Loops'?: number; Plans?: PlanNode[] }
interface Version { id: number; page_id: number; marked: boolean }

/** How many times the plan started a scan of `page_versions`. */
function versionScans(node: PlanNode): number {
  const own = node['Relation Name'] === 'page_versions' && node['Node Type'] !== 'ModifyTable' ? node['Actual Loops'] ?? 0 : 0;
  return own + (node.Plans ?? []).reduce((sum, child) => sum + versionScans(child), 0);
}

/** `tx`, with the statement that marks pruned successors run under EXPLAIN ANALYZE (which executes it) and its scans recorded. */
function explainingMarks(tx: BrainEngine, scans: number[]): BrainEngine {
  const spy = Object.create(tx) as BrainEngine;
  spy.executeRaw = (async (text: string, params?: unknown[]) => {
    if (!text.includes('SET successor_pruned = true')) return tx.executeRaw(text, params);
    const [row] = await tx.executeRaw<{ 'QUERY PLAN': unknown }>(`EXPLAIN (ANALYZE, FORMAT JSON) ${text}`, params);
    const raw = row!['QUERY PLAN'];
    const plan = (typeof raw === 'string' ? JSON.parse(raw) : raw) as Array<{ Plan: PlanNode }>;
    scans.push(versionScans(plan[0]!.Plan));
    return [];
  }) as BrainEngine['executeRaw'];
  return spy;
}

for (const backend of testBackends()) describe(`marks left by a version prune (${backend})`, () => {
  let engine: BrainEngine;

  beforeAll(async () => {
    if (backend === 'postgres') {
      const { setupDB, getEngine } = await import('./e2e/helpers.ts');
      await setupDB();
      engine = getEngine();
    } else {
      engine = new PGLiteEngine();
      await engine.connect({});
      await engine.initSchema();
    }
  }, 240_000);

  afterAll(async () => {
    if (backend === 'postgres') await (await import('./e2e/helpers.ts')).teardownDB();
    else await engine.disconnect();
  });

  beforeEach(async () => {
    await engine.executeRaw(`DELETE FROM pages WHERE slug LIKE 'notes/prune-marks-%'`);
  });

  const addPage = async (name: string) => {
    const [row] = await engine.executeRaw<{ id: number }>(`INSERT INTO pages (slug, source_id, type, title, compiled_truth, frontmatter)
      VALUES ($1, 'default', 'note', $1, 'Synthetic body', '{}'::jsonb) RETURNING id`, [`notes/prune-marks-${name}`]);
    return Number(row!.id);
  };
  /**
   * `rounds` saved versions for each page, the pages taking turns so their ids interleave. Dates come in groups of four
   * equal values and run backwards, so neither a date nor a date with an id tie-break gives the order of the ids.
   */
  const addVersions = (pageIds: number[], rounds: number) => engine.executeRaw(`INSERT INTO page_versions (page_id, compiled_truth, snapshot_at)
    SELECT p.id, 'Synthetic version ' || r, timestamptz '2025-06-01' - (r / 4) * interval '1 day'
      FROM generate_series(1, $2::int) r CROSS JOIN unnest($1::int[]) WITH ORDINALITY AS p(id, turn)
     ORDER BY r, p.turn`, [pageIds, rounds]);
  const versions = async (): Promise<Version[]> => (await engine.executeRaw<Version>(`SELECT v.id, v.page_id, COALESCE(v.successor_pruned, false) AS marked
    FROM page_versions v JOIN pages p ON p.id = v.page_id WHERE p.slug LIKE 'notes/prune-marks-%' ORDER BY v.id`))
    .map(v => ({ id: Number(v.id), page_id: Number(v.page_id), marked: v.marked }));
  const idsOf = async (pageId: number) => (await versions()).filter(v => v.page_id === pageId).map(v => v.id);
  const prune = async (pageId: number, name: string, ids: number[], scans: number[] = []) => engine.transaction(tx =>
    pruneInlineVersionsById(explainingMarks(tx, scans), { pageId, sourceId: 'default', slug: `notes/prune-marks-${name}` }, ids));

  /** The table after `removed` leave `before`: each marks the newest remaining version of its page with a lower id. */
  const expected = (before: Version[], removed: number[]): Version[] => {
    const gone = new Set(removed);
    const after = before.filter(v => !gone.has(v.id)).map(v => ({ ...v }));
    for (const lost of before.filter(v => gone.has(v.id))) {
      const older = after.filter(v => v.page_id === lost.page_id && v.id < lost.id);
      if (older.length) older[older.length - 1]!.marked = true;
    }
    return after;
  };

  test('a prune marks the kept version before each removed one, and nothing else', async () => {
    const a = await addPage('a'), b = await addPage('b'), c = await addPage('c');
    await addVersions([a, b, c], 40);
    // A segmented version is never pruned here, and is the kept predecessor of the versions removed after it.
    await engine.executeRaw(`UPDATE page_versions SET body_storage = 'segmented', body_generation = 1, compiled_truth = NULL, timeline = NULL
      WHERE id = $1`, [(await idsOf(a))[20]]);
    // A mark an earlier prune left, on a version no removal below points at.
    await engine.executeRaw(`UPDATE page_versions SET successor_pruned = true WHERE id = $1`, [(await idsOf(c))[7]]);

    const rounds: Array<{ page: number; name: string; pick: (ids: number[]) => number[] }> = [
      { page: a, name: 'a', pick: ids => ids.filter((_, i) => i % 3 !== 0 && i !== 20) },
      { page: b, name: 'b', pick: ids => ids.slice(0, 25) },
      { page: b, name: 'b', pick: ids => ids.slice(4, 9) },
      { page: a, name: 'a', pick: ids => [ids[1]!, ids[ids.length - 1]!] },
      { page: b, name: 'b', pick: ids => [ids[0]!] },
    ];
    for (const round of rounds) {
      const before = await versions();
      const removed = round.pick(before.filter(v => v.page_id === round.page).map(v => v.id));
      expect(await prune(round.page, round.name, [...removed].reverse())).toBe(removed.length);
      expect(await versions()).toEqual(expected(before, removed));
    }
    expect((await versions()).filter(v => v.page_id === c)).toHaveLength(40);
  }, 120_000);

  test('a holding-page prune marks by the same rule', async () => {
    const a = await addPage('a'), b = await addPage('b');
    await addVersions([a, b], 30);
    // An older kept version that is not inline: the prune passes over it, so the removals above it must mark it.
    await engine.executeRaw(`UPDATE page_versions SET body_storage = 'segmented', body_generation = 1, compiled_truth = NULL, timeline = NULL
      WHERE id = $1`, [(await idsOf(a))[10]]);
    const before = await versions();
    expect(await engine.transaction(tx => pruneHoldingPageVersions(tx, a))).toBe(24);
    const left = new Set((await versions()).map(v => v.id));
    const removed = before.filter(v => !left.has(v.id)).map(v => v.id);
    expect(await versions()).toEqual(expected(before, removed));
    expect((await versions()).filter(v => v.marked)).toHaveLength(1);
  }, 120_000);

  test('gbrain history prune finds the versions to mark without a scan per removed version', async () => {
    const page = await addPage('long');
    await addVersions([page], 400);
    await engine.executeRaw('ANALYZE page_versions');
    const ids = await idsOf(page);
    const scans: number[] = [];
    expect(await prune(page, 'long', ids.slice(0, 300), scans)).toBe(300);
    expect(scans).toHaveLength(1);
    expect(scans[0], 'scans of page_versions to mark 300 removals').toBeLessThanOrEqual(10);
  }, 120_000);

  test('a holding-page prune finds the versions to mark without a scan per removed version', async () => {
    const page = await addPage('holding');
    await addVersions([page], 105);
    await engine.executeRaw('ANALYZE page_versions');
    const scans: number[] = [];
    expect(await engine.transaction(tx => pruneHoldingPageVersions(explainingMarks(tx, scans), page))).toBe(100);
    expect(scans).toHaveLength(1);
    expect(scans[0], 'scans of page_versions to mark 100 removals').toBeLessThanOrEqual(10);
  }, 120_000);
});
