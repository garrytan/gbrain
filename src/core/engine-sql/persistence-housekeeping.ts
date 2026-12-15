import { sqlFragment, trustedSql, type SqlFragment } from './fragment.ts';
import type { ProjectionScanCursor } from '../page-state/projection-window.ts';
/**
 * Housekeeping statements: one SQL implementation for both engines (Rust engine persistence, write journal lane).
 *
 * The statements the consumer's housekeeping sent through `executeRaw` after a write: the host's housekeeping turn
 * (`housekeeping-turn.ts`), the receipt budget and compaction listing (`compaction-pass.ts`, `journal.ts`), the
 * `repair receipt-compaction` window, candidates and kept-failure count (`repair/receipt-compaction.ts`), the
 * true-up reads (`receipt-true-up.ts`), the capacity forecast reads (`capacity-forecast.ts`) and the projection queue
 * reads (`page-body/projection.ts`, `page-state/projections.ts`). As in `persistence-journal.ts`, the text is written out
 * in full so this module imports no persistence code; `test/persistence-journal-statements.test.ts` checks each copy
 * against the fragments the callers build it from. Decisions and arithmetic stay with the callers.
 */
import type { LegacyUnscopedRead } from './brands.ts';
import type { QueryOpts, SqlExecutor } from './executor.ts';
import type { WriteRequest } from '../persistence/model.ts';

/**
 * `compactWriteReceiptsDetailed`'s listing (`UNRESOLVED_CALLER_REFUSAL_SQL('r')`, `OPEN_SYNC_CURSOR_EXCLUSION('r')` and
 * `NEWEST_SYNC_RECEIPT_EXCLUSION('r')` written out): $1 retention days. At most 100 rows, oldest completion first.
 */
