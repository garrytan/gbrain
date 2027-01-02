/**
 * Doctor check categorization — single source of truth.
 *
 * Every `Check.name` produced by `src/commands/doctor.ts` is assigned to
 * exactly one of four categories:
 *
 *   - brain : data-integrity signals (embedding coverage, page health, sync
 *             freshness, facts/takes/calibration data quality, contradictions,
 *             content-sanity audit findings). The "is my brain's data healthy?"
 *             question lives here.
 *   - skill : RESOLVER.md / skill conformance / routing-eval / filing-audit /
 *             whoknows expert routing. The "is my agent's skill dispatcher
 *             configured?" question.
 *   - ops   : infrastructure liveness — DB connection, pgvector, RLS,
 *             supervisor, queue depth, OAuth confidential clients, autopilot
 *             lock scope, reranker/provider reachability. The "is the
 *             machinery actually running?" question.
 *   - meta  : schema version, migrations, upgrade trail, eval capture, slug
 *             fallback audit, schema-pack drift. The "is gbrain itself
 *             coherent?" question.
 *
 * Why this matters: the doctor's legacy `health_score` ( 100 − 20×fails −
 * 5×warns, over the checks that finished: #7276 ) weights every check equally. A skill routing miss costs the same
 * as a corrupt embedding column. With categorization, the doctor surfaces a
 * brain_checks_score and category_scores so operators see signal-to-noise on
 * the question they're actually asking.
 *
 * Naming discipline: this module owns the *category penalty* score
 * (`brain_checks_score`), which is ORTHOGONAL to `BrainHealth.brain_score`
 * (the weighted 35/25/15/15/10 composite surfaced by the `brain_score`
 * doctor check). The two answer different questions:
 *
 *   - brain_score        : "how healthy is the brain's data composition?"
 *   - brain_checks_score : "how many brain-category doctor checks failed?"
 *
 * The doctor renders both side by side.
 *
 * Drift contract: every check name that ships through doctor MUST appear in
 * exactly one set below. The drift-guard test in
 * `test/doctor-categories.test.ts` enforces this by reading doctor check
 * emitter sources via a tagged-string scan and asserting set membership
 * exactly.
 *
 * If you add a new doctor check, you MUST add its name to the appropriate
 * set here. The categorize step in `src/commands/doctor.ts` falls through
 * to 'meta' for any unknown name AND emits a once-per-process stderr warn
 * so a missing addition surfaces in dev runs even before the test catches
 * it in CI.
 */

export type CheckCategory = 'brain' | 'skill' | 'ops' | 'meta';

/**
 * Data-integrity signals. Everything that asks "is the brain's actual data
 * healthy and complete?"
 */
