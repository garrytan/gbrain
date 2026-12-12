/** Part 8 (8.7 shared skills and group publish): the BrainEngine members this area adds (engine-sql/shared-skill-members.ts). */
import type * as SharedSkillMembersSql from '../engine-sql/shared-skill-members.ts';

export interface Part887Members {
  /** The live shared-skill heads of live sources that match the query, in key order, at most `limit` rows. */
  listSharedSkillCatalogHeads(query: SharedSkillMembersSql.SharedSkillHeadQuery): Promise<SharedSkillMembersSql.SharedSkillHeadRow[]>;
  /** The live sources in both id lists (null matches all), by id, at most 65 rows. */
  listSharedSkillEnrollableSources(allowed: string[] | null, sourceIds: string[] | null): Promise<Array<{ id: string; incarnation: string }>>;
  /** The persistent brain id locked `FOR UPDATE`, or undefined without the row. */
  lockSharedSkillBrainId(): Promise<string | undefined>;
  /** One shared-skill member locked `FOR UPDATE`, or undefined; by installation id it matches only under its own principal. */
  readSharedSkillMember(by: SharedSkillMembersSql.SharedSkillMemberLookup): Promise<SharedSkillMembersSql.SharedSkillMemberRow | undefined>;
  /** The number of shared-skill members, active or not. */
  countSharedSkillMembers(): Promise<number>;
  /** The members following source `sourceId`, by adapter then installation id, with their approved incarnation and acknowledged stage (shared-skills/migration-members.ts). */
  listSharedMemberMigrationRows(sourceId: string): Promise<SharedSkillMembersSql.SharedMemberMigrationRow[]>;
  /** Inserts a shared-skill member or re-activates the one with its installation id at the next epoch. */
  enrollSharedSkillMember(spec: SharedSkillMembersSql.SharedSkillMemberEnroll): Promise<void>;
  /** Sets an active member's narrowed follow policy and epoch, and resets its sequences and views. */
  rebindSharedSkillMember(installationId: string, followPolicy: unknown, epoch: number): Promise<void>;
  /** Marks a shared-skill member inactive. */
  leaveSharedSkillMember(installationId: string): Promise<void>;
  /** Issues a delivery batch for a member: prune, reuse or insert, retention trim and the seen mark, in order. */
  issueSharedSkillDeliveryBatch(spec: SharedSkillMembersSql.SharedSkillBatchIssue): Promise<SharedSkillMembersSql.SharedSkillBatchIssued>;
  /** A member's batch under this epoch issued within 24 hours, locked `FOR UPDATE`, or undefined. */
  readSharedSkillDeliveryBatch(token: string, installationId: string, epoch: number): Promise<SharedSkillMembersSql.SharedSkillBatchRow | undefined>;
  /** Records a batch's acknowledgment evidence and, with `advance`, the member's acknowledged sequence and view. */
  acknowledgeSharedSkillDeliveryBatch(spec: SharedSkillMembersSql.SharedSkillBatchAcknowledge): Promise<void>;
}
