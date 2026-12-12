/** Part 7b (7.3 purge, 7.5 repair; group r): the SQL each member runs, moved verbatim from its caller at master 509054b0be. */
import type { RequestState, WriteRequest } from '../persistence/model.ts';
import type { RawQuery } from './executor.ts';
import { attributionPhase, attributionProvenSql, type AttributionPhase, type AttributionTable } from './part7b-7375-s.ts';
import { renderFragment, sqlFragment, trustedSql } from './fragment.ts';
import { DRIFT_REFUSAL, GUARD_REFUSAL, SUPERSESSION, SUPERSESSION_ORDER } from './part7b-7375-text.ts';
import { outcomeMarkerSql } from '../facts/audit-sources.ts';

/** repair/core.ts readCursor. */
export async function readRepairCursor(exec: RawQuery, fingerprint: string): Promise<unknown[] | null> {
  const [row] = await exec.executeRaw<{ completed_keys: unknown[] }>("SELECT completed_keys FROM op_checkpoints WHERE op='repair' AND fingerprint=$1", [fingerprint]);
  return row ? row.completed_keys : null;
}

/** repair/core.ts writeCursor, the upsert of a running cursor. */
export async function writeRepairCursor(exec: RawQuery, fingerprint: string, record: unknown): Promise<void> {
  await exec.executeRaw(`INSERT INTO op_checkpoints(op,fingerprint,completed_keys) VALUES('repair',$1,$2::text::jsonb)
    ON CONFLICT(op,fingerprint) DO UPDATE SET completed_keys=EXCLUDED.completed_keys,updated_at=now()`, [fingerprint, JSON.stringify([record])]);
}

/** repair/core.ts writeCursor, a finished run. */
export async function deleteRepairCursor(exec: RawQuery, fingerprint: string): Promise<void> {
  await exec.executeRaw("DELETE FROM op_checkpoints WHERE op='repair' AND fingerprint=$1", [fingerprint]);
}

/** repair/core.ts capacity. */
export async function readJournalCounterTotals(exec: RawQuery, keys: readonly string[]): Promise<Array<{ key: string; lifetime_ids: string; terminal_bytes: string }>> {
  return exec.executeRaw<{ key: string; lifetime_ids: string; terminal_bytes: string }>(
    'SELECT key,lifetime_ids::text,terminal_bytes::text FROM persistence_counters WHERE key=ANY($1::text[])', [[...keys]]);
}

/** repair/core.ts repairRequestId. */
export async function listRequestStates(exec: RawQuery, principalKind: string, principalId: string, requestIds: readonly string[]): Promise<Array<{ request_id: string; state: RequestState }>> {
  return exec.executeRaw<{ request_id: string; state: RequestState }>(
    'SELECT request_id::text AS request_id, state FROM persistence_requests WHERE principal_kind=$1 AND principal_id=$2 AND request_id=ANY($3::uuid[])',
    [principalKind, principalId, [...requestIds]]);
}

/** One managed fact entity request of an extraction (every request sharing its source and input digest). */
export interface ExtractionRequestRow { source_id: string; input_digest: string; slug: string; state: string; error_code: string | null; error_message: string | null; batch_key: string | null }
/** A refused caller write the failed-writes census reads. */
export interface LostCallerWriteRow { id: string; request_id: string; source_id: string; slug: string; operation: string; digest: string; sequence: string; reason: 'source_changed' | 'writer_guard'; unpinned: boolean; stale_revision: boolean | null }
export interface CommittedSlugSpan { source_id: string; slug: string; removal: string | null; write: string | null }
export interface CommittedDigestSpan { source_id: string; slug: string; digest: string; same: string }
export interface SupersessionRow { id: string; state: string; operation: string; same_intent: boolean }

