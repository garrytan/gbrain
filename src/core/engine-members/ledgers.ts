import type {OauthClientProbe,DeletedOAuthClient} from '../engine-sql/access-credentials.ts';
import type {LegacyTokenGrantColumns,AccessTokenGrantWrite,AccessTokenPrivateAxis} from '../engine-sql/access-credentials.ts';
import type {ActiveTokenTarget} from '../engine-sql/access-credentials.ts';
import type {ActiveTokenGrantField} from '../engine-sql/access-credentials.ts';
import type {AccessRuleChanges,AccessRestampWindow} from '../engine-sql/access-policy.ts';
import type {AccessRevisionInsert} from '../engine-sql/access-policy.ts';
import type {AccessRuleRow,AccessRevisionQuery,AccessRevisionRow,AccessCoverageRow,AccessPolicyMarks} from '../engine-sql/access-policy.ts';
import type {PeopleFolderCount} from '../engine-sql/access-setup.ts';
import type {OauthClientGrantPersist} from '../engine-sql/client-grants.ts';
import type {OauthTokenInsert} from '../engine-sql/access-credentials.ts';
import type {OauthTokenRow} from '../engine-sql/access-credentials.ts';
import type {OauthClientRow} from '../engine-sql/oauth-clients.ts';
import type {OauthCodeInsert,OauthCodeRow} from '../engine-sql/access-credentials.ts';
import type { OauthClientGrantInsert, OauthTokenRung, TokenByHashCaller } from '../engine-sql/access-credentials.ts';
import type * as ReadSharedSourcesSql from '../engine-sql/read-shared-sources.ts';
import type {AccessGroupRow} from '../engine-sql/access-control.ts';
import type * as AccessMembersSql from '../engine-sql/access-members.ts';
import type { SearchTelemetryBucket,SearchTelemetryRow } from '../engine-sql/telemetry.ts';
import type * as RetrievalFeedbackSql from '../engine-sql/retrieval-feedback.ts';
import type * as BeliefPurgeSql from '../engine-sql/belief-purge.ts';

import type { AccessMemberLookup, AccessMemberRow, AudiencePrincipalRows, FolderAccessRows, LiveMemberRow, MayActForVia, MemberBindingVia } from '../engine-sql/access-control.ts';
import type { ScopeSourceLock } from '../engine-sql/access-credentials.ts';
import type * as BeliefLedgerSql from '../engine-sql/belief-ledger.ts';
import type { DeltaSessionRow, SessionCursorRow, SessionStateWrite } from '../engine-sql/session-state.ts';
import type * as BeliefStateSql from '../engine-sql/belief-state.ts';

import type * as BeliefPurgeLedgerSql from '../engine-sql/belief-purge-ledger.ts';

