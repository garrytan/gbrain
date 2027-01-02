/**
 * The doctor check registry (refactor wave 1, W4 doctor): every entry
 * `gbrain doctor` runs, in run order. The order is the output order of
 * `gbrain doctor --json` and is pinned by the W0 registry golden
 * (test/doctor-registry-golden.test.ts); categories come only from
 * src/core/doctor-categories.ts (test/doctor-registry.test.ts fails on an
 * uncategorized entry name or emitted check).
 *
 * Execution groups, in order:
 *   1. Filesystem-first entries: run with or without an engine and under
 *      `--fast`. The resolver-health entry applies `--fix` before it scans.
 *   2. The connection lane: the synthesized `connection` check when there is
 *      no engine, then STOP when `--fast` or no engine.
 *   3. The live connection check, then STOP when it failed.
 *   4. DB entries: each reads `connectedEngine(ctx)`.
 *
 * To add a check: put a `{ name, emits, run }` entry in the topic module
 * under ./checks/, add it here at the position its output should take, and
 * categorize every emitted name in src/core/doctor-categories.ts.
 */

import { resolverHealthEntry, retrievalReflexEntry, skillConformanceEntry } from './checks/skill-group.ts';
import { skillHealthEntry } from './checks/skill-health.ts';
import { skillSaveHooksEntry } from './checks/skill-save-hooks.ts';
import { skillFollowHealthEntry } from './checks/skill-follow-health.ts';
import {
  bootstrapChecksEntry,
  memorableRelayEntry,
  connectorsEntry,
  minionsMigrationEntry,
} from './checks/local-runtime.ts';
import { supervisorEntry } from './checks/supervisor-health.ts';
import { skillpackUpdateEntry } from './checks/skillpack-update.ts';
import {
  stubGuardEntry,
  extractionBacklogsEntry,
  homeDirInWorktreeEntry,
  defaultSourcePathEntry,
} from './checks/local-audits.ts';
import { spendHookEntry } from './checks/spend-hook.ts';
import { custodyEntry } from './checks/custody.ts';
import { onePasswordEntry } from './checks/onepassword-sync.ts';
import { chatAppsEntry } from './checks/chat-apps.ts';
import { mountPathBoundaryEntry } from './checks/mount-path-boundary.ts';
import { relayParentCardsEntry } from './checks/relay-parent-cards.ts';
import {
  pgliteDataDirEntry,
  offlineConnectionEntry,
  dbChecksGateEntry,
  connectionEntry,
  connectionGateEntry,
} from './checks/db-connection.ts';
import { rustEngineEntry } from './checks/rust-engine.ts';
import { ipcSocketPathEntry } from './checks/local-ipc.ts';
import { functionSearchPathEntry } from './checks/function-search-path.ts';
import { guardLedgerChecksEntry } from './checks/guard-ledger-checks.ts';
import { ownerOnlyMarksTriggersEntry } from './checks/owner-only-marks-triggers.ts';
import { shadowLeftoversEntry } from './checks/shadow-leftovers.ts';
import { postgresTlsEntry } from './checks/postgres-tls.ts';
import { databaseEncodingEntry } from './checks/database-encoding.ts';
import { schemaFunctionBodiesEntry } from './checks/schema-function-bodies.ts';
import { schemaPackActiveEntry } from './checks/schema-pack-active.ts';
import {
  pgvectorEntry,
  rlsEntry,
  schemaVersionEntry,
  rlsEventTriggerEntry,
  embeddingsEntry,
} from './checks/schema-health.ts';
import { embeddingStateEntry } from './checks/embedding-state.ts';
import { embeddingIdentityEntry } from './checks/embedding-identity.ts';
import {
  embeddingProviderEntry,
  alternativeProvidersEntry,
  embeddingQueryPrefixEntry,
  embeddingColumnRegistryEntry,
  embeddingEnvOverrideEntry,
  embeddingKeySourceEntry,
} from './checks/embedding-health.ts';
import { projectionResidentEntry } from './checks/projection-readiness.ts';
import {
  derivedVisibilityEntry,
  graphCoverageEntry,
  orphanRatioEntry,
  segmentedTilingEntry,
  staleMentionsEntry,
  timelineHistoryEntry,
} from './checks/graph-health.ts';
import { extractionDateGroundingEntry } from './checks/ranking-extraction.ts';
import {
  integrityEntry,
  jsonbIntegrityEntry,
  whoknowsEntry,
  crossModalEntry,
  markdownBodyEntry,
} from './checks/data-integrity.ts';
import { contentSanityEntry, partialEmbeddingEntry, quarantineEntry, frontmatterEntry } from './checks/content-quality.ts';
import {
  evalCaptureEntry,
  contradictionsEntry,
  factsExtractionEntry,
  effectiveDateEntry,
  salienceEntry,
} from './checks/knowledge-health.ts';
import { queueHealthEntry, indexAuditEntry, imageAssetsEntry } from './checks/queue-assets.ts';
import { imageEmbeddingCoverageEntry } from './checks/image-embedding-coverage.ts';
import { globalMaintenanceTimeoutsEntry } from './checks/global-maintenance-timeouts.ts';
import { globalMaintenanceStalledEntry } from './checks/global-maintenance-stalled.ts';
import { unattendedMaintenanceEntry } from './checks/unattended-maintenance.ts';
import { transcriptArchiveEntry } from './checks/transcript-archive.ts';
import { brainAudienceEntry } from './checks/brain-audience.ts';
import { factsPagesEntry } from './checks/facts-pages.ts';
import { embedBackfillStalledEntry } from './checks/embed-backfill-stalled.ts';
import { contentDriftSweepEntry } from './checks/content-drift-sweep.ts';
import { connectorAccountMismatchEntry } from './checks/connector-account-mismatch.ts';
import { ownerIdentityEntry } from './checks/owner-identity.ts';
import { legacyJobAuthorityEntry } from './checks/legacy-job-authority.ts';
import { legacyTokenGrantsEntry } from './checks/legacy-token-grants.ts';
import { unscopedMultiUserTokenEntry } from './checks/unscoped-multi-user-token.ts';
import { grantNewOpsEntry } from './checks/grant-new-ops.ts';
import {
  linksExtractionLagEntry,
  syncFreshnessEntry,
  searchModeEntry,
  wedgedQueueEntry,
  orphanedPrivateQueueEntry,
  googleOauthEntry,
  graphSignalsCoverageEntry,
} from './checks/sync-search.ts';
import { persistenceConsumersEntry, serveBuildDriftEntry } from './checks/persistence-consumers.ts';
import { ownerHostStaleEntry } from './checks/owner-host-stale.ts';
import { embeddingPlaneDisagreementEntry } from './checks/embedding-plane.ts';
import { runtimeBuildSkewEntry } from './checks/runtime-build-skew.ts';
import { cliSocketRefusalsEntry } from './checks/cli-socket-refusals.ts';
import { gitConvergenceEntry } from './checks/git-convergence.ts';
import { gitWriterEntry } from './checks/git-writer.ts';
import { backupStillOnEntry } from './checks/backup-still-on.ts';
import { foreignWritersEntry } from './checks/foreign-writers.ts';
import { retrievalFeedbackEntry } from './checks/retrieval-feedback.ts';
import { transcriptSecretExposureEntry } from './checks/transcript-secrets.ts';
import { secretStoreEntry } from './checks/secret-store.ts';
import { autoChronicleEntry } from './checks/auto-chronicle.ts';
import { configSwitchWordsEntry } from './checks/config-switch-words.ts';
import { factsDrainEntry } from './checks/facts-drain.ts';
import { wakeshiftEntry } from './checks/wakeshift.ts';
import { wakeshiftOpenclawEntry } from './checks/wakeshift-openclaw.ts';
import { factTakeVectorsEntry } from './checks/vector-coverage.ts';
import { decideHealthEntry } from './checks/decide.ts';
import { learningNoteEntry } from './checks/learning-note.ts';
import { firstSessionSuggestionEntry } from './checks/first-session-suggestion.ts';
import { memoryProposalsEntry } from './checks/memory-proposals.ts';
import { policyValidEntry } from './checks/policy-valid.ts';
import { policyServedEntry } from './checks/policy-served.ts';
import { policyHookEntry } from './checks/policy-hook.ts';
import { rulesRegressionEntry } from './checks/rules-regression.ts';
import { supersessionCalibrationEntry } from './checks/supersession-calibration.ts';
import { factAdmissionFloorsEntry } from './checks/fact-admission-floors.ts';
import { unlinkedFactsEntry } from './checks/unlinked-facts.ts';
import { edgeValidityEntry } from './checks/edge-validity.ts';
import { coreMemoryEntry } from './checks/core-memory.ts';
import { compiledContextWithdrawalEntry } from './checks/compiled-context-withdrawal.ts';
import { legacyFactsReadGuardEntry } from './checks/legacy-facts-read-guard.ts';
import { dedupeAutoLinksEntry, entityDuplicatesEntry, personTitleDuplicatesEntry } from './checks/entity-duplicates.ts';
import { plannerStatsEntry } from './checks/planner-stats.ts';
import { revisionBackfillEntry } from './checks/revision-backfill.ts';
import { beliefLedgerEntry } from './checks/belief-ledger.ts';
import { trustTiersEntry } from './checks/trust-tiers.ts';
import { provenanceStampDriftEntry } from './checks/provenance-stamp-drift.ts';
import { trustScanEntry } from './checks/trust-scan.ts';
import { trustSourcesUnclaimedEntry } from './checks/trust-sources-unclaimed.ts';
import { trustReleaseUnpreviewedEntry } from './checks/trust-release-unpreviewed.ts';
import { writeGateHoldAmbiguousEntry } from './checks/write-gate-hold-ambiguous.ts';
import { writeGateHoldsStrandedEntry } from './checks/write-gate-holds-stranded.ts';
import { harnessWiringDoctorEntry } from './checks/harness-wiring.ts';
import { agentContractEntry } from './checks/agent-contract.ts';
import { chatFallbackChainEntry } from './checks/chat-fallback.ts';
import { providerConsentEntry } from './checks/provider-consent.ts';
import { behaviorChangesEntry } from './checks/behavior-changes.ts';
import { fenceIntegrityEntry } from './checks/fence-integrity.ts';
import { mcpRequestLogRetentionEntry } from './checks/mcp-request-log.ts';
import { storageManifestEntry } from './checks/storage-manifest.ts';
import { librariesDoctorEntry } from './checks/libraries.ts';
import { outsideContentFencesEntry } from './checks/outside-content-fences.ts';
import { dbAheadOfGitEntry } from './checks/db-ahead-of-git.ts';
import { gitIndexLagEntry } from './checks/git-index-lag.ts';
import { strictFactsOutsideGitEntry } from './checks/strict-facts-outside-git.ts';
import { localEditAdoptionsEntry } from './checks/local-edit-adoptions.ts';
import { sessionLaneBudgetEntry } from './checks/session-lane.ts';
import { syncConfigKeysEntry } from './checks/sync-config-keys.ts';
import { ghostPagesEntry } from './checks/ghost-pages.ts';
import { memberAccessEntry } from './checks/member-access.ts';
import { folderAccessEntry } from './checks/folder-access.ts';
import { unlabeledPeopleFoldersEntry } from './checks/unlabeled-people-folders.ts';
import { openSharedPagesEntry } from './checks/open-shared-pages.ts';
import { unscopedSharedReadsEntry } from './checks/unscoped-shared-reads.ts';
import { sharedStdioBindingEntry } from './checks/shared-stdio-binding.ts';
import { sharedAgentAccessEntry } from './checks/shared-agent-access.ts';
import { ownerReadsRestrictedEntry } from './checks/owner-reads-restricted.ts';
import { accessLineageEntry } from './checks/access-lineage.ts';
import { accessLabelledOnlyEntry } from './checks/access-labelled-only.ts';
import { accessPagesReadByNobodyEntry } from './checks/access-pages-read-by-nobody.ts';
import { accessReachEntry } from './checks/access-reach.ts';
import { attestReadAccessEntry } from './checks/attest-read-access.ts';
import { guestSourceEntry } from './checks/guest-source.ts';
import { originTwinsEntry } from './checks/origin-twins.ts';
import { slugPathMismatchEntry } from './checks/slug-path-mismatch.ts';
import { renameIdentityDowngradesEntry } from './checks/rename-identity-downgrades.ts';
import { timelineCutEntry } from './checks/timeline-cut.ts';
import { legacySlugSpellingsEntry } from './checks/legacy-slug-spellings.ts';
import { unindexedFilesEntry } from './checks/unindexed-files.ts';
import { syncLandingGapsEntry } from './checks/landing-gaps.ts';
import { claimedFolderSyncEntry } from './checks/claimed-folder-sync.ts';
import { derivedOriginParkedEntry, purgeParkedPagesEntry } from './checks/purge-parks.ts';
import { purgeMirrorEntry } from './checks/purge-mirror.ts';
import { derivationPurgeSweepsEntry } from './checks/derivation-purge-sweeps.ts';
import { missingRecordedFilesEntry } from './checks/missing-recorded-files.ts';
import { storedFilePointersEntry } from './checks/stored-file-pointers.ts';
import { uncommittedSyncDeletionsEntry } from './checks/uncommitted-sync-deletions.ts';
import { overwrittenEditsEntry } from './checks/overwritten-edits.ts';
import { lateTextEntry } from './checks/late-text.ts';
import { rowsBehindEntry } from './checks/rows-behind.ts';
import { managedSyncMovementEntry } from './checks/managed-sync-movement.ts';
import { managedSyncLatencyEntry } from './checks/managed-sync-latency.ts';
import { commitNotifierEntry } from './checks/commit-notifier.ts';
import { managedSyncConvergenceEntry } from './checks/managed-sync-convergence.ts';
import { managedSyncBlockedEntry } from './checks/managed-sync-blocked.ts';
import { syncAdmissionEntry } from './checks/sync-admission.ts';
import { atomHeldFailedEntry } from './checks/atom-holds.ts';
import { modelBatchesStuckEntry } from './checks/model-batches.ts';
import { extractionInputTruncatedEntry } from './checks/extraction-input.ts';
import { derivationUnpricedModelEntry } from './checks/derivation-pricing.ts'; // PR 4 (Wave B incremental derivation, transcripts)
import {
  persistenceCapacityEntry,
  terminalFailuresEntry,
  persistenceCompactionEntry,
  soakCountersEntry,
  schemaPackConsistencyEntry,
} from './checks/ops-sections.ts';
import { STOP_DOCTOR, cheapTier, type DoctorContext, type DoctorEntry, type DoctorTier } from './context.ts';
import {
  BUDGET_EXPIRED, DoctorBudgetError, budgetExpired, type BudgetExpired, type BudgetLimit, ENTRY_BUDGET_KEY, ENTRY_BUDGET_MS_DEFAULT, budgetUnknownCheck, entryRunsAt,
  isBudgetUnknown, opsNotApplicableCheck, raceBudget, startDeferredDeadline,
} from './budget.ts';
import { StatementDeadlineError, deadlineBoundEngine, withStatementDeadline, type StatementDeadline } from '../../core/statement-deadline.ts';
import type { Check } from '../doctor.ts';
import { infoCheck } from './check-fix.ts';
import { entryRunsAtPriority } from './priority.ts';
import { withGitListingCache } from '../../core/git-visible-files.ts';
import type { BrainEngine } from '../../core/engine.ts';
import { applyLastKnown, lastKnownMode, queueRefresh, readLastKnown, unmeasuredCheck, writeLastKnown, type EntryOutcome, type LastKnownMode } from './last-known.ts';

