import type {UntiledPageQuery,UntiledPage} from '../../engine-sql/repair-plan-scans.ts';
import type {OriginPathPageRow} from '../../engine-sql/repair-plan-scans.ts';
import {refuseMember,storeCall,type StoreMember} from './common.ts';
export const listPagesByOriginPath: StoreMember<[sourceId: string], OriginPathPageRow[]> = async (brain, sourceId) =>
  await storeCall({ member: 'listPagesByOriginPath', sourceId }, () => brain.listPagesByOriginPath(sourceId)) as OriginPathPageRow[];

export const listUntiledSegmentedPages: StoreMember<[opts?: UntiledPageQuery], UntiledPage[]> = async () => {
  refuseMember('listUntiledSegmentedPages', 'malformed segmented generations, which cannot be published through the engine boundary');
};
