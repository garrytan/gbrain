/**
 * How each BrainEngine member behaves on a client of the Rust engine owner (docs/designs/RUST_ENGINE.md, "Owner
 * protocol for the Rust engine"), and the typed errors a client call ends with.
 *
 * - `local`: the client answers it itself (identity and lifecycle).
 * - `forward`: the call crosses the owner socket as data and runs on the owner engine. Every member that takes only
 *   data is forwarded, executeRaw included (one statement, never a transaction).
 * - `refuse`: the member takes a callback that must run against the engine (a transaction body, a reserved
 *   connection, a schema lock, a store whose calls run inside a transaction: worktreeClaimStore and writerAdminStore, and
 *   the managed-mode stores, whose answer is an object of functions).
 *   Transactions do not cross the socket, so the member rejects at once with `engine_capability_missing` and nothing runs.
 *   owner-ipc/whole-op.ts can send a whole operation that needs a transaction to run inside the owner, but no entry point
 *   calls it yet: a journaled write from a client (put_page, remember) stops at write admission, which opens a transaction,
 *   on this refusal with reason `transactions`.
 *
 * Before any of these, a client whose owner is a Rust engine (hello `kind: 'rust'`) checks the member's capability
 * class against the capabilities in the hello. A member the owner lacks (executeRaw without raw_sql, getPage without
 * pages, transaction without transactions) rejects at the client with the same `engine_capability_missing` error the
 * in-process RustEngine gives, byte for byte, and nothing crosses the socket (client.ts, missingOnRustOwner).
 *
 * The table is derived from RUST_ENGINE_MEMBERS, which the compiler checks against BrainEngine, so a new member is
 * forwarded by default; a forwarded call whose arguments carry a function the client cannot send refuses the same way.
 */
import type { Capability } from '../../engine-capabilities.ts';
import { OperationError, opError } from '../../ops/contract.ts';
import { CODES } from '../../error-registry.ts';
import { MAX_CLAIM_SOURCES, parseMemberClaim, type MemberClaim } from '../../member-claim.ts';
import { RUST_ENGINE_MEMBERS, type RustEngineMember } from '../members.ts';
import {
  OWNER_IPC_CONFIRMING_NOTES, OWNER_IPC_CONFIRMING_READS, OWNER_IPC_LOCAL_ONLY_READS, OWNER_IPC_WHOLE_OP_CONFIRMING_READS,
} from './confirming-reads.ts';

export type OwnerIpcRoute = 'local' | 'forward' | 'refuse';

// withManagedPersistencePaused runs its callback on the caller's side and reaches the owner only through its two typed
// members (pauseManagedPersistence, restoreManagedPersistence), which are forwarded.
const LOCAL: ReadonlySet<string> = new Set(['kind', 'capabilities', 'connect', 'disconnect', 'reconnect', 'registerBeforeDisconnect',
  'withManagedPersistencePaused']);
const REFUSE: ReadonlySet<string> = new Set(['transaction', 'transactionDirect', 'withReservedConnection', 'holdSchemaMigrationLock', 'keywordBoundedRead',
  'worktreeClaimStore', 'writerAdminStore',
  // The managed-mode stores answer an object of functions that run on the owner's store: a function does not cross the
  // socket, so a client refuses them by name instead of receiving an empty object (lane LM; managed mode runs in the owner).
  'gitDurabilityStore', 'gitEffectStore', 'topologyStore', 'manualLinkStore', 'refreshStore', 'groupPublishStore']);

export const OWNER_IPC_ROUTES: Readonly<Record<RustEngineMember, OwnerIpcRoute>> = Object.fromEntries(
  Object.keys(RUST_ENGINE_MEMBERS).map(member => [member, LOCAL.has(member) ? 'local' : REFUSE.has(member) ? 'refuse' : 'forward']),
) as Record<RustEngineMember, OwnerIpcRoute>;

/**
 * Option keys whose function value is a void notification a client may receive back from the owner: the search
 * metadata hooks (SearchOpts, and `cjkKeyword.onMeta` / `onStatementBudget` of engine-sql/cjk-search.ts) and the
 * backfill progress `tick` of backfillSearchVectors (reindex-search-vector). The owner sends each notification before
 * the call's result, so the caller sees it before its promise settles.
 */
export const OWNER_IPC_CALLBACK_KEYS: ReadonlySet<string> = new Set([
  'onVectorPoolMeta', 'onKeywordIncomplete', 'onMeta', 'onStatementBudget', 'tick',
]);

/**
 * Positional arguments that are void notifications, by member: the argument index of each. ensureFactsKeywordIndex's
 * `notice` line hook (reindex-search-vector prints it) is the only one.
 */
export const OWNER_IPC_CALLBACK_ARGS: Readonly<Partial<Record<string, number>>> = { ensureFactsKeywordIndex: 1 };

/**
 * Forwarded members a remote caller (an agent-facing MCP request, a non-application submission authority, a remote
 * verified writer) may send to the owner: each only reads. Every other member, a write or anything not listed here
 * (executeRaw, lock and lease calls, settings), is refused for a remote caller at the client with
 * `engine_capability_missing` before it is sent, because the owner would run it with the owner's own authority: the
 * call does not carry the caller's remote flag, submission authority or verified writer. A new member is a write here
 * until it is added. A local caller sends every forwarded member as before.
 */
