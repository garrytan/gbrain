import { expect, test } from 'bun:test';
import * as r from '../src/core/engine-sql/part7b-7375-r.ts';
import { sameStatements } from './helpers/same-statements.ts';
import { outcomeMarkerSql } from '../src/core/facts/audit-sources.ts';
import { ATTRIBUTION_PHASES, attributionProvenSql } from '../src/core/engine-sql/part7b-7375-s.ts';

/**
 * Master SQL pins for the group r members. Each text and bind vector below is copied from the caller at master 509054b0be
 * (`git show 509054b0be:<caller>`), never from the helper: repair/core.ts (readCursor, writeCursor, capacity,
 * repairRequestId), and, as later sections are added, the repair and purge-replay callers each member replaced.
 */
type Call = { text: string; params: unknown[] | undefined };
function recorder(rows: unknown[][] = []) {
  const calls: Call[] = [];
  const exec = { executeRaw: async (text: string, params?: unknown[]) => { calls.push({ text, params }); return (rows.shift() ?? []) as never[]; } };
  return { exec, calls };
}

test('repair/core.ts cursor statements are master\'s text and binds', async () => {
  const { exec, calls } = recorder([[{ completed_keys: [{ run_id: 'r' }] }], [], []]);
  expect(await r.readRepairCursor(exec as never, 'fp')).toEqual([{ run_id: 'r' }]);
  await r.writeRepairCursor(exec as never, 'fp', { kind: 'k', cursor: null, run_id: 'r' });
  await r.deleteRepairCursor(exec as never, 'fp');
  expect(calls).toEqual([
    { text: "SELECT completed_keys FROM op_checkpoints WHERE op='repair' AND fingerprint=$1", params: ['fp'] },
    { text: `INSERT INTO op_checkpoints(op,fingerprint,completed_keys) VALUES('repair',$1,$2::text::jsonb)
    ON CONFLICT(op,fingerprint) DO UPDATE SET completed_keys=EXCLUDED.completed_keys,updated_at=now()`, params: ['fp', JSON.stringify([{ kind: 'k', cursor: null, run_id: 'r' }])] },
    { text: "DELETE FROM op_checkpoints WHERE op='repair' AND fingerprint=$1", params: ['fp'] },
  ]);
  expect(await r.readRepairCursor(recorder([[]]).exec as never, 'none')).toBeNull();
});

test('repair/core.ts capacity and repairRequestId probes are master\'s text and binds', async () => {
  const { exec, calls } = recorder([[], []]);
  await r.readJournalCounterTotals(exec as never, ['brain', 'principal:x']);
  await r.listRequestStates(exec as never, 'local_cli', 'p', ['i1', 'i2']);
  expect(calls).toEqual([
    { text: 'SELECT key,lifetime_ids::text,terminal_bytes::text FROM persistence_counters WHERE key=ANY($1::text[])', params: [['brain', 'principal:x']] },
    { text: 'SELECT request_id::text AS request_id, state FROM persistence_requests WHERE principal_kind=$1 AND principal_id=$2 AND request_id=ANY($3::uuid[])', params: ['local_cli', 'p', ['i1', 'i2']] },
  ]);
});

// ---- failed-writes.ts and segmented-mirror.ts (text and binds from `git show 509054b0be:src/core/repair/{failed-writes,segmented-mirror}.ts`) ----
const same = (calls: Call[], want: Array<{ text: string; params: unknown[] }>) => {
  const squash = (s: string) => s.replace(/\s+/g, ' ').trim();
  expect(calls.map(c => ({ text: squash(c.text), params: c.params }))).toEqual(want.map(w => ({ text: squash(w.text), params: w.params })));
};

