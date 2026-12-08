/**
 * Timeline members (BrainEngine addTimelineEntry, addTimelineEntriesBatch, getTimeline, readNewestTimelineEntryId). getTimeline takes the page
 * privacy policy of `excludePrivate` (storePagePolicy): a hidden page reads no rows, and an entry drops when the policy
 * hides its event page. A caller's reader identity and private-readable grant ride along (callerReaders). An
 * `eligibility` policy hides the rows of a soft-deleted or quarantined page (`projectionEligibleSql`), and its `floor`
 * and `suppressFlagged` filter each row by the tier its write stamped and its write-gate receipts. See
 * rust/docs/store/links-graph-timeline.md.
 */
import type { TimelineBatchInput } from '../../engine.ts';
import type { TimelineEntry, TimelineInput, TimelineOpts } from '../../types.ts';
import { toTimelineEntry } from '../store-codec.ts';
import { afterLegacySpellingCheck, refuseMember, storeCall, takeOptions, throwIfAborted, type StoreMember } from './common.ts';
import { onSeededStore } from '../seeded-store.ts';
import { CALLER_RECORD, refuseUnmodelledLineage, storePagePolicy, type StorePrivacyPolicy } from './private-provenance.ts';

export const addTimelineEntry: StoreMember<[slug: string, entry: TimelineInput, opts?: { skipExistenceCheck?: boolean; sourceId?: string }], boolean> =
  async (brain, slug, entry, opts) => {
    const scope = takeOptions('addTimelineEntry', opts, ['skipExistenceCheck', 'sourceId']);
    return afterLegacySpellingCheck(brain, 'addTimelineEntry', slug, scope.sourceId as string | undefined, () =>
      storeCall({ member: 'addTimelineEntry', slug, sourceId: scope.sourceId as string | undefined }, () => brain.addTimelineEntry(slug, entry, scope)));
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
 * hides the rows of a soft-deleted or quarantined page and `floor` hides rows below the tier. `suppressFlagged` hides rows
 * by their write-gate receipts: a store that holds its brain writes its own receipts and applies it (suppress_flagged,
 * held to PGLite by test/engine-parity/timeline.test.ts), but a seeded store holds none of the primary's (the seed does
 * not copy them, seed/not_copied.rs) and would show a row the primary hides, so there it refuses. `requireSafeChunks`
 * and `takesHoldersAllowList` (readPolicyOpts) are never read by the timeline SQL, so they change nothing here either. The top-level `minTrust` and `suppressFlagged` still refuse.
 */
function timelineOptions(opts: TimelineOpts | undefined): Record<string, unknown> {
  const scope = takeOptions('getTimeline', opts, ['limit', 'after', 'before', 'sourceId', 'sourceIds'],
    ['excludePrivate', 'eligibility', 'requireSafeChunks', 'takesHoldersAllowList']);
  const excludePrivate = storePagePolicy('getTimeline', opts?.excludePrivate, CALLER_RECORD);
  const eligibility = opts?.eligibility;
  if (eligibility?.suppressFlagged && onSeededStore()) refuseMember('getTimeline', 'eligibility.suppressFlagged: the store holds no write-gate receipts of a seeded brain', 'suppress_flagged_unseeded');
  return {
    ...scope,
    ...(excludePrivate ? { excludePrivate } : {}),
    // The SQL tests the option for truth, so null and undefined add no clause.
    ...(eligibility ? { eligibleOnly: true, minTrust: eligibility.floor || null, ...(eligibility.suppressFlagged ? { suppressFlagged: true } : {}) } : {}),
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
  const scope = timelineOptions(opts);
  await refuseUnmodelledLineage(brain, 'getTimeline', scope.excludePrivate as StorePrivacyPolicy | undefined, { slug, rowLineage: true });
  const rows: TimelineEntry[] = await storeCall({ member: 'getTimeline', slug }, () => brain.getTimeline(slug, scope));
  return rows.map((row) => toTimelineEntry(row));
};

export const readNewestTimelineEntryId: StoreMember<[sourceId: string, slug: string, date: string, summary: string], number | null> =
  async (brain, sourceId, slug, date, summary) => {
    const id: number | null = await storeCall({ member: 'readNewestTimelineEntryId', slug, sourceId }, () => brain.readNewestTimelineEntryId(sourceId, slug, date, summary));
    return id === null || id === undefined ? null : Number(id);
  };
