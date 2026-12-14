/**
 * Part 7b (7.6 write journal and its prerequisites): the SQL members installed on both SQL engines (engine-sql/part7b-facades.ts).
 * Each member runs the statement its caller ran on master, through the engine's executor.
 */
import type { SqlExecutor } from './executor.ts';
import { refuseAborted } from './abort-aware.ts';
import * as journal from './part7b-76.ts';
import type { HorizonBasis, PredictionQuery } from '../engine-members/part7b-76.ts';

export class Part7b76SqlMembers {
  declare private readonly engineSql: SqlExecutor;
  /** Postgres only: engineSql whose statement a read-only session default refused (25006) runs once more in BEGIN READ WRITE, as executeRaw's did (#7183). */
  declare private readonly autocommitSql?: SqlExecutor;
  protected get _part7bSql() { return refuseAborted(this.autocommitSql ?? this.engineSql); }
  readTakeClaim(takeId: number) { return journal.readTakeClaim(this._part7bSql, takeId); }
  upsertTakeHorizon(h: { takeId: number; claimSha256: string; horizonDate: string; basis: HorizonBasis }) { return journal.upsertTakeHorizon(this._part7bSql, h); }
  deleteTakeHorizon(takeId: number) { return journal.deleteTakeHorizon(this._part7bSql, takeId); }
  listTakeHorizons(takeIds: readonly number[] | null) { return journal.listTakeHorizons(this._part7bSql, takeIds); }
  listHorizonScanRows(sourceId: string | null) { return journal.listHorizonScanRows(this._part7bSql, sourceId); }
  readForecastPredictions(q: PredictionQuery) { return journal.readForecastPredictions(this._part7bSql, q); }
  readPredictionLedgerEvents(sourceIds: readonly string[], slugs: readonly string[]) { return journal.readPredictionLedgerEvents(this._part7bSql, sourceIds, slugs); }
  readLatestTakeGrades(takeIds: readonly number[]) { return journal.readLatestTakeGrades(this._part7bSql, takeIds); }
  readDreamDeferralReceipt(receiptId: string) { return journal.readDreamDeferralReceipt(this._part7bSql, receiptId); }
  listLaterPersistenceRequests(sourceId: string, incarnation: string, slug: string, sequence: number | string) { return journal.listLaterPersistenceRequests(this._part7bSql, sourceId, incarnation, slug, sequence); }
  listCommittedOutputRequests(requestIds: string[], sourceId: string, incarnation: string) { return journal.listCommittedOutputRequests(this._part7bSql, requestIds, sourceId, incarnation); }
}
