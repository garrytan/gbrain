import type { GuestMarkRow } from '../../engine-sql/guest-notes.ts';
import { storeCall } from './common.ts';
import type { StoreMember } from './common.ts';



/** The guest marks of `pageIds`, each with whether the owner kept its page. */
export const readGuestMarks: StoreMember<[pageIds: readonly number[]], GuestMarkRow[]> = async (brain, pageIds) =>
  pageIds.length === 0 ? [] : storeCall({ member: 'readGuestMarks' }, () => brain.readGuestMarks([...pageIds]));
