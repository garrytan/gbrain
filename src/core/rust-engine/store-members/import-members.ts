/**
 * The page seal read and stamp of the import path (BrainEngine getPageSealState, setChunkerVersion), served by
 * gbrain-store `import_members`.
 */
import { storeCall, takeOptions, type StoreMember } from './common.ts';

/** `{ chunker_version }` of a live, unsegmented page (0 when it has none), or null. */
export const getPageSealState: StoreMember<[pageId: number], { chunker_version: number | null } | null> = async (brain, pageId) => {
  const version = await storeCall({ member: 'getPageSealState' }, () => brain.getPageSealState(pageId)) as number | null;
  return version === null ? null : { chunker_version: version };
};

/**
 * Stamps one page's chunker version, live or soft deleted, in `opts.sourceId` (the default source when unset); a missing
 * page changes nothing. The store takes the version as the text PGLite binds (`String(version)`) and casts it as
 * Postgres casts text to smallint, so a fraction or a value outside -32768..32767 is rejected as PGLite rejects it.
 */
export const setChunkerVersion: StoreMember<[slug: string, version: number, opts?: { sourceId?: string }], void> = async (brain, slug, version, opts) => {
  const { sourceId } = takeOptions('setChunkerVersion', opts, ['sourceId']) as { sourceId?: string };
  await storeCall({ member: 'setChunkerVersion', slug, sourceId }, () => brain.setChunkerVersion(slug, String(version), sourceId));
};
