/**
 * Read-only count of parent cards that never reached the parent's program,
 * for `gbrain doctor`. A card counts as delivered once its message was ever
 * `awaiting_parent`; one the parent simply did not answer is not counted.
 */
import { Database } from 'bun:sqlite';
import { CRISIS_ALERT_INTENT, PARENT_CARD_INTENTS } from './parent-card-intents.ts';
import { assertPrivateFile } from './store-sqlite-open.ts';

export const UNDELIVERED_LOOKBACK_MS = 7 * 24 * 60 * 60 * 1000;
export const ALERT_OVERDUE_MS = 5 * 60 * 1000;

export interface UndeliveredParentCards {
  /** Safety alerts that ended (expired or refused) without reaching the parent. */
  alerts_lost: number;
  /** Safety alerts still being tried after ALERT_OVERDUE_MS. */
  alerts_waiting: number;
  /** Every other parent card that ended without reaching the parent. */
  cards_lost: number;
}

export function countUndeliveredParentCards(dbPath: string, nowMs: number = Date.now()): UndeliveredParentCards {
  assertPrivateFile(dbPath, 'relay database');
  const now = new Date(nowMs).toISOString();
  const intents = [...PARENT_CARD_INTENTS];
  const db = new Database(dbPath, { readonly: true, strict: true });
  try {
    db.run('PRAGMA busy_timeout = 5000');
    const row = db.prepare(
      `SELECT
         COUNT(*) FILTER (WHERE alert AND ended) AS alerts_lost,
         COUNT(*) FILTER (WHERE alert AND NOT ended AND created_at <= ?) AS alerts_waiting,
         COUNT(*) FILTER (WHERE NOT alert AND ended) AS cards_lost
       FROM (
         SELECT m.created_at, m.intent = '${CRISIS_ALERT_INTENT}' AS alert,
           (m.status IN ('expired', 'failed') OR m.expires_at <= ?) AS ended
         FROM relay_messages m
         WHERE m.intent IN (${intents.map(() => '?').join(', ')})
           AND (
             (m.status = 'expired' AND m.updated_at >= ?)
             OR (m.status = 'failed' AND m.error_code = 'triage_submit_rejected' AND m.updated_at >= ?)
             OR m.status IN ('queued', 'dispatched')
           )
           AND NOT EXISTS (SELECT 1 FROM relay_events e
             WHERE e.child_id = m.child_id AND e.thread_id = m.thread_id AND e.message_id = m.message_id AND e.status = 'awaiting_parent')
       )`,
    ).get(
      new Date(nowMs - ALERT_OVERDUE_MS).toISOString(), now, ...intents,
      new Date(nowMs - UNDELIVERED_LOOKBACK_MS).toISOString(), new Date(nowMs - UNDELIVERED_LOOKBACK_MS).toISOString(),
    ) as UndeliveredParentCards;
    return row;
  } finally {
    db.close();
  }
}
