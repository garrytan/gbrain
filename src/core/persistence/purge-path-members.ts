/**
 * The page purge's engine surface, in one list: every BrainEngine member the purge calls, and every raw-SQL site still
 * on its path, each with the lane that owns it. The pre-write check (`requirePurgePathServed`) is derived only from
 * this list: it refuses a purge on an engine that cannot serve every entry, before the purge writes anything (a label,
 * a park, a soft delete, a `page_purges` row, a journal row), and names the first entry it cannot serve and its owner.
 *
 * Where an entry can stop a purge:
 * - a member is served on the Rust engine when `rustMemberCapability` (rust-engine.ts) finds it implemented or in the
 *   store members; one that is not served is a known stop and carries `stop`.
 * - a member the store serves but refuses on the purge's own arguments carries `refuses` (a conditional stop the
 *   classification cannot see).
 * - a raw-SQL site refuses on an engine without `raw_sql` (the Rust engine) unless its branch is guarded away from
 *   that engine (`guarded` says how); an unguarded one is a known stop (`stop`).
 * PGLite and Postgres serve every entry, so the check passes there without reading the list.
 *
 * The PGLite test (test/page-purge-path-members.test.ts) runs the purge through a recording engine proxy and fails when
 * the purge calls a member or a raw site that is not listed (a new purge-path call cannot slip past the check), when a
 * listed member is missing from an engine, and when a member that is not served on Rust has no stop. When a lane serves
 * a stop, its entry loses `stop`/`refuses` in the lane's commit; the check then stops refusing for it and for nothing
 * else. There is no manual or partial lift: the purge runs on Rust only when no listed entry stops it.
 *
 * `entry`: `retention` entries are reached only by the retention purge (maintain --purge, the cycle and the `purge`
 * job, concept rebuild: `purgeDeletedPagesCoordinated`); the rest are on every purge.
 */
import type { BrainEngine } from '../engine.ts';
import type { Capability } from '../engine-capabilities.ts';
import { refusePurgeEntryStop } from '../rust-engine/errors.ts';

/** Who lifts or owns an entry. */
export const PURGE_OWNERS = {
  /** The page purge port itself: members and sites it serves or has still to serve. */
  ours: 'lane 13',
  /** The retention purge's raw-SQL stops (RETENTION_STOPS): moved to lane 4 to land before 2026-11-30. */
  retention: 'lane 4',
  /** The receipt reads and probes of the purge verification (facts/purge-verify.ts). */
  receipts: 'lane 13 step 3',
  /** The receipt's four reads (source-prose scan, source path, purge request, purge effects): rust-engine/rust-5a 90e7bea933 (not merged here). */
  receiptReads: 'lane 4 (rust-5a 90e7bea933)',
  /** The recorded-value probe of the receipt's ledger report: rust-engine/rust-belief-purge e211982aba serves it (carried here). */
  beliefProbe: 'lane 3 (rust-belief-purge e211982aba)',
  /** The fact-context probe of the receipt's ledger report. */
  factContextProbe: 'lane 4 (rust-5a 90e7bea933)',
  /** The online-built request index read: a typed member (engine-sql/doctor-persistence.ts) whose Rust store answers every index as valid. */
  requestIndexes: 'lane 14',
  /** The fact purge's transaction statements and receipt counts: rust-engine/rust-5a bc4cc890fe serves them (not merged here); see fact-purge-path-members.ts. */
  factPurgeTx: 'lane 4 (rust-5a bc4cc890fe)',
  /** The segmented rewrite statements and their chunk probes, typed and served on Rust by segmented-staging-2 (34fa27c472): the trunk lead's ruling, Nov 21. */
  segmentedRewrite: 'trunk (segment-pending-stamp f71c844551, contains 34fa27c472)',
  /** The belief-ledger half of a purge (belief/purge.ts, belief/preimages.ts): typed members the Rust store serves (rust-engine/purge-ledger-sites). */
  beliefLedger: 'lane 3 (purge-ledger-sites)',
  /** Members the purge calls whose Rust store is not in this build: served by a later step of the Rust engine landing. */
  laterStep: 'a later step of the Rust engine landing',
} as const;

