/** Timeline members (BrainEngine addTimelineEntry, addTimelineEntriesBatch, getTimeline). */
import type { TimelineBatchInput } from '../../engine.ts';
import type { TimelineEntry, TimelineInput, TimelineOpts } from '../../types.ts';
import { MEETING_SOURCE_PREFIX } from '../../search/meeting-timeline-access.ts';
import { toTimelineEntry } from '../store-codec.ts';
import type { StoreBrain } from '../store.ts';
import { refuseMember, storeCall, takeOptions, throwIfAborted, type StoreMember } from './common.ts';
import { CALLER_RECORD, callerTiers, refuseUnmodelledLineage, storePagePolicy, type StorePrivacyPolicy } from './private-provenance.ts';

export const addTimelineEntry: StoreMember<[slug: string, entry: TimelineInput, opts?: { skipExistenceCheck?: boolean; sourceId?: string }], boolean> =
  (brain, slug, entry, opts) => {
    const scope = takeOptions('addTimelineEntry', opts, ['skipExistenceCheck', 'sourceId']);
    return storeCall({ member: 'addTimelineEntry', slug, sourceId: scope.sourceId as string | undefined }, () => brain.addTimelineEntry(slug, entry, scope));
  };

export const addTimelineEntriesBatch: StoreMember<[entries: TimelineBatchInput[], opts?: { auditSite?: unknown; signal?: AbortSignal }], number> = (brain, entries, opts) => {
  takeOptions('addTimelineEntriesBatch', opts, [], ['auditSite', 'signal']);
  throwIfAborted(opts?.signal);
  // SQL JSON.stringify uses Date.toJSON; native argument encoding otherwise
  // sees a Date as an object instead of the timestamp string SQL receives.
  const encoded = entries.map(entry => {
    const date: unknown = entry.date;
    return { ...entry, date: date instanceof Date ? date.toISOString() : entry.date };
  });
  return storeCall({ member: 'addTimelineEntriesBatch' }, () => brain.addTimelineEntriesBatch(encoded));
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
async function timelineOptions(brain: StoreBrain, opts: TimelineOpts | undefined): Promise<Record<string, unknown>> {
  const scope = takeOptions('getTimeline', opts, ['limit', 'after', 'before', 'sourceId', 'sourceIds'],
    ['excludePrivate', 'excludeDiary', 'eligibility', 'requireSafeChunks', 'takesHoldersAllowList']);
  const excludePrivate = await storePagePolicy(brain, 'getTimeline', opts?.excludePrivate, await callerTiers(brain, opts?.excludePrivate, CALLER_RECORD));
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
 * data (no owner-only source and no mark, a mark the seed dropped included: the SQL guard is off and the row test hides
 * nothing); otherwise it refuses (`refuseUnmodelledLineage`, `rowLineage`).
 */
export const getTimeline: StoreMember<[slug: string, opts?: TimelineOpts], TimelineEntry[]> = async (brain, slug, opts) => {
  const scope = await timelineOptions(brain, opts);
  await refuseUnmodelledLineage(brain, 'getTimeline', scope.excludePrivate as StorePrivacyPolicy | undefined, { slug, rowLineage: true });
  if (opts?.excludeDiary && slug.toLowerCase().startsWith('life/diary/')) return [];
  const rows: TimelineEntry[] = await storeCall({ member: 'getTimeline', slug }, () => brain.getTimeline(slug, scope));
  if (opts?.excludeDiary && rows.some((r) => (r.source ?? '').toLowerCase().includes('life/diary/') || (r as { event_page_id?: number | null }).event_page_id != null)) {
    refuseMember('getTimeline', 'excludeDiary with diary-referenced or event-linked timeline rows is unmodelled in store');
  }
  if (scope.excludePrivate && rows.some((r) => (r.source ?? '').startsWith(MEETING_SOURCE_PREFIX))) {
    refuseMember('getTimeline', 'excludePrivate with timeline rows copied from a meeting is unmodelled in store');
  }
  return rows.map((row) => toTimelineEntry(row));
};
