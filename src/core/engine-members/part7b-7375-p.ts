/** Part 7b (7.3 purge reads): the BrainEngine members of group p. */

/** A candidate fact of a purged page with its exclusion flags and whether the purge ledger names its page. */
export interface PurgedCandidateRow {
  id: number | string; source_id: string; slug: string; fact: string; context: string; entity_slug: string | null; visibility: string; source: string;
  withdrawn: boolean; superseded: boolean; referenced: boolean; open_loop: boolean; purged: boolean;
}

/** One version of a source's page whose stored change reason is one of the listed texts. */
export interface VersionReasonRow { id: number; slug: string; source_path: string | null; reason: string }

/** What a restored archive has that the purge replay probes: the listed stores that exist, and the optional column and tables. */
export interface PurgeReplaySchema { stores: string[]; changeReason: boolean; persistenceBrain: boolean; derivationInputs: boolean; beliefEvents: boolean }

/** An archive past its recovery window. */
export interface ExpiredArchivedSourceRow { id: string; incarnation: string; config: unknown; local_path: string | null }

/** An OAuth client that names a source; `deleted` for a revoked one the foreign key still holds. */
export interface SourceOAuthClientRow { client_id: string; client_name: string; deleted: boolean }

/** The rows a source delete would remove, with the source's name. */
export interface SourceDeleteImpact { id: string; name: string; pages: number; chunks: number; embeddings: number; files: number; facts: number }

/** A soft-deleted page recording a non-blank file: `deleted_at` as ISO 8601, `by_sync` when a managed sync made the tombstone. */
export interface FileTombstone { id: number; slug: string; source_path: string; source_uri: string | null; deleted_at: string; revision: string; by_sync: boolean }

/** The tombstones below page id `before` (all when null), by id descending, at most `limit` (at least one). */
export interface FileTombstoneQuery { before: number | null; limit: number }

export interface Part7b7375PurgeMembers {
  /** The page keys (the fence page, else the entity) of the live facts a withdrawal of the claim under `subject` expires; no order. */
  listWithdrawalSlugs(sourceId: string, visibility: string, factHash: string, subject: string): Promise<Array<{ slug: string }>>;
  /** Doctor's bounded count of the retirable facts of purged pages by class, capped at `cap`. */
  countPurgedPageFacts(sourceIds: string[], cap: number): Promise<{ evidenced: number; ambiguous: number; capped: boolean }>;
  /** Every candidate fact of a purged page of these sources (or only these ids) with its flags, in (source, slug, id) order. */
  listPurgedPageFactCandidates(sourceIds: string[], ids: number[] | null): Promise<PurgedCandidateRow[]>;
  /** The versions of the source's pages (live or deleted) whose change reason is one of `reasons`, by version id. */
  listVersionsByChangeReason(sourceId: string, reasons: readonly string[]): Promise<VersionReasonRow[]>;
  /** The restore replay's schema probes; `stores` keeps the order given. */
  readPurgeReplaySchema(stores: readonly string[]): Promise<PurgeReplaySchema>;
  /** The named facts that are active and hold a fence row number. */
  listActivePositionedFactIds(factIds: readonly number[]): Promise<number[]>;
  /** The archives past their recovery window, by id. */
  listExpiredArchivedSources(): Promise<ExpiredArchivedSourceRow[]>;
  /** The archives whose times are missing or not real, by id. */
  listUnverifiedArchivedSourceIds(): Promise<string[]>;
  /** The OAuth clients that name the source, revoked ones included, by client id. */
  listSourceOAuthClients(sourceId: string): Promise<SourceOAuthClientRow[]>;
  /** The source's name and the row counts a delete would remove; null for an unknown source. */
  readSourceDeleteImpact(sourceId: string): Promise<SourceDeleteImpact | null>;
  /** The soft-deleted pages of the source recording a non-blank file, below `q.before`, by id descending. */
  listFileTombstones(sourceId: string, q: FileTombstoneQuery): Promise<FileTombstone[]>;
}
