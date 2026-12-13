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
