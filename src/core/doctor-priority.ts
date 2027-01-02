/**
 * Doctor check priority (GST-4426): every check `gbrain doctor` can emit is either `p0` or `hygiene`.
 *
 * The rule that keeps p0 tight: a check is p0 when a non-ok result means one of
 *   - security: a secret or credential is exposed, or an access or database guard is missing;
 *   - privacy: private content is readable by someone it should not be, or a privacy label, purge or
 *     withdrawal did not take;
 *   - data loss or corruption: a write was lost, overwritten or never committed, or stored rows are corrupt;
 *   - hard outage: the brain cannot connect, migrate, serve, write, sync or run its workers until someone acts;
 *   - money: a paid loop keeps spending until it is stopped.
 * Everything else is hygiene: coverage and backlogs, chronic cleanup, drift that does not lose a write,
 * optimization, freshness, suggestions and information. A chronic warning that only asks for cleanup stays
 * hygiene even when it is about an important area.
 *
 * Every page-class check (PAGE_CHECK_LEVELS, what `--alert` pages on) and every lost-write check
 * (LOST_WRITE_CHECKS) is p0. test/doctor-priority.test.ts holds the contract: the two sets below are disjoint
 * and together equal every categorized check name, so a new check that is in no set fails the test. At run
 * time an unclassified name counts as p0 (checkPriority in src/commands/doctor/priority.ts warns once), so it
 * is never hidden from paging.
 *
 * `gbrain doctor --priority p0|hygiene|all` (default all) selects by priority (src/commands/doctor/priority.ts).
 */

export type CheckPriority = 'p0' | 'hygiene';
export type DoctorPriority = CheckPriority | 'all';
export const DOCTOR_PRIORITIES: readonly DoctorPriority[] = ['p0', 'hygiene', 'all'];

export const P0_CHECK_NAMES: ReadonlySet<string> = new Set([
  // Security: a secret or credential is exposed, or an access or database guard that keeps callers apart is missing.
  'access_disabled_member_credentials', 'access_may_act_for_wildcard', 'custody', 'function_search_path', 'google_oauth',
  'guard_ledger_checks', 'legacy_token_null_scope', 'npm_squat', 'owner_only_marks_triggers', 'policy_hook_missing', 'policy_served_mismatch', 'postgres_tls', 'rls',
  'rls_event_trigger', 'secret_store', 'shared_stdio_binding', 'transcript_secret_exposure',
  'unscoped_multi_user_token', 'unscoped_shared_reads',
  // Privacy: private content is readable by someone it should not be, or a privacy label, purge or withdrawal did not take.
  'atom_fence_rows', 'backup_still_on', 'compiled_context_withdrawal_stale', 'derivation_purge_sweeps', 'derived_visibility', 'google_file_modes', 'mount_path_boundary', 'open_shared_pages', 'purge_mirror',
  'purge_parked_pages', 'purged_page_facts', 'unlabeled_people_folders',
  // Data loss or corruption: a write was lost, overwritten or never committed, a deletion Git never held, or a stored row is corrupt.
  'db_ahead_of_git', 'dream_write_deferred', 'git_index_lag', 'jsonb_integrity', 'late_text_kept', 'lost_caller_writes',
  'missing_recorded_files', 'owner_host_stale', 'persistence_terminal_failures', 'persistence_write_stall',
  'publication_refusals', 'segmented_tiling', 'stored_file_pointers', 'strict_facts_outside_git', 'sync_overwritten_db_edits', 'sync_rows_behind_checkpoint',
  'table_rules', 'uncommitted_sync_deletions',
  // Hard outage: the brain cannot connect, migrate, serve, write, sync or run its workers until someone acts.
  'claimed_folder_sync', 'connection', 'rust_saves', 'embed_backfill_stalled', 'embedding_restamp_stalled', 'extract_health', 'global_maintenance_stalled',
  'legacy_job_authority', 'managed_guard_schema_drift', 'managed_sync_blocked', 'managed_sync_not_moving', 'minions_migration', 'pages_upsert_arbiter',
  'runtime_build_skew', 'schema_missing_tables', 'schema_version', 'wedged_queue', 'worker_oom_loop',
  // Child safety: an alert or request from a child's device never reached the parent.
  'relay_parent_cards',
  // Money: a paid loop that keeps spending until it is stopped.
  'dream_paid_loop',
]);