export const COMPACTABLE_RECEIPTS_SQL = `SELECT * FROM persistence_requests r
    WHERE state IN ('committed','conflict','failed','cancelled') AND recovery IS NULL AND NOT compacted
    AND completed_at < now()-($1::double precision*interval '1 day')
    AND NOT EXISTS (SELECT 1 FROM persistence_effects e WHERE e.request_id=r.id AND e.state<>'committed')
    AND NOT COALESCE((((r.state='failed' AND (r.error_code='writer_coordinator_required'
  OR (r.error_code='storage_error' AND r.error_message LIKE 'Publication failed (P0001)%'))) OR (r.state='conflict' AND r.error_code='source_changed'))
  AND r.operation IN ('put_page','add_timeline_entry','remember') AND NOT (r.operation='put_page' AND r.intent ? 'kind')
  AND NOT EXISTS (SELECT 1 FROM persistence_requests c WHERE (c.source_id=r.source_id AND c.slug=r.slug AND c.sequence>r.sequence AND (
    (c.digest=r.digest AND c.state IN ('committed','failed','queued','running','recovering'))
    OR (c.state IN ('committed','queued','running','recovering') AND (c.operation IN ('delete_page','purge_page') OR r.operation='put_page'))
    OR (r.slug='__managed_sync_checkpoint__' AND r.operation='submit_job' AND c.state='committed' AND c.operation='submit_job'
      AND COALESCE((SELECT k.intent->>'kind' FROM persistence_requests k WHERE k.id=r.id),'managed_sync_checkpoint')='managed_sync_checkpoint'
      AND COALESCE(c.intent->>'kind','managed_sync_checkpoint')='managed_sync_checkpoint')
    OR (r.operation='put_page' AND c.state='failed' AND c.operation='put_page' AND COALESCE(NOT (c.intent ? 'kind'), false))
    OR (r.operation='submit_job' AND c.state='committed'
      AND (c.operation IN ('put_page','edit_page','append_page','delete_page','purge_page') OR (c.operation='submit_job' AND c.worktree_id IS NOT NULL
        AND (r.slug<>'__managed_sync_checkpoint__' OR c.intent->>'kind' IN ('managed_sync_import','managed_sync_delete'))))
      AND (SELECT k.intent->>'kind' FROM persistence_requests k WHERE k.id=r.id) IN ('managed_sync_import','managed_sync_delete'))
    OR (r.operation='submit_job' AND c.operation='submit_job' AND c.state='committed' AND COALESCE(c.intent ? 'retryOf', false)
      AND EXISTS (SELECT 1 FROM persistence_requests k, persistence_requests cc WHERE k.id=r.id AND cc.sequence=c.sequence
        AND k.intent->>'kind' IN ('connector_v2_import','connector_v2_delete','connector_v2_checkpoint')
        AND cc.intent->>'kind'=k.intent->>'kind' AND cc.principal_kind=k.principal_kind AND cc.principal_id=k.principal_id
        AND cc.source_incarnation=k.source_incarnation
        AND EXISTS (WITH RECURSIVE lineage(request_id, sequence, intent, depth) AS (
            SELECT cc.request_id, cc.sequence, cc.intent, 0
            UNION ALL
            SELECT p.request_id, p.sequence, p.intent, l.depth+1 FROM lineage l JOIN persistence_requests p
              ON p.principal_kind=k.principal_kind AND p.principal_id=k.principal_id
              AND p.request_id=CASE WHEN l.intent->>'retryOf' ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' THEN (l.intent->>'retryOf')::uuid END
            WHERE l.depth<32 AND p.sequence<l.sequence AND p.source_id=k.source_id
              AND p.source_incarnation=k.source_incarnation AND p.operation=k.operation AND p.slug=k.slug AND p.intent->>'kind'=k.intent->>'kind')
          SELECT 1 FROM lineage WHERE request_id=k.request_id))))))), false)
    AND NOT (r.intent ? 'runId' AND EXISTS (SELECT 1 FROM op_checkpoints c
      WHERE c.op='managed-sync' AND c.completed_keys->0->>'runId'=r.intent->>'runId' AND COALESCE(c.completed_keys->0->>'done','false')<>'true'))
    AND NOT (r.intent ? 'passId' AND EXISTS (SELECT 1 FROM op_checkpoints p
      WHERE p.op='managed-sync-pass' AND p.completed_keys->0->'telemetry'->>'pass_id'=r.intent->>'passId' AND p.completed_keys->0->'telemetry'->>'outcome'='open'))
    AND NOT (r.state='committed' AND r.worktree_id IS NOT NULL AND (r.intent ? 'runId' OR r.intent ? 'passId')
      AND COALESCE(r.intent->>'kind','') LIKE 'managed_sync_%' AND r.id=(SELECT n.id FROM persistence_requests n WHERE n.worktree_id=r.worktree_id
        AND n.state='committed' AND COALESCE(n.intent->>'kind','') LIKE 'managed_sync_%' ORDER BY n.completed_at DESC, n.sequence DESC LIMIT 1))
    ORDER BY completed_at, sequence LIMIT 100`;

export function listCompactableReceipts<R = Record<string, unknown>>(exec: LegacyUnscopedRead, retentionDays: number): Promise<R[]> {
  return exec.executeRaw<R>(COMPACTABLE_RECEIPTS_SQL, [retentionDays]);
}

// ---------------------------------------------------------------------------------------------------------------------
// The capacity forecast's reads (capacity-forecast.ts). The arithmetic stays in the forecast.

/** The forecast's 7-day window. */
export const CAPACITY_WINDOW_DAYS = 7;

export const CAPACITY_COUNTERS_SQL = "SELECT key,lifetime_ids::text,terminal_bytes::text FROM persistence_counters WHERE key='brain' OR key LIKE 'principal:%' ORDER BY key COLLATE \"C\"";

/**
 * All principals' 7-day window by UTC day via `persistence_requests_created` (`COMPACTED_RECEIPT_BYTES_SQL('w','e')`
 * written out). Uses a set-based grouped `persistence_effects` join with narrow `OFFSET 0` projections so wide JSONB
 * columns never cross the join or sort and Postgres avoids per-row `LATERAL` probes (#11380).
 */
