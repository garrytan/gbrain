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