export const DOCTOR_CHECK_REGISTRY: readonly DoctorEntry[] = [
  resolverHealthEntry,
  retrievalReflexEntry,
  skillConformanceEntry,
  skillHealthEntry,
  skillSaveHooksEntry,
  skillFollowHealthEntry,
  skillpackUpdateEntry,
  bootstrapChecksEntry,
  memorableRelayEntry,
  connectorsEntry,
  minionsMigrationEntry,
  supervisorEntry,
  stubGuardEntry,
  extractionBacklogsEntry,
  homeDirInWorktreeEntry,
  // Local owner only; nothing for a remote caller or a restricted member, and never recorded in the brain.
  custodyEntry,
  onePasswordEntry,
  chatAppsEntry,
  mountPathBoundaryEntry,
  spendHookEntry,
  relayParentCardsEntry,
  defaultSourcePathEntry,
  embeddingKeySourceEntry,
  providerConsentEntry,
  harnessWiringDoctorEntry,
  agentContractEntry,
  pgliteDataDirEntry,
  ipcSocketPathEntry,
  projectionResidentEntry,
  rustEngineEntry,
  lateTextEntry,
  offlineConnectionEntry,
  dbChecksGateEntry,
  connectionEntry,
  connectionGateEntry,
  // #6696 B1: ops sections first (`tier: 'ops'`), so a default run answers them before the slower checks.
  persistenceCapacityEntry,
  terminalFailuresEntry,
  managedSyncMovementEntry,
  managedSyncBlockedEntry,
  syncAdmissionEntry,
  persistenceCompactionEntry,
  soakCountersEntry,
  serveBuildDriftEntry,
  schemaPackConsistencyEntry,
  embeddingStateEntry,
  // #6803 C2: then the cheap incident checks, before any full scan (CHEAP_INCIDENT_CHECKS, pinned by name in test/doctor-entry-deadline-6803.test.ts).
  linksExtractionLagEntry,
  partialEmbeddingEntry,
  syncLandingGapsEntry,
  pgvectorEntry,
  // #7276: the privacy check next, with its own entry budget, before any full scan.
  derivedVisibilityEntry,
  // GBRA-541: then the checks that catch a lost write (LOST_WRITE_CHECKS), bounded, before any full scan uses the budget.
  gitIndexLagEntry,
  dbAheadOfGitEntry,
  strictFactsOutsideGitEntry,
  ownerHostStaleEntry,
  uncommittedSyncDeletionsEntry,
  memberAccessEntry,
  folderAccessEntry,
  unlabeledPeopleFoldersEntry,
  openSharedPagesEntry,
  unscopedSharedReadsEntry,
  sharedStdioBindingEntry,
  sharedAgentAccessEntry,
  ownerReadsRestrictedEntry,
  accessLineageEntry,
  accessLabelledOnlyEntry,
  accessPagesReadByNobodyEntry,
  accessReachEntry,
  attestReadAccessEntry,
  guestSourceEntry,
  rlsEntry,
  postgresTlsEntry,
  functionSearchPathEntry,
  guardLedgerChecksEntry,
  ownerOnlyMarksTriggersEntry,
  shadowLeftoversEntry,
  databaseEncodingEntry,
  schemaVersionEntry,
  schemaFunctionBodiesEntry,
  schemaPackActiveEntry,
  rlsEventTriggerEntry,
  embeddingsEntry,
  embeddingProviderEntry,
  alternativeProvidersEntry,
  embeddingQueryPrefixEntry,
  embeddingColumnRegistryEntry,
  embeddingEnvOverrideEntry,
  embeddingIdentityEntry,
  supersessionCalibrationEntry,
  factAdmissionFloorsEntry,
  chatFallbackChainEntry,
  behaviorChangesEntry,
  graphCoverageEntry,
  orphanRatioEntry,
  staleMentionsEntry,
  segmentedTilingEntry,
  timelineHistoryEntry,
  extractionDateGroundingEntry,
  integrityEntry,
  jsonbIntegrityEntry,
  whoknowsEntry,
  crossModalEntry,
  markdownBodyEntry,
  contentSanityEntry,
  quarantineEntry,
  frontmatterEntry,
  evalCaptureEntry,
  contradictionsEntry,
  factsExtractionEntry,
  effectiveDateEntry,
  salienceEntry,
  queueHealthEntry,
  globalMaintenanceTimeoutsEntry,
  globalMaintenanceStalledEntry,
  unattendedMaintenanceEntry,
  brainAudienceEntry,
  transcriptArchiveEntry,
  embedBackfillStalledEntry,
  contentDriftSweepEntry,
  connectorAccountMismatchEntry,
  legacyJobAuthorityEntry,
  legacyTokenGrantsEntry,
  grantNewOpsEntry,
  unscopedMultiUserTokenEntry,
  indexAuditEntry,
  imageAssetsEntry,
  imageEmbeddingCoverageEntry,
  syncFreshnessEntry,
  managedSyncLatencyEntry,
  commitNotifierEntry,
  gitConvergenceEntry,
  gitWriterEntry,
  backupStillOnEntry,
  foreignWritersEntry,
  decideHealthEntry,
  learningNoteEntry,
  firstSessionSuggestionEntry,
  memoryProposalsEntry,
  policyValidEntry,
  policyServedEntry,
  policyHookEntry,
  rulesRegressionEntry,
  unlinkedFactsEntry,
  edgeValidityEntry,
  autoChronicleEntry,
  configSwitchWordsEntry,
  factsDrainEntry,
  wakeshiftEntry,
  wakeshiftOpenclawEntry,
  factTakeVectorsEntry,
  plannerStatsEntry,
  retrievalFeedbackEntry,
  transcriptSecretExposureEntry,
  revisionBackfillEntry,
  beliefLedgerEntry,
  trustTiersEntry,
  provenanceStampDriftEntry,
  trustScanEntry,
  trustSourcesUnclaimedEntry,
  trustReleaseUnpreviewedEntry,
  writeGateHoldAmbiguousEntry,
  // Held writes no live page matches: held for a soft-deleted page, or for no page (doctor/checks/write-gate-holds-stranded.ts).
  writeGateHoldsStrandedEntry,
  coreMemoryEntry,
  compiledContextWithdrawalEntry,
  legacyFactsReadGuardEntry,
  persistenceConsumersEntry,
  // GBRA-133: this role's session connections across every process, against the pooler's limit (read-only).
  sessionLaneBudgetEntry,
  runtimeBuildSkewEntry,
  cliSocketRefusalsEntry,
  atomHeldFailedEntry,
  // #9820: the opt-in Anthropic batch route's unconfirmed, quarantined, expired or unapplied batches (read-only).
  modelBatchesStuckEntry,
  extractionInputTruncatedEntry,
  derivationUnpricedModelEntry,
  ghostPagesEntry,
  originTwinsEntry,
  slugPathMismatchEntry,
  renameIdentityDowngradesEntry,
  timelineCutEntry,
  legacySlugSpellingsEntry,
  purgeParkedPagesEntry,
  derivedOriginParkedEntry,
  claimedFolderSyncEntry,
  purgeMirrorEntry,
  derivationPurgeSweepsEntry,
  missingRecordedFilesEntry,
  storedFilePointersEntry,
  unindexedFilesEntry,
  overwrittenEditsEntry,
  rowsBehindEntry,
  syncConfigKeysEntry,
  // #6712 PR 4a: the read-only convergence shadow (deep tier: a full level read per source).
  managedSyncConvergenceEntry,
  // #7160: title-prefixed person pages next to the unprefixed page (read-only, preview-first).
  personTitleDuplicatesEntry,
  // plan autoplan-20261117192252 PR 1: likely duplicate person and company pages by key, name and slug shape (read-only).
  entityDuplicatesEntry,
  // GST-3609 PR C: the person links gbrain dedupe auto --apply made in the last 24 h, by class, with undo (informational, always ok).
  dedupeAutoLinksEntry,
  // GST-1601: the one-sided local edits adopted in the last 24 h per source (informational, always ok).
  localEditAdoptionsEntry,
  // GBRA-221: live fence rows on imported pages whose body is outside-authored text (review only).
  outsideContentFencesEntry,
  // GBRA-248 W0: a file plane that disables embeddings over a database with vectors (owner_host_stale runs with LOST_WRITE_CHECKS).
  embeddingPlaneDisagreementEntry,
  // #6770: MCP request-log size and the opt-in retention prune (read-only; the enable fix asks the user).
  mcpRequestLogRetentionEntry,
  // GST-1943: the storage shelf: cards failing the card schema, interim records not adopted, a hosted shelf directory gone.
  storageManifestEntry,
  librariesDoctorEntry,
  // GST-2731: facts pages (type: facts) with fact lines that carry no date (read-only; the fix asks the user for the dates).
  factsPagesEntry,
  // GST-2988 PR 3: secret store entries, backups, keys and escrow, spool, held-back commits and side refs (read-only).
  secretStoreEntry,
  // GST-3216: who gbrain takes the owner to be; warns on shared identifiers and ambiguous owner pages (read-only).
  ownerIdentityEntry,
  fenceIntegrityEntry,
  searchModeEntry,
  wedgedQueueEntry,
  orphanedPrivateQueueEntry,
  googleOauthEntry,
  graphSignalsCoverageEntry,
];

