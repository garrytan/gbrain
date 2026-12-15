import type { BrainEngine } from '../engine.ts';
import type { WriteRequest } from '../persistence/model.ts';

type Sql = Pick<BrainEngine, 'executeRaw'>;

export async function chargeConflictReprepare(tx: Sql, row: WriteRequest, retryAfterMs: number): Promise<WriteRequest | undefined> {
  const [charged] = await tx.executeRaw<WriteRequest>(`UPDATE persistence_requests SET
      intent=jsonb_set(COALESCE(intent,'{}'::jsonb),'{conflict_reprepare_attempts}',
        to_jsonb(COALESCE((intent->>'conflict_reprepare_attempts')::int,0)+1),true),
      next_attempt_at=clock_timestamp()+($3::double precision * interval '1 millisecond'), updated_at=now()
    WHERE id=$1::uuid AND execution_token=$2::uuid AND state='running'
      AND recovery IS NULL AND publication_started=false AND set_config('gbrain.persistence_protocol','2',true)='2'
    RETURNING *`, [row.id, row.execution_token, retryAfterMs]);
  return charged;
}

export async function requeueRecoveredConflictReprepare(tx: Sql, id: string, kept: Record<string, unknown> | null, retryAfterMs: number): Promise<WriteRequest> {
  const [queued] = await tx.executeRaw<WriteRequest>(`UPDATE persistence_requests SET
      state='queued',execution_token=NULL,claim_expires_at=NULL,recovery=NULL,recovery_bytes=0,publication_started=false,
      blocked_reason='revision_changed_repreparing',error_code=NULL,error_message=NULL,error_detail=NULL,
      intent=jsonb_set(COALESCE(intent,'{}'::jsonb),'{conflict_reprepare_attempts}',
        to_jsonb(COALESCE((intent->>'conflict_reprepare_attempts')::int,0)+1),true),
      next_attempt_at=clock_timestamp()+($3::double precision * interval '1 millisecond'),outcome=COALESCE($2::text::jsonb,outcome),updated_at=now()
    WHERE id=$1::uuid AND recovery IS NOT NULL AND state IN ('running','recovering')
      AND set_config('gbrain.persistence_protocol','2',true)='2' RETURNING *`, [id, kept ? JSON.stringify(kept) : null, retryAfterMs]);
  if (!queued) throw new Error('Locked conflict recovery disappeared before requeue.');
  return queued;
}
