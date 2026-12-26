import type { GetPageOpts, Page } from '../types.ts';

/** Opaque logical revisions are independent of timestamps and filesystem hashes. */
export interface PageMutationPrecondition {
  /**
   * The revision the caller read, or `null` when it read no page and asserts the page is still absent (an internal
   * writer admitted against an empty slot). Omitted: no precondition was supplied, so an existing page refuses with
   * `revision_required` (#5385) instead of the `revision_conflict` a changed revision gets.
   */
  expectedRevision?: string | null;
  force?: boolean;
}

export interface PageWriteOptions extends PageMutationPrecondition {
  sourceId?: string;
  allowEmptyOverwrite?: boolean;
  /**
   * #5984: inside a page transaction, write in that transaction instead of a
   * savepoint (one round trip less); a failure then aborts the transaction.
   */
  inline?: boolean;
  /**
   * #5984: stamps the page's contextual retrieval state in the same statement,
   * as `updatePageContextualRetrievalState` would right after it. Not for the
   * `none` tier, whose stamp also clears tier vectors.
   */
  contextualRetrieval?: { mode: string; corpusGeneration: string | null };
  /** GST-4056: store the page's `content_author` exactly, none when it is null (an engine migration copy; EXACT_AUTHOR_MARK). */
  exactContentAuthor?: boolean;
}

export interface PageKey {
  sourceId: string; slug: string;
  /** #5984: the source incarnation the caller already verified; lets a page lock send its source read with the guard statements. */
  incarnation?: string;
}
export interface PageSnapshotOptions extends GetPageOpts {
  /** Exact slug wins; only follow a source-scoped alias when explicitly requested. */
  resolveAlias?: boolean;
  requireUnambiguous?: boolean;
  requireLiveSource?: boolean;
  preserveExactIdentity?: boolean;
}
export class PageSnapshotAmbiguousError extends Error {
  constructor() {
    super('Multiple readable pages match this identifier.');
    this.name = 'PageSnapshotAmbiguousError';
  }
}
export interface PageWithdrawal {
  visibility: 'private' | 'world';
  fact_hash: string;
  withdrawn_at: string;
  /** A purge tombstone (fact_purges): the overlay drops the row instead of striking it. */
  purged?: boolean;
}
/**
 * The source's subject-'*' fact purge tombstones under the read's visibility
 * filter, as a marker instead of a list: they apply to every page, so each
 * overlay resolves them against the fence rows of the text it overlays
 * (page-state/snapshot.ts `resolveGlobalPurges`). Count and latest purged_at
 * change when a '*' tombstone is added or removed, so a digest that carries
 * the marker goes stale on either.
 */
export interface GlobalPurgeMarker {
  count: number;
  latest: string | null;
  /** The read kept world rows only (excludePrivate); the lookup applies the same filter. */
  world_only: boolean;
}
export interface PageSnapshot {
  page: Page;
  tags: string[];
  revision: string;
  sourceIncarnation: string;
  withdrawals: PageWithdrawal[];
  /** Subject-'*' purges, listed in `withdrawals` only when the stored text names them. Absent when the source has none under the read's filter. */
  globalPurges?: GlobalPurgeMarker;
  /** Subject-'*' withdrawals, listed in `withdrawals` only when the stored text names them. Absent when the source has none under the read's filter. */
  globalWithdrawals?: GlobalPurgeMarker;
  /** A segmented page's body generation at `revision` (readPageSnapshot): what a read that follows this snapshot pins. */
  bodyGeneration?: number;
}

/** A stale expected revision; stored on receipts (#7602 matches it for fact entity requests refused before the fix). */
export const PAGE_CHANGED_AFTER_READ_MESSAGE = 'The page changed after it was read. Read its current revision before retrying.';
/** The coordinator's refusal when the page moved between preparation and publication (coordinator.ts, group-publish.ts,
 * segmented-apply.ts), also thrown when a staged large file no longer matches its stage (large-file.ts); fact requests never
 * stage large files. It lives here, beside PAGE_CHANGED_AFTER_READ_MESSAGE, so segmented-apply.ts reads it without importing
 * verb-errors.ts and everything that module reaches. */
