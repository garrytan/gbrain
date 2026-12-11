/**
 * Part 7b (7.4, group a2): the SQL members installed on both SQL engines (engine-sql/part7b-facades.ts).
 * Each member runs the statement its caller ran on master, through the engine's executor.
 */
import type { SqlExecutor } from './executor.ts';
import { refuseAborted } from './abort-aware.ts';
import type { EngineRawRead } from './cli-reads-ops.ts';
import * as a2 from './part7b-74-a2.ts';
import * as repairApplies from './repair-applies.ts';
import * as doctorDerived from './doctor-derived.ts';

export class Part7b74A2SqlMembers {
  declare private readonly engineSql: SqlExecutor;
  /** Postgres only: engineSql whose statement a read-only session default refused (25006) runs once more in BEGIN READ WRITE, as executeRaw's did (#7183). */
  declare private readonly autocommitSql?: SqlExecutor;
  protected get _part7b74a2Sql() { return refuseAborted(this.autocommitSql ?? this.engineSql); }
  /** master's `db.executeRaw` for these reads, still guarded for abort refusal (a wrapper, so the generic `<R>` survives). */
  private get a2Raw(): EngineRawRead {
    const exec = this._part7b74a2Sql;
    return (<R = Record<string, unknown>>(sql: string, params?: unknown[]) => exec.executeRaw<R>(sql, params)) as EngineRawRead;
  }
  listDuplicateFactRows(sourceIds: string[], excludedSources: string[]) { return a2.listDuplicateFactRows(this.a2Raw, sourceIds, excludedSources); }
  listExtractorFactsForClassification(sourceIds: string[], slug: string | null) { return a2.listExtractorFactsForClassification(this.a2Raw, sourceIds, slug); }
  listFactsOnValidDay(sourceId: string, day: string) { return a2.listFactsOnValidDay(this.a2Raw, sourceId, day); }
  listUnwithdrawnFacts(sourceIds: string[], slug: string | null, fenceKind: string) { return a2.listUnwithdrawnFacts(this.a2Raw, sourceIds, slug, fenceKind); }
  listOntologyFactCandidates(sourceIds: string[]) { return doctorDerived.listOntologyFactCandidates(this.a2Raw, sourceIds); }
  readLivePageByPath(sourceId: string, path: string) { return a2.readLivePageByPath(this.a2Raw, sourceId, path); }
  hasDatabaseOnlyClaim(sourceId: string, entitySlug: string, fact: string) { return repairApplies.hasDatabaseOnlyClaim(this.a2Raw, sourceId, entitySlug, fact); }
  readSourceCloneRow(sourceId: string) { return repairApplies.readSourceCloneRow(this.a2Raw, sourceId); }
  listLiveDuplicateRows(sourceId: string, factIds: readonly number[], visibility: string, fingerprint: string) { return repairApplies.listLiveDuplicateRows(this.a2Raw, sourceId, factIds, visibility, fingerprint); }
  listCommittedRestorePages(sourceIds: readonly string[], slugs: readonly string[], hash: string, requestIds: readonly string[]) { return repairApplies.listCommittedRestorePages(this.a2Raw, sourceIds, slugs, hash, requestIds); }
  readFactRestorePage(sourceId: string, slug: string) { return a2.readFactRestorePage(this.a2Raw, sourceId, slug); }
}
