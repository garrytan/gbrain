
import { storeCall, takeOptions, type StoreMember } from './common.ts';

/** `{ chunker_version }` of a live, unsegmented page (0 when it has none), or null. */
export const getPageSealState: StoreMember<[pageId: number], { chunker_version: number | null } | null> = async (brain, pageId) => {
  const version = await storeCall({ member: 'getPageSealState' }, () => brain.getPageSealState(pageId)) as number | null;
  return version === null ? null : { chunker_version: version };
};

export const refreshPageOrigin: StoreMember<[slug: string, opts: { sourceId: string; sourcePath: string; sourceUri?: string | null }], void> =
  async (brain, slug, opts) => {
    await storeCall({ member: 'refreshPageOrigin', slug, sourceId: opts.sourceId }, () => brain.refreshPageOrigin(slug, {
      sourceId: opts.sourceId, sourcePath: opts.sourcePath, sourceUri: opts.sourceUri ?? null,
    }));
  };

/**
 * Stamps one page's chunker version, live or soft deleted, in `opts.sourceId` (the default source when unset); a missing
 * page changes nothing. `version` goes to the store as the text the SQL engines bind (`String(version)`); the store casts
 * it as `smallint`, so a fraction or a value outside -32768..32767 is rejected as PGLite rejects it.
 */
export const setChunkerVersion: StoreMember<[slug: string, version: number, opts?: { sourceId?: string }], void> = async (brain, slug, version, opts) => {
  const { sourceId } = takeOptions('setChunkerVersion', opts, ['sourceId']) as { sourceId?: string };
  await storeCall({ member: 'setChunkerVersion', slug, sourceId }, () => brain.setChunkerVersion(slug, String(version), sourceId));
};
