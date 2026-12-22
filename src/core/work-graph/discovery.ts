/**
 * Project-pinned discovery of work and findings.
 *
 * Lets a worker or verifier that was handed no objective_id and no prompt find
 * what it can act on from Postgres alone. A caller sees exactly its own project
 * (and task or objective, when pinned).
 *
 * The actionable buckets list work that can be acted on now, so they never list
 * held or closed work. The finding buckets say what is wrong and may name either;
 * being listed there makes nothing claimable.
 */
import { selectActionableWorkObjectives, type RawActionableObjectiveRow, type WorkGraphSqlExec } from '../engine-sql/work-graph.ts';
import { selectWorkFindings, type RawWorkFindingRow } from '../engine-sql/work-graph-findings.ts';
import { isProjectCoordinator, parseJsonObject, toIsoOrNull, WorkGraphError, zeroDisclosureError, type WorkPrincipal } from './types.ts';

export const WORK_ACTIONABLE_BUCKETS = [
  'stranded_completion',
  'ready_to_verify',
  'overdue_pickup',
  'stalled_progress',
  'expired_lease',
  'unclaimed_ready',
] as const;
export type WorkActionableBucket = (typeof WORK_ACTIONABLE_BUCKETS)[number];

export const WORK_FINDING_BUCKETS = [
  'unasked_owner_question',
  'preservation_due',
  'unbounded_wait',
  'insufficient_evidence',
  'impossible_event',
  'unhandled_messages',
] as const;
export type WorkFindingBucket = (typeof WORK_FINDING_BUCKETS)[number];

const LEADS_ONLY: readonly WorkFindingBucket[] = ['unasked_owner_question', 'unhandled_messages'];
const FINDING_NEXT_TOOL: Readonly<Record<WorkFindingBucket, string | null>> = {
  unasked_owner_question: 'work_request_judgment',
  preservation_due: 'work_record_wake_event',
  unbounded_wait: null,
  insufficient_evidence: 'work_attach_evidence',
  impossible_event: null,
  unhandled_messages: 'work_record_wake_event',
};

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;
const PG_TIMESTAMP_RE = /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d(?:\.\d{1,6})?[+-]\d\d(?::\d\d){0,2}$/;

type SortKey = Array<string | number | null>;

function encodeCursor(bucket: string | null, after: SortKey): string {
  return Buffer.from(JSON.stringify([bucket, ...after])).toString('base64url');
}

function decodeCursor(raw: unknown, bucket: string | null, length: number): SortKey | null {
  if (raw === undefined || raw === null) return null;
  let parts: unknown = null;
  try {
    parts = JSON.parse(Buffer.from(String(raw), 'base64url').toString('utf8'));
  } catch { /* refused below */ }
  const valid = Array.isArray(parts) && parts.length === length + 1 && parts[0] === bucket
    && typeof parts[1] === 'string' && PG_TIMESTAMP_RE.test(parts[1])
    && typeof parts[2] === 'string'
    && (length === 2 || (Number.isSafeInteger(parts[3]) && typeof parts[4] === 'string'));
  if (!valid) {
    throw new WorkGraphError('ERR_ADMIN_ACTION_DENIED', 'cursor must be the next_cursor of a previous page of the same bucket.');
  }
  return (parts as SortKey).slice(1);
}

function toItem(row: RawActionableObjectiveRow, requested: WorkActionableBucket | null): Record<string, unknown> {
  const buckets = WORK_ACTIONABLE_BUCKETS.filter((b) => row[b]);
  return {
    objective_id: row.objective_id,
    project_id: row.project_id,
    bucket: requested ?? buckets[0],
    buckets,
    isolation_domain: row.isolation_domain,
    revision: Number(row.revision),
    state: row.state,
    title: parseJsonObject(row.decision_context).title ?? null,
    next_tool: row.ready_to_verify ? 'work_verify_close' : 'work_claim',
    reclaim_reason: !row.ready_to_verify && row.state !== 'unclaimed' ? 'expired_lease' : null,
    owner_principal: row.owner_principal,
    next_action_owner: row.next_action_owner,
    dispatched_at: toIsoOrNull(row.dispatched_at),
    lease_expires_at: toIsoOrNull(row.lease_expires_at),
    recovery_event_count: Number(row.recovery_event_count),
  };
}