export const CAPACITY_PRINCIPAL_DAYS_SQL = `SELECT w.scope,w.day,
      count(*)::text AS ids,COALESCE(SUM(w.terminal_reservation),0)::text AS gross,
      COALESCE(SUM(LEAST(w.terminal_reservation,w.base_bytes+COALESCE(e.bytes,0))),0)::text AS net,
      count(*) FILTER (WHERE w.recent)::text AS recent_ids,
      COALESCE(SUM(w.terminal_reservation) FILTER (WHERE w.recent),0)::text AS recent_gross,
      COALESCE(SUM(LEAST(w.terminal_reservation,w.base_bytes+COALESCE(e.bytes,0))) FILTER (WHERE w.recent),0)::text AS recent_net
    FROM (SELECT id,'principal:'||principal_kind||':'||principal_id AS scope,
      to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD') AS day,
      created_at>now()-interval '1 day' AS recent,
      terminal_reservation,
      octet_length(authority::text)+COALESCE(octet_length(outcome::text),0)
  +COALESCE(octet_length(error_detail::text),0)+COALESCE(octet_length(client_request_id),0)+1024::bigint AS base_bytes
    FROM persistence_requests WHERE created_at>now()-interval '7 days' OFFSET 0) w
    LEFT JOIN (SELECT request_id,SUM(bytes) AS bytes FROM (
      SELECT pe.request_id,octet_length(pe.data::text)+octet_length(pe.kind)+1024::bigint AS bytes
      FROM persistence_effects pe JOIN persistence_requests r ON r.id=pe.request_id
      WHERE r.created_at>now()-interval '7 days' OFFSET 0) pe_win GROUP BY request_id) e ON e.request_id=w.id
    GROUP BY w.scope,w.day`;

/** Local-writer topology changes in the 7-day window, by UTC day. */
export const CAPACITY_TOPOLOGY_SQL = `SELECT 'principal:local_cli:'||principal_id::text AS scope,to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD') AS day,
      count(*)::text AS ids,COALESCE(SUM(terminal_bytes),0)::text AS gross,COALESCE(SUM(terminal_bytes),0)::text AS net,
      count(*) FILTER (WHERE created_at>now()-interval '1 day')::text AS recent_ids,
      COALESCE(SUM(terminal_bytes) FILTER (WHERE created_at>now()-interval '1 day'),0)::text AS recent_gross,
      COALESCE(SUM(terminal_bytes) FILTER (WHERE created_at>now()-interval '1 day'),0)::text AS recent_net
    FROM persistence_topology_changes WHERE created_at>now()-interval '7 days' GROUP BY 1,2`;

export const CAPACITY_HISTORY_SQL = `SELECT
      (SELECT EXTRACT(EPOCH FROM now()-created_at)/86400 FROM persistence_requests ORDER BY sequence LIMIT 1)::float8 AS age_days,
      (SELECT id::text FROM persistence_requests ORDER BY sequence LIMIT 1) AS first_id,
      (SELECT EXTRACT(EPOCH FROM now()-min(completed_at))/86400 FROM persistence_requests
        WHERE recovery IS NULL AND NOT compacted AND state IN ('committed','conflict','failed','cancelled'))::float8 AS compaction_age_days`;

/** What compaction would free per principal, and the legacy under-reserved receipts (`COMPACTED_RECEIPT_BYTES_SQL('r','e')` written out). */
export const CAPACITY_RECLAIM_SQL = `WITH r AS (SELECT * FROM persistence_requests
      WHERE recovery IS NULL AND NOT compacted AND state IN ('committed','conflict','failed','cancelled')),
    e AS (SELECT request_id,SUM(octet_length(data::text)+octet_length(kind)+1024) AS bytes,
      bool_or(state IN ('queued','running')) AS unfinished FROM persistence_effects WHERE request_id IN (SELECT id FROM r) GROUP BY request_id)
    SELECT 'principal:'||r.principal_kind||':'||r.principal_id AS scope,
      COALESCE(SUM(r.terminal_reservation-LEAST(r.terminal_reservation,octet_length(r.authority::text)+COALESCE(octet_length(r.outcome::text),0)
  +COALESCE(octet_length(r.error_detail::text),0)+COALESCE(octet_length(r.client_request_id),0)+COALESCE(e.bytes,0)+1024)) FILTER (WHERE NOT COALESCE(e.unfinished,false)),0)::text AS bytes,
      count(*) FILTER (WHERE COALESCE(octet_length(r.intent::text),0)+octet_length(r.authority::text)>r.terminal_reservation)::text AS under
    FROM r LEFT JOIN e ON e.request_id=r.id GROUP BY 1`;

