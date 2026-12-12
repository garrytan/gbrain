import type {StoredTimelineRow} from '../../engine.ts';
import type {CanonicalTimelineRow} from '../../engine-sql/timeline.ts';
/**
 * The source reads of the CLI import path (BrainEngine listSourceRecords, readSyncDispatchRow, readSourceIncarnation, hasCompanyBrainReceipt, readGuestSourceRow),
 * served by gbrain-store `cli_reads::import`. What the store does not keep: rust/docs/store/cli-reads-import.md.
 */
import type { GuestSourceLookupRow, PageTrustLookup, PageTrustRow, SourceIncarnationRow, SourceRecordRow } from '../../engine.ts';
import type { SyncDispatchRow } from '../../engine-sql/sync-dispatch.ts';
import type { SourceStateRow } from '../../engine-sql/write-misc.ts';
import { withDates } from '../store-codec.ts';
import { refuseMember, storeCall, type StoreMember } from './common.ts';
import { inRustSearchOp } from '../../search/rust-search-op.ts';
import { capabilityMissing } from '../errors.ts';
import { storeNativeCached } from './private-provenance.ts';
import { readBrainMode } from './writer-release.ts';

export const listSourceRecords: StoreMember<[], SourceRecordRow[]> = async (brain) => {
  const rows: SourceRecordRow[] = await storeCall({ member: 'listSourceRecords' }, () => brain.listSourceRecords());
  return rows.map(row => withDates(row, ['last_sync_at', 'created_at', 'newest_content_at']));
};

/**
 * The sync routing row built from the store's own source reads: `claimed` is `isSourceClaimed` (a binding at the source's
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

export const readSourceIncarnation: StoreMember<[sourceId: string], SourceIncarnationRow | null> = (brain, sourceId) =>
  storeCall({ member: 'readSourceIncarnation', sourceId }, () => brain.readSourceIncarnation(sourceId));

export const hasCompanyBrainReceipt: StoreMember<[sourceId: string], boolean> = (brain, sourceId) =>
  storeCall({ member: 'hasCompanyBrainReceipt', sourceId }, () => brain.hasCompanyBrainReceipt(sourceId));

/** Whether any configured source is a guest source. */
export const hasGuestSource: StoreMember<[], boolean> = (brain) =>
  storeCall({ member: 'hasGuestSource' }, () => brain.hasGuestSource());

/**
 * The store keeps no guest_sources table, so it answers "not a guest" for every source. A source whose config says
 * `guest: true` is a guest source whose writer list this brain cannot hold, so the lookup refuses instead of
 * letting the guest write guards (guests/admission.ts) pass it as an ordinary source.
 */
export const readGuestSourceRow: StoreMember<[sourceId: string], GuestSourceLookupRow> = async (brain, sourceId) => {
  const guests: string[] = await storeCall({ member: 'readGuestSourceRow', sourceId }, () => brain.listGuestSourceIds([sourceId]));
  if (guests.includes(sourceId)) refuseMember('readGuestSourceRow', `source ${sourceId} is a guest source (config guest: true) and the store keeps no guest_sources row for its writers`);
  return storeCall({ member: 'readGuestSourceRow', sourceId }, () => brain.readGuestSourceRow(sourceId));
};

export const readDatabaseClock: StoreMember<[], string> = (brain) =>
  storeCall({ member: 'readDatabaseClock' }, () => brain.readDatabaseClock());

export const listStoredTimelineRows: StoreMember<[sourceId: string, slug: string], StoredTimelineRow[]> = (brain, sourceId, slug) =>
  storeCall({ member: 'listStoredTimelineRows', sourceId, slug }, () => brain.listStoredTimelineRows(sourceId, slug));

export const insertCanonicalTimelineRows: StoreMember<[pageId: number, rows: CanonicalTimelineRow[]], void> = async (brain, pageId, rows) => {
  await storeCall({ member: 'insertCanonicalTimelineRows' }, () => brain.insertCanonicalTimelineRows(pageId, rows));
};

/**
 * Trust tier, write origin, activation and guest flags of pages by id and by (source, slug). A store the shadow seed
 * wrote refuses (`suppress_flagged_unseeded`), the comparison-only copy too: the seed copies no write-gate receipts
 * (seed/not_copied.rs), which `flagged` is computed from, so a page flagged on the primary would read unflagged.
 * A negative id names no page on the SQL engines; it is dropped here, since the store reads ids as unsigned.
 */
export const readPageTrustRows: StoreMember<[lookup: PageTrustLookup], PageTrustRow[]> = async (brain, lookup) => {
  // A Rust `search` or `query` keeps the refusal it met here before this read was served (search/rust-search-op.ts).
  if (inRustSearchOp()) throw capabilityMissing('pages', 'readPageTrustRows');
  if ((await storeNativeCached(brain)) !== true) {
    refuseMember('readPageTrustRows', 'flagged: the store holds no write-gate receipts of a seeded brain', 'suppress_flagged_unseeded');
  }
  return storeCall({ member: 'readPageTrustRows' }, () => brain.readPageTrustRows({
    ids: (lookup.ids ?? []).filter(id => !(id < 0)), keys: [...(lookup.keys ?? [])], includeDeleted: lookup.includeDeleted === true,
  }));
};
