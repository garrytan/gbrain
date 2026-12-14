/**
 * Part 7b (7.4, group a2): the SQL members installed on both SQL engines (engine-sql/part7b-facades.ts).
 * Each member runs the statement its caller ran on master, through the engine's executor.
 */
import type { SqlExecutor } from './executor.ts';
import { refuseAborted } from './abort-aware.ts';
import { readDeadline, readDeadlineSignal } from '../read-deadline.ts';
import type { EngineRawRead } from './cli-reads-ops.ts';
import * as a2 from './part7b-74-a2.ts';
import * as repairApplies from './repair-applies.ts';
import * as doctorDerived from './doctor-derived.ts';

export class Part7b74A2SqlMembers {
  declare private readonly engineSql: SqlExecutor;
  /** Postgres only: engineSql whose statement a read-only session default refused (25006) runs once more in BEGIN READ WRITE, as executeRaw's did (#7183). */
  declare private readonly autocommitSql?: SqlExecutor;
  /** Postgres only (postgres-engine.ts): the deadline-bounded read; PGLite has none. */
  declare private readonly preparationRead?: <U>(fn: (exec: SqlExecutor) => Promise<U>) => Promise<U>;
  /** True on a page transaction's engine view (engine-key.ts), whose reads stay on the transaction. */
  declare private readonly _pageTransaction?: unknown;
  protected get _part7b74a2Sql() { return refuseAborted(this.autocommitSql ?? this.engineSql); }
  /**
   * master's `db.executeRaw` for these reads, still guarded for abort refusal. On Postgres, under a read deadline (a doctor check's
   * statement deadline), the read runs through `preparationRead` as master's deadline-bound executeRaw did, so the server ends it at the deadline.
   */
  private _part7b74a2Read<T>(read: (raw: EngineRawRead) => Promise<T>): Promise<T> {
    const run = (exec: SqlExecutor) => read((<R = Record<string, unknown>>(sql: string, params?: unknown[]) => exec.executeRaw<R>(sql, params)) as EngineRawRead);
    return this.preparationRead && !this._pageTransaction && (readDeadline() !== undefined || readDeadlineSignal())
      ? this.preparationRead(exec => run(refuseAborted(exec))) : run(this._part7b74a2Sql);
  }
  listDuplicateFactRows(sourceIds: string[], excludedSources: string[]) { return this._part7b74a2Read(raw => a2.listDuplicateFactRows(raw, sourceIds, excludedSources)); }
  listExtractorFactsForClassification(sourceIds: string[], slug: string | null) { return this._part7b74a2Read(raw => a2.listExtractorFactsForClassification(raw, sourceIds, slug)); }
  listFactsOnValidDay(sourceId: string, day: string) { return this._part7b74a2Read(raw => a2.listFactsOnValidDay(raw, sourceId, day)); }
  listUnwithdrawnFacts(sourceIds: string[], slug: string | null, fenceKind: string) { return this._part7b74a2Read(raw => a2.listUnwithdrawnFacts(raw, sourceIds, slug, fenceKind)); }
  listOntologyFactCandidates(sourceIds: string[]) { return this._part7b74a2Read(raw => doctorDerived.listOntologyFactCandidates(raw, sourceIds)); }
  readLivePageByPath(sourceId: string, path: string) { return this._part7b74a2Read(raw => a2.readLivePageByPath(raw, sourceId, path)); }
  hasDatabaseOnlyClaim(sourceId: string, entitySlug: string, fact: string) { return this._part7b74a2Read(raw => repairApplies.hasDatabaseOnlyClaim(raw, sourceId, entitySlug, fact)); }
  readSourceCloneRow(sourceId: string) { return this._part7b74a2Read(raw => repairApplies.readSourceCloneRow(raw, sourceId)); }
  listLiveDuplicateRows(sourceId: string, factIds: readonly number[], visibility: string, fingerprint: string) { return this._part7b74a2Read(raw => repairApplies.listLiveDuplicateRows(raw, sourceId, factIds, visibility, fingerprint)); }
  listCommittedRestorePages(sourceIds: readonly string[], slugs: readonly string[], hash: string, requestIds: readonly string[]) { return this._part7b74a2Read(raw => repairApplies.listCommittedRestorePages(raw, sourceIds, slugs, hash, requestIds)); }
  readFactRestorePage(sourceId: string, slug: string) { return this._part7b74a2Read(raw => a2.readFactRestorePage(raw, sourceId, slug)); }
}
