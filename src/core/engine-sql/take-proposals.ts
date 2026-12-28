import type {BrainEngine} from '../engine.ts';
type Raw=Pick<BrainEngine,'executeRaw'>;
export async function readOpCheckpointDoc(tx: Raw, op: string, fingerprint: string): Promise<unknown> {
  const [row] = await tx.executeRaw<{ doc: unknown }>(
    'SELECT completed_keys->0 AS doc FROM op_checkpoints WHERE op = $1 AND fingerprint = $2', [op, fingerprint]);
  if (!row) return null;
  return typeof row.doc === 'string' ? JSON.parse(row.doc) as unknown : row.doc ?? null;
}
