## Shared-file changes

The authorized C1 retrieval-state classification adds names only to `src/core/rust-engine/member-access.ts`, shared with https://github.com/garrytan/gbrain/pull/11505. The added comment and names do not reorder or alter existing entries. Three methods read; three methods write. Adapter digests and `internal/docs/designs/rust-engine/status.md` change only through their generators.

## Same-day privacy review

Access read-log writes on Rust belong on Garry's same-day privacy review list. Review recorded fields (member, audience, operation, transport, result code, page IDs, timestamp), buffered writes, retention pruning, and reader permissions. This note records the requested review item; it does not claim the review occurred or send an external message.

## Scope

No PR creation or merge is authorized. Preserve these notes in the eventual PR body. No native Rust member, storage-format change, semantic query-cache port, or search-guard lift is included.


## Doctor capability follow-ups — EMBER-c1-055

Full doctor parity is outside C1. Native proposal/batch domains, hold page-binding records, exact outside-content acceptance evidence, chronicle duplicate census and enabled-wake readers remain capability follow-ups, not a new owner ask. The next proposed bounded slice addresses only 11 propagated entries and six false-ok entries with two already served read routes and 15 explicit capability warnings. It remains unapproved. Preserve the other99 entries exactly; inventory below is for the eventual PR body, no PR is authorized now.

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


## Doctor approved evidence routes — EMBER-c1-056

Scope approved: checkout_lagging/rules_regression served with classified reads, nine other propagated entries plus six false-ok entries explicitwarn. No new member/admission/nativeimplementation. Fullparity outofC1. Rust-onlyoutputdifferences: eachcapabilitywarning deducts5healthpoints; reportcompletenessfalse; fullcheckcountdiffersfromfreshPGLite. Actualfinalcount/exit/warnlinespendingfreshproof. Other99preserveinventoryretainedabove.

### Doctor diagnostic evidence on Rust

Doctor distinguishes an unavailable diagnostic from a successful empty read. When the reads below refuse with
`engine_capability_missing`, the affected check warns that its result is **unknown, not zero**. Successful file and
configuration checks retain their own results. These warnings do not implement the missing native diagnostics.

| Registry entry | Evidence that can remain unknown |
|---|---|
| `legacy_job_authority` | Legacy submission authority and queued-spend census. |
| `legacy_token_grant_shape` | Grant shape, grant drift and null scope; exact token ordering is not reconstructed from rounded timestamps. |
| `unscoped_multi_user_token` | Member, credential and source-exposure census, including late federation and local-source reads. |
| `git_convergence` | Worktree ownership, mirror and pending Git-effect evidence; tracked markers remain independently checked. |
| `foreign_writers` | Managed writer bindings and pending Git-effect paths. |
| `memory_proposals_pending` | Pending proposals and their oldest age; no native proposal domain is added. |
| `auto_chronicle` | Ledger statistics and duplicate-event census, including duplicate evidence when automatic chronicle is off. |
| `wakeshift` | Pending forgets when disabled, and subscription/cron evidence when enabled. |
| `write_gate_hold_ambiguous` | Ambiguous hold count and page bindings; native hold records do not supply these bindings. |
| `skill_conformance` | Database-backed skill preconditions; independent file-based conformance checks retain their results. |
| `memorable_relay_health` | Database-backed `memory_writeback` audience/backlog evidence; file-based relay checks remain independent. |
| `cross_modal_modality_backfill` | Chunk modality mismatch and enabled unified multimodal coverage. |
| `unattended_maintenance` | Maintenance backlog, oldest-page age and refused status configuration evidence. |
| `image_assets` | Image census; OCR settings/counters retain independent results or warn if their own read refuses. |
| `local_edit_adoptions` | Adopted-edit counts and paths; a refused read does not prove no adoptions. |

Checkout discovery and rule diagnostics use existing classified reads on Rust. Their served output matches the SQL
engine on the same state; a refused supporting read remains unknown. Every capability warning lowers the legacy
health score by **5 points**. Unknown evidence makes report completeness **false**; the full doctor check count differs
from PGLite. Warnings alone do not force ordinary doctor's exit code to 1. Read check details, not only the score or
exit code. Full diagnostic parity remains a follow-up, not a claim of these routes.

The following **99 other caught-refusal registry entries remain unchanged**. They can mix valid findings, warnings
and unavailable evidence; this list does not label them healthy or complete:

`retrieval_reflex_health`, `connectors`, `stub_guard_24h`, `malformed_path_pages`, `persistence_capacity`,
`persistence_terminal_failures`, `managed_sync_not_moving`, `managed_sync_blocked`, `sync_admission_restricted`, `persistence_compaction`,
`serve_build_drift`, `schema_pack_consistency`, `links_extraction_lag`, `pgvector`, `derived_visibility`,
`git_index_lag`, `db_ahead_of_git`, `strict_facts_outside_git`, `owner_host_stale`, `access_policy_pending`,
`unlabeled_people_folders`, `open_shared_pages`, `access_raw_only_rules`, `access_labelled_only_members`, `access_pages_read_by_nobody`,
`access_shared_source_unread`, `attest_read_shared_scope`, `guest_source`, `function_search_path`, `guard_ledger_checks`,
`database_encoding`, `schema_version`, `schema_function_bodies`, `embedding_column_registry`, `embedding_identity_unqualified`,
`graph_coverage`, `orphan_ratio`, `stale_mentions`, `segmented_tiling`, `timeline_history`,
`jsonb_integrity`, `markdown_body_completeness`, `oversized_pages`, `quarantined_pages`, `facts_extraction_health`,
`effective_date_health`, `salience_health`, `queue_health`, `global_maintenance_timeouts`, `global_maintenance_stalled`,
`transcript_archive_freshness`, `embed_backfill_stalled`, `connector_account_mismatch`, `grant_new_ops_available`, `image_embedding_coverage`,
`sync_freshness`, `unlinked_facts`, `planner_stats_stale`, `retrieval_feedback_health`, `transcript_secret_exposure`,
`revision_backfill`, `trust_tiers`, `provenance_stamp_drift`, `trust_scan`, `trust_sources_unclaimed`,
`trust_release_unpreviewed_fields`, `write_gate_holds_stranded`, `core_memory`, `two_consumers_on_host`, `runtime_build_skew`,
`extract_atoms_held_failed`, `model_batches_stuck`, `extraction_input_truncated`, `derivation_unpriced_model`, `ghost_pages`,
`origin_twins`, `slug_path_mismatch`, `rename_identity_downgrades`, `legacy_slug_spellings`, `purge_parked_pages`,
`derived_origin_parked`, `purge_mirror`, `derivation_purge_sweeps`, `missing_recorded_files`, `sync_overwritten_db_edits`,
`sync_rows_behind_checkpoint`, `person_title_duplicates`, `entity_duplicates`, `dedupe_auto_links`, `outside_content_fences`,
`mcp_request_log_retention`, `storage_manifest`, `facts_undated_lines`, `secret_store`, `owner_identity`,
`fence_integrity`, `search_mode`, `orphaned_private_queue`, `graph_signals_coverage`.


## Preliminary fresh doctor result after 17 routes

Fresh isolated normalCLI Rust316checks exit1 nofallback completefalse health0. PGlite314checks exit0 completetrue health100. Rustonlyfailminions_migrationpartial0.11.0 queueownednotmerged. Rust189warnchecks includes18explicitcapabilityreasonwarnings(oldstrandedincluded). Thisispre-finalpatchreadinessproof notfinalcheckpoint. Fullwarninglines /code/.generated_artifacts/doctor-fresh-evidence.md. No newmasks.

## Review repair checkpoint

Final pushed repair head: 5d22070b2d95363e265f9ddc0301d8397338b8bb.

Two review rounds completed. Round 1 found four blockers; round 2 confirmed those repairs and found two partial-evidence edge cases. Both received discriminating tests and fixes; no third round ran. Separate-family review remained unavailable (CODEX_MODE: not_installed). Latest risk assessment was 4/10 before the final two fixes; no new score is claimed.

The fixes preserve known authority, credential, watch, and terms findings while marking unread evidence unknown. Doctor retains original-engine last-known-good cache identity. Current ordinary errors retain their ordinary fallback. A refused stdio setting no longer invents installed-bot exposure.

Total production delta versus accepted 14e042b9be: 540 changed lines; no native Rust code, new engine member, or member-access edit. Only rust/README.md changes under rust/.

Final pre-gate fresh doctor proof: Rust 316 checks, 189 warnings, one existing minions_migration failure, exit 1, complete false, no fallback. PGLite 314 all-ok checks, exit 0, complete true. Final two changes address seeded partial states, not fresh-state paths; fresh proof was not repeated.

Targeted tests: 31 crasher cases passed in three configured synthetic-engine arms, plus two final edge cases passed after integration. Shared eight cases passed on PGLite, PostgreSQL17, PostgreSQL16, and Rust. No new skips. The final one-line direct authority helper unknown status normalization was not separately retested before the aggregate and census.

Initial implementation did not meet test-first chronology. Later RED/plain-REVERT-RED proofs establish discrimination but do not repair that process loss.

Aggregate verification and census are pending at this note revision. No PR or merge is authorized; no ship receipt is claimed.

## Final gates: BLOCKED, not accepted

At 5d22070b2d95363e265f9ddc0301d8397338b8bb, aggregate did not reach required 111/0/1. Of 112 scheduled checks, 97 produced exits: 95 passed, generated OpenClaw plugin failed (34-byte drift caused by optional config observer), typecheck hit its exact 120-second cap (124). An incorrectly foreground-limited 270-second outer execution window then terminated the runner with 15 exits absent. No retry.

Census: 2869 pass, 53 skip, 47 todo, 12 fail across 213 files / 2981 cases / 27074 assertions. Five previously known failures remain; seven additional failures concern two old Rust doctor expectations, three AST registry contracts, generated plugin, and new source-read test annotations. The census accidentally selected vocabulary/fresh-Rust carry tests instead of required revision-token/retrieval-state parity tests; two required files were omitted. This is not the approved complete census.

Raw census stdout was overwritten by the testing task but recovered unchanged from its platform job log and restored to /var/tmp/c1/056/final-census.log. No execution was repeated. Review/gate losses prevent readiness. Next work needs to resolve these scoped failures and obtain explicit relay for another bounded aggregate attempt; no retry around the cap was made.

Removed the exact temporary local postgres trust entries and stopped PostgreSQL 16/17 test clusters. No owner brain, PR, merge, queue, or native Rust changes.

## Agent notes

test-first order not kept for the doctor routes; red and revert-red proofs ran after

## EMBER-c1-057 owner-directed gate repair