/** repair/failed-writes.ts factExtractions. */
export async function listFactExtractionRequests(exec: RawQuery, sourceIds: readonly string[], digests: readonly string[]): Promise<ExtractionRequestRow[]> {
  return exec.executeRaw<ExtractionRequestRow>(`SELECT source_id, intent->>'inputDigest' AS input_digest, slug, state, error_code, error_message,
      intent->>'batchKey' AS batch_key FROM persistence_requests WHERE operation='extract_facts' AND source_id = ANY($1::text[])
      AND NOT compacted AND intent IS NOT NULL AND intent->>'kind'='managed_facts_entity' AND intent->>'inputDigest' = ANY($2::text[])`, [[...sourceIds], [...digests]]);
}

/** repair/failed-writes.ts factsRecovery, the entity page the facts were admitted on. */
export async function readLivePageIdText(exec: RawQuery, sourceId: string, slug: string): Promise<string | null> {
  const [page] = await exec.executeRaw<{ id: string }>('SELECT id::text FROM pages WHERE source_id=$1 AND slug=$2 AND deleted_at IS NULL', [sourceId, slug]);
  return page ? page.id : null;
}

/** repair/failed-writes.ts factsRecovery, the job that retries the facts. */
export async function readFactsAbsorbRun(exec: RawQuery, key: string): Promise<{ status: string; data: Record<string, unknown> } | null> {
  const [run] = await exec.executeRaw<{ status: string; data: Record<string, unknown> }>("SELECT status, data FROM minion_jobs WHERE name='facts-absorb' AND idempotency_key=$1 ORDER BY id DESC LIMIT 1", [key]);
  return run ?? null;
}

/** repair/failed-writes.ts lostCallerWrites, the uncompacted refusals. */
export async function listLostCallerWrites(exec: RawQuery, sourceIds: readonly string[], replayable: readonly string[]): Promise<LostCallerWriteRow[]> {
  const { text, params } = renderFragment(sqlFragment`SELECT r.id::text, r.request_id::text, r.source_id, r.slug, r.operation, r.digest, r.sequence::text,
        CASE WHEN r.state='conflict' THEN 'source_changed' ELSE 'writer_guard' END AS reason,
        (r.operation='remember' AND jsonb_typeof(r.intent->'entity_slug') IS DISTINCT FROM 'string') AS unpinned,
        (r.operation='put_page' AND jsonb_typeof(r.intent->'expected_revision')='string' AND r.intent->>'expected_revision' IS DISTINCT FROM
          (SELECT p.knowledge_revision::text FROM pages p WHERE p.source_id=r.source_id AND p.slug=r.slug AND p.deleted_at IS NULL)) AS stale_revision
      FROM persistence_requests r
      WHERE r.source_id = ANY(${[...sourceIds]}::text[]) AND NOT r.compacted AND r.intent IS NOT NULL AND (${GUARD_REFUSAL} OR ${DRIFT_REFUSAL}) AND r.operation = ANY(${[...replayable]}::text[]) AND NOT (r.operation='put_page' AND r.intent ? 'kind')
      ORDER BY r.sequence`);
  return exec.executeRaw<LostCallerWriteRow>(text, params);
}

/** repair/failed-writes.ts lostCallerWrites, the compacted refusals. */
export async function countCompactedCallerRefusals(exec: RawQuery, sourceIds: readonly string[], operations: readonly string[]): Promise<number> {
  const { text, params } = renderFragment(sqlFragment`SELECT count(*)::int AS count FROM persistence_requests r
      WHERE r.source_id = ANY(${[...sourceIds]}::text[]) AND r.compacted AND (${GUARD_REFUSAL} OR ${DRIFT_REFUSAL}) AND r.operation = ANY(${[...operations]}::text[])`);
  const [row] = await exec.executeRaw<{ count: number }>(text, params);
  return Number(row?.count ?? 0);
}

/** repair/failed-writes.ts lostCallerWrites, supersession by slug. */
export async function listCommittedSlugSpans(exec: RawQuery, sourceIds: readonly string[], slugs: readonly string[], removals: readonly string[]): Promise<CommittedSlugSpan[]> {
  return exec.executeRaw<CommittedSlugSpan>(
    `SELECT c.source_id, c.slug, max(c.sequence) FILTER (WHERE c.operation = ANY($3::text[]))::text AS removal, max(c.sequence)::text AS write
      FROM persistence_requests c WHERE c.source_id = ANY($1::text[]) AND c.slug = ANY($2::text[]) AND c.state='committed' GROUP BY c.source_id, c.slug`,
    [[...sourceIds], [...slugs], [...removals]]);
}

