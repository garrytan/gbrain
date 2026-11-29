/** Timeline members (BrainEngine addTimelineEntry, addTimelineEntriesBatch, getTimeline). */
import type { TimelineBatchInput } from '../../engine.ts';
import type { TimelineEntry, TimelineInput, TimelineOpts } from '../../types.ts';
import { toTimelineEntry } from '../store-codec.ts';
import type { StoreBrain } from '../store.ts';
import { refuseMember, storeCall, takeOptions, throwIfAborted, type StoreMember } from './common.ts';
import { storePagePolicy, type StorePrivacyPolicy } from './private-provenance.ts';

export const addTimelineEntry: StoreMember<[slug: string, entry: TimelineInput, opts?: { skipExistenceCheck?: boolean; sourceId?: string }], boolean> =
  (brain, slug, entry, opts) => {
    const scope = takeOptions('addTimelineEntry', opts, ['skipExistenceCheck', 'sourceId']);
    return storeCall({ member: 'addTimelineEntry', slug, sourceId: scope.sourceId as string | undefined }, () => brain.addTimelineEntry(slug, entry, scope));
  };

export const addTimelineEntriesBatch: StoreMember<[entries: TimelineBatchInput[], opts?: { auditSite?: unknown; signal?: AbortSignal }], number> = (brain, entries, opts) => {
  takeOptions('addTimelineEntriesBatch', opts, [], ['auditSite', 'signal']);
  throwIfAborted(opts?.signal);
  return storeCall({ member: 'addTimelineEntriesBatch' }, () => brain.addTimelineEntriesBatch(entries));
};

/**
 * `getTimeline`'s options as the store reads them. `excludePrivate` is the page policy the SQL applies to the page and
 * to each entry's event page (engine-sql/timeline.ts `privatePagesFilterForCaller('p')` and
 * `privateTimelineEventFilterForCaller('te')`); a caller whose policy is wider than the store's refuses
 * (private-provenance.ts). `eligibility` is `projectionEligibleSql('timeline_entries', 'te', ..)`: any policy object
 * hides the rows of a soft-deleted or quarantined page and `floor` hides rows below the tier. `suppressFlagged` refuses:
 * it hides rows by their write-gate receipts, which the shadow seed does not copy (seed/not_copied.rs), so a seeded store
 * would show a row the primary hides. `requireSafeChunks` and `takesHoldersAllowList` (readPolicyOpts) are never read by
 * the timeline SQL, so they change nothing here either. The top-level `minTrust` and `suppressFlagged` still refuse.
 */
function timelineOptions(opts: TimelineOpts | undefined): Record<string, unknown> {
  const scope = takeOptions('getTimeline', opts, ['limit', 'after', 'before', 'sourceId', 'sourceIds'],
    ['excludePrivate', 'eligibility', 'requireSafeChunks', 'takesHoldersAllowList']);
  const excludePrivate = storePagePolicy('getTimeline', opts?.excludePrivate, { callerReaders: true, callerRecord: true });
  const eligibility = opts?.eligibility;
  if (eligibility?.suppressFlagged) refuseMember('getTimeline', 'eligibility.suppressFlagged: the store holds no write-gate receipts of a seeded brain', 'suppress_flagged_unseeded');
  return {
    ...scope,
    ...(excludePrivate ? { excludePrivate } : {}),
    // The SQL tests the option for truth, so null and undefined add no clause.
    ...(eligibility ? { eligibleOnly: true, minTrust: eligibility.floor || null } : {}),
  };
}

/**
 * Under the lineage form of the owner-only rule, the SQL also hides a row whose own recorded inputs reach owner-only data
 * (`ownerOnlyTimelineAllowedSql`: `derivation_inputs` and the row's `owner_only_marks`). The store keeps neither for a
 * timeline row (owner_only.rs, owner_only_marks.rs), so it serves that form only on a brain that holds no owner-only
 * data (no owner-only source and no mark: the SQL guard is off and the row test hides nothing); otherwise it refuses.
 * The closed form needs no such read: it hides every page while the guard is on, the holding page included.
 */
async function refuseUnjudgedLineage(brain: StoreBrain, slug: string, policy: StorePrivacyPolicy | undefined): Promise<void> {
  if (policy?.ownerOnly !== 'lineage') return;
  const state: { held?: boolean } = await storeCall({ member: 'getTimeline', slug }, () => brain.ownerOnlyMarkState());
  if (state.held !== false) refuseMember('getTimeline', 'excludePrivate on a brain that holds owner-only data: the store keeps no timeline-row lineage', 'owner_only_lineage');
}

export const getTimeline: StoreMember<[slug: string, opts?: TimelineOpts], TimelineEntry[]> = async (brain, slug, opts) => {
  const scope = timelineOptions(opts);
  await refuseUnjudgedLineage(brain, slug, scope.excludePrivate as StorePrivacyPolicy | undefined);
  const rows: TimelineEntry[] = await storeCall({ member: 'getTimeline', slug }, () => brain.getTimeline(slug, scope));
  return rows.map((row) => toTimelineEntry(row));
};
