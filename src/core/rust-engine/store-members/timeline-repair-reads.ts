import type {TimelineRepairPage,TimelineHistoryQuery} from '../../engine-sql/timeline-repair-reads.ts';
import {refuseMember,storeCall,type StoreMember} from './common.ts';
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
