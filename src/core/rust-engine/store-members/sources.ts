import type { LiveSlugAliasRow } from '../../engine-sql/link-slug-reads.ts';
import type { SourceSlugProbe } from '../../engine-sql/link-slug-reads.ts';
import type { SyncCheckpointAdvance } from '../../engine-sql/sources.ts';
/** Source members (BrainEngine listAllSources, updateSourceConfig, getSource, listSourceLocalPaths, getSourceStrictness). */
import type { SourceDetailRow, SourceRow } from '../../engine.ts';
import type { ImportOriginDirRow, SlugSampleRow } from '../../engine-sql/sources.ts';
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
export const markSourceSynced: StoreMember<[sourceId: string], boolean> = (brain, sourceId) =>
  storeCall({ member: 'markSourceSynced', sourceId }, () => brain.markSourceSynced(sourceId, {}));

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



/** Link preparation's live alias targets; the store answers in alias byte order (the SQL states no order). */
export const readLiveSlugAliases: StoreMember<[sourceId: string, targets: readonly string[]], LiveSlugAliasRow[]> = async (brain, sourceId, targets) =>
  targets.length ? storeCall({ member: 'readLiveSlugAliases', sourceId }, () => brain.readLiveSlugAliases(sourceId, [...targets])) as Promise<LiveSlugAliasRow[]> : [];


/** Link preparation's slug fingerprint; the store's hash is its own (a sum of per-slug FNV-1a hashes), as the caller only compares it with itself. */
export const readSourceSlugProbe: StoreMember<[sourceId: string, afterId: number], SourceSlugProbe> = (brain, sourceId, afterId) =>
  storeCall({ member: 'readSourceSlugProbe', sourceId }, () => brain.readSourceSlugProbe(sourceId, afterId)) as Promise<SourceSlugProbe>;