export const OWNER_IPC_REMOTE_HAND_READS: ReadonlySet<string> = new Set([
  'aliasCanonicalRefs', 'cosinesByChunkIds', 'countChunklessPagesWithContent', 'countEmbeddingHeldPages',
  'countKeywordPages', 'countOnboardSignal', 'countPagesBy', 'countPendingProjectionPages', 'countStaleChunks',
  'countStaleFrontmatterKeyPages', 'countStalePagesForExtraction', 'countStaleTakes', 'countUnconsolidatedFacts',
  'discoverOntologyDimensions', 'findAnomalies', 'findByTitleFuzzy', 'findCandidateDuplicates', 'findDuplicatePage',
  'findDuplicatePages', 'findOntologyConflicts', 'findOrphanPages', 'findPages', 'findPagesByTitles',
  'findTrajectory', 'generatedPagesIn', 'getAdjacencyBoosts', 'getAllSlugs', 'getBacklinkCounts', 'getBacklinks',
  'getCalibrationCurve', 'getCalleesOf', 'getCallersOf', 'getChunkPage', 'getChunkWindows', 'getChunks',
  'getChunksWithEmbeddings', 'getConfig', 'getConfigValues', 'getContentFlagsByPageIds', 'getEdgesByChunk',
  'getEffectiveDates', 'getEmbeddingsByChunkIds', 'getFactsHealth', 'getHealth', 'getIngestLog', 'getLastSeen',
  'getLinks', 'getOnThisDay', 'getOntology', 'getPage', 'getPageSealState', 'getRawData',
  'getRecentSalience', 'getSalienceScores', 'getScorecard', 'getSince', 'getSource', 'getSourceStrictness',
  'getStats', 'getTags', 'getTimeline', 'getTimelineForDate', 'getUnverifiedExtractionPageIds',
  'getVersions', 'hasNonOwnerAccessHolder', 'hasNotifierCoverage', 'hasSupersedeEdges', 'hasUnsealedPages', 'isFolderRestricted',
  'listActiveTakesForPages', 'listAllPageRefs', 'listAllSources', 'listChunklessPagesWithContent', 'listConfigKeys',
  'listCorpusSample', 'listEmbeddingStateRows', 'listEnrichCandidates', 'listEntityKeyRows',
  'listEvalCaptureFailures', 'listFactsByEntity', 'listFactsBySession', 'listFactsKeyset', 'listFactsSince',
  'listFilesForPage', 'listIdentityDecisions', 'listKnownNames', 'listLinkSources', 'listPages', 'listPrefixSampledPages',
  'listRestrictedIdentityMembers', 'listSourceLocalPaths', 'listStaleChunks', 'listStaleFrontmatterKeyPages',
  'listSupersessions', 'listTakes', 'livePageIdsAt', 'loadContradictionsTrend', 'pageCollapseFacts', 'pagesLinkingTo',
  'projectionRebuildProgress', 'readCycleLocks', 'readEmbeddingStateCounts', 'readHeldCoverageRows',
  'readLedgerSource', 'readLocalWriterRow', 'readManagedModeRows', 'readManifest', 'readPageSnapshot',
  'readPageSnapshotsBatch', 'readPersistenceBrainId', 'readProjectionReadiness', 'readProjectionReadinessGeneration',
  'readSegmentDerivations', 'readSegmentTexts', 'readTransactionSettings', 'relationalChainHop', 'relationalFanout',
  'resolveAliases', 'resolveCaseSensitiveAliases', 'resolveSlugWithAlias',
  'resolveSlugs', 'resolveSlugsByPaths', 'searchKeyword', 'searchKeywordPages', 'searchTakes',
  'searchTakesVector', 'searchTitles', 'searchVector', 'slugsEndingIn', 'supersedingPageSlugs', 'traverseGraph',
  'traversePaths', 'traversePathsDetailed',
]);

/**
 * Typed reads (owner-ipc/typed-member-classes.ts) a remote caller may send: each one is added by name once a served
 * parity file proves it on both multi-user routes (ruling A, batch 1). Since K the brain server runs a remote-marked
 * read under the caller's record with the remote flag on, exactly as an in-process remote call runs, so the answer is
 * the in-process one. The hand list above is frozen; a new remote read goes here (test/rust-owner-ipc-remote.test.ts).
 */
