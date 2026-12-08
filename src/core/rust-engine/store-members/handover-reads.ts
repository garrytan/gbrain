import type {HandoverPrefixPage,HandoverReaderPage,MemberSourceRow} from '../../engine-sql/handover-reads.ts';
import {refuseMember,storeCall,type StoreMember} from './common.ts';
export const listHandoverReaderPages: StoreMember<[principals: readonly string[], limit: number], HandoverReaderPage[]> = async (brain, principals, limit) =>
  (await storeCall({ member: 'listHandoverReaderPages' }, () => brain.listHandoverReaderPages([...principals], limit)) as HandoverReaderPage[])
    .map(r => ({ ...r, id: Number(r.id) }));

export const listMemberSourceRows: StoreMember<[memberId: string | null], MemberSourceRow[]> = async () =>
  refuseMember('listMemberSourceRows', 'member-source bindings, which the store does not retain');

export const listHandoverPrefixPages: StoreMember<[sourceId: string, prefix: string], HandoverPrefixPage[]> = (brain, sourceId, prefix) =>
  storeCall({ member: 'listHandoverPrefixPages', sourceId }, () => brain.listHandoverPrefixPages(sourceId, prefix)) as Promise<HandoverPrefixPage[]>;

export const countMemberPage: StoreMember<[slug: string], number> = async (brain, slug) =>
  Number(await storeCall({ member: 'countMemberPage' }, () => brain.countMemberPage(slug)));

export const countMemberPageFacts: StoreMember<[slug: string], number> = async (brain, slug) =>
  Number(await storeCall({ member: 'countMemberPageFacts' }, () => brain.countMemberPageFacts(slug)));

export const countMemberBoundCredentials: StoreMember<[memberId: string], number> = async (brain, memberId) =>
  Number(await storeCall({ member: 'countMemberBoundCredentials' }, () => brain.countMemberBoundCredentials(memberId)));

/** The store keeps no handover records: no Rust write creates one (a handover apply refuses on this engine). */
export const readLastUndoneHandoverId: StoreMember<[memberId: string], string | null> = async () =>
  refuseMember('readLastUndoneHandoverId', 'handover records, which the store does not retain');

/** The store keeps no handover records. */
export const readHandoverRow: StoreMember<[by: 'id' | 'plan_hash', value: string], Record<string, unknown> | null> = async () =>
  refuseMember('readHandoverRow', 'handover records, which the store does not retain');