export const BRAIN_CHECK_NAMES: ReadonlySet<string> = new Set([
  'abandoned_threads',
  'atom_provenance_drift',
  // #7013: atoms an empty managed re-extraction retired that atoms-restore can bring back (doctor/checks/atom-retirements.ts).
  'atom_retirements_restorable',
  // World atoms that carry an owner-only fence row of their source page (doctor/checks/atom-fence-rows.ts).
  'atom_fence_rows',
  'captured_facts_active',
  // #8064: owner-attributed capture facts from agent-launched sessions (doctor/checks/agent-session-facts.ts).
  'agent_session_facts',
  // #7125: facts whose stored text holds a pre-fix sanitizer redaction marker (doctor/checks/facts-redaction-marker.ts).
  'facts_redaction_marker',
  // #7247: a calendar day holding a bulk-loaded share of a source's facts as their valid_from (doctor/checks/fact-bulk-dates.ts).
  'fact_bulk_dates',
  'conversation_label_facts',
  'conversation_outcomes_stale',
  'connector_checkpoints',
  'connector_held_items',
  'git_held_files',
  // GST-1209: live pages stored in segments whose live rows do not cover their body (doctor/checks/segmented-tiling.ts).
  'segmented_tiling',
  'fence_integrity',
  // GBRA-221: live fence rows on imported pages whose body is outside-authored text (doctor/checks/outside-content-fences.ts).
  'outside_content_fences',
  // GBRA-161: derived items live generations retired in the restore window, and results held instead of published (doctor/checks/generations.ts).
  'generation_held',
  'generation_pending',
  'generation_retirements',
  // #5575: stored trust tier counts, the legacy-row backfill, scan and source claims.
  'trust_tiers',
  'trust_scan',
  'trust_sources_unclaimed',
  // #7656: index-existing trust releases confirmed before their preview showed the fence row's fields (doctor/checks/trust-release-unpreviewed.ts).
  'trust_release_unpreviewed_fields',
  // Held writes the v333 upgrade could not tie to one page (doctor/checks/write-gate-hold-ambiguous.ts).
  'write_gate_hold_ambiguous',
  // Held writes no live page matches: held for a soft-deleted page, or for no page (doctor/checks/write-gate-holds-stranded.ts).
  'write_gate_holds_stranded',
  'credential_projection_pending',
  'derived_visibility',
  // GBRA-218: member read access (doctor/checks/member-access.ts).
  'access_readers_malformed',
  'access_unknown_readers',
  'access_recent_narrowings',
  'access_page_readers_backfill',
  'access_policy_pending',
  'access_policy_widening_held',
  'access_policy_invalid',
  'access_policy_store_mismatch',
  // GST-363: a brain that serves several people keeps each people/<name>/ folder to its readers (doctor/checks/unlabeled-people-folders.ts).
  'unlabeled_people_folders',
  // GST-2670: pages every member's key reads on a brain that serves several people (doctor/checks/open-shared-pages.ts).
  'open_shared_pages',
  // GST-363: credentials bound to nobody on a brain that serves several people (doctor/checks/unscoped-shared-reads.ts).
  'unscoped_shared_reads',
  // GST-363: config mcp.stdio_member set on a host where OpenClaw or Hermes is installed (doctor/checks/shared-stdio-binding.ts).
  'shared_stdio_binding',
  // GBRA-231: shared agents (doctor/checks/shared-agent-access.ts).
  'access_may_act_for_wildcard',
  // GST-2490: the owner opt-in (doctor/checks/owner-reads-restricted.ts).
  'access_owner_reads_restricted',
  // GBRA-108: raw-only rules, audience members and members-read-lineage (doctor/checks/access-lineage.ts).
  'access_raw_only_rules',
  'access_audience_members',
  'access_members_read_lineage',
  // GBRA-108 design 1: labelled-only members (doctor/checks/access-labelled-only.ts).
  'access_labelled_only_members',
  // GBRA-582 item 9: pages no enabled member reads (doctor/checks/access-pages-read-by-nobody.ts).
  'access_pages_read_by_nobody',
  // GBRA-585: shared sources no member key reads, live keys of disabled members (doctor/checks/access-reach.ts).
  'access_shared_source_unread',
  'access_disabled_member_credentials',
  // GST-1158 F3: attest credentials that read a shared-scope source as the person (doctor/checks/attest-read-access.ts).
  'attest_read_shared_scope',
  // GBRA-504: guest sources, their writers and the owner credentials that read them (doctor/checks/guest-source.ts).
  'guest_source',
  'extractor_facts_expired',
  'legacy_facts_read_guard',
  'unwithdrawn_facts',
  'purged_page_facts',
  'loop_facts_drift',
  // #9906: people promotes that stopped before their receipt settled (doctor/checks/people-promotions.ts).
  'people_promotions_pending',
  'ontology_facts_fenced',
  'orphan_persistence_bindings',
  'foreign_ownership_marker',
  'coordination_lock_location',
  'safe_index_pending',
  'self_capture',
  'brain_score',
  // W1: belief ledger coverage intervals, drift, orphan lifetimes and unsafe restores.
  'belief_ledger_coverage',
  'calibration_freshness',
  'child_table_orphans',
  'chronicle_projection_health',
  'auto_chronicle',
  'chronicle_config_invalid',
  'chronicle_duplicate_events',
  // #13349: an on/off setting whose stored word does not do what it says.
  'config_switch_words',
  'facts_drain',
  'fact_take_vectors',
  'code_chunk_metadata',
  'content_hash_duplicates',
  'content_sanity_audit_recent',
  'contextual_retrieval_coverage',
  // #8744: configured per_chunk_synopsis tier vs the chunks that carry it.
  'synopsis_tier_coverage',
  'contradictions',
  'conversation_facts_backlog',
  'conversation_format_coverage',
  'conversation_parser_probe_health',
  'cross_modal_modality_backfill',
  'cycle_freshness',
  'dangling_aliases',
  'effective_date_health',
  // #4795 — reindex-search-vector marker still set: keyword index split
  // across two tokenizers until the resumed run finishes.
  'fts_reindex_incomplete',
  'embed_staleness',
  'embedding_column_registry',
  'embedding_env_override',
  // #6113: a bare legacy embedding_model DB row; the fix previews migrate embeddings.
  'embedding_identity_unqualified',
  // #5137: an env provider key shadowing a different config key.
  'embedding_key_source',
  'embedding_migration_state',
  // GBRA-248 W0b: the config file disables embeddings over a database that holds vectors (doctor/checks/embedding-plane.ts).
  'embedding_plane_disagreement',
  'embedding_provider',
  // #5691: query-instruction advisory for instruction-style embedding models.
  'embedding_query_prefix',
  'embedding_state',
  'embedding_width_consistency',
  'embeddings',
  'entity_link_coverage',
  'eval_drift',
  'extract_atoms_backlog',
  // #6325: managed atom origins held after repeated extraction failures.
  'extract_atoms_held_failed',
  // #9820: batch route batches that need a pickup or a person, and answers unapplied for 3 days.
  'model_batches_stuck',
  'extract_health',
  // Large pages A7: page extractions that read only part of their input.
  'extraction_input_truncated',
  // PR 4 (Wave B incremental derivation, transcripts): conversation pages held because no format is detected over them.
  'conversation_detection_ambiguous',
  // PR 4 (Wave B incremental derivation, transcripts): segmented derivations held back by a model without a price.
  'derivation_unpriced_model',
  'facts_embedding_width_consistency',
  'facts_extraction_health',
  'facts_health',
  'frontmatter_integrity',
  'frontmatter_repairable',
  'malformed_path_pages',
  'memory_writeback',
  'core_memory',
  'compiled_context_withdrawal_stale',
  'compiled_context_withdrawal_hygiene',
  'grade_confidence_drift',
  'graph_coverage',
  'graph_signals_coverage',
  // Which extraction prompts resolve relative dates (informational).
  'extraction_date_grounding',
  'hidden_by_search_policy',
  'image_assets',
  // #6529: image pages without an image vector, apart from text coverage (plus NULL source_path and held images).
  'image_embedding_coverage',
  'integrity',
  'jsonb_integrity',
  // #4222 — near-empty entity pages that accreted huge edge counts (junk
  // hubs polluting the graph): a data-quality signal, sibling of
  // scraper_junk_pages / graph_coverage.
  'junk_entity_hubs',
  'link_resolution_opportunity',
  'links_extraction_lag',
  'markdown_body_completeness',
  'nightly_quality_probe_health',
  'ocr_health',
  'orphan_ratio',
  'oversized_pages',
  'parked_effects',
  // #6741: managed purges parked after repeated failures (doctor/checks/purge-parks.ts).
  'purge_parked_pages',
  // GST-2689: origins kept from the purge because a page derived from them could not be labelled private (doctor/checks/purge-parks.ts).
  'derived_origin_parked',
  // #13375: claimed folders gbrain sync still refuses while managed writing is off (doctor/checks/claimed-folder-sync.ts).
  'claimed_folder_sync',
  // #9469: recent purges this process's purge mirror lacks, so a restore could not replay them (doctor/checks/purge-mirror.ts).
  'purge_mirror',
  // Wave B PR 4: fact purge sweeps of stored derivation results still pending or stalled (doctor/checks/derivation-purge-sweeps.ts).
  'derivation_purge_sweeps',
  'partial_embedding',
  'pglite_scratch_probe',
  'quarantined_pages',
  'raw_provenance',
  'flagged_pages',
  'salience_health',
  'scraper_junk_pages',
  'slug_collisions',
  'source_config_shape',
  'source_routing_health',
  'stale_mentions',
  // GST-1943: storage shelf cards that fail the card schema, interim records not adopted, a hosted shelf directory gone.
  // GBLIB-289767: attached read-only external reference libraries (doctor/checks/libraries.ts).
  'libraries',
  'storage_manifest',
  'stub_guard_24h',
  // Fact supersession threshold calibrated for the active embedding model (facts/supersession-threshold.ts).
  'supersession_calibration',
  // #6590: whether the embedding model has measured fact admission cosine floors (search/fact-relevance.ts).
  'fact_admission_floors',
  'sync_failures',
  // #5984: unfinished managed sync cursors, their remaining entries and indexing ETA.
  'managed_sync_backlog',
  'sync_freshness',
  // #6858 ask 6: p95 commit→searchable of managed sources over 24 h (doctor/checks/managed-sync-latency.ts).
  'managed_sync_latency',
  // GBRA-133 PR 2a: the resident that syncs each local source on commit, or none with the fix (doctor/checks/commit-notifier.ts).
  'commit_notifier',
  // #5063: source checkouts with commits not on their upstream or stale uncommitted changes.
  'git_convergence',
  // #5186: an ownership marker committed to a source checkout's Git index.
  'tracked_ownership_marker',
  // #7381: a source checkout behind its upstream, write-through files or staged files waiting for a commit, unpushed commits outside the source root (doctor/checks/git-writer.ts).
  'checkout_lagging',
  'dirty_age',
  'commits_outside_source_root',
  'quarantined_changes',
  // #13111: a removed, unhardened or moved source whose repository still pushes (doctor/checks/backup-still-on.ts).
  'backup_still_on',
  // PR B: commits in a source checkout that gbrain's commit ledger does not name, and page files left uncommitted (doctor/checks/foreign-writers.ts).
  'foreign_writers',
  'takes_count',
  'takes_weight_grid',
  // #5836: active facts with no entity (invisible to entity recall and the conflict sweep).
  'unlinked_facts',
  // GST-1158: QM's proposed writes awaiting the owner (doctor/checks/memory-proposals.ts).
  'memory_proposals_pending',
  // L1: the owner and company agent policies' state (doctor/checks/policy-valid.ts).
  'policy_valid',
  // GST-4183 3c-B: served.json against the approvals, the policy hooks' file fallback (doctor/checks/policy-served.ts).
  'policy_served_mismatch',
  // GST-4183 3c-B part 2: each harness here runs the policy hook while enforced (doctor/checks/policy-hook.ts).
  'policy_hook_missing',
  // C2: confirmed standing rules whose keyless checks fail (doctor/checks/rules-regression.ts).
  'rules_regression',
  // #7160: title-prefixed person pages that likely duplicate an unprefixed page (preview only).
  'person_title_duplicates',
  // plan autoplan-20261117192252 PR 1: likely duplicate person and company pages (read-only, gbrain dedupe --preview).
  'entity_duplicates',
  // GST-3609 PR C: the person links gbrain dedupe auto --apply made in the last 24 hours (informational, always ok).
  'dedupe_auto_links',
  // Nightly learning: the newest learning_derive run and the kept/undone share of the note (doctor/checks/learning-note.ts).
  'learning_note',
  // Onboarding PR 2: whether the first-session suggestion is armed and why not (doctor/checks/first-session-suggestion.ts).
  'first_session_suggestion',
  // Git-canonical G1: the database compared with the commit at HEAD per source, informational (doctor/checks/db-ahead-of-git.ts).
  'db_ahead_of_git',
  // Git-canonical G3: how far each strict source's index trails HEAD (doctor/checks/git-index-lag.ts).
  'git_index_lag',
  // GST-2492 PR 2: facts of a strict source without a Git home, or held for more than 30 days (doctor/checks/strict-facts-outside-git.ts).
  'strict_facts_outside_git',
  // GST-1601: local edits adopted in the last 24 h per source (doctor/checks/local-edit-adoptions.ts).
  'local_edit_adoptions',
  'edge_validity',
  'text_projection_readiness',
  'timeline_coverage',
  'timeline_orphans',
  'timeline_history',
  // #6147: imported conversation pages that may still carry a typed credential (cached audit).
  'transcript_secret_exposure',
  // GST-2988 PR 3: the secret store's entries, backups, keys, spool and held-back commits (doctor/checks/secret-store.ts).
  'secret_store',
  // GST-2768: the conversation archive keeping up with the harness sessions (doctor/checks/transcript-archive.ts).
  'transcript_archive_freshness',
  // GST-2731: facts pages with undated fact lines (doctor/checks/facts-pages.ts).
  'facts_undated_lines',
  // #5254 — pages written database-only to a source with no canonical owner.
  'unbound_source',
  'undeclared_db_only_pages',
  // #6696 B5: live pages whose canonical file is missing on the owner host (doctor/checks/ghost-pages.ts).
  'ghost_pages',
  // #6948: files recorded by several live pages (origin twins) and the pages_live_origin_key index (doctor/checks/origin-twins.ts).
  'origin_twins',
  // #7305: live pages whose slug their recorded file path does not derive, and whose file lacks the slug: stamp (doctor/checks/slug-path-mismatch.ts).
  'slug_path_mismatch',
  // #6729: inexact renames whose identity sync did not keep, until the pair gets a disposition (doctor/checks/rename-identity-downgrades.ts).
  'rename_identity_downgrades',
  // Pages whose file came in without most of its Timeline in the last 30 days (doctor/checks/timeline-cut.ts).
  'timeline_cut_by_file',
  // Pages stored under an older spelling of their name, until `gbrain repair slug-spelling` moves them (doctor/checks/legacy-slug-spellings.ts).
  'legacy_slug_spellings',
  // #6609: live pages of a classic checkout whose recorded file a full sync would not find (doctor/checks/missing-recorded-files.ts).
  'missing_recorded_files',
  // #13447: pointers in the notes folders whose stored file is gone (doctor/checks/stored-file-pointers.ts).
  'stored_file_pointers',
  // #7130: soft-deleted pages a managed sync removed although Git never held their file (doctor/checks/uncommitted-sync-deletions.ts).
  'uncommitted_sync_deletions',
  // #6865: committed files of a managed Git source with no page and no hold, from the stored detector result (doctor/checks/unindexed-files.ts).
  'unindexed_files',
  // GBRA-150: pages a managed sync committed past the freshness target that search cannot fully see (doctor/checks/landing-gaps.ts).
  'sync_landing_gaps',
  // #6712: live pages whose database-only edit an incremental sync overwrote without a hold (doctor/checks/overwritten-edits.ts).
  'sync_overwritten_db_edits',
  // Text written into a page's file while gbrain replaced it, kept because it could not go back by itself (doctor/checks/late-text.ts).
  'late_text_kept',
  // #8071: rows a managed sync's checkpoint moved past, compared with the file at the checkpoint commit (doctor/checks/rows-behind.ts).
  'sync_rows_behind_checkpoint',
  // #7891: provenance stamps and trust markers a write removed before #7892 (doctor/checks/provenance-stamp-drift.ts).
  'provenance_stamp_drift',
  'unified_multimodal_coverage',
  'unverified_extractions',
  'voice_gate_health',
]);

