/**
 * Part 5/6 members the 8.5 callers call, carried from the part 5/6 donor (engine-sql/part8-facades.ts installs them on
 * both SQL engines). Each member runs the statement its caller ran on master, through the engine's executor.
 */
import type { SqlExecutor } from './executor.ts';
import { refuseAborted } from './abort-aware.ts';
import { unscopedExecutor } from './brands.ts';
import type { EngineRawRead } from './cli-reads-ops.ts';
import type { BrainEngine } from '../engine.ts';
import * as beliefLedger from './belief-ledger.ts';
import * as chunkReads from './chunk-reads.ts';
import * as cycleReads from './cycle-reads.ts';
import * as doctorFactsTrust from './doctor-facts-trust.ts';
import * as doctorPages from './doctor-pages.ts';
import * as factsTrust from './facts-trust.ts';
import * as trustProposals from './trust-proposals.ts';
import * as trustWithdrawals from './trust-withdrawals.ts';
import * as trustWriteGate from './trust-write-gate.ts';
import type { WithdrawalChunkKey } from './chunk-reads.ts';
import type { TrustTable } from '../trust/schema.ts';

export class Part56Carried85SqlMembers {
  declare private readonly engineSql: SqlExecutor;
  /** Postgres only: engineSql whose statement a read-only session default refused (25006) runs once more in BEGIN READ WRITE, as executeRaw's did (#7183). */
  declare private readonly autocommitSql?: SqlExecutor;
  private get _part56c85Sql() { return refuseAborted(this.autocommitSql ?? this.engineSql); }
  private get _part56c85Raw(): EngineRawRead { const exec = this._part56c85Sql; return ((sql: string, params?: unknown[]) => exec.executeRaw(sql, params)) as EngineRawRead; }
  /** The engine's `executeRaw`, for the carried SQL functions that take an engine; it runs on the engine's executor, in the caller's transaction. */
  private get _part56c85Engine(): Pick<BrainEngine, 'executeRaw'> { const exec = this._part56c85Sql; return { executeRaw: ((sql: string, params?: unknown[]) => exec.executeRaw(sql, params)) as BrainEngine['executeRaw'] }; }
  countClaimLiftedRows(table: doctorFactsTrust.ClaimLiftTable) { return doctorFactsTrust.countClaimLiftedRows(this._part56c85Raw, table); }
  countPageTrustTiers() { return doctorPages.countPageTrustTiers(this._part56c85Raw); }
  countRowTrustTiers(table: doctorFactsTrust.TrustTierTable) { return doctorFactsTrust.countRowTrustTiers(this._part56c85Raw, table); }
  deleteChunksForPages(pageIds: readonly number[]) { return chunkReads.deleteChunksForPages(this._part56c85Sql, pageIds); }
  deleteStalePageWriteGateReceipts(sourceId: string, slug: string, contentHash: string | null) { return trustWriteGate.deleteStalePageWriteGateReceipts(this._part56c85Sql, sourceId, slug, contentHash); }
  listFactWithdrawalDates(sourceId: string, claims: readonly trustWithdrawals.WithdrawalClaimRow[], subject: string | null) { return trustWithdrawals.listFactWithdrawalDates(unscopedExecutor(this._part56c85Sql, 'trust: the withdrawal ledger read ran through executeRaw unscoped'), sourceId, claims, subject); }
  listOrphanLifetimes(sourceId: string, limit: number, deep: boolean) { return cycleReads.listOrphanLifetimes(this._part56c85Raw, sourceId, limit, deep); }
  listTrustClaimTargets(mode: doctorFactsTrust.TrustClaimTargetMode, sourceIds?: readonly string[]) { return doctorFactsTrust.listTrustClaimTargets(this._part56c85Raw, mode, sourceIds); }
  listTrustColumns() { return doctorFactsTrust.listTrustColumns(this._part56c85Raw); }
  listWithdrawalChunks(sourceId: string, keys: WithdrawalChunkKey[], opts: { after: number; limit: number; subjects: string[] | null }) { return chunkReads.listWithdrawalChunks(unscopedExecutor(this._part56c85Sql, 'chunk reads: master engine.executeRaw, unscoped'), sourceId, keys, opts); }
  pendingTrustProposalsFor(table: TrustTable, id: number) { return trustProposals.pendingTrustProposalsFor(unscopedExecutor(this._part56c85Sql, 'trust: the trust proposal read ran through executeRaw unscoped'), table, id); }
  readBeliefCoverageEvents(sourceId: string) { return beliefLedger.readBeliefCoverageEvents(this._part56c85Sql, sourceId); }
  readFactForOwnerAction(id: number) { return factsTrust.readFactForOwnerAction(this._part56c85Raw, id); }
}
