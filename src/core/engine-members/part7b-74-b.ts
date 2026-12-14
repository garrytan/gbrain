/** Part 7b (7.4, group b): the BrainEngine members this group adds (conversation-labels and redacted-facts repairs). */

/** The constants the label count binds; the caller owns them (repair/conversation-labels.ts). */
export interface LabelFactCountArgs {
  segmentSource: string;
  /** The `LIKE` pattern of the default epoch-segment context. */
  contextLike: string;
  /** The metadata label line regular expression (`~*`). */
  labelLine: string;
  /** The two audit sources whose active stamped row marks a page as already decided. */
  terminalSource: string;
  nonExtractableSource: string;
}
export type LabelFactArgs = Omit<LabelFactCountArgs, 'contextLike'>;
/** One active segment-extractor fact on a live page with a label line, with the evidence the preview classifies it by. */
export interface LabelFactCandidateRow {
  id: number; source_id: string; slug: string; fact: string; context: string | null; entity_slug: string | null; visibility: string;
  superseded: boolean; withdrawn: boolean; referenced: boolean; open_loop: boolean; outcome_stamped: boolean;
}
/** One segmented live page with active, undecided segment-extractor facts, and how many. */
export interface SegmentedLabelPage { source_id: string; slug: string; n: number }
/** One active fact whose text holds a redaction marker. */
export interface RedactedFactRow {
  id: number; source_id: string; fact: string; visibility: string; entity_slug: string | null; row_num: number | null;
  source_markdown_slug: string | null; context: string | null; source: string;
}
/** One approved in-place rewrite: the row as previewed and its restored text. */
export interface FactTextRestore {
  id: number; from_text: string; to_text: string; visibility: string; entity_slug: string | null; source_markdown_slug: string | null; row_num: number | null;
}

export interface Part7b74BMembers {
  /** Doctor's bounded count of the default (evidenced) set of label facts. */
  countLabelFacts(sourceIds: string[], cap: number, args: LabelFactCountArgs): Promise<{ count: number; capped: boolean }>;
  /** Every active segment-extractor fact of these sources (or of page `slug`) on a live page with a label line, in (source, page, id) order. */
  listLabelFactCandidates(sourceIds: string[], slug: string | null, args: LabelFactArgs): Promise<LabelFactCandidateRow[]>;
  /** The segmented live pages of these sources with active segment-extractor facts no stamped audit row decided, in page id order. */
  listSegmentedLabelPages(sourceIds: string[], args: Omit<LabelFactArgs, 'labelLine'>): Promise<SegmentedLabelPage[]>;
  /** Whether page (`sourceId`, `slug`) holds an active fact of one of `sources` (the completion-marker audit sources). */
  hasActiveAuditMarker(sourceId: string, slug: string, sources: readonly string[]): Promise<boolean>;
  /** Every active, unsuperseded fact of the sources (or of `ids`) whose text holds `[redacted`, by (source, id). */
  listRedactedFactCandidates(sourceIds: readonly string[], ids: readonly number[] | null): Promise<RedactedFactRow[]>;
  /** Rewrites each row of the source still exactly as previewed and appends `marker` to its context; the ids rewritten, by id. */
  restoreRedactedFactTexts(sourceId: string, restores: readonly FactTextRestore[], marker: string): Promise<number[]>;
  /** The row numbers of the page's active facts whose number is in `rowNums` and text in `texts`, ascending. */
  listProjectedFenceRows(sourceId: string, slug: string, rowNums: readonly number[], texts: readonly string[]): Promise<number[]>;
  /** The named facts that are not expired, ascending. */
  listUnexpiredFactIds(ids: readonly number[]): Promise<number[]>;
  /** Locks the named facts of the source for the rest of the transaction (`FOR UPDATE`). */
  lockFactRows(sourceId: string, ids: readonly number[]): Promise<void>;
  /** Expires fact `id` of the source when it is not expired, appending `note` to its context; true when it did. */
  expireFactWithNote(sourceId: string, id: number, note: string): Promise<boolean>;
  /** Expires the page's unexpired facts whose source is one of `sources`; answers how many. */
  expirePageFactsBySource(sourceId: string, slug: string, sources: readonly string[]): Promise<number>;
  /** The largest `row_num` of any fact (expired or not) the page holds, or null. */
  readMaxFactRowNum(sourceId: string, slug: string): Promise<number | null>;
}
