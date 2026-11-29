/** Timeline members (BrainEngine addTimelineEntry, addTimelineEntriesBatch, getTimeline). */
import type { TimelineBatchInput } from '../../engine.ts';
import type { TimelineEntry, TimelineInput, TimelineOpts } from '../../types.ts';
import { toTimelineEntry } from '../store-codec.ts';
import { storeCall, takeOptions, throwIfAborted, type StoreMember } from './common.ts';
import { storePagePolicy } from './private-provenance.ts';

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
 * hides the rows of a soft-deleted or quarantined page, `floor` hides rows below the tier and `suppressFlagged` hides
 * flagged agent-written rows. `requireSafeChunks` and `takesHoldersAllowList` (readPolicyOpts) are never read by the
 * timeline SQL, so they change nothing here either. The top-level `minTrust` and `suppressFlagged` still refuse.
 */
function timelineOptions(opts: TimelineOpts | undefined): Record<string, unknown> {
  const scope = takeOptions('getTimeline', opts, ['limit', 'after', 'before', 'sourceId', 'sourceIds'],
    ['excludePrivate', 'eligibility', 'requireSafeChunks', 'takesHoldersAllowList']);
  const excludePrivate = storePagePolicy('getTimeline', opts?.excludePrivate);
  const eligibility = opts?.eligibility;
  return {
    ...scope,
    ...(excludePrivate ? { excludePrivate } : {}),
    // The SQL tests the option for truth, so null and undefined add no clause.
    ...(eligibility ? { eligibleOnly: true, minTrust: eligibility.floor || null, suppressFlagged: eligibility.suppressFlagged === true } : {}),
  };
}

export const getTimeline: StoreMember<[slug: string, opts?: TimelineOpts], TimelineEntry[]> = async (brain, slug, opts) => {
  const scope = timelineOptions(opts);
  const rows: TimelineEntry[] = await storeCall({ member: 'getTimeline', slug }, () => brain.getTimeline(slug, scope));
  return rows.map((row) => toTimelineEntry(row));
};