export const OWNER_IPC_REMOTE_TYPED_READS: readonly string[] = [
  // mcp-get-tags: a remote get_tags quotes the tags of a quoted page.
  'listPageQuoteTiers',
  // write-request-reads: a remote caller reads its own write receipts and a memory proposal's state.
  'readWriteRequest', 'listWriteRequestRows', 'readMemoryProposal',
  // search-caller-refusals: a remote fuzzy get_page drops the private-only candidates in its snapshot (ops/pages.ts).
  'readPrivateOnlySlugs',
  // The remote reads the remote-write files make once their writes cross (batch 3): admin-counts, credential-grant-writes,
  // fence-row-trust, owner-write-privacy, page-mutation-reads, plain-member-writes, query-filters, remote-access-matrix,
  // remote-links, source-scope-reads, takes-prepare, timeline-add, unbound-claim, world-only-spelling-read,
  // write-request-cancel. Each is a typed read the server runs under the caller's record with the remote mark.
  'computeFactFingerprints', 'filterPageIdsByFrontmatter', 'findExactSlug', 'getWorktreeBinding', 'hasGuestSource',
  'listContestedProposalPairs', 'listFactRowsByIds', 'listFactsForRelevance', 'listFactsFromQuotedPages',
  'listFenceHoldRows', 'listFenceRowTrust', 'listHeldFenceCells', 'listOwnerTierFacts', 'listPageRefsByIds',
  'listPageStatusByRef', 'listPagesTitledIn', 'listSharedSkillPackRoots', 'listSlotRows', 'matchSavedFacts',
  'pageAwaitsRederive', 'readAccessTokenWriteGrant', 'readAdmissionSource', 'readAdmittedPageRefs',
  'readFenceOverlayRows', 'readHeldPageRows', 'readIdentitySiblingCandidates', 'readJournalLimitRows',
  'readLinkContextMatches', 'readLinkContextOriginPages', 'readOAuthClientWriteGrant',
  'readOwnerOnlySourceConfig', 'readPageTrustRows', 'readRowTrustRows', 'readSourceIncarnationArchived', 'readSourceMembership', 'readSourceRow',
  'readStoredSlugSpellings', 'readWriteRequestsByRequestIds', 'readWriteVisibilityProbe', 'readWriterSlugFence',
  'sharedSkillPackTablePresent', 'wordLexemes',
  // A remote search re-checks a keyword hit on its visible text by the engine's full-text match (search/evidence.ts).
  'matchTextsToWebsearch',
  // Lane 2b member refusals (cli-reads-ops, caller-typed-reads, mention-coverage): the typed reads not already listed above.
  // cli-reads-ops: a remote whois by phone number lists its candidates under the caller's excludePrivate.
  'listExactIdentityCandidates',
  // caller-typed-reads: the remote facts delta reads each fact's provenance.
  'listFactProvenance',
  // mention-coverage: a world-only caller's backlinks and coverage, under the caller's referrer scope.
  'listReferrerTargetSources', 'readMentionIndexStatus', 'countLivePagesInSource', 'countReferrerRows',
  'readReferrerPageDetails', 'readReferrerRows',
  // entity-variants, labelled-only-reads (served, both routes): a remote entity reads its card rows and ranks title
  // variants without a private one; a remote get_versions reads each version's reason writers.
  'readEntityCardRows', 'rankEntities', 'listNameVariantCardCandidates', 'readVisibleVariantPages',
  'listVisibleNameVariantCandidates', 'readRetirementHop', 'readEntityAliasRows', 'readRankCoverage', 'readReferrerTargetCounts',
  'listVersionReasonWriters',
  // Ask B (test/rust-served-quoted-history-guards.serial.test.ts, served, both routes): the
  // recall fence's quoted page matches and a remote get_versions' page rows, which name pages with no page-policy predicate.
  // The server runs each and cuts its rows to the pages the caller may read (served/remote-output-guard.ts).
  'listFactQuotedPageMatches', 'readVersionHistoryPageRows',
  // served-remote-feedback-record (served, both routes): a remote search, query, recall and think read each result page's
  // learned feedback weight (search/feedback-boost.ts) when feedback is on. The server serves it only when every id names a
  // page the caller may read (served/remote-member-policy.ts PAGE_ID_GUARDS).
  'readPageFeedbackWeights',
  // served-remote-delta-session: a stateful remote delta reads its own session cursor row. The server serves it only for the caller's
  // own source and session namespace (served/session-state-policy.ts).
  'readDeltaSessionRow',
  // S4 (retrieval), served-remote-resolve: a remote query, search, recall, traverse_graph and memory_recall resolve a named entity
  // (title, bare-name prefix family, same-name siblings, a meeting's title seed, a chain anchor, the entity anchor's titles),
  // ask which sources the caller cannot read, and read their source configs.
  'readPageTitle', 'readPageTitlesById', 'readPrefixCandidates', 'readPrefixDirs', 'readPrefixTitleMatches',
  'readSiblingGroupRows', 'readSeedTitleSlugs', 'resolveChainAnchorRows', 'readSourcesNotReadable', 'readScopeSourceConfigs',
  // S4 (retrieval), served-remote-entity-context: a remote entity card reads its referrer groups, record pages and text
  // mentions; context_pack reads the trust generation; volunteer_context reads its reflex pages (privacy narrowed by
  // remote-member-policy.ts) and live keys and its usage counts.
  'readReflexPages', 'readReflexLiveKeys', 'readVolunteerUsage', 'readTrustGeneration',
  'readReferrerGroupRows', 'readReferrerRecordCandidates', 'readReferrerRecordPages', 'readTextMentionPages',
  // backlinks-hidden-target, count-pages-untrusted, mention-coverage-private (served, both routes): a remote get_backlinks
  // with an unknown type names its referrers' observed types, and its coverage counts the pages due since the last mention
  // count. The server sets both reads' scope (served/remote-arg-scope.ts): granted sources only, the caller's page policy on.
  'readReferrerTypes', 'countMentionDueSince',
  // guest-promote (served, both routes): a remote get_page of a guest note stamps it after reading which of the pages it
  // names the caller may read; the server sets that read's scope (served/remote-arg-scope.ts).
  'readGuestRefPages',
  // S4 (retrieval), served-remote-segmented: a remote get_page and get_versions of a segmented page read its head and its
  // version body sizes (page-id guarded, remote-member-policy.ts); search reads the regions of a page with more than two
  // hits; search_exact scans a batch of pages for a phrase.
  'readSegmentedPageHead', 'readSegmentedVersionBodyBytes', 'readSegmentRegions', 'scanExactBatch',
  // served-remote-context-reads: a remote get_write_attribution on a page names its first writer from the page's oldest
  // version (readOldestVersionAttribution answers only a page id the caller may read) and names each writer
  // (readWriteAttributionNames, whose request and principal ids the server checks: served/remote-identity-scope.ts).
  'readOldestVersionAttribution', 'readWriteAttributionNames',
  // served-remote-g1-search-probes (lane L3 S4, group 1): a remote search or query probes the page types of its `types` filter
  // and the target of its explain_target before it ranks, under the caller's read scope.
  'probePageTypes', 'probeTargetRows',
  // served-remote-g1-exact-scan: a remote search_exact steps a timed-out batch one page at a time; remote-member-policy.ts wraps
  // this member in the output-aware guard (served/remote-scan-guard.ts), so a remote caller is handed only a readable page.
  'nextLivePageAfter',
  // served-remote-g1-facts-recall: the slot-history arm of a remote query names its entity from the pool's unbacked name keys or
  // from its readable page; both read under the caller's pool policy, as a recall's listSlotRows does.
  'listPoolUnbackedKeys', 'listReadablePageSlugs',
  // served-remote-g1-facts-recall: a remote search stems the name heads of its saved facts (a pure function of its arguments).
  'matchHeadStems',
  // ... and a remote recall naming an entity checks the pool's entity pairs for namesakes before it ranks.
  'listPoolEntityPairs',
  // ... and a remote recall reads the whole rows of its ranked fact ids under the same pool policy (#10225's second read). The store
  // never applied that policy to a client-chosen scope: the server sets it (served/remote-pool-scope.ts, as for every pool read).
  'listPooledFactRows',
  // follow-up B: a remote memory_recall dates the facts it read and flags its own member-page facts;
  // served/remote-fact-guard.ts refuses the call unless every fact id names a fact the caller may read (memory-recall-dates).
  'readFactWrittenDates', 'readOwnMemberFactIds',
  // ... and a remote query that matches facts dates their evidence under its read policy (readAdmittedPageDateFields).
  'readAdmittedPageDateFields',
  // ... and stamps the claims its matched facts supersede by reading the typed claim facts held on its result pages.
  'listTypedClaimFactsAtPages',
  // served-remote-g1-brief: a remote context_pack pull on a counterparty reads its entity page, its newest timeline entry or the
  // lines its newest revision added (readBriefPageVersions answers only a page id the caller may read).
  'readBriefEntityPages', 'readBriefEditPage', 'readBriefTimelineEntry', 'readBriefPageVersions',
  // served-remote-g1-body: a remote search over a segmented page reads its body manifest for evidence windows (the page-id guarded members
  // answer only a page the caller may read), and a segmented lead under a withdrawal is struck through the pure fence-line normalization.
  'readBodyManifestRows', 'readBodyManifestMeta', 'normalizeFenceLines',
  // served-remote-g1-belief-links: a remote delta with beliefs pages the ledger's history (the remote filter runs in readBeliefHistoryPage,
  // after the raw rows return), keeps a link only when its page lifetimes are visible, and places the window in the coverage events.
  'readBeliefHistoryRows', 'listVisibleBeliefLifetimes', 'readBeliefCoverageEvents',
  // served-remote-g1-link-notes: a remote entity card notes the relationships a page ended (a private target or origin is left out under
  // excludePrivate), and a record continuation of get_backlinks reads its referrers' amends and supersedes links and page status.
  // Both operations also needed members no group served yet (readReferrerGroupRows, readReferrerTypes), so the proof calls the loaders.
  'listRelationshipNoteRows', 'listRecordMetadataRows',
  // served-remote-g1-household-members: a remote household_due reads the member each stored reader names (readAccessMembers by id only;
  // served/remote-identity-scope.ts refuses the list and email forms and answers the caller's own row or a member a readable page names). The operation also needs listActiveAccessMembers (brainServes),
  // which no group serves yet.
  'readAccessMembers',
  // served-arg-reads-entity, served-arg-reads-facts, served-arg-reads-search, served-arg-reads-relaxed (served, both routes):
  // the reads whose scope comes from arguments the client chose: the entity card and identity list, the fact recall and
  // dedup reads, the exact-phrase rescan, the relational name lookups, open loops, pinned questions and the page-lead
  // overlay's global purges. A server guard sets the scope of the group-A reads (served/remote-arg-scope.ts ARG_SCOPES);
  // each other read answers at in-process parity with no server guard (test/fixtures/served-member-lists/a1-arg-guards.tsv,
  // which lists the members that still have none). The hit reads (served/remote-hit-scope.ts) and the fact pool reads
  // (served/remote-pool-scope.ts, which also sets the scope of listPooledFactRows, listSlotRows, listFactsForRelevance and
  // matchSavedFacts) are group-C and group-E scopes of ARG_SCOPES.
  'countInboundLinks', 'countUncomparableFacts', 'countWorldFacts', 'findExactBasenameCandidates', 'listCallOffCueFacts',
  'listCorePageRows', 'listEntityIdentityRows', 'listExactRescanChunks', 'listFactHoldingRefs', 'listFactSourcePages',
  'listGlobalPurgeWithdrawals', 'listLivePageTitles', 'listNameVariantCandidates', 'listNearestFacts', 'listOpenLoops',
  'listPageAliasNames', 'listPendingCoreEditNotices', 'listPinnedQuestions',
  // served-remote-search-reads, served-remote-context-reads (both routes): the reads a remote search, query, exact search,
  // context pack, write attribution, recall, guest read and household mark make. readPageDateFieldsByIds and
  // readGuestMarks also pass the page-id guard (served/remote-member-policy.ts). readGuestRefPages (served,
  // test/rust-served-guest-refs.serial.test.ts) runs under its server guard (served/remote-arg-scope.ts ARG_SCOPES).
  'readEntityAnchoredPages', 'readEntityIdentityIdsForPages', 'readEntityInboundEdges',
  'readEntityNewestFacts', 'readExactSnippetChunks', 'readFactCacheWatermark', 'readFactsEmbeddingColumn',
  'readFolderAccess', 'readGuestMarks', 'readGuestRefPages', 'readHeldHitRows', 'readLiveSlugs', 'readLongPageSizes',
  'readNotifierStatusRows', 'readPageAliasRows', 'readPageDateFieldsByIds', 'readPageHiddenFromCaller', 'readAnyPageHiddenFromCaller',
  'readPageReferenceDate', 'readPageRevisionAttribution', 'readPageSynopses',
  // served-remote-write-requests, served-remote-watches (both routes): the reads behind a remote get_write_request (the
  // checkpoint-timeout index states, the request's effects and, with applied: true, the write watermark), list_write_conflicts,
  // get_write_attribution of a row and list_watches. Each is scoped by an argument the client chose
  // (test/fixtures/served-member-lists/a1-arg-guards.tsv), except the index states, which carry no row data.
  'listDriftConflictGroups', 'listWakeWatches', 'readDriftConflictBounds', 'readDriftConflictDetails', 'readRequestEffects',
  'readRequestIndexStates', 'readRowAttribution', 'readWriteWatermarkRow',
  // served-remote-oauth-principal (both routes): the principal-keyed grant reads of a remote get_skill_policy (authorizeSkillRead and
  // assertStoredSkillCapability) and of the membership operations' member authority. Each takes the principal id the caller's own claim
  // names and answers at in-process parity (test/fixtures/served-member-lists/a1-arg-guards.tsv).
  'readAccessTokenMemberGrant', 'readAccessTokenReceiptGrant', 'readOAuthClientMemberGrant', 'readOAuthClientReceiptGrant',
  'readSharedSkillPolicyRow',
];

