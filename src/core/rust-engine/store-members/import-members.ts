/**
 * The import members (BrainEngine getPageSealState, refreshPageOrigin, setChunkerVersion, writeTextProjectionSeal,
 * moveChunkIndexes, getChunkReuseRows): the page and chunk statements a page import runs around its chunk write
 * (engine-sql/pages.ts and engine-sql/chunks.ts on the SQL engines), served by gbrain-store `import_members`.
 * `replaceDerivedAliases` is in aliases.ts with the other page alias rows, `deleteChunksExcept` in chunk-queries.ts and
 * `readSourceChunkerVersion` in part6a-import-members.ts.
 *
 * The store runs one write transaction at a time, so PGLite's row locks are plain reads there. What each member answers
 * and where it differs from PGLite: rust/docs/store/import-members.md.
 */
import type { ChunkMove } from '../../page-state/chunk-moves.ts';
import type { ChunkReuseRow } from '../../types.ts';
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

export const refreshPageOrigin: StoreMember<[slug: string, opts: { sourceId: string; sourcePath: string; sourceUri?: string | null }], void> =
  async (brain, slug, opts) => {
    await storeCall({ member: 'refreshPageOrigin', slug, sourceId: opts.sourceId }, () => brain.refreshPageOrigin(slug, {
      sourceId: opts.sourceId, sourcePath: opts.sourcePath, sourceUri: opts.sourceUri ?? null,
    }));
  };

export const writeTextProjectionSeal: StoreMember<[slug: string, opts: { sourceId: string; revision: string; timelineText: string }], void> =
  async (brain, slug, opts) => {
    await storeCall({ member: 'writeTextProjectionSeal', slug, sourceId: opts.sourceId }, () => brain.writeTextProjectionSeal(slug, {
      sourceId: opts.sourceId, revision: opts.revision, timelineText: opts.timelineText,
    }));
  };

/** Each wave goes to the store with only the columns the UPDATE reads: the id, the target and the span. */
export const moveChunkIndexes: StoreMember<[pageId: number, waves: readonly (readonly ChunkMove[])[]], void> = async (brain, pageId, waves) => {
  await storeCall({ member: 'moveChunkIndexes' }, () => brain.moveChunkIndexes(pageId, waves.map(wave => wave.map(move => ({
    id: move.id, to: move.to, projected_byte_start: move.projected_byte_start ?? null, projected_byte_end: move.projected_byte_end ?? null,
  })))));
};

export const getChunkReuseRows: StoreMember<[slug: string, opts?: { sourceId?: string }], ChunkReuseRow[]> = (brain, slug, opts) =>
  storeCall({ member: 'getChunkReuseRows', slug, sourceId: opts?.sourceId }, () => brain.getChunkReuseRows(slug, opts?.sourceId ?? null));
