import type {BrainEngine} from '../engine.ts';
import {sqlFragment,trustedSql,renderFragment} from './fragment.ts';
type Raw=Pick<BrainEngine,'executeRaw'>;
export type WakePrincipalKind = 'oauth_client' | 'legacy_token' | 'local_stdio';

export interface WakeWatchFilter {
  principalKind: WakePrincipalKind;
  principalId: string;
  memberId: string | null;
  scope: 'open_or_recent' | 'open';
  event?: string;
  target?: string;
  id?: number;
}

export interface WakeWatchRow {
  id: number;
  event: string;
  target: string;
  state: string;
  attempts: number;
  last_error: string | null;
  created_at: Date;
  expires_at: Date;
  wake_user: string;
  ws_subscription_id: string;
}

export async function listWakeWatches(tx: Raw, f: WakeWatchFilter): Promise<WakeWatchRow[]> {
  const scope = trustedSql(f.scope === 'open' ? "AND state = 'open'" : "AND (state = 'open' OR updated_at > now() - interval '1 day')");
  const pick = f.id !== undefined
    ? sqlFragment` AND id = ${f.id}`
    : f.event !== undefined && f.target !== undefined
      ? sqlFragment` AND event = ${f.event} AND target = ${f.target}`
      : sqlFragment` `;
  const { text, params } = renderFragment(sqlFragment`SELECT id, event, target, state, attempts, last_error, created_at, expires_at, wake_user, ws_subscription_id FROM wake_subscriptions
      WHERE principal_kind = ${f.principalKind} AND principal_id = ${f.principalId} AND member_id IS NOT DISTINCT FROM ${f.memberId} ${scope}${pick}
      ORDER BY wake_subscriptions.created_at DESC, wake_subscriptions.id DESC LIMIT 50`);
  const rows = await tx.executeRaw<Omit<WakeWatchRow, 'id'> & { id: number | string }>(text, params);
  return rows.map(r => ({ ...r, id: Number(r.id), attempts: Number(r.attempts) }));
}

export async function countPendingWakeForgets(tx: Raw): Promise<number> {
  const [row] = await tx.executeRaw<{ n: number | string }>("SELECT count(*)::int AS n FROM wake_forgets WHERE state = 'pending'");
  return Number(row?.n ?? 0);
}

export async function queueWakeForget(tx: Raw, wakeUser: string, memberId: string | null): Promise<void> {
  await tx.executeRaw(
    `INSERT INTO wake_forgets (wake_user) SELECT $1
      WHERE $2::text IS NULL OR NOT EXISTS (SELECT 1 FROM access_members WHERE id = $2 AND tombstoned_at IS NULL)
      ON CONFLICT (wake_user) WHERE state = 'pending' DO NOTHING`, [wakeUser, memberId]);
}

export interface WakeForgetClaim { id: number; wake_user: string; attempts: number; lease: string }

export async function claimWakeForgets(tx: Raw, spec: { leaseSeconds: number; limit: number }): Promise<WakeForgetClaim[]> {
  const rows = await tx.executeRaw<{ id: number | string; wake_user: string; attempts: number | string; lease: string }>(
    `UPDATE wake_forgets SET lease_until = now() + make_interval(secs => $1::int), updated_at = now()
      WHERE id IN (SELECT id FROM wake_forgets WHERE state = 'pending' AND next_attempt_at <= now() AND (lease_until IS NULL OR lease_until < now())
                    ORDER BY next_attempt_at, id LIMIT $2)
        AND state = 'pending' AND (lease_until IS NULL OR lease_until < now())
      RETURNING id, wake_user, attempts, (floor(extract(epoch FROM lease_until) * 1000000))::bigint::text AS lease`, [spec.leaseSeconds, spec.limit]);
  return rows.map(r => ({ id: Number(r.id), wake_user: r.wake_user, attempts: Number(r.attempts), lease: r.lease }));
}

export interface WakeForgetSettle {
  id: number;
  lease: string;
  state: 'pending' | 'done' | 'dead';
  attempts: number;
  error: string | null;
  /** The seconds until the next attempt; absent keeps `next_attempt_at`. */
  delayS?: number | null;
}

export async function settleWakeForget(tx: Raw, s: WakeForgetSettle): Promise<boolean> {
  const rows = await tx.executeRaw(
    `UPDATE wake_forgets SET state = $2, attempts = $3, last_error = $4, lease_until = NULL, updated_at = now(),
        next_attempt_at = CASE WHEN $5::int IS NULL THEN next_attempt_at ELSE now() + make_interval(secs => $5::int) END
      WHERE id = $1 AND state = 'pending' AND (floor(extract(epoch FROM lease_until) * 1000000))::bigint::text = $6 RETURNING id`,
    [s.id, s.state, s.attempts, s.error, s.delayS ?? null, s.lease]);
  return rows.length > 0;
}
