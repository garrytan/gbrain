/** Part 7b (7.3 purge and 7.5 repair): the BrainEngine members of group r, the statements the repair and purge-replay callers still ran through `executeRaw`. */
import type { RequestState } from '../persistence/model.ts';

export interface Part7b7375RepairMembers {
  /** The `completed_keys` array of the repair runner's cursor checkpoint (`op='repair'`) under `fingerprint`, or null when none (repair/core.ts readCursor). */
  readRepairCursor(fingerprint: string): Promise<unknown[] | null>;
  /** Stores the repair cursor checkpoint: `completed_keys` becomes the one-element array `[record]`, the row stamped now (repair/core.ts writeCursor). */
  writeRepairCursor(fingerprint: string, record: unknown): Promise<void>;
  /** Drops the repair cursor checkpoint under `fingerprint`; none is a no-op (repair/core.ts writeCursor, a finished run). */
  deleteRepairCursor(fingerprint: string): Promise<void>;
  /** The lifetime-id and terminal-byte totals of the journal counters named by `keys` that exist (repair/core.ts capacity). */
  readJournalCounterTotals(keys: readonly string[]): Promise<Array<{ key: string; lifetime_ids: string; terminal_bytes: string }>>;
  /** The request id and state of the principal's requests among `requestIds`, without their payloads (repair/core.ts repairRequestId probes). */
  listRequestStates(principalKind: string, principalId: string, requestIds: readonly string[]): Promise<Array<{ request_id: string; state: RequestState }>>;
}
