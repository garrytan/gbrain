/**
 * Repair bookkeeping (BrainEngine listSourceIncarnations through deleteOrphanConnectorCheckpoint, the statements of
 * engine-sql/repair-bookkeeping.ts). What the store keeps for each and what a member answers for what it does not keep:
 * rust/docs/store/repair-bookkeeping.md.
 */
import type { SourceIncarnationListRow } from '../../engine-sql/sources.ts';
import { storeCall } from './common.ts';
import type { StoreMember } from './common.ts';

/** Each named source's incarnation, in id order (`ORDER BY id COLLATE "C"`); a missing source is left out. */
export const listSourceIncarnations: StoreMember<[sourceIds: readonly string[]], SourceIncarnationListRow[]> =
  async (brain, sourceIds) => {
    const out: SourceIncarnationListRow[] = [];
    for (const id of [...new Set(sourceIds)].sort()) {
      const row: { incarnation: unknown } | null =
        await storeCall({ member: 'listSourceIncarnations', sourceId: id }, () => brain.readSourceIncarnation(id));
      if (row) out.push({ id, incarnation: String(row.incarnation) });
    }
    return out;
  };
