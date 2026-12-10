import type { RawQuery } from './executor.ts';

export interface LiveAccessTokenScope { reads_unscoped: unknown; created_at: unknown }
export interface LabelGuardTiers { owner_set: string | null; priors: (string | null)[] }

export async function readLiveAccessTokenScope(exec: RawQuery, id: string): Promise<LiveAccessTokenScope | null> {
  const [row] = await exec.executeRaw<LiveAccessTokenScope>(
    'SELECT reads_unscoped, created_at FROM access_tokens WHERE id::text = $1 AND revoked_at IS NULL', [id]);
  return row ?? null;
}

export async function readLabelGuardTiers(exec: RawQuery, pageId: number): Promise<LabelGuardTiers> {
  const [row] = await exec.executeRaw<LabelGuardTiers>(`SELECT
    (SELECT tier FROM page_label_guards WHERE page_id = $1) AS owner_set,
    ARRAY(SELECT before_state->>'prior_tier' FROM trust_proposals WHERE target_table = 'pages' AND target_id = $1 AND action = 'lower_page' AND status <> 'accepted'
      AND id > COALESCE((SELECT max(id) FROM trust_proposals WHERE target_table = 'pages' AND target_id = $1 AND action = 'lower_page' AND status = 'accepted'
        AND after_state->>'resolution' IS DISTINCT FROM 'labels_applied'), 0)) AS priors`, [pageId]);
  return { owner_set: row?.owner_set ?? null, priors: row?.priors ?? [] };
}