The owner explicitly approved supported timeout increases, generator freshness repair, test-first census corrections, exact warning attribution, and scratch-only combined queue proof. Do not rewrite published history. No PR, Slack, permanent merge, native Rust code, or member-access change. Full aggregate uses GBRAIN_VERIFY_TIMEOUT with a background job and no short outer cutoff. Full census includes revision-tokens, retrieval-state, doctor-soak and all five new suites.

## EMBER-c1-057 repair evidence (gates pending)

- Supported GBRAIN_VERIFY_TIMEOUT permits600seconds without script edits. Finalverifywillrunbackgroundwith7200secondsouterwindowandserialpool.
- Officialplugin generatorfixedstaleindex.jsafteroptionalonReadErrorobserver;SHA256652b1d933f7aad6bb74149dbe00cb4f29f123c0db16573b571c51d5f31c45752. Namedrebuildtestpassedall3arms.
- Sevennewcensusfailures:twoobsoleteRustdoctorassertionspassedaccepted14e042all3arms,sotheywerenotinherited. Replacedthemwithstrictnamedunknownchecks,noengine_db_checkssyntheticrow,noconnectionfailure,preservedalertunknownandactualexitpolicy. ThreeASTregistryfailuresrepairedwithliteralemission/directchecks.push,notAST/goldenweakening. Source-readratchetfixedwithsixraw-bytejustifications,notbaselineallowances. Generatedpluginfailurefixedbyofficialgenerator.
- Bothnewserved(a)warningmasksbackedout:git-writer.tsfullyequals14e042;rules-regression.tsonlylosesnewcapabilitycatchandkeepsclassifiedreads/omitBodiesfix. StrictoriginalerroridentitytestsRED/GREEN/plainREVERTREDall3armsforeach.
- Warningattribution189=17from14ofthe15approved(b)entries+170fromall99preservedentries+2pre-existingRLSchecks. Rootlessgit_convergenceemitsnone. ThreeRust-onlynamesminusonePGlite-onlynameexplainsnet+2,not2literalextras. Exhaustiveartifactc1-warning-breakdown.md.
- Scratchcombinedcarry5d22070+queue3410366tree4919d1e9c2f0a69b3c8f952df58e545b600ede75normaldoctor0,minions_migrationabsent. Targetedonlyreturnsoknotapplicable. Actualcarryremainsunmerged.
- Captureloss:prior056final-freshrerunreusedhomesandinitreportedexisting;new057freshproofwilluseuniqueNONEXISTENThomes. Namedlossremains:test-first order not kept for the doctor routes; red and revert-red proofs ran after.

## Final gate progress and exact pins

At a406a0de4698899103a2c807de9a94d63c86dcac, all112aggregatecheckscompleted:110pass/1fail(typecheck)/1skip. Typecheckfinished149secondswith7diagnosticsin3testfiles;no timeout. FixedonlytestsignaturesandSTOP_DOCTORnarrowingwithoutlooseningassertions. FourchangedcasespassedbynamePGlite/PG17/PG16;PGinitialauthenticationblockresolvedwithtemporarylocaltesttrustandblockedcasesrunonce. Finaltest-onlyhead48a7dbe469cdd75a59d419cc164e5a1d087e9e78productionbyteidenticaltoa406. Post-fixaggregatepending.

Exactapprovedcensusata406:2875pass/53skip/47todo/5inheritedfail,2980tests213files28332assertions478.26s. Allrequiredsupplemental3carry+5newfilesincluded. No newfailures. Censusnotrepeatedafter9+5- type-onlytestcorrections;focustestswereexecuted.

Trulyfreshproofata406:316Rust189warn126ok1minionsfailcompletenessfalse/nofallback;314PGliteallokcompleteexit0. Eachhomeassertednonexistent. Warningpartition17+170+2exact.

Finalscratchcombinedparentsa406+3410366tree0ef9be06cd8980d1f29503bf31b0da600192eda1normaldoctor0,315checks,nofailures,nominions_migration;all5setupmigrationsappliednonepending. Generated-plugin-onlymergeconflictresolvedwithofficialgeneratorandsecondidenticalgeneration. Actualcarrynevermerged. Latest48a7onlytesttypeschanges;no fresh/combinedrerunclaimed.

## Type correction losses retained

The first post-fix aggregate at48a7completed188seconds110/1/1:twofurtherBunmatchertypeerrorsremained. Fixedthemwithanexplicitoriginalpromiseguardandamutablecopyofreadonlyexpectednames. Standalonetypecheckpassedbeforefinalaggregate;bothchangedcasespassedbynameeveryarm2/0. Finalhead af36671a241ebe757cf3afe9bccc9a7433e19f83 onlytestchangesfroma406;productionmatchesbyteforbyte. No timeoutat600occurredandnoretryaroundatimeout. Theseextrafailedcyclesareprocesslosses,notgreenchecks. Fullrawlogsretained.

## Final EMBER-c1-057 CHECKPOINT

Finalpushedaf36671a241ebe757cf3afe9bccc9a7433e19f83 aggregate111pass/0fail/1skip,185seconds,typecheck18seconds,GBRAIN_VERIFY_TIMEOUT600supportednoedit. All112finished. check:regen-allpassed. Exactapprovedcensusata4062875pass53skip47todo5inheritedfail;test-onlycompilefixesaftercensusnotrerun,productionbyteidentical. Twofailedcompilegateattemptsremainrecorded. BothPGclustersstoppedandtemporarytrustremovedverified. NoPR,noactualbranchmerge,noSlack,nativeRustormemberchange;0VMsstarted0left. Namedchronologylossverbatimpreservedabove.
# C1 carry PR notes

## Current evidence boundary
Current pushed carry (r9, accepted through EMBER-c1-101): 52ec1dcaab. The older boundary (endpoint slice c39fc3a395, carry 520df2313a, slice 1 pushed not accepted) is history; the r9 section at the end lists every accepted commit since.

## Named secret-scan item pending 7b sync
EMBER-c1-070: no extra pins and no carry fix. Main independently reproduced nine findings against master policy and verified that five extra findings come from carry's older copies of 7b-owned files. Current 7b head 4d50c4df79 rewrites the flagged formatting/constant/field order; no credential findings there. Keep this item until main relays the 7b sync; do not merge 7b independently.
- rust/crates/gbrain-store/src/facts/conversation_reads.rs:674 — env.kv (scanner added-line185), JSON source_session expression.
- rust/crates/gbrain-store/src/persistence/failed_write_scans.rs:89 — env.kv, JSON batch_key expression.
- rust/crates/gbrain-store/src/trust/belief_purge_mirror.rs:216 — env.kv, JSON subject_key expression.
- rust/crates/gbrain-store/tests/repair_scans_7375.rs:17 — env.kv.rust, fixed fixture principal identity.
- test/part7b-74-b-callers.test.ts:53 — env.kv, fixed fixture source_session expression.
The three known fixture locations remain the separate base-pin PR route owned by main. Carry already adopts exact pin commits. The prior scanner reads origin/master31059ba37177c502280c911d0b6c1e02bc70c593 under --policy-from base; its nine findings comprise four at the three known locations plus five extra.

## Named doctor limit
fact_take_vectors retains raw source-list and fact-vector aggregate reads in src/commands/doctor/checks/vector-coverage.ts:44,46. Carry owns this deferred limit. README records it; source-list-only routing does not reach PGLite output.

## Journal provisional probe boundary
Probe journal1508dc619a only. Label journal-owned stops provisional pending LINK-STATUS-1. No MCP import/remember expected-stop edits from this probe. Wait for main to relay pushed VALID-TIME-1, LINK-STATUS-1 and LINKS-REARM-1, then remeasure MCP import/remember on that journal head plus carry plus queue.

## Journal LINKS-WORKER-1 (EMBER-c1-072, corrected 073/077)
EMBER-c1-077: remember is not a mention-link operation. Do not label CLI/MCP remember with LINKS-WORKER-1. Report its own member/file:line. Earlier-version replacement refusal is journal-owned remember-supersede work after LINKS-A. CLI hasRearmableTargets remains a separate journal gate. Journal order GUARD-FIX-2 -> carry2ceb sync -> ORDER-MODEL -> LINKS-A; do not wait.
EMBER-c1-073 correction: journal reports its unpushed write fixes commit pages but Rust mention-link effects stay queued because the background effect worker refuses at effects.ts:954 requireLegacyPart5Sql (member hasRearmableTargets, engine_capability_missing/raw_sql), before any effect runs. This is a capability gate, not a raw statement. Journal owns the fix. Never claim Rust links settle. Wait for main's pushed-head relay before remeasuring or changing expected stops; record queued links as provisional with this finding.

## PR 11505 integration warning (EMBER-c1-074)
PR https://github.com/garrytan/gbrain/pull/11505 is parked by Minder, not held for a Garry A/B; do not adopt without main relay. The readPageTrustRows decision belongs to main. Merge-tree with public head b6d99c1230 auto-merges src/core/ops/search.ts but introduces up-front requireLegacyPart5Sql(ctx.engine, 'search'/'query') guards. Those guards would refuse Rust MCP endpoints that carry now serves. EMBER-c1-076: backup head892164f70e (vorflux/11505-a1-local) removes those guards and uses src/core/search/rust-search-op.ts runSearchOp, preserving policy and holding writes until the call answers. The re-cut after PR11629 uses the backup version. Check search/query behavior against whichever PR11505 head actually lands; do not assume b6d99c1230.
Six content conflicts at b6d99c1230: internal/docs/designs/rust-engine/status.md; src/core/rust-engine/store-members/aliases.ts; src/core/rust-engine/store-members/cli-reads-import.ts; src/core/rust-engine/store-members/vectors.ts; src/shadow/adapter-digests.generated.ts; test/engine-parity/coverage.tsv. Recheck all six against the head that lands. The member-access.ts hunk auto-merges at b6d99c1230; that head does not touch src/core/search/retrieval-coverage.ts.

## Read-only PR 11505 adapter estimate (EMBER-c1-074)
Detached scratch only: exact readPageTrustRows adapter +17/-1 in cli-reads-import.ts, plus one READ_MEMBERS entry. PR tests: test/engine-parity/page-trust-rows.test.ts (1/0, native compared) and test/rust-engine-page-trust-seeded.test.ts (3/0). Cloned seeded Rust CLI search/get succeed; query succeeds with degraded embed_timeout. No SQL parity claim. Full-tree merge-tree still conflicts in cli-reads-import.ts and other existing paths. Nothing adopted or pushed.

## Pending privacy review
EMBER-c1-066 slice2 authorizes grant-aware remote saved-facts admission, no new member, <=220 production lines, after slice1 acceptance. Reuse existing facts world-plus-grant admission; do not copy grant rules. When implemented, explicitly name it for Garry's same-day privacy review and the cross-family reviewer. This access-logic change is NOT implemented yet.

