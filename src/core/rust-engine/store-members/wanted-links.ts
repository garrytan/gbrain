/**
 * Wanted-link writes (rust/docs/store/wanted-links.md): replaceWantedLinkRows, the row write that `replaceWantedLinks`
 * (wanted-links-store.ts) sends once it has filtered, sanitized and locked the rows. The SQL engines run
 * engine-sql/wanted-links.ts; the store keeps one record per row and answers the rows written.
 *
 * Export only BrainEngine members from this file, each a `StoreMember` named after the member it serves (see tags.ts):
 * index.ts spreads the whole module into STORE_MEMBERS, so every export is served.
 */
import type { WantedLinkRowsReplacement } from '../../engine.ts';
import { storeCall, type StoreMember } from './common.ts';

export const replaceWantedLinkRows: StoreMember<[origin: { pageId: number; sourceId: string }, replacement: WantedLinkRowsReplacement], number> =
  (brain, origin, replacement) => storeCall({ member: 'replaceWantedLinkRows', sourceId: origin.sourceId },
    () => brain.replaceWantedLinkRows({ pageId: origin.pageId, sourceId: origin.sourceId },
      { rows: replacement.rows, producers: replacement.producers, readAt: replacement.readAt })) as Promise<number>;