test('failed-writes.ts plain reads are master\'s text and binds', async () => {
  const { exec, calls } = recorder([[], [], [], [], [], [], [], [], [{ updated_at: 1 }]]);
  await r.listFactExtractionRequests(exec as never, ['s'], ['d']);
  await r.readLivePageIdText(exec as never, 's', 'a/b');
  await r.readFactsAbsorbRun(exec as never, 'k');
  await r.listCommittedSlugSpans(exec as never, ['s'], ['a'], ['rm']);
  await r.listCommittedDigestSpans(exec as never, ['s'], ['a'], ['dg']);
  await r.listRequestStatesByIds(exec as never, ['i']);
  await r.readLivePageRevisionText(exec as never, 's', 'a/b');
  await r.readWriteRequestRowByRequestId(exec as never, 'i');
  await r.readPageUpdatedAfter(exec as never, 's', 'a/b', '2020-01-01');
  same(calls, [
    { text: `SELECT source_id, intent->>'inputDigest' AS input_digest, slug, state, error_code, error_message,
      intent->>'batchKey' AS batch_key FROM persistence_requests WHERE operation='extract_facts' AND source_id = ANY($1::text[])
      AND NOT compacted AND intent IS NOT NULL AND intent->>'kind'='managed_facts_entity' AND intent->>'inputDigest' = ANY($2::text[])`, params: [['s'], ['d']] },
    { text: 'SELECT id::text FROM pages WHERE source_id=$1 AND slug=$2 AND deleted_at IS NULL', params: ['s', 'a/b'] },
    { text: "SELECT status, data FROM minion_jobs WHERE name='facts-absorb' AND idempotency_key=$1 ORDER BY id DESC LIMIT 1", params: ['k'] },
    { text: `SELECT c.source_id, c.slug, max(c.sequence) FILTER (WHERE c.operation = ANY($3::text[]))::text AS removal, max(c.sequence)::text AS write
      FROM persistence_requests c WHERE c.source_id = ANY($1::text[]) AND c.slug = ANY($2::text[]) AND c.state='committed' GROUP BY c.source_id, c.slug`, params: [['s'], ['a'], ['rm']] },
    { text: `SELECT c.source_id, c.slug, c.digest, max(c.sequence)::text AS same FROM persistence_requests c
      WHERE c.source_id = ANY($1::text[]) AND c.slug = ANY($2::text[]) AND c.digest = ANY($3::text[]) AND c.state='committed' GROUP BY c.source_id, c.slug, c.digest`, params: [['s'], ['a'], ['dg']] },
    { text: 'SELECT request_id::text, state FROM persistence_requests WHERE request_id = ANY($1::uuid[])', params: [['i']] },
    { text: 'SELECT knowledge_revision::text AS revision FROM pages WHERE source_id=$1 AND slug=$2 AND deleted_at IS NULL', params: ['s', 'a/b'] },
    { text: 'SELECT * FROM persistence_requests WHERE request_id=$1::uuid', params: ['i'] },
    { text: 'SELECT updated_at > $3::timestamptz AS later FROM pages WHERE source_id=$1 AND slug=$2', params: ['s', 'a/b', '2020-01-01'] },
  ]);
});

/** repair/failed-writes.ts dispositions' supersession read at master, with supersessionSql('r', 'c') and supersessionOrderSql('r', 'c') rendered. */
const SUPERSEDING = "SELECT r.id::text, c.state, c.operation, c.same_intent FROM persistence_requests r CROSS JOIN LATERAL (SELECT c.state, c.operation, c.digest=r.digest AS same_intent\n        FROM persistence_requests c WHERE (c.source_id=r.source_id AND c.slug=r.slug AND c.sequence>r.sequence AND (\n    (c.digest=r.digest AND c.state IN ('committed','failed','queued','running','recovering'))\n    OR (c.state IN ('committed','queued','running','recovering') AND (c.operation IN ('delete_page','purge_page') OR r.operation='put_page'))\n    OR (r.slug='__managed_sync_checkpoint__' AND r.operation='submit_job' AND c.state='committed' AND c.operation='submit_job'\n      AND COALESCE((SELECT k.intent->>'kind' FROM persistence_requests k WHERE k.id=r.id),'managed_sync_checkpoint')='managed_sync_checkpoint'\n      AND COALESCE(c.intent->>'kind','managed_sync_checkpoint')='managed_sync_checkpoint')\n    OR (r.operation='put_page' AND c.state='failed' AND c.operation='put_page' AND COALESCE(NOT (c.intent ? 'kind'), false))\n    OR (r.operation='submit_job' AND c.state='committed'\n      AND (c.operation IN ('put_page','edit_page','append_page','delete_page','purge_page') OR (c.operation='submit_job' AND c.worktree_id IS NOT NULL\n        AND (r.slug<>'__managed_sync_checkpoint__' OR c.intent->>'kind' IN ('managed_sync_import','managed_sync_delete'))))\n      AND (SELECT k.intent->>'kind' FROM persistence_requests k WHERE k.id=r.id) IN ('managed_sync_import','managed_sync_delete'))\n    OR (r.operation='submit_job' AND c.operation='submit_job' AND c.state='committed' AND COALESCE(c.intent ? 'retryOf', false)\n      AND EXISTS (SELECT 1 FROM persistence_requests k, persistence_requests cc WHERE k.id=r.id AND cc.sequence=c.sequence\n        AND k.intent->>'kind' IN ('connector_v2_import','connector_v2_delete','connector_v2_checkpoint')\n        AND cc.intent->>'kind'=k.intent->>'kind' AND cc.principal_kind=k.principal_kind AND cc.principal_id=k.principal_id\n        AND cc.source_incarnation=k.source_incarnation\n        AND EXISTS (WITH RECURSIVE lineage(request_id, sequence, intent, depth) AS (\n            SELECT cc.request_id, cc.sequence, cc.intent, 0\n            UNION ALL\n            SELECT p.request_id, p.sequence, p.intent, l.depth+1 FROM lineage l JOIN persistence_requests p\n              ON p.principal_kind=k.principal_kind AND p.principal_id=k.principal_id\n              AND p.request_id=CASE WHEN l.intent->>'retryOf' ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' THEN (l.intent->>'retryOf')::uuid END\n            WHERE l.depth<32 AND p.sequence<l.sequence AND p.source_id=k.source_id\n              AND p.source_incarnation=k.source_incarnation AND p.operation=k.operation AND p.slug=k.slug AND p.intent->>'kind'=k.intent->>'kind')\n          SELECT 1 FROM lineage WHERE request_id=k.request_id))))) ORDER BY (c.digest=r.digest AND c.state='committed') DESC, (c.digest=r.digest) DESC, c.sequence LIMIT 1) c WHERE r.id = ANY($1::uuid[])";