/**
 * Skill dispatcher signals. RESOLVER.md reachability, skill frontmatter
 * conformance, brain-first compliance, expert-routing, filing audit.
 *
 * Deliberately small: only checks that scan the host's `skills/` tree or
 * skill-routing fixtures. Brain-data quality checks (even ones with a
 * skill-flavored name) live under 'brain'.
 */
export const SKILL_CHECK_NAMES: ReadonlySet<string> = new Set([
  'memory_verbs_usage',
  'resolver_health',
  'retrieval_reflex_health',
  // Harness hook adapters: per-channel push-context visibility (sibling of
  // retrieval_reflex_health — same "is my agent's context wiring live?" question).
  'volunteer_channels',
  'skill_brain_first',
  'skill_conformance',
  'skills_manifest_integrity',
  'skill_currency',
  'skill_preconditions',
  // Skill size, growth since the last diet, triggers, and drift against this gbrain (gbrain skillpack health).
  'skill_health',
  // Skill-saved hooks: unsafe hooks that never run, and each hook's last outcome (gbrain skills hooks).
  'skill_save_hooks',
  // Personal skill follow state: quarantined revisions and revoked enrollments (gbrain skills follow-dir).
  'skill_follow_health',
  // Skillpack update journals (crash-pending updates, kept backups).
  'skillpack_update_incomplete',
  'skillpack_backups',
  'whoknows_health',
]);

