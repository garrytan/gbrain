
import type * as BeliefLedgerSql from '../engine-sql/belief-ledger.ts';
import type * as BeliefPurgeSql from '../engine-sql/belief-purge.ts';
import type * as BeliefPurgeLedgerSql from '../engine-sql/belief-purge-ledger.ts';
import type * as BeliefStateSql from '../engine-sql/belief-state.ts';
import type { AccessMemberLookup, AccessMemberRow, AudiencePrincipalRows, FolderAccessRows, LiveMemberRow, MayActForVia, MemberBindingVia } from '../engine-sql/access-control.ts';
import type { ScopeSourceLock } from '../engine-sql/access-credentials.ts';

export interface LedgerMembers {
  // Belief ledger writes (engine-sql/belief-ledger.ts). Each runs the statement its caller in src/core/belief/ ran through executeRaw.
  /** The fingerprints among `factFps` and `takeFps` that a fact or take purge of the source tombstoned (subject '*' included). No set order. */
  readBeliefTombstones(sourceId: string, factFps: readonly string[], takeFps: readonly string[]): Promise<string[]>;
  /** Of `claims`, each one the ledger recorded under its pre-v353 Postgres fingerprint, with that fingerprint (belief/legacy-fingerprint.ts). A claim with none is absent; the Rust store never held one, so it answers none. */
  readLegacyClaimFingerprints(sourceId: string, claims: readonly string[]): Promise<BeliefLedgerSql.LegacyClaimFingerprintRow[]>;
  /** The source's suppressions on any of `subjectKeys` or on a field whose text hashes to one of `fieldHashes`. No set order. */
  readBeliefRedactions(sourceId: string, subjectKeys: readonly string[], fieldHashes: readonly string[]): Promise<BeliefLedgerSql.BeliefSuppression[]>;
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
  /** Records a purge suppression unless the same (source, subject, field, request, hash) is recorded. Write. */
  registerPurgeRedaction(row: BeliefPurgeSql.PurgeRedactionInsert): Promise<void>;
  /** Releases one field's suppressions on a subject to the hash of its current text; the purge request of each released row, no set order. Write. */
  releasePurgeRedactionsForField(row: BeliefPurgeSql.PurgeRedactionRelease): Promise<string[]>;
  // The belief-ledger half of a purge (engine-sql/belief-purge-ledger.ts). Each runs the statement belief/purge.ts or belief/preimages.ts ran through executeRaw.
  /** The stream slug of each derived row of the source, as `facts:<id>`, `takes:<id>` and `pages:<id>` refs. No set order. */
  listDerivedStreamSlugs(sourceId: string, factIds: readonly number[], takeIds: readonly number[], pageIds: readonly number[]): Promise<Array<{ ref: string; slug: string }>>;
  /** The 1-based positions of the (page, revision) pairs no version of the page holds. No set order. */
  listMissingPreimages(pageIds: readonly number[], revisions: readonly string[]): Promise<number[]>;
  /** Clears the recorded values of the source's fact and take events with the fingerprints (and, on a SQL engine, the legacy ones) and of the lifetimes' events; how many it marked. Write. */
  redactPurgedBeliefKeys(input: BeliefPurgeLedgerSql.RedactPurgedKeysInput): Promise<number>;
  /** The next 1000 fact, take and link events of the source after `after` with a context or resolution source, in id order. */
  listBeliefCarrierEvents(sourceId: string, after: number): Promise<BeliefPurgeLedgerSql.BeliefCarrierEvent[]>;
  /** One event's value, value hash and redacted fields, or null. */
  readBeliefEventValue(sourceId: string, id: number): Promise<BeliefPurgeLedgerSql.BeliefEventValue | null>;
  /** Rewrites one event's value, value hash and redacted fields; its prior hash stays only while an earlier event of the subject has it. Write. */
  rewriteBeliefEventFields(input: BeliefPurgeLedgerSql.BeliefEventRewrite): Promise<void>;
  /** The subject's events after `afterId` chained to `oldHash` take `newHash`. Write. */
  rechainBeliefPriorHash(input: BeliefPurgeLedgerSql.BeliefPriorRechain): Promise<void>;
  /** The next 1000 live facts, takes or links of the source after `after` whose carrying field is not empty, in id order. */
  listBeliefQuotingRows(kind: BeliefPurgeLedgerSql.BeliefQuotingKind, sourceId: string, after: number): Promise<BeliefPurgeLedgerSql.BeliefQuotingRow[]>;
  /** The page's lifetimes: the open one at the slug with no page hint and every one hinted at the page. No set order. */
  listPageBeliefLifetimes(sourceId: string, slug: string, pageId: number): Promise<string[]>;
  /** Each distinct claim of the page's facts and takes, with its fingerprint. No set order. */
  listPagePurgeLiveClaims(sourceId: string, slug: string, pageId: number): Promise<Array<{ claim: string; fp: string }>>;
  /** The next 1000 versions of the page after `after`, in id order: id, compiled_truth and timeline. */
  listPageVersionFenceBodies(pageId: number, after: number): Promise<Array<{ id: number; compiled_truth: string; timeline: string | null }>>;
  /** The next 1000 fact and take events of the source's lifetimes after `after`, in id order: id, recorded claim and fingerprint. */
  listLifetimeClaimEvents(sourceId: string, lifetimes: readonly string[], after: number): Promise<Array<{ id: number; claim: string | null; claim_fp: string | null }>>;
  /** The source's versions among `versionIds`, in id order, with their page, slug and whether the page passes the no-caller page policy. */
  listPurgeCarrierVersions(sourceId: string, versionIds: readonly number[]): Promise<BeliefPurgeLedgerSql.PurgeCarrierVersion[]>;
  /** The subject keys among `keys` that have an event in the source. No set order. */
  listKnownBeliefSubjectKeys(sourceId: string, keys: readonly string[]): Promise<string[]>;

  /**
   * Whether a page known by its slug sits under an applied folder rule, a pending or invalid folder prefix, or the
   * database role cannot read the folder access tables. A failed read throws; callers that count it as restricted catch.
   */
  isFolderRestricted(sourceId: string, slug: string, opts?: { timeoutMs?: number }): Promise<boolean>;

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
}
