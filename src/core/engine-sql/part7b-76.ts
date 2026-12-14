/** The write-journal SQL (part 7.6): the statements takes-horizon.ts, forecast-journal.ts and the dream cycle ran through `executeRaw` on master, moved unchanged (the prediction read follows master's archived-source join and caller policy). */
import type { SqlExecutor } from './executor.ts';
import type { DreamDeferralReceipt, HorizonBasis, HorizonScanRow, PredictionLedgerEvent, PredictionQuery, PredictionRow, TakeGradeRow, TakeHorizonRow } from '../engine-members/part7b-76.ts';
import type { WriteRequest } from '../persistence/model.ts';
import { ownerOnlyTakeAllowedSql, privatePagesFilterForCaller } from '../search/private-visibility.ts';

export async function readTakeClaim(exec: SqlExecutor, takeId: number): Promise<string | null> {
  const [take] = await exec.executeRaw<{ claim: string }>('SELECT claim FROM takes WHERE id = $1', [takeId]);
  return take ? take.claim : null;
}

export async function upsertTakeHorizon(exec: SqlExecutor, h: { takeId: number; claimSha256: string; horizonDate: string; basis: HorizonBasis }): Promise<void> {
  await exec.executeRaw(
    `INSERT INTO take_horizons (take_id, claim_sha256, horizon_date, basis, set_at)
     VALUES ($1, $2, $3::date, $4, now())
     ON CONFLICT (take_id) DO UPDATE SET claim_sha256 = EXCLUDED.claim_sha256, horizon_date = EXCLUDED.horizon_date,
       basis = EXCLUDED.basis, set_at = EXCLUDED.set_at`,
    [h.takeId, h.claimSha256, h.horizonDate, h.basis]);
}

export async function deleteTakeHorizon(exec: SqlExecutor, takeId: number): Promise<boolean> {
  const rows = await exec.executeRaw<{ take_id: number }>('DELETE FROM take_horizons WHERE take_id = $1 RETURNING take_id', [takeId]);
  return rows.length > 0;
}

export async function listTakeHorizons(exec: SqlExecutor, takeIds: readonly number[] | null): Promise<TakeHorizonRow[]> {
  const rows = await exec.executeRaw<Omit<TakeHorizonRow, 'take_id' | 'set_at'> & { take_id: number | string; set_at: string | Date }>(
    `SELECT h.take_id, h.horizon_date::text AS horizon_date, h.basis, h.set_at, h.claim_sha256, t.claim
       FROM take_horizons h JOIN takes t ON t.id = h.take_id
      WHERE ($1::bigint[] IS NULL OR h.take_id = ANY($1::bigint[]))`,
    [takeIds ? takeIds.map(Number) : null]);
  return rows.map(r => ({ take_id: Number(r.take_id), horizon_date: r.horizon_date, basis: r.basis,
    set_at: r.set_at instanceof Date ? r.set_at.toISOString() : String(r.set_at), claim_sha256: r.claim_sha256, claim: r.claim }));
}

export async function listHorizonScanRows(exec: SqlExecutor, sourceId: string | null): Promise<HorizonScanRow[]> {
  const rows = await exec.executeRaw<Omit<HorizonScanRow, 'id'> & { id: number | string }>(
    `SELECT t.id, t.claim, t.since_date, h.basis, h.claim_sha256, h.horizon_date::text AS horizon_date
       FROM takes t JOIN pages p ON p.id = t.page_id LEFT JOIN take_horizons h ON h.take_id = t.id
      WHERE p.deleted_at IS NULL AND ($1::text IS NULL OR p.source_id = $1)
      ORDER BY t.id`,
    [sourceId]);
  return rows.map(r => ({ ...r, id: Number(r.id) }));
}

/** Master's positional filters of the prediction read: each of $1..$5 is used twice, so they stay one static string. */
const PREDICTION_FILTERS_SQL = `AND ($1::text[] IS NULL OR p.source_id = ANY($1::text[]))
        AND ($2::text[] IS NULL OR t.holder = ANY($2::text[]))
        AND ($3::text IS NULL OR left(p.slug, length($3)) = $3)
        AND ($4::text IS NULL OR t.since_date >= $4)
        AND ($5::text IS NULL OR t.since_date <= $5)
      ORDER BY p.source_id, p.slug, t.row_num`;

