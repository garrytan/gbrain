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
import type { StoreBrain } from '../store.ts';
import { afterLegacySpellingCheck, refuseMember, storeCall, takeOptions, throwIfAborted, type StoreMember } from './common.ts';
import { callerPolicy } from './caller-page-policy.ts';
import { CALLER_RECORD, pageReadOpts, refuseUnmodelledLineage, storeFoldersUnseeded, storePagePolicy, type StorePrivacyPolicy } from './private-provenance.ts';

export const addTimelineEntry: StoreMember<[slug: string, entry: TimelineInput, opts?: { skipExistenceCheck?: boolean; sourceId?: string }], boolean> =
  async (brain, slug, entry, opts) => {
    const scope = takeOptions('addTimelineEntry', opts, ['skipExistenceCheck', 'sourceId']);
    return afterLegacySpellingCheck(brain, 'addTimelineEntry', slug, scope.sourceId as string | undefined, () =>
      storeCall({ member: 'addTimelineEntry', slug, sourceId: scope.sourceId as string | undefined }, () => brain.addTimelineEntry(slug, entry, scope)));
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
 * hides the rows of a soft-deleted or quarantined page and `floor` hides rows below the tier. `suppressFlagged` hides rows
 * by their write-gate receipts: a store that holds its brain writes its own receipts and applies it (suppress_flagged,
 * held to PGLite by test/engine-parity/timeline.test.ts), but a seeded store holds none of the primary's (the seed does
 * not copy them, seed/not_copied.rs) and would show a row the primary hides, so there it refuses. `requireSafeChunks`
 * and `takesHoldersAllowList` (readPolicyOpts) are never read by the timeline SQL, so they change nothing here either. The top-level `minTrust` and `suppressFlagged` still refuse.
 */
function timelineOptions(brain: StoreBrain, opts: TimelineOpts | undefined): Record<string, unknown> & { excludePrivate?: StorePrivacyPolicy } {
  const scope = takeOptions('getTimeline', opts, ['limit', 'after', 'before', 'sourceId', 'sourceIds'],
    ['excludePrivate', 'eligibility', 'requireSafeChunks', 'takesHoldersAllowList', 'hideSourceMentions']);
  const excludePrivate = storePagePolicy('getTimeline', opts?.excludePrivate, pageReadOpts(brain, CALLER_RECORD));
  const eligibility = opts?.eligibility;
  if (eligibility?.suppressFlagged && storeFoldersUnseeded(brain)) {
    refuseMember('getTimeline', 'eligibility.suppressFlagged: the store holds no write-gate receipts of a seeded brain', 'suppress_flagged_unseeded');
  }
  return {
    ...scope,
    ...(excludePrivate ? { excludePrivate } : {}),
    // `sourceMentionVisibleSql`: the caller's page policy part, as readPageHiddenFromCaller sends it.
    ...(opts?.hideSourceMentions ? { hideSourceMentions: callerPolicy('getTimeline', opts.hideSourceMentions) } : {}),
    // The SQL tests the option for truth, so null and undefined add no clause.
    ...(eligibility ? { eligibleOnly: true, minTrust: eligibility.floor || null, ...(eligibility.suppressFlagged ? { suppressFlagged: true } : {}) } : {}),
  };
}

/**
 * Under the lineage form of the owner-only rule, the SQL also hides a row whose own recorded inputs reach owner-only data
 * (`ownerOnlyTimelineAllowedSql`: `derivation_inputs` and the row's `owner_only_marks`). A store that keeps its own rows
 * applies that test itself (timeline.rs get_timeline, `OwnerOnlySources::row_hidden`). A store seeded from a primary
 * (`foldersUnseeded`, the shadow's) holds neither for a timeline row: the seed copies no `derivation_inputs` and drops
 * every mark that is not a page's (seed/privacy.rs). So there the member serves that form only on a brain that holds no
 * owner-only data (no owner-only source and no mark, a mark the seed dropped included: the SQL guard is off and the row
 * test hides nothing); otherwise it refuses (`refuseUnmodelledLineage`, `rowLineage`). A global mark that closes lineage
 * refuses on every store (`owner_only_closed`).
 */
export const getTimeline: StoreMember<[slug: string, opts?: TimelineOpts], TimelineEntry[]> = async (brain, slug, opts) => {
  const scope = timelineOptions(brain, opts);
  await refuseUnmodelledLineage(brain, 'getTimeline', scope.excludePrivate, { slug, rowLineage: storeFoldersUnseeded(brain) });
  const rows: TimelineEntry[] = await storeCall({ member: 'getTimeline', slug }, () => brain.getTimeline(slug, scope));
  return rows.map((row) => toTimelineEntry(row));
};

export const readNewestTimelineEntryId: StoreMember<[sourceId: string, slug: string, date: string, summary: string], number | null> =
  async (brain, sourceId, slug, date, summary) => {
    const id: number | null = await storeCall({ member: 'readNewestTimelineEntryId', slug, sourceId }, () => brain.readNewestTimelineEntryId(sourceId, slug, date, summary));
    return id === null || id === undefined ? null : Number(id);
  };
