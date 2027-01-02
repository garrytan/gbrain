/**
 * Typed registry for test/config-reader-keys-registered.test.ts (#6780).
 *
 * The guard requires every `getConfig(<key>)` under src/ to name a key
 * `gbrain config set` accepts (KNOWN_CONFIG_KEYS or KNOWN_CONFIG_KEY_PREFIXES).
 * This file holds the two exceptions, each with a reason a reviewer can check:
 *
 * - INTERNAL_CONFIG_STATE: keys and key prefixes gbrain writes itself
 *   (markers, cursors, caches, receipts, counters). Operators do not set them
 *   with `config set`; registering them would advertise a knob that is not one.
 * - UNRESOLVED_CONFIG_READS: call sites whose key is not statically resolvable.
 *   `why: 'parameter'` is verified by the guard (the argument still resolves to
 *   a function parameter); any other reason names where the keys come from.
 *
 * A user-facing knob never belongs here: register it in
 * src/core/config-runtime-keys.ts (or its home list in src/core/config.ts).
 */

export interface InternalConfigState {
  /** An exact key, or a key prefix when `prefix` is true. */
  key: string;
  prefix?: true;
  reason: string;
}

export const INTERNAL_CONFIG_STATE: readonly InternalConfigState[] = [
  { key: 'messages.made.', prefix: true, reason: 'one mark per source the brain ever made for a chat app (messages/source.ts), so that a source the owner removed is told from one a restored brain never had' },
  { key: 'restore.', prefix: true, reason: 'what each backup restore detached (backup/quarantine.ts), one record per restore; backup/restored-sources.ts reads the settings an older restore dropped from a skills source' },
  { key: 'dedupe.exa_spent_usd', reason: 'the running total gbrain dedupe --exa has paid Exa (entities/evidence/exa.ts); the total cap dedupe.exa_total_cap_usd is checked against it' },
  { key: 'dedupe.exa_cache.', prefix: true, reason: 'one cached Exa answer per query hash (entities/evidence/exa.ts), so a query is never paid for twice' },
  { key: 'dedupe.auto.', prefix: true, reason: 'the per-class switch gbrain dedupe auto --off/--on writes (entities/evidence/auto.ts, dedupe.auto.c2 and dedupe.auto.c7); planAutoLinks reads it' },
  { key: 'table_rules.tried_at', reason: 'when initSchema last tried to give a main table its lost rules back (table-rules.ts); it waits a day before it tries again' },
  { key: 'version', reason: 'schema version stamp written by migrate.ts' },
  { key: 'code_graph.pending.', prefix: true, reason: 'one mark per stored code page whose call graph the database refused (core/code-chunks.ts), so the next import writes the graph; written and removed only by imports and repair-jsonb' },
  { key: 'correct.lease.', prefix: true, reason: 'the per-rule and per-connection leases correct, gbrain rules approve and retire hold while they write (rules/correct.ts); a lease older than five minutes is taken over' },
  { key: 'rules.confirmed.approval.', prefix: true, reason: 'the owner\'s approval of a correction that has not finished yet (rules/confirm.ts), under the reserved rules.confirmed. prefix; written only by gbrain rules approve, refused to config set' },
  { key: 'correct.receipt.', prefix: true, reason: 'one receipt per correction (rules/correct.ts): which step a correct call reached and what is next; written only by correct, gbrain rules approve and retire' },
  { key: 'facts.scoped_withdrawn_ids', reason: 'engine-maintained index of withdrawn scoped-correction fact ids (facts/scoped-correction-capture.ts) so hot-memory suppression and delta cursor scans never resurrect withdrawn corrections; written only by withdrawScopedCorrection and withdrawScopedFactsByRuleRef' },
  { key: 'policy.approved.', prefix: true, reason: 'the owner-approved agent policy record per scope (policy/store.ts); written only by an owner-confirmed gbrain policy command, refused to config set' },
  { key: 'policy.enforcement', reason: 'the enforcement mode with the owner\'s proof (policy/enforcement.ts); written only by an owner-confirmed gbrain policy enforce under withReservedConfigWrite, refused to config set' },
  { key: 'policy.tool_map', reason: 'the owner-approved tool map the policy hooks gate (policy/tool-map.ts); written only by an owner-confirmed gbrain policy map set under withReservedConfigWrite, refused to config set' },
  { key: 'policy.approval.', prefix: true, reason: 'one held or approved agent action per approval id (policy/approvals.ts); written by the policy guard and gbrain policy approve under withReservedConfigWrite, refused to config set' },
  { key: 'transcripts.archive.ledger.~redacted.', prefix: true, reason: 'where a secret stood in each redacted message of a chat, as hashes and positions (transcripts/known-secrets.ts); without it a shortened chat can bring the secret back' },
  { key: 'transcripts.archive.ledger.~own.', prefix: true, reason: 'what gbrain itself wrote on a chat\'s pages, as lengths and hashes (transcripts/saved-page.ts); it tells the chat\'s words from text someone added' },
  { key: 'transcripts.archive.pinned_timezone.', prefix: true, reason: 'the timezone the conversation archive pinned for a source on its first run (transcripts/archive.ts); a hand edit would re-slice every archived day' },
  { key: 'transcripts.archive.audience.', prefix: true, reason: 'the audience (personal or shared) the conversation archive last ran under per source (transcripts/archive.ts); it decides when earlier pages are kept to the owner' },
  { key: 'transcripts.archive.rescope_capped.', prefix: true, reason: 'the number of archive folders when the owner-only re-scope passed the per-source rule limit and kept the whole conversations/ folder to the owner instead (transcripts/archive.ts); status and doctor report it' },
  { key: 'transcripts.archive.last_maintenance', reason: 'the conversation archive\'s maintenance-pass record (transcripts/archive-maintenance.ts); doctor transcript_archive_freshness reads it, so a hand edit would misreport the archive' },
  { key: 'transcripts.archive.backfill_state', reason: 'whether the maintenance pass has finished backfilling older conversation days (transcripts/archive-maintenance.ts); a hand edit would stop or restart the backfill' },
  { key: 'transcripts.archive.last_read.', prefix: true, reason: 'what the last conversation archive run read from each reader per source (transcripts/archive.ts): status and doctor report it as of that run instead of reading every session again' },
  { key: 'transcripts.archive.index_pending.', prefix: true, reason: 'days whose conversation archive day index still has to be written (transcripts/archive.ts); the next run retries them' },
  { key: 'at_risk.candidates', reason: 'the at_risk candidate cache (household/at-risk.ts): slugs, dates and stored readers of live household records with a watermark; rebuilt by household writes, serve start and a stale read, so a hand edit is overwritten' },
  { key: 'onboarding.first_session', reason: 'the first-session suggestion record (onboard/first-session.ts): reservations, delivered sessions and the stop; written only through its compare-and-set, and a hand edit would re-arm or miscount the suggestion' },
  { key: 'onboarding.propose_import', reason: 'the session import decision gbrain onboard --propose offers (onboard/history-import.ts): the one pending preview and the last outcome; written only through its compare-and-set, and a hand edit would import sessions nobody previewed' },
  { key: 'onboarding.install_receipt', reason: 'the install receipt gbrain setup writes when it creates a brain (onboard/setup-history.ts): whether the history import may be offered and what it decided; a hand edit would offer the import on a brain setup did not create' },
  { key: 'learning.keyless_thin_contacts', reason: 'the thin pages the owner has recent contact with, as the last learning_derive pass listed them (learning/derive.ts); learned reads it, so a hand edit would misreport the note' },
  { key: 'learning.derive.watermark', reason: 'the newest row time the nightly learning_derive pass has already recorded into the learning ledger (learning/derive.ts); a hand edit would skip items or record them twice' },
  { key: 'maintenance.last_run', reason: 'the free-upkeep run record (steps, cursor, parked items, next due time) that maintenance/run.ts writes after each gbrain maintain --unattended run; maintain --status and doctor read it, so a hand edit would misreport upkeep' },
  { key: 'grade_takes.parse_backoff', reason: 'per-take parse-failure exponential backoff state for grade_takes (cycle/grade-takes-backoff.ts, #10938); config unset clears it' },
  { key: 'maintenance.embed_spend', reason: 'the per-day dollar total the capped upkeep embed step has spent (maintenance/run.ts); the daily cap reads it, so a hand edit would let upkeep spend past maintenance.embed_daily_usd' },
  { key: 'heal.audit', reason: 'the bounded self-heal audit log (last 200 rows, 30 days) that heal-audit.ts writes for each heal; doctor reads it to count a heal\'s consecutive failures, so a hand edit would hide an escalation' },
  { key: 'access.serves_derived', reason: 'whether two or more members are enabled, kept by the v309 trigger on access_members (search/private-visibility.ts servesPolicyFrom); a hand edit would lie about whom the brain serves' },
  { key: 'access.serves_since', reason: 'when the brain first served several people, set once by the v309 trigger and never cleared; it starts the unscoped-read grace (access/requester-scope.ts)' },
  { key: 'access.restrictions_present', reason: 'sticky member-access marker a v282 trigger sets once a page names readers or a member exists (search/private-visibility.ts); clearing it would send remote reads down the unrestricted fast path' },
  { key: 'libraries.attached', reason: 'set by the statement that attaches a reference library (engine-sql/libraries.ts) and never cleared; search reads it to skip the libraries table on a brain that never attached one, so a hand edit would turn default library search off' },
  { key: '_internal.link_extraction_generation', reason: 'link-extraction watermark generation (link-extraction-watermark.ts)' },
  { key: '_internal.brain.audience_origin', reason: 'marks automatic init/setup brain.audience=personal stamps so explicit shared declarations or multi-user conversion take precedence (facts/writeback-audience.ts, #11372)' },
  { key: 'extract.all_db.links_progress', reason: 'cross-rerun links-walk resume state for gbrain extract all --source db (core/extract-db-progress.ts, #10477)' },
  { key: 'code.cluster_generation', reason: 'code-intel traversal cache generation counter' },
  { key: 'embedding_migration.state', reason: 'gbrain migrate-embeddings resume state' },
  { key: 'embedding_migration.completed', reason: 'gbrain migrate-embeddings completion marker' },
  { key: 'embed.backfill_skip_reported', reason: 'once-only marker for the embed_backfill_skipped notice on a keyless brain (embed-backfill-submit.ts)' },
  { key: 'embedding.released_unasked_usd', reason: 'what stale runs opened without a question so far, in USD (embedding-release.ts)' },
  { key: 'embedding.release_ask', reason: 'pages, passages and amount that still need the user\'s yes, and which agents were told (embedding-release.ts); the next stale run writes it again' },
  { key: 'embed.restamp.cursor', reason: 'keyset page-id cursor for the bounded embedding signature restamp (embedding-restamp.ts), bound to the active signature and column; wraps to 0 at end of pages and resets when signature or column changes' },
  { key: 'facts.drain_state', reason: 'facts drain scheduler state (facts/drain.ts)' },
  { key: 'facts.absorb_retry.state', reason: 'dead facts-absorb re-submit set (facts/dead-absorb-retry.ts); gbrain facts retry-dead edits it' },
  { key: 'google.file_modes_notice', reason: 'one-time upgrade notice marker (v0.60.31 migration)' },
  { key: 'notices.behavior_changes.http', reason: 'behavior-change notice shown-marker for serve --http' },
  { key: 'notices.retired_features.http', reason: 'retired-feature upgrade warning shown-marker for serve --http: which warning signature each client already saw' },
  { key: 'ocr_attempted', reason: 'image-OCR run counter (import-file.ts), read by doctor queue_assets' },
  { key: 'ocr_succeeded', reason: 'image-OCR run counter (import-file.ts), read by doctor queue_assets' },
  { key: 'ocr_failed_no_key', reason: 'image-OCR run counter (import-file.ts), read by doctor queue_assets' },
  { key: 'ocr_failed_other', reason: 'image-OCR run counter (import-file.ts), read by doctor queue_assets' },
  { key: 'ocr_skipped_budget', reason: 'image-OCR run counter (import-file.ts), read by doctor queue_assets' },
  { key: 'page_state.revision_backfill', reason: 'page-state revision backfill progress marker' },
  { key: 'schema_migration_timeout', reason: 'the last schema migration that ran out of its statement budget, written and cleared by migrate.ts (migration-timeout.ts, #7108)' },
  { key: 'persistence.claim_origins', reason: 'who claimed each source while managed writing is off, a save or a person (persistence/claim-origins.ts); written when a folder is claimed or released' },
  { key: 'persistence.database_only_sources', reason: 'list maintained by gbrain sources writer activate/deactivate; config unset (which takes any key) is the documented escape hatch' },
  { key: 'projections.lost_rebuild_scan', reason: 'cursor and finished passes of the scan for pages that lost a queued search-text rebuild (page-state/lost-rebuilds.ts)' },
  { key: 'projections.lost_segmented_rebuild_scan', reason: 'the same for pages stored in segments (page-state/lost-rebuilds.ts)' },
  { key: 'persistence.maintenance.last_compaction', reason: 'receipt compaction pass cursor (compaction-pass.ts)' },
  { key: 'persistence.true_up.compacted_swept_through', reason: 'receipt true-up cursor (receipt-true-up.ts)' },
  { key: 'sync.metafile_pages.applied.', prefix: true, reason: 'per-source marker of the sync.metafile_pages mode a classic sync last applied, so a flip to typed backfills once (sync-metafile-pages.ts)' },
  { key: 'sync.uncommitted_imports.', prefix: true, reason: 'per-source record of the uncommitted files a classic sync imported, so a later sync follows when they are discarded (commands/sync/uncommitted-imports.ts)' },
  { key: 'sync.slug_root_mode', reason: 'legacy unsourced slug-root mode stamped by sync (sync-anchor.ts); sourced brains keep it on the sources row' },
  { key: 'transcripts.fence_acceptance', reason: 'the imported transcripts the owner accepted outside content fences with gbrain transcripts accept-fences, each with its fingerprint (transcripts/fence-acceptance.ts); doctor outside_content_fences skips them while they are unchanged' },
  { key: 'transcripts.secret_audit', reason: 'cached transcript secret-audit result (transcripts/secret-audit.ts)' },
  { key: 'trust.backfill_completed_at', reason: 'memory-trust backfill completion marker' },
  { key: 'trust.kill_switch', reason: 'receipt written by gbrain trust disable/enable --all' },
  { key: 'schema_pack.source.', prefix: true, reason: 'per-source schema pack binding written by gbrain schema commands' },
  { key: 'backfill.', prefix: true, reason: 'resumable backfill checkpoints (backfill-base.ts checkpointKey)' },
  { key: 'shared_skills.export.v1.', prefix: true, reason: 'shared-skills migration export receipts' },
  { key: 'shared_skills.content.v1.', prefix: true, reason: 'shared-skills content setup state per source incarnation' },
  { key: 'shared_skills.migration.v1.', prefix: true, reason: 'shared-skills migration checkpoints per source incarnation' },
  { key: 'shared_skills.migration.v1', reason: 'the shared-skills migration report the 0.53.0 migration writes and apply-migrations --list / doctor read for host work (#6796)' },
  { key: 'shared_skills.bridge_owner.v1.', prefix: true, reason: 'shared-brain bridge ownership claims' },
];

