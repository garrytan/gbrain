
import type * as MentionReadsSql from '../engine-sql/mention-reads.ts';
import type * as SegmentDeriveStoreSql from '../engine-sql/segment-derive-store.ts';

export interface MentionPassMembers {
  /** Upsert `rows` as done derivations while the page is live, segmented and at body `generation`; how many were written. */
  storeSegmentDerivationsIfLive(pageId: number, generation: number, rows: readonly SegmentDeriveStoreSql.SegmentDerivationStoreRow[]): Promise<number>;
  // The mention pass, the entity gazetteer, the full extract walk's snapshot and `extract mentions --explain` (engine-sql/mention-pass.ts, mention-reads.ts).
  /** Every source id, by id (pass.ts sourcesInScope). */
  listMentionSourceIds(): Promise<Array<{ id: string }>>;
  /** Each live page among (`slugs[i]`, `sourceIds[i]`) with its updated_at as ISO microseconds (the full walk's snapshot). */
  readPageStampTimes(slugs: readonly string[], sourceIds: readonly string[]): Promise<MentionReadsSql.PageStampTimeRow[]>;
}
