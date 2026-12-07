/**
 * The scrubs of a page purge's retrieval stores, name stores and query cache (BrainEngine deletePurgedFeedbackRows,
 * deletePurgedNameStoreRows and clearQueryCache; SQL in engine-sql/purge-stores.ts), served from the store's eval candidate records
 * (gbrain-store `eval_capture.rs scrub_eval_candidate_slugs`; rust/docs/store/pages.md, "The page purge's retrieval, name and cache
 * scrubs").
 *
 * The store keeps every one of these but the query cache, so each count comes from the store:
 * - `deletePurgedFeedbackRows` takes the retrieval event, link event, rating and weight counts from `scrubPurgedFeedbackRows`
 *   (gbrain-store `retrieval_feedback.rs`, rust/docs/store/retrieval-feedback.md) and the eval candidate count from the store;
 * - `deletePurgedNameStoreRows` takes the volunteer log's count from the store (rust/docs/store/volunteer-events.md) and the
 *   gazetteer's from `scrubPurgedGazetteerEntries` (rust/docs/store/mention-state.md);
 * - `clearQueryCache` answers 0: the store keeps no query cache, so the cache is present and empty, and the purge receipt names no
 *   missing cache, as on a brain whose cache holds no row.
 */
import type { BrainEngine } from '../../engine.ts';
import { storeCall, transactionStatement, type StoreMember } from './common.ts';

type Member<K extends keyof BrainEngine> = BrainEngine[K] extends (...args: infer A) => Promise<infer R> ? StoreMember<A, R> : never;

type FeedbackCounts = { retrieval_event_pages: number; retrieval_event_links: number; retrieval_feedback: number; retrieval_weights: number };

export const deletePurgedFeedbackRows: Member<'deletePurgedFeedbackRows'> = async (brain, sourceId, slugs) => {
  const rows = await storeCall({ member: 'deletePurgedFeedbackRows', sourceId }, () => brain.scrubPurgedFeedbackRows(sourceId, [...slugs])) as FeedbackCounts;
  return {
    retrieval_event_pages: Number(rows.retrieval_event_pages),
    retrieval_event_links: Number(rows.retrieval_event_links),
    retrieval_feedback: Number(rows.retrieval_feedback),
    retrieval_weights: Number(rows.retrieval_weights),
    'eval_candidates.retrieved_slugs': Number(await storeCall({ member: 'deletePurgedFeedbackRows', sourceId }, () => brain.scrubEvalCandidateSlugs(sourceId, [...slugs]))),
  };
};

export const deletePurgedNameStoreRows: Member<'deletePurgedNameStoreRows'> = async (brain, sourceId, slugs) => ({
  context_volunteer_events: slugs.length === 0 ? 0 : Number(await storeCall({ member: 'deletePurgedNameStoreRows', sourceId }, () => brain.deleteVolunteerEventsForSlugs(sourceId, [...slugs]))),
  mention_gazetteer_entries: slugs.length === 0 ? 0 : Number(await storeCall({ member: 'deletePurgedNameStoreRows', sourceId }, () => brain.scrubPurgedGazetteerEntries(sourceId, [...slugs]))),
});

export const clearQueryCache: Member<'clearQueryCache'> = transactionStatement('clearQueryCache', 0);
