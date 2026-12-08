import {createHash} from 'node:crypto';
/**
 * The persistence brain identity (BrainEngine readPersistenceBrainId), served from the id the store mints when it
 * creates a brain (`brain.getBrainIdentity()`, rust/docs/store/journal.md). PGLite reads the same value from its
 * `persistence_brain` row: a lowercase hyphenated UUID, or null when the row is missing. A store without an id
 * rejects `writer_not_initialized`; the member answers null for it, as PGLite does for a missing row.
 */
import { storeErrorCode } from '../store-errors.ts';
import { storeCall, type StoreMember } from './common.ts';

export const readPersistenceBrainId: StoreMember<[], string | null> = async (brain) => {
  try {
    const identity: { brain_id?: unknown } = await storeCall({ member: 'readPersistenceBrainId' }, () => brain.getBrainIdentity());
    return typeof identity.brain_id === 'string' && identity.brain_id !== '' ? identity.brain_id : null;
  } catch (error) {
    if (storeErrorCode(error) === 'writer_not_initialized') return null;
    throw error;
  }
};

export const readSharedSkillServingEpoch: StoreMember<[], string | null> = async (brain) => {
  const brainId = await readPersistenceBrainId(brain);
  if (brainId === null) return null;
  const h = createHash('sha256').update(`gbrain-shared-skill-serving-epoch\0${brainId}`).digest('hex');
  // Version 4, RFC 4122 variant bits, so it reads as the gen_random_uuid() value Postgres and PGLite hold.
  const variant = ((parseInt(h[16], 16) & 0x3) | 0x8).toString(16);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${variant}${h.slice(17, 20)}-${h.slice(20, 32)}`;
};