test('failed-writes.ts later-request counts, admitted ids and supersession are master\'s text and binds', async () => {
  const { exec, calls } = recorder([[], [], []]);
  await r.listLaterRequestCounts(exec as never, ['u']);
  await r.listAdmittedRequestIds(exec as never, ['i']);
  await r.listSupersedingRequests(exec as never, ['u']);
  same(calls.slice(0, 2), [
    { text: `SELECT p.source_id, p.slug, count(*)::int AS later FROM (SELECT source_id, slug, min(sequence) AS sequence FROM persistence_requests
      WHERE id = ANY($1::uuid[]) GROUP BY 1, 2) p JOIN persistence_requests c ON c.source_id=p.source_id AND c.slug=p.slug AND c.sequence>p.sequence GROUP BY 1, 2`, params: [['u']] },
    { text: 'SELECT request_id::text AS request_id FROM persistence_requests WHERE request_id=ANY($1::uuid[])', params: [['i']] },
  ]);
  expect(calls[2]!.params).toEqual([['u']]);
  sameStatements([calls[2]!], [{ text: SUPERSEDING, params: [['u']] }]);
});

/** repair/failed-writes.ts lostCallerWrites' two reads at master, with GUARD_REFUSAL_SQL('r') and DRIFT_REFUSAL_SQL('r') rendered. */
const LOST_CALLER_WRITES = "SELECT r.id::text, r.request_id::text, r.source_id, r.slug, r.operation, r.digest, r.sequence::text,\n        CASE WHEN r.state='conflict' THEN 'source_changed' ELSE 'writer_guard' END AS reason,\n        (r.operation='remember' AND jsonb_typeof(r.intent->'entity_slug') IS DISTINCT FROM 'string') AS unpinned,\n        (r.operation='put_page' AND jsonb_typeof(r.intent->'expected_revision')='string' AND r.intent->>'expected_revision' IS DISTINCT FROM\n          (SELECT p.knowledge_revision::text FROM pages p WHERE p.source_id=r.source_id AND p.slug=r.slug AND p.deleted_at IS NULL)) AS stale_revision\n      FROM persistence_requests r\n      WHERE r.source_id = ANY($1::text[]) AND NOT r.compacted AND r.intent IS NOT NULL AND ((r.state='failed' AND (r.error_code='writer_coordinator_required'\n  OR (r.error_code='storage_error' AND r.error_message LIKE 'Publication failed (P0001)%'))) OR (r.state='conflict' AND r.error_code='source_changed')) AND r.operation = ANY($2::text[]) AND NOT (r.operation='put_page' AND r.intent ? 'kind')\n      ORDER BY r.sequence";
const COMPACTED_CALLER_REFUSALS = "SELECT count(*)::int AS count FROM persistence_requests r\n      WHERE r.source_id = ANY($1::text[]) AND r.compacted AND ((r.state='failed' AND (r.error_code='writer_coordinator_required'\n  OR (r.error_code='storage_error' AND r.error_message LIKE 'Publication failed (P0001)%'))) OR (r.state='conflict' AND r.error_code='source_changed')) AND r.operation = ANY($2::text[])";

