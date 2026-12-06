/**
 * The timeline repair reads and row rewrite of src/core/engine-sql/timeline-repair-reads.ts: the page scans of
 * `gbrain repair timeline`, `timeline-comments`, `timeline-order` and `connector-fences` (listTimelineHistoryPages,
 * listTimelineMarkupRows, listMaterializedMarkerPages, listDateBulletPages, listConnectorFencePages), the retraction
 * check's version reads (listTimelineVersionWitnesses, readTimelineVersionBody) and the comment-row rewrite
 * (rewriteTimelineRow). None applies a read policy, so none takes one. An id, cursor or limit the SQL engines would
 * fail to bind refuses rather than being guessed at. See rust/docs/store/timeline_queries.md.
 *
 * Export only BrainEngine members from this file, each a `StoreMember` named after the member it serves (see tags.ts):
 * index.ts spreads the whole module into STORE_MEMBERS, so every export is served. Helpers stay unexported.
 */
import type { TimelineHistoryQuery, TimelineRepairPage, TimelineVersionBody, TimelineVersionWitness } from '../../engine-sql/timeline-repair-reads.ts';
import { refuseMember, storeCall, type StoreMember } from './common.ts';

function integer(member: string, what: string, n: number): number {
  if (!Number.isSafeInteger(n)) refuseMember(member, `${what} that is not an integer`);
  return n;
}

const page = (r: TimelineRepairPage): TimelineRepairPage =>
  ({ id: Number(r.id), source_id: r.source_id, slug: r.slug, compiled_truth: r.compiled_truth, timeline: r.timeline });

export const listTimelineHistoryPages: StoreMember<[sourceIds: readonly string[], q: TimelineHistoryQuery], TimelineRepairPage[]> =
  async (brain, sourceIds, q) => {
    const member = 'listTimelineHistoryPages';
    const input = 'ids' in q
      ? { sourceIds: [...sourceIds], ids: q.ids.map(id => integer(member, 'a page id', Number(id))) }
      : { sourceIds: [...sourceIds], afterId: integer(member, 'an afterId', q.afterId), limit: Math.max(1, Math.floor(q.limit)) };
    const rows: TimelineRepairPage[] = await storeCall({ member }, () => brain.listTimelineHistoryPages(input));
    return rows.map(page);
  };

export const listTimelineVersionWitnesses: StoreMember<[sourceId: string, slug: string], TimelineVersionWitness[]> = async (brain, sourceId, slug) => {
  const rows: TimelineVersionWitness[] = await storeCall({ member: 'listTimelineVersionWitnesses' }, () => brain.listTimelineVersionWitnesses(sourceId, slug));
  return rows.map(r => ({ id: Number(r.id), body_storage: r.body_storage, page_id: Number(r.page_id),
    generation: r.generation === null || r.generation === undefined ? null : Number(r.generation), content_hash: r.content_hash ?? null }));
};

export const readTimelineVersionBody: StoreMember<[pageId: number, versionId: number], TimelineVersionBody | null> = async (brain, pageId, versionId) => {
  const member = 'readTimelineVersionBody';
  const ids = [integer(member, 'a page id', pageId), integer(member, 'a version id', versionId)] as const;
  const body: TimelineVersionBody | null = await storeCall({ member }, () => brain.readTimelineVersionBody(...ids));
  return body ?? null;
};
