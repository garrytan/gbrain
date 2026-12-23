/**
 * The queue rows behind src/core/google/loops-older-mail.ts: `loops_extract` jobs for mail that arrived before a PGLite
 * brain began reading mail for promises by itself. `data.older_mail` marks a row once: `held` when it is set aside
 * (status `paused`), `approved` when the user agreed to pay for it. A marked row is never set aside again.
 */
import type { BrainEngine } from '../engine.ts';
import { TTL_REASON_PREFIX } from '../minions/admission.ts';
import type { SpendAuthorization } from '../minions/spend-record.ts';
import { renderFragment, sqlFragment, type SqlFragment } from './fragment.ts';

type Executor = Pick<BrainEngine, 'executeRaw'>;

const run = <T>(engine: Executor, statement: SqlFragment): Promise<T[]> => {
  const { text, params } = renderFragment(statement);
  return engine.executeRaw<T>(text, params);
};

const JOB = sqlFragment`j.name = 'loops_extract' AND j.queue = 'default' AND j.submission_authority @> '{"kind":"application"}'::jsonb`;
/** When the thread's newest message arrived; a job without that date counts from when it was queued. */
const ARRIVED = sqlFragment`(CASE WHEN jsonb_typeof(j.data->'newestMs') = 'number' THEN (j.data->>'newestMs')::numeric ELSE EXTRACT(EPOCH FROM j.created_at) * 1000 END)`;
const LATER_ARRIVED = sqlFragment`(CASE WHEN jsonb_typeof(n.data->'newestMs') = 'number' THEN (n.data->>'newestMs')::numeric ELSE EXTRACT(EPOCH FROM n.created_at) * 1000 END)`;
/**
 * Older mail without a yes: it arrived before `sinceMs`, or it is the same or an earlier revision of a thread that is set
 * aside, whatever the clock said. Null means this brain reads no mail yet, so all of it is.
 */
const withoutYes = (sinceMs: number | null) => sinceMs === null ? sqlFragment`j.data->>'older_mail' IS DISTINCT FROM 'approved'`
  : sqlFragment`(j.data->>'older_mail' = 'held' OR (NOT j.data ? 'older_mail' AND (${ARRIVED} < ${sinceMs}::numeric
      OR EXISTS (SELECT 1 FROM minion_jobs n WHERE n.name = 'loops_extract' AND n.data->>'older_mail' = 'held' AND n.data->>'slug' = j.data->>'slug'
        AND n.data->>'sourceId' = j.data->>'sourceId' AND ${LATER_ARRIVED} >= ${ARRIVED}))))`;
/** Older mail nobody read: about to be set aside, set aside, or approved earlier and dead (the approved amount ran out, or its attempts did). */
const unread = (sinceMs: number | null) => sqlFragment`((j.status IN ('waiting', 'delayed') AND ${withoutYes(sinceMs)}) OR (j.status = 'paused' AND j.data->>'older_mail' = 'held') OR (j.status = 'dead' AND j.data->>'older_mail' = 'approved'))`;
/**
 * Another job covers this thread. A job reads the page as it stands, so one is enough: a job that read this revision or a
 * later one, whichever it was queued for; else the one that may run (set-aside mail may not); else the one
 * for the later revision.
 */
const SUPERSEDED = sqlFragment`EXISTS (SELECT 1 FROM minion_jobs n WHERE n.name = 'loops_extract' AND n.id <> j.id
    AND n.data->>'slug' = j.data->>'slug' AND n.data->>'sourceId' = j.data->>'sourceId'
    AND ((n.status = 'completed' AND n.result->>'status' = 'extracted' AND GREATEST(${LATER_ARRIVED}, (n.result->>'read_through_ms')::numeric) >= ${ARRIVED})
      OR (n.status IN ('waiting', 'delayed', 'active', 'paused')
        AND ((n.status <> 'paused')::int, ${LATER_ARRIVED}, n.id) > ((j.status IN ('waiting', 'delayed', 'active'))::int, ${ARRIVED}, j.id))))`;