test('failed-writes.ts refused-write censuses bind the source ids and operations in master\'s order', async () => {
  const { exec, calls } = recorder([[], [{ count: 3 }]]);
  await r.listLostCallerWrites(exec as never, ['s'], ['put_page']);
  expect(await r.countCompactedCallerRefusals(exec as never, ['s'], ['put_page'])).toBe(3);
  expect(calls[0]!.params).toEqual([['s'], ['put_page']]);
  expect(calls[1]!.params).toEqual([['s'], ['put_page']]);
  expect(calls[0]!.text).toContain("jsonb_typeof(r.intent->'entity_slug') IS DISTINCT FROM 'string'");
  expect(calls[0]!.text).toContain('ORDER BY r.sequence');
  sameStatements(calls, [
    { text: LOST_CALLER_WRITES, params: [['s'], ['put_page']] },
    { text: COMPACTED_CALLER_REFUSALS, params: [['s'], ['put_page']] },
  ]);
});

// ---- attribution-backfill.ts (text from `git show 509054b0be:src/core/repair/attribution-backfill.ts`; the proof joins are pinned in part7b-7375-s-master-sql-pin.test.ts) ----
test('attribution-backfill.ts planner setting statements are master\'s text and binds', async () => {
  const { exec, calls } = recorder([[{ prior: 'on' }], [], []]);
  expect(await r.readPlannerNestLoop(exec as never)).toBe('on');
  await r.disablePlannerNestLoop(exec as never);
  await r.restorePlannerNestLoop(exec as never, 'on');
  expect(calls).toEqual([
    { text: "SELECT current_setting('enable_nestloop') AS prior", params: undefined },
    { text: 'SET LOCAL enable_nestloop = off', params: undefined },
    { text: "SELECT set_config('enable_nestloop', $1, true)", params: ['on'] },
  ]);
});

test('attribution-backfill.ts fillBatch read and update are master\'s text and binds', async () => {
  const { exec, calls } = recorder([[], [{ id: 4 }, { id: '9' }]]);
  await r.listProvenAttributionBatch(exec as never, 'pages', ['a'], 3, 10);
  expect(await r.fillProvenAttribution(exec as never, 'page_versions', ['a'], 3, 10)).toEqual([4, 9]);
  const phase = ATTRIBUTION_PHASES[0]!, versions = ATTRIBUTION_PHASES[1]!;
  expect(calls[0]).toEqual({ text: attributionProvenSql(phase, true), params: [['a'], 3, 10] });
  expect(calls[1]!.params).toEqual([['a'], 3, 10]);
  expect(calls[1]!.text).toBe(`UPDATE page_versions t SET write_request_id = c.request_id::uuid, write_principal_kind = c.principal_kind, write_principal_id = c.principal_id
         FROM (${attributionProvenSql(versions, true)}) c
        WHERE t.id = c.target_id AND t.write_request_id IS NULL AND t.write_principal_kind IS NULL
       RETURNING t.id`);
});

