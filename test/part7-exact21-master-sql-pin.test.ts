import { leftByRenameSql } from '../src/core/facts/gone-page-facts.ts';
import { expect, test } from 'bun:test';
import * as factsPurge from '../src/core/engine-sql/facts-purge.ts';
import * as factsTrust from '../src/core/engine-sql/facts-trust.ts';
import * as versionReasons from '../src/core/engine-sql/version-reasons.ts';
import * as repairApplies from '../src/core/engine-sql/repair-applies.ts';
import * as takesReads from '../src/core/engine-sql/takes-reads.ts';
import { isRenamedKeySql, oldKeySql } from '../src/core/entities/basename-dirs.ts';

/**
 * Caller SQL pins for the Exact-21 members 7a adds (handoff EMBER-p7r3-split-lean).
 * These statements are captured from the engine-sql leaves the master callers
 * ran through `executeRaw`; the drain's `sqlFragment` render renumbers the
 * spliced predicates (same predicate, same binds semantics) as on the Own-33 move.
 */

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

// --- 7.1b: the purge expire, held-move reads and lock members ---

test('expireFactsOfGonePages runs the four master updates in order on the paired source ids and slugs', async () => {
  const { raw, calls } = recorder();
  await factsPurge.expireFactsOfGonePages(raw, ['s1', 's2'], ['notes/a', 'notes/b']);
  expect(calls.map(c => c.params)).toEqual([[['s1', 's2'], ['notes/a', 'notes/b']] as unknown, ...Array(3).fill([['s1', 's2'], ['notes/a', 'notes/b']])]);
  expect(calls[0]).toEqual({ text: `UPDATE facts f SET expired_at = now(), row_num = NULL FROM unnest($1::text[], $2::text[]) AS g(source_id, slug)
  WHERE f.source_id = g.source_id AND f.source_markdown_slug = g.slug AND f.expired_at IS NULL AND f.dimension IS NULL`, params: [['s1', 's2'], ['notes/a', 'notes/b']] });
  expect(calls[1]).toEqual({ text: `UPDATE facts f SET expired_at = now(), row_num = NULL, dimension = NULL, value = NULL, value_hash = NULL, dim_status = NULL
  FROM unnest($1::text[], $2::text[]) AS g(source_id, slug) WHERE f.source_id = g.source_id AND f.source_markdown_slug = g.slug AND f.expired_at IS NULL AND f.dimension IS NOT NULL AND f.row_num IS NOT NULL AND COALESCE(source, '') LIKE 'cli:extract-conversation-facts%'`, params: [['s1', 's2'], ['notes/a', 'notes/b']] });
  expect(calls[2]).toEqual({ text: `UPDATE facts f SET expired_at = now(), row_num = NULL FROM unnest($1::text[], $2::text[]) AS g(source_id, slug)
  WHERE f.source_id = g.source_id AND f.expired_at IS NULL AND ((f.source_markdown_slug IS NULL AND f.source IN ('mcp:put_page', 'sync:import', 'file_upload', 'code_import')
    AND md5(split_part(f.context, ' — ', 1)) = md5(g.slug) AND split_part(f.context, ' — ', 1) = g.slug) AND NOT (f.expired_at IS NULL AND COALESCE(f.trust_tier, '') = 'user_confirmed') AND NOT ${leftByRenameSql('f', 'g.slug')})`, params: [['s1', 's2'], ['notes/a', 'notes/b']] });
  expect(calls[3]).toEqual({ text: `UPDATE facts f SET expired_at = now(), row_num = NULL FROM unnest($1::text[], $2::text[]) AS g(source_id, slug)
  WHERE f.source_id = g.source_id AND f.entity_slug = g.slug AND f.expired_at IS NULL
    AND NOT EXISTS (SELECT 1 FROM pages hp WHERE hp.source_id = f.source_id AND hp.slug = f.source_markdown_slug AND hp.slug <> g.slug)`, params: [['s1', 's2'], ['notes/a', 'notes/b']] });
});

test('heldEntityPageDeleted and heldTargetPageLive retain their master statements and bind vectors', async () => {
  const deleted = recorder([[1]]);
  await factsPurge.heldEntityPageDeleted(deleted.raw, 'src', 'notes/a');
  expect(deleted.calls).toEqual([{ text: 'SELECT 1 FROM pages WHERE source_id=$1 AND slug=$2 AND deleted_at IS NOT NULL', params: ['src', 'notes/a'] }]);
  const live = recorder([[1]]);
  await factsPurge.heldTargetPageLive(live.raw, 'src', 'notes/a');
  expect(live.calls).toEqual([{ text: 'SELECT 1 FROM pages WHERE source_id=$1 AND slug=$2 AND deleted_at IS NULL', params: ['src', 'notes/a'] }]);
});

test('heldMoveDue retains its master rendered EXISTS and bind vector', async () => {
  const { raw, calls } = recorder();
  // GST-7207: the master condition, over the entity and over the key its name had before.
  const narrowed = (key: string) => `NOT COALESCE(gbrain_access_folder_rules(f.source_id, ${key}), '{}') <@ COALESCE(gbrain_access_folder_rules(f.source_id, f.source_markdown_slug), '{}')
        OR (gbrain_access_pending_covers(f.source_id, ${key}) AND NOT gbrain_access_pending_covers(f.source_id, f.source_markdown_slug))`;
  await factsPurge.heldMoveDue(raw, 'src');
  expect(calls).toEqual([{ text: `SELECT EXISTS (SELECT 1 FROM facts f WHERE f.source_id = $1
      AND f.source_markdown_slug IN (SELECT hp.slug FROM pages hp WHERE hp.source_id = $1 AND (hp.slug = 'memory/unattributed' OR hp.slug LIKE '%/memory/unattributed'))
      AND f.row_num IS NOT NULL AND f.dimension IS NULL AND f.entity_slug IS NOT NULL AND NOT (f.entity_slug = 'memory/unattributed' OR f.entity_slug LIKE '%/memory/unattributed')
      AND (${narrowed('f.entity_slug')}
        OR CASE WHEN ${isRenamedKeySql('f.entity_slug')} THEN ${narrowed(oldKeySql('f.entity_slug'))} ELSE FALSE END)) AS due`, params: ['src'] }]);
});