export interface LedgerMembers {
  readOauthClientColumns(probe: OauthClientProbe): Promise<string[]>;
  deleteOAuthClient(clientId: string): Promise<DeletedOAuthClient | null>;
  listAudienceAccessMembers(): Promise<string[]>;
  lockOauthClientName(lockKey: string): Promise<void>;
  readSourceAttestState(id: string): Promise<{ archived: boolean; config: unknown } | null>;
  readLiveOauthClients(): Promise<OauthClientRow[]>;
  writeAccessTokenPrivateGrant(id: string, axis: AccessTokenPrivateAxis, value: string): Promise<void>;
  writeAccessTokenGrant(id: string, write: AccessTokenGrantWrite): Promise<number | null>;
  convertLegacyAccessTokenGrant(id: string, columns: LegacyTokenGrantColumns): Promise<Record<string, unknown> | null>;
  touchAccessTokenLastUsed(id: string, unified: boolean): Promise<void>;
  lockLegacyAccessTokens(): Promise<Record<string, unknown>[]>;
  lockActiveAccessTokens(target: ActiveTokenTarget): Promise<Record<string, unknown>[]>;
  setAccessTokenReadSharedRevision(id: string, revision: number | null): Promise<void>;
  readActiveAccessTokenGrant(id: string, field: ActiveTokenGrantField): Promise<{ value: unknown } | null>;
  accessTokenLive(id: string): Promise<boolean>;
  readTokenLifetimeClampedClients(): Promise<string[]>;
  setOauthClientTokenTtl(clientId: string, ttlSeconds: number): Promise<boolean>;
  oauthClientLive(clientId: string): Promise<boolean>;
  replaceAccessInvalidCoverage(sourceId: string, prefixes: readonly string[], detail: unknown): Promise<void>;
  finishAccessRestamp(sourceId: string): Promise<number>;
  restampAccessWindow(sourceId: string, after: number, batch: number): Promise<AccessRestampWindow>;
  applyAccessRuleChanges(sourceId: string, changes: AccessRuleChanges): Promise<void>;
  approveAccessPolicyRevision(sourceId: string, revision: number, actor: string): Promise<void>;
  markAccessRevisionsApplied(sourceId: string, upTo?: number): Promise<void>;
  insertAccessPolicyRevision(row: AccessRevisionInsert): Promise<void>;
  lockAccessPolicy(sourceId: string): Promise<void>;
  ensureAccessPolicyState(sourceId: string): Promise<void>;
  writeAccessStoreConfig(sourceId: string, store: string): Promise<void>;
  readAccessPolicyMarks(sourceId: string, operationId?: string): Promise<AccessPolicyMarks>;
  hasAccessPolicyState(sourceId: string): Promise<boolean>;
  readAccessStateUnreadable(): Promise<boolean>;
  listAppliedPolicyRevisions(): Promise<Array<{ source_id: string; rev: number | string | null }>>;
  listAccessCoverage(sourceId: string): Promise<AccessCoverageRow[]>;
  readAccessPolicyRevisions(query: AccessRevisionQuery): Promise<AccessRevisionRow[]>;
  listAccessRules(sourceId: string): Promise<AccessRuleRow[]>;
  countPeopleFolderPages(): Promise<PeopleFolderCount[]>;
  filterUnarchivedSourceIds(ids: readonly string[]): Promise<string[]>;
  readLatestCatalogProvenanceAudit(clientId: string): Promise<unknown | null>;
  persistOauthClientGrant(grant: OauthClientGrantPersist): Promise<boolean>;
  listAccessTokenRows(): Promise<Record<string, unknown>[]>;
  deleteOauthTokenByHash(hash: string, clientId: string): Promise<void>;
  deleteOauthClientTokens(clientId: string): Promise<void>;
  deleteOauthClientCodes(clientId: string): Promise<void>;
  issueOauthTokens(rows: readonly OauthTokenInsert[]): Promise<void>;
  deleteOauthRefreshToken(tokenHash: string, clientId: string): Promise<void>;
  readOauthRefreshTokenForUpdate(tokenHash: string, clientId: string): Promise<OauthTokenRow | null>;
  oauthClientHoldsAuthorization(clientId: string): Promise<boolean>;
  setOauthClientReadSharedRevision(clientId: string, revision: number | null): Promise<void>;
  softDeleteOauthClient(clientId: string): Promise<void>;
  readOauthClientForUpdate(clientId: string): Promise<OauthClientRow | null>;
  listOauthClients(): Promise<OauthClientRow[]>;
  readSourceArchivedForShare(id: string): Promise<boolean | null>;
  deleteOauthCode(codeHash: string, clientId: string): Promise<void>;
  readOauthCodeForUpdate(codeHash: string, clientId: string): Promise<OauthCodeRow | null>;
  insertOauthCode(row: OauthCodeInsert): Promise<void>;
  listUnboundTokenNames(): Promise<string[]>;
  listAccessPrefixSlugs(sourceId: string, prefixes: string | readonly string[]): Promise<string[]>;
  readSharedSourceRows(): Promise<ReadSharedSourcesSql.ReadSharedSourceRow[]>;
  readAccessGroups(id: string | null): Promise<AccessGroupRow[]>;
  insertAccessMember(spec: AccessMembersSql.AccessMemberInsert): Promise<{ groupsCreated: string[] }>;
  readAccessStoreConfig(sourceId: string): Promise<{ store: string | null } | null>;
  readSearchStats(cutoffDate: string): Promise<SearchTelemetryRow[]>;
  recordSearchTelemetry(bucket: SearchTelemetryBucket): Promise<void>;
  applyRetrievalRatings(args: RetrievalFeedbackSql.RetrievalRatingBatch): Promise<RetrievalFeedbackSql.AppliedRatingRow[]>;
  readRetrievalEvent(id: string): Promise<RetrievalFeedbackSql.RetrievalEventRead | null>;
  insertRetrievalEvents(events: RetrievalFeedbackSql.RetrievalEventInsert[]): Promise<void>;
  countOauthAccessTokens(from: number, to: number | null): Promise<number>;
  /** Revoke every active access token with this exact name; the revoked ids (none on a store that keeps no credentials). */
  revokeAccessTokensNamed(name: string): Promise<string[]>;
  /** Revoke the active access token with this id (a UUID); its name, or null when no active token has it. */
  revokeAccessToken(id: string): Promise<string | null>;
  /** Insert a scoped OAuth client with its register audit row (a store that keeps no grant audit writes the client only). */
  insertOauthClientGrant(row: OauthClientGrantInsert): Promise<void>;
  /** The bearer check's OAuth token read at one rung of its degrade ladder. */
  readOauthAccessTokenRows(hash: string, rung: OauthTokenRung): Promise<Record<string, unknown>[]>;
  /** The bearer check's whole row (`SELECT *`) of the token not revoked with this hash, or null. */
  readActiveAccessTokenByHash(hash: string, caller: TokenByHashCaller): Promise<Record<string, unknown> | null>;
  /** Delete the OAuth tokens and codes that expired before `nowEpochSeconds`; the count of both (a store that keeps none deletes none). */
  deleteExpiredOauthCredentials(nowEpochSeconds: number): Promise<number>;
  /** The PKCE challenge of an unexpired code of this client (its client not soft-deleted), or null. */
  readOauthCodeChallenge(codeHash: string, clientId: string, nowEpochSeconds: number): Promise<string | null>;
  readBeliefTombstones(sourceId: string, factFps: readonly string[], takeFps: readonly string[]): Promise<string[]>;
  readLegacyClaimFingerprints(sourceId: string, claims: readonly string[]): Promise<BeliefLedgerSql.LegacyClaimFingerprintRow[]>;
  readBeliefRedactions(sourceId: string, subjectKeys: readonly string[], fieldHashes: readonly string[]): Promise<BeliefLedgerSql.BeliefSuppression[]>;
  registerPurgeRedaction(row: BeliefPurgeSql.PurgeRedactionInsert): Promise<void>;
  releasePurgeRedactionsForField(row: BeliefPurgeSql.PurgeRedactionRelease): Promise<string[]>;
  listDerivedStreamSlugs(sourceId: string, factIds: readonly number[], takeIds: readonly number[], pageIds: readonly number[]): Promise<Array<{ ref: string; slug: string }>>;
  listMissingPreimages(pageIds: readonly number[], revisions: readonly string[]): Promise<number[]>;
  redactPurgedBeliefKeys(input: BeliefPurgeLedgerSql.RedactPurgedKeysInput): Promise<number>;
  listBeliefCarrierEvents(sourceId: string, after: number): Promise<BeliefPurgeLedgerSql.BeliefCarrierEvent[]>;
  readBeliefEventValue(sourceId: string, id: number): Promise<BeliefPurgeLedgerSql.BeliefEventValue | null>;
  rewriteBeliefEventFields(input: BeliefPurgeLedgerSql.BeliefEventRewrite): Promise<void>;
  rechainBeliefPriorHash(input: BeliefPurgeLedgerSql.BeliefPriorRechain): Promise<void>;
  listBeliefQuotingRows(kind: BeliefPurgeLedgerSql.BeliefQuotingKind, sourceId: string, after: number): Promise<BeliefPurgeLedgerSql.BeliefQuotingRow[]>;
  listPageBeliefLifetimes(sourceId: string, slug: string, pageId: number): Promise<string[]>;
  listPagePurgeLiveClaims(sourceId: string, slug: string, pageId: number): Promise<Array<{ claim: string; fp: string }>>;
  listPageVersionFenceBodies(pageId: number, after: number): Promise<Array<{ id: number; compiled_truth: string; timeline: string | null }>>;
  listLifetimeClaimEvents(sourceId: string, lifetimes: readonly string[], after: number): Promise<Array<{ id: number; claim: string | null; claim_fp: string | null }>>;
  listPurgeCarrierVersions(sourceId: string, versionIds: readonly number[]): Promise<BeliefPurgeLedgerSql.PurgeCarrierVersion[]>;
  listKnownBeliefSubjectKeys(sourceId: string, keys: readonly string[]): Promise<string[]>;
  /** Inserts the event rows in `ord` order, skipping an event key already recorded; returns how many were inserted. */
  insertBeliefEvents(rows: readonly BeliefLedgerSql.BeliefEventInsertRow[]): Promise<number>;
  /** The post-commit mark of each publication with a committed event: one observation time, never below its newest event, never replaced. */
  markBeliefCommits(publicationIds: readonly string[]): Promise<void>;
  /** The open page lifetime at each (incarnation, slug) pair that has one. No set order. */
  readOpenBeliefLifetimes(pairs: readonly { incarnation: string; slug: string }[]): Promise<BeliefLedgerSql.BeliefLifetimeRow[]>;
  /** Ends the page lifetime if it is still open. */
  endBeliefLifetime(lifetime: string): Promise<void>;
  /** The raw state of belief streams in one read (belief/state.ts shapes it): pages, write counters, facts, takes, owned links and transitions, their endpoints and the writer tier. Restores `plan_cache_mode` to `input.planModePrev` (null: no net change). */
  readBeliefStateRows(input: BeliefStateSql.BeliefStateRowsInput): Promise<BeliefStateSql.BeliefStateRows>;
  /** Fact rows by id in the state read's columns, for a guard event whose row is outside the batch's streams. No set order. */
  readBeliefFactsById(ids: readonly number[]): Promise<Array<Record<string, unknown>>>;
  // The belief side of a purge (engine-sql/belief-purge.ts). Each runs the statement belief/purge.ts or purge-mirror.ts ran through executeRaw.
  /** Raises the source's purge epoch by one; the new epoch, or null for an unknown source. Write; run it in the purge transaction. */
  bumpSourcePurgeEpoch(sourceId: string): Promise<number | null>;
  /** Whether the source has any belief event, of any incarnation. */
  hasBeliefEvents(sourceId: string): Promise<boolean>;

