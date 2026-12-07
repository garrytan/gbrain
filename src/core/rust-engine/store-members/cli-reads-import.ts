/**
 * The reads of the CLI import and extract paths (BrainEngine listSourceRecords through filterPagesAtRevision), served
 * by gbrain-store `cli_reads::import`. What the store does not keep (commit columns, ingestion receipts, guest_sources,
 * page trust) and what each member answers for it: rust/docs/store/cli-reads-import.md. readSyncDispatchRow builds the
 * sync routing row from readSourceState and hasCompanyBrainReceipt.
 */
import type { GuestSourceLookupRow, LinkPageMetadataRow, SourceIncarnationRow, SourceRecordRow, StoredTimelineRow } from '../../engine.ts';
import type { SyncDispatchRow } from '../../engine-sql/sync-dispatch.ts';
import type { SourceStateRow } from '../../engine-sql/write-misc.ts';
import { withDates } from '../store-codec.ts';
import { storeCall, type StoreMember } from './common.ts';
import { readBrainMode } from './writer-release.ts';
import { refuseMember } from './common.ts';

export const listSourceRecords: StoreMember<[], SourceRecordRow[]> = async (brain) => {
  const rows: SourceRecordRow[] = await storeCall({ member: 'listSourceRecords' }, () => brain.listSourceRecords());
  return rows.map(row => withDates(row, ['last_sync_at', 'created_at', 'newest_content_at']));
};

export const readSourceIncarnation: StoreMember<[sourceId: string], SourceIncarnationRow | null> = (brain, sourceId) =>
  storeCall({ member: 'readSourceIncarnation', sourceId }, () => brain.readSourceIncarnation(sourceId));

/**
 * The sync routing row from the store's own source reads: `claimed` is `isSourceClaimed` (a binding at the source's
 * incarnation) and `modes` is the one brain row's stored mode, as `readManagedModeRows` answers.
 */
export const readSyncDispatchRow: StoreMember<[sourceId: string], SyncDispatchRow> = async (brain, sourceId) => {
  const member = 'readSyncDispatchRow';
  const source: SourceStateRow | null = await storeCall({ member, sourceId }, () => brain.readSourceState(sourceId));
  const modes = [(await readBrainMode(brain, member)).enabled];
  if (!source) return { id: null, archived: null, config: null, incarnation: null, local_path: null, claimed: false, company_receipt: false, modes };
  const receipt: boolean = await storeCall({ member, sourceId }, () => brain.hasCompanyBrainReceipt(sourceId));
  const claimed: boolean = await storeCall({ member, sourceId }, () => brain.isSourceClaimed(sourceId));
  return {
    id: sourceId, archived: source.archived, config: source.config, incarnation: String(source.incarnation),
    local_path: source.local_path, claimed, company_receipt: receipt, modes,
  };
};

export const hasCompanyBrainReceipt: StoreMember<[sourceId: string], boolean> = (brain, sourceId) =>
  storeCall({ member: 'hasCompanyBrainReceipt', sourceId }, () => brain.hasCompanyBrainReceipt(sourceId));

export const readGuestSourceRow: StoreMember<[sourceId: string], GuestSourceLookupRow> = async (brain, sourceId) => {
  const guests: string[] = await storeCall({ member: 'readGuestSourceRow', sourceId }, () => brain.listGuestSourceIds([sourceId]));
  if (guests.includes(sourceId)) refuseMember('readGuestSourceRow', `source ${sourceId} is a guest source (config guest: true) and the store keeps no guest_sources row for its writers`);
  return storeCall({ member: 'readGuestSourceRow', sourceId }, () => brain.readGuestSourceRow(sourceId));
};

/** Whether the source has a guest row (guest_sources.rs), the record `guests init` writes; config alone is not one. */
export const hasGuestSourceRow: StoreMember<[sourceId: string], boolean> = (brain, sourceId) =>
  storeCall({ member: 'hasGuestSourceRow', sourceId }, () => brain.hasGuestSourceRow(sourceId));

export const listGuestSourceIds: StoreMember<[sourceIds: readonly string[]], string[]> = async (brain, sourceIds) =>
  sourceIds.length === 0 ? [] : storeCall({ member: 'listGuestSourceIds' }, () => brain.listGuestSourceIds([...sourceIds]));

export const hasGuestSource: StoreMember<[], boolean> = (brain) =>
  storeCall({ member: 'hasGuestSource' }, () => brain.hasGuestSource());

export const readDatabaseClock: StoreMember<[], string> = (brain) =>
  storeCall({ member: 'readDatabaseClock' }, () => brain.readDatabaseClock());

export const listLinkPageMetadata: StoreMember<[sourceId?: string], LinkPageMetadataRow[]> = (brain, sourceId) =>
  storeCall({ member: 'listLinkPageMetadata', sourceId }, () => brain.listLinkPageMetadata(sourceId));

export const listLinkPageMetadataForSlugs: StoreMember<[sourceId: string, slugs: readonly string[]], LinkPageMetadataRow[]> =
  (brain, sourceId, slugs) => storeCall({ member: 'listLinkPageMetadataForSlugs', sourceId },
    () => brain.readLinkPageMetadataForSlugs(sourceId, [...slugs]));

export const listAttendedOriginSlugs: StoreMember<[sourceId: string, slugs?: readonly string[]], string[]> =
  (brain, sourceId, slugs) => storeCall({ member: 'listAttendedOriginSlugs', sourceId },
    () => brain.listAttendedOriginSlugs(sourceId, slugs ? [...slugs] : null));

export const listStoredTimelineRows: StoreMember<[sourceId: string, slug: string], StoredTimelineRow[]> = (brain, sourceId, slug) =>
  storeCall({ member: 'listStoredTimelineRows', sourceId, slug }, () => brain.listStoredTimelineRows(sourceId, slug));
