
import type * as SharedSkillMembersSql from '../engine-sql/shared-skill-members.ts';
import type { StoredSkillRevision } from '../shared-skills/model.ts';
import type * as TrustWithdrawalsSql from '../engine-sql/trust-withdrawals.ts';
import type * as TrustWriteGateSql from '../engine-sql/trust-write-gate.ts';
import type * as SourceArchiveSql from '../engine-sql/source-archive.ts';

export interface GovernanceMembers {
  // Shared-skill membership (engine-sql/shared-skill-members.ts): the rows join_brain, sync_brain_skills, leave_brain and the catalog read.
  /** The brain id, the catalog token secret and the serving epoch, or undefined without the brain or shared-skill state row. */
  readSharedSkillCatalogIdentity(): Promise<SharedSkillMembersSql.SharedSkillCatalogIdentity | undefined>;
  /** The live shared-skill heads of live sources that match the query, in key order, at most `limit` rows. */
  listSharedSkillCatalogHeads(query: SharedSkillMembersSql.SharedSkillHeadQuery): Promise<SharedSkillMembersSql.SharedSkillHeadRow[]>;
  /** A source incarnation's sealed skill pack (id, revision, manifest, manifest hash), or undefined. */
  readSharedSkillPackRow(sourceId: string, incarnation: string): Promise<SharedSkillMembersSql.SharedSkillPackRow | undefined>;
  /** A source incarnation's stored publication policy and epoch, or undefined; `lock` reads it `FOR SHARE`. */
  readSharedSkillPolicyRow(sourceId: string, incarnation: string, lock: boolean): Promise<{ epoch: string; policy: unknown } | undefined>;
  /** Upserts a source incarnation's publication policy under a new epoch and appends its audit row. */
  writeSharedSkillPolicy(write: SharedSkillMembersSql.SharedSkillPolicyWrite): Promise<void>;
  /** Inserts a published revision and moves its head; the SQL engines' publication guard refuses it outside a coordinated write. */
  writeSharedSkillRevision(write: SharedSkillMembersSql.SharedSkillRevisionWrite): Promise<void>;
  /** One stored shared-skill revision that is not deleted, or undefined. */
  readSharedSkillRevision(key: SharedSkillMembersSql.SharedSkillRevisionKey): Promise<StoredSkillRevision | undefined>;
  /** The live sources in both id lists (null matches all), by id, at most 65 rows. */
  listSharedSkillFollowSources(allowed: string[] | null, sourceIds: string[] | null): Promise<Array<{ id: string; incarnation: string }>>;
  /** The persistent brain id locked `FOR UPDATE`, or undefined without the row. */
  lockSharedSkillBrainId(): Promise<string | undefined>;
  /** One shared-skill member locked `FOR UPDATE`, or undefined; by installation id it matches only under its own principal. */
  readSharedSkillMember(by: SharedSkillMembersSql.SharedSkillMemberLookup): Promise<SharedSkillMembersSql.SharedSkillMemberRow | undefined>;
  /** The number of shared-skill members, active or not. */
  countSharedSkillMembers(): Promise<number>;
  /** The members following source `sourceId`, by byte order of adapter, with their approved incarnation and acknowledged stage (shared-skills/migration-members.ts). */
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
  /** Records a withdrawal of `claim` (by its fingerprint) for `subject`, at `withdrawnAt` (an ISO time) or now; false when that withdrawal was already recorded. */
  insertFactWithdrawal(sourceId: string, visibility: string, claim: string, subject: string, withdrawnAt: string | null): Promise<boolean>;
  /** Whether a purge tombstone of the source at `visibility` names the fingerprint of `claim` for subject '*' or `entitySlug`. */
  isFactPurged(sourceId: string, visibility: string, claim: string, entitySlug: string | null): Promise<boolean>;
  /** Whether the source has any fact purge tombstone (`facts`) and any take purge tombstone (`takes`). */
  readSourcePurgeFlags(sourceId: string): Promise<{ facts: boolean; takes: boolean }>;
  /** The row numbers of `takes` whose claim fingerprint a take purge tombstone of the source names, under subject '*' or `subject` (any subject when null), each once. No set order. Reads take_purges. */
  listPurgedTakeRows(sourceId: string, takes: readonly TrustWithdrawalsSql.TakeClaimRow[], subject: string | null): Promise<number[]>;

