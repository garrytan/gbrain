/** Part 7b (7.1 conversation facts): the BrainEngine members this area adds. */
import type { FactAttribution } from '../engine.ts';
import type { ConversationPageEntry } from '../facts/conversation-publication.ts';
import type { FactVisibility } from '../facts/visibility.ts';

export interface ConversationBatchRequestRow { id: string; request_id: string; state: string; error_code: string | null; members: Array<{ generation: string; attempt: number }> | null }
export interface PersistenceCounterRow { outstanding_count: number | string; terminal_bytes: number | string; lifetime_ids: number | string }
export interface MergedAliasRow { alias_slug: string; canonical_slug: string }
export interface HeldFactSlotRow { entity_slug: string; dimension: string; value_hash: string; valid_from: Date | string }
export interface RelinkSourceRow { incarnation: string; archived: boolean; local_path: string | null; kind: string | null }
export interface UnbackedConversationRow { id: number | string; fact: string; context: string | null; visibility: FactVisibility; slug: string; attributed_to: FactAttribution | null; entity_slug: string }
export type UnlinkedConversationRow = Omit<UnbackedConversationRow, 'entity_slug'>;
export interface EntityHintPageRow { slug: string; type: string | null; frontmatter: unknown; retired: boolean; folder_restricted: boolean }
export interface ClearedRelinkedFactRow { fact: string; entity_slug: string; context: string; carried: boolean }
/** Which active rows of the page the enclosing publication retires (and which may hand their free relink to a replacement row). */
export type RelinkCarryActiveScope = { kind: 'none' } | { kind: 'all' } | { kind: 'windows'; replace: readonly string[]; live: readonly string[] | null };
export interface ClearedRelinkedFactsOpts { candidates: readonly string[]; activeScope?: RelinkCarryActiveScope }
export interface ConversationRelinkPagesQuery { limit: number; unbacked: boolean; skipTried: boolean }
export interface PurgeTombstoneClaims {
  facts: string[]; visibilities: string[]; entitySlugs: Array<string | null>; sources: Array<string | null>;
  /**
   * The page the claims publish to, with each claim's `valid_from` (ISO text or null). With it the read answers one row per
   * claim that is not an outcome marker, flagged `is_purged` (a purge tombstone matches) and `is_superseded` (the page
   * already holds the same extractor claim, entity and `valid_from`, superseded); without it, only the purged claims.
   */
  page?: { slug: string; validFroms: Array<string | null> };
}
/** A claim position (1-based `ord`); the flags are present only when the claims named their `page`. */
export interface PurgeTombstoneMatch { ord: number | string; is_purged?: boolean; is_superseded?: boolean }
export interface ReextractOutcomeRow { id: number | string; source_session: string | null; hash: string; effective_date: Date | string | null }
export interface FactRelinkAttempt { factId: number; outcome: string; reason: string | null; tier: string | null; model: string | null; targetSlug: string | null; runId: string | null }

export interface Part7b71aMembers {
  countActiveConversationFacts(sourceId: string, slug: string): Promise<number>;
  countConversationFactsOutsideWindows(sourceId: string, slug: string, keys: readonly string[]): Promise<number>;
  countConversationPagesToExtract(sourceId: string, pageTypes: string[], force: boolean, excludeCron?: boolean, allowJobs?: readonly string[]): Promise<number>;
  countConversationWindowFacts(sourceId: string, slug: string, key: string): Promise<number>;
  countEmbeddedFactsAmong(sourceId: string, ids: number[]): Promise<number>;
  countPageConversationFacts(sourceId: string, slug: string): Promise<number>;
  findOntologyTwin(sourceId: string, slug: string, factId: number): Promise<{ id: number | string } | null>;
  findSameClaimFenceRow(sourceId: string, slug: string, fact: string, source: string | null): Promise<{ id: number | string; visibility: string } | null>;
  findSpentConversationRequest(principalKind: string, principalId: string, requestId: string, digest: string): Promise<{ request_id: string } | null>;
  listClearedRelinkedFacts(sourceId: string, slug: string, opts: ClearedRelinkedFactsOpts): Promise<ClearedRelinkedFactRow[]>;
  listConversationBatchRequests(principalKind: string, principalId: string, sourceId: string, anchorSlug: string): Promise<ConversationBatchRequestRow[]>;
  listConversationRelinkPages(sourceId: string, q: ConversationRelinkPagesQuery): Promise<string[]>;
  listEntityHintPages(sourceId: string, slugs: string[]): Promise<EntityHintPageRow[]>;
  listHeldFactSlots(sourceId: string, slug: string): Promise<HeldFactSlotRow[]>;
  listMergedEntityAliases(sourceId: string, slugs: string[]): Promise<MergedAliasRow[]>;
  listPurgeTombstoneMatches(sourceId: string, claims: PurgeTombstoneClaims): Promise<PurgeTombstoneMatch[]>;
  listUnbackedConversationRows(sourceId: string, slugs: string[]): Promise<UnbackedConversationRow[]>;
  listUnlinkedConversationRows(sourceId: string, slugs: string[]): Promise<UnlinkedConversationRow[]>;
  readConversationSlotValueHash(sourceId: string, entitySlug: string, dimension: string, validFrom: Date | string): Promise<{ value_hash: string } | null>;
  readPrincipalCounters(key: string): Promise<PersistenceCounterRow | null>;
  readRelinkSource(sourceId: string): Promise<RelinkSourceRow | null>;
  readStoredConversationEntry(id: string, generation: string): Promise<ConversationPageEntry | null>;
  // Extras the same callers' raw statements need (donor part 6 members, not on master): see the commit provenance.
  readNewestConversationFactId(sourceId: string, slug: string): Promise<number | string | null>;
  readReextractOutcomeRow(sourceId: string, slug: string): Promise<ReextractOutcomeRow | null>;
  readFactContext(sourceId: string, id: number): Promise<{ context: string | null } | null>;
  factRelinkAttemptsTableExists(): Promise<boolean>;
  upsertFactRelinkAttempt(sourceId: string, attempt: FactRelinkAttempt, opts?: { keepModelAndRun?: boolean }): Promise<void>;
  listFactRelinkOutcomes(sourceId: string, factIds: number[], outcomes: string[]): Promise<Array<{ fact_id: number | string; outcome: string }>>;
  deleteFactRelinkMemos(sourceId: string, tier: string, targetSlug: string): Promise<void>;
}