/**
 * When another lane's stop is due to lift: the date its serving head reaches this branch's base. The trunk lead's rulings, Nov 21:
 * the fact purge receipt's ledger reads are due Nov 24; the page receipt reads, the slot-end read and the four page purge
 * stops served on other branches (request index, origin twin, publication stamp, generation-ledger scrub) are due Nov 25,
 * the last landing date. The fact purge's transaction statements, served on rust-5a, are due Nov 23 (the step 6 ruling).
 */
export const PURGE_DUE = { nov23: '5 PM PST Nov 23', nov24: '5 PM PST Nov 24', nov25: '5 PM PST Nov 25' } as const;

export type PurgeEntryPoint = 'delete_page' | 'retention';

/**
 * `due`: when the owning lane lifts the stop. Every stop another lane owns carries one (test/page-purge-path-members.test.ts).
 * `entry`: the entry point that alone reaches the entry (`E`; the page purge's is `retention`, the fact purge's `purge`).
 */
interface Base<E extends string = 'retention'> { owner: string; entry?: E; due?: string }
/** A BrainEngine member the purge calls. `stop`: not served on Rust (must match the classification). `refuses`: served, but refuses the purge's arguments. */
export interface PurgePathMember<E extends string = 'retention'> extends Base<E> { member: keyof BrainEngine & string; stop?: string; refuses?: string }
/** A raw-SQL site, named `function (file under src/core)` as the recording test attributes it. */
export interface PurgePathSite<E extends string = 'retention'> extends Base<E> { site: string; guarded?: string; stop?: string }
export type PurgePathEntry<E extends string = 'retention'> = PurgePathMember<E> | PurgePathSite<E>;

const { ours, beliefProbe, requestIndexes } = PURGE_OWNERS;
const { nov25 } = PURGE_DUE;
const served = (owner: string, ...members: Array<keyof BrainEngine & string>): PurgePathMember[] => members.map(member => ({ member, owner }));
/** Why a member of this list stops a Rust purge in this build: its store is not here yet. Drop the entry's `stop` where a step serves it. */
export const NOT_SERVED_YET = 'its Rust store is not in this build';
export const stopped = <E extends string = 'retention'>(...members: Array<keyof BrainEngine & string>): PurgePathMember<E>[] =>
  members.map(member => ({ member, owner: PURGE_OWNERS.laterStep, stop: NOT_SERVED_YET }));

/**
 * Retention-only raw sites that stop a Rust purge. None is left: the carry's parks, the owed-purge records, the
 * candidate selection and the unmanaged expiry's reads are typed members the Rust store serves (engine-sql/
 * retention-purge.ts, listed below). A new retention-only raw site goes here with its owner.
 */
const RETENTION_STOPS: PurgePathSite[] = [];

/**
 * Raw sites a purge reaches on PGLite and Postgres whose branch a Rust brain does not take. The Rust purge, with raw
 * SQL stubbed to answer nothing, reached none of them (it reached only the stops above and below).
 */