/**
 * Infrastructure liveness signals. DB, workers, OAuth, RLS, locks, providers.
 */
export const OPS_CHECK_NAMES: ReadonlySet<string> = new Set([
  // The effective chat_fallback_chain, its config plane, the providers it reaches and per-entry readiness.
  'chat_fallback_chain',
  // Agent operator wave: is an agent harness wired to this brain (registration read; --only adds the smoke test).
  'harness_wiring',
  // GBRA-377 PR B: the skill-resolver hook lane's hook, catalog freshness and recent error codes; silent when unconfigured (doctor/checks/skill-resolver.ts).
  'skill_resolver',
  // Cat 41: the provider-use decision gbrain setup recorded; declined = no provider request (discovery, probe).
  'provider_consent',
  'frontmatter_hook',
  // URL source clones with no record of who added them (url-source-origin.ts).
  'url_source_origin',
  // F4b: PGLite row-delta planner statistics / Postgres autovacuum ANALYZE lag on the hot tables.
  'planner_stats_stale',
  // #6770: MCP request-log size and retention prune (mcp-request-log-retention.ts).
  'mcp_request_log_retention',
  'alternative_providers',
  'autopilot_fanout_concurrency',
  'autopilot_lock_scope',
  'bootstrap_hook_schema_pairing',
  'bootstrap_harness_health',
  'bootstrap_hooks_heartbeat',
  'bootstrap_last_verify',
  'memorable_relay_health',
  'backup_coverage',
  'bootstrap_push_health',
  'bootstrap_durability_job',
  'bootstrap_runbook_skew',
  'bootstrap_serve_lock',
  'batch_retry_health',
  'canonical_content_writes',
  // Sources opted out of, or parked by, the shared-skills migration (checks/shared-skills.ts).
  'shared_skills_sources',
  'brainstorm_health',
  'connectors',
  'dream_paid_loop',
  // W3 (GBRA-224): self-heals that reached their bound (doctor/checks/dream-write-deferred.ts, embedding-restamp.ts).
  'dream_write_deferred',
  'embedding_restamp_stalled',
  'connection',
  // A brain on the opt-in rust-next engine (doctor/checks/rust-engine.ts).
  'rust_saves',
  'rust_files',
  'rust_embeddings',
  'rust_upkeep',
  'rust_backup',
  'db_only_collector_collision',
  'federation_health',
  'google_file_modes',
  // #5012 item 9: a Google source's configured calendar was unreadable at its last sync (doctor/checks/google-calendar.ts).
  'google_calendar_readable',
  // #7073: a Google source's last sync could not reach a service (API disabled, scope not granted) (doctor/checks/google-api-access.ts).
  'google_api_access',
  'google_oauth',
  'home_dir_in_worktree',
  // Encrypted credentials on this machine: local owner only, never recorded (doctor/checks/custody.ts).
  'custody',
  // Keys that come from 1Password: local owner only, never recorded (doctor/checks/onepassword-sync.ts).
  'onepassword_sync',
  // Chat apps linked on this machine: local owner only, never recorded (doctor/checks/chat-apps.ts).
  'chat_apps',
  'mount_path_boundary',
  'spend_hook',
  // #13791: child safety alerts and requests the relay never got to the parent (doctor/checks/relay-parent-cards.ts).
  'relay_parent_cards',
  // GBRA-108: cron commands that run gbrain without GBRAIN_HOME (doctor/checks/cron-gbrain-home.ts).
  'cron_gbrain_home',
  // Names in a folder's .env that gbrain does not take (doctor/checks/folder-env-names.ts).
  'folder_env_names',
  'index_audit',
  'npm_squat',
  'oauth_client_scope_health',
  'oauth_confidential_client_health',
  'orphan_clones',
  'persistence_capacity',
  'persistence_compaction',
  // #6712 PR 2: the managed-sync soak counters (interventions, content decisions), informational.
  'sync_soak_counters',
  'persistence_counter_drift',
  'worktree_refresh_stuck',
  'managed_guard_schema_drift',
  'publication_refusals',
  'persistence_request_growth',
  'persistence_request_indexes',
  'persistence_write_stall',
  'lost_caller_writes',
  // #6650: terminal write receipts that block work or are a gbrain-defect class (doctor/checks/persistence-requests.ts).
  'persistence_terminal_failures',
  'stale_frontmatter_keys',
  'maintenance_write_drift',
  'managed_sync_not_moving',
  // #6858: a managed sync run stopped on a page that did not commit, failed past an hour (doctor/checks/managed-sync-blocked.ts).
  'managed_sync_blocked',
  // #6712 PR 4a: the read-only convergence shadow's counts (doctor/checks/managed-sync-convergence.ts).
  'managed_sync_convergence',
  // #6712 PR 4b: sync.admission is not normal, so managed sync admits less than it classifies (doctor/checks/sync-admission.ts).
  'sync_admission_restricted',
  'persistence_session_timeouts',
  // #6317: consumer heartbeat rows and host identity (doctor/checks/persistence-consumers.ts).
  'two_consumers_on_host',
  'consumers_without_heartbeat',
  'host_identity_mismatch',
  // GBRA-248 W0a: managed writes waiting on an owner host quiet past the stale window (doctor/checks/owner-host-stale.ts).
  'owner_host_stale',
  // #6696 C6: a live serve or worker on an older build than this checkout (doctor/checks/persistence-consumers.ts).
  'serve_build_drift',
  // #7245: serve, the jobs supervisor, worker parents and job children on different builds (doctor/checks/runtime-build-skew.ts).
  'runtime_build_skew',
  // GBRA-156: the warm CLI socket refused CLI calls by identity part in the last 24 h (doctor/checks/cli-socket-refusals.ts).
  'cli_socket_refusals',
  'stale_embedding_effects',
  'vector_plan',
  'keyword_plan',
  'writer_version',
  'segmented_storage',
  'pgbouncer_prepare',
  'pglite_data_dir',
  // #6573: a local IPC socket path over the platform's AF_UNIX budget (doctor/checks/local-ipc.ts).
  'ipc_socket_path',
  // db-availability loop: engine-fit + repair-recurrence signals.
  'pglite_scale',
  'db_repair_recurrence',
  'pglite_leftovers',
  // Engine graduation (PGLite -> Postgres) interrupted / split brain.
  'graduation_interrupted',
  'pgvector',
  'postgres_cancellation_driver',
  'plugin_lane_collision',
  'pool_budget',
  // GBRA-133: session connections across every process vs the pooler's per-role limit (doctor/checks/session-lane.ts).
  'session_lane_budget',
  'progressive_batch_audit_health',
  'queue_health',
  // Wakeshift PR 1: report-back key, enabled state and dead/id_reused watches (doctor/checks/wakeshift.ts).
  'wakeshift',
  // Wakeshift PR 2: installed @wakeshift/openclaw vs the pinned version (doctor/checks/wakeshift-openclaw.ts).
  'wakeshift_openclaw',
  // #4578: brain-wide maintenance jobs dying at their deadline.
  'global_maintenance_timeouts',
  // GBRA-130 C-6: no completed brain-wide pass while jobs fail or a phase keeps blocking it.
  'global_maintenance_stalled',
  // GBRA-438: free unattended upkeep (maintenance.last_run) overdue or failing.
  'unattended_maintenance',
  'embed_backfill_stalled',
  // #7117: the content-drift sweep's latest batch failed.
  'content_drift_sweep',
  'connector_account_mismatch',
  // GST-3216: owner identifiers and the owner page (doctor/checks/owner-identity.ts).
  'brain_audience',
  'owner_identity',
  // #5157: queued jobs from before the v0.50 authority cutover block every worker.
  'legacy_job_authority',
  // F3: legacy tokens on the JSONB-only grant shape (info) and grant drift (warn).
  'legacy_token_grant_shape',
  'legacy_token_grant_drift',
  // Lane E: tokens minted without scopes (grandfathered read+write+admin).
  'legacy_token_null_scope',
  // D4: grants whose operation snapshot or stored surface keeps operations their scopes allow out of reach.
  'grant_new_ops_available',
  // GST-363: credentials or local bot agents reading chat from several channels the same way for everyone who talks to their agent.
  'unscoped_multi_user_token',
  'reranker_health',
  'rls',
  // The session's TLS state on a non-loopback Postgres host (doctor/checks/postgres-tls.ts).
  'postgres_tls',
  // #7632: every gbrain function that pins a search_path ends it with pg_temp.
  'function_search_path',
  // GST-2885: every purge and withdrawal guard carries its row_security_active ledger check (#7632/#7659).
  'guard_ledger_checks',
  // GST-3032: the owner-only delete triggers that mark rows derived from a removed owner-only origin (v322).
  'owner_only_marks_triggers',
  // What the retired Rust engine's shadow mode left in a Postgres brain or on this machine (doctor/checks/shadow-leftovers.ts).
  'shadow_leftovers',
  // A Postgres brain whose server_encoding is not UTF8 (doctor/checks/database-encoding.ts).
  'database_encoding',
  'rls_event_trigger',
  'search_mode',
  'decide_health',
  'pool_reap_health',
  'self_upgrade_health',
  'bun_runtime',
  'stale_locks',
  'subagent_capability',
  'subagent_health',
  'supervisor',
  'supervisor_niceness',
  'supervisor_singleton',
  'sync_consolidation',
  'wedged_queue',
  'orphaned_private_queue',
  'worker_oom_loop',
]);

