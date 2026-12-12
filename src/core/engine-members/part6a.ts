import type * as DoctorAccSql from "../engine-sql/doctor-acc.ts";
import type * as DoctorSourcesSql from "../engine-sql/doctor-sources.ts";
import type * as DoctorFactsTrustSql from "../engine-sql/doctor-facts-trust.ts";
import type * as RepairAppliesSql from "../engine-sql/repair-applies.ts";
import type * as VolunteerEventsSql from "../engine-sql/volunteer-events.ts";
import type { PageReadScope } from "../types.ts";
import type { PageTypeProbe } from "../engine-sql/cli-reads-ops.ts";
import type { LongPageSizeRow } from "../engine-sql/cli-reads-ops.ts";
import type * as GraduationDrainSql from "../engine-sql/graduation-drain.ts";
import type * as GraduationCatalogSql from "../engine-sql/graduation-catalog.ts";
import type { HeldFenceTakeSpec } from "../engine-sql/takes-reads.ts";
import type { HeldFenceTakeRow } from "../engine-sql/takes-reads.ts";
import type { SourceUpstreamObservation } from "../engine-sql/sources.ts";
import type { RelationshipKey } from "../link-relationships.ts";
import type * as LinkTemporalSql from "../engine-sql/link-temporal.ts";
import type { VectorBackfillOpts } from "../search-vector-backfill.ts";
import type { ChatUsageLogRow, ChatUsageWindow } from "../engine-sql/chat-usage.ts";
import type { LinkPageMetadataRow } from "../engine.ts";
export interface Part6aMembers {
listMalformedReaderPages(limit: number): Promise<DoctorAccSql.MalformedReaderPageRow[]>;
listUnknownReaders(limit: number): Promise<DoctorAccSql.UnknownReaderRow[]>;
listRecentReaderNarrowings(days: number, limit: number): Promise<DoctorAccSql.ReaderNarrowingRow[]>;
/** How many pages brain-wide name readers whose stored readers differ from them (doctor `access_page_readers_backfill`). */
countAccessReaderDrift(): Promise<number>;
listGuestSourceRows(): Promise<DoctorSourcesSql.GuestSourceRow[]>;
listCheckoutRoots(hostId: string | null): Promise<DoctorSourcesSql.CheckoutRootRow[]>;
listPendingRoster(sourceIds: readonly string[] | null, hostId: string | null): Promise<DoctorSourcesSql.PendingRosterRow[]>;
countDefaultSourceFiles(): Promise<DoctorSourcesSql.DefaultSourceFiles>;
/** Live pages of `sourceId` that record a source path which a live page of `otherSourceId` records too (doctor `default_source_local_path`). */
countSharedSourcePaths(sourceId: string, otherSourceId: string): Promise<number>;
listAdoptedSkillPackSourceIds(): Promise<string[]>;
listTrustClaimTargets(mode: DoctorFactsTrustSql.TrustClaimTargetMode, sourceIds?: readonly string[]): Promise<DoctorFactsTrustSql.TrustClaimTargetRow[]>;
listPageAccessKeys(pageIds: readonly number[]): Promise<RepairAppliesSql.PageAccessKey[]>;
insertVolunteerEvents(rows: readonly VolunteerEventsSql.VolunteerEventInsert[]): Promise<void>;
readVolunteerUsage(sourceIds: readonly string[], days: number): Promise<VolunteerEventsSql.VolunteerUsageRow[]>;
deleteVolunteerEventsOlderThan(ttlDays: number): Promise<number>;
moveTwinRelationships(ids: import('../engine-sql/twin-merge-moves.ts').TwinMergeIds): Promise<import('../engine-sql/twin-merge-moves.ts').TwinRelationshipMoves>;
probePageTypes(sets: readonly (readonly string[])[], scope: PageReadScope): Promise<PageTypeProbe>;
readLongPageSizes(ids: readonly number[], scope: PageReadScope, opts: { includeTimeline: boolean }): Promise<LongPageSizeRow[]>;
hasOAuthBoundSourceColumn(): Promise<boolean>;
listDanglingOAuthClients(): Promise<GraduationDrainSql.DanglingOAuthClient[]>;
countOffGridTakeWeights(): Promise<{ off_grid: number; total: number }>;
listTakeRowsForPage(pageId: number): Promise<Array<{ row_num: number; claim: string }>>;
/** The engine graduation inventory's relation-set read: the SQL relations of the current schema, or the Rust store's keyspace list. */
listCatalogRelations(): Promise<GraduationCatalogSql.CatalogRelations>;
/** The schema version the brain records (`config.version` on SQL, the store's own on Rust); null when it records none. */
readCatalogSchemaVersion(): Promise<number | null>;
listCatalogForeignKeys(): Promise<GraduationCatalogSql.CatalogForeignKey[]>;
listHeldFenceTakeRows(spec: HeldFenceTakeSpec): Promise<HeldFenceTakeRow[]>;
readTakeRowTrust(pageId: number, rowNum: number): Promise<{ id: number; claim: string; trust_tier: string } | null>;
/** The take supersession repair's reprojection: sets the stored `superseded_by` of page `pageId`'s take at `rowNum` (null clears it); nothing else on the row moves. */
setTakeSupersededBy(pageId: number, rowNum: number, supersededBy: number | null): Promise<void>;
countZeroWeightWithTakes(): Promise<{ zero_weight_with_takes: number; nonzero_weight: number }>;
listStaleSyncSourceIds(): Promise<string[]>;
readSoleSourceId(): Promise<string | null>;
lockAllSourceRows(mode: 'update' | 'share'): Promise<void>;
readSourceChunkerVersion(sourceId: string): Promise<string | null>;
setSourceChunkerVersion(sourceId: string, version: string): Promise<void>;
writeSourceUpstreamObservation(sourceId: string, observed: SourceUpstreamObservation): Promise<void>;
/** Every live page (of one source when given) with the metadata link resolution reads, by source then slug in byte order. */
listLinkPageMetadata(sourceId?: string): Promise<LinkPageMetadataRow[]>;
/** The live pages of one source whose slug is in `slugs`, by slug in byte order (a sync's link extraction). */
listLinkPageMetadataForSlugs(sourceId: string, slugs: readonly string[]): Promise<LinkPageMetadataRow[]>;
listAttendedOriginSlugs(sourceId: string, slugs?: readonly string[]): Promise<string[]>;
linkRelationshipKeysForPages(pageIds: readonly number[]): Promise<RelationshipKey[]>;
staleLinkRelationshipKeys(limit: number): Promise<RelationshipKey[]>;
removeManualLinkTransitions(rel: { from: string; to: string; linkType?: string; sourceId: string; databaseOnly?: boolean }): Promise<RelationshipKey[]>;
edgeValidityCounts(opts: { sourceIds?: readonly string[]; staleLimit: number }): Promise<LinkTemporalSql.EdgeValidityCounts | null>;
listPageStatusByRef(refs: ReadonlyArray<{ source_id: string; slug: string }>, scope: { excludePrivate: boolean; includeQuarantined?: boolean }): Promise<Array<{ source_id: string; slug: string; status: unknown }>>;
readPageReferenceDate(sourceId: string, slug: string): Promise<string | null>;
replaceSearchVectorTriggerFunction(target: 'pages' | 'chunks', lang: string): Promise<void>;
backfillSearchVectors(target: 'pages' | 'chunks', opts: Pick<VectorBackfillOpts, 'lang' | 'checkpoint' | 'tick'>): Promise<number>;
ensureFactsKeywordIndex(lang: string, notice?: (line: string) => void): Promise<'present' | 'swapped'>;
logChatUsage(row: ChatUsageLogRow): Promise<void>;
readChatUsage(days: number): Promise<ChatUsageWindow>;
}
