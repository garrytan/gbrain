# Other 99 caught-refusal entries — preserve unchanged

TL;DR: These are the exact **99 returned, proxy-refusing entries with at least one non-ok result**. They are outside the proposed 11-propagation + 6-false-ok follow-up and must retain current behavior. This is not a list of 99 healthy or fully unknown diagnostics. A returned entry can mix valid evidence, warnings and swallowed reads.

## Boundary for a future PR body

- No registry-wide Rust skip, generic `engine.kind === rust` pass, global capability-catching wrapper, admission weakening, zero/empty-data substitutions, priority/score/exit-code changes, or edits to the catches below.
- Shared helpers may gain a narrowly named doctor opt-in only if the default is byte/behavior-preserving for these callers. In particular do not change `readClientOpUsage` globally: `transcript_archive_freshness` below uses it. Do not globally replace `listSources` or the generic doctor source reader to repair just rules.
- Preserve source scope, schema fallback and ordinary errors. The three observed direct/free-function guard warnings remain in `schema_version`, `timeline_history` and `search_mode` below; they are not extra entries.
- Full doctor parity remains an out-of-C1 follow-up, not a new request. Existing generic warnings and false-empty subchecks inside these 99 are deliberately not repaired by this bounded honesty change.

## Provenance

- Baseline source: https://github.com/garrytan/gbrain/tree/16960f75734f24195749ce864f87d55f2884d991
- Exact supplied corrected inventory: `/var/tmp/c1/054/raw/rust-sync-inventory.entries.jsonl`; SHA-256 `70f5bf3e8fc8008d67122ef24e8e5114afb0dae1b29e51b6483bd8ff9d2765ba`.
- Selection: `refusals > 0 && !error && checks.some(status !== "ok")`.
- Verified 99 distinct entries; 187 proxy refusal events; 219 returned checks.
- The current owner may change the approved checkpoint reader independently; this file does not own or edit repository code.

## Exhaustive preserve list

