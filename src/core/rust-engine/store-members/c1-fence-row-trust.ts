/**
 * C1 carry (EMBER-c1-152 row 1): the fence-row trust read served from the store. A byte copy of rust-engine/main
 * 31dafce26a store-members/trust-fence.ts listFenceRowTrust. Export only BrainEngine members from this file.
 */
import type { FenceRowKey, FenceRowTrust } from '../../engine-sql/c1-fence-row-trust.ts';
import { refuseMember, storeCall, type StoreMember } from './common.ts';

/**
 * #5575 37-1/37-2/A5: the newest live fact at each fence row key (BrainEngine listFenceRowTrust; engine-sql/cli-reads-ops.ts),
 * read from the store's facts (facts/fence_overlay.rs `list_fence_row_trust`): its tier, `activationSuppressedSql` and
 * `contestedRefSql`. A row number that is not an integer refuses, as the `int[]` bind would fail.
 */
export const listFenceRowTrust: StoreMember<[keys: readonly FenceRowKey[]], FenceRowTrust[]> = async (brain, keys) => {
  if (!keys.length) return [];
  if (!keys.every(k => Number.isSafeInteger(k.row_num))) refuseMember('listFenceRowTrust', 'a row number that is not an integer');
  const rows = await storeCall({ member: 'listFenceRowTrust' }, () =>
    brain.listFenceRowTrust(keys.map(k => ({ source_id: k.source_id, slug: k.slug, row_num: k.row_num })))) as FenceRowTrust[];
  return rows.map(row => ({ ...row, row_num: Number(row.row_num), flagged: row.flagged === true, contested: row.contested ?? null }));
};
