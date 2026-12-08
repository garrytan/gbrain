import type { BrainEngine } from '../../engine.ts';
import { storeCall, type StoreMember } from './common.ts';
type Member<K extends keyof BrainEngine> = BrainEngine[K] extends (...args: infer A) => Promise<infer R> ? StoreMember<A,R> : never;
export const deletePurgedFeedbackRows: Member<'deletePurgedFeedbackRows'> = async (brain, sourceId, slugs) => ({
  retrieval_event_pages: 0,
  retrieval_event_links: 0,
  retrieval_feedback: 0,
  retrieval_weights: 0,
  'eval_candidates.retrieved_slugs': Number(await storeCall({ member: 'deletePurgedFeedbackRows', sourceId }, () => brain.scrubEvalCandidateSlugs(sourceId, [...slugs]))),
});

export const deletePurgedNameStoreRows: Member<'deletePurgedNameStoreRows'> = async (brain, sourceId, slugs) => ({
  context_volunteer_events: slugs.length === 0 ? 0 : Number(await storeCall({ member: 'deletePurgedNameStoreRows', sourceId }, () => brain.deleteVolunteerEventsForSlugs(sourceId, [...slugs]))),
  mention_gazetteer_entries: 0,
});

export const clearQueryCache: Member<'clearQueryCache'> = async () => 0;
