/**
 * Part 8 (8.7): the shared-skill membership and catalog members installed on both SQL engines (engine-sql/part8-facades.ts).
 * Each member runs the statement its caller ran on master, through the engine's executor, in the caller's transaction.
 */
import type { SqlExecutor } from './executor.ts';
import { refuseAborted } from './abort-aware.ts';
import * as sharedSkillMembers from './shared-skill-members.ts';

export class Part887SqlMembers {
  declare private readonly engineSql: SqlExecutor;
  /** Postgres only: engineSql whose statement a read-only session default refused (25006) runs once more in BEGIN READ WRITE, as executeRaw's did (#7183). */
  declare private readonly autocommitSql?: SqlExecutor;
  private get _part887Sql() { return refuseAborted(this.autocommitSql ?? this.engineSql); }
  acknowledgeSharedSkillDeliveryBatch(spec: sharedSkillMembers.SharedSkillBatchAcknowledge) { return sharedSkillMembers.acknowledgeSharedSkillDeliveryBatch(this._part887Sql, spec); }
  countSharedSkillMembers() { return sharedSkillMembers.countSharedSkillMembers(this._part887Sql); }
  enrollSharedSkillMember(spec: sharedSkillMembers.SharedSkillMemberEnroll) { return sharedSkillMembers.enrollSharedSkillMember(this._part887Sql, spec); }
  issueSharedSkillDeliveryBatch(spec: sharedSkillMembers.SharedSkillBatchIssue) { return sharedSkillMembers.issueSharedSkillDeliveryBatch(this._part887Sql, spec); }
  leaveSharedSkillMember(installationId: string) { return sharedSkillMembers.leaveSharedSkillMember(this._part887Sql, installationId); }
  listSharedMemberMigrationRows(sourceId: string) { return sharedSkillMembers.listSharedMemberMigrationRows(this._part887Sql, sourceId); }
  listSharedSkillCatalogHeads(query: sharedSkillMembers.SharedSkillHeadQuery) { return sharedSkillMembers.listSharedSkillCatalogHeads(this._part887Sql, query); }
  listSharedSkillEnrollableSources(allowed: string[] | null, sourceIds: string[] | null) { return sharedSkillMembers.listSharedSkillEnrollableSources(this._part887Sql, allowed, sourceIds); }
  lockSharedSkillBrainId() { return sharedSkillMembers.lockSharedSkillBrainId(this._part887Sql); }
  readSharedSkillDeliveryBatch(token: string, installationId: string, epoch: number) { return sharedSkillMembers.readSharedSkillDeliveryBatch(this._part887Sql, token, installationId, epoch); }
  readSharedSkillMember(by: sharedSkillMembers.SharedSkillMemberLookup) { return sharedSkillMembers.readSharedSkillMember(this._part887Sql, by); }
  rebindSharedSkillMember(installationId: string, followPolicy: unknown, epoch: number) { return sharedSkillMembers.rebindSharedSkillMember(this._part887Sql, installationId, followPolicy, epoch); }
}