test('lockSourceShared and lockAgentWritebackSetting retain their master lock statements and bind vectors', async () => {
  const shared = recorder();
  await factsTrust.lockSourceShared(shared.raw, 'src');
  expect(shared.calls).toEqual([{ text: 'SELECT id FROM sources WHERE id=$1 FOR SHARE', params: ['src'] }]);
  const advisory = recorder();
  await factsTrust.lockAgentWritebackSetting(advisory.raw, 'memory.agent_writeback');
  expect(advisory.calls).toEqual([{ text: 'SELECT pg_advisory_xact_lock(hashtext($1))', params: ['memory.agent_writeback'] }]);
});

test('linkSupersededFact retains its master statement and bind vector (the new id takes $1)', async () => {
  const { raw, calls } = recorder([[]]);
  await factsTrust.linkSupersededFact(raw, 5, 7);
  expect(calls).toEqual([{ text: 'UPDATE facts SET superseded_by = $1 WHERE id = $2', params: [7, 5] }]);
});

test('expireFactsByWithdrawal retains its master statement, splices and bind vector', async () => {
  const { raw, calls } = recorder([[{ id: 3 }]]);
  const expired = await factsPurge.expireFactsByWithdrawal(raw, 'src', 'world', 'claim text', 'people/alice');
  expect(expired).toEqual([{ id: 3 }]);
  expect(calls).toEqual([{ text: `UPDATE facts SET expired_at=now(),valid_until=LEAST(COALESCE(valid_until,now()),now()) FROM (SELECT $1::text AS subject) q
    WHERE facts.source_id=$2 AND facts.visibility=$3 AND gbrain_fact_fingerprint(facts.fact)=gbrain_fact_fingerprint($4)
      AND (q.subject='*' OR facts.entity_slug=q.subject OR (COALESCE(strpos(facts.entity_slug, '/') = 0 AND NOT EXISTS (SELECT 1 FROM pages unbacked_page
    WHERE unbacked_page.source_id = facts.source_id AND unbacked_page.slug = facts.entity_slug AND unbacked_page.deleted_at IS NULL), false) AND NOT (starts_with(q.subject, 'memory/members/') OR q.subject = 'memory/scope')) OR ((starts_with(COALESCE(facts.source_markdown_slug, ''), 'memory/members/') OR COALESCE(facts.source_markdown_slug, '') = 'memory/scope') AND facts.source_markdown_slug=q.subject)) AND facts.expired_at IS NULL RETURNING facts.id`,
    params: ['people/alice', 'src', 'world', 'claim text'] }]);
});

test('setPurgeEffectData keeps the JSONB trap: the data binds as JSON text into $2::text::jsonb, never stringified twice', async () => {
  const { raw, calls } = recorder([[]]);
  const data = { slug: 'notes/a', commit_line: '[purged]', commit_trailers: ['gbrain-reason: x'] };
  await factsPurge.setPurgeEffectData(raw, '42', data);
  expect(calls).toEqual([{ text: 'UPDATE persistence_effects SET data = $2::text::jsonb WHERE id = $1::bigint', params: ['42', JSON.stringify(data)] }]);
});

test('lockApprovedFacts retains its master locking statement and bind vector', async () => {
  const { raw, calls } = recorder([[]]);
  await repairApplies.lockApprovedFacts(raw, 'src', [1, 2]);
  expect(calls).toEqual([{ text: 'SELECT id FROM facts WHERE source_id = $1 AND id = ANY($2::bigint[]) FOR UPDATE', params: ['src', [1, 2]] }]);
});

test('expireApprovedFacts retains its master statement and bind vector, answering the ids it expired', async () => {
  const { raw, calls } = recorder([[{ id: 1 }, { id: '2' }]]);
  expect(await repairApplies.expireApprovedFacts(raw, 'src', [1, 2])).toEqual([1, 2]);
  expect(calls).toEqual([{ text: 'UPDATE facts SET expired_at = now(), row_num = NULL WHERE source_id = $1 AND id = ANY($2::bigint[]) AND expired_at IS NULL RETURNING id', params: ['src', [1, 2]] }]);
});

test('replaceVersionChangeReasons retains its master statement and bind vector and answers nothing for no rows', async () => {
  const { raw, calls } = recorder([[{ id: '9' }]]);
  expect(await versionReasons.replaceVersionChangeReasons(raw, 'src', [{ id: 9, reason: 'leak' }], '[purged]')).toEqual([9]);
  expect(calls).toEqual([{ text: `UPDATE page_versions v SET change_reason = $1 FROM pages p, unnest($3::bigint[], $4::text[]) AS t(id, reason)
      WHERE p.id = v.page_id AND p.source_id = $2 AND v.id = t.id AND v.change_reason = t.reason RETURNING v.id`,
    params: ['[purged]', 'src', [9], ['leak']] }]);
  const empty = recorder([[]]);
  expect(await versionReasons.replaceVersionChangeReasons(empty.raw, 'src', [], '[purged]')).toEqual([]);
  expect(empty.calls).toEqual([]); // no statement runs for an empty approval
});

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

