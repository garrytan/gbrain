/**
 * The retrieval feedback members (BrainEngine insertRetrievalEvents, readRetrievalEvent, applyRetrievalRatings,
 * readPageFeedbackWeights; SQL in
 * engine-sql/retrieval-feedback.ts), served from the store's feedback records (rust/crates/gbrain-store/src/retrieval_feedback.rs,
 * rust/docs/store/retrieval-feedback.md). The retention prune and the weight reset stay raw SQL and refuse on a Rust
 * brain.
 */
import type { RetrievalEventInsert, RetrievalEventRead } from '../../engine-sql/retrieval-feedback.ts';
import { storeCall } from './common.ts';
import type { StoreMember } from './common.ts';

export const insertRetrievalEvents: StoreMember<[events: RetrievalEventInsert[]], void> = async (brain, events) => {
  if (!events.length) return;
  await storeCall({ member: 'insertRetrievalEvents' }, () => brain.insertRetrievalEvents(events.map(e => ({
    id: e.id, client_id: e.client_id, op: e.op,
    pages: e.pages.map(p => ({ source_id: p.source_id, slug: p.slug, content_hash: p.content_hash ?? null, rank: p.rank, cited: p.cited })),
    links: e.links.map(l => ({ source_id: l.source_id, edge_key: l.edge_key, to_slug: l.to_slug })),
  }))));
};

export const readRetrievalEvent: StoreMember<[id: string], RetrievalEventRead | null> = async (brain, id) =>
  await storeCall({ member: 'readRetrievalEvent' }, () => brain.readRetrievalEvent(id)) as RetrievalEventRead | null;