  // Source archive (engine-sql/source-archive.ts): the soft delete, restore, archive list, purge candidates, impact
  // counts and source-holding OAuth clients of destructive-guard.ts, which still picks the managed path and shapes results,
  // and the unmanaged source delete of source-delete.ts.
  /** Archives the active source now, expiring `ttlHours` later, with `config.federated` false; null when missing or already archived. */
  archiveSource(sourceId: string, ttlHours: number): Promise<SourceArchiveSql.ArchivedSourceRow | null>;
  /** Un-archives the archived source, clears both archive times and sets `config.federated`; whether one was restored. */
  restoreArchivedSource(sourceId: string, federated: boolean): Promise<boolean>;
  /** Every archived source with its page count (soft-deleted pages included), newest archive first. */
  listArchivedSourceRows(): Promise<SourceArchiveSql.ArchivedSourceListRow[]>;
  /** The archives past their recovery window (both times real, expiry passed), by id. */
  listExpiredArchivedSources(): Promise<SourceArchiveSql.ExpiredArchivedSourceRow[]>;
  /** The archives whose times are missing or at or before 1970-01-02, by id. */
  listUnverifiedArchivedSourceIds(): Promise<string[]>;
  /** The OAuth clients that name the source, revoked ones included, by client id. */
  listSourceOAuthClients(sourceId: string): Promise<SourceArchiveSql.SourceOAuthClientRow[]>;

  // Trust: the write gate's receipts and holds (engine-sql/trust-write-gate.ts). Writers call these inside their
  // publication transaction, so a rolled-back write leaves no receipt or hold.
  /** Record a flag or quarantine receipt; the same target, content hash and detector version refreshes it. Returns its id. */
  upsertWriteGateReceipt(input: TrustWriteGateSql.WriteGateReceiptInput): Promise<number>;
  /** Record a receipt on the live page (sourceId, slug); null when no live page has that slug. */
  upsertPageWriteGateReceipt(sourceId: string, slug: string, receipt: TrustWriteGateSql.WriteGateReceiptFields): Promise<number | null>;
  /** Remove the live or deleted page's receipts whose content hash is not `contentHash` (null keeps none). */
  deleteStalePageWriteGateReceipts(sourceId: string, slug: string, contentHash: string | null): Promise<void>;
  /** One row's receipts, newest `last_seen_at` first (ties: higher id first), at most `limit`. */
  listWriteGateReceiptsFor(targetTable: string, targetId: string, limit: number): Promise<TrustWriteGateSql.WriteGateReceiptRow[]>;
  /** Delete receipts not seen for `olderThanDays` days, except those of a hold still held. Returns how many. */
  deleteStaleWriteGateReceipts(olderThanDays: number): Promise<number>;
  /** Hold a quarantined fact or take; the same source, slug, fingerprint and detector version re-opens the hold. Returns its id. */
  upsertWriteGateHold(input: TrustWriteGateSql.WriteGateHoldRowInput): Promise<number>;
  /** Holds, highest id first. */
  listWriteGateHoldRows(opts: TrustWriteGateSql.WriteGateHoldListOpts): Promise<TrustWriteGateSql.WriteGateHoldRow[]>;
  /** One hold by id, any status. */
  getWriteGateHoldRow(id: number): Promise<TrustWriteGateSql.WriteGateHoldRow | null>;
  /** Mark a held row released or dropped; false when it does not exist or was already decided. */
  decideWriteGateHold(id: number, status: 'released' | 'dropped', decidedBy: string): Promise<boolean>;
}