/**
 * Members that never cross the wire for a remote caller, each with its reason. The remote read list guard fails when
 * any of these is added to OWNER_IPC_REMOTE_READS.
 */
const SECRET_STORE = 'the secret store: its entries, MACs and spans locate secret values in the brain';
const CREDENTIALS = 'credential material: token and code hashes, challenges and credential rows';
const READ_LOG = 'the access read log: who read which page, a privacy record of other callers';
const DECIDE = 'the decide store: the owner\'s paid-provider spend, proposals and calibrations';
export const OWNER_IPC_REMOTE_DENY: Readonly<Record<string, string>> = {
  readCommitLog: 'the commit log lists every key family\'s write ids and origins, across all callers',
  lastCommitPosition: 'a commit position from the log; the served side answers positions from the store itself',
  listEntityFactsInCommitOrder: 'fact ids in commit order, before any visibility filter; a remote caller reads facts through the filtered reads',

  beginSnapshotRead: 'opens a snapshot on the server that outlives the call; not a plain read (inside a transaction the caller holds it may cross: OWNER_IPC_REMOTE_TXN_SETTINGS)',
  readStoredBodyBytes: 'the stored body bytes before any visibility or quoting is applied',
  readPageBodySizes: 'body sizes of every page, private ones included, reveal what exists',
  readFieldUsageSamples: 'samples frontmatter values across every page, private ones included',
  listFiles: 'host filesystem paths of the brain\'s files',
  getCodeTraversalCache: 'a host-side cache of code traversal results, not a brain read',
  ...Object.fromEntries(['findSecretEntryByMac', 'secretEntryExists', 'readSecretEntry', 'listSecretOccurrences', 'listSecretEntrySummaries',
    'countSecretsByRule', 'listAllowedSecretMacs', 'listSecretKeysInUse', 'readSecretStoreSnapshot', 'listSecretHoldingPages',
    'countUnreferencedSecretEntries', 'listPageSecretOccurrences'].map(m => [m, SECRET_STORE])),
  ...Object.fromEntries(['readActiveAccessTokenByHash', 'readOauthCodeChallenge', 'readOauthCodeForUpdate', 'readOauthRefreshTokenForUpdate',
    'readAccessCredentials', 'listOwnerCredentialRows', 'listAttestCredentialRows'].map(m => [m, CREDENTIALS])),
  ...Object.fromEntries(['readAccessReadLog', 'listAccessReadPageRefs', 'readAccessReadsOfPages', 'tallyAccessReadsOfPages'].map(m => [m, READ_LOG])),
  readOauthClient: 'the OAuth client row of any client id; a remote caller\'s credential checks run in the owner process',
  readOwnerOnlySourcesPresent: 'whether any owner-only source exists, the server\'s privacy probe; a refusal reads as present (fails closed)',
  ...Object.fromEntries(['readDecideState', 'dailyDecideSpend', 'listDecideSpendBySlot', 'listDecideReceiptStats', 'getDecideProposal',
    'listDecideProposals', 'getDecideReviewProposal', 'listDecideCalibrations', 'getDecideCalibration'].map(m => [m, DECIDE])),
  readSharedSourceRows: 'every live source\'s config, guest flag and owner list across all callers; the remote grant and personal-source checks need a server-side scoped form',
  listSourceRecords: 'every source\'s local_path and config across all callers, with no caller filter; sources_list filters its listing in the client after the whole registry crossed, and the remote rank_entities coverage read takes every source id; a caller-scoped listing must exist before this is served',
  // Lane L3 slice S4, args-scoped and unscoped reads that carry no privacy argument at all: the server cannot narrow them to what the caller may read.
  countPagesDueForMentions: 'counts every live page due for mention scanning, private pages included, with no privacy predicate',
  countPagesDueForMentionsAt: 'counts every live page due for mention scanning and reads the store clock with it, private pages included, with no privacy predicate (its caller saves the count on the status row)',
  countSourcePages: 'the page count of a source includes the private pages of an allowed source, so it reveals how many exist',
  findFuzzyEntityCandidates: 'returns the five live pages of a source nearest a title, private ones included, with no privacy argument',
  getJob: 'returns the whole job row, the private queue owner token included, before the owner fence and the redaction',
  hasChunkImageVectors: 'an existence test over every chunk of the brain, private pages included, with no privacy argument',
  listGoogleSourceMembers: 'the Google account of every source and bound member ids across the brain, with no scope',
  // Lane L3 S5: reached only by a write, a queue maintenance step or a host command, never by a remote read as a client frame.
  listUnreviewedJobs: 'the submission authority of every live job, whoever queued it; only the worker and queue maintenance read it',
  lockLegacyAccessTokens: 'token_hash of every legacy access token under an exclusive token-row fence; only auth migrate-legacy, a write the owner runs, reads it',
  readLiveOauthClients: 'client_secret_hash of every live OAuth client; only client registration and grant writes, which run on the owner, read it',
  readSharedSkillDeliveryBatch: 'a lock read keyed by a delivery token; only sync_brain, which a remote caller cannot send, reads it',
  readSharedSkillMember: 'an exclusive read of a whole membership row; only join_brain and sync_brain, which a remote caller cannot send, read it',
  // Lane L3 slice h0: hand reads that read the whole brain with no scope a server can narrow.
  getAllConfig: 'the whole config table of the brain, across every caller; a remote read\'s config snapshot falls back to per-key reads when it is refused (config-snapshot.ts)',
  // Hand reads that read across every caller with no scope a server can narrow, and that no remote operation reaches
  // (lane L3 slice h0: the call graph from every remote-reachable operation, without name fallbacks, and the served flow trace).
  batchLoadEmotionalInputs: 'emotional-weight inputs of any page the client names, private pages included, with no privacy or source filter',
  getChunkReuseRows: 'the chunk reuse rows of an import, an internal of the import path; no remote operation reads them',
  getContradictionCacheEntry: 'a cached contradiction verdict over two chunks, keyed by hashes, with no page binding; no remote operation reads it',
  getDreamVerdict: 'a dream-cycle verdict for a host file path; no remote operation reads it',
  getFile: 'a stored file row by host storage path, with no page-policy check; no remote operation reads it',
  listEvalCandidates: 'the captured queries of every caller; no remote operation reads them',
  listStalePagesForExtraction: 'the extraction backlog across every page, private ones included; no remote operation reads it',
  listStaleTakes: 'the stale takes across every page, private ones included; no remote operation reads them',
  sumStaleChunkChars: 'a maintenance sum over every stale chunk, private pages included; no remote operation reads it',
  // Hand reads that no src file outside the engine implementations calls, so no remote operation reaches them (the
  // served proof inventory's exclusion candidates). Refused by name instead of guarded.
  getPageTimestamps: 'the timestamps of any slug the client names, with no source or privacy filter; no remote operation reads them',
  getTakeEmbeddings: 'the embeddings of any take id the client names, with no page binding; no remote operation reads them',
  resolveSlugWithAliasDetailed: 'resolves any slug or alias, private pages included unless the client asks otherwise; no remote operation reads it',
  searchKeywordChunks: 'a chunk keyword search whose privacy and sources come from the client; only the shadow compare names it, and no remote operation reads it',
  // Merge-4 sync (rust-engine/main b842a54c4e): typed twin reads main added that a remote get_page and search collapse reach.
  // Each stays refused for a remote caller until a server guard narrows it to what the caller may read.
  readPageTwinCandidates: 'the id, source, source path and URI of every page with a slug the client names, and its source\'s host local_path and last commit; excludePrivate drops only private pages, not pages another member\'s readable_by withholds (a remote unscoped get_page reaches it)',
  readPageTwinMeta: 'the source, source path and URI of any page id the client names and its source\'s host local_path and last commit, private and deleted pages of other callers included, with no page-policy predicate (a remote search collapse reaches it)',
};

