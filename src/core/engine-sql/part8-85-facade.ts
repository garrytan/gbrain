/**
 * Part 8 (8.5): the SQL members installed on both SQL engines (engine-sql/part8-facades.ts). Each member runs the
 * statement its caller ran on master, through the engine's executor, in the caller's transaction.
 */
import type { SqlExecutor } from './executor.ts';
import { refuseAborted } from './abort-aware.ts';
import { unscopedExecutor } from './brands.ts';
import * as beliefLedger from './belief-ledger.ts';

export class Part885SqlMembers {
  declare private readonly engineSql: SqlExecutor;
  /** Postgres only: engineSql whose statement a read-only session default refused (25006) runs once more in BEGIN READ WRITE, as executeRaw's did (#7183). */
  declare private readonly autocommitSql?: SqlExecutor;
  private get _part885Sql() { return refuseAborted(this.autocommitSql ?? this.engineSql); }
  countBeliefBaselineSlugs(sourceId: string, runId: string) { return beliefLedger.countBeliefBaselineSlugs(unscopedExecutor(this._part885Sql, 'belief: the ledger activation ran this read through executeRaw unscoped'), sourceId, runId); }
  hasBeliefBaseline(sourceId: string, slug: string, runId: string) { return beliefLedger.hasBeliefBaseline(unscopedExecutor(this._part885Sql, 'belief: the ledger activation ran this read through executeRaw unscoped'), sourceId, slug, runId); }
  insertBeliefRedaction(row: beliefLedger.BeliefRedactionInsert) { return beliefLedger.insertBeliefRedaction(this._part885Sql, row); }
  listBeliefBaselinePending(sourceId: string, runId: string, after: string, skip: readonly string[], limit: number) { return beliefLedger.listBeliefBaselinePending(unscopedExecutor(this._part885Sql, 'belief: the ledger activation ran this read through executeRaw unscoped'), sourceId, runId, after, skip, limit); }
  listBeliefDriftCandidates(sourceId: string, incarnation: string) { return beliefLedger.listBeliefDriftCandidates(unscopedExecutor(this._part885Sql, 'belief: the ledger activation ran this read through executeRaw unscoped'), sourceId, incarnation); }
  mintBeliefLifetime(mint: beliefLedger.BeliefLifetimeMint) { return beliefLedger.mintBeliefLifetime(this._part885Sql, mint); }
  readLatestBeliefCoverage(sourceId: string) { return beliefLedger.readLatestBeliefCoverage(unscopedExecutor(this._part885Sql, 'belief: the ledger activation ran this read through executeRaw unscoped'), sourceId); }
  readMovedBeliefLifetimes(pageIds: readonly number[]) { return beliefLedger.readMovedBeliefLifetimes(unscopedExecutor(this._part885Sql, 'belief: the ledger write path ran this read through executeRaw unscoped'), pageIds); }
  readNewestBeliefEvent(sourceId: string, incarnation: string, slug: string) { return beliefLedger.readNewestBeliefEvent(unscopedExecutor(this._part885Sql, 'belief: the ledger activation ran this read through executeRaw unscoped'), sourceId, incarnation, slug); }
  releaseBeliefRedactions(ids: readonly number[], publicationId: string, releasedHash: string) { return beliefLedger.releaseBeliefRedactions(this._part885Sql, ids, publicationId, releasedHash); }
  renameBeliefLifetime(lifetime: string, slug: string, pageId: number) { return beliefLedger.renameBeliefLifetime(this._part885Sql, lifetime, slug, pageId); }
}
