/**
 * Caller SQL pins for the Exact-21 members 7a adds (handoff EMBER-p7r3-split-lean).
 * These statements are captured from the engine-sql leaves the master callers
 * ran through `executeRaw`; the drain's `sqlFragment` render renumbers the
 * spliced predicates (same predicate, same binds semantics) as on the Own-33 move.
 */
import { expect, test } from 'bun:test';
import * as factsPurge from '../src/core/engine-sql/facts-purge.ts';

type Raw = Parameters<typeof factsPurge.settleFactsReconcile>[0];
type Call = { text: string; params: unknown[] };
function recorder(rows: unknown[][] = []): { raw: Raw; calls: Call[] } {
  const calls: Call[] = [];
  const raw = (async (text: string, params: unknown[] = []) => { calls.push({ text, params }); return rows.shift() ?? []; }) as unknown as Raw;
  return { raw, calls };
}

test('settleFactsReconcile retains its master statement and bind vector', async () => {
  const { raw, calls } = recorder([[]]);
  await factsPurge.settleFactsReconcile(raw, 'src', 'notes/a', 'complete', null);
  expect(calls).toEqual([{ text: `INSERT INTO page_facts_reconcile AS r (page_id, reconciled_revision, reconciled_at, outcome, attempted_revision, attempted_at)
     SELECT p.id, CASE WHEN $3 = 'complete' THEN p.knowledge_revision END, CASE WHEN $3 = 'complete' THEN now() END,
            $3, p.knowledge_revision, now()
       FROM pages p
      WHERE p.source_id = $1 AND p.slug = $2 AND p.deleted_at IS NULL
        AND ($5::boolean OR p.knowledge_revision IS NOT DISTINCT FROM $4::uuid)
     ON CONFLICT (page_id) DO UPDATE SET
       reconciled_revision = CASE WHEN EXCLUDED.outcome = 'complete' THEN EXCLUDED.reconciled_revision ELSE r.reconciled_revision END,
       reconciled_at = CASE WHEN EXCLUDED.outcome = 'complete' THEN EXCLUDED.reconciled_at ELSE r.reconciled_at END,
       outcome = EXCLUDED.outcome,
       attempted_revision = EXCLUDED.attempted_revision,
       attempted_at = EXCLUDED.attempted_at`, params: ['src', 'notes/a', 'complete', null, false] }]);
});

test('settleFactsReconcile at a read revision binds the revision and the exact-match flag', async () => {
  const { raw, calls } = recorder([[]]);
  await factsPurge.settleFactsReconcile(raw, 'src', 'notes/a', 'deferred', 'r1');
  expect(calls[0]!.params).toEqual(['src', 'notes/a', 'deferred', 'r1', false]);
  await factsPurge.settleFactsReconcile(raw, 'src', 'notes/a', 'deferred');
  expect(calls[1]!.params).toEqual(['src', 'notes/a', 'deferred', null, true]);
});

test('lockReconcileRevision retains its master statement and bind vector', async () => {
  const { raw, calls } = recorder([[{ knowledge_revision: 'r1' }]]);
  await factsPurge.lockReconcileRevision(raw, 'src', 'notes/a', 'r1');
  expect(calls).toEqual([{ text: 'SELECT knowledge_revision FROM pages WHERE source_id = $1 AND slug = $2 AND deleted_at IS NULL FOR SHARE', params: ['src', 'notes/a'] }]);
});

test('selectFactsReconcileDrain retains its master statements, predicates and bind vector', async () => {
  const { raw, calls } = recorder([[{ slug: 'notes/a' }]]);
  await factsPurge.selectFactsReconcileDrain(raw, 'src', 7);
  expect(calls).toHaveLength(2);
  expect(calls[0]).toEqual({ text: `INSERT INTO page_facts_reconcile AS r (page_id, reconciled_revision, reconciled_at, outcome, attempted_revision, attempted_at)
     SELECT p.id, p.knowledge_revision, now(), 'complete', p.knowledge_revision, now()
       FROM pages p LEFT JOIN page_facts_reconcile r ON r.page_id = p.id
      WHERE p.source_id = $1 AND p.deleted_at IS NULL AND (r.page_id IS NULL OR r.reconciled_revision IS DISTINCT FROM p.knowledge_revision)
        AND p.compiled_truth NOT LIKE $2 AND p.timeline NOT LIKE $3
        AND NOT EXISTS (SELECT 1 FROM facts f
  WHERE f.source_id = p.source_id AND f.source_markdown_slug = p.slug AND f.row_num IS NOT NULL)
      ORDER BY p.id
      LIMIT $4
     ON CONFLICT (page_id) DO UPDATE SET
       reconciled_revision = EXCLUDED.reconciled_revision, reconciled_at = EXCLUDED.reconciled_at,
       outcome = EXCLUDED.outcome, attempted_revision = EXCLUDED.attempted_revision, attempted_at = EXCLUDED.attempted_at`, params: ['src', '%<!--- gbrain:facts:begin -->%', '%<!--- gbrain:facts:begin -->%', 10_000] });
  expect(calls[1]).toEqual({ text: `SELECT p.slug FROM pages p LEFT JOIN page_facts_reconcile r ON r.page_id = p.id
      WHERE p.source_id = $1 AND p.deleted_at IS NULL AND (r.page_id IS NULL OR r.reconciled_revision IS DISTINCT FROM p.knowledge_revision) AND NOT COALESCE(r.outcome = 'invalid' AND r.attempted_revision IS NOT DISTINCT FROM p.knowledge_revision, false)
      ORDER BY r.attempted_at ASC NULLS FIRST, p.id ASC
      LIMIT $2`, params: ['src', 7] });
});