/**
 * Engine members that write and that a remote caller may still send, over the served wire only (ruled 2026-11-26): the
 * usage stamp a remote read makes in process too (last-retrieved.ts bumpLastRetrievedAt), best-effort and idempotent, and
 * the retrieval event a remote answer records for its caller (feedback/record.ts, via `insertRetrievalEvents`). The brain
 * server stamps only page ids the caller may read and refuses the call otherwise, and stores an event only for the client
 * its call frame claims, only for pages and links the caller may read, and never over another client's answer id
 * (served/remote-member-policy.ts; the claim is member-claim.ts). A stateful remote delta also writes its own session
 * cursor (`upsertSessionState`) and runs the session GC a first wake runs (`ageOutSessionState`, `capSessionStatePerClient`):
 * the server writes only the caller's own source and session namespace, and the GC only with delta's own arguments
 * (served/session-state-policy.ts). None is a read: all stay out of OWNER_IPC_REMOTE_READS, and
 * test/rust-owner-ipc-remote.test.ts pins this list to exactly these members.
 */
export const OWNER_IPC_REMOTE_SIDE_WRITES: ReadonlySet<string> = new Set([
  'bumpPageRetrievals', 'insertRetrievalEvents',
  // A stateful remote delta keeps its session cursor: it writes the cursor row and runs the session GC a first wake runs. The brain
  // server binds each to the caller's own source and session namespace (served/session-state-policy.ts).
  'upsertSessionState', 'ageOutSessionState', 'capSessionStatePerClient',
]);