export function readForecastPredictions(exec: SqlExecutor, q: PredictionQuery): Promise<PredictionRow[]> {
  return exec.executeRaw<PredictionRow>(
    `SELECT t.id, p.source_id, p.slug AS page_slug, t.row_num, t.claim, t.kind, t.holder, t.weight, t.since_date,
            t.resolved_quality, t.resolved_at, t.resolved_by, t.resolved_source
       FROM takes t JOIN pages p ON p.id = t.page_id JOIN sources s ON s.id = p.source_id
      WHERE NOT s.archived AND p.deleted_at IS NULL AND t.active AND t.kind <> 'fact'
        ${q.excludePrivate ? `AND ${privatePagesFilterForCaller('p')}${ownerOnlyTakeAllowedSql('t')}` : ''}
        ${PREDICTION_FILTERS_SQL}`,
    [q.sourceIds, q.holders, q.about, q.since, q.until]);
}

export function readPredictionLedgerEvents(exec: SqlExecutor, sourceIds: readonly string[], slugs: readonly string[]): Promise<PredictionLedgerEvent[]> {
  return exec.executeRaw<PredictionLedgerEvent>(
    `SELECT l.source_id, l.slug, e.event_type, e.subject_key, e.recorded_at AS at
       FROM belief_page_lifetimes l
       JOIN sources s ON s.id = l.source_id AND s.incarnation = l.source_incarnation
       JOIN belief_events e ON e.source_id = l.source_id AND e.source_incarnation = l.source_incarnation AND e.page_lifetime = l.page_lifetime
      WHERE l.ended_at IS NULL AND l.source_id = ANY($1::text[]) AND l.slug = ANY($2::text[]) AND e.origin <> 'backfill'
        AND (e.subject_kind = 'take' OR (e.event_type = 'page.published' AND e.value->>'revision_before' IS NULL))
      ORDER BY e.id`,
    [sourceIds, slugs]);
}

export function readLatestTakeGrades(exec: SqlExecutor, takeIds: readonly number[]): Promise<TakeGradeRow[]> {
  return exec.executeRaw<TakeGradeRow>(
    `SELECT DISTINCT ON (take_id) take_id, verdict, confidence, applied, judge_model_id, prompt_version, graded_at
         FROM take_grade_cache WHERE take_id = ANY($1::bigint[]) ORDER BY take_id, graded_at DESC`,
    [takeIds]);
}

export async function readDreamDeferralReceipt(exec: SqlExecutor, receiptId: string): Promise<DreamDeferralReceipt | null> {
  const [receipt] = await exec.executeRaw<DreamDeferralReceipt>('SELECT state, error_code, error_message FROM persistence_requests WHERE id=$1::uuid', [receiptId]);
  return receipt ?? null;
}

export function listLaterPersistenceRequests(exec: SqlExecutor, sourceId: string, incarnation: string, slug: string, sequence: number | string): Promise<WriteRequest[]> {
  return exec.executeRaw<WriteRequest>(
    `SELECT * FROM persistence_requests
      WHERE source_id=$1 AND source_incarnation=$2 AND slug=$3 AND sequence > $4
        AND state IN ('queued','running','recovering','committed')
      ORDER BY sequence`, [sourceId, incarnation, slug, sequence]);
}

/**
 * #6757: the committed journal row of each retained call, looked up by request id (a uuid, as the column is) within
 * the cycle's source, which `persistence_requests_request_id` serves; a text cast of the column defeats every index.
 */
export const COMMITTED_OUTPUT_REQUESTS_SQL = `SELECT row_to_json(p) AS request FROM persistence_requests p
      WHERE p.source_id=$2 AND p.request_id=ANY($1::uuid[]) AND p.source_incarnation=$3
        AND p.operation='put_page' AND p.state='committed'
      ORDER BY p.sequence DESC`;

export function listCommittedOutputRequests(exec: SqlExecutor, requestIds: string[], sourceId: string, incarnation: string): Promise<Array<{ request: WriteRequest }>> {
  return exec.executeRaw<{ request: WriteRequest }>(COMMITTED_OUTPUT_REQUESTS_SQL, [requestIds, sourceId, incarnation]);
}
