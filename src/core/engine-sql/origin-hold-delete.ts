import type {BrainEngine} from '../engine.ts';
import {DERIVED_ORIGIN_PARK_OP,OWED_PURGE_OP} from '../persistence/derived-origin-hold.ts';
type Raw=Pick<BrainEngine,'executeRaw'>;
export async function deleteOriginHoldRows(engine: Raw, op: typeof DERIVED_ORIGIN_PARK_OP | typeof OWED_PURGE_OP, pageIds: readonly number[]): Promise<number> {
  return (await engine.executeRaw('DELETE FROM op_checkpoints WHERE op=$1 AND fingerprint = ANY($2::text[]) RETURNING 1', [op, pageIds.map(String)])).length;
}
