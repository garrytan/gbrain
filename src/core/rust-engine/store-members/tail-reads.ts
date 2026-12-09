import type * as AdminReadsSql from '../../engine-sql/admin-reads.ts';
import { refuseMember } from './common.ts';
import { storeCall } from './common.ts';
import type { StoreMember } from './common.ts';


const INT32_MAX = 2 ** 31 - 1;


/** Ids for an `int[]` bind (`int32`) or a `bigint[]` bind. */
function boundIds(member: string, ids: readonly number[], int32: boolean): number[] {
  for (const id of ids) {
    if (!Number.isSafeInteger(id) || (int32 && Math.abs(id) > INT32_MAX)) {
      refuseMember(member, `an id that is not a ${int32 ? '32' : '64'}-bit integer`);
    }
  }
  return [...ids];
}


const numbered = <T extends { id: number | string; page_id?: number | string }>(r: T): T =>
  ({ ...r, id: Number(r.id), ...(r.page_id === undefined ? {} : { page_id: Number(r.page_id) }) });


export const readPagesForVersionHistory: StoreMember<[pageIds: number[]], AdminReadsSql.VersionPageRow[]> =
  async (brain, pageIds) => {
    const ids = boundIds('readPagesForVersionHistory', pageIds, false);
    const rows: AdminReadsSql.VersionPageRow[] = await storeCall({ member: 'readPagesForVersionHistory' },
      () => brain.readPagesForVersionHistory(ids));
    return rows.map(numbered);
  };


export const readVersionHistoryPageRows: StoreMember<[spec: AdminReadsSql.VersionHistoryPageSpec], AdminReadsSql.VersionHistoryPageRow[]> =
  async (brain, spec) => {
    const input = {
      ids: boundIds('readVersionHistoryPageRows', spec.ids, false),
      slug: spec.slug,
      sourceId: spec.sourceId ?? null,
      sourceIds: spec.sourceIds ? [...spec.sourceIds] : null,
    };
    const rows: AdminReadsSql.VersionHistoryPageRow[] = await storeCall({ member: 'readVersionHistoryPageRows' },
      () => brain.readVersionHistoryPageRows(input));
    return rows.map(r => ({ ...r, id: Number(r.id) }));
  };
