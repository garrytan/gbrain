import type { AdmissionSourceRow, SourceStateOptions, SourceStateRow } from '../../engine-sql/write-misc.ts';
import { refuseNulText } from '../store-codec.ts';
import { lockingReadCheck, storeCall, type StoreMember } from './common.ts';
import { packOf } from './c1-carry-common.ts';

/**
 * The source's incarnation, archived flag, local path and config, or null (gbrain-store `write_misc`). `lock: 'share'`
 * asks the SQL engines to hold the row FOR SHARE; the store runs one write transaction at a time, so the lock itself is
 * not needed, but a read-only transaction refuses it as Postgres refuses FOR SHARE (lockingReadCheck). Carried from the
 * backup's store-members/write-misc.ts (848ca507b7).
 */
export const readSourceState: StoreMember<[sourceId: string, opts?: SourceStateOptions], SourceStateRow | null> = async (brain, sourceId, opts) => {
  if (opts?.lock === 'share') await lockingReadCheck(brain, 'readSourceState', [sourceId], 'SELECT FOR SHARE');
  return storeCall({ member: 'readSourceState', sourceId }, () => brain.readSourceState(sourceId));
};

/**
 * Page admission's source row and its guest row, or null (gbrain-store `write_misc`): `kind` and `role` as the text of
 * `config.kind` and `config.role`, the guest writers and trust ceiling null without a guest row. The store has no
 * row-level security, so guest_sources_hidden is false. A source id with a NUL byte refuses with 22021, as Postgres does.
 */
export const readAdmissionSource: StoreMember<[sourceId: string], AdmissionSourceRow | null> = async (brain, sourceId) => {
  refuseNulText(sourceId);
  return storeCall({ member: 'readAdmissionSource', sourceId }, () => brain.readAdmissionSource(sourceId));
};

/** The store always keeps shared skillpack records (there is no older schema without them), so the table is present. */
export const sharedSkillPackTablePresent: StoreMember<[], boolean> = async () => true;

export const hasSharedSkillPack: StoreMember<[sourceId: string, incarnation: string], boolean> = async (brain, sourceId, incarnation) =>
  (await packOf(brain, 'hasSharedSkillPack', sourceId, incarnation)) !== null;

export const isSourceClaimed: StoreMember<[sourceId: string], boolean> = (brain, sourceId) =>
  storeCall({ member: 'isSourceClaimed', sourceId }, () => brain.isSourceClaimed(sourceId));
