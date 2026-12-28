import type { BrainEngine } from '../engine.ts';
type Raw = Pick<BrainEngine,'executeRaw'>;
export const REMIRROR_EFFECTS_SQL = `INSERT INTO persistence_effects(request_id,kind,data,source_id,source_incarnation,worktree_id)
        SELECT $1::uuid,k.kind,$3::text::jsonb,s.id,s.incarnation,b.worktree_id
        FROM sources s LEFT JOIN persistence_source_bindings b ON b.source_id=s.id AND b.source_incarnation=s.incarnation
        CROSS JOIN (VALUES ('withdrawal-mirror'),('git')) AS k(kind)
        WHERE s.id=$2 ON CONFLICT(request_id,kind) DO NOTHING`;

export async function insertRemirrorEffects(exec: Raw, requestId: string, sourceId: string, data: Record<string, unknown>): Promise<void> {
  await exec.executeRaw(REMIRROR_EFFECTS_SQL, [requestId, sourceId, JSON.stringify(data)]);
}

export interface RemirrorEffectState { kind: string; state: string; error_code: string | null; recovering: boolean; parked: boolean; skipped: Array<{ slug?: string; reason?: string }> }

const REMIRROR_EFFECT_STATES_SQL = `SELECT kind,state,error_code,recovery IS NOT NULL AS recovering,data ? 'parked' AS parked,
    COALESCE(data->'skipped','[]'::jsonb) AS skipped FROM persistence_effects WHERE request_id=$1::uuid ORDER BY kind COLLATE "C"`;

export async function readRemirrorEffects(exec: Raw, requestId: string): Promise<RemirrorEffectState[]> {
  const rows = await exec.executeRaw<RemirrorEffectState>(REMIRROR_EFFECT_STATES_SQL, [requestId]);
  return rows.map(row => ({ ...row, skipped: typeof row.skipped === 'string' ? JSON.parse(row.skipped) : row.skipped }));
}
