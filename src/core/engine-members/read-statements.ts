import type { BodyManifestOutline } from '../engine-sql/export-reads.ts';
import type { EntityCardMatch } from '../engine-sql/entity-reads.ts';
import type { EntityCardRow } from '../engine-sql/entity-reads.ts';
import type { LivePageTypeRow } from '../engine-sql/entity-reads.ts';
import type { NameVariantCandidateQuery } from '../engine-sql/entity-reads.ts';
import type { NameVariantCandidateRow } from '../engine-sql/entity-reads.ts';
import type { PrefixCandidateQuery } from '../engine-sql/entity-reads.ts';
import type { PrefixCandidateRow } from '../engine-sql/entity-reads.ts';
import type { ResolverPrivacy } from '../engine-sql/entity-reads.ts';
import type { RetirementHopRow } from '../engine-sql/entity-reads.ts';
import type { RetirementPrivacy } from '../engine-sql/entity-reads.ts';
import type { TextMentionPageRow } from '../engine-sql/entity-reads.ts';
import type { TrigramCandidateQuery } from '../engine-sql/entity-reads.ts';
import type { TrigramCandidateRow } from '../engine-sql/entity-reads.ts';
import type { VariantPageRow } from '../engine-sql/entity-reads.ts';
import type { NameVariantCardCandidateRow } from '../engine-sql/entity-reads.ts';
import type { PageQuoteTier } from '../engine-sql/trust-tier-reads.ts';
import type { PageQuoteTierSpec } from '../engine-sql/trust-tier-reads.ts';
import type { BodyManifestMeta } from '../engine-sql/export-reads.ts';
import type { BodyManifestRow } from '../engine-sql/export-reads.ts';
import type { NormalizedFenceLines } from '../engine-sql/export-reads.ts';
import type { SegmentedPageHead } from '../engine-sql/export-reads.ts';
import type { CoverageCountOpts } from '../engine-sql/entity-reads.ts';
import type { MentionDueCountAt } from '../engine-sql/entity-reads.ts';
import type { MentionDueQuery } from '../engine-sql/entity-reads.ts';
import type { MentionIndexRecount } from '../engine-sql/entity-reads.ts';
import type { MentionIndexStatusRow } from '../engine-sql/entity-reads.ts';
import type {HeldRowsQuery,GuardedTakeRowsQuery,GuardedTakeRow} from '../engine-sql/trust-fence.ts';
import type {TakesLeavingFence} from '../engine-sql/takes-reads.ts';
import type {InlinePageRegionsRow} from '../engine-sql/write-guards.ts';
import type {PageTierRef} from '../engine-sql/takes-reads.ts';
import type {TimelineVersionWitness,TimelineVersionBody} from '../engine-sql/timeline-repair-reads.ts';
import type {PurgedSlugStoreRows} from '../engine-sql/purge-slug-stores.ts';
import type {SourceDeleteResult} from '../engine-sql/sources.ts';
import type {RelationshipKey,RelationshipEvidence} from '../link-relationships.ts';
import type {FenceRowsTarget,FenceFactRow} from '../engine-sql/trust-fence.ts';
import type {TimelineRepairPage,TimelineHistoryQuery} from '../engine-sql/timeline-repair-reads.ts';
import type {OriginPathPageRow} from '../engine-sql/repair-plan-scans.ts';
import type {McpLifetimeUsageRow} from '../engine-sql/telemetry.ts';
import type * as HandoverSql from '../engine-sql/handover-reads.ts';
import type { SiblingCandidateQuery,SiblingCandidateRow } from '../engine-sql/entity-reads.ts';
import type { FactWithdrawalClaim, FactWithdrawalClaimSpec } from '../engine.ts';
import type { CallerPageAccessRow, PagePolicyPart } from '../engine-sql/page-visibility.ts';
import type { PrivateOnlySlugScope } from '../engine-sql/page-visibility.ts';
import type { WantedPageRow } from '../engine-sql/cli-reads-ops.ts';
import type { ExactScanOpts, ExactBatchRow } from '../search/exact-scan.ts';
import type { PurgeTakesSpec } from '../engine-sql/takes-reads.ts';
import type { SourceWriteRow } from '../engine.ts';
import type { UnattributedFactRow } from '../engine-sql/cli-reads-ops.ts';

