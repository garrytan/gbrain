import type {HeldRowsQuery,GuardedTakeRowsQuery,GuardedTakeRow} from '../../engine-sql/trust-fence.ts';
import {refuseMember} from './common.ts';
import type {FenceFactRow} from '../../engine-sql/trust-fence.ts';
import type {FenceRowKey,FenceRowTrust} from '../../engine-sql/cli-reads-ops.ts';
import {storeCall,type StoreMember} from './common.ts';
export const listFenceFactRows: StoreMember<[target: { sourceId: string; slug: string; incoming: string }], FenceFactRow[]> = async (brain, target) => {
  const rows = await storeCall({ member: 'listFenceFactRows', slug: target.slug, sourceId: target.sourceId },
    () => brain.listFenceFactRows({ sourceId: target.sourceId, slug: target.slug, incoming: target.incoming })) as FenceFactRow[];
  return rows.map((row) => ({ ...row, id: Number(row.id), row_num: Number(row.row_num) }));
};

export const listHeldRows: StoreMember<[q: HeldRowsQuery], Array<{ id: number; trust_tier: string }>> = async (brain, q) => {
  const member = 'listHeldRows';
  if (q.table !== 'takes' && q.table !== 'timeline_entries') refuseMember(member, `table ${String(q.table)}: the store keeps no trust tier on it`);
  if (!Number.isSafeInteger(q.pageId) || !q.ids.every(Number.isSafeInteger)) refuseMember(member, 'a page or row id that is not an integer');
  if (q.writer !== undefined && typeof q.writer !== 'string') refuseMember(member, 'a writer tier that is not text');
  if (!q.ids.length) return [];
  const rows = await storeCall({ member }, () => brain.listHeldRows({
    table: q.table, pageId: q.pageId, ids: [...q.ids], ...(q.writer !== undefined ? { writer: q.writer } : {}), pending: q.pending === true,
  })) as Array<{ id: number; trust_tier: string }>;
  return rows.map(row => ({ id: Number(row.id), trust_tier: row.trust_tier }));
};

export const listGuardedTakeRows: StoreMember<[q: GuardedTakeRowsQuery], GuardedTakeRow[]> = async (brain, q) => {
  const member = 'listGuardedTakeRows';
  const nums = [...q.incoming.flatMap(r => [r.page_id, r.row_num]), ...q.gone.flatMap(r => [r.page_id, r.row_num])];
  if (!nums.every(Number.isSafeInteger)) refuseMember(member, 'a page id or row number that is not an integer');
  if (!q.incoming.length && !q.gone.length) return [];
  const rows = await storeCall({ member }, () => brain.listGuardedTakeRows({
    incoming: q.incoming.map(r => ({ page_id: r.page_id, row_num: r.row_num, claim: r.claim, kind: r.kind, holder: r.holder, active: r.active })),
    gone: q.gone.map(r => ({ page_id: r.page_id, row_num: r.row_num })),
    pending: q.pending === true,
  })) as GuardedTakeRow[];
  return rows.map(r => ({ id: Number(r.id), page_id: Number(r.page_id), row_num: Number(r.row_num), trust_tier: r.trust_tier, change: r.change }));
};

/** #5575 37-1/37-2/A5: the newest live fact at each fence row key (engine-sql/cli-reads-ops.ts listFenceRowTrust); a row number that is not an integer is refused. */
export const listFenceRowTrust: StoreMember<[keys: readonly FenceRowKey[]], FenceRowTrust[]> = async (brain, keys) => {
  const member = 'listFenceRowTrust';
  if (!keys.every(k => Number.isSafeInteger(k.row_num))) refuseMember(member, 'a row number that is not an integer');
  if (!keys.length) return [];
  const rows = await storeCall({ member }, () => brain.listFenceRowTrust(keys.map(k => ({ source_id: k.source_id, slug: k.slug, row_num: k.row_num })))) as FenceRowTrust[];
  return rows.map(r => ({ source_id: r.source_id, slug: r.slug, row_num: Number(r.row_num), trust_tier: r.trust_tier, flagged: r.flagged === true, contested: r.contested ?? null }));
};
