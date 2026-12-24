/**
 * Findings and inbox statements for the GBrain Work Graph.
 *
 * One query defines every finding. The sweeper records what it returns and
 * discovery lists it, so the two can never disagree about what is wrong.
 * Findings are read-only: nothing here claims, closes, or releases a hold.
 */
import type { SweepScope, WorkHandle, WorkLimits } from '../work-graph/access.ts';
import { renderFragment, sqlFragment, type SqlFragment } from './fragment.ts';
import { withinWorkLimits, type RawWorkObjectiveRow, type WorkGraphSqlExec } from './work-graph.ts';

/** Escapes a caller-chosen name the way joinKey does, so two different pairs of names never give one key. */
const keyPart = (name: SqlFragment): SqlFragment => sqlFragment`replace(replace(${name}, '%', '%25'), ':', '%3A')`;

type Absent<T> = { [K in keyof T]: T[K] | null };

/** The finding beside its work item, whose columns are null for an alert that names none. */
export interface RawWorkFindingRow extends Absent<RawWorkObjectiveRow> {
  total_count: number;
  bucket: string | null;
  event_kind: string | null;
  event_key: string | null;
  item_key: string | null;
  item_position: string | number | null;
  sort_at: string | null;
  sort_objective: string | null;
}

/**
 * event_kind is null for findings that are rows already (an impossible alert, a
 * message, a gate). Held work stays out of unbounded_wait, which only says a
 * finished operation's subscription has no end.
 *
 * The sweeper gets every project's findings that no event records yet. An alert
 * that names no work is shown only to a login limited by nothing but its project.
 */