const GUARDED_SITES: PurgePathSite[] = [
  ['purgeSecretOccurrences (engine-sql/secret-store.ts)', 'runs only when deletePurgedSlugStoreRows reports secret rows (the Rust store keeps none)'],
  ['purgedFenceRows (facts/purge-overlay.ts)', 'an engine without raw_sql asks the typed isFactPurged'],
  ['intentCarriesPurgedContent (persistence/purged-intent.ts)', 'an engine without raw_sql asks the typed isFactPurged'],
  ['readPersistenceBrain (persistence/managed-mode.ts)', 'a Rust brain reads readManagedModeRows (isRustBrain branch)'],
  ['readManagedMode (persistence/managed-mode.ts)', 'a Rust brain reads readManagedModeRows (isRustBrain branch)'],
  ['scan (persistence/topology-recovery.ts)', 'managesWorktrees: a brain without managed_persistence has no worktree to scan'],
  ['vacuumPersistenceQueues (persistence/journal.ts)', 'runs on PGLite only'],
  ['<anonymous> (persistence/purge-deleted.ts)', 'expireRecordedTombstones deletes only the tombstones listRecordedTombstones lists, and the Rust store lists none'],
  ['releaseAbandonedClaims (persistence/effect-journal.ts)', 'abandonedClaimCutoff: PGLite only'],
  ['pipelined (page-state/transactions.ts)', 'the journal statements of the PGLite and Postgres persistence consumer; a Rust brain journals through the typed persistence members listed below'],
  ['<anonymous> (persistence/journal.ts)', 'the journal statements of the PGLite and Postgres consumer; a Rust brain uses the typed persistence members'],
  ['<anonymous> (persistence/effects.ts)', 'the effect statements of the PGLite and Postgres consumer; a Rust brain uses the typed persistence members'],
  ['<anonymous> (persistence/effect-journal.ts)', 'the effect statements of the PGLite and Postgres consumer; a Rust brain uses the typed persistence members'],
  ['queuePublicationEffects (persistence/effect-journal.ts)', 'the effect statements of the PGLite and Postgres consumer; a Rust brain uses the typed persistence members'],
  ['publishMutation (persistence/coordinator.ts)', 'the publication statements of the PGLite and Postgres consumer; a Rust brain uses the typed persistence members'],
  ['compareFileTarget (persistence/page-prepare.ts)', 'a worktree file target: a brain without managed_persistence binds no worktree'],
  ['prepareDeletePageMutation (persistence/page-prepare.ts)', 'a worktree file target: a brain without managed_persistence binds no worktree'],
  ['<anonymous> (persistence/page-prepare.ts)', 'a worktree file target: a brain without managed_persistence binds no worktree'],
  ['originCommitted (persistence/sync-markers.ts)', 'a worktree file target: a brain without managed_persistence binds no worktree'],
  ['writeOriginDeletedMarker (persistence/sync-markers.ts)', 'a worktree file target: a brain without managed_persistence binds no worktree'],
  ['readSyncImportProvenance (persistence/sync-holds.ts)', 'a worktree file target: a brain without managed_persistence binds no worktree'],
  ['discardPurgedPageBatchItems (persistence/page-purge.ts)', 'a Rust brain has no model batch store (#9820): isRustEngineKind returns before the raw SQL'],
  ['sweepPeopleStores (people/purge.ts)', 'a Rust brain has no people stores (#9906): isRustEngineKind returns before the raw SQL'],
  ['sweepable (persistence/capture-scrub.ts)', 'a Rust brain holds no shadow write capture: servesRawSql returns false before the raw SQL'],
].map(([site, guarded]) => ({ site: site!, owner: ours, guarded: guarded! }));

/**
 * The purge's path, in the order the first refusal is chosen: the retention-only stops, then the stops a delete_page
 * purge reaches in the order it reaches them (prepare, publication, sweep, receipt), then the members it calls and
 * serves, then the raw sites guarded away from a Rust brain.
 */
