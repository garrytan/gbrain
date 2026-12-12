import type { BrainEngine } from '../engine.ts';
import type { PageReadScope } from '../types.ts';
import type { RelationshipStateWrite } from '../link-relationships.ts';
import type { SqlExecutor } from './executor.ts';
import { unscopedExecutor } from './brands.ts';
import { refuseAborted } from './abort-aware.ts';
import * as cliReadsOpsImpl from './cli-reads-ops.ts';
import * as doctorAccImpl from './doctor-acc.ts';
import * as doctorSourcesImpl from './doctor-sources.ts';
import * as doctorFactsTrustImpl from './doctor-facts-trust.ts';
import * as repairAppliesImpl from './repair-applies.ts';
import * as twinMergeMoves from './twin-merge-moves.ts';
import * as volunteerEventsImpl from './volunteer-events.ts';
import type { VolunteerEventInsert } from './volunteer-events.ts';
import * as sourcesImpl from './sources.ts';
import * as graduationDrainImpl from './graduation-drain.ts';
import * as cliReadsImpl from './cli-reads-import.ts';
import * as linkTemporalImpl from './link-temporal.ts';
import * as searchVectorImpl from './search-vector.ts';
import * as chatUsageImpl from './chat-usage.ts';
import * as takesReads from './takes-reads.ts';
import * as graduationCatalog from './graduation-catalog.ts';
import * as generationsImpl from './derived-generations.ts';
import { backfillChunkVectors, backfillPageVectors, type VectorBackfillOpts } from '../search-vector-backfill.ts';
import { ensureFactsFtsIndex } from '../facts/fts-index.ts';