export function selectWorkFindings(
  exec: WorkGraphSqlExec,
  scope: WorkLimits | SweepScope,
  [serverNow, bucket, limit, afterSortAt, afterObjective, afterPosition, afterKey]: [
    serverNow: string,
    bucket: string | null,
    limit: number,
    afterSortAt: string | null,
    afterObjective: string | null,
    afterPosition: number | null,
    afterKey: string | null,
  ],
): Promise<RawWorkFindingRow[]> {
  const projectId = scope.sweep ? null : scope.project_id;
  const hidesUnresolved = scope.sweep || scope.narrowed;
  const { text, params } = renderFragment(
    sqlFragment`WITH scoped AS (
       SELECT o.* FROM work_objectives o
        WHERE ${scope.sweep ? sqlFragment`true` : withinWorkLimits(scope)}
     ), found AS (
       SELECT 'unasked_owner_question' AS bucket, 'orphan_wait_detected' AS event_kind,
              'orphan:' || ${keyPart(sqlFragment`o.objective_id`)} || ':' || ${keyPart(sqlFragment`h.hold_id`)} AS event_key,
              o.project_id, o.objective_id, h.hold_id AS item_key, 0::bigint AS item_position, o.created_at AS found_at
         FROM scoped o JOIN work_holds h ON h.project_id = o.project_id AND h.objective_id = o.objective_id
        WHERE h.active = true AND h.waiting_on = 'owner_decision'
          AND NOT EXISTS (SELECT 1 FROM work_events j
                           WHERE j.project_id = o.project_id AND j.objective_id = o.objective_id AND j.event_kind = 'judgment_requested'
                             AND j.payload_json->>'hold_id' = h.hold_id)
       UNION ALL
       SELECT DISTINCT 'preservation_due', 'preservation_due', 'preserve:' || o.objective_id || ':' || e.sha256,
              o.project_id, o.objective_id, e.sha256, 0::bigint, o.created_at
         FROM scoped o JOIN work_evidence e ON e.project_id = o.project_id AND e.objective_id = o.objective_id
        WHERE o.state <> 'verified_closed' AND e.storage_kind = 'ephemeral_vm'
          AND (e.storage_expires_at IS NULL OR e.storage_expires_at <= ${serverNow}::timestamptz + interval '72 hours')
          AND NOT EXISTS (SELECT 1 FROM work_events d
                           WHERE d.project_id = o.project_id AND d.objective_id = o.objective_id AND d.event_kind = 'durable_copy_recorded'
                             AND d.payload_json->>'artifact_sha256' = e.sha256)
       UNION ALL
       SELECT 'unbounded_wait', 'unbounded_wait_flagged', 'wait:' || ${keyPart(sqlFragment`o.objective_id`)} || ':' || ${keyPart(sqlFragment`w.watch_id`)},
              o.project_id, o.objective_id, w.watch_id, 0::bigint, o.created_at
         FROM scoped o JOIN work_watches w ON w.project_id = o.project_id AND w.objective_id = o.objective_id
        WHERE w.watch_kind = 'external_subscription' AND w.status = 'open'
          AND (w.expires_at IS NULL OR w.expires_at <= ${serverNow}::timestamptz)
          AND (${scope.sweep}::boolean OR NOT EXISTS (SELECT 1 FROM work_holds h WHERE h.project_id = o.project_id AND h.objective_id = o.objective_id AND h.active = true))
          AND (o.state = 'verified_closed'
               OR (o.state = 'verification_pending'
                   AND EXISTS (SELECT 1 FROM work_evidence p
                                WHERE p.project_id = o.project_id AND p.objective_id = o.objective_id AND p.revision = o.revision
                                  AND p.worker_operation_id = o.worker_operation_id
                                  AND p.evidence_kind = 'verification_result' AND p.verification_result = 'passed')))
       UNION ALL
       SELECT 'insufficient_evidence', NULL, NULL, o.project_id, o.objective_id, g.sha256, 0::bigint, o.created_at
         FROM scoped o
         JOIN LATERAL (SELECT e.sha256, e.gate_status FROM work_evidence e
                        WHERE e.project_id = o.project_id AND e.objective_id = o.objective_id AND e.evidence_kind = 'gate_result'
                        ORDER BY e.seq DESC LIMIT 1) g ON g.gate_status = 'insufficient_evidence'
        WHERE o.state <> 'verified_closed'
       UNION ALL
       SELECT 'impossible_event', NULL, NULL, i.project_id, i.objective_id, i.payload_json->>'alert_id', 0::bigint, COALESCE(o.created_at, i.created_at)
         FROM work_events i LEFT JOIN scoped o ON o.project_id = i.project_id AND o.objective_id = i.objective_id
        WHERE i.event_kind = 'impossible_event' AND i.project_id = ${projectId}
          AND (o.objective_id IS NOT NULL OR (i.objective_id IS NULL AND NOT ${hidesUnresolved}::boolean))
       UNION ALL
       SELECT 'unhandled_messages', NULL, NULL, o.project_id, o.objective_id, m.payload_json->>'message_id',
              (m.payload_json->>'position')::bigint, o.created_at
         FROM scoped o JOIN work_events m ON m.project_id = o.project_id AND m.objective_id = o.objective_id AND m.event_kind = 'inbound_message'
        WHERE NOT EXISTS (SELECT 1 FROM work_events d
                           WHERE d.project_id = o.project_id AND d.idempotency_key = 'message:' || o.objective_id || ':' || (m.payload_json->>'message_id'))
       UNION ALL
       SELECT NULL, 'dependency_unblocked', 'unblock:' || o.objective_id, o.project_id, o.objective_id, '', 0::bigint, o.created_at
         FROM scoped o
        WHERE ${scope.sweep}::boolean AND cardinality(o.depends_on) > 0 AND o.state <> 'verified_closed'
          AND NOT EXISTS (SELECT 1 FROM unnest(o.depends_on) AS dep (id)
                            LEFT JOIN work_objectives p ON p.objective_id = dep.id AND p.project_id = o.project_id
                           WHERE p.state IS DISTINCT FROM 'verified_closed')
     ), matched AS (
       SELECT f.*, COALESCE(f.objective_id, '') AS sort_objective
         FROM found f
        WHERE (${bucket}::text IS NULL OR f.bucket = ${bucket})
          AND (NOT ${scope.sweep}::boolean
               OR (f.event_kind IS NOT NULL
                   AND NOT EXISTS (SELECT 1 FROM work_events r WHERE r.project_id = f.project_id AND r.idempotency_key = f.event_key)))
     ), page AS (
       SELECT m.* FROM matched m
        WHERE ${afterSortAt}::text IS NULL
           OR (m.found_at, m.sort_objective, m.item_position, m.item_key)
              > (${afterSortAt}::text::timestamptz, ${afterObjective}::text, ${afterPosition}::bigint, ${afterKey}::text)
        ORDER BY m.found_at ASC, m.sort_objective ASC, m.item_position ASC, m.item_key ASC
        LIMIT ${limit}
     )
     SELECT t.total_count, p.bucket, p.event_kind, p.event_key, p.item_key, p.item_position,
            p.found_at::text AS sort_at, p.sort_objective, o.*
       FROM (SELECT COUNT(*)::int AS total_count FROM matched) t
       LEFT JOIN page p ON true
       LEFT JOIN work_objectives o ON o.project_id = p.project_id AND o.objective_id = p.objective_id
      ORDER BY p.found_at ASC, p.sort_objective ASC, p.item_position ASC, p.item_key ASC`,
  );
  return exec.executeRaw<RawWorkFindingRow>(text, params);
}

