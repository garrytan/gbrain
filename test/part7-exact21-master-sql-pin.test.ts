/**
 * Caller SQL pins for the Exact-21 members 7a adds (handoff EMBER-p7r3-split-lean).
 * These statements are captured from the engine-sql leaves the master callers
 * ran through `executeRaw`; the drain's `sqlFragment` render renumbers the
 * spliced predicates (same predicate, same binds semantics) as on the Own-33 move.
 */
import { expect, test } from 'bun:test';
import * as factsPurge from '../src/core/engine-sql/facts-purge.ts';
import * as repairApplies from '../src/core/engine-sql/repair-applies.ts';
import * as takesReads from '../src/core/engine-sql/takes-reads.ts';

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

// The 7.4 repair members (engine-sql/repair-applies.ts) and the 7.5 takes member (engine-sql/takes-reads.ts):
// the statements the master repair callers ran through `executeRaw`, pinned byte-identical.

test('supersedeDuplicateFacts retains its master statement and bind vector', async () => {
  const { raw, calls } = recorder([[{ id: 7 }]]);
  await repairApplies.supersedeDuplicateFacts(raw, 'src', [3, 5], 9, 'private', 'fp');
  expect(calls).toEqual([{ text: `UPDATE facts SET expired_at = now(), superseded_by = $3
        WHERE source_id = $1 AND id = ANY($2::bigint[]) AND expired_at IS NULL AND superseded_by IS NULL
          AND visibility = $4 AND gbrain_fact_fingerprint(fact) = $5
          AND EXISTS (SELECT 1 FROM facts k WHERE k.source_id = $1 AND k.id = $3 AND k.expired_at IS NULL)
        RETURNING id`, params: ['src', [3, 5], 9, 'private', 'fp'] }]);
});

test('linkStruckDuplicateFacts retains its master statement and bind vector', async () => {
  const { raw, calls } = recorder([[{ id: 7 }]]);
  await repairApplies.linkStruckDuplicateFacts(raw, 'src', [3, 5], 9);
  expect(calls).toEqual([{ text: `UPDATE facts SET superseded_by = $3 WHERE source_id = $1 AND id = ANY($2::bigint[]) AND expired_at IS NOT NULL AND superseded_by IS NULL
      RETURNING id`, params: ['src', [3, 5], 9] }]);
});

test('restoreExtractorFact retains its master statement and bind vector', async () => {
  const { raw, calls } = recorder([[{ id: 7 }]]);
  await repairApplies.restoreExtractorFact(raw, 'src', 3, 5, '2026-01-01T00:00:00.000000Z');
  expect(calls).toEqual([{ text: `UPDATE facts SET expired_at=NULL, row_num=$3
      WHERE source_id=$1 AND id=$2 AND row_num IS NULL AND superseded_by IS NULL AND to_char(expired_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')=$4 RETURNING id`,
  params: ['src', 3, 5, '2026-01-01T00:00:00.000000Z'] }]);
});

test('moveFactClaimDates retains its master statement and binds the rows array the donor JSON.stringify produced', async () => {
  const { raw, calls } = recorder([[{ id: 7 }]]);
  await repairApplies.moveFactClaimDates(raw, 'src', [{ id: 3, valid_from: '2026-02-03T04:05:06.000Z', date: '2026-03-01' }]);
  expect(calls).toEqual([{ text: `UPDATE facts f
      SET valid_from = (r.date || 'T00:00:00Z')::timestamptz
     FROM jsonb_to_recordset($2::text::jsonb) AS r(id bigint, valid_from text, date text)
    WHERE f.source_id = $1 AND f.id = r.id AND f.valid_from = r.valid_from::timestamptz AND f.expired_at IS NULL AND f.row_num IS NULL
    RETURNING f.id`, params: ['src', '[{"id":3,"valid_from":"2026-02-03T04:05:06.000Z","date":"2026-03-01"}]'] }]);
});

test('detachFenceRowFacts retains its master statement and bind vector', async () => {
  const { raw, calls } = recorder([[{ id: 7 }]]);
  await repairApplies.detachFenceRowFacts(raw, 'src', 'notes/a', 3);
  expect(calls).toEqual([{ text: 'UPDATE facts SET row_num = NULL, source_markdown_slug = NULL WHERE source_id = $1 AND source_markdown_slug = $2 AND row_num = $3 RETURNING id',
    params: ['src', 'notes/a', 3] }]);
});

test('setTakeSupersededBy retains its master statement and bind vector', async () => {
  const calls: Call[] = [];
  const tx = { executeRaw: (async (text: string, params: unknown[] = []) => { calls.push({ text, params }); return []; }) as unknown as Raw };
  await takesReads.setTakeSupersededBy(tx, 11, 3, 12);
  expect(calls).toEqual([{ text: 'UPDATE takes SET superseded_by = $3 WHERE page_id = $1 AND row_num = $2', params: [11, 3, 12] }]);
  await takesReads.setTakeSupersededBy(tx, 11, 3, null);
  expect(calls[1]!.params).toEqual([11, 3, null]); // clearing passes the null through unchanged
});