/**
 * #6803 C2: checks that answer an incident in a few cheap reads. Every entry that emits one runs before the
 * first full scan, whichever topic module it lives in (keyed by check name, so a new entry emitting one of
 * these must join the group: test/doctor-entry-deadline-6803.test.ts).
 */
export const CHEAP_INCIDENT_CHECKS: ReadonlySet<string> = new Set([
  'persistence_capacity', 'managed_sync_not_moving', 'managed_sync_blocked', 'text_projection_readiness', 'partial_embedding', 'links_extraction_lag',
  // GBRA-150: bounded receipt and page reads, so a brain whose default run cannot finish still names its landing gaps.
  'sync_landing_gaps',
]);

/**
 * GBRA-541: checks that catch a write the database holds and Git does not (or that waits on a host that never commits it):
 * written-but-uncommitted pages and facts, an index behind its commits, writes held on a quiet owner, deletions Git never
 * held. Each is bounded, and every entry that emits one runs right after the privacy check, before the full scans, so a
 * large brain's slow scans cannot use up the budget first (test/doctor-entry-deadline-6803.test.ts).
 */
export const LOST_WRITE_CHECKS: ReadonlySet<string> = new Set(['git_index_lag', 'db_ahead_of_git', 'strict_facts_outside_git', 'owner_host_stale', 'uncommitted_sync_deletions']);

