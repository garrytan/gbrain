/**
 * Read-only counts for `gbrain doctor` of what a paired device could not get
 * to the parent. A card counts as delivered once its message was ever
 * `awaiting_parent`; one the parent simply did not answer is not counted. A
 * device whose token has expired sends no cards except safety alerts, and the
 * relay stores nothing it refused, so only the token itself can tell.
 */
import { Database } from 'bun:sqlite';
import { CRISIS_ALERT_INTENT, PARENT_CARD_INTENTS } from './parent-card-intents.ts';
import { assertPrivateFile } from './store-sqlite-open.ts';

export const UNDELIVERED_LOOKBACK_MS = 7 * 24 * 60 * 60 * 1000;
export const ALERT_OVERDUE_MS = 5 * 60 * 1000;
export const TOKEN_EXPIRY_NOTICE_MS = 7 * 24 * 60 * 60 * 1000;

export interface UndeliveredParentCards {
  /** Safety alerts that ended (refused, or expired under an older gbrain) without reaching the parent. */
  alerts_lost: number;
  /** Safety alerts still being tried after ALERT_OVERDUE_MS. */
  alerts_waiting: number;
  /** Every other parent card that ended without reaching the parent. */
  cards_lost: number;
  /** Child devices whose token in use has expired. That is the token used last, so an older one nobody revoked doesn't hide it. Its first call with a new token, or revoking the old one, clears it. */
  devices_expired: number;
  /** Child devices whose token in use expires within TOKEN_EXPIRY_NOTICE_MS. */
  devices_expiring: number;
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
           (m.status IN ('expired', 'failed') OR (m.expires_at <= ? AND m.intent <> '${CRISIS_ALERT_INTENT}')) AS ended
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
    ) as Pick<UndeliveredParentCards, 'alerts_lost' | 'alerts_waiting' | 'cards_lost'>;
    const devices = db.prepare(
      `SELECT COUNT(*) FILTER (WHERE ends_at <= ?) AS devices_expired, COUNT(*) FILTER (WHERE ends_at > ? AND ends_at <= ?) AS devices_expiring
       FROM (SELECT CASE WHEN julianday(expires_at) IS NULL THEN '' ELSE expires_at END AS ends_at, MAX(last_used_at || created_at) FROM relay_tokens WHERE role = 'kid_agent' AND revoked_at IS NULL AND last_used_at IS NOT NULL
         GROUP BY device_id, child_id)`,
    ).get(now, now, new Date(nowMs + TOKEN_EXPIRY_NOTICE_MS).toISOString()) as Pick<UndeliveredParentCards, 'devices_expired' | 'devices_expiring'>;
    return { ...row, ...devices };
  } finally {
    db.close();
  }
}