/** repair/failed-writes.ts lostCallerWrites, supersession by digest. */
export async function listCommittedDigestSpans(exec: RawQuery, sourceIds: readonly string[], slugs: readonly string[], digests: readonly string[]): Promise<CommittedDigestSpan[]> {
  return exec.executeRaw<CommittedDigestSpan>(
    `SELECT c.source_id, c.slug, c.digest, max(c.sequence)::text AS same FROM persistence_requests c
      WHERE c.source_id = ANY($1::text[]) AND c.slug = ANY($2::text[]) AND c.digest = ANY($3::text[]) AND c.state='committed' GROUP BY c.source_id, c.slug, c.digest`,
    [[...sourceIds], [...slugs], [...digests]]);
}

/** repair/failed-writes.ts lostCallerWrites, one replay round. */
export async function listRequestStatesByIds(exec: RawQuery, requestIds: readonly string[]): Promise<Array<{ request_id: string; state: string }>> {
  return exec.executeRaw<{ request_id: string; state: string }>('SELECT request_id::text, state FROM persistence_requests WHERE request_id = ANY($1::uuid[])', [[...requestIds]]);
}

/** repair/failed-writes.ts pageRevision. */
export async function readLivePageRevisionText(exec: RawQuery, sourceId: string, slug: string): Promise<string | null> {
  const [page] = await exec.executeRaw<{ revision: string | null }>('SELECT knowledge_revision::text AS revision FROM pages WHERE source_id=$1 AND slug=$2 AND deleted_at IS NULL', [sourceId, slug]);
  return page?.revision ?? null;
}

/** repair/failed-writes.ts replayAttempt. */
export async function readWriteRequestRowByRequestId(exec: RawQuery, requestId: string): Promise<WriteRequest | null> {
  const [prior] = await exec.executeRaw<WriteRequest>('SELECT * FROM persistence_requests WHERE request_id=$1::uuid', [requestId]);
  return prior ?? null;
}

/** repair/failed-writes.ts supersessionBatches. */
export async function listLaterRequestCounts(exec: RawQuery, ids: readonly string[]): Promise<Array<{ source_id: string; slug: string; later: number }>> {
  return exec.executeRaw<{ source_id: string; slug: string; later: number }>(
    `SELECT p.source_id, p.slug, count(*)::int AS later FROM (SELECT source_id, slug, min(sequence) AS sequence FROM persistence_requests
      WHERE id = ANY($1::uuid[]) GROUP BY 1, 2) p JOIN persistence_requests c ON c.source_id=p.source_id AND c.slug=p.slug AND c.sequence>p.sequence GROUP BY 1, 2`, [[...ids]]);
}

/** repair/failed-writes.ts verdicts, a source_changed refusal against the page now. */
export async function readPageUpdatedAfter(exec: RawQuery, sourceId: string, slug: string, at: string | Date): Promise<{ later: boolean } | null> {
  const [written] = await exec.executeRaw<{ later: boolean }>('SELECT updated_at > $3::timestamptz AS later FROM pages WHERE source_id=$1 AND slug=$2', [sourceId, slug, at]);
  return written ?? null;
}

/** repair/failed-writes.ts verdicts, the first later request that proves a write superseded. */
export async function listSupersedingRequests(exec: RawQuery, ids: readonly string[]): Promise<SupersessionRow[]> {
  const { text, params } = renderFragment(sqlFragment`SELECT r.id::text, c.state, c.operation, c.same_intent FROM persistence_requests r CROSS JOIN LATERAL (SELECT c.state, c.operation, c.digest=r.digest AS same_intent
        FROM persistence_requests c WHERE ${SUPERSESSION} ORDER BY ${SUPERSESSION_ORDER} LIMIT 1) c WHERE r.id = ANY(${[...ids]}::uuid[])`);
  return exec.executeRaw<SupersessionRow>(text, params);
}