export class Part6aPostgresMembers {
  declare private readonly engineSql: SqlExecutor;
  declare private readonly autocommitSql: SqlExecutor;
  declare private readonly cliReads: ReturnType<typeof unscopedExecutor>;
  declare private readonly preparationRead: <T>(fn: (exec: SqlExecutor) => Promise<T>, unbounded?: boolean) => Promise<T>;
  declare private readonly engineSqlRead: <T>(fn: (exec: SqlExecutor) => Promise<T>) => Promise<T>;
probePageTypes(sets: readonly (readonly string[])[], scope: PageReadScope) { return cliReadsOpsImpl.probePageTypes(this.executeRaw.bind(this), sets, scope); }
readLongPageSizes(ids: readonly number[], scope: PageReadScope, opts: { includeTimeline: boolean }) { return cliReadsOpsImpl.readLongPageSizes(this.executeRaw.bind(this), ids, scope, opts); }
listMalformedReaderPages(limit: number) { return doctorAccImpl.listMalformedReaderPages(this.executeRaw.bind(this), limit); }
listUnknownReaders(limit: number) { return doctorAccImpl.listUnknownReaders(this.executeRaw.bind(this), limit); }
listRecentReaderNarrowings(days: number, limit: number) { return doctorAccImpl.listRecentReaderNarrowings(this.executeRaw.bind(this), days, limit); }
countAccessReaderDrift() { return doctorAccImpl.countAccessReaderDrift(this.executeRaw.bind(this)); }
listGuestSourceRows() { return doctorSourcesImpl.listGuestSourceRows(this.executeRaw.bind(this)); }
listCheckoutRoots(hostId: string | null) { return doctorSourcesImpl.listCheckoutRoots(this.executeRaw.bind(this), hostId); }
listPendingRoster(sourceIds: readonly string[] | null, hostId: string | null) { return doctorSourcesImpl.listPendingRoster(this.executeRaw.bind(this), sourceIds, hostId); }
countDefaultSourceFiles() { return doctorSourcesImpl.countDefaultSourceFiles(this.executeRaw.bind(this)); }
countSharedSourcePaths(sourceId: string, otherSourceId: string) { return doctorSourcesImpl.countSharedSourcePaths(this.executeRaw.bind(this), sourceId, otherSourceId); }
listAdoptedSkillPackSourceIds() { return doctorSourcesImpl.listAdoptedSkillPackSourceIds(this.executeRaw.bind(this)); }
listTrustClaimTargets(mode: doctorFactsTrustImpl.TrustClaimTargetMode, sourceIds?: readonly string[]) { return doctorFactsTrustImpl.listTrustClaimTargets(this.executeRaw.bind(this), mode, sourceIds); }
listPageAccessKeys(pageIds: readonly number[]) { return repairAppliesImpl.listPageAccessKeys(this.executeRaw.bind(this), pageIds); }
moveTwinRelationships(ids: twinMergeMoves.TwinMergeIds) { return this.transaction(tx => twinMergeMoves.moveTwinRelationships(tx, ids)); }
insertVolunteerEvents(rows: readonly VolunteerEventInsert[]) { return volunteerEventsImpl.insertVolunteerEvents(this, rows); }
readVolunteerUsage(sourceIds: readonly string[], days: number) { return volunteerEventsImpl.readVolunteerUsage(this, sourceIds, days); }
deleteVolunteerEventsOlderThan(ttlDays: number) { return volunteerEventsImpl.deleteVolunteerEventsOlderThan(this, ttlDays); }
listStaleSyncSourceIds() { return sourcesImpl.listStaleSyncSourceIds(unscopedExecutor(refuseAborted(this.engineSql), 'sources: the advisor read it unscoped through executeRaw')); }
readSoleSourceId() { return this.engineSqlRead(exec => sourcesImpl.readSoleSourceId(unscopedExecutor(exec, 'sources: the corpus source check read it unscoped through executeRaw'))); }
lockAllSourceRows(mode: 'update' | 'share') { return sourcesImpl.lockAllSourceRows(refuseAborted(this.autocommitSql), mode); }
readSourceChunkerVersion(sourceId: string) { return sourcesImpl.readSourceChunkerVersion(unscopedExecutor(refuseAborted(this.engineSql), 'sources: sync preflight read it unscoped through executeRaw'), sourceId); }
setSourceChunkerVersion(sourceId: string, version: string) { return sourcesImpl.setSourceChunkerVersion(refuseAborted(this.autocommitSql), sourceId, version); }
writeSourceUpstreamObservation(sourceId: string, observed: sourcesImpl.SourceUpstreamObservation) { return sourcesImpl.writeSourceUpstreamObservation(refuseAborted(this.autocommitSql), sourceId, observed); }
hasOAuthBoundSourceColumn() { return graduationDrainImpl.hasOAuthBoundSourceColumn(this.executeRaw.bind(this)); }
listDanglingOAuthClients() { return graduationDrainImpl.listDanglingOAuthClients(this.executeRaw.bind(this)); }
listLinkPageMetadata(sourceId?: string) { return cliReadsImpl.listLinkPageMetadata(this.cliReads, sourceId); }
listLinkPageMetadataForSlugs(sourceId: string, slugs: readonly string[]) { return cliReadsImpl.listLinkPageMetadataForSlugs(this.cliReads, sourceId, slugs); }
listAttendedOriginSlugs(sourceId: string, slugs?: readonly string[]) { return cliReadsImpl.listAttendedOriginSlugs(this.cliReads, sourceId, slugs); }
linkRelationshipKeysForPages(pageIds: readonly number[]) { return linkTemporalImpl.linkRelationshipKeysForPages(unscopedExecutor(refuseAborted(this.autocommitSql), 'link temporal: master engine.executeRaw, unscoped'), pageIds); }
staleLinkRelationshipKeys(limit: number) { return this.preparationRead(exec => linkTemporalImpl.staleLinkRelationshipKeys(unscopedExecutor(exec, 'link temporal: master engine.executeRaw, unscoped'), limit)); }
removeManualLinkTransitions(rel: { from: string; to: string; linkType?: string; sourceId: string; databaseOnly?: boolean }) { return linkTemporalImpl.removeManualLinkTransitions(unscopedExecutor(refuseAborted(this.autocommitSql), 'link temporal: master engine.executeRaw, unscoped'), rel); }
edgeValidityCounts(opts: { sourceIds?: readonly string[]; staleLimit: number }) { return linkTemporalImpl.edgeValidityCounts(unscopedExecutor(refuseAborted(this.autocommitSql), 'link temporal: master engine.executeRaw, unscoped'), opts); }
listPageStatusByRef(refs: ReadonlyArray<{ source_id: string; slug: string }>, scope: { excludePrivate: boolean; includeQuarantined?: boolean }) { return linkTemporalImpl.listPageStatusByRef(unscopedExecutor(refuseAborted(this.autocommitSql), 'link temporal: master engine.executeRaw, unscoped'), refs, scope); }
readPageReferenceDate(sourceId: string, slug: string) { return linkTemporalImpl.readPageReferenceDate(unscopedExecutor(refuseAborted(this.autocommitSql), 'link temporal: master engine.executeRaw, unscoped'), sourceId, slug); }
replaceSearchVectorTriggerFunction(target: 'pages' | 'chunks', lang: string) { return searchVectorImpl.replaceSearchVectorTriggerFunction(unscopedExecutor(refuseAborted(this.autocommitSql), 'link temporal: master engine.executeRaw, unscoped'), target, lang); }
backfillSearchVectors(target: 'pages' | 'chunks', opts: Pick<VectorBackfillOpts, 'lang' | 'checkpoint' | 'tick'>) { return target === 'pages' ? backfillPageVectors(this, opts) : backfillChunkVectors(this, opts); }
ensureFactsKeywordIndex(lang: string, notice?: (line: string) => void) { return ensureFactsFtsIndex(this, { lang, version: 0, notice }); }
logChatUsage(row: chatUsageImpl.ChatUsageLogRow) { return chatUsageImpl.logChatUsage(refuseAborted(this.autocommitSql), row); }
async countOffGridTakeWeights() { return takesReads.countOffGridTakeWeights(this); }
async listTakeRowsForPage(pageId: number) { return takesReads.listTakeRowsForPage(this, pageId); }
async listHeldFenceTakeRows(spec: takesReads.HeldFenceTakeSpec) { return takesReads.listHeldFenceTakeRows(this, spec); }
async readTakeRowTrust(pageId: number, rowNum: number) { return takesReads.readTakeRowTrust(this, pageId, rowNum); }
async setTakeSupersededBy(pageId: number, rowNum: number, supersededBy: number | null) { return takesReads.setTakeSupersededBy(this, pageId, rowNum, supersededBy); }
listCatalogRelations() { return graduationCatalog.listCatalogRelations(this); }
readCatalogSchemaVersion() { return graduationCatalog.readCatalogSchemaVersion(this); }
listCatalogForeignKeys() { return graduationCatalog.listCatalogForeignKeys(this); }
async countZeroWeightWithTakes() { return takesReads.countZeroWeightWithTakes(this); }
readDoctorSources<V extends doctorSourcesImpl.DoctorSourceVariant>(variant: V, scope?: doctorSourcesImpl.DoctorSourceScope) { return doctorSourcesImpl.readDoctorSources(this.executeRaw.bind(this), variant, scope); }
recordHeldGenerationRow(key: generationsImpl.GenerationRowKey, row: generationsImpl.HeldGenerationRow) { return this.transaction(tx => generationsImpl.recordHeldGenerationRow(tx.executeRaw.bind(tx), key, row)); }
renameSource(sourceId: string, name: string) { return sourcesImpl.renameSource(refuseAborted(this.autocommitSql), sourceId, name); }
advanceSourceCommit(sourceId: string, commit: string, newestContentAt?: string | null) { return sourcesImpl.advanceSourceCommit(refuseAborted(this.autocommitSql), sourceId, commit, newestContentAt); }
writeLinkRelationshipState(write: RelationshipStateWrite) { return this.transaction(tx => linkTemporalImpl.writeLinkRelationshipState({ executeRaw: tx.executeRaw.bind(tx) }, write)); }
writeManualLinkTransitions(rel: linkTemporalImpl.ManualLinkRelationship, rows: ReadonlyArray<{ kind: 'start' | 'end'; occurred_on: string }>) { return linkTemporalImpl.writeManualLinkTransitions(unscopedExecutor(refuseAborted(this.autocommitSql), 'link temporal: inherited executor'), rel, rows); }
}
export interface Part6aPostgresMembers extends BrainEngine {}