const CONNECTION_LANE: ReadonlySet<DoctorEntry> = new Set([offlineConnectionEntry, dbChecksGateEntry, connectionEntry, connectionGateEntry]);

/** Every check name the registry can emit (the `--only` vocabulary). */
export function doctorCheckNames(): Set<string> {
  return new Set(DOCTOR_CHECK_REGISTRY.flatMap((e) => e.emits));
}

/** What a remote caller may ask for and be told about: not the checks that only the owner of this machine ever gets. */
export function remoteCheckNames(): Set<string> {
  return new Set(DOCTOR_CHECK_REGISTRY.filter((e) => !e.ownerOnly).flatMap((e) => e.emits));
}

/** #6696 B1: every check an ops-tier entry can emit (what `--tier ops` and `run_doctor` `tier: ops` report). */
export function opsCheckNames(): Set<string> {
  return new Set(DOCTOR_CHECK_REGISTRY.filter((e) => e.tier === 'ops').flatMap((e) => e.emits));
}

/** #7142: what the doctor-refresh job runs: the connection lane, then every standard-tier entry after the connection gate (filesystem entries depend on the caller's environment, so only the CLI records them). */
export function doctorRefreshRegistry(): DoctorEntry[] {
  const gateAt = DOCTOR_CHECK_REGISTRY.indexOf(connectionGateEntry);
  return DOCTOR_CHECK_REGISTRY.filter((entry, i) => CONNECTION_LANE.has(entry) || (i > gateAt && entryRunsAt(entry.tier, 'standard')));
}