/** repair/segmented-mirror.ts apply. */
export async function listAdmittedRequestIds(exec: RawQuery, requestIds: readonly string[]): Promise<string[]> {
  const rows = await exec.executeRaw<{ request_id: string }>('SELECT request_id::text AS request_id FROM persistence_requests WHERE request_id=ANY($1::uuid[])', [[...requestIds]]);
  return rows.map(row => row.request_id);
}

/** repair/attribution-backfill.ts withoutNestedLoops, the planner setting in force. */
export async function readPlannerNestLoop(exec: RawQuery): Promise<string> {
  const [row] = await exec.executeRaw<{ prior: string }>("SELECT current_setting('enable_nestloop') AS prior");
  return row!.prior;
}

/** repair/attribution-backfill.ts withoutNestedLoops, turned off for the rest of the transaction. */
export async function disablePlannerNestLoop(exec: RawQuery): Promise<void> {
  await exec.executeRaw('SET LOCAL enable_nestloop = off');
}

/** repair/attribution-backfill.ts withoutNestedLoops, the caller's setting put back. */
export async function restorePlannerNestLoop(exec: RawQuery, prior: string): Promise<void> {
  await exec.executeRaw("SELECT set_config('enable_nestloop', $1, true)", [prior]);
}

/** repair/attribution-backfill.ts fillBatch, the rows of one id range a single committed request proves. */
export async function listProvenAttributionBatch(exec: RawQuery, table: AttributionTable, sourceIds: readonly string[], first: number, last: number): Promise<Array<{ source_id: string; slug: string }>> {
  const rows = await exec.executeRaw<{ source_id: string; slug: string }>(attributionProvenSql(attributionPhase(table), true), [[...sourceIds], first, last]);
  // The statement also answers the request that proves each row (fillProvenAttribution uses it); the member answers the page key only.
  return rows.map(row => ({ source_id: row.source_id, slug: row.slug }));
}

/** The statement `fillProvenAttribution` runs for a phase (binds `$1` source ids, `$2` and `$3` the id range). */
export function attributionFillSql(phase: AttributionPhase): string {
  const [requestCol, kindCol, idCol] = phase.columns;
  return [`UPDATE ${phase.table} t SET ${requestCol} = c.request_id::uuid, ${kindCol} = c.principal_kind, ${idCol} = c.principal_id
         FROM (`, attributionProvenSql(phase, true), `) c
        WHERE t.id = c.target_id AND t.${requestCol} IS NULL AND t.${kindCol} IS NULL
       RETURNING t.id`].join('');
}

/** repair/attribution-backfill.ts fillBatch, the attribution of the proven rows of one id range, only while it is still unset; the ids filled. */
export async function fillProvenAttribution(exec: RawQuery, table: AttributionTable, sourceIds: readonly string[], first: number, last: number): Promise<number[]> {
  const updated = await exec.executeRaw<{ id: number }>(attributionFillSql(attributionPhase(table)), [[...sourceIds], first, last]);
  return updated.map(row => Number(row.id));
}

/** belief/purge-mirror.ts replayedPage: the restored page a page-scope purge intent names (a recorded content hash, or with a ledger a recorded lifetime), the named slug first. */
export interface ReplayedPageRow { id: number; slug: string; source_path: string | null }
export async function readReplayedPage(exec: RawQuery, intent: { source_id: string; content_hashes?: readonly string[]; lifetimes: readonly string[]; slug?: string }, ledger: boolean): Promise<ReplayedPageRow | null> {
  const src = intent.source_id, lifetimes = [...intent.lifetimes];
  const byLifetime = ledger
    ? sqlFragment`OR p.id IN (SELECT l.page_id FROM belief_page_lifetimes l WHERE l.source_id = ${src} AND l.page_lifetime = ANY(${lifetimes}::uuid[]))`
    : sqlFragment`OR ${lifetimes}::uuid[] IS NULL`;
  const { text, params } = renderFragment(sqlFragment`SELECT p.id, p.slug, p.source_path FROM pages p WHERE p.source_id = ${src} AND (p.content_hash = ANY(${[...intent.content_hashes ?? []]}::text[])
      ${byLifetime})
    ORDER BY (p.slug = ${intent.slug}) DESC, p.id LIMIT 1`);
  const [page] = await exec.executeRaw<ReplayedPageRow>(text, params);
  return page ? { id: Number(page.id), slug: page.slug, source_path: page.source_path } : null;
}

