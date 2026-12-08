import type { FenceOverlayIncomingRow } from '../../engine-sql/cli-reads-ops.ts';
import type { FenceOverlayRow } from '../../engine-sql/cli-reads-ops.ts';
import { callerMember } from '../../access/member-facts.ts';
import { memberPageSlug } from '../../access/member-facts.ts';
import { privateFactSources } from '../../search/private-visibility.ts';
import { privatePagesFilterForCaller } from '../../search/private-visibility.ts';
import { storePageTextPolicy } from './private-provenance.ts';
import type {HeldRowsQuery,GuardedTakeRowsQuery,GuardedTakeRow} from '../../engine-sql/trust-fence.ts';
import {refuseMember} from './common.ts';
import type {FenceFactRow} from '../../engine-sql/trust-fence.ts';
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



/**
 * GST-2891: the fence cells held from a world-only fact reader (BrainEngine listHeldFenceCells; heldRowSql on the SQL
 * engines): a cell is held when the page's live fact at its row number is narrower than world, or when a live narrower
 * fact of the page states its claim (contains it, for a cut claim) and no live world fact of the page does. For a member
 * caller the member passes its page, principal and page policy (`privatePagesFilterForCaller`, which memberFactAdmitSql
 * applies to the member page), and the store does not count the private facts of that page as narrower while the caller
 * may read the live page. For a caller with a private-facts grant (GBRA-575) the member passes the granted sources
 * (`privateFactSources`, `grantSources`), and the store does not count the private facts grantedPrivateFactSql admits,
 * with heldRowSql's visibility-proposal clause. A member caller whose page policy is not one the store renders refuses
 * here; heldFenceLines then holds every fence row line (fail closed), as it does for any failed lookup.
 * rust/docs/store/facts.md, "Held fence cells".
 */
/** The caller's admissions heldRowSql reads (its own member page and its private-facts grant), as the store takes them. */
function heldCaller(member: string): { member?: { slug: string; principal: string; policy: ReturnType<typeof storePageTextPolicy> }; grantSources?: string[] } {
  const own = callerMember();
  const page = own === null ? undefined : {
    slug: memberPageSlug(own),
    principal: `member:${own}`,
    policy: storePageTextPolicy(member, () => privatePagesFilterForCaller('p'), { callerReaders: true }),
  };
  const grantSources = [...privateFactSources()];
  return { ...(page ? { member: page } : {}), ...(grantSources.length ? { grantSources } : {}) };
}


/**
 * #5575 ENG-1: the fence overlay's read of one page (BrainEngine readFenceOverlayRows), one row per incoming row in
 * incoming order. `purged` reads the store's fact purge ledger (`facts/purge_ledger.rs` `purged_claim`). With `hideHeld`, `narrower` is listHeldFenceCells' rule for an uncut claim,
 * with the caller's member page and private-facts grant as listHeldFenceCells takes them. rust/docs/store/facts.md, "The fence overlay".
 */
export const readFenceOverlayRows: StoreMember<[page: { sourceId: string; slug: string }, incoming: readonly FenceOverlayIncomingRow[], opts: { hideHeld: boolean }], FenceOverlayRow[]> =
  async (brain, page, incoming, opts) => {
    if (!incoming.length) return [];
    // With hideHeld, `narrower` is listHeldFenceCells' rule: the caller's own member page and private-facts grant admit
    // their facts (memberFactAdmitSql, grantedPrivateFactSql), so the store takes the same caller input.
    const caller = opts.hideHeld ? heldCaller('readFenceOverlayRows') : {};
    const rows = await storeCall({ member: 'readFenceOverlayRows', slug: page.slug, sourceId: page.sourceId },
      () => brain.readFenceOverlayRows({ sourceId: page.sourceId, slug: page.slug, incoming, hideHeld: opts.hideHeld === true, ...caller })) as FenceOverlayRow[];
    return rows.map((row) => ({ ...row, row_num: Number(row.row_num) }));
  };