export const PURGE_PATH: readonly PurgePathEntry[] = [
  ...RETENTION_STOPS,
  // preparePagePurge: the request-index state read (a typed member; the Rust store reads every index valid), then the
  // origin-twin read.
  { member: 'readRequestIndexStates', owner: requestIndexes },
  // sweepPurgedPage: the generation-ledger scrub.
  // verifyPagePurge: the receipt. Its store probes (`countPurgeProbe`) are served, the fact purge's `fingerprint` and
  // `claim_text` probes included.
  // ledgerReports: runs for every purge whose page has fact claims, belief ledger or not.
  // The receipt pages the recorded values for the purged claims (trust/belief_purge.rs).
  ...served(beliefProbe, 'listBeliefEventsForPurgeProbe'),
  // The belief-ledger steps on a source that records belief events (belief/purge.ts): the derived rows' streams, the page's
  // lifetimes and claim inventory, the purged-key and carrying-field redactions, the live carriers and the derived-hidden keys.
  ...served(PURGE_OWNERS.beliefLedger, 'listDerivedStreamSlugs', 'listPageBeliefLifetimes', 'listPagePurgeLiveClaims', 'listPageVersionFenceBodies',
    'listLifetimeClaimEvents', 'listMissingPreimages', 'redactPurgedBeliefKeys', 'listBeliefCarrierEvents', 'readBeliefEventValue', 'rewriteBeliefEventFields',
    'rechainBeliefPriorHash', 'listBeliefQuotingRows', 'listKnownBeliefSubjectKeys'),
  // The members the purge calls and the Rust engine serves.
  ...served(ours,
    // the purge itself
    'deletePage', 'softDeletePage', 'deletePageStagings', 'deletePurgeDecideProposals', 'deletePurgeReviewProposals', 'deletePurgeReviewQueue',
    'deletePurgedFeedbackRows', 'deletePurgedNameStoreRows', 'deletePurgedPageFacts', 'deletePurgedPageFiles', 'deletePurgedPageGateReceipts',
    'deletePurgedPageHolds', 'deletePurgedPageTrustProposals', 'deletePurgedSlugStoreRows', 'deleteOriginHoldRows', 'insertPageFactPurges',
    'insertTakePurge', 'upsertPagePurges', 'countPageCascadeRows', 'countPageManifestRows', 'countPagePurgeTombstones', 'setPurgeProbeTimeout',
    'bumpSourcePurgeEpoch', 'clearQueryCache', 'hasBeliefEvents', 'relationExists', 'readDerivationPurgeState', 'countPurgeProbe',
    // what the purge reads of the page
    'listDerivedRows', 'listPageChangeReasons', 'listPageGitEffectsForStrip', 'listPageMirrorFacts', 'listPageMirrorTakeHashes',
    'listPageSecretOccurrences', 'listPageSegmentShas', 'listPageTimelineReceipts', 'listPageVersionBodiesForPurge', 'listPageVersionSourcePaths',
    'listPurgeClaimFacts', 'listPurgeClaimTakes', 'listPurgeOrigins', 'listPurgeSegmentClaims', 'listRequestsForSlugs', 'readPurgePageBody',
    'readPrivacyOrigin', 'listOriginDependents', 'listQueuedPagePurges', 'getChunks', 'getPage', 'readPageSnapshot', 'readPageLabelRow',
    'readSourcePurgeFlags', 'sweepPageTextsForClaims', 'listSegmentedPageBodies', 'listSegmentedVersionBodies', 'listPageLinkStreams',
    // the receipt's reads, served on Rust since lane 4 sweep-facts-rust (rust-5a f16c087809, 90e7bea933): the live fact contexts that quote
    // the purged claims, the source-prose scan, the source path, the purge request and the purge effects
    'listFactContextsForPurgeProbe', 'listPageProseHits', 'readPurgeReceiptSourcePath', 'readDeletePageRequest', 'listPurgeEffects',
    // the retention purge's unreviewed sync tombstone read, a typed member served on Rust since lane 11 sync-identity-share (5218d954c1)
    'listUnreviewedSyncTombstones',
    // the derived-origin carry: labels, parks, the owed-purge record
    'putPage', 'createVersion', 'addPageTagsById', 'pruneFrontmatterTags', 'replaceDerivedAliases', 'setPageAliases', 'upsertChunks',
    'deleteChunksExcept', 'findDuplicatePage', 'writePageLabelGuard',
    'listDerivedOriginParks', 'listPurgeParks', 'upsertDerivedOriginPark', 'recordOwedPurgeRows', 'listCheckoutFiles', 'hasWithdrawnFenceClaim',
    // the persistence journal and consumer that run the purge request
    'declarePersistence', 'publicationJournalStore', 'insertWriteRequest', 'completeWriteRow', 'completeEffectRow', 'insertPublicationEffects', 'readWriteRequest',
    'readWriteRequestById', 'readWriteRequestProgress', 'lockWriteRequest', 'lockWriteRequestsById', 'lockPageKeys', 'lockPersistenceCounters',
    'lockEffectGuard', 'lockSourceForUpdate', 'lockNoopEmbeddingWindow', 'hasClaimableWrite', 'hasRearmableTargets', 'selectClaimableWrite', 'selectClaimableEffect',
    'selectProjectionWindowJobs', 'listPendingSegmentedProjections', 'stampWriteClaim', 'stampEffectClaim', 'renewWriteClaim',
    'expireStaleWriteClaims', 'redactWriteRequestRow', 'releaseTerminalBytes', 'trueUpReservations', 'listTrueUpRequests', 'listReservationsAfter',
    'listEffectRecoveries', 'listOverdueHeldWrites', 'listOwnerRecoveryHeads', 'listResumableRefreshes', 'listGatedMirrorRequests',
    'listCompactableReceipts', 'sweepJournalChunk', 'findTopologyChanges', 'readTopologyChange', 'getWorktreeBinding', 'readAdmissionSource',
    'readEffectBytes', 'readGraduationGateRow', 'readJournalCeiling', 'readJournalLimitRows', 'readLedgerSource', 'readLocalWriterRow',
    'readMirrorGateRows', 'readPersistenceBrainId', 'readReceiptBudget', 'readSourceMembership', 'readSourceState', 'readCounterRows',
    'readCycleLocks', 'readManagedModeRows', 'probeIdleWork', 'probeNoopEmbeddingSettle', 'readNoopEmbeddingCandidates',
    'readPageEmbeddingBudget', 'readPageIndexingState', 'readSegmentedEmbedPage', 'releasePageEmbeddingLease', 'takePageEmbeddingLease',
    'hasSegmentStorage', 'getSource', 'getSourceStrictness', 'listOnboardingSources', 'listSharedSkillPackRoots', 'sharedSkillPackTablePresent',
    'registerBeforeDisconnect', 'applyTransactionSettings', 'readTransactionSettings', 'setWriteContext', 'transaction', 'transactionDirect',
    // the managed Git effect runner the purge's publication effects reach (effects.ts): typed members the Rust store serves (rust-members-tail)
    'claimCoalescedGitEffects', 'gitEffectStore',
    // the held concept read of the retention purge (persistence/concept-rebuild.ts): a typed member the Rust store serves since concept-rebuild-rust, no longer a raw-SQL stop
    'readHeldConceptRows',
    // the retention purge's bookkeeping (engine-sql/retention-purge.ts), typed members the Rust store serves since lane 4
    // retention-purge-rust: the stale-hold release, the owed-purge records and their prune, the park prunes, the failure
    // records and the source writer note, the managed and released candidate reads, and the carry's expiring-origin read
    'releaseStaleOriginParkHolds', 'listOwedPurgeRecords', 'pruneOwedPurgeRecords', 'pruneOriginParkRecords', 'prunePurgeParkRecords',
    'recordPurgeFailureRecord', 'deletePurgeParkRecord', 'markPurgeParksInactive', 'dropRearmedPurgeParks', 'listReleasedPurgeOrigins',
    'listManagedPurgeCandidates', 'listExpiringOriginPages', 'listRederiveHeldConceptIds', 'listExpiredPages', 'listExpiredPageIds',
    'listOwedExpiredPages',
    // the unmanaged expiry's engine purge and its recorded-tombstone read
    'purgeDeletedPages', 'listRecordedTombstones',
    // config and the background ticks that share the consumer
    'getConfig', 'getConfigValues', 'getAllConfig', 'setConfig', 'expireMemoryProposals', 'listAwaitingMemoryProposals', 'purgeMemoryProposals',
    'ensureDreamMapConfigRow', 'lockDreamMapConfigRow', 'writeDreamMapConfigRow',
    // served on Rust by main's batch 9: the origin-twin read, the managed worktree reads, the checkpoint records and the typed
    // generation ledger scrub (the page purge's last raw reads)
    'listTopologyRecoveries', 'readOpCheckpointRecords', 'readOwnerHostBinding', 'readPageDatabaseOnlyReason', 'readWorktreeAdmission',
    'scrubGenerationPageRows',
    // the knowledge guard's reads on a brain with a shared skillpack (shared-skills/knowledge-guard.ts): the tombstone's path, its
    // pack membership and the page's file aliases, typed members the Rust store serves since lane 2b doctor-raw-rust
    'readPageTombstoneSourcePath', 'isSharedSkillPackMember', 'readPageFileAliases',
    // the census of other live pages that record the purged page's file (persistence/file-claims.ts findLiveFileClaimants),
    // typed reads every engine serves since conflict row 61a
    'readSourceMaxPageId', 'listFileClaimCandidates',
  ),
  // The page import's chunk reuse and seal, the belief ledger's reads and writes (a brain with belief events) and the embedding
  // completion read: members this build does not serve, so a Rust purge refuses before it writes anything.
  ...stopped('getChunkReuseRows', 'moveChunkIndexes', 'writeTextProjectionSeal', 'readBeliefFactsById', 'readBeliefStateRows',
    'readOpenBeliefLifetimes', 'insertBeliefEvents', 'endBeliefLifetime', 'markBeliefCommits', 'readEmbeddingCompletion'),
  ...GUARDED_SITES,
];