## EMBER-c1-078 ownership correction and 079 rotation
All five gate failures are carry-owned C1 history, not queue/journal ownership. Queue branches carry16960f7573; journal contains carryaf36671a24. Carry7bbasecb7f780e47 is132commitsbehind4d50c4df79. Three7bfixes:e551d59db1(no-valid allowlist),7f255178c3(refusal),ff090c4f93(refreshaudit). Carrytouchesrefusal2503be3d0d,6ee719e103,e4448cc166,6ab0e672f9,9289ad9594;refresh311f92eafc;CLI366665c6b0. Fold-hook source regression needsbisect. Whoami capabilitytext andsalience digits are byte-identical findings, NOT normalizationtargets.
Successor owns078(b) read-only7bmerge measurement andintroducingcarrybisects, then078(c)grantaware savedfacts220line privacy slice. Neither started by this rotation; an exploration task for(b)wasqueuedthen canceled before execution at079. Nevermerge7bintocarrywithoutrelay.
078(a)adopted15be033add: exactreadPageTrustRows adapter+17/-1 plusoneREAD_MEMBERSline fromPR11505b6d99c, exacttwotests. Whichever ofC1orPR11505landsseconddropstheduplicate. NoPRoperationauthorized.

## PR-body notes for accepted commits since the draft (r9, item 7; EMBER-c1-100/101)
Each line is a user-facing PR-body note in plain English. PGLite/Postgres SQL text is unchanged unless a line says otherwise.

### Accepted commits
- D-4 B (7ca5fc5920): On Rust brains a page whose body would need segmented storage refuses by name (`segmented_body_limit`) instead of failing with a generic error; an import keeps going past that one file and reports it. CI lane rust-large-page-refusal covers it.
- GAP-C + P3 (a74933798c): On Rust brains a page refused for size no longer prints "stored and searchable". The brain-age check (brainCreatedBefore) reads the source records on Rust instead of refusing.
- Separator pin (02edd8c20e): the 1 MiB page limit counts the truth plus timeline bytes. Exactly 1 MiB stores inline; 1 byte more refuses.
- GAP-B (d07a1f1224): On Rust brains importing a page with a facts fence no longer refuses. Two typed members (hasWithdrawnFenceClaim, listFactWithdrawalDates), no rust/ change. The fp_v2 fingerprint arm is left out.
- P1 (e938830809): "On Rust brains the maintenance sweep (sweep --once and the serve startup sweep) now extracts markdown links and timeline entries. Before, it skipped them with no message. Limit: the facts-fence step still stops at the read-only mirror check." A numeric kind past JS plain notation keeps its exponent text.
- 1a (7321f0d570): only `segmented_body_limit` crosses the owner socket by name. Every other named refusal reaches a socket client as the generic owner refusal.
- 1b (99c554ce55 + a25f123c00): `remember` infers the subject entity on Rust brains too; the retirement floor hop uses the same caller-aware private filter as PGLite.
- 1c FENCE-APPEND (c46a8b625a): "On Rust brains a fence append (remember, forget strike and the other facts-fence writes) keeps the page's trust tier and origin instead of refusing; PGLite/Postgres SQL text unchanged."
  - n1, shadow loss: restorePageTrust is in shadow UNMAPPED_WRITE_MEMBERS beside setRowTrustTier, so the shadow does not compare the tier-restore write; a write through it publishes `unmapped_write:restorePageTrust` and reconcile re-reads.
  - n2: pages.trust_tier cannot hold a tier that isTrustTier rejects on Postgres/PGLite: CHECK constraint `pages_trust_tier_check` (`trust_tier IN (<TRUST_TIERS>)`, src/core/trust/schema.ts:293, added NOT VALID then VALIDATE CONSTRAINT) lists exactly the six TRUST_TIER_RANK keys. Rust normalizing with TrustTier::stored therefore sees the same set; no extra Rust case needed.
  - n3: OWNER_IPC_OPERATOR_CONFIRMATION_REQUIRED does not stop a call; it only changes the advice after a lost owner-IPC response ("do not retry; an operator inspects"). A remote fence append is not reachable on the C1 path: owner-ipc/client.ts:319 refuses every remote write before it is sent. PGLite has no owner IPC, so normal output is the same.
- CENSUS-4 (52ec1dcaab): the 4 members from earlier slices D-3 and D-a (listPendingSegmentedProjections, selectProjectionWindowJobs, rotateLocalWriterRow, clearStalePageGateReceipts) are now classified in the surface, SQL-text and RLS-scope censuses, with labels that point to their statement-pin parity tests. Test fixtures only.

### Named limits
- append_page on Rust (GAP-A): no C1 verb reaches tail-digest.ts:35; append_page itself still refuses on Rust.
- BACKUP-AA: on Rust, `backup restore` refuses archived_authority when any live local writer exists (restore.rs:635); PGLite revokes and restores. Revocation comes later.
- Large pages: a page over 1 MiB (truth plus timeline) refuses on Rust with `segmented_body_limit`.
- Carry alone: Rust `gbrain put` needs the journal's typed fix for journal.ts:257 (assertPageRequestIdentity); carry ships after the journal lane.
- 1d CROSS-ENTITY-DUP remote shape (EMBER-c1-102, pending build): on Rust the cross-entity duplicate read refuses for a remote caller with a typed refusal. Not reachable on the C1 path: owner-ipc/client.ts:319 refuses a remote write, so a remote remember never reaches the lookup.
- 0d11 clone sources (EMBER-c1-122): Rust brains cannot add a source with `--url` (clone) yet; the INSERT at sources-ops.ts:616 refuses with engine_capability_missing, the clone folder is removed, and nothing is written. The API kinds landed in 62fdc3f456.

## PR-body notes, r10 (EMBER-c1-104 onward)
- 0 STORE-BOUNDARIES (db4cf352bd): Rust store internals only, no user-visible change. The retrieval-coverage hold check now asks the search domain for the embedding-budget hold decision instead of importing a search-domain helper, so the store-crate boundary check passes again. Same hold rules as before; no allowlist row added. The design doc's derived import totals now match the live tree.
- 0b SOURCES-ADD (d2c0d72ffc): "On Rust brains `gbrain sources add <id> --path <dir>` (and the MCP `sources_add` op, which uses the same addSource) registers the folder, or attaches a folder to a path-less source, instead of refusing with engine_capability_missing. PGLite/Postgres SQL text unchanged (test/source-add-sql-pin.test.ts)."
  - Limits: on Rust the attach is a read and then two writes, not one statement (they run in one engine transaction since 0f, 7367b0db48). The older write-misc `attachSourcePath` member is unchanged and still has no Rust store member. Rust init is unmanaged; a fresh PGLite CLI init is managed and goes through addManagedSource, so the parity test exercises the unmanaged path.
  - Carry alone: a new source on a single-user Rust brain stays out of default search until brainServes (access/serves.ts:30, journal lane) stops using raw SQL; with journal a99aa59212 merged (scratch, not pushed) it joins. The swallowed noGrantFloorNext read (sources-add-next.ts:30) is then not reached; the writeback-audience bindings read is still raw SQL.
  - mcp-usage.ts:138 (client usage read) is fixed here, for item 3.
  - Next refusal: a sync of the added folder stops at sync-anchor.ts:33 (readSyncAnchor, from sync-applicability.ts:148, perform.ts:144).
  - Confirmation set 53 -> 55: insertPathSource and attachSourceLocalPath are now owner-confirmed writes. A lost owner response on either asks for operator inspection ("do not retry") instead of a retry.
  - Named limits: the older write-misc `attachSourcePath` member is still held (no Rust store member). (The "Rust attach is not atomic" limit is fixed by 0f, 7367b0db48.)
  - Named limit (usage window): on Rust the `sources add` default-search hint counts MCP requests over the trailing N days as N x 86400 s. PGLite cold init pins a fixed-offset zone (TZ=America/Los_Angeles gives Etc/GMT+8), so it subtracts the same 86400 s and matches. A Postgres server, or a PGLite opened from a snapshot (pglite-engine.ts:1105 pins the named runtime zone), subtracts calendar days, so across a DST change the window edge can differ by one hour. Fixing it needs the session zone in rust/ (not in this GO).
  - Cross-lane: case 3 (default search) on carry alone waits on brainServes (access/serves.ts:30, journal lane).
  - NUL in a name (e542238668): on Rust, `sources add` (and MCP `sources_add`) with a NUL byte in the name now refuses with 22021 `invalid byte sequence for encoding "UTF8": 0x00` and stores nothing, as PGLite and Postgres do, on both the insert and the attach. Before, the Rust store saved it.
- 4 EMBED-READS (e2ead419d9): "On Rust brains `gbrain embed --stale` no longer refuses at its first readiness check. The five pending-projection and archived-work reads and the segmented-page read are typed members served from the Rust store; PGLite/Postgres SQL text unchanged (test/embed-stale-reads-sql-pin.test.ts)."
  - The SQL moved verbatim from embedding-readiness.ts to engine-sql/embedding-readiness-reads.ts (exempt in check-engine-sql-dynamic.ts: byte-identical positional SQL repeats $3, so sqlFragment cannot rebuild it).
  - Carry alone: parity case 1 fails on the Rust arm at the lease refusal below; the embed swallows the refusal per page, so no chunk gets embedded. Case 2 (the reads themselves) is equal to PGLite. Not masked.
  - Parity guard (2f0335a024): a Rust-arm tally pin fails if a readiness read starts refusing (the harness counts a case that ends on a typed refusal as a stop, not a failure). Shown with a mutant.
  - Named limits (review, P3, no fix in this GO): on Rust a negative list limit returns no rows where SQL raises 2201W; a NUL byte in a source id, signature or slug gives an answer where SQL raises 22021; a column other than `embedding` refuses where SQL reads it; counts are not capped at int4. No caller passes any of these today.
  - Next refusal (not in this GO, a new member needs a DECISION): the embed then stops per page at page-embedding-lease.ts:87 takePageEmbeddingLease (called at :89) (minion_queue capability; mapped by the journal lane in members/jobs.ts:72 but not served), from embed.ts:2088. Before that, the content-drift sweep's lock read at content-drift-sweep.ts:106 refuses (raw SQL in a transaction) and embed swallows it with a warning.