export const CAPACITY_TABLE_BYTES_SQL = "SELECT pg_total_relation_size('persistence_requests')::text AS bytes";

/** One day of one scope's window; every count and byte sum is text. */
export interface CapacityDayRow { scope: string; day: string; ids: string; gross: string; net: string; recent_ids: string; recent_gross: string; recent_net: string }

/** What the capacity forecast computes from. `reclaim` is [] and `tableBytes` null in a light read. */
export interface CapacityForecastInputs {
  counters: Array<{ key: string; lifetime_ids: string; terminal_bytes: string }>;
  days: CapacityDayRow[];
  history: { age_days: number | null; compaction_age_days: number | null; first_id: string | null } | null;
  reclaim: Array<{ scope: string; bytes: string; under: string }>;
  tableBytes: number | null;
}

/**
 * The forecast's reads, issued together in a single round trip (GBRA-133, #8810). Principal day buckets come from one
 * indexed scan over `persistence_requests_created`, then filter to the live principal counter keys for parity with the
 * native store. The table size is null when the read fails.
 */
export async function readCapacityForecastInputs(exec: LegacyUnscopedRead, opts: { light?: boolean } = {}): Promise<CapacityForecastInputs> {
  const counterRead = exec.executeRaw<{ key: string; lifetime_ids: string; terminal_bytes: string }>(CAPACITY_COUNTERS_SQL);
  const principals = exec.executeRaw<CapacityDayRow>(CAPACITY_PRINCIPAL_DAYS_SQL);
  const topology = exec.executeRaw<CapacityDayRow>(CAPACITY_TOPOLOGY_SQL);
  const history = exec.executeRaw<NonNullable<CapacityForecastInputs['history']>>(CAPACITY_HISTORY_SQL);
  const reclaim = opts.light ? Promise.resolve([]) : exec.executeRaw<{ scope: string; bytes: string; under: string }>(CAPACITY_RECLAIM_SQL);
  const tableBytes = opts.light ? Promise.resolve(null) : exec.executeRaw<{ bytes: string }>(CAPACITY_TABLE_BYTES_SQL).then(r => Number(r[0]?.bytes), () => null);
  const [counters, principalRows, topologyRows, [historyRow], reclaimRows, bytes] = await Promise.all([counterRead, principals, topology, history, reclaim, tableBytes]);
  const principalOrder = new Map<string, number>();
  for (const counter of counters) {
    if (counter.key === 'brain') continue;
    const [, kind, ...rest] = counter.key.split(':');
    if (kind && rest.join(':')) principalOrder.set(counter.key, principalOrder.size);
  }
  const filteredPrincipals = principalRows
    .filter(row => principalOrder.has(row.scope))
    .sort((a, b) => (principalOrder.get(a.scope)! - principalOrder.get(b.scope)!) || (a.day < b.day ? -1 : a.day > b.day ? 1 : 0));
  return { counters, days: [...filteredPrincipals, ...topologyRows], history: historyRow ?? null, reclaim: reclaimRows,
    tableBytes: bytes !== null && Number.isFinite(bytes) ? bytes : null };
}

/** `deleteProjectionJob`: $1 source incarnation, $2 slug, $3 revision. */
export const DELETE_PROJECTION_JOB_SQL = 'DELETE FROM page_projection_jobs WHERE source_incarnation=$1::uuid AND slug=$2 AND revision=$3::uuid';
/** A queued job by its key and the revision it was queued at. */
export interface ProjectionJobRef { sourceIncarnation: string; slug: string; revision: string }

/** Deletes the job when it is still queued at `job.revision`. */
export async function deleteProjectionJob(exec: SqlExecutor, job: ProjectionJobRef): Promise<void> {
  await exec.executeRaw(DELETE_PROJECTION_JOB_SQL, [job.sourceIncarnation, job.slug, job.revision]);
}

