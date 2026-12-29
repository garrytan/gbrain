/**
 * The work-signal outbox (`gbrain_events`, migration v365) an external
 * executor polls with `list_events`.
 *
 * One row per idempotency key: a repeated signal returns the stored row
 * (`duplicate: true`); a counting signal (`facts_pending`, `embed_backlog`)
 * adds its count to the row it coalesces into. The cursor is the row id.
 * A row is visible to `list_events` once it is OUTBOX_SETTLE_MS old, so a
 * transaction that took an id earlier but committed later is not skipped by a
 * reader that already moved past a younger id. Rows are kept 7 days.
 */
import type { BrainEngine } from '../../engine.ts';
import { executeRawJsonb } from '../../sql-query.ts';
import { WORK_SIGNAL_TYPES, type WorkSignalType } from '../types.ts';

export const OUTBOX_RETENTION_DAYS = 7;
export const OUTBOX_SETTLE_MS = 5_000;
export const LIST_EVENTS_MAX = 500;
const COUNTING_TYPES: ReadonlySet<WorkSignalType> = new Set(['facts_pending', 'embed_backlog']);

export interface OutboxEvent {
  id: number;
  cursor: string;
  type: WorkSignalType;
  source_id: string | null;
  payload: Record<string, unknown>;
  idempotency_key: string;
  created_at: string;
}

export interface RecordEventInput {
  type: WorkSignalType;
  sourceId: string | null;
  payload: Record<string, unknown>;
  idempotencyKey: string;
}

/** Writes (or coalesces into) one outbox row. Runs on whatever engine it is given, so a caller's transaction holds it. */
export async function recordOutboxEvent(engine: BrainEngine, input: RecordEventInput): Promise<{ id: number; duplicate: boolean }> {
  if (!(WORK_SIGNAL_TYPES as readonly string[]).includes(input.type)) throw new Error(`unknown work signal type ${input.type}`);
  const key = input.idempotencyKey.slice(0, 512);
  const counting = COUNTING_TYPES.has(input.type);
  const rows = await executeRawJsonb<{ id: number | string; inserted: boolean }>(engine,
    `INSERT INTO gbrain_events (type, source_id, payload, idempotency_key)
     VALUES ($1, $2, $5::jsonb, $3)
     ON CONFLICT (idempotency_key) DO UPDATE SET
       payload = CASE WHEN $4::boolean
         THEN gbrain_events.payload || jsonb_build_object('count',
           COALESCE((gbrain_events.payload->>'count')::bigint, 0) + COALESCE((EXCLUDED.payload->>'count')::bigint, 1))
         ELSE gbrain_events.payload END,
       updated_at = now()
     RETURNING id, (xmax = 0) AS inserted`,
    [input.type, input.sourceId, key, counting],
    [input.payload]);
  const row = rows[0];
  return { id: Number(row.id), duplicate: !row.inserted };
}

/** `after`: a previous next_cursor (an event id); absent = from the oldest retained event. */
export function parseOutboxCursor(raw: unknown): number {
  if (raw === undefined || raw === null || raw === '') return 0;
  const s = String(raw).trim();
  if (!/^\d{1,18}$/.test(s)) throw new Error('cursor must be a next_cursor value returned by list_events');
  return Number(s);
}

export async function listOutboxEvents(engine: BrainEngine, opts: { after?: unknown; limit?: number; types?: readonly string[] | null; nowMs?: number }): Promise<{ events: OutboxEvent[]; next_cursor: string }> {
  const after = parseOutboxCursor(opts.after);
  const limit = Math.max(1, Math.min(LIST_EVENTS_MAX, Math.floor(opts.limit ?? 100)));
  const types = opts.types && opts.types.length ? [...opts.types] : null;
  const settledBefore = new Date((opts.nowMs ?? Date.now()) - OUTBOX_SETTLE_MS).toISOString();
  const rows = await engine.executeRaw<{ id: number | string; type: WorkSignalType; source_id: string | null; payload: Record<string, unknown> | string; idempotency_key: string; created_at: Date | string }>(
    `SELECT id, type, source_id, payload, idempotency_key, created_at FROM gbrain_events
      WHERE id > $1 AND created_at <= $2::timestamptz AND ($3::text[] IS NULL OR type = ANY($3::text[]))
      ORDER BY id LIMIT $4`,
    [after, settledBefore, types, limit]);
  const events = rows.map(r => ({
    id: Number(r.id),
    cursor: String(r.id),
    type: r.type,
    source_id: r.source_id,
    payload: typeof r.payload === 'string' ? JSON.parse(r.payload) as Record<string, unknown> : r.payload,
    idempotency_key: r.idempotency_key,
    created_at: (r.created_at instanceof Date ? r.created_at : new Date(r.created_at)).toISOString(),
  }));
  return { events, next_cursor: events.length ? events[events.length - 1].cursor : String(after) };
}

/** Drops outbox rows, run records and stale maintenance items past retention. Returns the number of events removed. */
export async function pruneOutbox(engine: BrainEngine, nowMs = Date.now()): Promise<number> {
  const cutoff = new Date(nowMs - OUTBOX_RETENTION_DAYS * 86_400_000).toISOString();
  const removed = await engine.executeRaw<{ id: number }>('DELETE FROM gbrain_events WHERE created_at < $1::timestamptz RETURNING id', [cutoff]);
  await engine.executeRaw('DELETE FROM gbrain_maintenance_runs WHERE created_at < $1::timestamptz', [cutoff]);
  // Planned items not taken up in 7 days are re-planned on demand; submitted ones stay 30 days so a replay still answers.
  await engine.executeRaw(`DELETE FROM gbrain_maintenance_items WHERE (state = 'planned' AND planned_at < $1::timestamptz)
    OR (state = 'submitted' AND submitted_at < $1::timestamptz - interval '23 days')`, [cutoff]);
  return removed.length;
}

let lastPruneMs = 0;
/** Prunes at most once per 10 minutes per process; called from list_events. Never throws. */
export async function maybePruneOutbox(engine: BrainEngine, nowMs = Date.now()): Promise<void> {
  if (nowMs - lastPruneMs < 10 * 60_000) return;
  lastPruneMs = nowMs;
  await pruneOutbox(engine, nowMs).catch(() => {});
}

/** Test seam. */
export function _resetOutboxPruneClockForTests(): void { lastPruneMs = 0; }
