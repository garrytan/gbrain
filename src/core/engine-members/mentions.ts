import type { ExplainScanPageRow, PageNameTextRow, PageStampTimeRow } from '../engine-sql/mention-reads.ts';

import type * as SegmentDeriveStoreSql from '../engine-sql/segment-derive-store.ts';
import type * as MentionPassSql from '../engine-sql/mention-pass.ts';

export interface MentionPassMembers {
  /** Upsert `rows` as done derivations while the page is live, segmented and at body `generation`; how many were written. */
  storeSegmentDerivationsIfLive(pageId: number, generation: number, rows: readonly SegmentDeriveStoreSql.SegmentDerivationStoreRow[]): Promise<number>;
  /** Every source id, in byte order. */
  listMentionSourceIds(): Promise<Array<{ id: string }>>;
  /** Insert or update one source's status row (pass.ts writeStatus). */
  writeMentionIndexStatus(sourceId: string, patch: MentionPassSql.MentionStatusPatch): Promise<void>;
  /** The `updated_at` stamp of each live page named by the parallel `slugs` and `sourceIds`; a name with no live page is absent. */
  readPageStampTimes(slugs: string[], sourceIds: string[]): Promise<PageStampTimeRow[]>;
  /** The live page's content revision, row-locked FOR SHARE (the by-mention rebuild's conditional publish). */
  readPageRevisionForShare(sourceId: string, slug: string): Promise<Array<{ revision: string }>>;
  /** The live page at the slug, if any (explain). */
  readExplainPage(sourceId: string, slug: string): Promise<Array<{ slug: string; type: string | null; title: string | null }>>;
  /** The live page's text, its `mention_ignore` and whether it is due for the mention pass at extractor `version`. */
  readExplainScanPage(sourceId: string, slug: string, version: number): Promise<ExplainScanPageRow[]>;
  /** How many mention links the page has to `targets` in the source. */
  countMentionLinksTo(pageId: number, sourceId: string, targets: readonly string[]): Promise<Array<{ n: number }>>;
  /** The live page's title, body and frontmatter. */
  readPageNameText(sourceId: string, slug: string): Promise<PageNameTextRow[]>;
  /** The page's frontmatter alias rows, by alias. */
  listFrontmatterAliasNorms(sourceId: string, slug: string): Promise<Array<{ alias_norm: string }>>;
  /** Up to 50 live pages of `types` whose title or body ILIKE `pattern` (explain's rejected-declaration search). */
  listRejectedDeclarationPages(sourceId: string, types: readonly string[], pattern: string): Promise<PageNameTextRow[]>;
}
