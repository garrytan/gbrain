/** Part 7b (7.3 purge, 7.5 repair): the Rust store adapters for the members in engine-members/part7b-7375-r.ts, over the native members that already exist. */
import type { Part7b7375RepairMembers } from '../../engine-members/part7b-7375-r.ts';
import { throwIfRequestAborted } from '../../request-signal.ts';
import { storeCall, type StoreMember } from './common.ts';
import { deleteOpCheckpoint, readOpCheckpointRecord, writeOpCheckpointRecords } from './op-checkpoint.ts';
import { readAdmittedWriteRequests } from './sync-run-reads.ts';

type Member<K extends keyof Part7b7375RepairMembers> = Part7b7375RepairMembers[K] extends (...args: infer A) => Promise<infer R> ? StoreMember<A, R> : never;

const REPAIR_OP = 'repair';

export const readRepairCursor: Member<'readRepairCursor'> = async (brain, fingerprint) => {
  throwIfRequestAborted();
  const row = await readOpCheckpointRecord(brain, REPAIR_OP, fingerprint);
  return row ? (row.completed_keys as unknown[]) : null;
};

export const writeRepairCursor: Member<'writeRepairCursor'> = (brain, fingerprint, record) => {
  throwIfRequestAborted();
  return writeOpCheckpointRecords(brain, REPAIR_OP, [{ fingerprint, record }]);
};

export const deleteRepairCursor: Member<'deleteRepairCursor'> = (brain, fingerprint) => {
  throwIfRequestAborted();
  return deleteOpCheckpoint(brain, REPAIR_OP, fingerprint);
};

export const readJournalCounterTotals: Member<'readJournalCounterTotals'> = async (brain, keys) => {
  throwIfRequestAborted();
  const rows = await storeCall({ member: 'readJournalCounterTotals' }, () => brain.readCounterRows([...keys])) as Array<{ key: string; lifetime_ids: unknown; terminal_bytes: unknown }>;
  return rows.map(row => ({ key: row.key, lifetime_ids: String(row.lifetime_ids), terminal_bytes: String(row.terminal_bytes) }));
};

export const listRequestStates: Member<'listRequestStates'> = async (brain, principalKind, principalId, requestIds) => {
  throwIfRequestAborted();
  if (!requestIds.length) return [];
  const rows = await readAdmittedWriteRequests(brain, principalKind, principalId, requestIds, false);
  return rows.map(row => ({ request_id: String(row.request_id), state: row.state }));
};
