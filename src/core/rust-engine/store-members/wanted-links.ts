import type { WantedLinkRowsReplacement } from '../../engine.ts';
import { storeCall } from './common.ts';
import type { StoreMember } from './common.ts';



export const lockRegisteredSourceIds: StoreMember<[sourceIds: readonly string[]], string[]> = async (brain, sourceIds) =>
  sourceIds.length === 0 ? [] : storeCall({ member: 'lockRegisteredSourceIds' }, () => brain.lockRegisteredSourceIds([...sourceIds]));


export const replaceWantedLinkRows: StoreMember<[origin: { pageId: number; sourceId: string }, replacement: WantedLinkRowsReplacement], number> =
  (brain, origin, replacement) =>
    storeCall({ member: 'replaceWantedLinkRows', sourceId: origin.sourceId }, () => brain.replaceWantedLinkRows(
      { pageId: origin.pageId, sourceId: origin.sourceId },
      { rows: [...replacement.rows], producers: [...replacement.producers], readAt: replacement.readAt ?? null }));