/** What a yes covers: unread older mail whose page still exists, one job per thread. */
const askable = (sinceMs: number | null, sourceId: string | null) => sqlFragment`${JOB} AND ${unread(sinceMs)} AND NOT ${SUPERSEDED}
     ${sourceId === null ? sqlFragment`` : sqlFragment`AND j.data->>'sourceId' = ${sourceId}`}
     AND EXISTS (SELECT 1 FROM pages p WHERE p.slug = j.data->>'slug' AND p.source_id = j.data->>'sourceId' AND p.deleted_at IS NULL)`;

/**
 * Sets aside the queued jobs for mail that arrived before `sinceMs`. With null it is every queued one, and one a dead
 * process still holds is marked, so that it is set aside once it is given back.
 */
export async function setAsideOlderMail(engine: Executor, sinceMs: number | null): Promise<void> {
  if (sinceMs === null) await run(engine, sqlFragment`UPDATE minion_jobs j SET data = j.data || '{"older_mail":"held"}'::jsonb WHERE ${JOB} AND j.status = 'active' AND NOT j.data ? 'older_mail'`);
  await run(engine, sqlFragment`UPDATE minion_jobs j SET status = 'paused', data = j.data || '{"older_mail":"held"}'::jsonb, delay_until = NULL, updated_at = now()
      WHERE ${JOB} AND j.status IN ('waiting', 'delayed') AND ${withoutYes(sinceMs)}`);
}

/** Whether a job claimed just now has to wait after all: older mail, or a thread another job covers, that was queued after the last look. */
export async function mayNotReadYet(engine: Executor, jobId: number, sinceMs: number): Promise<boolean> {
  const rows = await run(engine, sqlFragment`SELECT 1 FROM minion_jobs j WHERE j.id = ${jobId}
    AND (${withoutYes(sinceMs)} OR ${SUPERSEDED})`);
  return rows.length > 0;
}

/** Queued or set-aside jobs whose thread another job covers: running both would pay twice for the same text. */
export async function supersededMailJobs(engine: Executor): Promise<number[]> {
  const rows = await run<{ id: number }>(engine, sqlFragment`SELECT j.id FROM minion_jobs j WHERE ${JOB} AND j.status IN ('waiting', 'delayed', 'paused') AND ${SUPERSEDED}`);
  return rows.map(r => Number(r.id));
}

export interface OlderMailRows { threads: number; bytes: number; oldest_ms: number | null; newest_ms: number | null; selection: string | null }

/** What approving the set-aside mail would read: threads whose page still exists, and about how much text each call sends. */
export async function olderMailRows(engine: Executor, sinceMs: number | null, sourceId: string | null, maxBytes: number): Promise<OlderMailRows> {
  const [row] = await run<Record<string, string | number | null>>(engine, sqlFragment`
    SELECT count(*)::int AS threads, COALESCE(sum(LEAST(COALESCE(p.body_bytes, octet_length(p.compiled_truth)), ${maxBytes}::int)), 0)::float AS bytes,
           min(${ARRIVED})::float AS oldest_ms, max(${ARRIVED})::float AS newest_ms, md5(string_agg(j.id::text, ',' ORDER BY j.id)) AS selection
      FROM minion_jobs j JOIN pages p ON p.slug = j.data->>'slug' AND p.source_id = j.data->>'sourceId'
     WHERE ${askable(sinceMs, sourceId)}`);
  return { threads: Number(row?.threads ?? 0), bytes: Number(row?.bytes ?? 0),
    oldest_ms: row?.oldest_ms == null ? null : Number(row.oldest_ms), newest_ms: row?.newest_ms == null ? null : Number(row.newest_ms),
    selection: typeof row?.selection === 'string' ? row.selection : null };
}