export const PAGE_CHANGED_DURING_PREPARATION_MESSAGE = 'The page changed during preparation.';

/**
 * The three revision refusals. `expectedRevision` is the caller's precondition: a revision (stale → `revision_conflict`),
 * `null` for an asserted-absent page another writer created (→ `revision_conflict`), or `undefined` when the caller
 * supplied none and the page exists (#5385 → `revision_required`: the caller's omission, not a race, so a client
 * can read the page and resubmit instead of treating it as contention).
 */
export const PAGE_SOFT_DELETED_MESSAGE = 'The slug belongs to a soft-deleted page, so the write was refused: a revision from a deleted page cannot be read with get_page.';

export class PageRevisionConflictError extends Error {
  readonly code: 'revision_conflict' | 'revision_required' | 'revision_backfill_pending';
  constructor(readonly expectedRevision: string | null | undefined, readonly currentRevision: string | null, deleted = false) {
    super(currentRevision === null ? 'The page no longer exists at the expected revision.'
      : expectedRevision === undefined ? (deleted ? PAGE_SOFT_DELETED_MESSAGE : 'The page already exists; an expected revision is required.')
      : expectedRevision === null ? 'The page was created after it was read. Read its current revision before retrying.'
      : PAGE_CHANGED_AFTER_READ_MESSAGE);
    this.name = 'PageRevisionConflictError';
    this.code = expectedRevision === undefined && currentRevision !== null ? 'revision_required' : 'revision_conflict';
  }
}

export type ProjectionConflictField = 'text_projection_revision' | 'chunk_digest' | 'indexing_context' | 'fence_overlay';

/** Canonical state can stay unchanged while another worker replaces its projection. */
export class PageProjectionConflictError extends PageRevisionConflictError {
  constructor(expected: string, current: string, readonly changed: readonly ProjectionConflictField[], readonly slug: string, readonly sourceId: string) {
    super(expected, current);
    this.name = 'PageProjectionConflictError';
    this.message = `The search projection of ${slug} (source ${sourceId}) changed during preparation (${changed.join(', ')}) at the same page revision; nothing was installed. Re-read its current snapshot before retrying.`;
  }
}

/** #5216: the snapshot revision of a row written before the column existed and not yet backfilled. Never a UUID. */
export const REVISION_BACKFILL_PENDING = 'backfill_pending';

/** A revision-bound write to a row whose revision is still being backfilled. A conflict to every retry loop. */
export class RevisionBackfillPendingError extends PageRevisionConflictError {
  override readonly code = 'revision_backfill_pending' as const;
  constructor(expectedRevision: string | null) {
    super(expectedRevision, REVISION_BACKFILL_PENDING);
    this.message = 'This page has no revision yet: the revision backfill for pages written before the upgrade has not reached it. '
      + 'Resume it on the brain host with: gbrain apply-migrations --force-schema (see docs/guides/write-refusals.md#revision-backfill).';
    this.name = 'RevisionBackfillPendingError';
  }
}

/** Call after locking the exact source/page key, including absent pages. */
export function assertPageRevision(snapshot: (Pick<PageSnapshot, 'revision'> & { page?: { deleted_at?: unknown } }) | null, precondition: PageMutationPrecondition = {}): void {
  const { expectedRevision, force } = precondition;
  if (force !== undefined && typeof force !== 'boolean') throw new TypeError('force must be a boolean');
  if (expectedRevision != null && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(expectedRevision)) {
    throw new TypeError('expectedRevision must be a UUID revision');
  }
  if (force && expectedRevision !== undefined) throw new TypeError('force and expectedRevision are mutually exclusive');
  if (force) return;
  if (snapshot?.revision === REVISION_BACKFILL_PENDING) throw new RevisionBackfillPendingError(expectedRevision ?? null);
  const current = snapshot?.revision ?? null;  if (current !== (expectedRevision?.toLowerCase() ?? null)) throw new PageRevisionConflictError(expectedRevision, current, snapshot?.page?.deleted_at != null);
}