import type { AmendmentNotAppliedRow, AmendmentsNotAppliedSpec, BeliefHistoryRowQuery, CorePageRow, CorePageRowSpec, CursorEditionRow, PageIdRef, PageVersionEditionRow, TrustScanRow, TrustScanRowSpec, TrustScanTable, UnscannedTrustSpec, ValidTimeIdentityRow, ValidTimeIdentitySpec, ValidTimePickSpec } from '../engine-sql/trust-tier-reads.ts';
import type { ReflexPageMatch, ReflexPageRow, ReflexScope } from '../engine-sql/reflex-reads.ts';
import type { FenceOverlayIncomingRow, FenceOverlayRow, HeldFenceCellKey, HeldFenceCellRow } from '../engine-sql/cli-reads-ops.ts';
import type { PageKeyRef } from '../engine-sql/trust-tier-reads.ts';

export interface ReadStatementMembers {
  listUntiledSegmentedPages(opts?:import('../engine-sql/repair-plan-scans.ts').UntiledPageQuery):Promise<import('../engine-sql/repair-plan-scans.ts').UntiledPage[]>;
  logMcpRequest(row:import('../engine-sql/telemetry.ts').McpRequestLogRow):Promise<void>;
  readOpCheckpointDoc(op: string, fingerprint: string): Promise<unknown>;
  listSourceIds(): Promise<string[]>;
  insertCanonicalTimelineRows(pageId:number,rows:readonly import('../engine-sql/timeline.ts').CanonicalTimelineRow[]):Promise<void>;
  listStoredTimelineRows(sourceId: string, slug: string): Promise<import('../engine.ts').StoredTimelineRow[]>;
  listGuardedTakeRows(q: GuardedTakeRowsQuery): Promise<GuardedTakeRow[]>;
  listHeldRows(q: HeldRowsQuery): Promise<Array<{ id: number; trust_tier: string }>>;
  writeFenceTakeResolutions(pageId: number, resolutions: string): Promise<void>;
  clearChangedTakeResolutions(pageId: number, claims: string): Promise<void>;
  moveGuardedFenceRows(moves: readonly import('../engine-sql/trust-fence.ts').FenceRowMove[]): Promise<void>;
  detachFenceFactRows(ids: readonly number[]): Promise<void>;
  refreshFenceFactFields(sourceId: string, slug: string, fieldRows: string): Promise<void>;
  expireFenceFacts(sourceId: string, slug: string, incoming: string, ids: readonly number[]): Promise<void>;
  listFactsAboveWriter(sourceId: string, slug: string): Promise<Array<{ id: number; trust_tier: string }>>;
  readLiveFenceFactAt(sourceId: string, slug: string, rowNum: number): Promise<{ id: number; trust_tier: string } | null>;
  listTrustedPrivateCopies(sourceId: string, slug: string, restated: readonly import('../engine-sql/trust-fence.ts').FenceRestatement[]): Promise<import('../engine-sql/trust-fence.ts').TrustedPrivateCopy[]>;
  listOccupiedFenceRowNums(sourceId: string, slug: string): Promise<number[]>;
  listPageTakeRowNums(pageId: number): Promise<number[]>;
  hasFenceAbsentHold(sourceId: string, kind: string, ownerKey: string): Promise<boolean>;
  hasPositionedPageFacts(sourceId: string, slug: string): Promise<boolean>;
  listPageFenceFactCells(sourceId: string, slug: string): Promise<import('../engine-sql/fence-projection.ts').PageFenceFactCell[]>;
  deleteTakesByIds(ids: readonly number[]): Promise<void>;
  listTakeIdsLeavingFence(pageId: number, fence: TakesLeavingFence): Promise<number[]>;
  readInlinePageRegions(pageId: number): Promise<InlinePageRegionsRow | null>;
  readPageChunkerVersion(pageId: number): Promise<{ chunker_version: number | null } | null>;
  pageHasFrontmatterKey(pageId: number, key: string): Promise<boolean>;
  readPageTierRows(ids: readonly number[]): Promise<Array<PageTierRef & { id: number }>>;
  readPageTierRef(pageId: number): Promise<PageTierRef | null>;
  readTimelineVersionBody(pageId: number, versionId: number): Promise<TimelineVersionBody | null>;
  listTimelineVersionWitnesses(sourceId: string, slug: string): Promise<TimelineVersionWitness[]>;
  deletePurgedSlugHolds(sourceId: string, pages: ReadonlyArray<{ slug: string; id?: number | null; deletedAt?: string | null }>): Promise<{ write_gate_holds: number; write_gate_receipts: number }>;
  listPageSecretOccurrences(pageIds: readonly number[]): Promise<Array<{ id: string; page_id: number }>>;
  deletePurgedSlugStoreRows(sourceId: string, slugs: readonly string[], opts?: { ifPresent?: boolean }): Promise<PurgedSlugStoreRows>;
  deleteSourceRecord(sourceId: string, opts?: { expiredArchiveOnly?: boolean }): Promise<SourceDeleteResult>;
  readLinkRelationshipEvidence(keys: readonly RelationshipKey[]): Promise<RelationshipEvidence>;
  listFenceFactRows(target: FenceRowsTarget): Promise<FenceFactRow[]>;
  listQuotedTakeRows(pageId: number, rowNums: readonly number[]): Promise<import('../engine-sql/fence-projection.ts').QuotedTakeRow[]>;
  listVectorlessChunkIndexes(pageId:number,column:string):Promise<number[]>;
  listTimelineHistoryPages(sourceIds: readonly string[], q: TimelineHistoryQuery): Promise<TimelineRepairPage[]>;
  recordConnectorSyncAttempt(sourceId: string, at: string, seed: readonly unknown[]): Promise<boolean>;
  wordLexemes(words: string[]): Promise<Map<string, string[]>>;
  listPagesByOriginPath(sourceId: string): Promise<OriginPathPageRow[]>;
  readMcpLifetimeUsage(tokenNames: readonly string[]): Promise<McpLifetimeUsageRow[]>;
  listMemberSourceRows(memberId: string | null): Promise<HandoverSql.MemberSourceRow[]>;
  listHandoverReaderPages(principals: readonly string[], limit: number): Promise<HandoverSql.HandoverReaderPage[]>;
  /** The live pages of `sourceId` a folder-rule prefix covers, at most 5000, in no set order. */
  listHandoverPrefixPages(sourceId: string, prefix: string): Promise<HandoverSql.HandoverPrefixPage[]>;
  /** The live pages, in any source, with this slug. */
  countMemberPage(slug: string): Promise<number>;
  /** The facts kept on a live page with this slug, in any source. */
  countMemberPageFacts(slug: string): Promise<number>;
  /** The member's tokens not revoked plus the OAuth clients bound to it. */
  countMemberBoundCredentials(memberId: string): Promise<number>;
  /** The member's most recently undone handover id, or null. */
  readLastUndoneHandoverId(memberId: string): Promise<string | null>;
  /** One `access_handovers` row by id or plan hash, or null. */
  readHandoverRow(by: 'id' | 'plan_hash', value: string): Promise<Record<string, unknown> | null>;
  readRetainedSources(sourceIds: readonly string[]): Promise<string[]>;
  countSourcePages(sourceId: string, opts?: { includeDeleted?: boolean }): Promise<number>;
  /** mentions/siblings.ts siblingCanonical: the live pages of the source at `slugs`, with frontmatter identity as text. */
  readSiblingGroupRows(sourceId: string, slugs: readonly string[], opts?: { excludePrivate?: boolean }): Promise<SiblingCandidateRow[]>;
  /**
   * Live pages of one source of the given types whose lowercased title is `subject` or ends with `: ` and it, by slug,
   * at most `limit`, with frontmatter `identity` as text. `excludePrivate` and `excludeQuarantined` filter candidates.
   */
  readIdentitySiblingCandidates(sourceId: string, q: SiblingCandidateQuery): Promise<SiblingCandidateRow[]>;
  /** The first of `slugs` holding a live page that is (`retired: true`), is not (`false`) or is either (omitted) a retired page (`retiredPageSql`). */
  findExactSlug(sourceId: string, slugs: readonly string[], opts?: { retired?: boolean }): Promise<string | null>;
  readFactWithdrawalClaim(spec: FactWithdrawalClaimSpec): Promise<FactWithdrawalClaim | null>;
  readPageWorldVisible(sourceId: string, slug: string): Promise<boolean>;
  readCallerPageAccess(pages: readonly { source_id: string; slug: string }[], opts: { policy: PagePolicyPart }): Promise<CallerPageAccessRow[]>;
  readPageHiddenFromCaller(sourceId: string, slug: string, opts: { policy: PagePolicyPart }): Promise<boolean>;
  /** The slugs whose every in-scope page row (live unless `includeDeleted`) the caller's page policy hides, in no set order. */
  readPrivateOnlySlugs(slugs: readonly string[], scope?: PrivateOnlySlugScope, opts?: { includeDeleted?: boolean }): Promise<string[]>;
  listWantedPages(opts: { sourceId?: string; sourceIds?: string[]; excludePrivate?: boolean; limit: number; offset: number }): Promise<{ total: number; rows: WantedPageRow[] }>;
  scanExactBatch(opts: ExactScanOpts, afterPageId: number, batchPages: number, timeoutMs: number): Promise<ExactBatchRow[] | null>;
  planFactPurgeTakes(spec: PurgeTakesSpec): Promise<Array<{ id: number; page_id: number }>>;
  readSourceWriteRow(sourceId: string): Promise<SourceWriteRow | null>;
  listUnattributedFacts(opts: { sourceIds: string[]; worldOnly: boolean; excludePrivateProvenance: boolean; limit: number; offset: number }): Promise<UnattributedFactRow[]>;
  nextLivePageAfter(afterPageId: number): Promise<{ id: number; slug: string; source_id: string } | null>;
  /** GST-2891: the fence cells among `keys` held from the current world-only fact reader (eligibility/fence-overlay.ts heldRowSql), one row per distinct held cell. */
  listHeldFenceCells(keys: readonly HeldFenceCellKey[]): Promise<HeldFenceCellRow[]>;
  /** #5575 ENG-1: the fence overlay's read of one page's incoming world fence rows (eligibility/fence-overlay.ts loadFenceChunkOverlay), one row per incoming row in order; `hideHeld` adds heldRowSql for the caller in context. */
  readFenceOverlayRows(page: { sourceId: string; slug: string }, incoming: readonly FenceOverlayIncomingRow[], opts: { hideHeld: boolean }): Promise<FenceOverlayRow[]>;
  /** The retrieval reflex's alias live recheck: the live pages in the scope at `slugs`, as (slug, source_id), in no set order. */
  readReflexLiveKeys(scope: ReflexScope, slugs: readonly string[]): Promise<Array<{ slug: string; source_id: string }>>;
  /** The retrieval reflex's candidate pages in the scope that `match` names, with the bounded body prefix (engine-sql/reflex-reads.ts). */
  readReflexPages(scope: ReflexScope, match: ReflexPageMatch): Promise<ReflexPageRow[]>;
  // `gbrain extract takes` reads and delete (engine-sql/takes-reads.ts).
  /** The id of the live page `slug` in `sourceId`, or null. */
  readLivePageIdBySlug(slug: string, sourceId: string): Promise<number | null>;
  /** The id of the page's take at `rowNum`, or null. */
  findTakeId(pageId: number, rowNum: number): Promise<number | null>;
  // Group D (trust tier reads): the stamped-tier reads of core memory, the trust scan, belief history, page history and valid time.
  /** The live `always_load` pages, by source then slug, with the trust columns a delivery read asks for. */
  listCorePageRows(spec: CorePageRowSpec): Promise<CorePageRow[]>;
  /** Rows of one scanned table above an id whose stored tier is listed, by id. */
  listTrustScanRows(spec: TrustScanRowSpec): Promise<TrustScanRow[]>;
  /** How many rows of one scanned table above an id (and at or below a ceiling) have a listed stored tier. */
  countUnscannedTrustRows(spec: UnscannedTrustSpec): Promise<number>;
  /** The trust scan's cursor (`op_checkpoints` trust_scan/v1): its `completed_keys` JSON, or null when there is none. */
  readTrustScanCursor(): Promise<unknown>;
  /** Replace the trust scan's cursor keys and stamp the row now. */
  writeTrustScanCursor(completedKeys: readonly unknown[]): Promise<void>;
  /** The claimed sources whose lift has not finished, by id. */
  listClaimPendingSourceIds(): Promise<string[]>;
  /** Each table the trust scan reads, with its max id (0 when empty). */
  readTrustScanCeilings(): Promise<Record<TrustScanTable, number>>;
  /** One page of a source's belief events, with the per-row visibility facts the remote filter reads. */
  readBeliefHistoryRows(spec: BeliefHistoryRowQuery): Promise<Array<Record<string, unknown>>>;
  /** The listed page lifetimes that are live and whose page passes the remote read floor. */
  listVisibleBeliefLifetimes(lifetimes: readonly string[]): Promise<string[]>;
  /** The source, slug and stored type of each listed page, deleted or not, by id (the GST-687 quoting reads); unknown ids answer nothing. */
  listPageRefsByIds(ids: readonly number[]): Promise<PageIdRef[]>;
  /** The id and stored trust tier of each named page, deleted or not, in no set order (timeline projection). */
  listPageTrustTiersByKey(refs: readonly PageKeyRef[]): Promise<Array<{ id: number; source_id: string; slug: string; trust_tier: string | null }>>;
  /** The named pages that are live, each held FOR SHARE until the transaction ends, in no set order. */
  lockLivePagesByKey(refs: readonly PageKeyRef[]): Promise<PageKeyRef[]>;
  /** The live pages with a slug a valid-time read may follow, by source (at most six). */
  listValidTimeIdentities(spec: ValidTimeIdentitySpec): Promise<ValidTimeIdentityRow[]>;
  /** The valid-time pick over one page and its retained versions; null when the page is gone. */
  pickValidTimeEdition(spec: ValidTimePickSpec): Promise<Record<string, unknown> | null>;
  /** The amendment records dated after an edition took effect and on or before the date, by slug then source. */
  listAmendmentsNotApplied(spec: AmendmentsNotAppliedSpec): Promise<AmendmentNotAppliedRow[]>;
  /** A retained version of the page as an as-of read loads it; null when the page keeps no such version. */
  readPageVersionEdition(spec: { pageId: number; versionId: number; includeWriteOrigin?: boolean }): Promise<PageVersionEditionRow | null>;
  /** Whether the page is still at the revision, and its newest version recorded at it; null when the page is gone. */
  readCursorEdition(spec: { pageId: number; revision: string }): Promise<CursorEditionRow | null>;
  /** Whether a purge hid the page until it is derived again (a `needs_rederive` row names it). */
  pageAwaitsRederive(pageId: number): Promise<boolean>;
  /** gbrain export: each body and timeline lower-cased with whitespace runs made one space, line by line (engine-sql/export-reads.ts). */
  normalizeFenceLines(bodies: readonly string[], timelines: readonly string[]): Promise<NormalizedFenceLines[]>;
  /** A segmented body read: page `pageId`'s body columns and revision, deleted or not, or undefined (engine-sql/export-reads.ts). */
  readSegmentedPageHead(pageId: number): Promise<SegmentedPageHead | undefined>;
  /** A segmented body read: a generation's published manifest rows in seq order, `generation` null for the live one (engine-sql/export-reads.ts). */
  readBodyManifestRows(pageId: number, generation: number | null): Promise<BodyManifestRow[]>;
  /** A segmented body read: the entry state and protected regions of the named occurrences in one published generation (engine-sql/export-reads.ts). */
  readBodyManifestMeta(pageId: number, occurrenceIds: readonly number[], generation: number): Promise<BodyManifestMeta[]>;