/** Puts the set-aside mail back in the queue under the user's authorization, behind new mail; nothing when it is no longer the `selection` they were asked about. */
export async function approveOlderMail(engine: Executor, sinceMs: number, sourceId: string | null, selection: string, record: SpendAuthorization): Promise<number> {
  const rows = await run<{ id: number }>(engine, sqlFragment`
    WITH asked AS (SELECT j.id FROM minion_jobs j WHERE ${askable(sinceMs, sourceId)})
    UPDATE minion_jobs j SET status = 'waiting', data = j.data || '{"older_mail":"approved"}'::jsonb, spend_authorization = ${JSON.stringify(record)}::text::jsonb,
           priority = 6, attempts_made = 0, attempts_started = 0, stalled_counter = 0, error_text = NULL, result = NULL,
           started_at = NULL, finished_at = NULL, delay_until = NULL, updated_at = now()
     WHERE j.id IN (SELECT id FROM asked) AND (SELECT md5(string_agg(id::text, ',' ORDER BY id)) FROM asked) = ${selection}
     RETURNING j.id`);
  return rows.length;
}

/** Queued jobs, those that wait for another try included. */
export async function waitingMailJobs(engine: Executor): Promise<number> {
  const [row] = await run<{ n: number }>(engine, sqlFragment`SELECT count(*)::int AS n FROM minion_jobs j WHERE ${JOB} AND j.status IN ('waiting', 'delayed')`);
  return Number(row?.n ?? 0);
}

/** The cancel reason of a job whose thread another job covers. */
export const SUPERSEDED_REASON = 'another job reads this mail thread';

export interface ExtractionJob {
  slug: string; rev: number; status: string; idempotency_key: string | null; ended_ms: number;
  /** The newest message a finished job's paid call covered; null when no call answered. */
  answered_ms: number | null;
  /** `held`: older mail set aside. `not_run`: refused for the daily amount before any call, or dropped after waiting too long. `void`: covered by another job, or ran while reading mail was off. */
  note: 'held' | 'not_run' | 'void' | null;
}

/** Every job of these pages, on either engine and whatever queued it: a sweep, a later one again, or the 30-day catch-up (src/core/google/loop-catchup.ts). */
export async function extractionJobs(engine: Executor, sourceId: string, slugs: string[]): Promise<ExtractionJob[]> {
  if (slugs.length === 0) return [];
  const rows = await run<ExtractionJob>(engine, sqlFragment`
    SELECT data->>'slug' AS slug, (data->>'newestMs')::float8 AS rev, status, idempotency_key,
           (EXTRACT(EPOCH FROM COALESCE(finished_at, updated_at)) * 1000)::float8 AS ended_ms,
           CASE WHEN status = 'completed' AND (result->>'status' = 'extracted' OR result->>'reason' = 'refused')
             THEN GREATEST((data->>'newestMs')::float8, (result->>'read_through_ms')::float8) END AS answered_ms,
           CASE WHEN status = 'paused' AND data->>'older_mail' = 'held' THEN 'held'
                WHEN (status = 'dead' AND error_text LIKE 'cost_cap_exceeded:%' AND NOT EXISTS (SELECT 1 FROM mcp_spend_reservations r WHERE r.job_id = minion_jobs.id)) OR (status = 'cancelled' AND error_text LIKE ${`${TTL_REASON_PREFIX}%`}) THEN 'not_run'
                WHEN (status = 'cancelled' AND error_text = ${SUPERSEDED_REASON}) OR (status = 'completed' AND result->>'reason' = 'extraction_disabled') THEN 'void' END AS note
      FROM minion_jobs
     WHERE name = 'loops_extract' AND data->>'sourceId' = ${sourceId} AND data->>'slug' = ANY(${slugs}::text[]) AND jsonb_typeof(data->'newestMs') = 'number'`);
  return rows.map(j => ({ ...j, rev: Number(j.rev), ended_ms: Number(j.ended_ms), answered_ms: j.answered_ms === null ? null : Number(j.answered_ms) }));
}