/** `--only a,b` / `--only=a,b` (repeatable) → the requested check names, or null when absent. */
export function parseOnlyChecks(args: readonly string[]): Set<string> | null {
  const raw: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--only' && i + 1 < args.length) raw.push(args[++i]);
    else if (args[i].startsWith('--only=')) raw.push(args[i].slice('--only='.length));
  }
  if (raw.length === 0) return null;
  return new Set(raw.flatMap((r) => r.split(',')).map((n) => n.trim()).filter(Boolean));
}

/** True when any requested check is a DB check (after the DB-checks early stop) or a declared engine check of a pre-gate entry. */
export function onlyNeedsEngine(only: ReadonlySet<string>): boolean {
  const gate = DOCTOR_CHECK_REGISTRY.indexOf(dbChecksGateEntry);
  return DOCTOR_CHECK_REGISTRY.some((e, i) => (i > gate ? e.emits : e.engineChecks ?? []).some((n) => only.has(n)));
}

function selected(entry: DoctorEntry, only: ReadonlySet<string> | null | undefined): boolean {
  return !only || CONNECTION_LANE.has(entry) || entry.emits.some((n) => only.has(n));
}

/** `--only`: keep the requested checks; a requested check that produced nothing says why. */
function onlyResult(checks: Check[], only: ReadonlySet<string>, unrun: ReadonlySet<string>, stopped: boolean): Check[] {
  const missing = [...only].filter((n) => !checks.some((c) => c.name === n));
  const kept = checks.filter((c) => only.has(c.name) || (stopped && missing.length > 0 && c.name === 'connection'));
  const rustNext = checks.some((c) => c.name === 'connection' && c.details?.engine === 'rust-next');
  for (const name of missing) {
    if (rustNext) {
      kept.push(infoCheck(name, 'This check is for a brain in a database. This one is on the opt-in Rust engine.', 'not_applicable'));
    } else if (stopped) {
      kept.push({ name, status: 'warn', message: 'Not run: the database checks stopped early (see the connection check).', details: { health: 'unknown' }, fix_unavailable_reason: 'check_errored' });
    } else if (unrun.has(name)) {
      kept.push({ name, status: 'warn', message: 'Not run: no entry checked this name with the selected options.', details: { health: 'unknown', exact: false }, fix_unavailable_reason: 'check_errored' });
    } else {
      kept.push(infoCheck(name, 'No finding: this check does not apply to this brain right now.', 'not_applicable'));
    }
  }
  return kept;
}

