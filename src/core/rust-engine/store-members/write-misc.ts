import type { StoreBrain } from '../store.ts';
import type { SourceStateOptions, SourceStateRow } from '../../engine-sql/write-misc.ts';
import { storeCall, type StoreMember } from './common.ts';

/**
 * The source's incarnation, archived flag, local path and config, or null (gbrain-store `write_misc`). `lock: 'share'`
 * asks the SQL engines to hold the row FOR SHARE; the store runs one write transaction at a time, so the option changes
 * nothing here. Carried from the backup's store-members/write-misc.ts (848ca507b7).
 */
export const readSourceState: StoreMember<[sourceId: string, opts?: SourceStateOptions], SourceStateRow | null> = (brain, sourceId) =>
  storeCall({ member: 'readSourceState', sourceId }, () => brain.readSourceState(sourceId));
const packOf = (brain: StoreBrain, member: string, sourceId: string, incarnation: string) =>
  storeCall({ member, sourceId }, () => brain.readSharedSkillPack({ sourceId, incarnation })) as Promise<{ pack_id: string } | null>;

export const hasSharedSkillPack: StoreMember<[sourceId: string, incarnation: string], boolean> = async (brain, sourceId, incarnation) =>
  (await packOf(brain, 'hasSharedSkillPack', sourceId, incarnation)) !== null;

export const isSourceClaimed: StoreMember<[sourceId: string], boolean> = (brain, sourceId) =>
  storeCall({ member: 'isSourceClaimed', sourceId }, () => brain.isSourceClaimed(sourceId));