  /** A segmented body read: the seqs of one published generation's rows that end at a forced cut, in seq order (engine-sql/export-reads.ts). */
  listForcedCutSeqs(pageId: number, generation: number): Promise<number[]>;
  /** A segmented body read: body_bytes of the newest segmented version that references `generation` and records a size, or null (engine-sql/export-reads.ts). */
  readSegmentedVersionBodyBytes(pageId: number, generation: number): Promise<number | null>;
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

  /** A segmented outline read: the facts slots and stored outline of the named occurrences in one published generation (engine-sql/export-reads.ts). */
  readBodyManifestOutline(pageId: number, occurrenceIds: readonly number[], generation: number): Promise<BodyManifestOutline[]>;

  /** The live pages among `slugs` with their types that the resolver privacy admits, each once, in no set order. */
  readLivePageTypes(sourceId: string, slugs: readonly string[], privacy: ResolverPrivacy): Promise<LivePageTypeRow[]>;

  /** The resolver's title-similarity candidates (pg_trgm `%` on the lowered title, or the slug fragment), best first. */
  readTrigramCandidates(sourceId: string, q: TrigramCandidateQuery): Promise<TrigramCandidateRow[]>;

  /** The resolver's prefix candidates (slug LIKE a pattern, or any of the patterns), most connected first. */
  readPrefixCandidates(sourceId: string, q: PrefixCandidateQuery): Promise<PrefixCandidateRow[]>;

