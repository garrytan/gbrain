import type {HandoverReaderPage,MemberSourceRow} from '../../engine-sql/handover-reads.ts';
import {storeCall,type StoreMember} from './common.ts';
export const listHandoverReaderPages: StoreMember<[principals: readonly string[], limit: number], HandoverReaderPage[]> = async (brain, principals, limit) =>
  (await storeCall({ member: 'listHandoverReaderPages' }, () => brain.listHandoverReaderPages([...principals], limit)) as HandoverReaderPage[])
    .map(r => ({ ...r, id: Number(r.id) }));

export const listMemberSourceRows: StoreMember<[memberId: string | null], MemberSourceRow[]> = async () => [];