/** belief/purge-mirror.ts replayOne: the restore transaction's write-source scope, for the row-level write guard. */
export async function setWriteSources(exec: RawQuery, sourceIds: readonly string[]): Promise<void> {
  await exec.executeRaw("SELECT set_config('gbrain.write_sources', $1, true)", [JSON.stringify([...sourceIds])]);
}

export interface PurgeFactRow { id: number; fact: string; slug: string | null }
/** belief/purge-mirror.ts replayOne, a fact-scope purge: the live facts of the source with this fingerprint and visibility, for one entity or all (`subject` '*'). */
export async function listFactsByFingerprint(exec: RawQuery, sourceId: string, factHash: string, visibility: string, subject: string): Promise<PurgeFactRow[]> {
  const { text, params } = renderFragment(sqlFragment`SELECT id, fact, source_markdown_slug AS slug FROM facts WHERE source_id = ${sourceId}
      AND gbrain_fact_fingerprint(fact) = ${factHash} AND visibility = ${visibility} AND (${subject} = '*' OR entity_slug = ${subject}) AND NOT ${trustedSql(outcomeMarkerSql('facts'))}`);
  return exec.executeRaw<PurgeFactRow>(text, params);
}

export interface PurgeTakeRow { id: number; claim: string; page_id: number }
/** belief/purge-mirror.ts replayOne, a fact-scope purge: the takes of the source's pages with this claim fingerprint, for one page or all (`subject` '*'). */
export async function listTakesByFingerprint(exec: RawQuery, sourceId: string, claimHash: string, subject: string): Promise<PurgeTakeRow[]> {
  const { text, params } = renderFragment(sqlFragment`SELECT k.id, k.claim, k.page_id FROM takes k JOIN pages p ON p.id = k.page_id
      WHERE p.source_id = ${sourceId} AND gbrain_fact_fingerprint(k.claim) = ${claimHash} AND (${subject} = '*' OR p.slug = ${subject})`);
  return exec.executeRaw<PurgeTakeRow>(text, params);
}

export interface PurgePageRevisionRow { slug: string; page_id: number; revision: string }
/** belief/purge-mirror.ts replayOne, a fact-scope purge: the pages of the source named by slug or by id, with their revisions. */
export async function listPagesBySlugsOrIds(exec: RawQuery, sourceId: string, slugs: readonly string[], pageIds: readonly number[]): Promise<PurgePageRevisionRow[]> {
  const { text, params } = renderFragment(sqlFragment`SELECT slug, id AS page_id, knowledge_revision::text AS revision FROM pages
        WHERE source_id = ${sourceId} AND (slug = ANY(${[...slugs]}::text[]) OR id = ANY(${[...pageIds]}::int[]))`);
  return exec.executeRaw<PurgePageRevisionRow>(text, params);
}

/** belief/purge-mirror.ts replayOne, a fact-scope purge: the newest belief event recorded for the fact fingerprint, for its subject key, slug and page lifetime. */
export interface KnownFactBeliefKey { subject_key: string; slug: string; page_lifetime: string | null }
export async function readKnownFactBeliefKey(exec: RawQuery, sourceId: string, claimFp: string): Promise<KnownFactBeliefKey | null> {
  const [known] = await exec.executeRaw<KnownFactBeliefKey>(`SELECT subject_key, slug, page_lifetime::text AS page_lifetime
    FROM belief_events WHERE source_id = $1 AND subject_kind = 'fact' AND claim_fp = $2 ORDER BY id DESC LIMIT 1`, [sourceId, claimFp]);
  return known ?? null;
}

