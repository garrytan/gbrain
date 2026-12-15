/**
 * C1 carry (row 2c-4): mention coverage's typed members (engine-sql/c1-mention-coverage.ts). The declarations are a byte
 * copy of rust-engine/main 31dafce26a src/core/engine-members/read-statements.ts:165-190; `BrainEngine` extends this.
 */
import type { CoverageCountOpts, MentionDueCountAt, MentionDueQuery, MentionIndexRecount, MentionIndexStatusRow } from '../engine-sql/c1-mention-coverage.ts';

export interface C1MentionCoverageMembers {
  /** The mention-index status rows of `sourceIds` (mentions/coverage.ts), in no defined order; a source with no row has none. */
  readMentionIndexStatus(sourceIds: readonly string[]): Promise<MentionIndexStatusRow[]>;
  /**
   * The live (not soft-deleted) pages of one source: mention coverage's pending count for a source with no status row.
   * `excludePrivate` leaves out the pages the caller may not read.
   */
  countLivePagesInSource(sourceId: string, opts?: CoverageCountOpts): Promise<number>;
  /**
   * Live pages of one source written at or after `since` (`-infinity` for no bound) and not scanned at their content or
   * `mentionVersion`; `excludePrivate` leaves out the pages the caller may not read.
   */
  countMentionDueSince(sourceId: string, since: string, mentionVersion: number, opts?: CoverageCountOpts): Promise<number>;
  /** Writes a coverage recount on a source's status row while its fingerprint is `expectedFingerprint`; no row, no write. */
  recountMentionIndexStatus(sourceId: string, recount: MentionIndexRecount): Promise<void>;
  /**
   * Live pages due for the mention pass (no mention state, or state behind the page's content or `mentionVersion`), in
   * one source or every source; `aliases` also counts pages of those types whose derived aliases are behind, and
   * `excludePrivate` leaves out the pages the caller may not read.
   */
  countPagesDueForMentions(q: MentionDueQuery): Promise<number>;
  /**
   * `countPagesDueForMentions` and the clock reading taken in the same statement (the Rust store: just before its
   * read), as `{ n, countedAt }`. The mention status write saves `countedAt` less `MENTION_COUNT_MARGIN_SECONDS` as the
   * row's `counted_at`, so a page written after the count is never older than the saved bound.
   */
  countPagesDueForMentionsAt(q: MentionDueQuery): Promise<MentionDueCountAt>;
}
