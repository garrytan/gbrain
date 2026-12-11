import type { SyncCheckpointAdvance } from '../../engine-sql/sources.ts';
/** Source members (BrainEngine listAllSources, updateSourceConfig, getSource, listSourceLocalPaths, getSourceStrictness). */
import type { SourceDetailRow, SourceRow } from '../../engine.ts';
import type { ImportOriginDirRow, SlugSampleRow, SourceSyncStampOptions } from '../../engine-sql/sources.ts';
import type { StoredSpellingScope } from '../../engine-sql/slug-spellings.ts';
import { toSource, withDates } from '../store-codec.ts';
import { storeCall, takeOptions, type StoreMember } from './common.ts';

export const listAllSources: StoreMember<[opts?: { includeArchived?: boolean; localPathOnly?: boolean }], SourceRow[]> = async (brain, opts) => {
  const rows = await storeCall({ member: 'listAllSources' }, () =>
    brain.listAllSources(takeOptions('listAllSources', opts, ['includeArchived', 'localPathOnly'])));
  return (rows as SourceRow[]).map((row) => toSource(row));
};

export const updateSourceConfig: StoreMember<[sourceId: string, patch: Record<string, unknown>], boolean> = (brain, sourceId, patch) =>
  storeCall({ member: 'updateSourceConfig', sourceId }, () => brain.updateSourceConfig(sourceId, patch));

/** The row or null; `created_at` and `last_sync_at` come back as Dates, like the driver's. */
export const getSource: StoreMember<[sourceId: string], SourceDetailRow | null> = async (brain, sourceId) => {
  const row = await storeCall({ member: 'getSource', sourceId }, () => brain.getSource(sourceId));
  return row ? withDates(row as SourceDetailRow, ['last_sync_at', 'created_at']) : null;
};

export const listSourceLocalPaths: StoreMember<[], string[]> = (brain) =>
  storeCall({ member: 'listSourceLocalPaths' }, () => brain.listSourceLocalPaths());

export const getSourceStrictness: StoreMember<[sourceId: string], boolean> = (brain, sourceId) =>
  storeCall({ member: 'getSourceStrictness', sourceId }, () => brain.getSourceStrictness(sourceId));

/** Sets the source's last sync time to the store clock; false for an unknown source, which changes nothing. */
export const markSourceSynced: StoreMember<[sourceId: string, opts?: SourceSyncStampOptions], boolean> = (brain, sourceId, opts) =>
  storeCall({ member: 'markSourceSynced', sourceId }, () => brain.markSourceSynced(sourceId, takeOptions('markSourceSynced', opts, ['incarnation', 'newestContentAt'])));

/** The duplicate-import check's reads (engine-sql/sources.ts `listImportOriginDirs`): rows in (source, directory) byte order. */
export const listImportOriginDirs: StoreMember<[excludeSourceId: string], ImportOriginDirRow[]> = async (brain, excludeSourceId) =>
  (await storeCall({ member: 'listImportOriginDirs' }, () => brain.listImportOriginDirs(excludeSourceId))) as ImportOriginDirRow[];

export const sampleImportedDirSlugs: StoreMember<[sourceId: string, dirUris: string[]], SlugSampleRow[]> = async (brain, sourceId, dirUris) =>
  (await storeCall({ member: 'sampleImportedDirSlugs', sourceId }, () => brain.sampleImportedDirSlugs(sourceId, dirUris))) as SlugSampleRow[];

export const sampleDefaultHashTwinSlugs: StoreMember<[targetSourceId: string], SlugSampleRow[]> = async (brain, targetSourceId) =>
  (await storeCall({ member: 'sampleDefaultHashTwinSlugs', sourceId: targetSourceId }, () => brain.sampleDefaultHashTwinSlugs(targetSourceId))) as SlugSampleRow[];

export const advanceSyncCheckpoint: StoreMember<[input: SyncCheckpointAdvance], { advanced: boolean; pinnedSlugMode: string | null }> = (brain, input) =>
  storeCall({ member: 'advanceSyncCheckpoint', sourceId: input.sourceId }, () => brain.advanceSyncCheckpoint({
    sourceId: input.sourceId, incarnation: input.incarnation, commit: input.commit, from: input.from,
    acceptAtCommit: input.acceptAtCommit, slugMode: input.slugMode, keepPinnedSlugMode: input.keepPinnedSlugMode,
  })) as Promise<{ advanced: boolean; pinnedSlugMode: string | null }>;


/** A scalar slug read's stored-spelling scan. */
export const readStoredSlugSpellings: StoreMember<[key: string, scope: StoredSpellingScope, after: string, keys?: readonly string[] | null], string[]> = (brain, key, scope, after, keys) =>
  storeCall({ member: 'readStoredSlugSpellings', ...(scope.sourceId !== undefined ? { sourceId: scope.sourceId } : {}) }, () =>
    brain.readStoredSlugSpellings(key, scope.sourceId ?? null, scope.sourceIds ? [...scope.sourceIds] : null, after, keys ? [...keys] : null)) as Promise<string[]>;