export const HYGIENE_CHECK_NAMES: ReadonlySet<string> = new Set([
  'chat_apps', 'onepassword_sync', 'rust_backup', 'rust_embeddings', 'rust_files', 'rust_upkeep',
  'abandoned_threads', 'access_audience_members', 'access_labelled_only_members', 'access_members_read_lineage',
  'access_owner_reads_restricted', 'access_page_readers_backfill', 'access_pages_read_by_nobody',
  'access_policy_invalid', 'access_policy_pending', 'access_policy_store_mismatch', 'access_policy_widening_held',
  'access_raw_only_rules', 'access_readers_malformed', 'access_recent_narrowings', 'access_shared_source_unread',
  'access_unknown_readers', 'agent_contract', 'agent_session_facts', 'alternative_providers',
  'atom_provenance_drift', 'atom_retirements_restorable', 'attest_read_shared_scope', 'auto_chronicle',
  'autopilot_fanout_concurrency', 'autopilot_lock_scope', 'backup_coverage',
  'batch_retry_health', 'behavior_changes', 'belief_ledger_coverage', 'bootstrap_durability_job',
  'bootstrap_harness_health', 'bootstrap_hook_schema_pairing', 'bootstrap_hooks_heartbeat', 'bootstrap_last_verify',
  'bootstrap_push_health', 'bootstrap_runbook_skew', 'bootstrap_serve_lock', 'brain_audience', 'brain_score', 'brainstorm_health',
  'bun_runtime', 'calibration_freshness', 'canonical_content_writes', 'captured_facts_active', 'chat_fallback_chain',
  'checkout_lagging', 'child_table_orphans', 'chronicle_config_invalid', 'chronicle_duplicate_events',
  'chronicle_projection_health', 'cli_socket_refusals', 'code_chunk_metadata', 'commit_notifier',
  'commits_outside_source_root', 'connector_account_mismatch', 'connector_checkpoints', 'connector_held_items',
  'connectors', 'consumers_without_heartbeat', 'content_drift_sweep', 'content_hash_duplicates',
  'content_sanity_audit_recent', 'contextual_retrieval_coverage', 'contradictions',
  'conversation_detection_ambiguous', 'conversation_facts_backlog', 'conversation_format_coverage',
  'conversation_label_facts', 'conversation_outcomes_stale', 'conversation_parser_probe_health',
  'compiled_context_withdrawal_hygiene', 'config_switch_words', 'coordination_lock_location', 'core_memory', 'credential_projection_pending', 'cron_gbrain_home',
  'cross_modal_modality_backfill', 'cycle_freshness', 'cycle_phase_scope', 'dangling_aliases', 'database_encoding',
  'db_only_collector_collision', 'db_repair_recurrence', 'decide_health', 'dedupe_auto_links',
  'default_source_local_path', 'derivation_unpriced_model', 'derived_origin_parked', 'dirty_age',
  'doctor_last_known', 'edge_validity', 'effective_date_health', 'embed_staleness', 'embedding_column_registry',
  'embedding_env_override', 'embedding_identity_unqualified', 'embedding_key_source', 'embedding_migration_state',
  'embedding_plane_disagreement', 'embedding_provider', 'embedding_query_prefix', 'embedding_state',
  'embedding_width_consistency', 'embeddings', 'entity_duplicates', 'entity_link_coverage', 'eval_capture',
  'eval_drift', 'extract_atoms_backlog', 'extract_atoms_held_failed', 'extraction_date_grounding',
  'extraction_input_truncated', 'extractor_facts_expired', 'fact_admission_floors', 'fact_bulk_dates',
  'fact_take_vectors', 'facts_drain', 'facts_embedding_width_consistency', 'facts_extraction_health', 'facts_health',
  'facts_redaction_marker', 'facts_undated_lines', 'federation_health', 'fence_integrity',
  'first_session_suggestion', 'flagged_pages', 'folder_env_names', 'foreign_ownership_marker', 'foreign_writers', 'frontmatter_hook',
  'frontmatter_integrity', 'frontmatter_repairable', 'fts_reindex_incomplete', 'generation_held',
  'generation_pending', 'generation_retirements', 'ghost_pages', 'git_convergence', 'git_held_files',
  'global_maintenance_timeouts', 'google_api_access', 'google_calendar_readable',
  'grade_confidence_drift', 'graduation_interrupted', 'grant_new_ops_available', 'graph_coverage',
  'graph_signals_coverage', 'guest_source', 'harness_wiring', 'hidden_by_search_policy', 'home_dir_in_worktree',
  'host_identity_mismatch', 'image_assets', 'image_embedding_coverage', 'index_audit', 'integrity',
  'ipc_socket_path', 'junk_entity_hubs', 'keyword_plan', 'learning_note', 'legacy_facts_read_guard', 'legacy_slug_spellings',
  'legacy_token_grant_drift', 'legacy_token_grant_shape', 'libraries', 'link_resolution_opportunity', 'links_extraction_lag',
  'links_link_source_check', 'local_edit_adoptions', 'loop_facts_drift', 'maintenance_write_drift',
  'malformed_path_pages', 'managed_sync_backlog', 'managed_sync_convergence',
  'managed_sync_latency', 'markdown_body_completeness', 'mcp_request_log_retention', 'memorable_relay_health',
  'memory_proposals_pending', 'memory_verbs_usage', 'memory_writeback', 'model_batches_stuck', 'multi_source_drift',
  'nightly_quality_probe_health', 'oauth_client_scope_health', 'oauth_confidential_client_health', 'ocr_health',
  'ontology_facts_fenced', 'origin_twins', 'orphan_clones', 'orphan_persistence_bindings',
  'orphan_ratio', 'orphaned_private_queue', 'outside_content_fences', 'oversized_pages', 'owner_identity',
  'pack_upgrade_available', 'parked_effects', 'partial_embedding',
  'people_promotions_pending', 'persistence_capacity', 'persistence_compaction', 'persistence_counter_drift',
  'persistence_request_growth', 'persistence_request_indexes', 'persistence_session_timeouts',
  'person_title_duplicates', 'pgbouncer_prepare', 'pglite_data_dir', 'pglite_leftovers', 'pglite_scale',
  'pglite_scratch_probe', 'pgvector', 'planner_stats_stale', 'plugin_lane_collision',
  'policy_valid', 'pool_budget', 'pool_reap_health', 'postgres_cancellation_driver',
  'progressive_batch_audit_health', 'provenance_stamp_drift', 'provider_consent', 'quarantined_changes',
  'quarantined_pages', 'queue_health', 'raw_provenance', 'rename_identity_downgrades', 'reranker_health',
  'resolver_health', 'retrieval_feedback_health', 'retrieval_reflex_health', 'revision_backfill', 'rules_regression',
  'safe_index_pending', 'salience_health', 'schema_columns', 'schema_function_bodies',
  'schema_pack_active', 'schema_pack_consistency', 'schema_pack_source_drift', 'scraper_junk_pages', 'search_mode',
  'segmented_storage', 'self_capture', 'self_upgrade_health', 'serve_build_drift',
  'session_lane_budget', 'shadow_leftovers', 'shared_skills_sources', 'skill_brain_first', 'skill_conformance', 'skill_currency',
  'skill_follow_health', 'skill_health', 'skill_preconditions', 'skill_save_hooks', 'skill_resolver', 'skillpack_backups', 'skillpack_update_incomplete',
  'skills_manifest_integrity', 'slug_collisions', 'slug_fallback_audit', 'slug_path_mismatch', 'source_config_shape',
  'source_routing_health', 'spend_hook', 'stale_embedding_effects', 'stale_frontmatter_keys', 'stale_locks', 'stale_mentions',
  'storage_manifest', 'stub_guard_24h', 'subagent_capability', 'subagent_health', 'supersession_calibration',
  'supervisor', 'supervisor_niceness', 'supervisor_singleton', 'sync_admission_restricted', 'sync_config_keys',
  'sync_consolidation', 'sync_failures', 'sync_freshness', 'sync_landing_gaps', 'sync_soak_counters',
  'synopsis_tier_coverage', 'takes_count', 'takes_weight_grid', 'text_projection_readiness', 'timeline_coverage',
  'timeline_cut_by_file', 'timeline_dedup_index', 'timeline_history', 'timeline_orphans', 'tracked_ownership_marker',
  'transcript_archive_freshness', 'trust_release_unpreviewed_fields', 'trust_scan', 'trust_sources_unclaimed',
  'trust_tiers', 'two_consumers_on_host', 'type_proliferation', 'unattended_maintenance', 'unbound_source',
  'undeclared_db_only_pages', 'unified_multimodal_coverage', 'unindexed_files', 'unlinked_facts',
  'unverified_extractions', 'unwithdrawn_facts', 'upgrade_errors', 'url_source_origin', 'vector_plan',
  'voice_gate_health', 'volunteer_channels', 'wakeshift', 'wakeshift_openclaw', 'whoknows_health',
  'worktree_refresh_stuck', 'write_gate_hold_ambiguous', 'write_gate_holds_stranded', 'writer_version',
]);