/**
 * gbrain-itself coherence signals. Schema migrations, version drift, audit
 * housekeeping. Default category for unknown names (with stderr warn).
 */
export const META_CHECK_NAMES: ReadonlySet<string> = new Set([
  // The one-time behavior-change disclosure, readable again here (read-only).
  'behavior_changes',
  // #7142: checks with no result from the last 24 h on a quick-tier or capped run (doctor/last-known.ts).
  'doctor_last_known',
  // Agent operator wave E11: recent agent dead ends from the agent-contract event log.
  'agent_contract',
  'cycle_phase_scope',
  'default_source_local_path',
  'eval_capture',
  'retrieval_feedback_health',
  // #4613 — links_link_source_check CHECK shape: schema coherence healed by
  // `gbrain apply-migrations` (sibling of pages_upsert_arbiter).
  'links_link_source_check',
  'minions_migration',
  'multi_source_drift',
  'pack_upgrade_available',
  // #550 — pages UNIQUE(source_id, slug) upsert arbiter presence: schema
  // coherence healed by `gbrain apply-migrations` (sibling of
  // timeline_dedup_index / schema_version).
  'pages_upsert_arbiter',
  // #5216: the resumable pages.knowledge_revision backfill (resumed by apply-migrations --force-schema).
  'revision_backfill',
  'schema_columns',
  // #7776: function bodies an older gbrain's schema replay reverted (init --migrate-only reinstalls them).
  'schema_function_bodies',
  // #6911: tables the applied migrations created that are missing (repair missing-tables recreates rebuildable caches).
  'schema_missing_tables',
  'table_rules',
  'schema_pack_active',
  'schema_pack_consistency',
  'schema_pack_source_drift',
  'schema_version',
  'slug_fallback_audit',
  // #6712 PR 2: retired sync.* keys stored on the brain and no longer applied.
  'sync_config_keys',
  'timeline_dedup_index',
  'type_proliferation',
  'upgrade_errors',
]);