## PR-body notes, r11 (EMBER-c1-107 onward)
- 0d SYNC-ANCHOR (9c59c0a6a7): "On Rust brains `gbrain sync` of a newly added folder reads and stamps the source anchors (folder path, last commit, sync time, chunker version) instead of refusing at the first anchor read. The foreign-folder guards on the anchor writes now work on Rust too (before, they failed open there). PGLite/Postgres SQL text, binds and order unchanged (test/sync-anchor-sql-pin.test.ts)."
  - New typed members readSourceSyncAnchor, readSourceAnchorPath (reads) and setSourceAnchorPath (write, shadow write-map entry on `sources` by id; config is not named, so the owner-only trigger does not fire). Reused members: advanceSourceCommit (both commit writes), readSourceChunkerVersion, setSourceChunkerVersion.
  - sync-anchor.ts executeRaw calls named by the brief (old line numbers): :33 readSyncAnchor reached (sync-applicability.ts:148, perform.ts, preflight.ts, full.ts:99) -> member; :141 ownsSourceSyncAnchor reached (full.ts:195 repo_path write) -> member; :218 sourceCommitAnchorAllowed reached (full.ts:193 with repoDir) -> member; :282 reached (full.ts:193) -> advanceSourceCommit; :287 reached only for a commit write with no content time -> advanceSourceCommit; :309 reached (full.ts:195) -> setSourceAnchorPath; :357 reached (preflight.ts:882) -> readSourceChunkerVersion; :371 reached (full.ts:196) -> setSourceChunkerVersion. Not reached by C1 (EMBER-c1-108 B) and left on raw SQL: readSlugRootMode / writeSlugRootMode / resolveSlugRootMode (run only when the folder is a subdirectory of a git repo, preflight.ts:378).
  - Regenerated goldens (reason): exports/runtime.json and exports/types.json (the new engine-sql/sync-anchor.ts exports), rls-scope-inventory.json and sql-text/_classification.json (three new members, classified out-of-scope:sync-anchor and pinned by test/sync-anchor-sql-pin.test.ts). Raw-SQL baseline for sync-anchor.ts 11 -> 3; canonical-writers ceiling for sync-anchor.ts 5 -> 1, with a row for engine-sql/sync-anchor.ts.
  - Confirmation set 55 -> 56: setSourceAnchorPath is an owner-confirmed write; a lost owner response asks for operator inspection ("do not retry").
  - Rust path write: the existence read and the upsert run in one engine transaction (the caller's, or one it opens), so a source removed meanwhile is not created again and an unknown source changes nothing, as the UPDATE matches no row. A NUL byte in the path or the source id refuses with 22021, as Postgres does.
  - Named limits (accepted, EMBER-c1-108 A): in a read-only transaction the Rust path write refuses with 25006 (as Postgres BEGIN READ ONLY does) while PGLite ignores readOnly; no caller writes the anchor in a read-only transaction, and no parity case can compare it against PGLite. The concurrent-remove interleaving is closed by the transaction, not by a parity case. The numeric content-time branch of the commit write is pinned by the SQL pin on PGLite/Postgres; on Rust it is the existing advanceSourceCommit member.
  - Carry alone: parity case "a sync of the added folder" still ends on a typed refusal on Rust, now at readGitSourceHolds (persistence/sync-holds.ts:566, from commands/sync/holds.ts:86 openLegacyHolds, sync/incremental.ts:25); the anchor members themselves are compared by two separate cases. The default-search case waits on brainServes (access/serves.ts:30, journal lane).
  - Next refusal: readGitSourceHolds (src/core/persistence/sync-holds.ts:566), raw SQL over op_checkpoints joined to sources.
- 0f ATTACH-ATOMIC (7367b0db48): "On Rust brains `gbrain sources add <id> --path <dir>` on a source with no folder (and the MCP `sources_add` op) is now all-or-nothing: the source read, the path-and-name write and the federated-setting write run in one engine transaction (the caller's, or one it opens). A failure partway leaves the source as it was, and a rerun attaches it, as the one UPDATE does on PGLite and Postgres. Before, a failure after the first write left the folder attached without the setting, and a rerun refused `source_id_taken`. PGLite/Postgres SQL unchanged."
  - Rust adapter only (store-members/c1-carry-sources.ts); no new member, no rust/ change. Confirmation set stays 56.
  - Parity case "an attach that fails partway leaves the source as it was, and a rerun attaches it": the fault goes into the store's config merge on Rust, and into the attach UPDATE on PGLite/Postgres (one statement, so no point between writes). Rust-arm tally pin {compared: 6, refused: 1, diverged: 0}; reverting the adapter gives compared 5 and fails the pin.
  - Dropped (review-0b P3, optional): a parity case for an attach with no --name and no --federated. On Rust it reaches the default-search choice, which waits on brainServes (access/serves.ts:30, journal lane); it can join once that read is served.
  - Next refusal: unchanged, a sync of the added folder stops at readGitSourceHolds (src/core/persistence/sync-holds.ts:566, from commands/sync/holds.ts:86 openLegacyHolds, sync/incremental.ts:25). Item 0d2 ports it.
  - Named limit (EMBER-c1-109): the parity case proves rollback after an error partway. It does not prove that a process killed in the middle of the transaction leaves the source as it was; that rests on store durability, which the scale-v2 crash-replay tests own.
- 0d2 SYNC-HOLDS (f8d85207a6): "On Rust brains `gbrain sync` of a newly added folder reads its held files, its retry request and its hold report from the store instead of refusing at the first held-file read. The `sources retry-held` dry run and the doctor's unindexed-files check use the same reads. PGLite/Postgres SQL text and binds unchanged (test/sync-holds-sql-pin.test.ts)."
  - No new member and no rust/ change: the callers now use the existing typed members readGitHoldRecords, readGitHoldRetryRequest and readGitHoldReportInputs (engine-sql/sync-hold-reads.ts; Rust adapters in store-members/sync-hold-store.ts), which had no caller before. The callers dispatch with `'member' in engine`, because census.ts, buildHoldReport (FenceExec) and unindexed-files.ts pass narrow executor types; the signatures of fenceAutoRepairFor and buildHoldReport are unchanged (journal lane). All four ports are reads, so no write-map entry. Confirmation set stays 56.
  - GIT_HOLD_RECORDS_SQL lost `COLLATE "C"` in its ORDER BY so its text is byte-identical to the old caller statement (the member had no caller, so nothing read the collated order).
  - Statement issue order in buildHoldReport changed from summary, records, mirror to summary, mirror, records (all reads, run together in Promise.all). The SQL pin compares the report's statements as a set.
  - Doctor deadline: readGitHoldRetryRequest and readGitHoldReportInputs joined readGitHoldRecords in the doctor's deadline-bound reads (statement-deadline.ts), so on Postgres the doctor still ends them at its budget as it ended the executeRaw statements (test/sync-holds-deadline.test.ts; found by review).
  - sync-holds.ts executeRaw calls (old line numbers; :78 is the Exec type, not a call). Reached by C1 and ported: :566 readGitSourceHolds, :1187 readGitHoldRetryPaths, :1453 buildHoldReport summary, :1459 buildHoldReport mirror. Not reached by a C1 sync of a clean added folder (traced on PGLite) and left on raw SQL: held-file writes :331 lockSummary, :349 adjustSummary, :365 readRow, :392 writeGitHold, :453 rewriteHoldMeta, :474/:479 clearGitHold; held-file reads :497 sourceHoldFingerprints, :512 heldGitPaths, :539 readGitHold, :547 readGitImageHoldCounts, :555 countGitHolds, :586 readGitHoldListing, :608 readGitHoldCodeCounts, :620/:626 holdBasisMoved; repair records :520 recordFenceHoldRepair, :532 recordContentHoldRepair; conversions :1156 recordSyncConversion, :1168 readSyncConversions; retry writes :1176 requestGitHoldRetry, :1197/:1200 clearGitHoldRetryPaths; import provenance :1346, :1356, :1365, :1371. commands/sync/holds.ts executeRaw at :307, :358 and :407: not reached. Raw-SQL baseline for sync-holds.ts 30 -> 26.
  - Parity file test/engine-parity/c1-carry-sync-holds.test.ts: held records (all, by run, other source), retry paths and openLegacyHolds; the hold report before and after a read-only mirror change. Rust-arm tally pin {compared: 2, refused: 0, diverged: 0}; a refusing mutant in the Rust readGitHoldRecords gives 0 equal, 2 stopped and fails the pin.
  - Named limits (no fix in this GO; no parity case): (1) Rust sorts hold fingerprints by JavaScript string order (UTF-16), SQL by the database collation, so non-ASCII paths can list in another order. (2) Rust reads hold counters with Math.trunc(Number(x)) where SQL `::int` raises on bad text, a fraction or an out-of-range value; only the store's own writers set them. (3) Rust reads the sources and the checkpoint rows in separate store calls, where SQL answers one JOIN from one snapshot, so a writer that commits between them (for example one that sets read-only mirror and writes a hold together) can show the new hold without `read_only_checkout`. Fixing it needs one native read snapshot in rust/ (DECISION sent). (4) A NUL byte in a retry fingerprint gives no row on Rust where SQL raises 22021; the fingerprint is built from a validated source id and incarnation.
  - Process loss (test-first): an exploratory port was written before the parity test, to size the work for the ~300-line rule. The red and revert runs used the original caller code.
  - Next refusal: a sync of the added folder now stops at readAccessStore (src/core/access/policy.ts:92, from policy-git.ts:111 syncGitPolicy <- policy-git.ts:325 <- sync/preflight.ts:76 preflightIncrementalSync). No item and no lane owns it (DECISION sent).

## PR-body notes, r12 (EMBER-c1-110 onward)
- 0d3 READ-ACCESS-STORE (6bcd5a4a99) — PRIVACY: this touches the folder-access (privacy) surface; the C1 PR needs the owner's same-day access review. "On Rust brains `gbrain sync` of a newly added git folder reads the folder-rule store and the pending/invalid folder coverage from the store instead of refusing at the first store read. An unknown source still refuses with `unknown_source`. PGLite/Postgres SQL text and binds unchanged (test/access-store-sql-pin.test.ts)."
  - No new member and no rust/ change: readAccessStore and coverageRows (access/policy.ts) now use the existing typed members readAccessStoreConfig and listAccessCoverage (engine-sql/access-policy.ts; Rust adapters store-members/access.ts and access-policy-reads.ts), which had no live caller before. They dispatch with `'member' in engine`, because some callers pass a narrow executor; the git/database/null mapping, the unknown_source refusal, `Number(revision)` and the JSON.parse of string detail are kept. Both are reads, so no write-map entry. Confirmation set stays 56.
  - COVERAGE_ROWS_SQL lost `COLLATE "C"` on both ORDER BY keys so its text is byte-identical to the old caller statement (no PGLite/Postgres caller used that member before; only a direct-member test and the direct parity file read it).
  - Doctor deadline: readAccessStoreConfig and listAccessCoverage joined the doctor's deadline-bound reads (statement-deadline.ts), because the folder_access checks (doctor/checks/folder-access.ts:39/:74/:103) reach both and the old executeRaw statements were bounded (test/access-store-deadline.test.ts, red before, green after).
  - policy.ts executeRaw calls. Reached by a sync of a clean added git folder with no committed `.gbrain/access.yml`, and ported: readAccessStore (old :92) and coverageRows (old :137, via the no_policy skip check at policy-git.ts:117). Not reached on that path (only when a policy file exists or the store is `git`) and left on raw SQL: rebuildPending, markPolicyInvalid, proposeRevision, getRevision, listRevisions, appliedRules, lockSource, ensurePolicyState, and writeAccessStore (called only from writeGitRules, policy-git.ts:300, used by `gbrain access rule`, not by sync). Other callers of the two ported reads now take the member path too: access-rules.ts:93/:353/:516, doctor/checks/folder-access.ts, policy-migrate.ts:62, policy-transfer.ts, handover.ts:369, transcripts/archive.ts:409 and the other policy.ts callers. Raw-SQL baseline for policy.ts 31 -> 29.
  - Parity file test/engine-parity/c1-carry-access-store.test.ts (3 cases): the store of an added source (fresh, unknown, database, git, other value); the sync policy hook skipping an added git folder with no policy file and a database-store source; invalid coverage listed in order, and inside a transaction an uncommitted coverage and store change that a rollback undoes (added after review). Rust-arm tally pin {compared: 3, refused: 0, diverged: 0}; reverting policy.ts gives compared 0 and fails the pin.
  - Named limits (no fix in this GO; no parity case): (1) Rust sorts coverage (reason, prefix) by bytes, SQL by the database collation. Prefixes are limited to `[a-z0-9._-]` segments, so only punctuation order (`.`, `-`, `_`) can differ under a locale collation; the sync path uses only `.some(reason === 'invalid')`, but the doctor and policy.ts list prefixes in order. (2) The Rust readAccessStoreConfig stringifies a non-string JSON value (JSON null becomes "null") where Postgres `->>` gives NULL; readAccessStore maps both to null. (3) Transaction errors (review): after a caught failed statement, a Rust transaction can keep reading where PGLite/Postgres refuse later statements with 25P02, and a rollback-only Rust transaction surfaces `invalid_state`, not 25P02. This is an existing native-engine limit that these reads now reach, not a new SQL difference.
  - Next refusal: a sync of the added folder now passes the folder-rule reads, imports the page, and stops at readPageSizeStates (src/core/page-embedding-budget.ts:460, raw SQL over pages joined to page_embedding_budget, from commands/sync/full.ts:261 performFullSync <- sync/preflight.ts:129 <- sync/incremental.ts:32). No item names it yet.
- 0d4 SIZE-STATES (795f92bcb7) "On Rust brains `gbrain sync` of an added folder reports its embed_skip, oversized and held pages instead of refusing after the import. The list of those pages now comes in byte order of the page name on every engine; Postgres used the database collation before."
  - No new member and no rust/ change: readPageSizeStates and sizeStateField (page-embedding-budget.ts) now use the existing typed member readPageSizeRows (engine-sql/sources.ts; Rust cli_reads/sources.rs:235, napi families/cli_sources.rs:62), which had no live caller before. They dispatch with `'readPageSizeRows' in engine`; a narrow executor sends the same statement through `pageSizeRowsStatement`. Empty-list early return and the row mapping are unchanged. Raw-SQL baseline for page-embedding-budget.ts unchanged (ratchet passes); page-body-readers row for readPageSizeStates deleted (the read moved to sources.ts).
  - Behavior change, named: the shared statements keep `ORDER BY p.slug COLLATE "C"` (the member's old contract and the Rust scan order), so the sync receipt's size-state order on Postgres changes from database collation to byte order (for example notes/a-b now sorts before notes/aa under en_US.utf8). The receipt sample beyond 50 pages can pick other pages. This is the opposite direction from 0d3 (which dropped COLLATE to match the old caller); here byte order was chosen because the Rust store already scans in byte order and a matching database order needs no rust/ change. Pinned by test/page-size-states-sql-pin.test.ts (old text plus ` COLLATE "C"` only) and the parity case "size states come in slug byte order on every engine" (fails on pg17 with COLLATE dropped).
  - Cancel fence (added after review): the Postgres member runs on `refuseAborted(engineSql)`, so a request already cancelled sends no size-state read, as executeRaw refused it. Pin case fails with the fence removed. PGLite executeRaw only checked an explicit signal, which this caller never passed, so no PGLite change.
  - PageSizeRow.state type widened to include 'open' (the database can hold it; the mapper already treated it as no budget state).
  - Parity file test/engine-parity/c1-carry-size-states.test.ts (4 cases): a first sync of an added folder; an incremental sync; the direct helper (stored, listed, empty, held small page, receipt field, inside a transaction); byte order. Sync cases check the size states, then require the exact list of refusals the sync swallowed on Rust before ending on the first; an unexpected or escaping refusal fails as an ordinary failure (proven by reverting page-embedding-budget.ts). Rust-arm tally pin {compared: 2, refused: 2, diverged: 0}. c1-carry-sources-add sync case got the same exact-list and escape guard; its pin stays {6, 1, 0}.
  - Named limits (no parity case): the Rust incremental sync still aborts before its import (op-checkpoint.ts:141 executeRaw load, :202 executeRawDirect pin write), so the incremental size states are checked on PGLite/Postgres only. No case covers large, segmented, capped or open-budget pages, or read-own-writes inside a transaction.
  - Next refusals on a first sync of an added folder (swallowed, best-effort): the upstream observation's executeRaw (sync-upstream.ts:75, from sync/perform.ts:151), then dedupe's listIdentityDecisions (four calls). No item names them yet.
- 0d4-fix SORT ORDER (cabf1fdbe4, EMBER-c1-112, from Garry's Nov 22 ruling A1) "On Rust brains the sync's skipped and oversized page list keeps the database's own order on Postgres." This replaces the 0d4 behavior-change note above: the byte-order change is reverted, and the 0d4 summary line "now comes in byte order of the page name on every engine" no longer holds.
  - PAGE_SIZE_ROWS_SQL and PAGE_SIZE_ROWS_FOR_SLUGS_SQL lost `COLLATE "C"`; both end `ORDER BY p.slug`, byte-identical to the old caller statements (test/page-size-states-sql-pin.test.ts pins the old text again and fails if a collation is added). Postgres sorts by its own collation, as before 0d4. PGLite and Rust sort by bytes.
  - Parity case renamed "size states come in the database order on Postgres and in byte order on PGLite and Rust": Postgres expects the order the database gives `unnest($1::text[]) ORDER BY s`; PGLite and Rust expect byte order. Rust-arm tally pin stays {compared: 2, refused: 2, diverged: 0}.
  - Test-first: red with COLLATE in (pglite 7 pass/2 fail, rust 7/2, pg17 and pg16 6/3), green (pglite, pg17, pg16 27/0; rust 26/1, only the known sources-add default-search case, journal lane), revert with COLLATE back (pglite 7/2, pg17 6/3).
  - Swap-report reorder list, named limit (add to the lists that can reorder on Rust against a non-C-collation Postgres source): the sync receipt's skipped/oversized page list (and its 50-page sample, which can pick other pages beyond 50).
  - The escaping-refusal guard in the size-states and sources-add sync cases (`guarded()` plus the `checked` WeakSet) is test-only and was added after the last review; no reviewer read it. No third review round (cap is 2).
  - Named limit, 25P02: no C1 caller depends on 25P02. On Rust, item-failure.ts:95 treats a rollback-only transaction (`invalid_state`) as one item's failure, not as contention.
- 0d5 INCREMENTAL-SYNC (6170e831ad, EMBER-c1-112) "On Rust brains a second `gbrain sync` of a folder loads and saves its resume checkpoint instead of stopping before the import with `checkpoint target write failed (pool unavailable)`."
  - No new member and no rust/ change: src/core/op-checkpoint.ts loadOpCheckpoint, recordCompleted, appendCompleted, appendCompletedOnce and clearOpCheckpoint now call the existing typed members readOpCheckpointKeys (engine-sql/write-misc.ts), writeOpCheckpointKeys, appendOpCheckpointPaths, deleteOpCheckpoint and deleteOpCheckpointPaths (engine-sql/op-checkpoint.ts; Rust store-members/op-checkpoint.ts, napi families/op_checkpoint.rs), with the same SQL. durableWrite/withRetry, the sort before record, the 1000-path append chunk, the no-retry appendCompletedOnce, the corruptParent warning and the load catch that returns [] are kept. purgeStaleCheckpoints stays on raw SQL. Raw-SQL baseline for op-checkpoint.ts 7 -> 1; silent-read-catches rows for appendCompletedOnce and loadOpCheckpoint removed (stale: the rule no longer sees a raw call there; the load catch still turns any failure into []).
  - Parity file test/engine-parity/c1-carry-incremental-sync.test.ts (2 cases): an incremental sync of a folder with capped and open budget pages (first sync, change three pages and add a skipped page, second sync, third sync up to date); the helpers (load, append with a duplicate, appendOnce, record replace and sort, 1001-path chunking, clear). Rust-arm tally pin {compared: 1, refused: 1, diverged: 0}. c1-carry-size-states: the incremental refusal list loses the two checkpoint refusals; the direct case adds capped and open pages of 1 MiB + 1 byte ({partial, spend_cap} and {deferred, large_page}). Its pin stays {2, 2, 0}. New file added to test/postgres-unit-arms.txt.
  - Test-first: red with op-checkpoint.ts at HEAD (pglite, pg17, pg16 6 pass/2 fail; rust 3/5, incremental tally 0/0/0), green (pglite, pg17, pg16 26/0 over the two files plus sources-add, sync-route and source-creation-holds-direct; rust 25/1, only the known sources-add default-search case), revert (pglite 6/2, rust 3/5).
  - Named limits (review, no parity case): (1) Rust returns checkpoint keys in byte order of child paths then the parent array; SQL gives no child order. Both parity files sort before comparing; no current caller depends on the order. (2) corruptParent (a scalar completed_keys) is covered on PGLite only (test/op-checkpoint.test.ts); Rust can produce it through putOpCheckpointRow but no case runs it. (3) durableWrite retries only connection errors; Rust store errors (engine_closed, rust_store_locked, rust_store_unreadable) are not retried by it and give one failed attempt. (4) On Postgres the load now runs through engineSqlRead: under a read deadline it uses a bounded read-only transaction, and an instance patch of executeRaw no longer intercepts the load (writes still go through executeRawDirect). (5) No case checks read-own-writes or rollback for these helpers inside a transaction. (6) Segmented pages stay under the existing >1 MiB named limit.
  - Named limit, next refusal: on Rust, an incremental sync that changes an existing page fails that file at createVersion ("needs the page_versions capability"), because store-members/versions.ts takeOptions allows only sourceId while import-file.ts:742/762 passes the history options (reason, reasonSource, historyGap, preimage). The sync ends `blocked_by_failures`. So the incremental modified count and size states are checked on PGLite and Postgres only; the Rust arm stops on that exact refusal list (DECISION 0d5b sent).
  - Other next refusals (swallowed, best-effort, item 0d6): upstream observation executeRaw (sync-upstream.ts:75) and dedupe listIdentityDecisions.
- 0d5b CREATEVERSION-OPTIONS (21a8e9fe61, EMBER-c1-113) "On Rust brains an incremental `gbrain sync` versions each changed page with its Git reason instead of failing the file with `needs the page_versions capability`."
  - No new member and no rust/ change: store-members/versions.ts createVersion now passes reason, reasonSource, historyGap and preimage to the store unchanged (takeOptions allow-list widened from sourceId only). The store already reads all four: napi create_version (families/versions.rs:23) deserializes into gbrain_store::pages::CreateVersionOptions (pages.rs:2436), whose `preimage: Option<VersionPreimage>` is overlaid on the stored page by `applied()`. Only the napi doc comment omits preimage. The new helper storePreimage maps a PageSnapshot to VersionPreimage; a segmented preimage sends null bodies, so the version references the stored segmented body (review P2 fix).
  - Parity file test/engine-parity/c1-carry-version-options.test.ts (3 cases): an incremental sync with trailer reasons (text, purged by tombstone -> null, newest of two, none); an inline preimage read before a putPage in the same flow (version keeps the read body/title/type/frontmatter/timeline and knowledge_revision = preimage revision; live page unchanged); a segmented preimage (body_storage segmented, generation, bytes, content_hash). Rust-arm tally pin {compared: 2, refused: 1, diverged: 0}. c1-carry-incremental-sync and c1-carry-size-states lose the createVersion refusals and now check the Rust incremental result; pins unchanged ({1,1,0}, {2,2,0}). New file in test/postgres-unit-arms.txt.
  - Test-first: red with versions.ts at HEAD (pglite, pg17, pg16 12/0; rust 4/8, new file compared 0), green (all four arms 12/0), reviewed-bug adapter (rust 2/2: segmented case and pin fail), revert (pglite 12/0, rust 4/8). Wide Rust set (every parity file reaching createVersion plus sources-add and sync-route): 244/1 in red and green, only the known sources-add default-search case; versions-raw (no pin) moved 15 equal/9 stopped -> 21/3.
  - Named limits (no parity case): (1) the history gap (pages.version_history_gap_at) is checked on PGLite/Postgres only; no read the Rust engine serves exposes it (pickValidTimeEdition is held). (2) A tombstoned reason is filtered at scan time (scanSyncReasons) before createVersion; versions-raw.test.ts:249-265 covers the insert-time filter. (3) Review, unchecked: a preimage after putPage in the same transaction (source reading finds no divergence), the stale-revision receipt clear (matches the SQL trigger; no attributed writer in a case), deleted preimages, null bodies on an inline page, an extra tag sort (readPageSnapshot sorts), large-page prune driven by a preimage of another size, historyGap:false keeping an earlier gap, and the Rust gap write itself.
  - Other next refusals (swallowed, best-effort, item 0d6): upstream observation executeRaw (sync-upstream.ts:75) and dedupe listIdentityDecisions.
- 0d6a UPSTREAM (10d18f551d, EMBER-c1-114) "On Rust brains every `gbrain sync` records what it saw of the Git upstream, so doctor's sync_freshness reports the source as fresh or N commits behind instead of `upstream unknown (never checked)`."
  - No new member and no rust/ change: src/core/sync-upstream.ts recordUpstreamObservation reads the source with getSource and writes with writeSourceUpstreamObservation (engine-sql/sources-part6a.ts; Rust store member already served). The silent catch is kept; the silent-read-catches row for recordUpstreamObservation drops 1 -> 0 (no typed refusal reaches it on the sync path), and the raw-SQL baseline for sync-upstream.ts drops 2 -> 0.
  - Write text: byte-identical to master's UPDATE (1081b910f0 sync-upstream.ts:81, 222 bytes), with the same binds (id, ISO check time, upstream commit, behind or null). The member's SOURCE_UPSTREAM_OBSERVATION_SQL had a 2-space indent on its second line; it now has master's 8, so the member text matches master byte for byte. Pinned on Postgres (fake sql) and PGLite (real engine) by test/sync-upstream-sql-pin.test.ts.
  - Read text change (PGLite/Postgres): `SELECT local_path,last_commit FROM sources WHERE id=$1` is replaced by getSource's statement (`SELECT id, name, local_path, last_commit, last_sync_at, config, created_at, contextual_retrieval_mode, trust_frontmatter_overrides FROM sources WHERE id = $1`). Only local_path and last_commit are used. Pinned by the same test.
  - Parity file test/engine-parity/c1-carry-upstream-observation.test.ts (2 cases): a sync of a clone fetched one commit ahead of a bare remote records {upstream commit, behind 1, fresh} and doctor sync_freshness is the same whole literal (status, message, details) on every arm; after a fast-forward a second sync records behind 0 and doctor is ok; direct calls (unknown source and checkout with no upstream record nothing, a repo path argument wins, an older check time never replaces a newer one). Rust-arm tally pin {compared: 1, refused: 1, diverged: 0}. The UPSTREAM refusal is removed from the expected lists of incremental-sync, version-options, size-states and sources-add (pins unchanged). New file in test/postgres-unit-arms.txt.
  - c1-carry-version-options gains the "preimage read before putPage in one transaction" case (review gap from 0d5b; created and stored versions carry the read revision and the read body). Pin {2,1,0} -> {3,1,0}.
  - Test-first: red with sync-upstream.ts at HEAD (pglite, pg17, pg16 3/0; rust 0/3, observation all null, 14 swallowed refusals), green (all four arms 25/0 over upstream-observation, version-options, incremental-sync, size-states, sources-add, except the known sources-add default-search case on Rust), revert (rust 0/3; the SQL arms fail on declared-but-uncalled getSource/writeSourceUpstreamObservation, and both pin tests fail).
  - Named limits, Rust doctor: (1) doctor's adopted skill-pack read (shared-skills/adopted-packs.ts adoptedSkillPackSourceIds) still uses executeRaw, so on Rust sync_freshness appends "read-only skill-pack exemption unavailable (...)" to its message and details (pinned as a named difference). The typed member listAdoptedSkillPackSourceIds exists on every arm with byte-identical SQL; moving the reader breaks 12 doctor stub-engine tests, so it is its own item. (2) doctor's stopped-connector read (persistence/connector-status.ts readConnectorLastError) uses executeRaw and is swallowed (extraction-sync.ts stoppedConnectorIssues .catch): on Rust a connector source is never reported STOPPED.
  - Named limits, review (no parity case): (1) Postgres getSource runs through preparationRead: under an ambient read deadline it uses a bounded read-only transaction, and an expired budget now skips the observation. (2) getSource needs nine columns; a schema or privilege missing one (e.g. trust_frontmatter_overrides, migration 90, before migration 190) is swallowed by the catch before Git is observed. (3) Instance or proxy patches of executeRaw no longer see the read or the write. (4) No case runs the helper inside a caller's transaction (read-own-writes, rollback, abort). (5) Cancellation between read and write: an open in-process Rust owner has no ambient abort check like Postgres. (6) upstream_behind is INTEGER on SQL and i64 on Rust; a count above int4 fails silently on SQL only.
  - 0d5b unchecked preimage differences, still named (the first is now checked): a preimage after putPage in one transaction (checked in 0d6a), the stale-revision receipt clear, deleted preimages, null inline bodies, an extra tag sort, a prune driven by a preimage of another size, historyGap:false keeping an old gap, the Rust gap write.
  - Next refusal on the sync path: dedupe listIdentityDecisions (item 0d6b).
- 0d6b DEDUPE (3f8fa66f42, EMBER-c1-114) "On Rust brains every `gbrain sync` reconciles pending duplicate decisions and links company pages that share an id, instead of printing `[dedupe] duplicate decisions were not reconciled after this sync` and `[dedupe] companies that share an id were not linked after this sync`."
  - No rust/ change: the new store-members/c1-carry-dedupe.ts adds listEntityKeyRows, listIdentityDecisions and applyIdentityDecisions, with bodies copied byte for byte from rust-engine/main store-members/entity-identities.ts (:79-86, :89-92, :102-119). The napi family (gbrain-napi families/entity_identities.rs) and store (gbrain-store identity_reviews.rs, evidence and the auto plan included) were already on carry. member-access: the two reads in READ_MEMBERS, the apply in WRITE_MEMBERS. listRestrictedIdentityMembers is not ported: only an identity home source (a default source with a Git worktree holding decision files) reaches it.
  - Owner IPC confirming read for applyIdentityDecisions now names listIdentityDecisions and listEntityKeyRows: an auto-only call changes identity rows and no decision, so the decision read alone cannot show whether it landed (review finding).
  - Parity file test/engine-parity/c1-carry-dedupe.test.ts (2 cases): two federated sources with the same company (LinkedIn company page and site) and people; a pending "same" decision for one person (page_missing) and a bare "different" decision; the second sync reconciles (dedupe:confirm, nothing pending), fills both fingerprints of the "different" decision, links the two companies (dedupe:auto) and prints only "[dedupe] linked 1 and unlinked 0 company group(s) that share an id"; direct reads of listEntityKeyRows (types, named keys, keyset paging, members, tokens, collapsed, none) and listIdentityDecisions/applyIdentityDecisions. Rust pin {compared: 2, refused: 0, diverged: 0}.
  - The dedupe refusals leave the expected swallowed-refusal lists (tightening): incremental-sync {1,1,0} -> {2,0,0}; size-states {2,2,0} -> {4,0,0}; version-options {3,1,0} -> {4,0,0}; sources-add {6,1,0} -> {7,0,0} (the sync case now asserts no swallowed refusal); upstream-observation stays {1,1,0} on doctor's PACK and CONNECTOR reads (items 0d7, 0d8).
  - Test-first: red on unchanged code (rust 2/1, dedupe tally 0 compared/2 refused; pglite, pg17, pg16 3/0), green (all four arms 3/0 on the new file; the five edited files green on all four arms except the known sources-add default-search case on Rust, journal lane), revert of the registration (dedupe 0/2 refused and its pin fails; incremental-sync and sources-add sync cases fail on the unexpected refusals).
  - Fresh `init --rust` CLI brain: the two `[dedupe]` lines (four per sync run) are gone. Next refusal on that sync's stderr: backup/coverage.ts:158 brainMaturity executeRaw, caught at :168 ("[backup] could not read the brain's page+fact count").
  - Named limits, review (store behavior, need rust/; no parity case): (1) token matching in listEntityKeyRows renders a frontmatter number with serde_json to_string and lowercases with Rust Unicode rules (identity_auto.rs value_texts), not Postgres jsonb text and lower(); a numeric declared id or a dotted capital I can match differently (source reading, not run). (2) applyIdentityDecisions validates upserts before it checks expect_revision (identity_reviews.rs), SQL checks the revision first: a stale revision plus an invalid decided_at returns stale on SQL and throws invalid_argument on Rust. (3) Rust sorts and pages decisions, pending rows and key rows in byte order; Postgres uses the database collation. (4) Validation errors (negative limit, bad verdict or origin) carry native codes, not SQL ones. (5) Rust key-row generation is an equality token from knowledge_revision, not an increasing counter. (6) Not covered by a case: auto unlink, stale generations, manual-group collisions, canonical choice, deleted members, archived sources, exact fingerprint values.
- 0d7 SKILL-PACK DOCTOR READ (77f3f54510, EMBER-c1-115/116) "On Rust brains `gbrain doctor` sync_freshness counts a read-only skill-pack source as read-only, instead of judging it as a git source that never synced and adding `read-only skill-pack exemption unavailable` to the message."
  - No rust/ change, no store-member change: shared-skills/adopted-packs.ts adoptedSkillPackSourceIds now calls the existing typed member listAdoptedSkillPackSourceIds (engine-sql/doctor-sources.ts, store-members/doctor-sources.ts). The 42P01 handling is unchanged. test/adopted-skill-packs-sql-pin.test.ts pins that Postgres and PGLite send the old statement byte for byte with no params.
  - Parity file test/engine-parity/c1-carry-skill-pack-doctor.test.ts (2 cases): a catalog source with a live pack head and a retired source with only a deleted head; the reader returns ['catalog'] (compared on Rust); doctor sync_freshness is ok with "1 read-only skill-pack source(s)" for the catalog alone and fails on 'retired' only when both exist, the same whole literal on every arm, then stops on the stopped-connector read (item 0d8). Rust pin {compared: 1, refused: 1, diverged: 0}.
  - c1-carry-upstream-observation: the PACK refusal and its note leave the expected lists; doctor is the same literal on every arm. Pin stays {1,1,0} on CONNECTOR (0d8).
  - Twelve doctor stub-engine tests now supply listAdoptedSkillPackSourceIds with the same answers (doctor.test.ts x9, doctor-sync-freshness-working-tree, doctor-routing-skill-pack-source, doctor-sync-freshness-skill-pack-6076); no assertion changed. With the old reader, the new stubs fail 13 tests.
  - Baselines fall: engine-raw-sql adopted-packs.ts 1 -> 0; silent-read-catches adoptedSkillPackSourceIds 1 -> 0.
  - Test-first: red with adopted-packs.ts at the parent (rust 1/5; pglite, pg17, pg16 4/2 on declared-but-uncalled listAdoptedSkillPackSourceIds), green (all four arms 6/0), revert identical to red.
  - Rust CLI doctor: sync_freshness is ok with no exemption note. Next doctor refusals: source_routing_health (doctor/checks/routing-federation.ts:48 executeRaw "SELECT id FROM sources"), stopped connector (0d8).
- 0d8 CONNECTOR STOPPED (6271f53624, EMBER-c1-116/117) "On Rust brains `gbrain doctor` sync_freshness reports a Google or GitHub connector source as STOPPED after repeated failed syncs, instead of never naming it."
  - No rust/ change, no new member: persistence/connector-status.ts readConnectorLastError finds the source with the new connectors/item-holds-store.ts connectorSourceRows (a byte copy of rust-engine/main item-holds-store.ts:43-52: listSourceRecords, live connector kinds in id order, readSourceIncarnation) plus readRetainedSources; persistence/connector-state.ts readManagedConnectorState reads through connectorRows('connector_state_row'). On PGLite and Postgres connectorRows sends the same statement text as before (`SELECT completed_keys FROM op_checkpoints WHERE op=$1 AND fingerprint=$2`).
  - Read text change (PGLite/Postgres): the single source read (`SELECT incarnation::text, <retained> FROM sources WHERE id=$1 AND NOT archived AND config->>'kind' IN (...)`) becomes listSourceRecords + readSourceIncarnation + readRetainedSources. sync-status-statement-budget tests pass on pglite and pg17.
  - Parity file test/engine-parity/c1-carry-connector-stopped.test.ts (3 cases, four sources: a stopped GitHub source, a Google source with a settled recovery failure, a non-connector source with a state row, a GitHub source with no state row): the reader's answers and the write-request fix argv; doctor sync_freshness for 'gh' and 'mail', pinned whole (status fail, the STOPPED sentence, details, unsynced ['mail']); with the managed hold on, the non-connector source reads null and on Rust the connector source stops on managed_persistence (SQL arms read null). Rust pin {compared: 2, refused: 1, diverged: 0}. The Rust arm lifts the managed_persistence hold the way managed-sync-statements-direct.test.ts does, because connector state rows exist only on managed brains.
  - c1-carry-skill-pack-doctor {1,1,0} -> {2,0,0} and c1-carry-upstream-observation {1,1,0} -> {2,0,0}: the CONNECTOR refusal leaves their expected lists (tightening).
  - Baselines fall: engine-raw-sql connector-status.ts 2 -> 1, connector-state.ts 7 -> 6; item-holds-store.ts stays 12.
  - Test-first: red on the old code (pglite, pg17, pg16 7/3 over the three files, all three connector-stopped cases; rust 2/8, including both cleaned pins), green (all four arms 35/0 over eight carry parity files, except the known sources-add default-search case on Rust), revert identical to red. Connector, sync-status and doctor unit set (43 files): pg17 343/0; pglite 321/2, the two Postgres-only files refusing without DATABASE_URL.
  - Named limits (no parity case): (1) on a user's (unmanaged) Rust brain the connector-state read ends on the managed_persistence hold; doctor swallows it, and such a brain holds no managed connector state. (2) readConnectorSourceStatuses (`gbrain sources status`) is not ported and still uses raw SQL. (3) No case covers a retained publication set to true. (4) The sync status connector_last_error path (persistence/sync-status.ts:515) has no case.
  - Next doctor refusal: source_routing_health (doctor/checks/routing-federation.ts:48 executeRaw "SELECT id FROM sources", item 0d8b).
- 0d8b SOURCE-ROUTING (745db30f87 + 3151f916ec, EMBER-c1-117/118/119) "On Rust brains `gbrain doctor` source_routing_health checks every non-default source for zero pages, instead of `Check failed`. doctor's source_routing_health now lists zero-page sources in id order; before, the order could change after any source edit."
  - No rust/ change, no new member: doctor/checks/routing-federation.ts reads the sources with listSourceRoutingRows (filtered to non-default; ORDER BY id) and counts each source with countSourcePages(id, { includeDeleted: true }). The old count had no deleted_at filter, so a source whose pages are all soft-deleted is still populated. The unused per-source LIMIT is removed: a LIMIT on a one-row COUNT caps nothing.
  - Read text change (PGLite/Postgres): `SELECT id FROM sources WHERE id <> 'default'` becomes listSourceRoutingRows' statement (`SELECT id, local_path, archived, config, EXISTS (...) AS default_has_pages FROM sources ORDER BY id`); `SELECT COUNT(*)::text AS n FROM pages WHERE source_id = $1 LIMIT $2` becomes `SELECT COUNT(*)::int AS n FROM pages WHERE source_id = $1`.
  - Order (EMBER-c1-119 option A): master's list followed heap order. The case shows the old statement returning zeta, alpha, mid as created, then alpha, mid, zeta after one `updateSourceConfig` on zeta (pglite, pg17, pg16).
  - Parity file test/engine-parity/c1-carry-source-routing.test.ts (3 cases; sources zeta, filled (2 pages), alpha, ghost (one soft-deleted page), mid): doctor's whole warning ("3 non-default source(s) have zero pages: alpha, mid, zeta. ...") before and after the edit; the typed count equals the old count at LIMIT 40 and LIMIT 1 for every source on PGLite and Postgres ({zeta 0, filled 2, alpha 0, ghost 1, mid 0} on every arm); with every source populated doctor says "Multi-source brain (5 non-default source(s)); all populated". Rust pin {compared: 3, refused: 0, diverged: 0}.
  - Stub test doctor-routing-skill-pack-source "keeps the zero-page warning" gains listSourceRoutingRows and countSourcePages with the same answers; no assertion changed (old stub on new code fails it; new stub passes on old and new code).
  - Baselines fall: engine-raw-sql routing-federation.ts 7 -> 5; silent-read-catches checkSourceRoutingHealth 1 -> 0 (second commit 3151f916ec).
  - Test-first: red on the old code (pglite, pg17, pg16 2/2: both doctor cases; rust 1/3), green (all four arms 4/0; with the three routing unit files and the 18 doctor files: pglite 221/0, pg17 235/0, pg16 235/0, rust 221/0), revert identical to red. The count case is a proof of the count and stays green on revert by design.

## PR-body notes, r14 (EMBER-c1-121 onward)
- 0d9 SOURCES-REMOVE (af2ae00798, EMBER-c1-121) "On Rust brains the source-row delete used by `gbrain sources remove`, `gbrain sources purge` and MCP `sources_remove` goes through the store's typed delete member instead of stopping on raw SQL. PGLite/Postgres send master's delete statement byte for byte, in the caller's transaction."
  - No rust/ change, no new member, no new engine-kind compare: source-delete.ts deleteSourceRow routes to the served deleteSourceRecord only when the existing helper isRustEngineKind (sql-engine-kind.ts) says Rust; stranded > 0 still throws source_pages_remain; expiredArchiveOnly passes through.
  - Rust store delete_source_record (gbrain-store sources/archive.rs:302) removes in one KV write the rows master's second scrub removes (managed-sync cursors, write-gate holds with receipts, eval captured slugs, retrieval feedback events/ratings/weights) plus pages, cascade rows and the source binding. Rust has no core_edit_notices table and no FK, so stranded is always 0. The parity case checks cursor, rating and captured slug rows; same answer on all arms.
  - Parity file test/engine-parity/c1-carry-sources-remove.test.ts (7 cases): delete once, expired-archive-only, rollback keeps the source, scrubbed rows, MCP sources_remove, CLI remove (a) empty (b) with pages, (c) unknown id (d) purge with no expired archive. Rust pin {compared: 5, refused: 2, diverged: 0}.
  - Named limit (closed by 0d9b, 2af1efc918): on Rust `gbrain sources remove` (CLI) and MCP sources_remove refused before the delete: owned-folder/remove.ts:23 ownedSource raw read (CLI via sources.ts:793; MCP via sources-ops.ts:997) and sources-ops.ts:316 countAllPages (MCP, from :996). (c) and (d) output is identical on all four arms; (a) and (b) are identical on PGLite, pg17 and pg16. No CLI case runs `sources purge` on an expired archive; the expired-archive delete is checked at deleteSourceRow only.
  - Baselines unchanged: engine-raw-sql source-delete.ts stays 2 (SQL arms keep executeRaw by ruling).
- 0d11 CONNECTOR-ADD (62fdc3f456, EMBER-c1-122) "On Rust brains `gbrain sources add --kind github|google|imessage|meetings|slack|apple-contacts|published-works` (and MCP `sources_add` for the kinds it allows) registers the source instead of stopping on raw SQL. PGLite/Postgres store the same row."
  - No rust/ change, no new member: the github and google paths and insertApiSource insert through the served insertPathSource (it takes local_path NULL for database-recorded kinds); the API-kind overlap read uses listOtherSourcePaths(id). Both on all arms, no Rust-only branch.
  - SQL arms: params are byte-identical (JSON.stringify(config)). The INSERT text differs from master only in whitespace (INSERT_PATH_SOURCE_SQL). The overlap read adds `AND id != $1`; same rows, because addSource refuses a taken id before it.
  - Parity file test/engine-parity/c1-carry-sources-connector-add.test.ts (8 cases): one per kind plus a meetings folder overlap that refuses overlapping_path and stores nothing. The row (id, name, local_path, config) is compared as parsed JSON. Rust pin {compared: 8, refused: 0, diverged: 0}.
  - Named limits: the apple-contacts case passes an explicit federated choice; with none, apple-contacts (unlike the other connectors) takes the default-search choice, whose access.serves read (access/serves.ts:30, journal lane) Rust refuses and the choice swallows. The CLI prints the same federated line on both engines. The owner-only marks of imessage and apple-contacts rows are not compared (readOwnerOnlySourceConfig is held on Rust).
  - Ratchets tightened: engine-raw-sql sources-ops.ts 11 -> 6; addSource is under 300 lines, so its function-size row is removed.
- 0d9b SOURCES-REMOVE-REACH (2af1efc918, EMBER-c1-122) "On Rust brains `gbrain sources remove` and MCP `sources_remove` now remove the source (empty or with pages) instead of stopping on raw SQL before the delete. PGLite/Postgres run the same statements."
  - No rust/ change, no new member. removeSource's two page counts call the served countSourcePages on all arms (its SQL text is byte-identical to the old COUNT statements). Rust-only branches (isRustEngineKind) for three reads: owned-folder/remove.ts ownedSource and apple-contacts/person-facts.ts retirePersonFactsBeforeRemove read config/incarnation through readSourceIncarnation; the CLI's in-transaction OAuth client recheck (sources.ts) uses listSourceOAuthClients (physical count, soft-deleted clients included, as the FK counts them). SQL arms keep master's statements.
  - c1-carry-sources-remove.test.ts gains an MCP empty-source case (8 cases). Rust pin {compared 5, refused 2} -> {compared 8, refused 0, diverged 0}. Red/revert: SQL arms 9/0 (unchanged by design), Rust 8/1 (5/3). Green 9/0 on all four arms.
  - Real CLI on an `init --rust` brain: `sources remove` of an empty source and of a synced 2-page source exit 0 and `sources list` shows only default; at af2ae00798 both refused engine_capability_missing.
  - Journal pin (c1-owner-only-links.test.ts:31-32, :317, journal 2b12ee3fc5): with carry, Rust removeSource of the owner-only `vault` source returns {removed: 'vault'} and the row is gone (checked on carry, PGLite and Rust equal). The journal special case can go: Rust 'sources remove' should equal the SQL arms, `after: { present: true, rows: [] }` (row gone + yes), as its deleteSourceRecord case already does. Not run on the journal branch: its head lacks readAddedSourceRow (fetchSourceRow is raw SQL there) and its addon differs.
  - Named limits: an apple-contacts source with active person-page rows still stops at retireAllPersonFacts (person-facts.ts, raw SQL); an owned-folder (imessage) source with recorded day files reaches tryAcquireDbLock and readOwnedState, not run on Rust here. No Rust case has an OAuth client on the source.
  - Ratchet tightened: engine-raw-sql sources-ops.ts 6 -> 4.

## PR-body notes, r15 (EMBER-c1-124 onward)
- A DEDUPE-CASE (b254b26508, EMBER-c1-126) "On Rust brains the duplicate-person finder reads a frontmatter number (100.0, 1e21) as Postgres prints it and lowers non-ASCII capitals (dotted capital I, Kelvin sign) with Postgres's one-character lower() table, so it finds the same duplicates as PGLite and Postgres."
  - rust/: identity_auto.rs value_texts uses jsonb::pg_jsonb_text / jsonb::number_text; token_forms uses pg_lower. The case table moves byte for byte (R100) from cli_reads/pg_case.rs to a core module pg_case/table.rs; pg_case/mod.rs holds case_entry, lower_char and pg_lower moved verbatim from pg_text.rs (pg_text re-exports them; no caller changed).
  - B1 size: Rust source +47/-24 raw (pg_case/mod.rs 23 lines, mostly moved from pg_text.rs -18); with the move excluded about 6 logic lines plus 11 unit-test lines.
  - Boundaries: domains.tsv gains `pg_case core`; the allowlist drops `purge_version_bodies -> cli_reads` (it now imports core only); baseline.tsv unchanged. Design doc: 681 module pairs, 8,909 import sites; kind rows core 50/323, helpers 25/90, other functions 189/1,842; 12 Appendix A rows lose pg_lower/lower_char.
  - Parity file test/engine-parity/c1-carry-dedupe.test.ts gains 'the duplicate finder reads number values and non-ASCII capitals as the same token forms'. Rust pin compared 2 -> 3. Red on base addon 76f8fcc2 (rust 2/2: huge [] vs ['n-huge'], dotted i [] vs ['dotted-i']); green 4/0 on pglite, pg17, pg16, rust (addon 48ad689c).
  - Named follow-ups (B, not built): other copies of the lower rule at facts.rs:1090 pg_lower_char, keyword/stem.rs:231/238, trust/fingerprint.rs:57 pg_lower_char.
  - Pre-existing: CI clippy fails only on clippy::collapsible_if at jobs.rs:1981 (file unchanged, last commit 65a20c5ea4).
- Parity reference: the C1 parity reference is `gbrain init --pglite --db-only`, because `gbrain init --rust` makes a brain without managed storage (owner ruling Dec 3). Items 1-4 and 6 match that reference byte for byte. Item 6 (`[extract.stale]` on import) is closed and off the INIT checklist; item 5 (`[migrations_pending] (0.11.0)` plus init `setup_migrations failed: migration_failed`, Rust only) stays on INIT.
- V1a REMOTE-DUPLICATE-NOTICE (c337cedde6, EMBER-c1-130 option B) "On Rust brains, remembering a fact over MCP now warns when the same fact is already saved on another entity, and it hides the same facts Postgres hides: non-world facts, facts on owned memory pages, private pages, owner-only sources, readers lists, folder rules and private entities."
  - TS: c1-carry-reads.ts findCrossEntityExactCandidates (+28/-8) forces visibility 'world' for a remote caller and passes `excludePrivate` (storePrivacyPolicy over privateFactFilterForReader('facts'), callerReaders) plus refuseUnmodelledLineage. The remote provenance floor is checked as implied by the reader filter (floorImpliedByReader, on the SQL text); when it is not implied it refuses by name. Stale doc ("no C1 path reaches it") rewritten.
  - rust/: facts/cross_entity.rs (+11/-5, about 4 logic lines) adds `exclude_private: Option<PrivacyPolicy>` and applies hidden_by_policy per candidate; module doc rewritten. No SQL change.
  - Addon sha256 e713d19bb901009b140988137f90190f7eca31d3c319d60f3821cafe9607236b; merged-tree addon f159c4b643cefa18f10f1479c27df047e783142cb1a08c8c0b40addac85fb95e.
  - Red first: real stdio MCP remember on the merged tree, Rust had no notice; after, the `_meta` block is byte-identical to db-only PGLite (728 bytes, cmp). Parity file on A1 addon plus old TS: 5 pass / 6 fail (tally compared 2 / refused 2). Green 11/0 on pglite, pg17, pg16 and rust (4 equal to PGLite, 5 typed refusals, 0 divergences); test/remember-cross-entity-duplicate-11411.test.ts 9/0 pglite, 14/0 pg17 and pg16.
  - Mutants (Rust, each reverted): drop the world force -> red in "every served remote caller" (granted caller sees a:private-fact); drop excludePrivate -> red in the served case (private page, readers-alice, readers-charlie, folder-rule facts leak) and in the owner-only source case; drop the floor check -> red only in "Rust refuses the brain owner by name" (refusal reason changes). Honest note: the floor adds no row for any served (non-owner) caller, because the reader filter already implies it; the check guards the owner shape only.
  - Named limits (Rust refuses by name, notice omitted, never leaked), one each:
    - a remote member-page save (member admission, private-entity filter)
    - a labelled-only caller
    - a caller that meets a folder rule (grants or lineage widen the policy)
    - a caller whose operator relaxed privacy (excludePrivate false)
    - the brain owner (provenance floor the caller's fact policy does not imply)
    - the semantic stage (executeRaw, fewer than 3 exact matches) - V1b
  - Gates: census 2808/5 (same 5 as A1), Rule409 surface-absence 2/0, reachable-guards pg17 2/0 and pg16 2/0, typecheck, ratchets, module and function size, coverage regen + coverage.test 11/0, adapter digests regen (shadow-adapter-identity 30/0), store-boundaries 281/0, cargo test cross_entity 14/0, clippy clean apart from part 8's collapsible_if at jobs.rs:1981, Bun 1.4.4.
  - Privacy review: on Garry's same-day C1 privacy review list (ports a privacy filter to Rust).
  - Floor check, for reviewers (EMBER-c1-131): the remote arm serves only callers whose fact policy storePrivacyPolicy models (src/core/rust-engine/store-members/private-provenance.ts:149-193): the callerless forms (:161-164) and a fresh record of just the caller's reader identity and private-readable grant (:165-191); every other record refuses at :193. Served shapes: anonymous (stdio MCP, empty identity), reader identity (`member:<id>`, unrestricted or restricted), and a reader with a private-readable grant. None is the owner, labelled-only or relaxed, so privateFactFilterForReader (src/core/search/private-visibility.ts:1167-1169) renders privateFactFilterForCaller (:1158-1159), whose first conjunct is privateProvenanceFilterFragment (:1176-1179: private provenance page plus the owner-only conjunct). For these shapes labelledOnlyFactSql (:601-603) is empty, so remoteProvenanceFloorSql (:624-628) is exactly that same fragment, and the floor hides no row the reader filter does not already hide. The Rust store applies that fragment through hidden_by_policy -> hidden_by_private_provenance_with (rust/crates/gbrain-store/src/facts.rs:1665-1675). The claim is also checked at run time: floorImpliedByReader (src/core/rust-engine/store-members/c1-carry-reads.ts:136-142) compares the rendered texts and refuses at :122 when the floor is not a conjunct of the reader. That is the only refusal the owner reaches first. No served shape lacks the predicate, so no DECISION is needed.
