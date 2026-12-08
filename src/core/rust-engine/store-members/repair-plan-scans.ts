import {untiledPageOf,type UntiledPageRow,type UntiledPageQuery,type UntiledPage} from '../../engine-sql/repair-plan-scans.ts';
import type {OriginPathPageRow} from '../../engine-sql/repair-plan-scans.ts';
import {storeCall,type StoreMember} from './common.ts';
export const listPagesByOriginPath: StoreMember<[sourceId: string], OriginPathPageRow[]> = async (brain, sourceId) =>
  await storeCall({ member: 'listPagesByOriginPath', sourceId }, () => brain.listPagesByOriginPath(sourceId)) as OriginPathPageRow[];

export const listUntiledSegmentedPages: StoreMember<[opts?: UntiledPageQuery], UntiledPage[]> = async (brain, opts = {}) => {
  // Postgres refuses `LIMIT -1` ("LIMIT must not be negative"), so a negative limit is refused here too, before any read.
  if (opts.limit !== undefined && opts.limit < 0) {
    throw Object.assign(new Error('listUntiledSegmentedPages limit: LIMIT must not be negative'), { code: 'invalid_argument' });
  }
  const limit = Math.floor(opts.limit ?? 1000);
  const rows = await storeCall({ member: 'listUntiledSegmentedPages' }, () =>
    brain.listUntiledSegmentedPages(opts.sourceIds ? [...opts.sourceIds] : null, opts.slugs ? [...opts.slugs] : null, limit)) as UntiledPageRow[];
  return rows.map(untiledPageOf);
};
