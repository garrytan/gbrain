import type * as SourceArchiveSql from '../engine-sql/source-archive.ts';

import type * as FenceAppendTrustSql from '../engine-sql/fence-append-trust.ts';
import type * as SourceAddSql from '../engine-sql/source-add.ts';
import type * as SyncAnchorSql from '../engine-sql/sync-anchor.ts';
import type * as TrustWithdrawalsSql from '../engine-sql/trust-withdrawals.ts';
import type * as TrustWriteGateSql from '../engine-sql/trust-write-gate.ts';

export interface GovernanceMembers {
  readSharedSkillCatalogIdentity(): Promise<import('../engine-sql/shared-catalog-identity.ts').SharedSkillCatalogIdentity | undefined>;
  listArchivedSourceRows(): Promise<SourceArchiveSql.ArchivedSourceListRow[]>;
  archiveSource(sourceId: string, ttlHours: number): Promise<SourceArchiveSql.ArchivedSourceRow | null>;
  moveFactWithdrawalSubject(sourceId: string, oldSlug: string, newSlug: string): Promise<void>;
  isFactWithdrawn(sourceId: string, visibility: string | null, claim: string, entitySlug: string | null, memberPage: string | null): Promise<boolean>;
  hasCoveringFactWithdrawal(sourceId: string, visibility: string, factHash: string, claim: string, subject: string): Promise<boolean>;
  /** The id, stored trust tier and write origin of the live page at (source, slug), or of the page with that id (deleted or not); null when there is none (trust/fence-append.ts). */
  readPageTrustForFenceAppend(target: FenceAppendTrustSql.FenceAppendPageTarget): Promise<FenceAppendTrustSql.FenceAppendPageTrust | null>;
  /** Sets a page's trust tier and write origin (JSON text, or null) back after a fence append, through the tier stamp: a raise needs a promotion that covers it. */
  restorePageTrust(pageId: number, trustTier: string, writeOrigin: string | null): Promise<void>;
  // `sources add` without managed storage (sources-ops.ts addSource) and the client-usage read of its default-search choice
  // (mcp-usage.ts readClientOpUsage): engine-sql/source-add.ts.
  /** The source's id and local path, archived or not; null when there is no such source. */
  readSourceIdAndPath(sourceId: string): Promise<SourceAddSql.SourceIdPath | null>;
  /** Every other source (archived ones too) that has a local path, in no set order. */
  listOtherSourcePaths(sourceId: string): Promise<Array<{ id: string; local_path: string }>>;
  /** Inserts a source with a new incarnation and `config` as given; a taken id or name fails as the unique keys do. */
  insertPathSource(row: SourceAddSql.PathSourceInsert): Promise<void>;
  /** #3903: sets a path-less source's local path, its name when given and `config.federated` when given; other fields stay. No source, no change. */
  attachSourceLocalPath(sourceId: string, localPath: string, name: string | null, federated: boolean | null): Promise<void>;
  /** The row `sources add` prints (dates as Dates; config as stored); null when there is no such source. */
  readAddedSourceRow(sourceId: string): Promise<SourceAddSql.AddedSourceRow | null>;
  /** Successful MCP requests per (client, operation) created in the trailing `days` (an integer in [1, 3650]); no-client rows left out. No set order. */
  readClientOpUsageRows(days: number): Promise<SourceAddSql.ClientOpUsageRow[]>;
  // The per-source sync anchor (sync-anchor.ts readSyncAnchor, the two anchor guards, writeSyncAnchor 'repo_path'): engine-sql/sync-anchor.ts.
  /** The source's directory ('repo_path') or last synced commit ('last_commit'), archived or not; null when unset or there is no such source. */
  readSourceSyncAnchor(sourceId: string, which: SyncAnchorSql.SourceSyncAnchor): Promise<string | null>;
  /** The source's stored `local_path` an anchor guard judges against ('' stays ''); null when unset or there is no such source. */
  readSourceAnchorPath(sourceId: string): Promise<string | null>;
  /** Points the source's directory anchor (`local_path`) at `localPath`; an unknown source changes nothing. */
  setSourceAnchorPath(sourceId: string, localPath: string): Promise<void>;
  /** The earliest withdrawal of each fence row of `claims` (fingerprint or v1 fingerprint, at its visibility, subject '*' or `subject`; any subject when null). No set order; [] for no claims. */
  listFactWithdrawalDates(sourceId: string, claims: readonly TrustWithdrawalsSql.WithdrawalClaimRow[], subject: string | null): Promise<TrustWithdrawalsSql.WithdrawalDateRow[]>;
  /** Records a withdrawal of `claim` (by its fingerprint) for `subject`, at `withdrawnAt` (an ISO time) or now; false when that withdrawal was already recorded. */
  insertFactWithdrawal(sourceId: string, visibility: string, claim: string, subject: string, withdrawnAt: string | null): Promise<boolean>;
  /** Appends `note` to fact `id`'s context, after ' | ' when the context has text. */
  appendFactForgetReason(id: number, sourceId: string, note: string): Promise<void>;
  /** Whether a purge tombstone of the source at `visibility` names the fingerprint of `claim` for subject '*' or `entitySlug`. */
  isFactPurged(sourceId: string, visibility: string, claim: string, entitySlug: string | null): Promise<boolean>;
  /** Whether the source has any fact purge tombstone (`facts`) and any take purge tombstone (`takes`). */
  readSourcePurgeFlags(sourceId: string): Promise<{ facts: boolean; takes: boolean }>;
  /** The row numbers of `takes` whose claim fingerprint a take purge tombstone of the source names, under subject '*' or `subject` (any subject when null), each once. No set order. Reads take_purges. */
  listPurgedTakeRows(sourceId: string, takes: readonly TrustWithdrawalsSql.TakeClaimRow[], subject: string | null): Promise<number[]>;

  // Trust: the write gate's receipts and holds (engine-sql/trust-write-gate.ts). Writers call these inside their
  // publication transaction, so a rolled-back write leaves no receipt or hold.
  /** Record a flag or quarantine receipt; the same target, content hash and detector version refreshes it. Returns its id. */
  upsertWriteGateReceipt(input: TrustWriteGateSql.WriteGateReceiptInput): Promise<number>;
  /** Record a receipt on the live page (sourceId, slug); null when no live page has that slug. */
  upsertPageWriteGateReceipt(sourceId: string, slug: string, receipt: TrustWriteGateSql.WriteGateReceiptFields): Promise<number | null>;
  /** ENG-11: remove page (sourceId, slug)'s receipts, live or soft-deleted page, for any content hash but `contentHash` (all of them for null). */
  clearStalePageGateReceipts(sourceId: string, slug: string, contentHash: string | null): Promise<void>;
  /** One row's receipts, newest `last_seen_at` first (ties: higher id first), at most `limit`. */
  listWriteGateReceiptsFor(targetTable: string, targetId: string, limit: number): Promise<TrustWriteGateSql.WriteGateReceiptRow[]>;
  /** Hold a quarantined fact or take; the same source, slug, fingerprint and detector version re-opens the hold. Returns its id. */
  upsertWriteGateHold(input: TrustWriteGateSql.WriteGateHoldRowInput): Promise<number>;
  /** Holds, highest id first. */
  listWriteGateHoldRows(opts: TrustWriteGateSql.WriteGateHoldListOpts): Promise<TrustWriteGateSql.WriteGateHoldRow[]>;
  /** One hold by id, any status. */
  getWriteGateHoldRow(id: number): Promise<TrustWriteGateSql.WriteGateHoldRow | null>;
}
