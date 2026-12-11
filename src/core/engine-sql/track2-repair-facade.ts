/** SQL-engine facade for the master-derived Track 2 purge and repair members. */
import type { BrainEngine } from '../engine.ts';
import { refuseAborted } from './abort-aware.ts';
import type { SqlExecutor } from './executor.ts';
import * as sql from './track2-repair.ts';
import type { RepairTrack2Members } from '../engine-members/track2-repair.ts';

/** The executor every member writes through: Postgres's read-only retry (`autocommitSql`) when the engine has one. */
const repairSql = (engine: { autocommitSql?: SqlExecutor; engineSql: SqlExecutor }): SqlExecutor =>
  refuseAborted(engine.autocommitSql ?? engine.engineSql);

export class Track2RepairSqlFacade implements RepairTrack2Members {
  declare private readonly engineSql: SqlExecutor;
  /** Postgres only: engineSql whose statement a read-only session default refused (25006) runs once more in BEGIN READ WRITE, as executeRaw's did (#7183). */
  declare private readonly autocommitSql?: SqlExecutor;
  replayPagePurges(row: Parameters<RepairTrack2Members['replayPagePurges']>[0]) { return sql.replayPagePurges(repairSql(this as never), row); }
  restoreArchivedSource(sourceId: string, federated: boolean) { return sql.restoreArchivedSource(repairSql(this as never), sourceId, federated); }
  writeReasonPurgeTombstones(sourceId: string, pairs: Parameters<RepairTrack2Members['writeReasonPurgeTombstones']>[1]) { return sql.writeReasonPurgeTombstones(repairSql(this as never), sourceId, pairs); }
  expireCapturedFacts(args: Parameters<RepairTrack2Members['expireCapturedFacts']>[0]) { return sql.expireCapturedFacts(repairSql(this as never), args); }
  insertImpactLogRow(row: Parameters<RepairTrack2Members['insertImpactLogRow']>[0]) { return sql.insertImpactLogRow(repairSql(this as never), row); }
  reattributeSessionFacts(args: Parameters<RepairTrack2Members['reattributeSessionFacts']>[0]) { return sql.reattributeSessionFacts(repairSql(this as never), args); }
  rehomeEntityFacts(args: Parameters<RepairTrack2Members['rehomeEntityFacts']>[0]) { return sql.rehomeEntityFacts(repairSql(this as never), args); }
  replaceOpCheckpointAtVersion(op: string, fingerprint: string, completedKeys: readonly unknown[], expected: number) { return sql.replaceOpCheckpointAtVersion(repairSql(this as never), op, fingerprint, completedKeys, expected); }
  restoreOntologyFact(row: Parameters<RepairTrack2Members['restoreOntologyFact']>[0]) { return sql.restoreOntologyFact(repairSql(this as never), row); }
  retireSessionTakes(args: Parameters<RepairTrack2Members['retireSessionTakes']>[0]) { return sql.retireSessionTakes(repairSql(this as never), args); }
  deriveAccessReaders(pageId: number) { return sql.deriveAccessReaders(repairSql(this as never), pageId); }
  rewriteTimelineRow(row: Parameters<RepairTrack2Members['rewriteTimelineRow']>[0]) { return sql.rewriteTimelineRow(repairSql(this as never), row); }
}

/** Kept only for receiver typing while the integration owner installs the descriptors. */
export interface Track2RepairSqlFacade extends BrainEngine {}
