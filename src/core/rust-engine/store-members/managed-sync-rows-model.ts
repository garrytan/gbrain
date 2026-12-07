/**
 * What the managed-sync row reads (managed-sync-rows.ts) share: the op checkpoint rows as the store lists them, the
 * sources with their incarnation and archived flag, and the JSON path reads the statements make (`->`, `->>`).
 * Not a member module: it exports no BrainEngine member.
 */
import type { StoreBrain } from '../store.ts';
import { storeCall } from './common.ts';

export type { ManagedSyncCursorFailureRow } from '../../engine-sql/doctor-sync.ts';

/** One `op_checkpoints` row: its key, record list, write time (UTC, milliseconds) and write time in microseconds. */
export interface CheckpointRow { fingerprint: string; completed_keys: unknown; updated_at: string; updated_at_us: number }

/** A source as these reads see it: the incarnation as text, and whether it is archived. */
export interface SourceInfo { incarnation: string; archived: boolean }

/** `completed_keys->0`: the first record of a row (undefined when none). */
export function first(row: { completed_keys: unknown } | unknown): unknown {
  const keys = (row as { completed_keys?: unknown } | null | undefined)?.completed_keys;
  return Array.isArray(keys) ? keys[0] : undefined;
}

/** `record->'a'->>'b'`: a string as itself, JSON null and a missing member as null, any other value as its JSON text. */
export function text(record: unknown, ...path: string[]): string | null {
  let out = record;
  for (const key of path) {
    if (out === null || typeof out !== 'object' || Array.isArray(out)) return null;
    out = (out as Record<string, unknown>)[key];
  }
  if (out === undefined || out === null) return null;
  return typeof out === 'string' ? out : JSON.stringify(out);
}

/** `COALESCE(record->>'done','false') <> 'true'`. */
export const notDone = (record: unknown): boolean => (text(record, 'done') ?? 'false') !== 'true';

/** Every row of `op`, in fingerprint byte order. */
export function listRecords(brain: StoreBrain, member: string, op: string): Promise<CheckpointRow[]> {
  return storeCall({ member }, () => brain.listOpCheckpointRecords(op)) as Promise<CheckpointRow[]>;
}

/** Every source, archived ones too (the statements join `sources` without an archived filter), by id. */
export async function loadSources(brain: StoreBrain, member: string): Promise<Map<string, SourceInfo>> {
  const records: Array<{ id: string; archived?: boolean }> = await storeCall({ member }, () => brain.listSourceRecords());
  const out = new Map<string, SourceInfo>();
  for (const record of records) {
    const row: { incarnation: unknown } | null = await storeCall({ member, sourceId: record.id }, () => brain.readSourceIncarnation(record.id));
    if (row) out.set(record.id, { incarnation: String(row.incarnation), archived: record.archived === true });
  }
  return out;
}
