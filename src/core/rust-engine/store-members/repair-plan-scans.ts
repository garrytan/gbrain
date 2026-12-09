import type {OriginPathPageRow} from '../../engine-sql/repair-plan-scans.ts';
import {storeCall,type StoreMember} from './common.ts';
export const listPagesByOriginPath: StoreMember<[sourceId: string], OriginPathPageRow[]> = async (brain, sourceId) =>
  await storeCall({ member: 'listPagesByOriginPath', sourceId }, () => brain.listPagesByOriginPath(sourceId)) as OriginPathPageRow[];