/** belief/purge-mirror.ts replayPurgesInRestore: whether any purge tombstone (fact, take or page) the database holds carries this request. */
export async function hasPurgeTombstoneForRequest(exec: RawQuery, requestId: string): Promise<boolean> {
  const [archived] = await exec.executeRaw<{ present: boolean }>(`SELECT (EXISTS (SELECT 1 FROM fact_purges WHERE request_id = $1::uuid)
        OR EXISTS (SELECT 1 FROM take_purges WHERE request_id = $1::uuid) OR EXISTS (SELECT 1 FROM page_purges WHERE request_id = $1::uuid)) AS present`, [requestId]);
  return archived?.present === true;
}

/** belief/purge-mirror.ts replayPurgesInRestore: whether the source incarnation has any coverage belief event. */
export async function hasCoverageBeliefEvent(exec: RawQuery, sourceId: string, incarnation: string): Promise<boolean> {
  const [covered] = await exec.executeRaw<{ id: number }>(`SELECT id FROM belief_events WHERE source_id = $1 AND source_incarnation = $2::uuid AND subject_kind = 'coverage'
      LIMIT 1`, [sourceId, incarnation]);
  return !!covered;
}

/** belief/purge-mirror.ts readRestorePurgeReplay: each source's newest `coverage.restored` event. */
export async function listRestoreCoverageEvents(exec: RawQuery): Promise<Array<{ source_id: string; cause: unknown; recorded_at: string }>> {
  const rows = await exec.executeRaw<{ source_id: string; cause: unknown; recorded_at: string | Date }>(`SELECT DISTINCT ON (e.source_id) e.source_id, e.cause, e.recorded_at
    FROM belief_events e JOIN sources s ON s.id = e.source_id AND s.incarnation = e.source_incarnation
    WHERE e.subject_kind = 'coverage' AND e.event_type = 'coverage.restored' ORDER BY e.source_id, e.id DESC`);
  // The driver answers a Date; the member answers the instant as ISO text on every engine (the caller reads it with `new Date`).
  return rows.map(row => ({ source_id: row.source_id, cause: row.cause, recorded_at: new Date(row.recorded_at).toISOString() }));
}

/** belief/purge-mirror.ts purgeLinesFromDatabase: every fact tombstone that names a request. */
export async function listFactPurgeTombstones(exec: RawQuery): Promise<Array<{ request: string; source_id: string; visibility: string; subject: string; fact_hash: string; at: string }>> {
  return exec.executeRaw<{ request: string; source_id: string; visibility: string; subject: string; fact_hash: string; at: string }>(`SELECT
      request_id::text AS request, source_id, visibility, subject, fact_hash, purged_at::text AS at FROM fact_purges WHERE request_id IS NOT NULL`);
}

/** belief/purge-mirror.ts purgeLinesFromDatabase: every take tombstone that names a request. */
export async function listTakePurgeTombstones(exec: RawQuery): Promise<Array<{ request: string; source_id: string; claim_hash: string; at: string }>> {
  return exec.executeRaw<{ request: string; source_id: string; claim_hash: string; at: string }>(`SELECT request_id::text AS request, source_id, claim_hash,
      purged_at::text AS at FROM take_purges WHERE request_id IS NOT NULL`);
}

/** belief/purge-mirror.ts purgeLinesFromDatabase: every page tombstone that names a request. */
export async function listPagePurgeTombstones(exec: RawQuery): Promise<Array<{ request: string; source_id: string; slug: string; content_hash: string; at: string }>> {
  return exec.executeRaw<{ request: string; source_id: string; slug: string; content_hash: string; at: string }>(`SELECT request_id::text AS request,
      source_id, slug, content_hash, purged_at::text AS at FROM page_purges WHERE request_id IS NOT NULL`);
}

/** belief/purge-mirror.ts purgeLinesFromDatabase: the incarnation of every source. */
export async function listAllSourceIncarnations(exec: RawQuery): Promise<Array<{ id: string; incarnation: string }>> {
  return exec.executeRaw<{ id: string; incarnation: string }>('SELECT id, incarnation::text AS incarnation FROM sources');
}