  /**
   * One hop of a retirement chain (entities/resolve.ts `followRetirement`): the live page at `slug`, whether it is
   * retired (`retiredPageSql`) and its trimmed `superseded_by` (else `merged_into`) target; null when no live page sits
   * there or the `privacy` page policy, rendered in the caller's access record, hides it.
   */
  readRetirementHop(sourceId: string, slug: string, privacy: RetirementPrivacy): Promise<RetirementHopRow | null>;

  /**
   * The entity card's candidate rows among the live pages of a source: the name arm (exact lower-cased title, a slug in
   * the list, or a slug matching the LIKE pattern) or the hydrate arm (a slug in the list), with the bounded body
   * prefix. `excludePrivate` applies the caller's page policy. No order.
   */
  readEntityCardRows(sourceId: string, match: EntityCardMatch, opts?: { excludePrivate?: boolean }): Promise<EntityCardRow[]>;

  listNameVariantCandidates(sourceId: string, q: NameVariantCandidateQuery): Promise<NameVariantCandidateRow[]>;

  /** Name-variant reads under the caller's page policy (`excludePrivate`): the candidates, and the live pages at a slug list in list order. */
  listVisibleNameVariantCandidates(sourceId: string, q: NameVariantCandidateQuery, opts?: { excludePrivate?: boolean }): Promise<NameVariantCandidateRow[]>;

