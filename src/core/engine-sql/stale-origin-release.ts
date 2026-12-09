import type {BrainEngine} from '../engine.ts';
type Raw=Pick<BrainEngine,'executeRaw'>;
const DELETED_US = (alias: string) => `floor(extract(epoch FROM ${alias}.deleted_at)*1000000)::bigint::text`;

export const RELEASE_STALE_HOLDS_SQL = `UPDATE op_checkpoints o SET updated_at=now(), completed_keys=jsonb_build_array((o.completed_keys->0) - 'held_request_id' - 'held_deleted_us')
    FROM pages p WHERE o.op=$1 AND o.fingerprint=p.id::text AND (o.completed_keys->0) ? 'held_deleted_us'
      AND (p.deleted_at IS NULL OR ${DELETED_US('p')} <> o.completed_keys->0->>'held_deleted_us')`;

export type OriginParkOp = string;

export async function releaseStaleOriginParkHolds(exec: Raw, op: OriginParkOp): Promise<void> {
  await exec.executeRaw(RELEASE_STALE_HOLDS_SQL, [op]);
}
