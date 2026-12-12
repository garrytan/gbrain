/** Part 7b (7.5 fence and timeline scans): the BrainEngine members of group f. */

/** A page a repair plan reads next: its id and where it lives. */
export interface RepairPageRef { id: number; source_id: string; slug: string }

/** Which pages `listContactRowPages` reads: the pages past `afterId` (at most `limit`), among `slugs` when not empty. */
export interface ContactRowQuery { afterId: number; limit: number; slugs: readonly string[] }

/** The pages `gbrain repair split-facts` reads: inline pages with a facts fence in both sections, segmented ones whose live manifest has one in both regions. */
export interface SplitFactsPages { inline: RepairPageRef[]; segmented: Array<{ source_id: string; slug: string }> }

/** Which world atoms `listAtomFenceCandidates` reads: one atom (`atomId`) or every one past `afterId`, at most `limit`; `timeoutMs` bounds the statement. */
export interface AtomFenceQuery { atomId: number | null; afterId: number; limit: number; timeoutMs?: number }

/** A world atom whose source page names a facts or takes fence (or is stored in segments: `origin_unread`). */
export interface AtomFenceCandidate {
  id: number; source_id: string; slug: string; revision: string; text: string | null; origin_id: number; origin_slug: string;
  origin_hash: string | null; origin_unread: boolean;
}

/** An inline page with its body, as the timeline and connector repairs classify it (a segmented page's body columns are null). */
export interface TimelineScanPage { id: number; source_id: string; slug: string; compiled_truth: string; timeline: string | null }

/** A non-event timeline row on a live page whose summary, source or detail carries HTML comment markup. */
export interface TimelineMarkupRow { id: number; page_id: number; source_id: string; slug: string; date: string; source: string; summary: string; detail: string; body_storage: string }

/** Which markup rows `listTimelineMarkupRows` reads: those on pages of `sourceIds` past `afterId`, or on page `pageId`. */
export type TimelineMarkupQuery = { sourceIds: readonly string[]; afterId: number } | { pageId: number };

export interface Part7b7375FenceScansMembers {
  /** The live inline pages of `sourceIds` with two or more frontmatter contact rows, by id. */
  listContactRowPages(sourceIds: readonly string[], q: ContactRowQuery): Promise<RepairPageRef[]>;
  /** The live pages of `sourceIds` a split-facts preview reads, each list by id. */
  listSplitFactsPages(sourceIds: readonly string[]): Promise<SplitFactsPages>;
  /** The world atoms of `sourceIds` whose live source page names a facts or takes fence or is segmented, by id; `q.timeoutMs` bounds the statement. */
  listAtomFenceCandidates(sourceIds: readonly string[], q: AtomFenceQuery): Promise<AtomFenceCandidate[]>;
  /** The compiled truth of the pages `ids` (null for a segmented page), in no set order; `opts.timeoutMs` bounds the statement. */
  listPageTruths(ids: readonly number[], opts?: { timeoutMs?: number }): Promise<Array<{ id: number; body: string | null }>>;
  /** Live pages of `sourceIds` in a source whose `config.kind` is one of `kinds`, by id: the segmented ones (body columns null) with `segmented`, else those whose timeline holds a facts or takes fence marker. */
  listConnectorFencePages(sourceIds: readonly string[], kinds: readonly string[], segmented: boolean): Promise<TimelineScanPage[]>;
  /** Live inline pages of `sourceIds` past `afterId` holding a dated timeline bullet, among `slugs` when not empty, by id, at most `limit`. */
  listDateBulletPages(sourceIds: readonly string[], afterId: number, slugs: readonly string[], limit: number): Promise<TimelineScanPage[]>;
  /** Live pages of `sourceIds` past `afterId` whose body holds a materialized-row marker, by id. */
  listMaterializedMarkerPages(sourceIds: readonly string[], afterId: number): Promise<TimelineScanPage[]>;
  /** The markup rows `q` names, by page id then row id. */
  listTimelineMarkupRows(q: TimelineMarkupQuery): Promise<TimelineMarkupRow[]>;
}