// ---- belief/purge-mirror.ts (text from `git show 509054b0be:src/core/belief/purge-mirror.ts`) ----
test('purge-mirror.ts replay reads and the write-source scope are master\'s text and binds', async () => {
  const { exec, calls } = recorder([[], [], [], [], [], [], [{ present: false }], [], [], [], [], [], []]);
  await r.readReplayedPage(exec as never, { source_id: 's', content_hashes: ['h'], lifetimes: ['l'], slug: 'a/b' }, true);
  await r.readReplayedPage(exec as never, { source_id: 's', lifetimes: [], slug: 'a/b' }, false);
  await r.setWriteSources(exec as never, ['s']);
  await r.listFactsByFingerprint(exec as never, 's', 'fp', 'world', '*');
  await r.listTakesByFingerprint(exec as never, 's', 'fp', 'a/b');
  await r.listPagesBySlugsOrIds(exec as never, 's', ['a/b'], [4]);
  await r.readKnownFactBeliefKey(exec as never, 's', 'fp');
  await r.hasPurgeTombstoneForRequest(exec as never, 'q');
  await r.hasCoverageBeliefEvent(exec as never, 's', 'inc');
  sameStatements(calls as never, [
    { text: `SELECT p.id, p.slug, p.source_path FROM pages p WHERE p.source_id = $1 AND (p.content_hash = ANY($2::text[])
      OR p.id IN (SELECT l.page_id FROM belief_page_lifetimes l WHERE l.source_id = $1 AND l.page_lifetime = ANY($3::uuid[])))
    ORDER BY (p.slug = $4) DESC, p.id LIMIT 1`, params: ['s', ['h'], ['l'], 'a/b'] },
    { text: `SELECT p.id, p.slug, p.source_path FROM pages p WHERE p.source_id = $1 AND (p.content_hash = ANY($2::text[])
      OR $3::uuid[] IS NULL)
    ORDER BY (p.slug = $4) DESC, p.id LIMIT 1`, params: ['s', [], [], 'a/b'] },
    { text: "SELECT set_config('gbrain.write_sources', $1, true)", params: [JSON.stringify(['s'])] },
    { text: `SELECT id, fact, source_markdown_slug AS slug FROM facts WHERE source_id = $1
      AND gbrain_fact_fingerprint(fact) = $2 AND visibility = $3 AND ($4 = '*' OR entity_slug = $4) AND NOT ${outcomeMarkerSql('facts')}`, params: ['s', 'fp', 'world', '*'] },
    { text: `SELECT k.id, k.claim, k.page_id FROM takes k JOIN pages p ON p.id = k.page_id
      WHERE p.source_id = $1 AND gbrain_fact_fingerprint(k.claim) = $2 AND ($3 = '*' OR p.slug = $3)`, params: ['s', 'fp', 'a/b'] },
    { text: `SELECT slug, id AS page_id, knowledge_revision::text AS revision FROM pages
        WHERE source_id = $1 AND (slug = ANY($2::text[]) OR id = ANY($3::int[]))`, params: ['s', ['a/b'], [4]] },
    { text: `SELECT subject_key, slug, page_lifetime::text AS page_lifetime
    FROM belief_events WHERE source_id = $1 AND subject_kind = 'fact' AND claim_fp = $2 ORDER BY id DESC LIMIT 1`, params: ['s', 'fp'] },
    { text: `SELECT (EXISTS (SELECT 1 FROM fact_purges WHERE request_id = $1::uuid)
        OR EXISTS (SELECT 1 FROM take_purges WHERE request_id = $1::uuid) OR EXISTS (SELECT 1 FROM page_purges WHERE request_id = $1::uuid)) AS present`, params: ['q'] },
    { text: `SELECT id FROM belief_events WHERE source_id = $1 AND source_incarnation = $2::uuid AND subject_kind = 'coverage'
      LIMIT 1`, params: ['s', 'inc'] },
  ]);
});

test('purge-mirror.ts restore-coverage and tombstone reads are master\'s text', async () => {
  const { exec, calls } = recorder([[], [], [], [], []]);
  await r.listRestoreCoverageEvents(exec as never);
  await r.listFactPurgeTombstones(exec as never);
  await r.listTakePurgeTombstones(exec as never);
  await r.listPagePurgeTombstones(exec as never);
  await r.listAllSourceIncarnations(exec as never);
  same(calls.map(c => ({ text: c.text, params: (c.params ?? []) as unknown[] })), [
    { text: `SELECT DISTINCT ON (e.source_id) e.source_id, e.cause, e.recorded_at
    FROM belief_events e JOIN sources s ON s.id = e.source_id AND s.incarnation = e.source_incarnation
    WHERE e.subject_kind = 'coverage' AND e.event_type = 'coverage.restored' ORDER BY e.source_id, e.id DESC`, params: [] },
    { text: `SELECT
      request_id::text AS request, source_id, visibility, subject, fact_hash, purged_at::text AS at FROM fact_purges WHERE request_id IS NOT NULL`, params: [] },
    { text: `SELECT request_id::text AS request, source_id, claim_hash,
      purged_at::text AS at FROM take_purges WHERE request_id IS NOT NULL`, params: [] },
    { text: `SELECT request_id::text AS request,
      source_id, slug, content_hash, purged_at::text AS at FROM page_purges WHERE request_id IS NOT NULL`, params: [] },
    { text: 'SELECT id, incarnation::text AS incarnation FROM sources', params: [] },
  ]);
});