/**
 * Stderr warn-once gate for unknown check names. Exported as a test seam so
 * the categorizer test can re-trigger warns.
 */
const _warnedUnknown = new Set<string>();
export function _resetUnknownCheckWarningsForTest(): void {
  _warnedUnknown.clear();
}

/**
 * Map a check name to its category. Unknown names fall through to 'meta'
 * with a once-per-process stderr warning — the test in
 * `test/doctor-categories.test.ts` is the structural guard, and the warn is
 * the runtime backstop so contributors notice in dev before CI fails.
 */
export function categorizeCheck(name: string): CheckCategory {
  if (BRAIN_CHECK_NAMES.has(name)) return 'brain';
  if (SKILL_CHECK_NAMES.has(name)) return 'skill';
  if (OPS_CHECK_NAMES.has(name)) return 'ops';
  if (META_CHECK_NAMES.has(name)) return 'meta';
  if (!_warnedUnknown.has(name)) {
    _warnedUnknown.add(name);
    process.stderr.write(
      `[doctor-categories] unknown check name '${name}' — defaulting to 'meta'. Add it to src/core/doctor-categories.ts.\n`,
    );
  }
  return 'meta';
}

/**
 * Skill-category check group. Used by buildChecks's scope-branch gates to
 * SKIP the (expensive, filesystem-walking) skill check group when the caller
 * asked for scope=brain. This is the load-bearing escape hatch that makes
 * `gbrain doctor --scope=brain` sub-second on a brain with thousands of
 * skills (per D9 in the plan).
 *
 * Use this set as the source of truth for "do these checks belong to the
 * skill group that the scope-branch gate skips?" — keeping the gate
 * categorization and the per-check categorization aligned.
 */
