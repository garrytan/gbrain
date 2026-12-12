/**
 * Part 5/6 members the 8.3 callers call, carried from the part 5/6 donor (engine-sql/part8-facades.ts installs them on
 * both SQL engines). Each member runs the statement its caller ran on master, through the engine's executor.
 */
import type { SqlExecutor } from './executor.ts';
import { refuseAborted } from './abort-aware.ts';
import { unscopedExecutor } from './brands.ts';
import { readDeadline, readDeadlineSignal } from '../read-deadline.ts';
import type { EngineRawRead } from './cli-reads-ops.ts';
import type { TimedRawRead } from './entity-reads.ts';
import * as aliasOrphans from './alias-orphans.ts';
import * as chunkReads from './chunk-reads.ts';
import * as doctorPages from './doctor-pages.ts';
import * as doctorSearch from './doctor-search.ts';
import * as entityIdentities from './entity-identities.ts';
import * as entityReads from './entity-reads.ts';
import * as factsCycle from './facts-cycle.ts';
import * as filesOps from './files-ops.ts';
import * as linkReads from './link-reads.ts';
import * as listReads from './list-reads.ts';
import * as meetingPages from './meeting-pages.ts';
import * as opCheckpoint from './op-checkpoint.ts';
import * as openTwins from './open-twins.ts';
import * as segmentedWrites from './segmented-writes.ts';
import type { EntityTypeFilter } from '../schema-pack/entity-types.ts';
import type * as OpenTwinsSql from './open-twins.ts';

export class Part56Carried83SqlMembers {
  declare private readonly engineSql: SqlExecutor;
  /** Postgres only: engineSql whose statement a read-only session default refused (25006) runs once more in BEGIN READ WRITE, as executeRaw's did (#7183). */
  declare private readonly autocommitSql?: SqlExecutor;
  private get _part56c83Sql() { return refuseAborted(this.autocommitSql ?? this.engineSql); }
  /** Postgres only (postgres-engine.ts): the deadline-bounded read; PGLite has none. */
  declare private readonly preparationRead?: <U>(fn: (exec: SqlExecutor) => Promise<U>) => Promise<U>;
  /** True on a page transaction's engine view (engine-key.ts), whose reads stay on the transaction. */
  declare private readonly _pageTransaction?: unknown;
  /** The engine itself: its `executeRaw` carries the `timeoutMs` bound the doctor-deadline reads pass (the facade is installed on the engine's prototype). */
  private get _part56c83Timed(): TimedRawRead { return this as unknown as TimedRawRead; }
  private get _part56c83Raw(): EngineRawRead { const exec = this._part56c83Sql; return ((sql: string, params?: unknown[]) => exec.executeRaw(sql, params)) as EngineRawRead; }
  countDatedMeetingPages() { return linkReads.countDatedMeetingPages(unscopedExecutor(this._part56c83Sql, 'link reads: master engine.executeRaw, unscoped')); }
  countEntityPages(filter: EntityTypeFilter, opts?: { sourceId?: string; excludeQuarantined?: boolean }) { return linkReads.countEntityPages(unscopedExecutor(this._part56c83Sql, 'link reads: master engine.executeRaw, unscoped'), filter, opts); }
  entityFeatureCoverage(filter: EntityTypeFilter, feature: 'links' | 'timeline', opts?: { samplePercent?: number }) { return linkReads.entityFeatureCoverage(unscopedExecutor(this._part56c83Sql, 'link reads: master engine.executeRaw, unscoped'), filter, feature, opts); }
  listAliasTargets(sourceIds: readonly string[] | null) { return aliasOrphans.listAliasTargets(unscopedExecutor(this._part56c83Sql, 'alias targets: master engine.executeRaw, unscoped'), sourceIds); }
  listEmailAliasPages(aliasNorm: string, sourceId: string) { return listReads.listEmailAliasPages(this._part56c83Raw, aliasNorm, sourceId); }
  listFactsForPage(sourceId: string, slug: string) { return factsCycle.listFactsForPage(this._part56c83Raw, sourceId, slug); }
  listFileRowsForVerify() { return filesOps.listFileRowsForVerify(this._part56c83Raw); }
  listOpenTwinRows(pages: ReadonlyArray<{ source_id: string; slug: string }>, outside: readonly OpenTwinsSql.OpenTwinReader[]) { return openTwins.listOpenTwinRows(this._part56c83Raw, pages, outside); }
  listPageTypePairs() { return doctorSearch.listPageTypePairs(this._part56c83Raw); }
  listQualifiedSymbolNames(sourceId: string, symbol: string, opts: { match: 'exact' | 'contains'; limit: number }) { return chunkReads.listQualifiedSymbolNames(unscopedExecutor(this._part56c83Sql, 'chunk reads: master engine.executeRaw, unscoped'), sourceId, symbol, opts); }
  listSupportedChunkIds(chunkIds: readonly number[], languages: readonly string[]) { return chunkReads.listSupportedChunkIds(unscopedExecutor(this._part56c83Sql, 'chunk reads: master engine.executeRaw, unscoped'), chunkIds, languages); }
  listSymbolLanguages(sourceId: string, qualified: string) { return chunkReads.listSymbolLanguages(unscopedExecutor(this._part56c83Sql, 'chunk reads: master engine.executeRaw, unscoped'), sourceId, qualified); }
  probeSlugSources(slugs: readonly string[], sourceId: string) { return doctorPages.probeSlugSources(this._part56c83Raw, slugs, sourceId); }
  readCanonicalTwin(sourceId: string, slug: string) { return entityIdentities.readCanonicalTwin(unscopedExecutor(this._part56c83Sql, 'entity identities: master engine.executeRaw, unscoped'), sourceId, slug); }
  readImageSealProbe(sourceId: string, slug: string) { return entityReads.readImageSealProbe(this._part56c83Timed, sourceId, slug); }
  readMeetingPage(sourceId: string, meetingId: string) { return meetingPages.readMeetingPage(this._part56c83Sql, sourceId, meetingId); }
  readPageIdInSource(slug: string, sourceId: string) { return filesOps.readPageIdInSource(this._part56c83Raw, slug, sourceId); }
  /** A segmented import's preparation read: on Postgres, under the preparer's read deadline it ends there, as master's bounded executeRaw did. */
  readRetiredChunkVectors(pageId: number, occurrences: readonly number[], column: string) {
    const run = (exec: SqlExecutor) => segmentedWrites.readRetiredChunkVectors(exec, pageId, occurrences, column);
    return this.preparationRead && !this._pageTransaction && (readDeadline() !== undefined || readDeadlineSignal())
      ? this.preparationRead(exec => run(refuseAborted(exec))) : run(this._part56c83Sql);
  }
  readTextMentionPages(sourceIds: readonly string[], slugs: readonly string[]) { return entityReads.readTextMentionPages(this._part56c83Timed, sourceIds, slugs); }
  writeOpCheckpointRecord(op: string, fingerprint: string, completedKeys: readonly unknown[] | null) { return opCheckpoint.writeOpCheckpointRecord(this._part56c83Sql, op, fingerprint, completedKeys); }
}
