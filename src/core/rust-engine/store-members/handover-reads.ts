import type {HandoverPrefixPage,HandoverReaderPage} from '../../engine-sql/handover-reads.ts';
import {storeCall,type StoreMember} from './common.ts';
export const listHandoverReaderPages: StoreMember<[principals: readonly string[], limit: number], HandoverReaderPage[]> = async (brain, principals, limit) =>
  (await storeCall({ member: 'listHandoverReaderPages' }, () => brain.listHandoverReaderPages([...principals], limit)) as HandoverReaderPage[])
    .map(r => ({ ...r, id: Number(r.id) }));

export const listHandoverPrefixPages: StoreMember<[sourceId: string, prefix: string], HandoverPrefixPage[]> = (brain, sourceId, prefix) =>
  storeCall({ member: 'listHandoverPrefixPages', sourceId }, () => brain.listHandoverPrefixPages(sourceId, prefix)) as Promise<HandoverPrefixPage[]>;

export const countMemberPage: StoreMember<[slug: string], number> = async (brain, slug) =>
  Number(await storeCall({ member: 'countMemberPage' }, () => brain.countMemberPage(slug)));

export const countMemberPageFacts: StoreMember<[slug: string], number> = async (brain, slug) =>
  Number(await storeCall({ member: 'countMemberPageFacts' }, () => brain.countMemberPageFacts(slug)));

export const countMemberBoundCredentials: StoreMember<[memberId: string], number> = async (brain, memberId) =>
  Number(await storeCall({ member: 'countMemberBoundCredentials' }, () => brain.countMemberBoundCredentials(memberId)));