/** An entry's name, as the refusal and the tests print it. */
export const purgeEntryName = (entry: PurgePathEntry<string>): string => ('member' in entry ? entry.member : entry.site);

export interface PurgePathStop<E extends string = 'retention'> { entry: PurgePathEntry<E>; name: string; owner: string; due?: string; capability: Capability; why: string }

/**
 * Every entry of `path` that `reached` selects and that stops a purge on `engine`, in list order: a site that is marked
 * `stop`, a member the Rust engine does not serve (or serves but `refuses`). An engine that is not the Rust engine serves
 * every entry (PGLite, Postgres) and a transaction handle or fake has nothing to refuse, so only a Rust engine is read
 * against the list. The page purge's check and the fact purge's (fact-purge-path-members.ts) both read their list here.
 */
export async function entryStops<E extends string>(path: readonly PurgePathEntry<E>[], engine: object, reached: (entry: PurgePathEntry<E>) => boolean): Promise<PurgePathStop<E>[]> {
  if ((engine as { kind?: unknown }).kind !== 'rust') return [];
  const { rustMemberCapability } = await import('../rust-engine.ts');
  const { RUST_ENGINE_MEMBERS } = await import('../rust-engine/members.ts');
  const stops: PurgePathStop<E>[] = [];
  for (const entry of path) {
    if (!reached(entry)) continue;
    const name = purgeEntryName(entry);
    if ('site' in entry) {
      if (entry.stop) stops.push({ entry, name, owner: entry.owner, due: entry.due, capability: 'raw_sql', why: entry.stop });
      continue;
    }
    const capability = rustMemberCapability(entry.member);
    if (capability) stops.push({ entry, name, owner: entry.owner, due: entry.due, capability, why: entry.stop ?? 'not served by the Rust engine' });
    else if (entry.refuses) stops.push({ entry, name, owner: entry.owner, due: entry.due, capability: (RUST_ENGINE_MEMBERS as unknown as Record<string, Capability>)[entry.member]!, why: entry.refuses });
  }
  return stops;
}

/** Every listed entry that stops a purge on `engine` from `entryPoint`, in list order. */
export const purgePathStops = (engine: object, entryPoint: PurgeEntryPoint = 'delete_page'): Promise<PurgePathStop[]> =>
  entryStops(PURGE_PATH, engine, entry => entry.entry !== 'retention' || entryPoint === 'retention');

/**
 * The pre-write check of every entry that reaches a purge (delete_page --purge, the retention purge, a recovered purge
 * request): throws the typed `engine_capability_missing` refusal naming the first stop and its owner lane, with
 * outcome `none` (nothing ran). Call it before the purge reads or writes anything.
 */
export async function requirePurgePathServed(engine: object, entryPoint: PurgeEntryPoint = 'delete_page'): Promise<void> {
  const [first] = await purgePathStops(engine, entryPoint);
  // A stop with a due date names owner and date in the message and the detail (errors.ts); one without (this lane's own) names its owner.
  refusePurgeEntryStop(entryPoint === 'retention' ? 'the retention purge' : 'delete_page --purge', first);
}