| # | Registry entry | Tier | Raw JSONL line | Proxy refusals | Every returned check and recorded status | Inventory callsites |
|---:|---|---|---:|---:|---|---|
| 1 | `retrieval_reflex_health` | standard | 2 | 1 | `retrieval_reflex_health`:warn; `volunteer_channels`:ok; `memory_verbs_usage`:ok | 001 |
| 2 | `connectors` | standard | 10 | 2 | `connectors`:ok; `dream_paid_loop`:warn | 007, 008 |
| 3 | `stub_guard_24h` | quick | 13 | 2 | `sync_failures`:warn | 009, 010 |
| 4 | `malformed_path_pages` | standard | 14 | 3 | `nightly_quality_probe_health`:ok; `extract_health`:warn; `conversation_facts_backlog`:ok; `extract_atoms_backlog`:ok; `atom_provenance_drift`:warn; `conversation_format_coverage`:ok; `progressive_batch_audit_health`:ok; `conversation_parser_probe_health`:ok | 011, 012, 013 |
| 5 | `persistence_capacity` | ops | 29 | 1 | `persistence_capacity`:warn | 014 |
| 6 | `persistence_terminal_failures` | ops | 30 | 1 | `persistence_terminal_failures`:warn | 015 |
| 7 | `managed_sync_not_moving` | ops | 31 | 1 | `managed_sync_not_moving`:warn | 016 |
| 8 | `managed_sync_blocked` | standard | 32 | 1 | `managed_sync_blocked`:warn | 017 |
| 9 | `sync_admission_restricted` | ops | 33 | 1 | `sync_admission_restricted`:warn | 018 |
| 10 | `persistence_compaction` | ops | 34 | 1 | `persistence_compaction`:warn | 019 |
| 11 | `serve_build_drift` | ops | 36 | 1 | `serve_build_drift`:warn | 021 |
| 12 | `schema_pack_consistency` | ops | 37 | 1 | `schema_pack_consistency`:warn | 022 |
| 13 | `links_extraction_lag` | standard | 39 | 2 | `links_extraction_lag`:warn | 023, 024 |
| 14 | `pgvector` | standard | 42 | 9 | `pgvector`:warn; `pages_upsert_arbiter`:warn; `text_projection_readiness`:warn; `persistence_counter_drift`:warn; `parked_effects`:warn; `worktree_refresh_stuck`:warn; `managed_guard_schema_drift`:warn; `publication_refusals`:warn; `links_link_source_check`:warn | 025, 026, 027, 028, 029, 030, 031, 032, 033 |
| 15 | `derived_visibility` | standard | 43 | 1 | `derived_visibility`:warn | 034 |
| 16 | `git_index_lag` | standard | 44 | 1 | `git_index_lag`:warn | 035 |
| 17 | `db_ahead_of_git` | standard | 45 | 1 | `db_ahead_of_git`:warn | 036 |
| 18 | `strict_facts_outside_git` | standard | 46 | 1 | `strict_facts_outside_git`:warn | 037 |
| 19 | `owner_host_stale` | standard | 47 | 1 | `owner_host_stale`:warn | 038 |
| 20 | `access_policy_pending` | standard | 50 | 2 | `access_policy_pending`:warn; `access_policy_widening_held`:warn; `access_policy_invalid`:warn; `access_policy_store_mismatch`:warn | 039, 040 |
| 21 | `unlabeled_people_folders` | standard | 51 | 1 | `unlabeled_people_folders`:warn | 041 |
| 22 | `open_shared_pages` | standard | 52 | 1 | `open_shared_pages`:warn | 041 |
| 23 | `access_raw_only_rules` | standard | 57 | 2 | `access_raw_only_rules`:warn; `access_audience_members`:warn; `access_members_read_lineage`:ok | 042, 043 |
| 24 | `access_labelled_only_members` | standard | 58 | 1 | `access_labelled_only_members`:warn | 044 |
| 25 | `access_pages_read_by_nobody` | standard | 59 | 1 | `access_pages_read_by_nobody`:warn | 045 |
| 26 | `access_shared_source_unread` | standard | 60 | 2 | `access_shared_source_unread`:warn; `access_disabled_member_credentials`:warn | 041, 046 |
| 27 | `attest_read_shared_scope` | standard | 61 | 1 | `attest_read_shared_scope`:warn | 047 |
| 28 | `guest_source` | standard | 62 | 1 | `guest_source`:warn | 048 |
| 29 | `function_search_path` | standard | 65 | 1 | `function_search_path`:warn | 049 |
| 30 | `guard_ledger_checks` | standard | 66 | 1 | `guard_ledger_checks`:warn | 050 |
| 31 | `database_encoding` | standard | 68 | 1 | `database_encoding`:warn | 051 |
| 32 | `schema_version` | quick | 69 | 1 | `schema_version`:ok; `schema_columns`:warn; `schema_missing_tables`:warn | 052 |
| 33 | `schema_function_bodies` | standard | 70 | 1 | `schema_function_bodies`:warn | 053 |
| 34 | `embedding_column_registry` | standard | 77 | 1 | `embedding_column_registry`:warn | 054 |
| 35 | `embedding_identity_unqualified` | standard | 79 | 1 | `embedding_identity_unqualified`:warn | 055 |
| 36 | `graph_coverage` | standard | 84 | 2 | `graph_coverage`:warn; `brain_score`:ok | 056, 057 |
| 37 | `orphan_ratio` | standard | 85 | 2 | `orphan_ratio`:warn | 056, 058 |
| 38 | `stale_mentions` | standard | 86 | 3 | `stale_mentions`:warn; `timeline_orphans`:warn; `slug_collisions`:warn | 059, 060, 061 |
| 39 | `segmented_tiling` | standard | 87 | 1 | `segmented_tiling`:warn | 062 |
| 40 | `timeline_history` | standard | 88 | 34 | `timeline_history`:warn; `privacy_label_ignored`:warn; `safe_index_pending`:warn; `credential_projection_pending`:warn; `connector_checkpoints`:warn; `persistence_request_indexes`:warn; `persistence_request_growth`:warn; `persistence_write_stall`:warn; `lost_caller_writes`:warn; `persistence_session_timeouts`:ok; `connector_held_items`:warn; `git_held_files`:warn; `frontmatter_hook`:warn; `url_source_origin`:ok; `orphan_persistence_bindings`:warn; `foreign_ownership_marker`:warn; `coordination_lock_location`:warn; `unbound_source`:warn; `dream_write_deferred`:ok; `embedding_restamp_stalled`:ok; `writer_version`:warn; `segmented_storage`:ok; `self_capture`:ok; `vector_plan`:ok; `keyword_plan`:ok; `stale_embedding_effects`:warn; `google_file_modes`:ok; `google_calendar_readable`:warn; `google_api_access`:warn; `atom_retirements_restorable`:warn; `atom_fence_rows`:ok; `generation_retirements`:warn; `generation_held`:warn; `generation_pending`:warn; `extractor_facts_expired`:warn; `unwithdrawn_facts`:warn; `purged_page_facts`:ok; `conversation_label_facts`:warn; `conversation_outcomes_stale`:warn; `captured_facts_active`:warn; `agent_session_facts`:warn; `facts_redaction_marker`:warn; `fact_bulk_dates`:ok; `loop_facts_drift`:warn; `people_promotions_pending`:ok; `ontology_facts_fenced`:warn; `stale_frontmatter_keys`:warn; `maintenance_write_drift`:warn | 063, 064, 065, 066, 067, 068, 069, 070, 071, 072, 073, 074, 075, 076, 077, 078, 079, 080, 081, 082, 083, 084, 085, 086, 087, 088, 089, 090, 091, 092, 093, 094 |
| 41 | `jsonb_integrity` | standard | 91 | 14 | `jsonb_integrity`:warn; `takes_weight_grid`:warn; `child_table_orphans`:warn; `raw_provenance`:warn; `source_config_shape`:warn | 095, 096, 097, 098, 099 |
| 42 | `markdown_body_completeness` | standard | 94 | 1 | `markdown_body_completeness`:warn | 101 |
| 43 | `oversized_pages` | standard | 95 | 2 | `oversized_pages`:warn; `scraper_junk_pages`:warn; `content_sanity_audit_recent`:ok | 102, 103 |
| 44 | `quarantined_pages` | standard | 96 | 3 | `quarantined_pages`:warn; `flagged_pages`:warn; `unverified_extractions`:warn | 104, 105, 106 |
| 45 | `facts_extraction_health` | standard | 100 | 1 | `facts_extraction_health`:warn | 107 |
| 46 | `effective_date_health` | standard | 101 | 1 | `effective_date_health`:warn | 108 |
| 47 | `salience_health` | standard | 102 | 1 | `salience_health`:warn | 109 |
| 48 | `queue_health` | quick | 103 | 1 | `queue_health`:ok; `subagent_capability`:ok; `facts_health`:warn | 110 |
| 49 | `global_maintenance_timeouts` | standard | 104 | 1 | `global_maintenance_timeouts`:warn | 111 |
| 50 | `global_maintenance_stalled` | standard | 105 | 1 | `global_maintenance_stalled`:warn | 112 |
| 51 | `transcript_archive_freshness` | standard | 107 | 3 | `transcript_archive_freshness`:warn | 005, 115 |
| 52 | `embed_backfill_stalled` | standard | 108 | 1 | `embed_backfill_stalled`:warn | 116 |
| 53 | `connector_account_mismatch` | standard | 110 | 1 | `connector_account_mismatch`:warn | 117 |
| 54 | `grant_new_ops_available` | standard | 113 | 1 | `grant_new_ops_available`:warn | 120 |
| 55 | `image_embedding_coverage` | standard | 117 | 1 | `image_embedding_coverage`:warn | 123 |
| 56 | `sync_freshness` | standard | 118 | 5 | `sync_freshness`:ok; `backup_coverage`:ok; `sync_consolidation`:warn; `cycle_freshness`:ok; `content_hash_duplicates`:warn; `code_chunk_metadata`:warn; `undeclared_db_only_pages`:warn; `db_only_collector_collision`:ok | 124, 125, 126, 127, 128 |
| 57 | `unlinked_facts` | standard | 132 | 1 | `unlinked_facts`:warn | 132 |
| 58 | `planner_stats_stale` | standard | 139 | 1 | `planner_stats_stale`:warn | 135 |
| 59 | `retrieval_feedback_health` | standard | 140 | 1 | `retrieval_feedback_health`:warn | 136 |
| 60 | `transcript_secret_exposure` | standard | 141 | 1 | `transcript_secret_exposure`:warn | 137 |
| 61 | `revision_backfill` | standard | 142 | 1 | `revision_backfill`:warn | 138 |
| 62 | `trust_tiers` | standard | 144 | 1 | `trust_tiers`:warn | 139 |
| 63 | `provenance_stamp_drift` | standard | 145 | 1 | `provenance_stamp_drift`:warn | 140 |
| 64 | `trust_scan` | standard | 146 | 3 | `trust_scan`:warn | 141, 142, 143 |
| 65 | `trust_sources_unclaimed` | standard | 147 | 1 | `trust_sources_unclaimed`:warn | 144 |
| 66 | `trust_release_unpreviewed_fields` | standard | 148 | 1 | `trust_release_unpreviewed_fields`:warn | 145 |
| 67 | `write_gate_holds_stranded` | standard | 150 | 1 | `write_gate_holds_stranded`:warn | 147 |
| 68 | `core_memory` | standard | 151 | 1 | `core_memory`:warn | 148 |
| 69 | `two_consumers_on_host` | standard | 153 | 3 | `two_consumers_on_host`:warn; `consumers_without_heartbeat`:warn; `host_identity_mismatch`:warn | 021, 149 |
| 70 | `runtime_build_skew` | standard | 155 | 1 | `runtime_build_skew`:warn | 021 |
| 71 | `extract_atoms_held_failed` | standard | 157 | 1 | `extract_atoms_held_failed`:warn | 150 |
| 72 | `model_batches_stuck` | standard | 158 | 1 | `model_batches_stuck`:warn | 151 |
| 73 | `extraction_input_truncated` | standard | 159 | 2 | `conversation_detection_ambiguous`:warn; `extraction_input_truncated`:warn | 152, 153 |
| 74 | `derivation_unpriced_model` | standard | 160 | 1 | `derivation_unpriced_model`:warn | 154 |
| 75 | `ghost_pages` | standard | 161 | 1 | `ghost_pages`:warn | 155 |
| 76 | `origin_twins` | standard | 162 | 1 | `origin_twins`:warn | 156 |
| 77 | `slug_path_mismatch` | standard | 163 | 1 | `slug_path_mismatch`:warn | 157 |
| 78 | `rename_identity_downgrades` | standard | 164 | 1 | `rename_identity_downgrades`:warn | 158 |
| 79 | `legacy_slug_spellings` | standard | 165 | 1 | `legacy_slug_spellings`:warn | 159 |
| 80 | `purge_parked_pages` | standard | 166 | 1 | `purge_parked_pages`:warn | 160 |
| 81 | `derived_origin_parked` | standard | 167 | 1 | `derived_origin_parked`:warn | 161 |
| 82 | `purge_mirror` | standard | 168 | 1 | `purge_mirror`:warn | 162 |
| 83 | `derivation_purge_sweeps` | standard | 169 | 1 | `derivation_purge_sweeps`:warn | 163 |
| 84 | `missing_recorded_files` | standard | 170 | 1 | `missing_recorded_files`:warn | 164 |
| 85 | `sync_overwritten_db_edits` | standard | 172 | 1 | `sync_overwritten_db_edits`:warn | 165 |
| 86 | `sync_rows_behind_checkpoint` | standard | 173 | 1 | `sync_rows_behind_checkpoint`:warn | 166 |
| 87 | `person_title_duplicates` | standard | 176 | 1 | `person_title_duplicates`:warn | 167 |
| 88 | `entity_duplicates` | standard | 177 | 1 | `entity_duplicates`:warn | 168 |
| 89 | `dedupe_auto_links` | standard | 178 | 1 | `dedupe_auto_links`:warn | 169 |
| 90 | `outside_content_fences` | standard | 180 | 1 | `outside_content_fences`:warn | 171 |
| 91 | `mcp_request_log_retention` | standard | 182 | 1 | `mcp_request_log_retention`:warn | 172 |
| 92 | `storage_manifest` | standard | 183 | 1 | `storage_manifest`:warn | 173 |
| 93 | `facts_undated_lines` | standard | 184 | 1 | `facts_undated_lines`:warn | 174 |
| 94 | `secret_store` | standard | 185 | 3 | `secret_store`:warn | 175, 176, 177 |
| 95 | `owner_identity` | standard | 186 | 1 | `owner_identity`:warn | 115 |
| 96 | `fence_integrity` | standard | 187 | 1 | `fence_integrity`:warn | 178 |
| 97 | `search_mode` | standard | 188 | 1 | `search_mode`:ok; `synopsis_tier_coverage`:warn; `hidden_by_search_policy`:warn; `eval_drift`:ok; `reranker_health`:ok; `batch_retry_health`:ok | 179 |
| 98 | `orphaned_private_queue` | standard | 190 | 1 | `orphaned_private_queue`:warn; `autopilot_fanout_concurrency`:ok | 180 |
| 99 | `graph_signals_coverage` | standard | 192 | 7 | `graph_signals_coverage`:ok; `junk_entity_hubs`:warn; `brainstorm_health`:warn; `link_resolution_opportunity`:ok; `embedding_width_consistency`:ok; `facts_embedding_width_consistency`:ok; `source_routing_health`:warn; `oauth_confidential_client_health`:warn; `oauth_client_scope_health`:warn; `autopilot_lock_scope`:ok; `stale_locks`:ok; `cycle_phase_scope`:ok; `embed_staleness`:ok; `entity_link_coverage`:warn; `timeline_coverage`:warn; `takes_count`:ok; `pack_upgrade_available`:ok; `type_proliferation`:ok; `dangling_aliases`:ok | 056, 181, 182, 183, 184, 185 |

## Validation criteria for the eventual implementation

`other99-result-shapes-remain-unchanged`: replay the same isolated fixture and independently invoke these entries; compare each returned check after excluding elapsed time, documented clock-derived strings, local scratch paths and new additive metadata only if explicitly approved. Require the same entry names, check names/statuses, original catch behavior and no new throw. Use the captured inventory as the comparison oracle; a full CLI run alone cannot prove all 99 executed.

`other99-shared-helper-defaults-remain-unchanged`: directly test non-opted-in shared audience/upkeep/helper consumers with a capability refusal and with ordinary schema/permission/connection errors, preserving their pre-change outcomes. Do not globally change their policy merely to make a targeted doctor check warn.

Validation performed now: generated the list by the predicate above; exact count/distinctness assertions passed. Re-parsed all 99 rows and verified every entry name, raw JSONL line, refusal event count, emitted check name/status, and the 187-event/219-check sums against the supplied machine inventory. No future implementation test is claimed to have run.
