/**
 * Part 7b (7.5 fence and timeline scans): the Rust store adapters for the members in engine-members/part7b-7375-f.ts.
 * The store scans its page records and body manifests as the SQL filters its rows (rust/crates/gbrain-store/src/repair_fence_scans.rs,
 * timeline_queries/repair_reads.rs). An id, cursor or limit the SQL engines would fail to bind refuses rather than being guessed at.
 */
import type {
  AtomFenceCandidate, AtomFenceQuery, ContactRowQuery, RepairPageRef, SplitFactsPages, TimelineMarkupQuery, TimelineMarkupRow, TimelineScanPage,
} from '../../engine-members/part7b-7375-f.ts';
import { refuseMember, storeCall, type StoreMember } from './common.ts';

const whole = (n: number) => Math.max(0, Math.floor(n));
const integer = (member: string, what: string, n: number): number => Number.isSafeInteger(n) ? n : refuseMember(member, `${what} that is not an integer`);
const page = (r: TimelineScanPage): TimelineScanPage => ({ id: Number(r.id), source_id: r.source_id, slug: r.slug, compiled_truth: r.compiled_truth, timeline: r.timeline });

export const listContactRowPages: StoreMember<[sourceIds: readonly string[], q: ContactRowQuery], RepairPageRef[]> = async (brain, sourceIds, q) =>
  await storeCall({ member: 'listContactRowPages' }, () => brain.listContactRowPages([...sourceIds],
    { after_id: whole(integer('listContactRowPages', 'an afterId', q.afterId)), limit: Math.max(1, whole(q.limit)), slugs: [...q.slugs] })) as RepairPageRef[];

export const listSplitFactsPages: StoreMember<[sourceIds: readonly string[]], SplitFactsPages> = async (brain, sourceIds) =>
  await storeCall({ member: 'listSplitFactsPages' }, () => brain.listSplitFactsPages([...sourceIds])) as SplitFactsPages;

/** `timeoutMs` changes nothing on the store: its read does not wait on a lock. */
export const listAtomFenceCandidates: StoreMember<[sourceIds: readonly string[], q: AtomFenceQuery], AtomFenceCandidate[]> = async (brain, sourceIds, q) => {
  if (q.atomId !== null && !(Number.isSafeInteger(q.atomId) && q.atomId > 0)) refuseMember('listAtomFenceCandidates', 'an atom id that is not a positive integer');
  return await storeCall({ member: 'listAtomFenceCandidates' }, () => brain.listAtomFenceCandidates([...sourceIds],
    { atom_id: q.atomId, after_id: whole(integer('listAtomFenceCandidates', 'an afterId', q.afterId)), limit: whole(q.limit) })) as AtomFenceCandidate[];
};

/** `timeoutMs` changes nothing, as for listAtomFenceCandidates. */
export const listPageTruths: StoreMember<[ids: readonly number[], opts?: { timeoutMs?: number }], Array<{ id: number; body: string | null }>> = async (brain, ids) => {
  if (!ids.every(id => Number.isSafeInteger(Number(id)))) refuseMember('listPageTruths', 'a page id that is not an integer');
  return await storeCall({ member: 'listPageTruths' }, () => brain.listPageTruths(ids.map(Number))) as Array<{ id: number; body: string | null }>;
};

export const listConnectorFencePages: StoreMember<[sourceIds: readonly string[], kinds: readonly string[], segmented: boolean], TimelineScanPage[]> = async (brain, sourceIds, kinds, segmented) => {
  const rows: TimelineScanPage[] = await storeCall({ member: 'listConnectorFencePages' }, () => brain.listConnectorFencePages({ sourceIds: [...sourceIds], kinds: [...kinds], segmented }));
  return rows.map(page);
};

export const listDateBulletPages: StoreMember<[sourceIds: readonly string[], afterId: number, slugs: readonly string[], limit: number], TimelineScanPage[]> =
  async (brain, sourceIds, afterId, slugs, limit) => {
    const input = { sourceIds: [...sourceIds], afterId: integer('listDateBulletPages', 'an afterId', afterId), slugs: [...slugs], limit: Math.max(1, Math.floor(limit)) };
    const rows: TimelineScanPage[] = await storeCall({ member: 'listDateBulletPages' }, () => brain.listDateBulletPages(input));
    return rows.map(page);
  };

export const listMaterializedMarkerPages: StoreMember<[sourceIds: readonly string[], afterId: number], TimelineScanPage[]> = async (brain, sourceIds, afterId) => {
  const input = { sourceIds: [...sourceIds], afterId: integer('listMaterializedMarkerPages', 'an afterId', afterId) };
  const rows: TimelineScanPage[] = await storeCall({ member: 'listMaterializedMarkerPages' }, () => brain.listMaterializedMarkerPages(input));
  return rows.map(page);
};

export const listTimelineMarkupRows: StoreMember<[q: TimelineMarkupQuery], TimelineMarkupRow[]> = async (brain, q) => {
  const member = 'listTimelineMarkupRows';
  const input = 'pageId' in q ? { pageId: integer(member, 'a page id', q.pageId) } : { sourceIds: [...q.sourceIds], afterId: integer(member, 'an afterId', q.afterId) };
  const rows: TimelineMarkupRow[] = await storeCall({ member }, () => brain.listTimelineMarkupRows(input));
  return rows.map(r => ({ ...r, id: Number(r.id), page_id: Number(r.page_id) }));
};