  readVisibleVariantPages(sourceId: string, slugs: readonly string[], opts?: { excludePrivate?: boolean }): Promise<VariantPageRow[]>;

  /** listVisibleNameVariantCandidates as entity-card rows with their probe hits (the entity card's name-variant arm). */
  listNameVariantCardCandidates(sourceId: string, q: NameVariantCandidateQuery, opts?: { excludePrivate?: boolean }): Promise<NameVariantCardCandidateRow[]>;

  /** The live pages at `slugs` in `sourceIds` with title, type, frontmatter and `COALESCE(effective_date, updated_at)` as `date` (the entity card's text mentions). */
  readTextMentionPages(sourceIds: readonly string[], slugs: readonly string[]): Promise<TextMentionPageRow[]>;

  /** The stored snapshot tier of each listed page version, by id; with `writeOrigin`, each row also carries the version's own stored write origin (null when none). */
  listVersionTrustTiers(ids: readonly number[], opts?: { writeOrigin?: boolean }): Promise<Array<{ id: number; trust_tier: string | null; write_origin?: unknown }>>;

  /** The type and tier of the write that replaced each listed version (the next snapshot, or the live page), by id. */
  listVersionReasonWriters(ids: readonly number[]): Promise<Array<{ id: number; type: string | null; tier: string | null }>>;

  /** The stored type and tier of the listed pages by id (deleted or not), or of the live pages with a slug in the listed sources, by id (#8384 quoting). */
  listPageQuoteTiers(spec: PageQuoteTierSpec): Promise<PageQuoteTier[]>;


}
