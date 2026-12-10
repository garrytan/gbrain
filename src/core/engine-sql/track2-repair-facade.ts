/** SQL-engine facade for the master-derived Track 2 purge and repair members. */
import type { BrainEngine } from '../engine.ts';
import { refuseAborted } from './abort-aware.ts';
import type { SqlExecutor } from './executor.ts';
import * as sql from './track2-repair.ts';
import type { RepairTrack2Members } from '../engine-members/track2-repair.ts';

export class Track2RepairSqlFacade implements RepairTrack2Members {
  declare private readonly engineSql: SqlExecutor;
  replayPagePurges(row: Parameters<RepairTrack2Members['replayPagePurges']>[0]) { return sql.replayPagePurges(refuseAborted(this.engineSql), row); }
  restoreArchivedSource(sourceId: string, federated: boolean) { return sql.restoreArchivedSource(refuseAborted(this.engineSql), sourceId, federated); }
  writeReasonPurgeTombstones(sourceId: string, pairs: Parameters<RepairTrack2Members['writeReasonPurgeTombstones']>[1]) { return sql.writeReasonPurgeTombstones(refuseAborted(this.engineSql), sourceId, pairs); }
  expireCapturedFacts(args: Parameters<RepairTrack2Members['expireCapturedFacts']>[0]) { return sql.expireCapturedFacts(refuseAborted(this.engineSql), args); }
  insertImpactLogRow(row: Parameters<RepairTrack2Members['insertImpactLogRow']>[0]) { return sql.insertImpactLogRow(refuseAborted(this.engineSql), row); }
  reattributeSessionFacts(args: Parameters<RepairTrack2Members['reattributeSessionFacts']>[0]) { return sql.reattributeSessionFacts(refuseAborted(this.engineSql), args); }
  rehomeEntityFacts(args: Parameters<RepairTrack2Members['rehomeEntityFacts']>[0]) { return sql.rehomeEntityFacts(refuseAborted(this.engineSql), args); }
  replaceOpCheckpointAtVersion(op: string, fingerprint: string, completedKeys: readonly unknown[], expected: number) { return sql.replaceOpCheckpointAtVersion(refuseAborted(this.engineSql), op, fingerprint, completedKeys, expected); }
  restoreOntologyFact(row: Parameters<RepairTrack2Members['restoreOntologyFact']>[0]) { return sql.restoreOntologyFact(refuseAborted(this.engineSql), row); }
  retireSessionTakes(args: Parameters<RepairTrack2Members['retireSessionTakes']>[0]) { return sql.retireSessionTakes(refuseAborted(this.engineSql), args); }
  deriveAccessReaders(pageId: number) { return sql.deriveAccessReaders(refuseAborted(this.engineSql), pageId); }
  rewriteTimelineRow(row: Parameters<RepairTrack2Members['rewriteTimelineRow']>[0]) { return sql.rewriteTimelineRow(refuseAborted(this.engineSql), row); }
}

/** Kept only for receiver typing while the integration owner installs the descriptors. */
export interface Track2RepairSqlFacade extends BrainEngine {}
