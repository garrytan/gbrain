import type {AccessMemberStatus} from '../../engine-sql/doctor-join.ts';
import type { BrainEngine } from '../../engine.ts';
import { withDates } from '../store-codec.ts';
import { storeCall,type StoreMember } from './common.ts';
type Member<K extends keyof BrainEngine> = BrainEngine[K] extends (...args: infer A) => Promise<infer R> ? StoreMember<A,R> : never;
export const isAccessStateUnreadable: Member<'isAccessStateUnreadable'> = (brain) =>
  storeCall({ member: 'isAccessStateUnreadable' }, () => brain.readAccessStateUnreadable());

export const listAccessMemberRows: Member<'listAccessMemberRows'> = async (brain, includeRemoved) =>
  ((await storeCall({ member: 'listAccessMemberRows' }, () => brain.readAccessMembers({ includeRemoved }))) as Array<Record<string, unknown>>)
    .map(row => withDates(row, ['disabled_at', 'tombstoned_at', 'created_at']));

export const readFeedbackStatus: Member<'readFeedbackStatus'> = async (brain) => {
  type Status = {
    counts: { events: number; ratings_explicit: number; ratings_cited: number; weights_total: number; weights_off_neutral: number; last_rating_at: string | null; top_client_share_7d: number | null };
    lowest: Array<{ source_id: string; slug: string; weight: number; low_ratings: number }>;
    highest: Array<{ source_id: string; slug: string; weight: number }>;
  };
  const { counts, lowest, highest } = await storeCall({ member: 'readFeedbackStatus' }, () => brain.readFeedbackStatus()) as Status;
  return {
    events: Number(counts.events), ratings_explicit: Number(counts.ratings_explicit), ratings_cited: Number(counts.ratings_cited),
    weights_total: Number(counts.weights_total), weights_off_neutral: Number(counts.weights_off_neutral),
    last_rating_at: counts.last_rating_at ? new Date(counts.last_rating_at) : null,
    top_client_share_7d: counts.top_client_share_7d == null ? null : Number(counts.top_client_share_7d),
    lowest: lowest.map(r => ({ source_id: r.source_id, slug: r.slug, weight: Number(r.weight), low_ratings: Number(r.low_ratings) })),
    highest: highest.map(r => ({ source_id: r.source_id, slug: r.slug, weight: Number(r.weight) })),
  };
};

const byBytes = <T>(key: (row: T) => string) => (a: T, b: T) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0);

export const listAccessMemberStatuses: Member<'listAccessMemberStatuses'> = async (brain) => {
  const rows = await storeCall({ member: 'listAccessMemberStatuses' }, () => brain.readAccessMembers({ includeRemoved: true })) as
    Array<{ id: string; disabled_at: string | null; tombstoned_at: string | null }>;
  return rows.map(r => ({ id: r.id, status: (r.tombstoned_at !== null ? 'removed' : r.disabled_at !== null ? 'disabled' : 'enabled') as AccessMemberStatus }))
    .sort(byBytes(r => r.id));
};

export const listAccessGroupMemberships: Member<'listAccessGroupMemberships'> = async (brain) => {
  const groups = await storeCall({ member: 'listAccessGroupMemberships' }, () => brain.readAccessGroups(null)) as Array<{ id: string; members: string[] }>;
  return groups.flatMap(g => g.members.map(member_id => ({ group_id: g.id, member_id })));
};