/** `claimHousekeepingTurn`: $1 op, $2 host id, $3 interval ms, $4 resident consumer kinds, $5 consumer live ms, $6 lease ms. */
export const CLAIM_HOUSEKEEPING_TURN_SQL = `WITH claim AS (
      INSERT INTO op_checkpoints (op, fingerprint, completed_keys, updated_at)
      SELECT $1::text, $2::text, '["leased"]'::jsonb, now() WHERE NOT EXISTS (SELECT 1 FROM persistence_consumers WHERE host_id=$2::text::uuid
        AND kind=ANY($4::text[]) AND mode IN ('full','promoted') AND renewed_at > now() - ($5::integer * interval '1 millisecond'))
      ON CONFLICT (op, fingerprint) DO UPDATE SET updated_at=now(), completed_keys='["leased"]'::jsonb
      WHERE op_checkpoints.updated_at <= now() - (CASE WHEN op_checkpoints.completed_keys='["done"]'::jsonb THEN $3::bigint ELSE $6::bigint END
        * interval '1 millisecond') RETURNING 1)
    SELECT EXISTS (SELECT 1 FROM claim) AS claimed`;

/** `completeHousekeepingTurn`: $1 op, $2 host id. */
export const COMPLETE_HOUSEKEEPING_TURN_SQL = `UPDATE op_checkpoints SET completed_keys='["done"]'::jsonb, updated_at=now()
    WHERE op=$1 AND fingerprint=$2 AND completed_keys='["leased"]'::jsonb`;

/** A turn claim: the checkpoint op, this host, the interval after a finished turn, the lease, and which live consumers block it. */
export interface HousekeepingTurnClaim {
  op: string; hostId: string; intervalMs: number; leaseMs: number; consumerKinds: readonly string[]; consumerLiveMs: number;
}

/** True when this host's turn was free and is now leased to the caller. */
export async function claimHousekeepingTurn(exec: SqlExecutor, claim: HousekeepingTurnClaim, opts?: QueryOpts): Promise<boolean> {
  const [row] = await exec.executeRaw<{ claimed: boolean }>(CLAIM_HOUSEKEEPING_TURN_SQL,
    [claim.op, claim.hostId, claim.intervalMs, [...claim.consumerKinds], claim.consumerLiveMs, claim.leaseMs], opts);
  return row?.claimed === true;
}

/** Marks the host's leased turn finished. */
export async function completeHousekeepingTurn(exec: SqlExecutor, turn: { op: string; hostId: string }, opts?: QueryOpts): Promise<void> {
  await exec.executeRaw(COMPLETE_HOUSEKEEPING_TURN_SQL, [turn.op, turn.hostId], opts);
}

/** `listReservationsAfter`: $1 the sequence to read after, $2 the most rows. */
export const RESERVATIONS_AFTER_SQL = `SELECT id,sequence::text AS sequence,compacted
    FROM persistence_requests WHERE sequence>$1::bigint ORDER BY persistence_requests.sequence LIMIT $2`;

/** One request of the compacted-reservation sweep window. */
export interface ReservationWindowRow { id: string; sequence: string; compacted: boolean }

/** Up to `limit` requests after sequence `after`, in sequence order. */
export function listReservationsAfter(exec: LegacyUnscopedRead, after: string, limit: number): Promise<ReservationWindowRow[]> {
  return exec.executeRaw<ReservationWindowRow>(RESERVATIONS_AFTER_SQL, [after, limit]);
}

export const RECEIPT_BUDGET_SQL = `SELECT (SELECT value FROM config WHERE key=$1) AS retention,(SELECT terminal_bytes::text FROM persistence_counters WHERE key='brain') AS used,
      to_char((now()-($2::double precision*interval '1 day')) AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cutoff`;

export interface ReceiptBudget { retention: string | null; used: string | null; cutoff: string }

export async function readReceiptBudget(exec: LegacyUnscopedRead, retentionKey: string, floorDays: number): Promise<ReceiptBudget> {
  const [row] = await exec.executeRaw<ReceiptBudget>(RECEIPT_BUDGET_SQL, [retentionKey, floorDays]);
  return row!;
}