export const SKILL_CHECK_GROUP_NAMES: ReadonlySet<string> = SKILL_CHECK_NAMES;

/**
 * W4: the page class of `DoctorReport.alert`. Each name is an existing check that, at the status given or worse,
 * means the brain needs someone now; every other check (skill checks included) never pages. `warn`: a warning
 * pages too; `fail`: only a failure pages (that check's warning is an early or advisory state). Drift-guarded in
 * test/doctor-categories.test.ts against the emitted check names.
 */
export const PAGE_CHECK_LEVELS: ReadonlyMap<string, 'warn' | 'fail'> = new Map([
  ['connection', 'fail'],
  ['schema_version', 'warn'],
  ['schema_missing_tables', 'fail'],
  ['table_rules', 'fail'],
  ['minions_migration', 'warn'],
  ['persistence_terminal_failures', 'warn'],
  ['persistence_write_stall', 'warn'],
  ['runtime_build_skew', 'fail'],
  ['managed_sync_blocked', 'fail'],
  ['managed_sync_not_moving', 'fail'],
  ['global_maintenance_stalled', 'fail'],
  ['jsonb_integrity', 'warn'],
  ['rls', 'fail'],
  ['dream_paid_loop', 'warn'],
  ['dream_write_deferred', 'warn'],
  ['embedding_restamp_stalled', 'warn'],
  ['extract_health', 'fail'],
  ['checkout_lagging', 'fail'],
]);

export const PAGE_CHECK_NAMES: ReadonlySet<string> = new Set(PAGE_CHECK_LEVELS.keys());