  /**
   * The live (enabled, not tombstoned) access member `key` names through `via` (the member id, the config key's value,
   * a live legacy token or a live OAuth client), with its groups; null when there is none. A failed read throws
   * unchanged (access/caller.ts tells a schema older than the member tables from a transient failure).
   */
  readLiveMember(via: MemberBindingVia, key: string): Promise<LiveMemberRow | null>;

  /**
   * The applied folder rules any of `readers` meets (none read when `readers` is empty) and every folder prefix that
   * reads as nobody, `!unreadable` included when this database role cannot read the folder access tables. Runs through
   * this engine's executeRaw; a failure throws (access/caller.ts folderAccessForAll counts it as fail closed).
   */
  readFolderAccess(readers: readonly string[]): Promise<FolderAccessRows>;

  // Session state (engine-sql/session-state.ts): the session_context_state statements context/session-state.ts ran
  // through executeRaw. Keys arrive resolved (client id and session id capped); a failure throws unchanged.
  /** Inserts or updates one session cursor row in one statement; resolves the row's incomplete-wake counter. */
  upsertSessionState(sourceId: string, clientId: string, sessionId: string, write: SessionStateWrite): Promise<number>;
  /** The session cursor row context_pack reads (wake time as microsecond ISO UTC text), or null when there is none. */
  readSessionCursor(sourceId: string, clientId: string, sessionId: string): Promise<SessionCursorRow | null>;
  /** delta's session row (both cursors as microsecond ISO UTC text, the counter as a number), or null when there is none. */
  readDeltaSessionRow(sourceId: string, clientId: string, sessionId: string): Promise<DeltaSessionRow | null>;
  /** The session's stored checkpoint manifest, or null when the session has no row. */
  readCheckpointManifestRow(sourceId: string, clientId: string, sessionId: string): Promise<{ checkpoint_manifest: unknown } | null>;
  /** Replaces the session's checkpoint manifest, creating the row when there is none. */
  writeCheckpointManifest(sourceId: string, clientId: string, sessionId: string, manifest: readonly unknown[]): Promise<void>;
  /** Deletes every session row last written more than `olderThanDays` (a whole number >= 1) days ago. */
  ageOutSessionState(olderThanDays: number): Promise<void>;
  /** Keeps the newest `maxRowsPerClient` (a whole number >= 1) session rows of each (source_id, client_id). */
  capSessionStatePerClient(maxRowsPerClient: number): Promise<void>;

  /**
   * The stored may_act_for of one caller (`via` names where it is stored; `key` is the token id, the client id or the
   * config key): a live token's or client's list, null when the row is revoked, deleted or absent; the stdio config text as stored.
   */
  readMayActFor(via: MayActForVia, key: string): Promise<string[] | string | null>;

  /** Which of `memberIds` are enabled members (with their groups) and which of `groupIds` exist; an empty list reads nothing. */
  readAudiencePrincipals(memberIds: readonly string[], groupIds: readonly string[]): Promise<AudiencePrincipalRows>;

  /** Access member rows with their groups: one by exact id or by declared email (any status), or all by id, removed ones only when asked. */
  readAccessMembers(by: AccessMemberLookup): Promise<AccessMemberRow[]>;
  /** The id and config of each source among `ids`; `lock` takes the rows in id order FOR SHARE or FOR UPDATE (a single-writer store takes none). */
  readScopeSourceConfigs(ids: readonly string[], lock?: ScopeSourceLock): Promise<{ id: string; config: unknown }[]>;
  /** Deletes every chunk of the pages with these ids; seals nothing (a fact withdrawal's inline pages; engine-sql/withdrawal-pages.ts). */
  deleteChunksForPages(pageIds: readonly number[]): Promise<void>;
}
