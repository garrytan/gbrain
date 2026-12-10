import { storeCall, type StoreMember } from './common.ts';

export const listAttendedOriginSlugs: StoreMember<[sourceId: string, slugs?: readonly string[]], string[]> =
  (brain, sourceId, slugs) => storeCall({ member: 'listAttendedOriginSlugs', sourceId },
    () => brain.listAttendedOriginSlugs(sourceId, slugs ? [...slugs] : null));