export const SEGMENTED_PROJECTION_CLAIMED_TEXT = "(split_part(j.reason,':',1)='segmented_projecting' AND j.updated_at>=now()-interval '60 seconds')";

export const PROJECTION_RETRY_READY_TEXT = "(j.reason IS DISTINCT FROM 'rebuild_failed' OR j.updated_at<now()-interval '30 seconds')"
  + ` AND NOT ${SEGMENTED_PROJECTION_CLAIMED_TEXT}`
  + " AND NOT (split_part(j.reason,':',1)='chunk_replacement_continuing' AND j.updated_at>=now()-interval '60 seconds')";

export function projectionRetryReadyFragment(): SqlFragment {
  return sqlFragment`${trustedSql(PROJECTION_RETRY_READY_TEXT)}`;
}

export function residentWindowCtesFragment(cursor: Pick<ProjectionScanCursor, 'after' | 'highWater'>, retryCooldown: boolean): SqlFragment {
  const filter = retryCooldown ? trustedSql(PROJECTION_RETRY_READY_TEXT) : trustedSql('TRUE');
  const cols = trustedSql('j.source_incarnation,j.slug,j.revision,j.updated_at,j.reason');
  const inc = cursor.after.source_incarnation;
  const slug = cursor.after.slug;
  return sqlFragment`mark AS (SELECT COALESCE(${cursor.highWater}::text::timestamptz,(SELECT max(updated_at) FROM page_projection_jobs)) AS at),
    recent AS (SELECT ${cols},'recent'::text AS lane,0 AS ord FROM page_projection_jobs j, mark
      WHERE j.updated_at > mark.at - interval '10 minutes' AND ${filter} ORDER BY j.updated_at DESC, j.source_incarnation, j.slug COLLATE "C" LIMIT 100),
    fwd AS (SELECT ${cols} FROM page_projection_jobs j WHERE (j.source_incarnation,j.slug COLLATE "C") > (${inc}::uuid,${slug} COLLATE "C") AND ${filter}
      ORDER BY j.source_incarnation,j.slug COLLATE "C" LIMIT 400),
    wrap AS (SELECT ${cols} FROM page_projection_jobs j WHERE (j.source_incarnation,j.slug COLLATE "C") <= (${inc}::uuid,${slug} COLLATE "C") AND ${filter}
      ORDER BY j.source_incarnation,j.slug COLLATE "C" LIMIT 400),
    win AS (SELECT *,'window'::text AS lane,(row_number() OVER (ORDER BY part,source_incarnation,slug COLLATE "C"))::int AS ord FROM (
      SELECT * FROM ((SELECT *,0 AS part FROM fwd ORDER BY source_incarnation,slug COLLATE "C") UNION ALL (SELECT *,1 AS part FROM wrap ORDER BY source_incarnation,slug COLLATE "C")) u
      ORDER BY part,source_incarnation,slug COLLATE "C" LIMIT 400) w),
    high_water AS (SELECT max(updated_at)::text AS at FROM page_projection_jobs)`;
}

/**
 * `listTrueUpRequests` (receipt-true-up.ts `trueUpRequests`'s candidate read, `EFFECT_BYTES_SQL` and the unsettled effect
 * states written out): $1 the request ids. The terminal requests among them with the columns the receipt size reads, their
 * effect bytes as text and whether an effect is still `queued` or `running`. No order: the caller's result does not
 * depend on it.
 */
export const TRUE_UP_REQUESTS_SQL = `SELECT r.id,r.intent,r.authority,r.outcome,r.error_message,r.error_detail,r.client_request_id,
      r.terminal_reservation,r.principal_kind,r.principal_id,r.compacted,
      COALESCE((SELECT SUM(octet_length(data::text)+octet_length(kind)+1024) FROM persistence_effects e WHERE e.request_id=r.id),0)::text AS effect_bytes,
      EXISTS(SELECT 1 FROM persistence_effects e WHERE e.request_id=r.id AND e.state IN ('queued','running')) AS unfinished
    FROM persistence_requests r WHERE r.id=ANY($1::uuid[]) AND r.state IN ('committed','failed','conflict','cancelled')`;