/**
 * Members a remote caller may send only on a transaction it holds (the served wire's `txn`), never outside one: each
 * sets that transaction and nothing beyond it. `beginSnapshotRead` makes the caller's own transaction one snapshot, or
 * read-only; the transaction ends with the caller's commit or rollback, so the snapshot never outlives it. A remote
 * fuzzy get_page reads its candidates this way in process (ops/pages.ts). Outside a transaction it stays on
 * OWNER_IPC_REMOTE_DENY; test/rust-owner-ipc-remote.test.ts pins this list to exactly this one member.
 */
export const OWNER_IPC_REMOTE_TXN_SETTINGS: ReadonlySet<string> = new Set(['beginSnapshotRead']);

/**
 * Forwarded members a remote caller may send to the owner: the frozen hand list and the typed additions above. Every
 * other member, a write or anything not listed, is refused for a remote caller before it is sent.
 */
export const OWNER_IPC_REMOTE_READS: ReadonlySet<string> = new Set([...OWNER_IPC_REMOTE_HAND_READS, ...OWNER_IPC_REMOTE_TYPED_READS]);

/** The capability family a member belongs to, for the refusal's `reason`. */
function memberCapability(member: string): Capability {
  const cls = (RUST_ENGINE_MEMBERS as Record<string, string>)[member];
  return (cls === undefined || cls === 'implemented' ? 'raw_sql' : cls) as Capability;
}

/** A member (or one of its arguments) that cannot run from a client process; nothing ran. */
export function ownerIpcRefusal(member: string, why: string): OperationError {
  const capability = memberCapability(member);
  return opError('engine_capability_missing',
    `${member} cannot run from a second process on this brain: ${why}, so nothing ran.`,
    'Run it in the process that owns the brain (for example through gbrain serve tools), or stop the owner process and run it again.',
    { reason: capability, detail: `member=${member} capability=${capability} outcome=none written=nothing via=owner_ipc`,
      why: 'Another process owns this brain and this process reaches it over the owner socket. Transactions and callbacks do not cross that socket, and a page write, a memory write or an import opens a transaction, so it cannot run from this process yet.' });
}

/** True when `member` only reads, so a rerun cannot repeat a write. */
export function ownerMemberOnlyReads(member: string): boolean {
  return OWNER_IPC_REMOTE_READS.has(member) || OWNER_IPC_LOCAL_ONLY_READS.has(member);
}

/**
 * The advice for a call whose answer never came back after it was sent (cancel, deadline, owner gone): the owner does
 * not stop a started call, so a write may have committed. A rerun is advised only when nothing can have been written
 * (a read, or a write whose entry says a rerun repeats nothing); otherwise the advice names the read that confirms the
 * write (confirming-reads.ts). A write with no entry gets the most general read.
 *
 * The owner holds that read back while the earlier call still runs (server.ts, orphans), so the read answers only
 * after the call has ended, committed or not, and what it finds is final. A read that cannot wait that long ends
 * `owner_unavailable` (`earlier_call_running`) and tells nothing.
 */
export function confirmingReadAdvice(member: string): string {
  if (ownerMemberOnlyReads(member)) return `Before you rerun ${member}: it only reads, so nothing was written and running it again is safe.`;
  const read = OWNER_IPC_CONFIRMING_READS[member] ?? OWNER_IPC_WHOLE_OP_CONFIRMING_READS[member] ?? 'a read of every row the call writes';
  if (read.startsWith('nothing:')) return `Before you rerun ${member}, there is ${read}.`;
  const note = OWNER_IPC_CONFIRMING_NOTES[member];
  return `Before you rerun ${member}, run ${read} to see whether it committed; rerun it only if it did not. `
    + `The owner answers that read only after the earlier ${member} call has ended, so what it finds is final.`
    + (note ? ` ${note}` : '');
}

