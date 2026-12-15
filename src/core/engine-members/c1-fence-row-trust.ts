import type { FenceRowKey, FenceRowTrust } from '../engine-sql/c1-fence-row-trust.ts';

/** C1 carry (EMBER-c1-152 row 1): the fence-row trust read, as rust-engine/main 31dafce26a read-statements.ts:96-97. */
export interface C1FenceRowTrustMembers {
  /** #5575 37-1/37-2/A5: the newest live fact at each fence row key (eligibility/stamp.ts applyFenceRowTrust): tier, activation flag, pending supersede ref. */
  listFenceRowTrust(keys: readonly FenceRowKey[]): Promise<FenceRowTrust[]>;
}