/**
 * A template-built key whose leaves are each registered in KNOWN_CONFIG_KEYS
 * (the guard checks that at least one registered key carries the prefix).
 */
export const ENUMERATED_TEMPLATE_PREFIXES: readonly { prefix: string; reason: string }[] = [
  { prefix: 'shared_skills.inventory.', reason: 'inventoryLimitKey(name): the four shared_skills.inventory.* leaves are registered' },
  { prefix: 'propose.minutes_per_unit.', reason: 'minutesKey(signal): one leaf per PROPOSE_SIGNALS entry is registered in config-runtime-keys.ts' },
  { prefix: 'messages.', reason: 'messages.<app>.groups is registered for each chat app that is collected, and messages.made. is internal state (messages/source.ts)' },
];

export interface UnresolvedConfigRead {
  file: string;
  /** The getConfig argument's source text, whitespace-collapsed. */
  expr: string;
  why: 'parameter' | string;
}

const P = 'parameter' as const;

export const UNRESOLVED_CONFIG_READS: readonly UnresolvedConfigRead[] = [
  { file: 'src/core/paid-step-switch.ts', expr: 'key', why: P },
  { file: 'src/commands/config/paid-switch-zero.ts', expr: 'old', why: 'the old dollar settings beside a paid step\'s switch (OLD_ZERO and OTHER_ZEROS there), each registered by the step that reads it' },
  { file: 'src/commands/config/paid-switch-zero.ts', expr: 'key', why: 'decide.provider, decide.egress_fallback and decide.slots.<slot>.provider for every DECIDE_SLOTS slot, registered by the decide config reader (src/core/ai/decide/config.ts)' },
  { file: 'src/core/spend-hook/move-caps.ts', expr: 'key', why: P },
  { file: 'src/commands/skill-share.ts', expr: 'proposalKey(id)', why: 'non-publishing team skill share proposal record key under SHARE_PROPOSAL_KEY_PREFIX (shared_skills.share_proposal.v1.<uuid>, internal skill-share state)' },
  { file: 'src/core/policy/approvals.ts', expr: 'bindingKey(binding)', why: 'the one-time approval index key of a binding (policy.approval.by.<digest>, internal policy state under the policy.approval. prefix)' },
  { file: 'src/core/policy/approvals.ts', expr: 'index', why: 'pruneApprovalRecords walks the policy.approval.by.<digest> keys listConfigKeys returns (internal policy state)' },
  { file: 'src/core/ledger/store.ts', expr: 'key', why: 'pruneDispatchedIndex walks the ledger.dispatched.<hash> keys listConfigKeys returns (internal ledger state)' },
  { file: 'src/core/ledger/store.ts', expr: 'dispatchedKey(replay)', why: 'the open-hold index key of a replayed settle (ledger.dispatched.<hash>, internal ledger state)' },
  { file: 'src/commands/autopilot/install-consent.ts', expr: 'k', why: P },
  { file: 'src/commands/config.ts', expr: 'key', why: 'gbrain config get <key>: the operator names the key' },
  { file: 'src/core/heal-audit.ts', expr: 'key', why: P },
  { file: 'src/core/rust-next/chat-records.ts', expr: 'key', why: 'takeChatRecords walks the transcripts.archive.ledger.~redacted.archive.<chat> keys listConfigKeys returns (internal archive state)' },
  { file: 'src/core/config-switches.ts', expr: 'key', why: P },
  { file: 'src/core/ledger/store.ts', expr: 'k', why: P },
  { file: 'src/core/people/candidates.ts', expr: 'key', why: P },
  { file: 'src/commands/decide/probe-query.ts', expr: 'key', why: P },
  { file: 'src/commands/doctor/checks/keyword-plan.ts', expr: 'key', why: P },
  { file: 'src/commands/doctor/checks/sync-config-keys.ts', expr: 'key', why: P },
  { file: 'src/commands/doctor/checks/timeline-history.ts', expr: 'key', why: P },
  { file: 'src/commands/doctor/skill-checks.ts', expr: 'key', why: P },
  { file: 'src/commands/init-mode-picker.ts', expr: 'k', why: P },
  { file: 'src/commands/models.ts', expr: 'overrideKey', why: 'per-task model override key from the model-tier table (models.* prefix)' },
  { file: 'src/commands/search.ts', expr: 'k', why: 'parameter' },
  { file: 'src/commands/search.ts', expr: 'parts[3]', why: 'search tune --apply re-reads the key its recommendation just wrote, to reconcile a thrown write (search.* knobs from tune-recommendations.ts apply_command)' },
  { file: 'src/commands/skillpack/harness.ts', expr: 'key', why: P },
  { file: 'src/core/advisor/collect-setup-smells.ts', expr: 'key', why: P },
  { file: 'src/core/ai/gateway-model-sources.ts', expr: 'key', why: P },
  { file: 'src/core/config-db-merge.ts', expr: 'key', why: 'listConfigKeys walk filtered to the cycle. and provider_chat_options. prefixes' },
  { file: 'src/core/config-snapshot.ts', expr: 'key', why: P },
  { file: 'src/core/config.ts', expr: 'key', why: P },
  { file: 'src/cli/retired-feature-warnings-delivery.ts', expr: 'key', why: P },
  { file: 'src/core/connectors/sync.ts', expr: 'key', why: P },
  { file: 'src/core/connectors/sync.ts', expr: 'key', why: P },
  { file: 'src/core/consent-cli.ts', expr: 'key', why: P },
  { file: 'src/core/content-repair/llm.ts', expr: 'key', why: P },
  { file: 'src/core/cycle/auto-think.ts', expr: 'key', why: P },
  { file: 'src/core/cycle/base-phase.ts', expr: 'this.budgetUsdKey', why: 'the subclass budget key: cycle.propose_takes.budget_usd, cycle.grade_takes.budget_usd, cycle.calibration_profile.budget_usd (registered in config-runtime-keys.ts)' },
  { file: 'src/core/cycle/extract-atoms-cost-gate.ts', expr: 'key', why: 'listConfigKeys walk over ATOMS_NO_PRICING_KEY_PREFIX (cycle. prefix)' },
  { file: 'src/core/cycle/nightly-probe-routes.ts', expr: 'key', why: 'Object.entries walk over NIGHTLY_PROBE_SLOT_KEYS' },
  { file: 'src/core/cycle/nightly-probe-search-config.ts', expr: 'key', why: 'walk over NIGHTLY_PROBE_SEARCH_CONFIG_KEYS (search. prefix)' },
  { file: 'src/core/cycle/pattern-grounding.ts', expr: 'key', why: P },
  { file: 'src/core/cycle/patterns-plan.ts', expr: 'cadenceKey', why: P },
  { file: 'src/core/cycle/patterns.ts', expr: 'keys.evidence', why: 'patterns cooldown stamp key from its keys bag (dream. prefix)' },
  { file: 'src/core/cycle/patterns.ts', expr: 'key', why: P },
  { file: 'src/core/cycle/patterns.ts', expr: 'key', why: P },
  { file: 'src/core/cycle/phase-config-values.ts', expr: 'key', why: P },
  { file: 'src/core/cycle/propose-takes.ts', expr: 'key', why: P },
  { file: 'src/core/cycle/synthesize.ts', expr: 'key', why: P },
  { file: 'src/core/cycle/synthesize.ts', expr: 'key', why: P },
  { file: 'src/core/eligibility/policy.ts', expr: 'key', why: P },
  { file: 'src/core/embed-backfill-submit.ts', expr: 'key', why: P },
  { file: 'src/core/embed-consent.ts', expr: 'key', why: P },
  { file: 'src/core/facts/extract.ts', expr: 'key', why: P },
  { file: 'src/core/feedback/settings.ts', expr: 'key', why: P },
  { file: 'src/core/fence-repair/config.ts', expr: 'key', why: P },
  { file: 'src/core/fence-repair/config.ts', expr: 'key', why: P },
  { file: 'src/core/generations/config.ts', expr: 'bound.key', why: 'readGenerationsConfig walk over GENERATION_BOUNDS (the five generations.* keys, each registered in KNOWN_CONFIG_KEYS)' },
  { file: 'src/core/import-file.ts', expr: 'key', why: P },
  { file: 'src/core/import-screen.ts', expr: 'key', why: P },
  { file: 'src/core/import-screen.ts', expr: 'key', why: P },
  { file: 'src/core/line-grammar.ts', expr: 'key', why: P },
  { file: 'src/core/line-grammar.ts', expr: 'key', why: P },
  { file: 'src/core/line-grammar.ts', expr: 'key', why: P },
  { file: 'src/core/mentions/policy.ts', expr: 'k', why: P },
  { file: 'src/core/migration-ledger.ts', expr: 'key', why: 'Object.entries walk over MIGRATION_OPT_OUT_KEYS' },
  { file: 'src/core/minions/admission.ts', expr: 'key', why: 'listConfigKeys walk under the minions. prefix' },
  { file: 'src/core/model-config.ts', expr: 'opts.configKey', why: 'model-tier resolver option; callers pass models.* keys' },
  { file: 'src/core/model-config.ts', expr: 'opts.deprecatedConfigKey', why: 'model-tier resolver option; callers pass legacy model keys' },
  { file: 'src/core/model-config.ts', expr: 'opts.deprecatedConfigKey', why: 'model-tier resolver option; callers pass legacy model keys' },
  { file: 'src/core/pace-mode.ts', expr: 'k', why: P },
  { file: 'src/core/page-body/limits.ts', expr: 'key', why: P },
  { file: 'src/core/persistence/config-snapshot.ts', expr: 'name', why: P },
  { file: 'src/core/persistence/group-publish.ts', expr: 'name', why: P },
  { file: 'src/core/persistence/group-publish.ts', expr: 'name', why: P },
  { file: 'src/core/persistence/memory-proposals.ts', expr: 'spec.key', why: 'Object.entries walk over PROPOSAL_LIMIT_KEYS (registered in config-runtime-keys.ts)' },
  { file: 'src/core/persistence/page-mutations.ts', expr: 'name', why: P },
  { file: 'src/core/persistence/sync-drain.ts', expr: 'key', why: P },
  { file: 'src/core/persistence/sync-group.ts', expr: 'key', why: P },
  { file: 'src/core/persistence/worktree-refresh.ts', expr: 'key', why: P },
  { file: 'src/core/pglite-engine.ts', expr: 'key', why: P },
  { file: 'src/core/planner-stats.ts', expr: 'key', why: P },
  { file: 'src/core/postgres-engine.ts', expr: 'key', why: P },
  { file: 'src/core/questions/auto-think-migration.ts', expr: 'key', why: P },
  { file: 'src/core/questions/auto-think-migration.ts', expr: 'key', why: P },
  { file: 'src/core/questions/phase.ts', expr: 'key', why: P },
  { file: 'src/core/reindex-consent.ts', expr: 'key', why: P },
  { file: 'src/core/search/evidence-delivery.ts', expr: 'key', why: P },
  { file: 'src/core/search/evidence-delivery.ts', expr: 'input.configKey ?? RETURN_UNIT_CONFIG_KEY', why: 'per-op return-unit key option (search. prefix), else the registered default' },
  { file: 'src/core/search/mode.ts', expr: 'k', why: P },
  { file: 'src/core/search/page-rank-cut.ts', expr: 'key', why: P },
  { file: 'src/core/skillopt/cycle-phase.ts', expr: 'key', why: P },
  { file: 'src/core/skillpack/preconditions.ts', expr: 'key', why: 'skillpack precondition config:<key>: the skill names the key' },
  { file: 'src/core/sync-config-keys.ts', expr: 'key', why: P },
  { file: 'src/core/think/pages-budget.ts', expr: 'key', why: P },
  { file: 'src/core/vector-halfvec-lifecycle.ts', expr: 'key', why: P },
  { file: 'src/core/libraries/host-access.ts', expr: 'key', why: P },
  { file: 'src/libraries/runtime.ts', expr: 'key', why: P },
  { file: 'src/mcp/publish-gates.ts', expr: 'key', why: P },
];