/**
 * Run the registry in order. A STOP_DOCTOR result ends the run with the checks
 * gathered so far; a completed run finishes the DB-checks progress phase.
 * Under `--only`, entries that emit none of the requested checks are skipped
 * (the connection lane always runs so its early stops still hold). The run is
 * one `withGitListingCache` scope, so entries that list the same source
 * checkout share one `git ls-files` per listing.
 *
 * #6696 B1 / #6803 C2: `ctx.tier` selects entries (`entryRunsAt`; the
 * connection lane runs at every tier). Each entry runs under its own deadline:
 * the per-entry budget (`doctor.entry_budget_ms`, read with a bounded
 * statement) clipped to the overall deadline; under `--tier ops`, or under
 * `--only` with an explicit `--budget-ms`, the overall deadline alone. #8979:
 * with an engine, without `--fast` or `--only`, the entries before the
 * connection lane stop at half the time left when the run starts, so the ops
 * sections and the cheap incident checks after it keep the other half however
 * slow those entries are. The
 * entry reads through the run's deadline-bound engine with that deadline in
 * its async context, so its statements stop at it (src/core/statement-deadline.ts).
 * An entry past its budget, or whose statement was refused or cancelled at its
 * deadline (even when the check caught the error), keeps the checks it finished
 * before that (`entryChecks`, #14701) and reports each other check it emits as an
 * unknown naming the budget that limited it; an ops entry that is not
 * applicable on PGLite reports `not_applicable`. Every check carries its
 * entry's `elapsed_ms`. `entries` defaults to the registry.
 */