/**
 * A call that waited behind an earlier write the owner still runs (its caller may have timed out, cancelled or
 * closed its connection), and reached its own deadline there. It never ran. It is the read that
 * would confirm the earlier write, so until that write ends whether it committed is not known: this is not `not_sent`
 * and not a reason to rerun the write.
 */
export function ownerEarlierCallRunning(member: string, earlier: string, ms: number): OperationError {
  return opError('owner_unavailable',
    `${member} did not run within ${ms} ms: the brain's owner holds it back while an earlier ${earlier} call still runs. Until that call ends, whether it committed is not known.`,
    `Wait for the earlier ${earlier} call to end, then run ${member} again; its answer is final then. Do not rerun ${earlier} before that read answers. If it never ends, check the owner process log.`,
    { reason: 'earlier_call_running', retryable: false,
      detail: `member=${member} via=owner_ipc earlier=${earlier} deadline_ms=${ms} sent=true ran=false`,
      why: 'The owner does not stop a store call it started, so a write whose caller timed out or cancelled can still commit. A read that confirms it waits until it has ended, so an empty answer can never come from a write that is about to commit.' });
}

/**
 * Multi-user Rust only: the owner is handing the brain over (it is closing) and did not start this call, so nothing of
 * it ran. The client runs the election again and sends the call to the next owner (client.ts), which is safe for a write
 * too. Reason `owner_handoff`, retryable.
 */
export function ownerHandoff(member: string, ownerPid: number | null): OperationError {
  return opError('owner_unavailable',
    `The process that owns this brain${ownerPid ? ` (pid ${ownerPid})` : ''} is handing it over and did not start ${member}, so nothing of it ran.`,
    'The client sends it to the next owner by itself; if this reaches you, run the command again.',
    { reason: 'owner_handoff', retryable: true, detail: `member=${member} via=owner_ipc owner_pid=${ownerPid ?? 'unknown'} sent=true ran=false`,
      why: 'In multi-user mode an owner that exits answers every call it has not started with this refusal before it closes, and finishes the ones it started, so the next owner can take the rest.' });
}

/** True for the refusal `ownerHandoff` gives: the call never ran. */
export function isOwnerHandoff(error: unknown): boolean {
  return error instanceof OperationError && error.code === 'owner_unavailable' && (error as { reason?: unknown }).reason === 'owner_handoff';
}

/** The owner went away. `sent` says whether the owner may have started the call (its outcome is then unknown). */
export function ownerGone(member: string, ownerPid: number | null, sent: boolean): OperationError {
  const who = ownerPid ? `The process that owns this brain (pid ${ownerPid})` : 'The process that owns this brain';
  return opError('owner_unavailable',
    sent
      ? `${who} exited or closed its socket before it answered ${member}; a write may or may not have committed.`
      : `${who} exited or closed its socket, so ${member} was not sent.`,
    sent
      ? `${confirmingReadAdvice(member)} With no owner running, this process opens the brain itself.`
      : 'Run the command again: with no owner running, this process opens the brain itself.',
    { reason: sent ? 'outcome_unknown' : 'not_sent', retryable: !sent || ownerMemberOnlyReads(member),
      detail: `member=${member} via=owner_ipc owner_pid=${ownerPid ?? 'unknown'} sent=${sent}`,
      why: 'This process reached the brain through the owner process, which went away. A call in flight ends here because the owner may have started it; the next call of a long-lived engine runs the election again, so this process becomes the owner or a client of the new one.' });
}

/**
 * The call's deadline passed before it finished. `stage` says how far it got: `queued` (it waited in the owner queue and
 * never ran), `not_sent` (it never left this process) or `sent` (the owner may have started it). A call the owner
 * already started is not interrupted: the store does not observe the abort, so a write can still commit after this
 * error: a sent call ends `owner_unavailable` with reason `outcome_unknown`, retryable only for a read, and names the
 * read that confirms a write. A call that never ran keeps `timeout`.
 */
export function ownerCallTimeout(member: string, ms: number, stage: 'queued' | 'not_sent' | 'sent'): OperationError {
  const detail = `member=${member} via=owner_ipc deadline_ms=${ms} queued=${stage === 'queued'} sent=${stage !== 'not_sent'}`;
  if (stage !== 'sent') {
    return opError('timeout',
      stage === 'queued'
        ? `${member} did not start within ${ms} ms on the brain's owner: it waited in the owner queue and never ran.`
        : `${member} reached its deadline before it was sent to the brain's owner, so it never ran.`,
      'Retry the same call; it waits again within its own deadline. If it keeps timing out, the owner process is busy: check its log.',
      { reason: stage === 'queued' ? 'not_started' : 'not_sent', retryable: true, detail });
  }
  return opError('owner_unavailable',
    `${member} did not finish within ${ms} ms on the brain's owner. A call the owner already started is not interrupted, so a write may or may not have committed.`,
    `${confirmingReadAdvice(member)} If calls keep timing out, the owner process is busy: check its log.`,
    { reason: 'outcome_unknown', retryable: ownerMemberOnlyReads(member), detail,
      why: 'The owner process is not told to stop a started store call, so it finishes the call after this process stopped waiting.' });
}

/**
 * The caller's AbortSignal fired. Before the call was sent it never ran: `cancelled`. After it was sent the owner is
 * told to stop it, but a call the owner already started is not interrupted (the store does not observe the abort), so
 * a write can still commit: the outcome is unknown, as for a sent call's timeout, and rerunning the call could repeat
 * the write.
 */
export function ownerCallCancelled(member: string, sent: boolean): OperationError {
  if (sent) {
    return opError('owner_unavailable',
      `${member} was cancelled by its caller after it was sent to the brain's owner. A call the owner already started is not interrupted, so a write may or may not have committed.`,
      confirmingReadAdvice(member),
      { reason: 'outcome_unknown', retryable: ownerMemberOnlyReads(member), detail: `member=${member} via=owner_ipc sent=true`,
        why: 'The owner process is not told to stop a started store call, so it finishes the call after this process stopped waiting.' });
  }
  return opError('cancelled',
    `${member} was cancelled by its caller before it was sent.`,
    'Nothing to do unless the cancel was unexpected; run the call again to repeat it.',
    { detail: `member=${member} via=owner_ipc sent=false` });
}