/** Artifacts of the current attempt whose only recorded copy sits on a machine that will be deleted. */
export function selectUnsavedArtifacts(
  exec: WorkGraphSqlExec,
  work: WorkHandle,
  [revision, workerOperationId]: [revision: number, workerOperationId: string | null],
): Promise<Array<{ sha256: string }>> {
  return exec.executeRaw<{ sha256: string }>(
    `SELECT DISTINCT e.sha256 FROM work_evidence e
      WHERE e.objective_id = $1 AND e.revision = $2 AND e.worker_operation_id = $3 AND e.storage_kind = 'ephemeral_vm'
        AND e.project_id = $4
        AND NOT EXISTS (SELECT 1 FROM work_events d
                         WHERE d.project_id = e.project_id AND d.objective_id = e.objective_id AND d.event_kind = 'durable_copy_recorded'
                           AND d.payload_json->>'artifact_sha256' = e.sha256)`,
    [work.objective_id, revision, workerOperationId, work.project_id],
  );
}

export async function selectNextInboxPosition(exec: WorkGraphSqlExec, work: WorkHandle): Promise<number> {
  const rows = await exec.executeRaw<{ next_position: string | number }>(
    `SELECT COALESCE(MAX((payload_json->>'position')::bigint), 0) + 1 AS next_position
       FROM work_events WHERE objective_id = $1 AND project_id = $2 AND event_kind = 'inbound_message'`,
    [work.objective_id, work.project_id],
  );
  return Number(rows[0]!.next_position);
}

/** Moves the saved position to the last arrival with every message up to it handled; never past a gap, never back. */
export function advanceInboxCursor(
  exec: WorkGraphSqlExec,
  work: WorkHandle,
): Promise<unknown[]> {
  return exec.executeRaw(
    `INSERT INTO work_inbox_cursors (objective_id, project_id, last_position)
     SELECT $1, $2, r.reach
       FROM (SELECT COALESCE(MIN(m.position) FILTER (WHERE NOT m.handled) - 1, MAX(m.position)) AS reach
               FROM (SELECT (e.payload_json->>'position')::bigint AS position,
                            EXISTS (SELECT 1 FROM work_events d
                                     WHERE d.project_id = e.project_id AND d.idempotency_key = 'message:' || e.objective_id || ':' || (e.payload_json->>'message_id')) AS handled
                       FROM work_events e
                      WHERE e.objective_id = $1 AND e.project_id = $2 AND e.event_kind = 'inbound_message') m) r
      WHERE r.reach >= 1
     ON CONFLICT (project_id, objective_id) DO UPDATE SET last_position = EXCLUDED.last_position, updated_at = clock_timestamp()
      WHERE work_inbox_cursors.last_position < EXCLUDED.last_position`,
    [work.objective_id, work.project_id],
  );
}

export async function selectInboxCursor(exec: WorkGraphSqlExec, work: WorkHandle): Promise<number | null> {
  const rows = await exec.executeRaw<{ last_position: string | number }>(
    `SELECT last_position FROM work_inbox_cursors WHERE objective_id = $1 AND project_id = $2`,
    [work.objective_id, work.project_id],
  );
  return rows[0] ? Number(rows[0].last_position) : null;
}