export function runDoctorRegistry(ctx: DoctorContext, entries: readonly DoctorEntry[] = DOCTOR_CHECK_REGISTRY): Promise<Check[]> {
  return withGitListingCache(async () => {
    const tier = ctx.tier ?? 'standard';
    startDeferredDeadline(ctx.deadline);
    const rawEngine = ctx.engine;
    if (ctx.engine) ctx.engine = deadlineBoundEngine(ctx.engine);
    const lastKnown = lastKnownMode(ctx);
    const outcomes: EntryOutcome[] = [];
    const memo = new Map<string, Promise<unknown>>();
    const gateAt = entries.indexOf(connectionGateEntry);
    const dbLaneAt = ctx.engine && !ctx.fastMode && !ctx.only ? entries.findIndex((e) => CONNECTION_LANE.has(e)) : -1;
    const startedAt = Date.now();
    const preLaneReserveMs = dbLaneAt >= 0 && ctx.deadline?.deadlineAt != null ? Math.floor((ctx.deadline.deadlineAt - startedAt) / 2) : 0;
    const checks: Check[] = [];
    const unrun = new Set(ctx.only);
    // #14435: read before the first entry, so the entries before the connection lane are bounded by it too.
    const entryBudgetMs: number | null = ctx.engine && !ctx.fastMode && !ctx.connectionFailed && gateAt >= 0 ? await readEntryBudget(ctx) : null;
    for (const entry of entries) {
      if (!selected(entry, ctx.only) || (!CONNECTION_LANE.has(entry) && !entryRunsAtPriority(entry, ctx.priority ?? 'all'))) continue;
      const applies = entry.appliesTo?.(ctx) !== false;
      if (!CONNECTION_LANE.has(entry) && !entryRunsAt(entry.tier, tier)) {
        if (applies && lastKnown && entryRunsAt(entry.tier, 'standard')) outcomes.push({ entry, state: 'not_run', checks: [], elapsed_ms: 0 });
        continue;
      }
      const started = Date.now();
      const emitted = entry.emits.filter((n) => !ctx.only || ctx.only.has(n));
      if (tier === 'ops' && entry.opsPglite === 'not_applicable' && ctx.engine?.kind === 'pglite') {
        if (applies) checks.push(...emitted.map(opsNotApplicableCheck));
        continue;
      }
      const overallOnly = cheapTier(tier) || (!!ctx.only && ctx.deadline?.explicit === true);
      const { ms: budgetMs, limit } = entryBudget(ctx, overallOnly, CONNECTION_LANE.has(entry) ? null : entryBudgetMs, started, entries.indexOf(entry) < dbLaneAt ? preLaneReserveMs : 0);
      if (budgetMs !== null && budgetMs <= 0) {
        if (!applies) continue;
        checks.push(...emitted.map((n) => budgetUnknownCheck(n, 0, ctx.deadline?.budgetMs ?? 0, 'overall')));
        if (lastKnown && !CONNECTION_LANE.has(entry)) outcomes.push({ entry, state: 'expired', checks: [], elapsed_ms: 0 });
        continue;
      }
      const scope: StatementDeadline = { startedAt: started, deadlineAt: budgetMs === null ? null : started + budgetMs, expired: false, memo, runDeadlineAt: ctx.deadline?.deadlineAt ?? null };
      ctx.entryDeadlineAt = scope.deadlineAt ?? undefined;
      const finished: Check[] = [];
      ctx.keepFinished = (done) => {
        const now = Date.now();
        if (scope.expired || (scope.deadlineAt !== null && now >= scope.deadlineAt)) return;
        finished.push(...done.map((c) => (c.elapsed_ms === undefined ? { ...c, elapsed_ms: now - started } : c)));
      };
      const run = withStatementDeadline(scope, () => entry.run(ctx))
        .catch((error: unknown): BudgetExpired => { if (error instanceof StatementDeadlineError || scope.expired) return BUDGET_EXPIRED; throw error; });
      const result = budgetMs === null ? await run : await raceBudget(run, budgetMs);
      ctx.entryDeadlineAt = undefined;
      ctx.keepFinished = undefined;
      const elapsed = Date.now() - started;
      if (budgetExpired(result) || (scope.expired && result !== STOP_DOCTOR)) {
        if (!applies) continue;
        const shown = limit === 'overall' ? ctx.deadline?.budgetMs ?? budgetMs ?? 0 : budgetMs ?? 0;
        const kept = [...finished];
        const measured = new Set(kept.map((c) => c.name));
        checks.push(...kept, ...emitted.filter((n) => !measured.has(n)).map((n) => budgetUnknownCheck(n, elapsed, shown, limit)));
        if (lastKnown && !CONNECTION_LANE.has(entry)) outcomes.push({ entry, state: 'expired', checks: kept, elapsed_ms: elapsed });
        continue;
      }
      if (result === STOP_DOCTOR) {
        // A connect the deadline ended: every check this tier would have run is unknown, so the report says what it does not know.
        if (ctx.connectError instanceof DoctorBudgetError) {
          const at = entries.indexOf(entry);
          for (const later of entries.slice(at + 1)) {
            if (CONNECTION_LANE.has(later) || !entryRunsAt(later.tier, tier) || !selected(later, ctx.only) || !entryRunsAtPriority(later, ctx.priority ?? 'all') || later.appliesTo?.(ctx) === false) continue;
            checks.push(...later.emits.filter((n) => !ctx.only || ctx.only.has(n)).map((n) => budgetUnknownCheck(n, ctx.connectError instanceof DoctorBudgetError ? ctx.connectError.elapsedMs : 0, ctx.deadline?.budgetMs ?? 0, 'overall')));
          }
        }
        // An engine-free --only run stops at the database gate by design: only a failed or skipped connect stopped the database checks early.
        return ctx.only ? onlyResult(checks, ctx.only, unrun, ctx.connectError !== undefined || ctx.connectionFailed === true || ctx.fastMode) : checks;
      }
      if (applies && unrun.size && !(entry.scopeAllOnly && ctx.scope !== 'all')) {
        for (const name of emitted) {
          if (ctx.engine || !entry.engineChecks?.includes(name)) unrun.delete(name);
        }
      }
      const pastDeadline = ctx.deadline?.deadlineAt != null && Date.now() >= ctx.deadline.deadlineAt;
      const produced = result.map((c) => {
        if (pastDeadline && c.details?.health === 'unknown' && c.details.reason === undefined) {
          const unknown = budgetUnknownCheck(c.name, elapsed, ctx.deadline!.budgetMs ?? 0, 'overall');
          return { ...unknown, details: { ...unknown.details, cause: c.message } };
        }
        return c.elapsed_ms === undefined ? { ...c, elapsed_ms: elapsed } : c;
      });
      checks.push(...produced);
      if (applies && lastKnown && !CONNECTION_LANE.has(entry)) {
        outcomes.push({ entry, state: produced.some(isBudgetUnknown) ? 'expired' : 'done', checks: produced, elapsed_ms: elapsed });
      }
    }
    ctx.progress.finish();
    if (lastKnown && rawEngine && !ctx.connectionFailed) return withLastKnown(rawEngine, checks, outcomes, lastKnown);
    return ctx.only ? onlyResult(checks, ctx.only, unrun, false) : checks;
  });
}