/** The fields that name one finding, as listed and as the sweeper records them. */
export function findingFacts(row: RawWorkFindingRow): Record<string, unknown> {
  switch (row.bucket) {
    case 'unasked_owner_question': return { hold_id: row.item_key };
    case 'preservation_due': return { artifact_sha256: row.item_key };
    case 'insufficient_evidence': return { gate_sha256: row.item_key };
    case 'unbounded_wait': return { watch_id: row.item_key };
    case 'impossible_event': return { alert_id: row.item_key };
    case 'unhandled_messages': return { message_id: row.item_key, position: Number(row.item_position) };
    default: return {};
  }
}

async function listFindings(
  tx: WorkGraphSqlExec,
  principal: WorkPrincipal,
  projectId: string,
  bucket: WorkFindingBucket,
  limit: number,
  rawCursor: unknown,
  nowIso: string,
): Promise<Record<string, unknown>> {
  const after = decodeCursor(rawCursor, bucket, 4) ?? [null, null, null, null];
  const visible = !LEADS_ONLY.includes(bucket) || isProjectCoordinator(principal, projectId);
  const rows = visible
    ? await selectWorkFindings(tx, [
        projectId, principal.task_id, principal.objective_id, principal.isolation_domains, nowIso, bucket, false, limit + 1,
        after[0] as string | null, after[1] as string | null, after[2] as number | null, after[3] as string | null,
      ])
    : [];
  const found = rows.filter((r) => r.sort_at !== null);
  const page = found.slice(0, limit);
  const last = page.at(-1);
  const nextCursor = found.length > limit && last
    ? encodeCursor(bucket, [last.sort_at, last.sort_objective, Number(last.item_position), last.item_key])
    : null;
  return {
    ok: true,
    project_id: projectId,
    server_now_utc: nowIso,
    bucket,
    total_count: Number(rows[0]?.total_count ?? 0),
    next_cursor: nextCursor,
    truncated: nextCursor !== null,
    items: page.map((row) => ({
      objective_id: row.objective_id,
      project_id: projectId,
      bucket,
      ...findingFacts(row),
      isolation_domain: row.isolation_domain,
      revision: row.revision === null ? null : Number(row.revision),
      state: row.state,
      title: parseJsonObject(row.decision_context).title ?? null,
      next_tool: FINDING_NEXT_TOOL[bucket],
    })),
  };
}

export async function handleListActionable(
  tx: WorkGraphSqlExec,
  principal: WorkPrincipal,
  args: Record<string, unknown>,
  nowIso: string,
): Promise<Record<string, unknown>> {
  if (principal.project_id === null) {
    throw new WorkGraphError('ERR_BLANKET_DATA_DENIED', 'work_list_actionable requires a token pinned to one project.');
  }
  if (args.project_id !== undefined && args.project_id !== principal.project_id) throw zeroDisclosureError();
  const limit = args.limit === undefined ? DEFAULT_LIMIT : args.limit;
  if (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
    throw new WorkGraphError('ERR_ADMIN_ACTION_DENIED', `limit must be an integer from 1 to ${MAX_LIMIT}.`);
  }
  const finding = WORK_FINDING_BUCKETS.find((b) => b === args.bucket);
  if (finding) return listFindings(tx, principal, principal.project_id, finding, limit, args.cursor, nowIso);
  const bucket = WORK_ACTIONABLE_BUCKETS.find((b) => b === args.bucket) ?? null;
  if (bucket === null && args.bucket !== undefined) {
    throw new WorkGraphError('ERR_ADMIN_ACTION_DENIED', `Invalid bucket; expected one of ${[...WORK_ACTIONABLE_BUCKETS, ...WORK_FINDING_BUCKETS].join(', ')}.`);
  }

  const after = decodeCursor(args.cursor, bucket, 2) ?? [null, null];
  const rows = await selectActionableWorkObjectives(tx, [
    principal.project_id, principal.task_id, principal.objective_id, principal.isolation_domains,
    principal.principal_id, nowIso, bucket, limit + 1, after[0] as string | null, after[1] as string | null,
  ]);
  const found = rows.filter((r) => r.objective_id !== null);
  const page = found.slice(0, limit);
  const last = page.at(-1);
  const nextCursor = found.length > limit && last ? encodeCursor(bucket, [last.sort_at, last.objective_id]) : null;
  return {
    ok: true,
    project_id: principal.project_id,
    server_now_utc: nowIso,
    bucket,
    total_count: Number(rows[0]?.total_count ?? 0),
    next_cursor: nextCursor,
    truncated: nextCursor !== null,
    buckets: Object.fromEntries(WORK_ACTIONABLE_BUCKETS.map((b) => [b, page.filter((r) => r[b]).map((r) => r.objective_id)])),
    items: page.map((row) => toItem(row, bucket)),
  };
}
