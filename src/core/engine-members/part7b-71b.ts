/** Part 7b (7.1 cycle, held, recall and other fact reads): the BrainEngine members this area adds. */
import type * as Cycle from '../engine-sql/part7b-71b.ts';
import type { FactsReconcileBacklogRows, HeldAccessState, HeldFactRow, StruckHeldRow } from '../engine-sql/facts-purge.ts';
import type { ContestedProposalPairRow, ContestedReadPolicy } from '../engine-sql/facts-trust.ts';
import type { PageReadScope } from '../types.ts';

export interface Part7b71bMembers {
  listFreshExtractionOutcomes(sourceId: string, slugs: string[], sources: string[], preferredSource: string): Promise<Cycle.ExtractionOutcomeRow[]>;
  listFenceRowGroups(): Promise<Cycle.FenceRowGroupRow[]>;
  countLegacyFactsPending(sourceId: string): Promise<Cycle.LegacyPendingRow[]>;
  findBulkFactDays(sourceIds: string[] | undefined, rule: Cycle.BulkDayRule): Promise<Cycle.BulkDayRow[]>;
  readFenceRowOccupant(sourceId: string, slug: string, rowNum: number): Promise<number | null>;
  readFenceRowNumHint(sourceId: string, slug: string): Promise<number>;
  listFenceRowSupersession(sourceId: string, slug: string): Promise<Cycle.FenceRowSupersession[]>;
  listHeldWideningFactIds(sourceId: string, ids: number[]): Promise<Array<{ id: number }>>;
  listExpirableFactIdsOfDeletedPage(sourceId: string, slug: string, pageId: number | null): Promise<Array<{ id: number }>>;
  readDeletedPageBody(sourceId: string, slug: string): Promise<Cycle.DeletedPageBodyRow | null>;
  listOntologyObservationSlugs(sourceId: string): Promise<Array<{ slug: string }>>;
  listDeletedPageSlugsWithActiveFacts(sourceId: string): Promise<Array<{ slug: string }>>;
  listHeldFactRows(sourceId: string, days: string): Promise<Cycle.HomeHeldFactRow[]>;
  listFencedFactsOfMissingPages(sourceId: string): Promise<Array<{ id: number; slug: string }>>;
  listFactsReconcileBacklog(): Promise<FactsReconcileBacklogRows>;
  readHeldAccessState(sourceId: string, entity: string): Promise<HeldAccessState[]>;
  listHeldMoveRows(sourceId: string): Promise<HeldFactRow[]>;
  listStruckHeldRows(sourceId: string): Promise<StruckHeldRow[]>;
  readHeldRowVisibility(sourceId: string, slug: string): Promise<{ visible: boolean } | null>;
  readHeldConfigValue(name: string): Promise<string | null>;
  readHeldPageLocation(sourceId: string, slug: string, opts?: { timeoutMs?: number }): Promise<{ source_path: string | null; source_uri: string | null } | null>;
  readHeldVersionsEdited(requestId: string): Promise<number>;
  listClaimConflictPairs(sourceId: string, auditSources: string[], cap: number): Promise<Array<Record<string, unknown>>>;
  countClaimConflictPairs(sourceId: string, auditSources: string[]): Promise<{ n: number | string } | null>;
  listUnarchivedSourceRows(): Promise<Array<{ id: string }>>;
  listAllUnarchivedSourceIds(): Promise<Array<{ id: string }>>;
  readLiveFactEntityPage(sourceId: string, slug: string, excludePrivate?: boolean): Promise<{ slug: string; type: string | null } | null>;
  listContestedProposalPairs(ids: number[], policy: ContestedReadPolicy): Promise<ContestedProposalPairRow[]>;
  listFactSourcePages(ids: readonly number[]): Promise<Cycle.FactSourcePageRow[]>;
  listTypedClaimFactsAtPages(pageSlugs: readonly string[], entitySlugs: readonly string[]): Promise<Cycle.TypedClaimFactRow[]>;
  listFactHoldingRefs(ids: readonly number[]): Promise<Cycle.FactHoldingRefRow[]>;
  readFactWrittenDates(ids: readonly number[]): Promise<Cycle.FactWrittenDateRow[]>;
  listReadablePageSlugs(sourceId: string, slugs: readonly string[], scope: PageReadScope, limit: number): Promise<string[]>;
  /** The stale, embeddable facts for `model` and `dims` longer than `maxTokens` bytes (id order, at most 10,000; `sourceId` narrows). */
  listOversizedStaleFacts(opts: { sourceId?: string; model: string; dims: number; maxTokens: number }): Promise<Cycle.OversizedStaleFactRow[]>;
  /** The fence-owned and unfenced fact rows of a page that the reconcile compares (no `cli:` row, no struck row without a row number); by row number then id. */
  listExistingPageFacts(sourceId: string, slug: string): Promise<Cycle.ExistingPageFactRow[]>;
  /** `{ id, slug, frontmatter, import_filename }` of each page row the ids name (soft-deleted ones too). */
  listPageDateFields(ids: readonly number[]): Promise<Cycle.PageDateFieldRow[]>;
  /** `{ source_id, slug, frontmatter, import_filename }` of each named page the scope's live read policy admits. */
  listAdmittedPageDateFields(refs: ReadonlyArray<{ source_id: string; slug: string }>, scope: PageReadScope | undefined): Promise<Cycle.AdmittedPageDateFieldRow[]>;
  /** `{ slug, source_id }` of the live pages of any source with one of `slugs` that the scope's read policy admits. */
  listReadableEntityPages(slugs: readonly string[], scope: PageReadScope | undefined): Promise<Cycle.ReadableEntityPageRow[]>;
  /** The source ids holding a live page of `slug`, ordered as the database orders them (no COLLATE); on Rust, byte order. */
  listSlugHolderSourceIds(slug: string): Promise<string[]>;
  /** Share-locks the embedding model, dimensions and switch rows until the transaction ends (the fact backfill's install). */
  lockFactEmbeddingConfig(): Promise<void>;
}
