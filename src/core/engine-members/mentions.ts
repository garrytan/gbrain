import type { PageStampTimeRow } from '../engine-sql/mention-reads.ts';

import type * as SegmentDeriveStoreSql from '../engine-sql/segment-derive-store.ts';

export interface MentionPassMembers {
  /** Upsert `rows` as done derivations while the page is live, segmented and at body `generation`; how many were written. */
  storeSegmentDerivationsIfLive(pageId: number, generation: number, rows: readonly SegmentDeriveStoreSql.SegmentDerivationStoreRow[]): Promise<number>;
  /** Every source id, in byte order. */
  listMentionSourceIds(): Promise<Array<{ id: string }>>;
  /** The `updated_at` stamp of each live page named by the parallel `slugs` and `sourceIds`; a name with no live page is absent. */
  readPageStampTimes(slugs: string[], sourceIds: string[]): Promise<PageStampTimeRow[]>;
}