/** One terminal request the true-up may shrink (`TRUE_UP_REQUESTS_SQL`). */
export type TrueUpCandidate = Pick<WriteRequest, 'id' | 'intent' | 'authority' | 'outcome' | 'error_message' | 'error_detail' | 'client_request_id'
  | 'terminal_reservation' | 'principal_kind' | 'principal_id'> & { compacted: boolean; effect_bytes: string; unfinished: boolean };

/** The terminal requests among `ids` (`TRUE_UP_REQUESTS_SQL`). */
export function listTrueUpRequests(exec: Pick<LegacyUnscopedRead, 'executeRaw'>, ids: readonly string[]): Promise<TrueUpCandidate[]> {
  return exec.executeRaw<TrueUpCandidate>(TRUE_UP_REQUESTS_SQL, [[...ids]]);
}

/**
 * `trueUpReservations` (receipt-true-up.ts `trueUpRequests`'s write, `EFFECT_BYTES_SQL`, the unsettled effect states and
 * `TRUE_UP_CLAMP_SQL` written out): $1 ids, $2 the reservations read, $3 what the receipts keep, $4 the effect bytes they
 * were sized with. A compare-and-set on each request row (reservation and effect bytes unchanged, no effect unsettled),
 * the freed bytes summed per counter (the brain and the request's principal) and taken from it clamped at zero, each
 * clamped counter counted in `persistence.true_up.clamped`; returns the bytes given back, as text. Runs in the caller's
 * transaction, after its counter locks.
 */
export const TRUE_UP_RESERVATIONS_SQL = `WITH t AS (SELECT * FROM unnest($1::uuid[],$2::bigint[],$3::bigint[],$4::bigint[]) AS t(id,old,kept,effects)),
      done AS (UPDATE persistence_requests r SET terminal_reservation=t.kept FROM t
        WHERE r.id=t.id AND r.terminal_reservation=t.old
          AND NOT EXISTS (SELECT 1 FROM persistence_effects e WHERE e.request_id=r.id AND e.state IN ('queued','running'))
          AND COALESCE((SELECT SUM(octet_length(data::text)+octet_length(kind)+1024) FROM persistence_effects e WHERE e.request_id=r.id),0)=t.effects
        RETURNING r.principal_kind,r.principal_id,t.old-t.kept AS freed),
      d AS (SELECT k.key,SUM(done.freed) AS freed FROM done
        CROSS JOIN LATERAL (VALUES ('brain'),('principal:'||done.principal_kind||':'||done.principal_id)) AS k(key) GROUP BY k.key),
      released AS (UPDATE persistence_counters c SET terminal_bytes=c.terminal_bytes-LEAST(d.freed,c.terminal_bytes) FROM d WHERE c.key=d.key),
      clamped AS (INSERT INTO config(key,value) SELECT 'persistence.true_up.clamped',k.n::text FROM (SELECT count(*) FROM d JOIN persistence_counters c ON c.key=d.key WHERE d.freed>c.terminal_bytes) AS k(n) WHERE k.n>0
      ON CONFLICT (key) DO UPDATE SET value=(CASE WHEN config.value ~ '^[0-9]+$' THEN config.value::bigint ELSE 0 END+EXCLUDED.value::bigint)::text)
      SELECT COALESCE(SUM(freed),0)::text AS freed FROM done`;

/** One request the true-up shrinks: the reservation it read, what its receipt keeps, and the effect bytes (as text) it was sized with. */
export interface TrueUpReservation { id: string; old: number; kept: number; effects: string }

/** Shrinks each listed request still as it was read (`TRUE_UP_RESERVATIONS_SQL`); returns the bytes given back, as text. */
export async function trueUpReservations(exec: SqlExecutor, rows: readonly TrueUpReservation[]): Promise<string> {
  const [row] = await exec.executeRaw<{ freed: string }>(TRUE_UP_RESERVATIONS_SQL,
    [rows.map(r => r.id), rows.map(r => r.old), rows.map(r => r.kept), rows.map(r => r.effects)]);
  return row?.freed ?? '0';
}