/** #7142: report last known results for the entries this run did not finish, record the ones it did, and queue a refresh of the rest. */
async function withLastKnown(engine: BrainEngine, checks: Check[], outcomes: EntryOutcome[], mode: LastKnownMode): Promise<Check[]> {
  const unfinished = outcomes.some((o) => o.state !== 'done');
  const cache = unfinished ? await readLastKnown(engine) : new Map();
  if (mode.record) await writeLastKnown(engine, outcomes);
  if (!unfinished) return checks;
  const applied = applyLastKnown(checks, outcomes, cache);
  const job = mode.refresh && applied.refresh.length && engine.kind === 'postgres' ? await queueRefresh(engine) : null;
  const unmeasured = unmeasuredCheck(applied.stale, cache, job, engine.kind);
  return unmeasured ? [...applied.checks, unmeasured] : applied.checks;
}

/** The time this entry may take: the per-entry budget (unless only the overall deadline applies) clipped to the overall deadline less `reservedMs`, with the budget that bound it; null: unbounded. */
function entryBudget(ctx: DoctorContext, overallOnly: boolean, perEntry: number | null, now: number, reservedMs: number): { ms: number | null; limit: BudgetLimit } {
  const overall = ctx.deadline?.deadlineAt != null ? ctx.deadline.deadlineAt - reservedMs - now : null;
  const own = overallOnly ? null : ctx.entryBudgetOverrideMs ?? perEntry;
  if (own === null) return { ms: overall, limit: 'overall' };
  if (overall !== null && overall <= own) return { ms: overall, limit: 'overall' };
  return { ms: own, limit: 'entry' };
}

/** Bound of the budget-config read (clipped to the overall deadline); past it the default applies. */
const SETUP_READ_MS = 2_000;

/** `doctor.entry_budget_ms` (a positive integer), else the default; a config read that is unreadable or outlives its bound keeps the default. */
async function readEntryBudget(ctx: DoctorContext): Promise<number> {
  const startedAt = Date.now();
  const deadlineAt = Math.min(startedAt + SETUP_READ_MS, ctx.deadline?.deadlineAt ?? Infinity);
  try {
    const read = withStatementDeadline({ startedAt, deadlineAt, expired: false }, () =>
      ctx.engine!.executeRaw<{ value: string }>('SELECT value FROM config WHERE key=$1', [ENTRY_BUDGET_KEY]));
    const rows = await raceBudget(read, deadlineAt - startedAt);
    if (budgetExpired(rows)) { read.catch(() => undefined); return ENTRY_BUDGET_MS_DEFAULT; }
    const n = rows[0] === undefined ? NaN : Number(rows[0].value);
    return Number.isSafeInteger(n) && n > 0 ? n : ENTRY_BUDGET_MS_DEFAULT;
  } catch {
    return ENTRY_BUDGET_MS_DEFAULT;
  }
}