/** The owner's reply exceeded the frame cap. */
export function ownerResponseTooLarge(member: string, maxBytes: number): OperationError {
  return opError('response_too_large',
    `The owner's answer to ${member} was larger than ${maxBytes} bytes, the most the owner socket carries.`,
    'Narrow the call (a smaller limit or one page at a time) and run it again.',
    { detail: `member=${member} via=owner_ipc max_bytes=${maxBytes}` });
}

export type OwnerIpcProtocolReason = 'version_mismatch' | 'hello_missing' | 'duplicate_id' | 'args_not_array' | 'result_undecodable' | 'claim_invalid';

/**
 * A frame broke the owner protocol (`owner_ipc_protocol`). `member` is the call it refused, or null for the
 * connection's hello. Only `result_undecodable` may follow a call the owner ran; every other reason refuses before any
 * work.
 */
export function ownerIpcProtocol(reason: OwnerIpcProtocolReason, member: string | null, detail: string): OperationError {
  const what = member ?? 'The connection to the brain owner';
  const messages: Record<OwnerIpcProtocolReason, string> = {
    version_mismatch: `${what} was refused: this process and the brain owner speak different owner protocol versions (${detail}), so nothing was sent.`,
    hello_missing: `${what} came before the connection's hello, so the owner did not run it.`,
    duplicate_id: `${what} reused the id of a call still running on this connection, so the owner did not run it.`,
    args_not_array: `${what} sent arguments that are not a list, so the owner did not run it.`,
    claim_invalid: `${what} carried a member claim the owner cannot read (not the claim shape, or more than ${MAX_CLAIM_SOURCES} sources), so the owner did not run it.`,
    result_undecodable: `The brain owner's answer to ${what} could not be read in this process; the owner may have run it.`,
  };
  return opError('owner_ipc_protocol', messages[reason],
    reason === 'version_mismatch'
      ? 'Run the same gbrain version in every process on this brain: upgrade, then restart the older process or gbrain serve.'
      : reason === 'result_undecodable'
        ? 'Read the data again before you retry a write, and report this as a gbrain bug with the code, reason and detail.'
        : reason === 'claim_invalid'
          ? `Narrow the caller's source grant to at most ${MAX_CLAIM_SOURCES} sources and run it again; for any other claim, report this as a gbrain bug with the code, reason and detail.`
        : 'Report this as a gbrain bug with the code, reason and detail; the call did not run.',
    { reason, retryable: false, fix: CODES.owner_ipc_protocol.fix,
      detail: `${member === null ? '' : `member=${member} `}via=owner_ipc reason=${reason} ${detail}`.trim() });
}

/**
 * The member claim (member-claim.ts) a call frame carries, or null when it carries none. A claim `parseMemberClaim`
 * does not read (not the claim shape, or more than MAX_CLAIM_SOURCES sources) throws `claim_invalid`, so the call is
 * refused by name before it runs: read as no claim, every guarded read would answer empty and the caller would lose
 * its data with no error.
 */
export function frameMemberClaim(member: string, raw: unknown): MemberClaim | null {
  if (raw === undefined || raw === null) return null;
  const claim = parseMemberClaim(raw);
  if (claim) return claim;
  const sources = typeof raw === 'object' ? (raw as { allowedSources?: unknown }).allowedSources : undefined;
  const detail = Array.isArray(sources) && sources.length > MAX_CLAIM_SOURCES ? `sources=${sources.length} max=${MAX_CLAIM_SOURCES}` : 'shape=invalid';
  throw ownerIpcProtocol('claim_invalid', member, detail);
}

export type OwnerBusyReason = 'queue_full' | 'inflight_bytes' | 'connections';

/**
 * The owner refused a call or a connection because a bound on its memory was reached (`owner_busy`, retryable): its
 * queue of waiting calls, the bytes of call frames it holds, or its open connections. Nothing ran. `member` is null for
 * a refused connection.
 */
export function ownerBusy(reason: OwnerBusyReason, member: string | null, limit: number): OperationError {
  const what = member ?? 'The connection to the brain owner';
  const messages: Record<OwnerBusyReason, string> = {
    queue_full: `${what} was refused: the brain owner already has ${limit} calls waiting, so it did not run.`,
    inflight_bytes: `${what} was refused: the brain owner already holds close to ${limit} bytes of calls, so it did not run.`,
    connections: `${what} was refused: the brain owner already has ${limit} connections open, so nothing was sent.`,
  };
  return opError('owner_busy', messages[reason],
    'Retry after the calls in flight finish. If it keeps happening, fewer processes or smaller calls on this brain at once help.',
    { reason, retryable: true, fix: CODES.owner_busy.fix,
      detail: `${member === null ? '' : `member=${member} `}via=owner_ipc reason=${reason} limit=${limit}` });
}

export type OwnerPeerRefusedReason = 'peer_uid' | 'socket_owner' | 'socket_mode';

/**
 * The owner socket's other end is not this OS user (`owner_ipc_peer_refused`, not retryable): the owner read another
 * uid from the kernel (`peer_uid`, on either side), or the client found the socket owned by another user
 * (`socket_owner`) or open to group or other users outside a private 0700 directory of this user (`socket_mode`).
 * Nothing was sent or run.
 */
export function ownerPeerRefused(reason: OwnerPeerRefusedReason, detail: string): OperationError {
  const messages: Record<OwnerPeerRefusedReason, string> = {
    peer_uid: 'The other end of the brain owner socket is not this OS user, so the connection was refused and nothing ran.',
    socket_owner: 'The brain owner socket belongs to another OS user, so this process did not connect to it and nothing was sent.',
    socket_mode: 'The brain owner socket can be opened by other OS users, so this process did not connect to it and nothing was sent.',
  };
  return opError('owner_ipc_peer_refused', messages[reason],
    reason === 'peer_uid'
      ? 'Run every gbrain process on this brain as the same OS user.'
      : 'Stop the process that made the socket (gbrain doctor names the owner pid), check the brain directory belongs to you, then run the command again.',
    { reason, retryable: false, fix: CODES.owner_ipc_peer_refused.fix, detail: `via=owner_ipc reason=${reason} ${detail}`.trim() });
}
