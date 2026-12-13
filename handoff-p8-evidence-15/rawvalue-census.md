# RawValue static census

Revision: `08255464b21d20193030eb4e81edb1dac3dee9f9`.

## Totals
- Files with candidate declarations or decoder calls: 551
- Serde-Value struct-field/function-argument sites: 2218 (2102 production; 116 cfg(test))
- `serde_json::from_value`, `from_slice`, `from_str`, or `Value::deserialize` call sites: 956 (427 production; 529 cfg(test))
- `from_slice` / `from_str` entries include potential generic stored decodes; their target types are not necessarily Value-bearing.

## Per-file counts
| File | Value fields/arguments (prod/test) | Decode sites (prod/test) |
|---|---:|---:|
| `rust/crates/gbrain-store/src/access_flag.rs` | 0 / 0 | 1 / 4 |
| `rust/crates/gbrain-store/src/access_key_split.rs` | 1 / 0 | 1 / 2 |
| `rust/crates/gbrain-store/src/access_member_links.rs` | 0 / 0 | 1 / 0 |
| `rust/crates/gbrain-store/src/access_members.rs` | 0 / 0 | 1 / 0 |
| `rust/crates/gbrain-store/src/access_migrations.rs` | 3 / 0 | 2 / 1 |
| `rust/crates/gbrain-store/src/access_policy.rs` | 4 / 0 | 2 / 0 |
| `rust/crates/gbrain-store/src/access_read_log.rs` | 0 / 0 | 1 / 0 |
| `rust/crates/gbrain-store/src/access_rules.rs` | 2 / 0 | 2 / 0 |
| `rust/crates/gbrain-store/src/alias_fanout_reads.rs` | 0 / 0 | 1 / 0 |
| `rust/crates/gbrain-store/src/aliases/orphans.rs` | 0 / 0 | 1 / 0 |
| `rust/crates/gbrain-store/src/aliases.rs` | 0 / 0 | 4 / 4 |
| `rust/crates/gbrain-store/src/budget_ledger.rs` | 0 / 0 | 1 / 0 |
| `rust/crates/gbrain-store/src/chat_usage.rs` | 0 / 0 | 1 / 1 |
| `rust/crates/gbrain-store/src/chronicle_ledger/executor.rs` | 1 / 0 | 1 / 0 |
| `rust/crates/gbrain-store/src/chronicle_ledger.rs` | 0 / 0 | 1 / 0 |
| `rust/crates/gbrain-store/src/chronicle_reads.rs` | 0 / 3 | 0 / 3 |
| `rust/crates/gbrain-store/src/chronicle_state.rs` | 0 / 0 | 1 / 3 |
| `rust/crates/gbrain-store/src/chunk_queries/segment_regions.rs` | 0 / 0 | 0 / 1 |
| `rust/crates/gbrain-store/src/chunk_queries/site_reads.rs` | 0 / 0 | 0 / 2 |
| `rust/crates/gbrain-store/src/chunk_queries/walk_reads.rs` | 0 / 0 | 0 / 1 |
| `rust/crates/gbrain-store/src/chunk_queries.rs` | 0 / 0 | 0 / 1 |
| `rust/crates/gbrain-store/src/chunks.rs` | 2 / 0 | 1 / 5 |
| `rust/crates/gbrain-store/src/cli_reads/brief_reads.rs` | 3 / 0 | 2 / 0 |
| `rust/crates/gbrain-store/src/cli_reads/doctor_acc.rs` | 0 / 0 | 1 / 0 |
| `rust/crates/gbrain-store/src/cli_reads/doctor_checkpoints.rs` | 1 / 0 | 3 / 0 |
| `rust/crates/gbrain-store/src/cli_reads/doctor_derived.rs` | 0 / 0 | 1 / 0 |
| `rust/crates/gbrain-store/src/cli_reads/doctor_derived_health.rs` | 1 / 0 | 1 / 0 |
| `rust/crates/gbrain-store/src/cli_reads/doctor_derived_ledgers.rs` | 1 / 0 | 0 / 0 |
| `rust/crates/gbrain-store/src/cli_reads/doctor_drift.rs` | 0 / 0 | 1 / 0 |
| `rust/crates/gbrain-store/src/cli_reads/doctor_facts_trust.rs` | 3 / 0 | 1 / 0 |
| `rust/crates/gbrain-store/src/cli_reads/doctor_fence.rs` | 2 / 0 | 1 / 0 |
| `rust/crates/gbrain-store/src/cli_reads/doctor_search.rs` | 1 / 0 | 0 / 0 |
| `rust/crates/gbrain-store/src/cli_reads/doctor_sources.rs` | 1 / 0 | 1 / 0 |
| `rust/crates/gbrain-store/src/cli_reads/doctor_tallies.rs` | 0 / 0 | 1 / 0 |
| `rust/crates/gbrain-store/src/cli_reads/doctor_terminal.rs` | 0 / 2 | 0 / 2 |
| `rust/crates/gbrain-store/src/cli_reads/entities.rs` | 5 / 0 | 0 / 0 |
| `rust/crates/gbrain-store/src/cli_reads/export.rs` | 7 / 0 | 0 / 1 |
| `rust/crates/gbrain-store/src/cli_reads/import.rs` | 9 / 1 | 2 / 0 |
| `rust/crates/gbrain-store/src/cli_reads/mention_reads.rs` | 1 / 0 | 0 / 0 |
| `rust/crates/gbrain-store/src/cli_reads/pg_jsonb.rs` | 0 / 0 | 1 / 0 |
| `rust/crates/gbrain-store/src/cli_reads/pg_text.rs` | 5 / 0 | 0 / 0 |
| `rust/crates/gbrain-store/src/cli_reads/precedence.rs` | 1 / 0 | 0 / 0 |
| `rust/crates/gbrain-store/src/cli_reads/reads.rs` | 13 / 1 | 0 / 0 |
| `rust/crates/gbrain-store/src/cli_reads/reflex_reads.rs` | 1 / 0 | 0 / 0 |
| `rust/crates/gbrain-store/src/cli_reads/search_reads_pages.rs` | 2 / 1 | 1 / 0 |
| `rust/crates/gbrain-store/src/cli_reads/sources.rs` | 5 / 0 | 5 / 0 |
| `rust/crates/gbrain-store/src/code_edges/traversal_cache.rs` | 2 / 0 | 0 / 0 |
| `rust/crates/gbrain-store/src/code_edges.rs` | 11 / 0 | 2 / 0 |
| `rust/crates/gbrain-store/src/concept_rebuild.rs` | 3 / 0 | 0 / 0 |
| `rust/crates/gbrain-store/src/contradictions.rs` | 6 / 0 | 1 / 0 |
| `rust/crates/gbrain-store/src/derivation_walks.rs` | 0 / 0 | 1 / 0 |
| `rust/crates/gbrain-store/src/dream.rs` | 8 / 0 | 1 / 0 |
| `rust/crates/gbrain-store/src/dream_config.rs` | 1 / 0 | 1 / 0 |
| `rust/crates/gbrain-store/src/dream_reads.rs` | 3 / 1 | 0 / 3 |
| `rust/crates/gbrain-store/src/edge_proposals.rs` | 0 / 0 | 1 / 0 |
| `rust/crates/gbrain-store/src/embedding_install.rs` | 1 / 0 | 0 / 0 |
| `rust/crates/gbrain-store/src/embeddings/stale_work.rs` | 0 / 1 | 0 / 3 |
| `rust/crates/gbrain-store/src/engine_migration.rs` | 2 / 0 | 0 / 0 |
| `rust/crates/gbrain-store/src/entity_identities.rs` | 0 / 0 | 1 / 3 |
| `rust/crates/gbrain-store/src/eval_capture/calibration_profiles.rs` | 6 / 1 | 1 / 2 |
| `rust/crates/gbrain-store/src/eval_capture/decide_proposals.rs` | 4 / 0 | 1 / 0 |
| `rust/crates/gbrain-store/src/eval_capture/decide_store/calibrations.rs` | 8 / 0 | 2 / 0 |
| `rust/crates/gbrain-store/src/eval_capture/decide_store/receipts.rs` | 10 / 0 | 2 / 0 |
| `rust/crates/gbrain-store/src/eval_capture/decide_store.rs` | 4 / 0 | 3 / 0 |
| `rust/crates/gbrain-store/src/eval_capture.rs` | 5 / 0 | 1 / 6 |
| `rust/crates/gbrain-store/src/eval_harness_catalog.rs` | 6 / 0 | 8 / 0 |
| `rust/crates/gbrain-store/src/extract_bookkeeping.rs` | 1 / 0 | 1 / 0 |
| `rust/crates/gbrain-store/src/extraction.rs` | 1 / 0 | 0 / 3 |
| `rust/crates/gbrain-store/src/facts/contest_entity_scan_tests.rs` | 0 / 0 | 0 / 1 |
| `rust/crates/gbrain-store/src/facts/conversation.rs` | 3 / 1 | 0 / 2 |
| `rust/crates/gbrain-store/src/facts/conversation_reads.rs` | 2 / 2 | 2 / 0 |
| `rust/crates/gbrain-store/src/facts/cycle.rs` | 0 / 0 | 2 / 0 |
| `rust/crates/gbrain-store/src/facts/embed_backfill.rs` | 0 / 1 | 0 / 8 |
| `rust/crates/gbrain-store/src/facts/extractor_classify.rs` | 0 / 0 | 1 / 0 |
| `rust/crates/gbrain-store/src/facts/fence.rs` | 0 / 0 | 2 / 0 |
| `rust/crates/gbrain-store/src/facts/fence_projection.rs` | 0 / 0 | 2 / 2 |
| `rust/crates/gbrain-store/src/facts/generations.rs` | 2 / 1 | 0 / 2 |
| `rust/crates/gbrain-store/src/facts/held_moves.rs` | 1 / 0 | 1 / 0 |
| `rust/crates/gbrain-store/src/facts/kept_rows.rs` | 0 / 0 | 0 / 1 |
| `rust/crates/gbrain-store/src/facts/key_split.rs` | 1 / 0 | 1 / 0 |
| `rust/crates/gbrain-store/src/facts/loops/mutes.rs` | 0 / 0 | 1 / 1 |
| `rust/crates/gbrain-store/src/facts/loops.rs` | 2 / 0 | 3 / 1 |
| `rust/crates/gbrain-store/src/facts/ontology_repair.rs` | 0 / 0 | 1 / 0 |
| `rust/crates/gbrain-store/src/facts/owner_only_once_tests.rs` | 0 / 0 | 0 / 3 |
| `rust/crates/gbrain-store/src/facts/page_purge_journal.rs` | 1 / 0 | 0 / 0 |
| `rust/crates/gbrain-store/src/facts/page_purge_reads.rs` | 0 / 0 | 1 / 0 |
| `rust/crates/gbrain-store/src/facts/page_purges.rs` | 0 / 0 | 4 / 4 |
| `rust/crates/gbrain-store/src/facts/part7_repair33.rs` | 2 / 0 | 2 / 2 |
| `rust/crates/gbrain-store/src/facts/phantom.rs` | 0 / 0 | 1 / 0 |
| `rust/crates/gbrain-store/src/facts/privacy.rs` | 13 / 3 | 0 / 15 |
| `rust/crates/gbrain-store/src/facts/private_label_scans.rs` | 1 / 0 | 0 / 0 |
| `rust/crates/gbrain-store/src/facts/purge.rs` | 1 / 1 | 0 / 5 |
| `rust/crates/gbrain-store/src/facts/purge_claim_probe.rs` | 1 / 0 | 4 / 6 |
| `rust/crates/gbrain-store/src/facts/purge_journal.rs` | 2 / 0 | 1 / 0 |
| `rust/crates/gbrain-store/src/facts/purge_ledger.rs` | 0 / 0 | 7 / 2 |
| `rust/crates/gbrain-store/src/facts/purge_plan.rs` | 0 / 0 | 2 / 0 |
| `rust/crates/gbrain-store/src/facts/purge_probe.rs` | 2 / 0 | 3 / 1 |
| `rust/crates/gbrain-store/src/facts/purge_receipt.rs` | 0 / 0 | 1 / 0 |
| `rust/crates/gbrain-store/src/facts/purge_store_probe.rs` | 2 / 0 | 1 / 2 |
| `rust/crates/gbrain-store/src/facts/purge_writes.rs` | 0 / 1 | 0 / 1 |
| `rust/crates/gbrain-store/src/facts/recall.rs` | 0 / 1 | 0 / 4 |
| `rust/crates/gbrain-store/src/facts/reconcile.rs` | 0 / 0 | 1 / 4 |
| `rust/crates/gbrain-store/src/facts/relink.rs` | 0 / 0 | 2 / 0 |
| `rust/crates/gbrain-store/src/facts/repair.rs` | 2 / 0 | 0 / 2 |
| `rust/crates/gbrain-store/src/facts/replacement_target_snapshot_tests.rs` | 0 / 2 | 0 / 1 |
| `rust/crates/gbrain-store/src/facts/session_takes.rs` | 1 / 0 | 0 / 0 |
| `rust/crates/gbrain-store/src/facts/single_snapshot_tests.rs` | 0 / 0 | 0 / 6 |
| `rust/crates/gbrain-store/src/facts/take_purges.rs` | 0 / 0 | 4 / 0 |
| `rust/crates/gbrain-store/src/facts/trust.rs` | 1 / 0 | 0 / 0 |
| `rust/crates/gbrain-store/src/facts/trust_owner.rs` | 1 / 0 | 0 / 0 |
| `rust/crates/gbrain-store/src/facts/visibility_scans.rs` | 2 / 0 | 0 / 0 |
| `rust/crates/gbrain-store/src/facts/widen.rs` | 0 / 0 | 0 / 2 |
| `rust/crates/gbrain-store/src/facts/withdrawal_discovery.rs` | 3 / 0 | 0 / 0 |
| `rust/crates/gbrain-store/src/facts/withdrawal_reader_locale_tests.rs` | 0 / 3 | 0 / 1 |
| `rust/crates/gbrain-store/src/facts.rs` | 2 / 0 | 1 / 6 |
| `rust/crates/gbrain-store/src/federation_exposure.rs` | 0 / 0 | 1 / 0 |
| `rust/crates/gbrain-store/src/field_usage.rs` | 1 / 1 | 2 / 1 |
| `rust/crates/gbrain-store/src/fingerprint_fixture.rs` | 0 / 0 | 1 / 0 |
| `rust/crates/gbrain-store/src/format.rs` | 0 / 0 | 2 / 0 |
| `rust/crates/gbrain-store/src/generations/activations.rs` | 1 / 0 | 4 / 0 |
| `rust/crates/gbrain-store/src/generations/atom_reads.rs` | 0 / 0 | 2 / 0 |
| `rust/crates/gbrain-store/src/generations/chronicle_events.rs` | 1 / 1 | 3 / 3 |
| `rust/crates/gbrain-store/src/generations/derivation_inputs.rs` | 0 / 0 | 2 / 0 |
| `rust/crates/gbrain-store/src/generations/doctor_reads.rs` | 0 / 0 | 1 / 0 |
| `rust/crates/gbrain-store/src/generations/fence_evidence.rs` | 0 / 0 | 3 / 0 |
| `rust/crates/gbrain-store/src/generations/fence_restore.rs` | 0 / 0 | 1 / 0 |
| `rust/crates/gbrain-store/src/generations/lost_fence.rs` | 0 / 0 | 1 / 0 |
| `rust/crates/gbrain-store/src/generations/needs_rederive.rs` | 0 / 1 | 2 / 3 |
| `rust/crates/gbrain-store/src/generations/page_rows.rs` | 1 / 0 | 1 / 0 |
| `rust/crates/gbrain-store/src/generations/repair.rs` | 0 / 1 | 2 / 0 |
| `rust/crates/gbrain-store/src/generations.rs` | 10 / 0 | 8 / 6 |
| `rust/crates/gbrain-store/src/guest_promotions/holder_unproven_tests.rs` | 0 / 0 | 0 / 8 |
| `rust/crates/gbrain-store/src/guest_promotions.rs` | 0 / 0 | 1 / 0 |
| `rust/crates/gbrain-store/src/identity_auto.rs` | 1 / 0 | 1 / 0 |
| `rust/crates/gbrain-store/src/identity_reviews.rs` | 2 / 0 | 1 / 1 |
| `rust/crates/gbrain-store/src/import_members.rs` | 2 / 1 | 0 / 0 |
| `rust/crates/gbrain-store/src/jobs/access_tokens.rs` | 3 / 0 | 3 / 1 |
| `rust/crates/gbrain-store/src/jobs/attachments.rs` | 0 / 0 | 1 / 0 |
| `rust/crates/gbrain-store/src/jobs/checks.rs` | 2 / 0 | 1 / 3 |
| `rust/crates/gbrain-store/src/jobs/client_grants.rs` | 7 / 0 | 2 / 0 |
| `rust/crates/gbrain-store/src/jobs/drain_lease.rs` | 1 / 0 | 0 / 0 |
| `rust/crates/gbrain-store/src/jobs/dream_reads.rs` | 2 / 0 | 0 / 0 |
| `rust/crates/gbrain-store/src/jobs/facts_extraction.rs` | 1 / 0 | 0 / 0 |
| `rust/crates/gbrain-store/src/jobs/inbox.rs` | 1 / 0 | 1 / 0 |
| `rust/crates/gbrain-store/src/jobs/mutations.rs` | 1 / 0 | 0 / 0 |
| `rust/crates/gbrain-store/src/jobs/oauth_clients.rs` | 0 / 0 | 4 / 1 |
| `rust/crates/gbrain-store/src/jobs/oauth_codes.rs` | 0 / 0 | 1 / 0 |
| `rust/crates/gbrain-store/src/jobs/oauth_tokens.rs` | 0 / 0 | 5 / 0 |
| `rust/crates/gbrain-store/src/jobs/pinned_questions.rs` | 0 / 0 | 1 / 0 |
| `rust/crates/gbrain-store/src/jobs/reads.rs` | 1 / 0 | 0 / 0 |
| `rust/crates/gbrain-store/src/jobs/spend_log.rs` | 0 / 0 | 1 / 0 |
| `rust/crates/gbrain-store/src/jobs/subagent.rs` | 3 / 0 | 6 / 1 |
| `rust/crates/gbrain-store/src/jobs/synthesis_completions.rs` | 1 / 0 | 1 / 0 |
| `rust/crates/gbrain-store/src/jobs/wake.rs` | 0 / 0 | 6 / 0 |
| `rust/crates/gbrain-store/src/jobs.rs` | 25 / 0 | 3 / 0 |
| `rust/crates/gbrain-store/src/journal.rs` | 15 / 0 | 7 / 0 |
| `rust/crates/gbrain-store/src/js_number.rs` | 1 / 0 | 1 / 0 |
| `rust/crates/gbrain-store/src/jsonb/plain.rs` | 0 / 1 | 0 / 2 |
| `rust/crates/gbrain-store/src/jsonb.rs` | 10 / 4 | 1 / 3 |
| `rust/crates/gbrain-store/src/jsonb_exact.rs` | 4 / 0 | 7 / 0 |
| `rust/crates/gbrain-store/src/jsonb_exact_tests.rs` | 0 / 2 | 0 / 6 |
| `rust/crates/gbrain-store/src/keyed_index/tests.rs` | 0 / 1 | 0 / 1 |
| `rust/crates/gbrain-store/src/keyed_index.rs` | 0 / 0 | 10 / 0 |
| `rust/crates/gbrain-store/src/keyword/arm.rs` | 1 / 3 | 0 / 5 |
| `rust/crates/gbrain-store/src/keyword/chunk_search.rs` | 0 / 3 | 0 / 2 |
| `rust/crates/gbrain-store/src/keyword/cjk.rs` | 1 / 2 | 0 / 2 |
| `rust/crates/gbrain-store/src/keyword/filters.rs` | 6 / 0 | 0 / 2 |
| `rust/crates/gbrain-store/src/keyword/frontmatter_ids.rs` | 1 / 1 | 0 / 3 |
| `rust/crates/gbrain-store/src/keyword/index/tests.rs` | 0 / 2 | 0 / 2 |
| `rust/crates/gbrain-store/src/keyword/index_writer.rs` | 0 / 0 | 1 / 0 |
| `rust/crates/gbrain-store/src/keyword/page_search.rs` | 0 / 3 | 0 / 2 |
| `rust/crates/gbrain-store/src/keyword/parser.rs` | 0 / 0 | 0 / 1 |
| `rust/crates/gbrain-store/src/keyword/pending/tests.rs` | 0 / 0 | 0 / 1 |
| `rust/crates/gbrain-store/src/keyword/prefold/tests.rs` | 0 / 0 | 0 / 3 |
| `rust/crates/gbrain-store/src/keyword/title_fuzzy.rs` | 0 / 0 | 0 / 1 |
| `rust/crates/gbrain-store/src/keyword/titles.rs` | 1 / 0 | 15 / 0 |
| `rust/crates/gbrain-store/src/keyword/tsearch.rs` | 0 / 1 | 0 / 1 |
| `rust/crates/gbrain-store/src/label_door.rs` | 1 / 0 | 1 / 0 |
| `rust/crates/gbrain-store/src/legacy_postings/tests.rs` | 0 / 0 | 0 / 9 |
| `rust/crates/gbrain-store/src/lib.rs` | 0 / 0 | 4 / 0 |
| `rust/crates/gbrain-store/src/link_queries/link_temporal.rs` | 4 / 0 | 1 / 0 |
| `rust/crates/gbrain-store/src/link_queries/relationship_refresh_tests.rs` | 0 / 0 | 0 / 4 |
| `rust/crates/gbrain-store/src/link_queries.rs` | 2 / 0 | 1 / 0 |
| `rust/crates/gbrain-store/src/link_slug_reads.rs` | 0 / 0 | 1 / 0 |
| `rust/crates/gbrain-store/src/links/link_read.rs` | 2 / 0 | 0 / 0 |
| `rust/crates/gbrain-store/src/links.rs` | 2 / 0 | 1 / 0 |
| `rust/crates/gbrain-store/src/list_reads.rs` | 7 / 0 | 2 / 3 |
| `rust/crates/gbrain-store/src/meeting_pages.rs` | 5 / 0 | 0 / 0 |
| `rust/crates/gbrain-store/src/memory_mutation_reads.rs` | 0 / 1 | 0 / 3 |
| `rust/crates/gbrain-store/src/mention_state.rs` | 3 / 0 | 2 / 0 |
| `rust/crates/gbrain-store/src/ontology.rs` | 0 / 1 | 0 / 0 |
| `rust/crates/gbrain-store/src/owner_only/tests.rs` | 0 / 1 | 0 / 8 |
| `rust/crates/gbrain-store/src/owner_only.rs` | 1 / 0 | 0 / 1 |
| `rust/crates/gbrain-store/src/owner_only_marks.rs` | 0 / 1 | 1 / 20 |
| `rust/crates/gbrain-store/src/page_body/derivation_sweep.rs` | 0 / 1 | 1 / 1 |
| `rust/crates/gbrain-store/src/page_body/health.rs` | 1 / 0 | 0 / 0 |
| `rust/crates/gbrain-store/src/page_body/purge_probe.rs` | 3 / 0 | 2 / 1 |
| `rust/crates/gbrain-store/src/page_body/purge_record.rs` | 0 / 0 | 2 / 0 |
| `rust/crates/gbrain-store/src/page_body/purge_sweep/tests/upgrade.rs` | 0 / 0 | 3 / 0 |
| `rust/crates/gbrain-store/src/page_body/purge_sweep.rs` | 0 / 0 | 1 / 5 |
| `rust/crates/gbrain-store/src/page_body/segment_rewrite.rs` | 3 / 0 | 0 / 2 |
| `rust/crates/gbrain-store/src/page_body/segmented_embedding.rs` | 2 / 0 | 0 / 3 |
| `rust/crates/gbrain-store/src/page_body/segmented_writes.rs` | 7 / 0 | 0 / 0 |
| `rust/crates/gbrain-store/src/page_body.rs` | 13 / 3 | 3 / 20 |
| `rust/crates/gbrain-store/src/page_columns.rs` | 3 / 0 | 0 / 0 |
| `rust/crates/gbrain-store/src/page_embedding_budget.rs` | 1 / 0 | 1 / 2 |
| `rust/crates/gbrain-store/src/page_extraction_state.rs` | 4 / 0 | 1 / 0 |
| `rust/crates/gbrain-store/src/page_mutation_reads.rs` | 0 / 0 | 0 / 5 |
| `rust/crates/gbrain-store/src/page_ops/relational.rs` | 0 / 0 | 0 / 2 |
| `rust/crates/gbrain-store/src/page_ops/retrievals.rs` | 0 / 0 | 0 / 1 |
| `rust/crates/gbrain-store/src/page_ops/stale_atoms.rs` | 1 / 0 | 0 / 0 |
| `rust/crates/gbrain-store/src/page_ops.rs` | 2 / 2 | 0 / 4 |
| `rust/crates/gbrain-store/src/pages.rs` | 11 / 0 | 7 / 6 |
| `rust/crates/gbrain-store/src/people_promotions.rs` | 11 / 0 | 1 / 0 |
| `rust/crates/gbrain-store/src/persistence/checkpoint_rows.rs` | 3 / 0 | 1 / 0 |
| `rust/crates/gbrain-store/src/persistence/checkpoint_validation.rs` | 0 / 2 | 0 / 1 |
| `rust/crates/gbrain-store/src/persistence/connector_attempts.rs` | 6 / 0 | 0 / 0 |
| `rust/crates/gbrain-store/src/persistence/connector_orphans.rs` | 0 / 0 | 2 / 0 |
| `rust/crates/gbrain-store/src/persistence/diagnostic_checkpoints.rs` | 2 / 0 | 0 / 0 |
| `rust/crates/gbrain-store/src/persistence/effect_scans.rs` | 2 / 0 | 0 / 0 |
| `rust/crates/gbrain-store/src/persistence/effect_worker.rs` | 8 / 0 | 3 / 0 |
| `rust/crates/gbrain-store/src/persistence/effects.rs` | 6 / 0 | 2 / 2 |
| `rust/crates/gbrain-store/src/persistence/embedding_candidates.rs` | 1 / 0 | 0 / 0 |
| `rust/crates/gbrain-store/src/persistence/git_durability.rs` | 1 / 0 | 0 / 0 |
| `rust/crates/gbrain-store/src/persistence/git_effects.rs` | 0 / 1 | 1 / 0 |
| `rust/crates/gbrain-store/src/persistence/graduation_blockers.rs` | 1 / 0 | 0 / 0 |
| `rust/crates/gbrain-store/src/persistence/group_publish_store.rs` | 4 / 0 | 4 / 0 |
| `rust/crates/gbrain-store/src/persistence/head_blocker.rs` | 1 / 0 | 0 / 4 |
| `rust/crates/gbrain-store/src/persistence/housekeeping.rs` | 3 / 0 | 0 / 0 |
| `rust/crates/gbrain-store/src/persistence/identity_downgrade.rs` | 3 / 0 | 2 / 0 |
| `rust/crates/gbrain-store/src/persistence/idle_probe.rs` | 1 / 0 | 0 / 5 |
| `rust/crates/gbrain-store/src/persistence/journal_redaction.rs` | 1 / 0 | 0 / 0 |
| `rust/crates/gbrain-store/src/persistence/lane_head_tests.rs` | 0 / 2 | 0 / 11 |
| `rust/crates/gbrain-store/src/persistence/lease_order_tests.rs` | 0 / 1 | 0 / 3 |
| `rust/crates/gbrain-store/src/persistence/managed_connector_store.rs` | 7 / 0 | 0 / 0 |
| `rust/crates/gbrain-store/src/persistence/managed_connector_store_tests.rs` | 0 / 3 | 0 / 2 |
| `rust/crates/gbrain-store/src/persistence/managed_sync_run_store.rs` | 5 / 0 | 0 / 0 |
| `rust/crates/gbrain-store/src/persistence/managed_sync_status.rs` | 4 / 1 | 2 / 2 |
| `rust/crates/gbrain-store/src/persistence/managed_sync_store.rs` | 20 / 0 | 3 / 0 |
| `rust/crates/gbrain-store/src/persistence/noop_settle.rs` | 1 / 0 | 0 / 0 |
| `rust/crates/gbrain-store/src/persistence/notifier.rs` | 0 / 0 | 3 / 0 |
| `rust/crates/gbrain-store/src/persistence/op_checkpoint.rs` | 15 / 0 | 3 / 1 |
| `rust/crates/gbrain-store/src/persistence/origin_holds.rs` | 3 / 0 | 0 / 0 |
| `rust/crates/gbrain-store/src/persistence/pass_blockers.rs` | 0 / 1 | 0 / 1 |
| `rust/crates/gbrain-store/src/persistence/projection_queue.rs` | 1 / 1 | 1 / 2 |
| `rust/crates/gbrain-store/src/persistence/projection_rebuild.rs` | 0 / 2 | 0 / 3 |
| `rust/crates/gbrain-store/src/persistence/publication.rs` | 4 / 3 | 0 / 6 |
| `rust/crates/gbrain-store/src/persistence/purge_effects.rs` | 3 / 0 | 1 / 0 |
| `rust/crates/gbrain-store/src/persistence/receipt_compaction.rs` | 5 / 0 | 0 / 0 |
| `rust/crates/gbrain-store/src/persistence/refresh_store.rs` | 2 / 0 | 0 / 0 |
| `rust/crates/gbrain-store/src/persistence/retention_purge.rs` | 2 / 0 | 2 / 0 |
| `rust/crates/gbrain-store/src/persistence/sync_conversions.rs` | 4 / 0 | 0 / 0 |
| `rust/crates/gbrain-store/src/persistence/sync_pass_pages.rs` | 5 / 1 | 0 / 0 |
| `rust/crates/gbrain-store/src/persistence/sync_run_reads.rs` | 1 / 0 | 0 / 0 |
| `rust/crates/gbrain-store/src/persistence/topology.rs` | 4 / 2 | 8 / 1 |
| `rust/crates/gbrain-store/src/persistence/topology_store.rs` | 5 / 0 | 0 / 0 |
| `rust/crates/gbrain-store/src/persistence/trust_scan_cursor.rs` | 2 / 0 | 0 / 0 |
| `rust/crates/gbrain-store/src/persistence/upkeep.rs` | 7 / 0 | 3 / 0 |
| `rust/crates/gbrain-store/src/persistence/worktree_admission.rs` | 2 / 1 | 1 / 2 |
| `rust/crates/gbrain-store/src/persistence/worktree_claim_tests.rs` | 0 / 3 | 0 / 5 |
| `rust/crates/gbrain-store/src/persistence/worktree_rows.rs` | 1 / 0 | 2 / 3 |
| `rust/crates/gbrain-store/src/persistence/worktrees/release.rs` | 3 / 0 | 1 / 0 |
| `rust/crates/gbrain-store/src/persistence/worktrees.rs` | 7 / 0 | 1 / 0 |
| `rust/crates/gbrain-store/src/persistence/write_claim_terms.rs` | 3 / 0 | 0 / 0 |
| `rust/crates/gbrain-store/src/persistence/writer_status_queue.rs` | 1 / 0 | 0 / 0 |
| `rust/crates/gbrain-store/src/persistence.rs` | 12 / 0 | 3 / 0 |
| `rust/crates/gbrain-store/src/pg_input.rs` | 1 / 0 | 0 / 0 |
| `rust/crates/gbrain-store/src/purge_version_bodies.rs` | 0 / 0 | 2 / 0 |
| `rust/crates/gbrain-store/src/raw_files/ops.rs` | 3 / 0 | 0 / 0 |
| `rust/crates/gbrain-store/src/raw_files.rs` | 11 / 0 | 3 / 3 |
| `rust/crates/gbrain-store/src/read_shared.rs` | 1 / 0 | 0 / 0 |
| `rust/crates/gbrain-store/src/repair_failed_writes.rs` | 1 / 0 | 0 / 0 |
| `rust/crates/gbrain-store/src/repair_fence_scans.rs` | 1 / 0 | 0 / 0 |
| `rust/crates/gbrain-store/src/repair_plan_scans.rs` | 2 / 0 | 0 / 0 |
| `rust/crates/gbrain-store/src/repair_scans.rs` | 1 / 0 | 1 / 0 |
| `rust/crates/gbrain-store/src/repair_secret_spans.rs` | 4 / 0 | 0 / 5 |
| `rust/crates/gbrain-store/src/repair_versions.rs` | 1 / 0 | 0 / 0 |
| `rust/crates/gbrain-store/src/restore/tests.rs` | 0 / 4 | 0 / 20 |
| `rust/crates/gbrain-store/src/restore.rs` | 4 / 0 | 1 / 0 |
| `rust/crates/gbrain-store/src/retrieval_feedback.rs` | 0 / 0 | 1 / 2 |
| `rust/crates/gbrain-store/src/salience/health.rs` | 0 / 0 | 1 / 0 |
| `rust/crates/gbrain-store/src/salience.rs` | 0 / 0 | 0 / 4 |
| `rust/crates/gbrain-store/src/secret_store.rs` | 0 / 0 | 2 / 0 |
| `rust/crates/gbrain-store/src/seed/chronicle/tests.rs` | 0 / 0 | 0 / 1 |
| `rust/crates/gbrain-store/src/seed/decide/tests.rs` | 0 / 0 | 0 / 2 |
| `rust/crates/gbrain-store/src/seed/decode.rs` | 0 / 0 | 1 / 0 |
| `rust/crates/gbrain-store/src/seed/exact_numbers_tests.rs` | 0 / 0 | 0 / 1 |
| `rust/crates/gbrain-store/src/seed/follow/remove_core.rs` | 1 / 0 | 1 / 0 |
| `rust/crates/gbrain-store/src/seed/follow/remove_history.rs` | 1 / 0 | 0 / 0 |
| `rust/crates/gbrain-store/src/seed/follow/tests/owner_only.rs` | 0 / 0 | 7 / 0 |
| `rust/crates/gbrain-store/src/seed/follow/tests.rs` | 0 / 0 | 0 / 1 |
| `rust/crates/gbrain-store/src/seed/follow.rs` | 2 / 0 | 1 / 0 |
| `rust/crates/gbrain-store/src/seed/format_5.rs` | 1 / 0 | 1 / 0 |
| `rust/crates/gbrain-store/src/seed/format_tests.rs` | 0 / 0 | 0 / 7 |
| `rust/crates/gbrain-store/src/seed/history/tests.rs` | 0 / 0 | 0 / 16 |
| `rust/crates/gbrain-store/src/seed/kept_class_tests.rs` | 0 / 0 | 0 / 4 |
| `rust/crates/gbrain-store/src/seed/number_text_tests.rs` | 0 / 1 | 0 / 0 |
| `rust/crates/gbrain-store/src/seed/privacy/tests.rs` | 0 / 2 | 0 / 18 |
| `rust/crates/gbrain-store/src/seed/state/tests.rs` | 0 / 0 | 0 / 1 |
| `rust/crates/gbrain-store/src/seed/v0_60_766_tests.rs` | 0 / 0 | 0 / 7 |
| `rust/crates/gbrain-store/src/seed/wake/tests.rs` | 0 / 0 | 0 / 4 |
| `rust/crates/gbrain-store/src/session_state.rs` | 6 / 0 | 1 / 1 |
| `rust/crates/gbrain-store/src/shared_skill_catalog.rs` | 9 / 0 | 1 / 0 |
| `rust/crates/gbrain-store/src/shared_skill_members.rs` | 5 / 0 | 3 / 1 |
| `rust/crates/gbrain-store/src/shared_skill_publication.rs` | 6 / 0 | 1 / 0 |
| `rust/crates/gbrain-store/src/snapshot/tests.rs` | 0 / 0 | 0 / 4 |
| `rust/crates/gbrain-store/src/source_cr_mode.rs` | 0 / 0 | 1 / 0 |
| `rust/crates/gbrain-store/src/sources/archive.rs` | 1 / 0 | 2 / 0 |
| `rust/crates/gbrain-store/src/sources/owner_only_hold_tests.rs` | 0 / 1 | 0 / 2 |
| `rust/crates/gbrain-store/src/sources.rs` | 6 / 0 | 2 / 1 |
| `rust/crates/gbrain-store/src/stats.rs` | 3 / 0 | 3 / 0 |
| `rust/crates/gbrain-store/src/swap_fence/tests.rs` | 0 / 0 | 0 / 2 |
| `rust/crates/gbrain-store/src/takes/fence_projection.rs` | 0 / 0 | 2 / 0 |
| `rust/crates/gbrain-store/src/takes/grades.rs` | 0 / 0 | 4 / 0 |
| `rust/crates/gbrain-store/src/takes/horizons.rs` | 0 / 0 | 1 / 0 |
| `rust/crates/gbrain-store/src/takes/nudges.rs` | 0 / 0 | 1 / 0 |
| `rust/crates/gbrain-store/src/takes/prepare.rs` | 0 / 0 | 0 / 4 |
| `rust/crates/gbrain-store/src/takes/proposals.rs` | 2 / 1 | 2 / 2 |
| `rust/crates/gbrain-store/src/takes.rs` | 20 / 0 | 3 / 7 |
| `rust/crates/gbrain-store/src/telemetry.rs` | 3 / 0 | 3 / 2 |
| `rust/crates/gbrain-store/src/timeline/held.rs` | 0 / 0 | 1 / 0 |
| `rust/crates/gbrain-store/src/timeline/tier.rs` | 0 / 2 | 0 / 0 |
| `rust/crates/gbrain-store/src/timeline.rs` | 1 / 0 | 2 / 7 |
| `rust/crates/gbrain-store/src/timeline_queries/event_rows.rs` | 0 / 0 | 0 / 1 |
| `rust/crates/gbrain-store/src/timeline_queries/site_reads.rs` | 0 / 0 | 2 / 0 |
| `rust/crates/gbrain-store/src/timeline_queries/twin_move.rs` | 0 / 0 | 1 / 0 |
| `rust/crates/gbrain-store/src/timeline_queries.rs` | 7 / 0 | 2 / 0 |
| `rust/crates/gbrain-store/src/transactions.rs` | 0 / 0 | 0 / 1 |
| `rust/crates/gbrain-store/src/trust/allow_rules.rs` | 0 / 0 | 1 / 0 |
| `rust/crates/gbrain-store/src/trust/belief_coverage.rs` | 2 / 1 | 3 / 2 |
| `rust/crates/gbrain-store/src/trust/belief_events.rs` | 4 / 1 | 3 / 2 |
| `rust/crates/gbrain-store/src/trust/belief_history.rs` | 1 / 4 | 1 / 3 |
| `rust/crates/gbrain-store/src/trust/belief_lifetimes.rs` | 0 / 0 | 0 / 2 |
| `rust/crates/gbrain-store/src/trust/belief_purge.rs` | 1 / 0 | 1 / 1 |
| `rust/crates/gbrain-store/src/trust/belief_purge_ledger.rs` | 1 / 0 | 3 / 1 |
| `rust/crates/gbrain-store/src/trust/belief_state.rs` | 7 / 0 | 0 / 1 |
| `rust/crates/gbrain-store/src/trust/derivation.rs` | 4 / 0 | 1 / 0 |
| `rust/crates/gbrain-store/src/trust/held_rows.rs` | 0 / 0 | 1 / 0 |
| `rust/crates/gbrain-store/src/trust/proposals.rs` | 7 / 2 | 1 / 0 |
| `rust/crates/gbrain-store/src/trust/row_tier.rs` | 2 / 0 | 1 / 0 |
| `rust/crates/gbrain-store/src/trust/row_trust.rs` | 2 / 1 | 0 / 0 |
| `rust/crates/gbrain-store/src/trust/scan_state.rs` | 0 / 0 | 1 / 0 |
| `rust/crates/gbrain-store/src/trust/stamp.rs` | 5 / 0 | 0 / 0 |
| `rust/crates/gbrain-store/src/trust/tier_reads.rs` | 1 / 0 | 1 / 0 |
| `rust/crates/gbrain-store/src/trust/valid_time.rs` | 1 / 0 | 1 / 0 |
| `rust/crates/gbrain-store/src/trust/withdrawals.rs` | 0 / 0 | 4 / 0 |
| `rust/crates/gbrain-store/src/trust/write_gate.rs` | 5 / 1 | 2 / 0 |
| `rust/crates/gbrain-store/src/vectors.rs` | 3 / 4 | 1 / 16 |
| `rust/crates/gbrain-store/src/volunteer_events.rs` | 0 / 0 | 1 / 0 |
| `rust/crates/gbrain-store/src/wanted_links.rs` | 0 / 1 | 3 / 4 |
| `rust/crates/gbrain-store/src/write_attribution.rs` | 3 / 0 | 2 / 5 |
| `rust/crates/gbrain-store/src/write_guards.rs` | 1 / 0 | 0 / 1 |
| `rust/crates/gbrain-store/src/write_misc.rs` | 1 / 0 | 0 / 0 |
| `rust/crates/gbrain-store/src/write_receipt.rs` | 1 / 0 | 0 / 0 |
| `rust/crates/gbrain-store/src/write_scope/tests.rs` | 0 / 1 | 0 / 3 |
| `rust/crates/gbrain-store/src/write_scope.rs` | 13 / 0 | 3 / 0 |
| `rust/crates/gbrain-store/src/write_trust.rs` | 0 / 0 | 2 / 0 |
| `rust/crates/gbrain-napi/src/boundary_props.rs` | 7 / 0 | 3 / 0 |
| `rust/crates/gbrain-napi/src/families/access_members.rs` | 2 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/access_read_log.rs` | 4 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/access_rules.rs` | 8 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/alias_fanout_reads.rs` | 5 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/aliases.rs` | 8 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/belief_ledger.rs` | 14 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/belief_purge.rs` | 3 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/belief_purge_ledger.rs` | 7 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/brief_reads.rs` | 18 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/calibration_profiles.rs` | 3 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/chronicle_events.rs` | 11 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/chronicle_executor.rs` | 3 / 0 | 0 / 2 |
| `rust/crates/gbrain-napi/src/families/chronicle_ledger.rs` | 2 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/chronicle_reads.rs` | 1 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/chronicle_state.rs` | 2 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/chunk_queries.rs` | 23 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/chunks.rs` | 4 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/cli_entities.rs` | 22 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/cli_reads_admin.rs` | 1 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/cli_reads_doctor_brain.rs` | 1 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/cli_reads_doctor_checkpoints.rs` | 2 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/cli_reads_doctor_drift.rs` | 2 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/cli_reads_doctor_facts_trust.rs` | 4 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/cli_reads_doctor_fence.rs` | 10 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/cli_reads_doctor_search.rs` | 2 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/cli_reads_doctor_terminal.rs` | 2 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/cli_reads_export.rs` | 4 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/cli_reads_import.rs` | 4 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/cli_reads_ops.rs` | 8 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/cli_reads_search_pages.rs` | 4 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/cli_reads_sweep.rs` | 4 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/cli_sources.rs` | 5 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/code_edges.rs` | 9 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/concept_rebuild.rs` | 13 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/config.rs` | 1 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/connector_orphans.rs` | 3 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/contradictions.rs` | 3 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/decide_proposals.rs` | 8 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/decide_store.rs` | 4 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/derivation_trust.rs` | 3 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/dream.rs` | 1 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/dream_config.rs` | 4 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/dream_cycle.rs` | 8 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/edge_proposals.rs` | 3 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/embed_stale_work.rs` | 6 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/embedding_catalog.rs` | 6 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/embedding_install.rs` | 5 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/embeddings.rs` | 15 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/entity_identities.rs` | 8 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/eval_capture.rs` | 3 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/eval_harness_reads.rs` | 6 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/extract_bookkeeping.rs` | 1 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/extraction.rs` | 9 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/fact_relink.rs` | 5 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/fact_relink_writes.rs` | 3 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/facts.rs` | 18 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/facts_captured.rs` | 6 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/facts_conversation.rs` | 32 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/facts_cycle.rs` | 15 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/facts_cycle_fence.rs` | 9 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/facts_doctor.rs` | 7 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/facts_forget.rs` | 3 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/facts_held.rs` | 13 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/facts_holding_purges.rs` | 1 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/facts_labels.rs` | 3 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/facts_loops.rs` | 2 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/facts_phantom.rs` | 9 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/facts_provenance.rs` | 1 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/facts_purge.rs` | 20 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/facts_purge_journal.rs` | 2 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/facts_purge_receipt.rs` | 7 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/facts_purge_tx.rs` | 11 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/facts_quoted.rs` | 1 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/facts_recall.rs` | 8 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/facts_remember.rs` | 15 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/facts_repair.rs` | 19 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/facts_rest.rs` | 5 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/facts_session_takes.rs` | 6 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/facts_text_repair.rs` | 10 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/facts_trust.rs` | 8 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/facts_trust_owner.rs` | 2 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/facts_trust_reads.rs` | 3 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/facts_write_path.rs` | 12 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/fence_projection.rs` | 1 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/field_usage.rs` | 1 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/file_claims.rs` | 1 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/files_ops.rs` | 8 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/generations.rs` | 22 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/git_durability.rs` | 2 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/git_effects.rs` | 2 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/graph.rs` | 4 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/group_publish_store.rs` | 2 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/guest_marks.rs` | 3 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/import_members.rs` | 5 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/jobs/access_tokens.rs` | 1 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/jobs/checks.rs` | 6 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/jobs/credential_binding.rs` | 2 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/jobs/credentials.rs` | 6 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/jobs/grants.rs` | 4 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/jobs/health.rs` | 2 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/jobs/insight.rs` | 1 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/jobs/ops.rs` | 9 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/jobs/pinned_questions.rs` | 2 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/jobs/revocation.rs` | 1 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/jobs/spend.rs` | 5 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/jobs/spend_log.rs` | 6 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/jobs/status.rs` | 3 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/jobs/subagent.rs` | 6 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/jobs/wake.rs` | 7 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/jobs.rs` | 15 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/journal.rs` | 66 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/keyword.rs` | 10 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/label_door.rs` | 1 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/link_queries.rs` | 34 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/link_temporal.rs` | 25 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/links.rs` | 6 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/list_reads.rs` | 11 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/managed_sync_store.rs` | 2 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/manual_links.rs` | 2 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/memory_mutation_reads.rs` | 7 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/mention_state.rs` | 7 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/moved_page_reads.rs` | 1 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/notifier.rs` | 11 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/ontology.rs` | 5 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/ontology_repair.rs` | 5 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/op_checkpoint.rs` | 19 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/page_body.rs` | 40 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/page_embedding_budget.rs` | 8 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/page_extraction_state.rs` | 6 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/page_mutation_reads.rs` | 2 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/page_ops.rs` | 26 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/page_purge_holds.rs` | 1 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/page_purge_journal.rs` | 2 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/page_purge_sweep.rs` | 1 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/page_visibility.rs` | 5 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/pages.rs` | 17 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/part7_repair33.rs` | 2 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/people_promotions.rs` | 6 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/persistence_upkeep.rs` | 1 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/publication_journal.rs` | 2 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/purge_effects.rs` | 3 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/purge_plan.rs` | 18 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/raw_files.rs` | 5 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/reflex_reads.rs` | 6 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/refresh_store.rs` | 2 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/remote_links.rs` | 3 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/repair_applies.rs` | 14 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/repair_page_reads.rs` | 4 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/restore.rs` | 2 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/retrieval_feedback.rs` | 2 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/salience.rs` | 4 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/schema_detect.rs` | 5 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/search.rs` | 1 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/secret_store.rs` | 9 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/seed.rs` | 9 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/session_state.rs` | 2 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/shared_skill_members.rs` | 9 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/shared_skill_publication.rs` | 6 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/snapshot.rs` | 2 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/sources.rs` | 5 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/stats.rs` | 7 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/sync_run_reads.rs` | 4 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/synopsis_tier.rs` | 1 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/tags.rs` | 8 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/tail_reads.rs` | 3 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/takes/proposals.rs` | 6 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/takes/reads.rs` | 24 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/takes.rs` | 13 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/telemetry.rs` | 11 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/timeline.rs` | 4 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/timeline_queries.rs` | 20 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/topology_store.rs` | 2 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/transactions.rs` | 1 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/trust.rs` | 8 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/trust_fence.rs` | 9 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/trust_proposals.rs` | 7 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/trust_scan.rs` | 2 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/trust_tier_reads.rs` | 14 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/twin_merge.rs` | 2 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/vectors.rs` | 2 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/versions.rs` | 13 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/visibility_scans.rs` | 14 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/volunteer_events.rs` | 2 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/wanted_links.rs` | 4 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/withdrawal_commit.rs` | 4 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/withdrawal_discovery.rs` | 1 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/withdrawal_fence.rs` | 1 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/worktrees.rs` | 5 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/write_attribution.rs` | 6 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/write_guards.rs` | 10 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/write_trust.rs` | 3 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/families/writer_release.rs` | 2 / 0 | 0 / 0 |
| `rust/crates/gbrain-napi/src/store_binding.rs` | 3 / 0 | 2 / 0 |

## Exact sites
Each declaration or decoder-call site has a coverage annotation. Function arguments with multi-line types are represented at the starting parameter line. Coverage is a scoped inventory label, not full call-graph proof.

### `rust/crates/gbrain-store/src/access_flag.rs`
- L74 [production] `from_slice` in `record_names_readers` — `serde_json::from_slice::<FrontmatterKeys>(value).map_or(true, |r| {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L291 [cfg(test)] `from_value` in `put_open_page` — `let input: PageInput = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L295 [cfg(test)] `from_value` in `put_open_page` — `let opts: PutPageOptions = serde_json::from_value(json!({"sourceId": "default"})).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L305 [cfg(test)] `from_slice` in `name_readers_raw` — `let mut record: Value = serde_json::from_slice(&tx.get(&key)?.unwrap())?;`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L536 [cfg(test)] `from_slice` in `with_concurrent_writes_a_reader_page_put_that_reruns_after_a_conflict_sets_the_flag` — `let mut record: Value = serde_json::from_slice(&tx.get(&key)?.unwrap())?;`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/access_key_split.rs`
- L36 [production] `serde_value_function_argument` in `has_exactly` — `object: &serde_json::Map<String, Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L74 [production] `from_slice` in `classify` — `let json: Value = serde_json::from_slice(value).map_err(|_| refuse("not JSON"))?;`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L159 [cfg(test)] `from_value` in `member` — `.insert_access_member(&serde_json::from_value(json!({ "id": id })).unwrap())`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L284 [cfg(test)] `from_slice` in `a_new_brain_keeps_its_token_secret_off_the_member_link_prefix` — `serde_json::from_slice::<Value>(&secret_record.1).unwrap(),`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/access_member_links.rs`
- L172 [production] `from_slice` in `list_access_member_links` — `match serde_json::from_slice::<LinkRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/access_members.rs`
- L197 [production] `from_slice` in `each_member` — `match serde_json::from_slice::<MemberRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/access_migrations.rs`
- L24 [production] `serde_value_struct_field` in `MigrationRecord` — `receipts: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L37 [production] `serde_value_struct_field` in `AccessMigrationRow` — `pub receipts: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L163 [production] `serde_value_function_argument` in `record_access_migration_phase` — `receipts: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L55 [production] `from_slice` in `all_migrations` — `&mut |_, value| match serde_json::from_slice(value) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L86 [production] `from_slice` in `read_unfinished_access_migration` — `&mut |_, value| match serde_json::from_slice::<MigrationRecord>(value) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L320 [cfg(test)] `from_value` in `an_id_one_source_used_is_refused_for_another` — `.upsert_source(&serde_json::from_value(json!({ "id": "work" })).unwrap())`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/access_policy.rs`
- L103 [production] `serde_value_struct_field` in `AccessRevisionRow` — `pub rules: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L121 [production] `serde_value_struct_field` in `AccessCoverageRow` — `pub detail: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L138 [production] `serde_value_struct_field` in `AccessRevisionInsert` — `pub rules: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L830 [production] `serde_value_function_argument` in `replace_access_invalid_coverage` — `detail: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L202 [production] `from_slice` in `page_record_id` — `serde_json::from_slice::<PageIdentity>(value)`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L213 [production] `from_slice` in `stamp_page_put` — `let Ok(page) = serde_json::from_slice::<PageIdentity>(value) else {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/access_read_log.rs`
- L130 [production] `from_slice` in `read_rows` — `.map(|v| serde_json::from_slice(v).map_err(StoreError::from))`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/access_rules.rs`
- L108 [production] `serde_value_struct_field` in `PendingCoverageRecord` — `/// `detail`: why an invalid prefix is invalid. #[serde(default)] pub detail: Option<serde_json::Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L123 [production] `serde_value_struct_field` in `PolicyRevisionRecord` — `#[serde(default)] pub rules: Option<serde_json::Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L231 [production] `from_slice` in `each` — `&mut |_, value| match serde_json::from_slice(value) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L478 [production] `from_slice` in `list_applied_policy_revisions` — `&mut |_, value| match serde_json::from_slice::<PolicyRevisionRecord>(value) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/alias_fanout_reads.rs`
- L118 [production] `from_slice` in `row_value` — `serde_json::from_slice(value).map_err(|_| corrupt(member, "holds a value"))`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/aliases/orphans.rs`
- L53 [production] `from_slice` in `target_counts` — `match serde_json::from_slice::<SlugAliasRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/aliases.rs`
- L502 [production] `from_slice` in `alias_row_targets` — `match serde_json::from_slice::<SlugAliasRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L896 [production] `from_slice` in `source_derived_alias_rows` — `match serde_json::from_slice::<DerivedAliasValue>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L926 [production] `from_slice` in `all_alias_rows` — `serde_json::from_slice::<DerivedAliasValue>(v)`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L1504 [production] `from_slice` in `probe_page_aliases` — `serde_json::from_slice::<DerivedAliasValue>(v).map(|d| d.alias_text)`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L1565 [cfg(test)] `from_value` in `a_source_delete_removes_every_record_of_that_source_only` — `serde_json::from_value(json!({ "id": id, "name": id, "config": {} })).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L1576 [cfg(test)] `from_value` in `a_source_delete_removes_every_record_of_that_source_only` — `serde_json::from_value(json!({ "sourceId": source })).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L1748 [cfg(test)] `from_value` in `a_private_title_shadows_a_derived_alias_only_without_the_policy` — `let input: PageInput = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L1772 [cfg(test)] `from_value` in `a_private_title_shadows_a_derived_alias_only_without_the_policy` — `let scope: AliasScope = serde_json::from_value(scope).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/budget_ledger.rs`
- L159 [production] `from_slice` in `reservations` — `serde_json::from_slice::<ReservationRow>(v),`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/chat_usage.rs`
- L99 [production] `from_slice` in `read_rows` — `.map(|v| serde_json::from_slice(v).map_err(StoreError::from))`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L243 [cfg(test)] `from_value` in `row` — `serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/chronicle_ledger/executor.rs`
- L217 [production] `serde_value_function_argument` in `frontmatter_text` — `fm: &Map<String, Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L934 [production] `from_slice` in `event_entries` — `&mut |_, v| match serde_json::from_slice::<TimelineRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/chronicle_ledger.rs`
- L211 [production] `from_slice` in `decode` — `serde_json::from_slice(v).map_err(|e| StoreError::invalid(format!("unreadable {what}: {e}")))`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/chronicle_reads.rs`
- L172 [cfg(test)] `serde_value_function_argument` in `batch` — `extra: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L187 [cfg(test)] `serde_value_function_argument` in `slugs` — `rows: &[Value]`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L249 [cfg(test)] `serde_value_function_argument` in `counted` — `extra: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L180 [cfg(test)] `from_value` in `batch` — `let q: ChronicleBackfillBatchQuery = serde_json::from_value(q).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L257 [cfg(test)] `from_value` in `counted` — `let q: ChronicleBackfillBatchQuery = serde_json::from_value(q).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L310 [cfg(test)] `from_value` in `done_is_an_extracted_row_or_an_open_backfill_with_attempts_left` — `let w: crate::chronicle_ledger::ChronicleRowInput = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/chronicle_state.rs`
- L154 [production] `from_slice` in `decode` — `serde_json::from_slice(v).map_err(|e| StoreError::invalid(format!("unreadable {what}: {e}")))`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L411 [cfg(test)] `from_value` in `input` — `serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L565 [cfg(test)] `from_value` in `the_daily_count_reads_the_reservations_of_the_last_day` — `let k: ChronicleJudgeKey = serde_json::from_value(`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L628 [cfg(test)] `from_slice` in `an_upsert_that_wins_keeps_the_events_and_judge_columns_and_clears_the_campaign_stamp` — `let row: Value = serde_json::from_slice(&raw(&store, id, "h1").unwrap()).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/chunk_queries/segment_regions.rs`
- L143 [cfg(test)] `from_value` in `segment_regions_derive_the_page_from_each_chunk_id` — `let missing: SegmentHit = serde_json::from_value(json!({ "chunkId": chunk_id })).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/chunk_queries/site_reads.rs`
- L790 [cfg(test)] `from_value` in `code` — `&serde_json::from_value::<ReadScope>(json!({ "includeUnsealed": true })).unwrap(),`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L811 [cfg(test)] `from_value` in `has_unsealed_pages_reads_the_fence_under_the_type_and_slug_prefix_filters` — `.has_unsealed_pages(&serde_json::from_value::<UnsealedPagesInput>(value).unwrap())`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/chunk_queries/walk_reads.rs`
- L266 [cfg(test)] `from_value` in `code` — `&serde_json::from_value::<ReadScope>(json!({ "includeUnsealed": true })).unwrap(),`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/chunk_queries.rs`
- L436 [cfg(test)] `from_value` in `put` — `let input: PageInput = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/chunks.rs`
- L57 [production] `serde_value_struct_field` in `ChunkInput` — `#[serde(flatten)] pub rest: Map<String, Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L72 [production] `serde_value_struct_field` in `ChunkRecord` — `#[serde(default)] pub meta: Map<String, Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L309 [production] `from_slice` in `read_chunks` — `match serde_json::from_slice::<ChunkRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L1908 [cfg(test)] `from_value` in `records_without_a_segment_decode_and_inline_records_write_none` — `let record: ChunkRecord = serde_json::from_value(old).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L1917 [cfg(test)] `from_value` in `segment_input_reads_the_typescript_shape` — `let input: SegmentChunkInput = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L1986 [cfg(test)] `from_value` in `chunk` — `serde_json::from_value(serde_json::json!({ "chunk_index": index, "chunk_text": text }))`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L2171 [cfg(test)] `from_value` in `a_plain_write_marks_the_page_unsafe_unless_it_repeats_the_stored_chunks` — `let same = || -> ChunkInput { serde_json::from_value(base()).unwrap() };`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L2178 [cfg(test)] `from_value` in `a_plain_write_marks_the_page_unsafe_unless_it_repeats_the_stored_chunks` — `serde_json::from_value(value).unwrap()`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/cli_reads/brief_reads.rs`
- L39 [production] `serde_value_struct_field` in `BriefMeetingPageRow` — `pub attendees: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L59 [production] `serde_value_struct_field` in `BriefWorldFactRow` — `pub write_origin: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L69 [production] `serde_value_struct_field` in `BriefEditPageRow` — `pub write_origin: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L302 [production] `from_slice` in `read_brief_timeline_entry` — `match serde_json::from_slice::<TimelineRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L366 [production] `from_slice` in `read_brief_page_versions` — `match serde_json::from_slice::<VersionRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/cli_reads/doctor_acc.rs`
- L68 [production] `from_slice` in `has_mcp_log_rows_past_window` — `&mut |_, v| match serde_json::from_slice::<LogRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/cli_reads/doctor_checkpoints.rs`
- L31 [production] `serde_value_struct_field` in `LastKnownRow` — `pub value: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L71 [production] `from_slice` in `read_doctor_last_known` — `match serde_json::from_slice::<HousekeepingRow>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L93 [production] `from_slice` in `read_latest_connector_receipt` — `&mut |_, v| match serde_json::from_slice::<IngestRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L118 [production] `from_slice` in `list_facts_absorb_failure_groups` — `match serde_json::from_slice::<IngestRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/cli_reads/doctor_derived.rs`
- L87 [production] `from_slice` in `pages_with_own_rows` — `match serde_json::from_slice::<TimelineRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/cli_reads/doctor_derived_health.rs`
- L114 [production] `serde_value_function_argument` in `nested_text` — `frontmatter: &Map<String, Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L48 [production] `from_slice` in `reused_managed` — `match serde_json::from_slice::<HousekeepingRow>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/cli_reads/doctor_derived_ledgers.rs`
- L34 [production] `serde_value_function_argument` in `receipt_text` — `receipt: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-store/src/cli_reads/doctor_drift.rs`
- L133 [production] `from_slice` in `list_drift_version_rows` — `match serde_json::from_slice::<VersionRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/cli_reads/doctor_facts_trust.rs`
- L56 [production] `serde_value_struct_field` in `TrustedRow` — `origin: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L158 [production] `serde_value_function_argument` in `origin_is_relowerable_claim` — `origin: &Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L168 [production] `serde_value_function_argument` in `origin_is_explicitly_lowered` — `origin: &Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L86 [production] `from_slice` in `timeline_entries` — `match serde_json::from_slice::<TimelineRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/cli_reads/doctor_fence.rs`
- L77 [production] `serde_value_struct_field` in `ScanRecordWrite` — `pub record: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L90 [production] `serde_value_struct_field` in `CandidatePartWrite` — `pub finding: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L323 [production] `from_slice` in `list_fence_candidate_records` — `match serde_json::from_slice::<HousekeepingRow>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/cli_reads/doctor_search.rs`
- L44 [production] `serde_value_function_argument` in `long_content_with_headings` — `data: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-store/src/cli_reads/doctor_sources.rs`
- L22 [production] `serde_value_struct_field` in `DoctorSourceRow` — `pub config: Map<String, Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L111 [production] `from_slice` in `count_default_source_files` — `&mut |_, v| match serde_json::from_slice::<PageFile>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/cli_reads/doctor_tallies.rs`
- L56 [production] `from_slice` in `count_orphan_event_projections` — `match serde_json::from_slice::<TimelineRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/cli_reads/doctor_terminal.rs`
- L950 [cfg(test)] `serde_value_function_argument` in `request` — `extra: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L975 [cfg(test)] `serde_value_function_argument` in `connector` — `intent: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L959 [cfg(test)] `from_value` in `request` — `serde_json::from_value(base).unwrap()`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L983 [cfg(test)] `from_value` in `a_committed_connector_retry_supersedes_through_its_recorded_lineage` — `let rules: TerminalRules = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/cli_reads/entities.rs`
- L170 [production] `serde_value_struct_field` in `EntityCardRow` — `pub frontmatter: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L257 [production] `serde_value_struct_field` in `TextMentionPageRow` — `pub frontmatter: Map<String, Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L266 [production] `serde_value_struct_field` in `LabelPageRow` — `pub frontmatter: Map<String, Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L293 [production] `serde_value_struct_field` in `NameVariantCandidateRow` — `pub frontmatter: Map<String, Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L312 [production] `serde_value_struct_field` in `VariantPageRow` — `pub frontmatter: Map<String, Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-store/src/cli_reads/export.rs`
- L73 [production] `serde_value_struct_field` in `ExportPageRow` — `pub page: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L106 [production] `serde_value_struct_field` in `SegmentedPageHead` — `pub body_flags: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L135 [production] `serde_value_struct_field` in `BodyManifestMeta` — `pub entry_state: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L136 [production] `serde_value_struct_field` in `BodyManifestMeta` — `pub protected_regions: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L143 [production] `serde_value_struct_field` in `BodyManifestOutline` — `pub facts_slots: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L144 [production] `serde_value_struct_field` in `BodyManifestOutline` — `pub outline: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L148 [production] `serde_value_function_argument` in `array_len` — `value: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L676 [cfg(test)] `from_value` in `the_withdrawal_list_holds_purge_tombstones_too` — `let purge: crate::facts::purge_ledger::FactPurgeInsert = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/cli_reads/import.rs`
- L47 [production] `serde_value_struct_field` in `SourceRecordRow` — `pub config: Map<String, Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L56 [production] `serde_value_struct_field` in `SourceIncarnationRow` — `pub config: Map<String, Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L93 [production] `serde_value_struct_field` in `PageTrustRow` — `pub write_origin: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L116 [production] `serde_value_struct_field` in `RowTrustRow` — `pub write_origin: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L133 [production] `serde_value_struct_field` in `LinkPageMetadataRow` — `pub aliases: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L134 [production] `serde_value_struct_field` in `LinkPageMetadataRow` — `null when it has none. pub page_aliases: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L137 [production] `serde_value_struct_field` in `LinkPageMetadataRow` — `pub emails: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L142 [production] `serde_value_struct_field` in `LinkPageMetadataRow` — `pub tags: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L173 [production] `serde_value_function_argument` in `config_says_guest` — `config: &Map<String, Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L534 [cfg(test)] `serde_value_function_argument` in `config` — `v: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L370 [production] `from_slice` in `read_row_trust_rows` — `match serde_json::from_slice::<TimelineRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L489 [production] `from_slice` in `list_stored_timeline_rows` — `match serde_json::from_slice::<TimelineRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/cli_reads/mention_reads.rs`
- L56 [production] `serde_value_struct_field` in `PageNameTextRow` — `pub frontmatter: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-store/src/cli_reads/pg_jsonb.rs`
- L221 [production] `from_str` in `string` — `serde_json::from_str(self.text.get(start..self.at)?).ok()`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/cli_reads/pg_text.rs`
- L71 [production] `serde_value_function_argument` in `jsonb_text` — `value: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L76 [production] `serde_value_function_argument` in `jsonb_map_text` — `map: &Map<String, Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L87 [production] `serde_value_function_argument` in `jsonb_value` — `value: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L93 [production] `serde_value_function_argument` in `fm_text` — `frontmatter: &Map<String, Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L102 [production] `serde_value_function_argument` in `fm_value` — `frontmatter: &Map<String, Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-store/src/cli_reads/precedence.rs`
- L32 [production] `serde_value_function_argument` in `config_text` — `config: &serde_json::Map<String, Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-store/src/cli_reads/reads.rs`
- L372 [production] `serde_value_struct_field` in `ExactIdentityRow` — `pub email: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L373 [production] `serde_value_struct_field` in `ExactIdentityRow` — `pub emails: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L374 [production] `serde_value_struct_field` in `ExactIdentityRow` — `pub phone: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L375 [production] `serde_value_struct_field` in `ExactIdentityRow` — `pub phones: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L376 [production] `serde_value_struct_field` in `ExactIdentityRow` — `pub aliases: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L377 [production] `serde_value_struct_field` in `ExactIdentityRow` — `/// With `includeCopyMeta` only: `frontmatter->'canonical_page'`. #[serde(skip_serializing_if = "Option::is_none")] pub canonical_page: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L380 [production] `serde_value_struct_field` in `ExactIdentityRow` — `/// With `includeCopyMeta` only: `frontmatter->'redirect_to'`. #[serde(skip_serializing_if = "Option::is_none")] pub redirect_to: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L385 [production] `serde_value_struct_field` in `ExactIdentityRow` — `so the array holds at most one link and the /// aggregate's unspecified order cannot show. #[serde(skip_serializing_if = "Option::is_none")] pub identity_links: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L393 [production] `serde_value_function_argument` in `holds_phone` — `frontmatter: &Map<String, Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L414 [production] `serde_value_function_argument` in `holds_email` — `frontmatter: &Map<String, Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L463 [production] `serde_value_function_argument` in `retired` — `fm: &Map<String, Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L486 [production] `serde_value_function_argument` in `redirect_target` — `fm: &Map<String, Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L508 [production] `serde_value_function_argument` in `fold_reason` — `fm: &Map<String, Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L1033 [cfg(test)] `serde_value_function_argument` in `fm` — `v: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-store/src/cli_reads/reflex_reads.rs`
- L56 [production] `serde_value_struct_field` in `ReflexPageRow` — `pub frontmatter: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-store/src/cli_reads/search_reads_pages.rs`
- L30 [production] `serde_value_struct_field` in `GeneratedPageRow` — `pub frontmatter: Map<String, Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L97 [production] `serde_value_function_argument` in `says_dream_generated` — `frontmatter: &Map<String, Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L271 [cfg(test)] `serde_value_function_argument` in `fm` — `v: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L140 [production] `from_slice` in `slugs_ending_in` — `match serde_json::from_slice::<PageSlugLiveness>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/cli_reads/sources.rs`
- L30 [production] `serde_value_struct_field` in `PlainSyncSourceRow` — `pub config: Map<String, Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L48 [production] `serde_value_struct_field` in `SourceRoutingRow` — `pub config: Map<String, Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L180 [production] `serde_value_struct_field` in `PageSizeRow` — `pub frontmatter: Map<String, Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L191 [production] `serde_value_struct_field` in `PageOrigin` — `#[serde(default)] frontmatter: crate::jsonb_exact::Exact<Map<String, Value>>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L547 [production] `serde_value_function_argument` in `insert_source` — `config: &Map<String, Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L81 [production] `from_slice` in `scan_live_pages` — `&mut |_, v| match serde_json::from_slice::<PageLiveness>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L108 [production] `from_slice` in `any_visible_page` — `let page = match serde_json::from_slice::<PageRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L213 [production] `from_slice` in `scan_live_origins` — `&mut |_, v| match serde_json::from_slice::<PageOrigin>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L252 [production] `from_slice` in `read_page_size_rows` — `&mut |_, v| match serde_json::from_slice::<PageRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L475 [production] `from_slice` in `count_source_pages` — `&mut |_, v| match serde_json::from_slice::<PageLiveness>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/code_edges/traversal_cache.rs`
- L57 [production] `serde_value_struct_field` in `CacheRecord` — `#[serde(deserialize_with = "crate::jsonb::de_value")] pub response_json: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L116 [production] `serde_value_struct_field` in `CachePutInput` — `pub response_json: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-store/src/code_edges.rs`
- L113 [production] `serde_value_struct_field` in `EdgeRecord` — `pub edge_metadata: crate::jsonb_exact::Exact<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L378 [production] `serde_value_struct_field` in `ChunkLite` — `#[serde(default)] meta: Map<String, Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L496 [production] `serde_value_struct_field` in `CodeEdgeInput` — `pub from_chunk_id: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L497 [production] `serde_value_struct_field` in `CodeEdgeInput` — `pub to_chunk_id: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L501 [production] `serde_value_struct_field` in `CodeEdgeInput` — `pub edge_metadata: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L511 [production] `serde_value_struct_field` in `EdgeLookup` — `/// `opts.chunkId`: read by chunk identity instead of by name. pub chunk_id: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L526 [production] `serde_value_struct_field` in `ChunkEdgesOptions` — `pub chunk_id: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L536 [production] `serde_value_function_argument` in `chunk_id` — `value: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L579 [production] `serde_value_function_argument` in `resolved_chunk_id` — `metadata: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L711 [production] `serde_value_function_argument` in `delete_code_edges_for_chunks` — `ids: &[Value]`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L730 [production] `serde_value_function_argument` in `clear_code_edges_leaving_chunks` — `ids: &[Value]`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L256 [production] `from_slice` in `table_rows` — `match serde_json::from_slice::<EdgeRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L390 [production] `from_slice` in `load` — `match serde_json::from_slice::<ChunkLite>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/concept_rebuild.rs`
- L374 [production] `serde_value_function_argument` in `row_text` — `row: &Map<String, Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L379 [production] `serde_value_function_argument` in `row_id` — `row: &Map<String, Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L508 [production] `serde_value_function_argument` in `carry_concept_incoming_links` — `incoming: &[Value]`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-store/src/contradictions.rs`
- L55 [production] `serde_value_struct_field` in `RunRecord` — `#[serde(deserialize_with = "crate::jsonb::de_value")] source_tier_breakdown: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L57 [production] `serde_value_struct_field` in `RunRecord` — `#[serde(deserialize_with = "crate::jsonb::de_value")] report_json: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L85 [production] `serde_value_struct_field` in `CacheRecord` — `#[serde(deserialize_with = "crate::jsonb::de_value")] verdict: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L107 [production] `serde_value_struct_field` in `ContradictionsRunInput` — `pub source_tier_breakdown: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L108 [production] `serde_value_struct_field` in `ContradictionsRunInput` — `pub report_json: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L120 [production] `serde_value_struct_field` in `ContradictionCacheInput` — `pub verdict: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L214 [production] `from_slice` in `read_records` — `&mut |k, v| match serde_json::from_slice(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/derivation_walks.rs`
- L17 [production] `from_value` in `the_lineage_walks_are_transitive_and_survive_a_cycle` — `let args: DerivationInputsArgs = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/dream.rs`
- L31 [production] `serde_value_struct_field` in `DreamRecord` — `#[serde(default, deserialize_with = "crate::jsonb::de_opt_value")] reasons: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L38 [production] `serde_value_struct_field` in `DreamRecord` — `#[serde(default, deserialize_with = "crate::jsonb::de_opt_value")] segments: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L40 [production] `serde_value_struct_field` in `DreamRecord` — `#[serde(default, deserialize_with = "crate::jsonb::de_opt_value")] entities: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L77 [production] `serde_value_struct_field` in `DreamVerdictInput` — `pub reasons: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L80 [production] `serde_value_struct_field` in `DreamVerdictInput` — `pub segments: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L81 [production] `serde_value_struct_field` in `DreamVerdictInput` — `pub entities: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L87 [production] `serde_value_function_argument` in `jsonb` — `value: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L93 [production] `serde_value_function_argument` in `jsonb_check` — `value: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L230 [production] `from_slice` in `sweep_dream_verdicts` — `match serde_json::from_slice::<DreamRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/dream_config.rs`
- L66 [production] `serde_value_function_argument` in `has_nul` — `v: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L74 [production] `from_str` in `has_nul` — `match serde_json::from_str::<Value>(text) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/dream_reads.rs`
- L36 [production] `serde_value_struct_field` in `DreamProvenanceStamp` — `pub frontmatter: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L56 [production] `serde_value_struct_field` in `LaterRequestsQuery` — `/// A number or the decimal text of one (`sequence > $4`, a bigint). pub sequence: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L70 [production] `serde_value_function_argument` in `fm_text` — `fm: &Map<String, Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L463 [cfg(test)] `serde_value_function_argument` in `page` — `frontmatter: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L464 [cfg(test)] `from_value` in `page` — `let input: PageInput = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L469 [cfg(test)] `from_value` in `page` — `serde_json::from_value(json!({ "sourceId": "default", "index": false })).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L523 [cfg(test)] `from_value` in `a_fact_of_a_folder_restricted_page_is_readers_sourced_like_one_of_a_page_naming_readers` — `serde_json::from_value(json!({ "sourceId": "default", "rows": rows })).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/edge_proposals.rs`
- L208 [production] `from_slice` in `decode_under` — `match serde_json::from_slice(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/embedding_install.rs`
- L39 [production] `serde_value_function_argument` in `model_label` — `meta: &Map<String, Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-store/src/embeddings/stale_work.rs`
- L490 [cfg(test)] `serde_value_function_argument` in `page` — `chunks: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L491 [cfg(test)] `from_value` in `page` — `let input: PageInput = serde_json::from_value(`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L499 [cfg(test)] `from_value` in `page` — `&serde_json::from_value::<PutPageOptions>(json!({ "index": false })).unwrap(),`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L509 [cfg(test)] `from_value` in `page` — `&serde_json::from_value::<Vec<ChunkInput>>(chunks).unwrap(),`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/engine_migration.rs`
- L50 [production] `serde_value_function_argument` in `table` — `rows: Vec<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L54 [production] `serde_value_function_argument` in `keys_of` — `row: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-store/src/entity_identities.rs`
- L189 [production] `from_slice` in `all_records` — `.map(|(id, v)| Ok((id, serde_json::from_slice(&v)?)))`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L516 [cfg(test)] `from_value` in `a_record_with_a_null_confidence_decodes_as_nan` — `let rec: IdentityRecord = serde_json::from_value(json!({ "entity_id": "g", "source_id": "default",`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L525 [cfg(test)] `from_value` in `a_record_with_a_null_confidence_decodes_as_nan` — `let rec: IdentityRecord = serde_json::from_value(json!({ "entity_id": "g", "source_id": "default",`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L531 [cfg(test)] `from_value` in `a_record_with_a_null_confidence_decodes_as_nan` — `serde_json::from_value::<IdentityRecord>(back)`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/eval_capture/calibration_profiles.rs`
- L77 [production] `serde_value_struct_field` in `ProfileRecord` — `pub domain_scorecards: crate::jsonb_exact::Exact<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L149 [production] `serde_value_struct_field` in `UnchangedSpec` — `pub total_resolved: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L164 [production] `serde_value_struct_field` in `ProfileInput` — `pub total_resolved: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L169 [production] `serde_value_struct_field` in `ProfileInput` — `pub domain_scorecards: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L172 [production] `serde_value_struct_field` in `ProfileInput` — `pub voice_gate_attempts: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L191 [production] `serde_value_function_argument` in `whole` — `value: &Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L570 [cfg(test)] `serde_value_function_argument` in `input` — `extra: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L271 [production] `from_slice` in `all_records` — `.map(|v| serde_json::from_slice(v).map_err(StoreError::from))`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L581 [cfg(test)] `from_value` in `input` — `serde_json::from_value(base).unwrap()`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L585 [cfg(test)] `from_value` in `add_source` — `let source: SourceInput = serde_json::from_value(json!({"id": id})).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/eval_capture/decide_proposals.rs`
- L307 [production] `serde_value_struct_field` in `DecideProposalInput` — `pub pair_index: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L308 [production] `serde_value_struct_field` in `DecideProposalInput` — `pub new_fact_id: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L309 [production] `serde_value_struct_field` in `DecideProposalInput` — `pub old_fact_id: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L162 [production] `serde_value_function_argument` in `whole` — `value: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L134 [production] `from_slice` in `read_all` — `.map(|v| serde_json::from_slice(v).map_err(StoreError::from))`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/eval_capture/decide_store/calibrations.rs`
- L104 [production] `serde_value_struct_field` in `DecideCalibrationInput` — `pub threshold: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L105 [production] `serde_value_struct_field` in `DecideCalibrationInput` — `pub min_keep: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L107 [production] `serde_value_struct_field` in `DecideCalibrationInput` — `pub metric_value: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L108 [production] `serde_value_struct_field` in `DecideCalibrationInput` — `pub ece: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L109 [production] `serde_value_struct_field` in `DecideCalibrationInput` — `pub retest_sd: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L110 [production] `serde_value_struct_field` in `DecideCalibrationInput` — `pub repack_sd: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L111 [production] `serde_value_struct_field` in `DecideCalibrationInput` — `pub n: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L125 [production] `serde_value_struct_field` in `DecideQualificationInput` — `pub action_precision_lb: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L151 [production] `from_slice` in `load` — `Some(bytes) => Ok(Some(serde_json::from_slice(&bytes)?)),`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L288 [production] `from_slice` in `list_decide_calibrations` — `match serde_json::from_slice::<CalibrationRecord>(bytes) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/eval_capture/decide_store/receipts.rs`
- L155 [production] `serde_value_struct_field` in `DecideReceiptInput` — `pub answer_value: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L157 [production] `serde_value_struct_field` in `DecideReceiptInput` — `pub confidence: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L158 [production] `serde_value_struct_field` in `DecideReceiptInput` — `pub threshold: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L165 [production] `serde_value_struct_field` in `DecideReceiptInput` — `pub latency_ms: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L166 [production] `serde_value_struct_field` in `DecideReceiptInput` — `pub input_tokens: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L169 [production] `serde_value_struct_field` in `DecideReceiptInput` — `pub min_keep: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L170 [production] `serde_value_struct_field` in `DecideReceiptInput` — `pub rank: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L171 [production] `serde_value_struct_field` in `DecideReceiptInput` — `pub k_used: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L114 [production] `serde_value_function_argument` in `real4` — `value: &Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L133 [production] `serde_value_function_argument` in `opt_int4` — `value: &Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L299 [production] `from_slice` in `receipts_since` — `out.push(serde_json::from_slice(&bytes)?);`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L632 [production] `from_slice` in `remove_receipt` — `let record: ReceiptRecord = serde_json::from_slice(&bytes)?;`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/eval_capture/decide_store.rs`
- L238 [production] `serde_value_struct_field` in `DecideSpendInput` — `pub input_tokens: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L239 [production] `serde_value_struct_field` in `DecideSpendInput` — `pub cost_usd: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L77 [production] `serde_value_function_argument` in `int4` — `value: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L101 [production] `serde_value_function_argument` in `float8` — `value: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L69 [production] `from_slice` in `load_state` — `Some(bytes) => Ok(Some(serde_json::from_slice(&bytes)?)),`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L303 [production] `from_slice` in `spend_rows_since` — `out.push(serde_json::from_slice(&bytes)?);`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L428 [production] `from_slice` in `remove_spend` — `let record: SpendRecord = serde_json::from_slice(&bytes)?;`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/eval_capture.rs`
- L167 [production] `serde_value_struct_field` in `EvalCandidateInput` — `pub retrieved_chunk_ids: Option<Vec<Value>>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L174 [production] `serde_value_struct_field` in `EvalCandidateInput` — `pub latency_ms: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L176 [production] `serde_value_struct_field` in `EvalCandidateInput` — `pub job_id: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L177 [production] `serde_value_struct_field` in `EvalCandidateInput` — `pub subagent_id: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L217 [production] `serde_value_function_argument` in `int4` — `value: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L256 [production] `from_slice` in `read_all` — `.map(|v| serde_json::from_slice(v).map_err(StoreError::from))`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L690 [cfg(test)] `from_value` in `put` — `serde_json::from_value(json!({"type": "note", "title": slug, "compiled_truth": "x"}))`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L692 [cfg(test)] `from_value` in `put` — `let opts: PutPageOptions = serde_json::from_value(json!({"sourceId": source})).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L697 [cfg(test)] `from_value` in `source` — `let input: SourceInput = serde_json::from_value(json!({"id": id, "name": id})).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L702 [cfg(test)] `from_value` in `log` — `let input: EvalCandidateInput = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L716 [cfg(test)] `from_value` in `slugs_of` — `serde_json::from_value(row["retrieved_slugs"].clone()).unwrap()`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L759 [cfg(test)] `from_value` in `keeps_a_facts_slug_while_the_fact_row_exists_in_scope` — `let input: EvalCandidateInput = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/eval_harness_catalog.rs`
- L488 [production] `serde_value_function_argument` in `fence_kept_completeness` — `value: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L489 [production] `serde_value_function_argument` in `fence_kept_completeness` — `record: &Map<String, Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L540 [production] `serde_value_function_argument` in `number_text` — `value: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L742 [production] `serde_value_function_argument` in `text_field` — `record: &'a Map<String, Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L746 [production] `serde_value_function_argument` in `id_field` — `record: &Map<String, Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L750 [production] `serde_value_function_argument` in `set` — `record: &Map<String, Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L591 [production] `from_slice` in `text_columns` — `}) = serde_json::from_slice(value)`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L597 [production] `from_slice` in `text_columns` — `let (mut out, record) = match serde_json::from_slice::<Value>(value) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L733 [production] `from_slice` in `page_heads` — `match serde_json::from_slice::<PageHead>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L1308 [production] `from_value` in `mapped_columns_are_fields_of_the_stored_records` — `serde_json::from_value(json!({"type": "note", "title": "t", "compiled_truth": "x"}))`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L1310 [production] `from_value` in `mapped_columns_are_fields_of_the_stored_records` — `let opts: crate::pages::PutPageOptions = serde_json::from_value(json!({})).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L1315 [production] `from_slice` in `mapped_columns_are_fields_of_the_stored_records` — `page = serde_json::from_slice::<Value>(v).ok();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L1338 [production] `from_value` in `a_scan_lowercases_the_way_postgres_does_for_a_word_final_capital_sigma` — `let page: crate::pages::PageInput = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L1343 [production] `from_value` in `a_scan_lowercases_the_way_postgres_does_for_a_word_final_capital_sigma` — `serde_json::from_value(json!({ "sourceId": "default", "index": false })).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/extract_bookkeeping.rs`
- L60 [production] `serde_value_struct_field` in `RollupDay` — `pub halt_reasons: Map<String, Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L221 [production] `from_slice` in `list_extract_rollup_days` — `&mut |_, v| match serde_json::from_slice::<RollupDay>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/extraction.rs`
- L204 [production] `serde_value_function_argument` in `has_reserved_key` — `frontmatter: &Map<String, Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L609 [cfg(test)] `from_value` in `a_source_delete_removes_the_records_of_that_source_only` — `serde_json::from_value(json!({ "id": "other", "name": "other", "config": {} }))`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L619 [cfg(test)] `from_value` in `a_source_delete_removes_the_records_of_that_source_only` — `serde_json::from_value(json!({ "sourceId": "other" })).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L624 [cfg(test)] `from_value` in `a_source_delete_removes_the_records_of_that_source_only` — `let refs: Vec<ExtractedRef> = serde_json::from_value(json!([`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/facts/contest_entity_scan_tests.rs`
- L30 [cfg(test)] `from_value` in `lexical_contest_reads_only_the_entitys_facts_and_answers_as_the_source_filter` — `&serde_json::from_value::<InsertFactsArgs>(`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/facts/conversation.rs`
- L109 [production] `serde_value_struct_field` in `WindowStamp` — `pub w: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L122 [production] `serde_value_struct_field` in `WindowMove` — `pub to: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L173 [production] `serde_value_function_argument` in `stored_window` — `w: &Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L625 [cfg(test)] `serde_value_function_argument` in `row` — `window: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L655 [cfg(test)] `from_value` in `insert` — `serde_json::from_value(out["ids"].clone()).unwrap()`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L740 [cfg(test)] `from_value` in `narrowing_sets_active_and_expired_extractor_copies_of_the_named_claims_private` — `let ids: Vec<u64> = serde_json::from_value(out["ids"].clone()).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/facts/conversation_reads.rs`
- L278 [production] `serde_value_struct_field` in `PageHead` — `#[serde(default)] frontmatter: Map<String, Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L440 [production] `serde_value_function_argument` in `entry_text` — `entry: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L1110 [cfg(test)] `serde_value_function_argument` in `fact` — `window: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L1161 [cfg(test)] `serde_value_function_argument` in `head` — `frontmatter: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L372 [production] `from_slice` in `source_pages` — `&mut |_, v| match serde_json::from_slice::<PageHead>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L410 [production] `from_slice` in `all_requests` — `match serde_json::from_slice::<RequestRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/facts/cycle.rs`
- L53 [production] `from_slice` in `scan_rows` — `match serde_json::from_slice::<FactRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L374 [production] `from_slice` in `FenceGroupRow` — `match serde_json::from_slice::<FenceGroupRow>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/facts/embed_backfill.rs`
- L807 [cfg(test)] `serde_value_function_argument` in `embedding_scan_after_withdrawals` — `row: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L395 [cfg(test)] `from_value` in `install_rechecks_source_and_config_and_counts_only_version_token_cas_wins` — `&serde_json::from_value::<InsertFactArgs>(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L473 [cfg(test)] `from_value` in `batch_returns_a_withdrawn_candidate_flagged_and_counts_it_toward_the_limit` — `&serde_json::from_value::<InsertFactArgs>(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L539 [cfg(test)] `from_value` in `a_full_batch_reads_no_fact_past_its_last_row` — `&serde_json::from_value::<InsertFactArgs>(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L613 [cfg(test)] `from_value` in `a_member_page_fact_is_withdrawn_only_by_its_own_page` — `&serde_json::from_value::<crate::facts::InsertFactsArgs>(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L663 [cfg(test)] `from_value` in `stale_embedding_token_rejects_an_aba_metadata_restore` — `let id = s.insert_fact(&serde_json::from_value::<InsertFactArgs>(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L741 [cfg(test)] `from_value` in `legacy_embedding_token_is_replaced_on_first_fact_write_and_cannot_win_an_aba_install` — `let id = s.insert_fact(&serde_json::from_value::<InsertFactArgs>(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L820 [cfg(test)] `from_value` in `embedding_scan_after_withdrawals` — `&serde_json::from_value::<crate::facts::InsertFactsArgs>(`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L950 [cfg(test)] `from_value` in `unbacked_facts_read_the_withdrawal_ledger_once_per_scan_not_once_per_fact` — `&serde_json::from_value::<crate::facts::InsertFactsArgs>(`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/facts/extractor_classify.rs`
- L67 [production] `from_slice` in `receipts` — `match serde_json::from_slice::<RequestRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/facts/fence.rs`
- L98 [production] `from_str` in `cells` — `serde_json::from_str::<Value>(incoming).map_err(|_| bad("not a JSON document"))?`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L109 [production] `from_value` in `cells` — `serde_json::from_value(item).map_err(|_| bad("a cell field has the wrong type"))?;`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/facts/fence_projection.rs`
- L133 [production] `from_str` in `records` — `serde_json::from_str::<Value>(text).map_err(|_| bad("not a JSON document"))?`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L143 [production] `from_value` in `records` — `serde_json::from_value(item).map_err(|_| bad("a record field has the wrong type"))`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L607 [cfg(test)] `from_value` in `insert` — `serde_json::from_value(out["ids"].clone()).unwrap()`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L714 [cfg(test)] `from_value` in `insert_undated` — `serde_json::from_value::<Vec<u64>>(out["ids"].clone()).unwrap()[0]`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/facts/generations.rs`
- L45 [production] `serde_value_struct_field` in `Retired` — `preimage: &'a Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L36 [production] `serde_value_function_argument` in `field` — `preimage: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L223 [cfg(test)] `serde_value_function_argument` in `retired` — `id_text: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L253 [cfg(test)] `from_value` in `a_retired_fact_id_reads_as_the_bigint_postgres_reads` — `let insert: InsertFactsArgs = serde_json::from_value(json!({ "sourceId": "default",`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L313 [cfg(test)] `from_value` in `the_newest_retirement_of_an_expired_fact_lists_unless_it_is_held` — `let insert: InsertFactsArgs = serde_json::from_value(json!({ "sourceId": "default",`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/facts/held_moves.rs`
- L94 [production] `serde_value_function_argument` in `edited_count` — `outcome: Option<&Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L285 [production] `from_slice` in `read_held_versions_edited` — `if let Ok(r) = serde_json::from_slice::<crate::journal::RequestRecord>(v)`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/facts/kept_rows.rs`
- L96 [cfg(test)] `from_value` in `page` — `serde_json::from_value(out["ids"].clone()).unwrap()`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/facts/key_split.rs`
- L44 [production] `serde_value_function_argument` in `has_fields` — `object: &serde_json::Map<String, Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L69 [production] `from_slice` in `classify` — `let json: Value = serde_json::from_slice(value).map_err(|_| refuse("not JSON"))?;`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/facts/loops/mutes.rs`
- L91 [production] `from_slice` in `scan` — `match serde_json::from_slice::<SuppressionRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L434 [cfg(test)] `from_value` in `owed` — `let input: OpenLoopUpsert = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/facts/loops.rs`
- L65 [production] `serde_value_struct_field` in `LoopRecord` — `pub(crate) evidence: crate::jsonb_exact::Exact<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L93 [production] `serde_value_struct_field` in `OpenLoopUpsert` — `pub evidence: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L484 [production] `from_slice` in `list_open_loops` — `match serde_json::from_slice::<LoopRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L544 [production] `from_slice` in `count_open_loops_by_counterparty_email` — `match serde_json::from_slice::<LoopRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L781 [production] `from_slice` in `all_rows` — `match serde_json::from_slice::<LoopRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L862 [cfg(test)] `from_value` in `input` — `serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/facts/ontology_repair.rs`
- L222 [production] `from_str` in `list_rekey_losers` — `&serde_json::from_str::<Vec<f64>>(text).map_err(|_| {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/facts/owner_only_once_tests.rs`
- L77 [cfg(test)] `from_value` in `seeded` — `serde_json::from_value(json!({ "id": "vault", "config": { "owner_only": true } })).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L80 [cfg(test)] `from_value` in `seeded` — `let input: crate::pages::PageInput = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L103 [cfg(test)] `from_value` in `seeded` — `serde_json::from_value(json!({ "rows": rows, "sourceId": source })).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/facts/page_purge_journal.rs`
- L24 [production] `serde_value_function_argument` in `has_key` — `value: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-store/src/facts/page_purge_reads.rs`
- L173 [production] `from_slice` in `list_queued_page_purges` — `match serde_json::from_slice::<RequestRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/facts/page_purges.rs`
- L104 [production] `from_slice` in `source_page_purges` — `match serde_json::from_slice::<PagePurgeRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L125 [production] `from_slice` in `named_tombstones` — `match serde_json::from_slice::<PagePurgeRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L194 [production] `from_slice` in `purge_rows` — `match serde_json::from_slice::<PagePurgeRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L513 [production] `from_slice` in `list_recent_purge_requests` — `match serde_json::from_slice::<PagePurgeRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L558 [cfg(test)] `from_value` in `open` — `let team: SourceInput = serde_json::from_value(json!({ "id": "team" })).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L564 [cfg(test)] `from_value` in `upsert` — `serde_json::from_value(json!({ "sourceId": source, "contentHashes": hashes,`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L648 [cfg(test)] `from_value` in `put_page_refuses_a_tombstoned_body_in_its_source_and_the_source_delete_clears_it` — `let input: PageInput = serde_json::from_value(`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L652 [cfg(test)] `from_value` in `put_page_refuses_a_tombstoned_body_in_its_source_and_the_source_delete_clears_it` — `let team: PutPageOptions = serde_json::from_value(json!({ "sourceId": "team" })).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/facts/part7_repair33.rs`
- L39 [production] `serde_value_struct_field` in `ImpactLogInsert` — `pub details: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L58 [production] `serde_value_struct_field` in `ImpactLogRecord` — `details: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L116 [production] `from_slice` in `clear_impact_job_id_in` — `&mut |key, value| match serde_json::from_slice::<ImpactLogRecord>(value) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L250 [production] `from_slice` in `rewrite_timeline_row_by_id` — `&mut |_, value| match serde_json::from_slice::<TimelineRecord>(value) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L306 [cfg(test)] `from_value` in `admit_terminal_job` — `let spec: AdmitSpec = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L326 [cfg(test)] `from_slice` in `impacts` — `rows.push(serde_json::from_slice(value).unwrap());`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/facts/phantom.rs`
- L205 [production] `from_slice` in `list_root_page_slugs_after` — `let page = match serde_json::from_slice::<PageRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/facts/privacy.rs`
- L730 [production] `serde_value_function_argument` in `snapshot_readers_allow` — `fm: &Map<String, Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L753 [production] `serde_value_function_argument` in `version_hidden` — `fm: &Map<String, Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L768 [production] `serde_value_function_argument` in `edition_hidden` — `fm: &Map<String, Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L783 [production] `serde_value_function_argument` in `caller_version_hidden` — `fm: &Map<String, Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L799 [production] `serde_value_function_argument` in `version_unlabelled` — `fm: &Map<String, Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L819 [production] `serde_value_function_argument` in `successor_withholds_reason` — `fm: &Map<String, Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L829 [production] `serde_value_function_argument` in `text` — `frontmatter: &Map<String, Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L839 [production] `serde_value_function_argument` in `derived_fields` — `frontmatter: &Map<String, Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L861 [production] `serde_value_function_argument` in `declared_slugs` — `frontmatter: &Map<String, Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L1011 [production] `serde_value_function_argument` in `access_readers` — `frontmatter: &Map<String, Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L1259 [production] `serde_value_function_argument` in `declared_items` — `frontmatter: &Map<String, Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L1420 [production] `serde_value_function_argument` in `snapshot_fields_allow` — `fm: &Map<String, Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L1437 [production] `serde_value_function_argument` in `alias_private` — `frontmatter: &Map<String, Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L1568 [cfg(test)] `serde_value_function_argument` in `readers` — `value: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L1600 [cfg(test)] `serde_value_function_argument` in `items` — `frontmatter: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L2509 [cfg(test)] `serde_value_function_argument` in `put_fm` — `frontmatter: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L1529 [cfg(test)] `from_value` in `an_edition_under_a_labelled_only_policy_needs_its_own_name_or_a_labelled_live_page` — `let policy: PrivacyPolicy = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L1932 [cfg(test)] `from_str` in `a_policy_missing_its_defaulted_fields_still_hides_a_folder_restricted_page` — `serde_json::from_str(r#"{"honorAliases":false,"entityPrivacy":false}"#).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L1938 [cfg(test)] `from_str` in `a_policy_missing_its_defaulted_fields_still_hides_a_folder_restricted_page` — `let named: PrivacyPolicy = serde_json::from_str(&format!(`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L1958 [cfg(test)] `from_value` in `a_fact_of_an_owner_only_source_or_its_page_is_hidden` — `serde_json::from_value(json!({ "id": id, "config": config })).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L1962 [cfg(test)] `from_value` in `a_fact_of_an_owner_only_source_or_its_page_is_hidden` — `let input: crate::pages::PageInput = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L2018 [cfg(test)] `from_value` in `a_bare_entity_key_is_hidden_by_its_private_directory_page` — `let input: crate::pages::PageInput = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L2057 [cfg(test)] `from_value` in `an_owner_bound_to_a_member_reads_the_pages_its_identity_and_rules_open` — `let input: PageInput = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L2225 [cfg(test)] `from_value` in `the_member_read_rule_of_an_owner_follows_the_policys_form` — `let input: PageInput = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L2259 [cfg(test)] `from_value` in `the_member_read_rule_of_an_owner_follows_the_policys_form` — `config: Some(serde_json::from_value(json!({ "owner_only": true })).unwrap()),`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L2315 [cfg(test)] `from_value` in `a_member_reads_a_fact_by_its_provenance_page_under_lineage` — `let input: PageInput = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L2450 [cfg(test)] `from_value` in `the_owner_lineage_policy_judges_a_non_member_provenance_page_as_the_owner` — `let input: crate::pages::PageInput = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L2510 [cfg(test)] `from_value` in `put_fm` — `let input: PageInput = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L2769 [cfg(test)] `from_value` in `the_audience_setting_reads_as_sent_and_a_misspelling_is_refused` — `let policy: PrivacyPolicy = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L2776 [cfg(test)] `from_value` in `the_audience_setting_reads_as_sent_and_a_misspelling_is_refused` — `serde_json::from_value(json!({ "honorAliases": true, "entityPrivacy": true })).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L2779 [cfg(test)] `from_value` in `the_audience_setting_reads_as_sent_and_a_misspelling_is_refused` — `serde_json::from_value::<PrivacyPolicy>(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/facts/private_label_scans.rs`
- L55 [production] `serde_value_function_argument` in `field` — `fm: &Map<String, Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-store/src/facts/purge.rs`
- L73 [production] `serde_value_function_argument` in `fence_columns` — `out: &mut Map<String, Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L760 [cfg(test)] `serde_value_function_argument` in `hop` — `frontier: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L734 [cfg(test)] `from_value` in `put_note` — `let input: crate::pages::PageInput = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L739 [cfg(test)] `from_value` in `put_note` — `serde_json::from_value(json!({ "sourceId": source })).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L751 [cfg(test)] `from_value` in `record` — `let args: crate::generations::DerivationInputsArgs = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L762 [cfg(test)] `from_value` in `hop` — `serde_json::from_value(json!({ "frontier": frontier, "limit": limit })).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L825 [cfg(test)] `from_value` in `a_source_delete_removes_its_derivation_inputs` — `serde_json::from_value(json!({ "id": "side", "config": {} })).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/facts/purge_claim_probe.rs`
- L67 [production] `serde_value_function_argument` in `carries` — `frontmatter: &Exact<Map<String, Value>>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L153 [production] `from_slice` in `for_each_page` — `&mut |_, v| f(&serde_json::from_slice::<PageRecord>(v).map_err(crate::StoreError::from)?),`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L182 [production] `from_slice` in `count_chunks` — `match serde_json::from_slice::<crate::chunks::ChunkRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L199 [production] `from_slice` in `count_versions` — `match serde_json::from_slice::<crate::pages::VersionRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L233 [production] `from_slice` in `count_requests` — `let r = match serde_json::from_slice::<RequestRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L322 [cfg(test)] `from_value` in `page` — `let input: PageInput = serde_json::from_value(`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L327 [cfg(test)] `from_value` in `page` — `serde_json::from_value(json!({ "sourceId": "default", "index": false })).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L470 [cfg(test)] `from_value` in `the_fact_count_stops_at_the_cap_and_reads_no_later_fact` — `serde_json::from_value(json!({ "sourceId": "default", "rows": rows })).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L498 [cfg(test)] `from_value` in `the_take_and_proposal_counts_stop_at_the_cap` — `serde_json::from_value(json!({ "page_id": id, "row_num": n,`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L506 [cfg(test)] `from_value` in `the_take_and_proposal_counts_stop_at_the_cap` — `let p: TakeProposalInput = serde_json::from_value(json!({ "sourceId": "default",`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L561 [cfg(test)] `from_value` in `the_chunk_and_version_counts_stop_at_the_cap_inside_a_page` — `serde_json::from_value(json!({ "chunk_index": n,`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/facts/purge_journal.rs`
- L50 [production] `serde_value_struct_field` in `EffectDataUpdate` — `pub data: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L101 [production] `serde_value_function_argument` in `field` — `data: &'a Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L91 [production] `from_slice` in `all_requests` — `match serde_json::from_slice::<RequestRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/facts/purge_ledger.rs`
- L97 [production] `from_slice` in `purges_under_subject` — `match serde_json::from_slice::<PurgeRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L186 [production] `from_slice` in `global_purge_withdrawals` — `match serde_json::from_slice::<PurgeRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L343 [production] `from_slice` in `fact_purge_tombstones` — `match serde_json::from_slice::<PurgeRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L391 [production] `from_slice` in `source_purges` — `match serde_json::from_slice::<PurgeRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L427 [production] `from_slice` in `named_tombstones` — `match serde_json::from_slice::<PurgeRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L457 [production] `from_slice` in `recent_request_ids` — `match serde_json::from_slice::<PurgeRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L667 [production] `from_slice` in `delete_fact_purges_by_requests` — `match serde_json::from_slice::<PurgeRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L748 [cfg(test)] `from_value` in `tombstone` — `serde_json::from_value(`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L764 [cfg(test)] `from_value` in `deleting_a_source_removes_its_tombstones_only` — `let team: SourceInput = serde_json::from_value(json!({ "id": "team" })).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/facts/purge_plan.rs`
- L285 [production] `from_slice` in `hits` — `match serde_json::from_slice::<TimelineRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L737 [production] `from_slice` in `requests` — `match serde_json::from_slice::<RequestRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/facts/purge_probe.rs`
- L38 [production] `serde_value_function_argument` in `jsonb` — `value: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L48 [production] `serde_value_function_argument` in `opt_jsonb` — `value: Option<&Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L56 [production] `from_str` in `opt_jsonb_text` — `Some(t) => serde_json::from_str::<Value>(t)`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L88 [production] `from_slice` in `json_rows` — `match serde_json::from_slice::<T>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L166 [production] `from_slice` in `each_json` — `let step = serde_json::from_slice::<T>(v)`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L297 [cfg(test)] `from_value` in `effect` — `serde_json::from_value(serde_json::json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/facts/purge_receipt.rs`
- L372 [production] `from_slice` in `page_entries` — `match serde_json::from_slice::<TimelineRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/facts/purge_store_probe.rs`
- L127 [production] `serde_value_function_argument` in `jsonb_or_empty` — `value: Option<&Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L139 [production] `serde_value_function_argument` in `field_text` — `data: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L161 [production] `from_slice` in `requests_naming` — `let r = match serde_json::from_slice::<RequestRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L553 [cfg(test)] `from_value` in `request` — `let record: RequestRecord = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L567 [cfg(test)] `from_value` in `effect` — `serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/facts/purge_writes.rs`
- L315 [cfg(test)] `serde_value_function_argument` in `hold` — `payload: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L316 [cfg(test)] `from_value` in `hold` — `let input: HoldInput = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/facts/recall.rs`
- L789 [cfg(test)] `serde_value_function_argument` in `read` — `args: serde_json::Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L784 [cfg(test)] `from_value` in `seeded` — `let args = serde_json::from_value(json!({ "rows": rows, "sourceId": "default" })).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L790 [cfg(test)] `from_value` in `read` — `let args: TransitionArgs = serde_json::from_value(args).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L853 [cfg(test)] `from_value` in `a_floor_that_is_not_a_time_is_refused` — `let args: TransitionArgs = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L863 [cfg(test)] `from_value` in `a_slot_row_carries_its_value` — `let args: SlotArgs = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/facts/reconcile.rs`
- L98 [production] `from_slice` in `read_reconcile` — `Some(bytes) => serde_json::from_slice(&bytes)`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L339 [cfg(test)] `from_value` in `a_watermark_at_the_page_revision_settles_it_and_an_invalid_attempt_at_it_marks_it` — `let input: crate::pages::PageInput = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L344 [cfg(test)] `from_value` in `a_watermark_at_the_page_revision_settles_it_and_an_invalid_attempt_at_it_marks_it` — `serde_json::from_value(json!({ "sourceId": "default" })).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L396 [cfg(test)] `from_value` in `put` — `let input: crate::pages::PageInput = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L401 [cfg(test)] `from_value` in `put` — `serde_json::from_value(json!({ "sourceId": "default" })).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/facts/relink.rs`
- L147 [production] `from_slice` in `source_attempts` — `match serde_json::from_slice::<AttemptRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L209 [production] `from_slice` in `newest_live_page` — `match serde_json::from_slice::<crate::pages::PageRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/facts/repair.rs`
- L712 [production] `serde_value_function_argument` in `text` — `frontmatter: &Map<String, Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L739 [production] `serde_value_function_argument` in `alias_private` — `frontmatter: &Map<String, Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L818 [cfg(test)] `from_value` in `a_purge_record_of_the_head_written_at_or_after_the_fact_is_the_evidence` — `serde_json::from_value(json!({ "rows": rows, "sourceId": "default" })).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L862 [cfg(test)] `from_value` in `candidates_carry_the_purge_evidence_and_the_exclusion_flags_in_head_order` — `serde_json::from_value(json!({ "rows": rows, "sourceId": "default" })).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/facts/replacement_target_snapshot_tests.rs`
- L15 [cfg(test)] `serde_value_function_argument` in `args` — `value: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L22 [cfg(test)] `serde_value_function_argument` in `read_under_withdrawal` — `read: impl FnOnce(&Store, u64) -> Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L16 [cfg(test)] `from_value` in `args` — `serde_json::from_value(value).unwrap()`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/facts/session_takes.rs`
- L156 [production] `serde_value_function_argument` in `named_ids` — `shape: impl Fn(&FactRecord) -> Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-store/src/facts/single_snapshot_tests.rs`
- L36 [cfg(test)] `from_value` in `put` — `let input: PageInput = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L40 [cfg(test)] `from_value` in `put` — `let options: PutPageOptions = serde_json::from_value(json!({})).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L161 [cfg(test)] `from_value` in `the_unwithdrawn_fact_list_reads_the_withdrawal_keys_in_its_own_snapshot` — `let insert: InsertFactsArgs = serde_json::from_value(json!({ "sourceId": "default",`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L280 [cfg(test)] `from_value` in `the_content_receipt_binding_joins_what_the_store_keeps_in_one_snapshot` — `let worktree = serde_json::from_value(json!({ "id": WORKTREE, "ownerHostId": HOST })).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L282 [cfg(test)] `from_value` in `the_content_receipt_binding_joins_what_the_store_keeps_in_one_snapshot` — `let host = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L291 [cfg(test)] `from_value` in `the_content_receipt_binding_joins_what_the_store_keeps_in_one_snapshot` — `let binding = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/facts/take_purges.rs`
- L119 [production] `from_slice` in `take_purge_tombstones` — `match serde_json::from_slice::<TakePurgeRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L226 [production] `from_slice` in `named_tombstones` — `match serde_json::from_slice::<TakePurgeRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L253 [production] `from_slice` in `recent_request_ids` — `match serde_json::from_slice::<TakePurgeRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L350 [production] `from_slice` in `delete_take_purges_by_requests` — `match serde_json::from_slice::<TakePurgeRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/facts/trust.rs`
- L240 [production] `serde_value_function_argument` in `pool_row` — `similarity: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-store/src/facts/trust_owner.rs`
- L52 [production] `serde_value_function_argument` in `names_taint_inputs` — `origin: Option<&Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-store/src/facts/visibility_scans.rs`
- L65 [production] `serde_value_function_argument` in `field` — `fm: &Map<String, Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L94 [production] `serde_value_function_argument` in `base_row` — `visibility: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-store/src/facts/widen.rs`
- L245 [cfg(test)] `from_value` in `a_widening_record_reads_camel_case_and_refuses_unknown_fields` — `let w: VisibilityWidening = serde_json::from_value(serde_json::json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L254 [cfg(test)] `from_value` in `a_widening_record_reads_camel_case_and_refuses_unknown_fields` — `serde_json::from_value::<VisibilityWidening>(`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/facts/withdrawal_discovery.rs`
- L158 [production] `serde_value_function_argument` in `slot_int` — `slot: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L173 [production] `serde_value_function_argument` in `open_slot` — `slot: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L180 [production] `serde_value_function_argument` in `slot_text` — `slot: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-store/src/facts/withdrawal_reader_locale_tests.rs`
- L27 [cfg(test)] `serde_value_function_argument` in `args` — `value: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L63 [cfg(test)] `serde_value_function_argument` in `page` — `frontmatter: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L671 [cfg(test)] `serde_value_function_argument` in `page_text` — `frontmatter: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L28 [cfg(test)] `from_value` in `args` — `serde_json::from_value(value).unwrap()`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/facts.rs`
- L269 [production] `serde_value_struct_field` in `FactRecord` — `/// `write_origin`: the provenance JSON of the write that stamped the row (NULL: none). #[serde(default, deserialize_with = "crate::jsonb::de_opt_value")] pub write_origin: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L273 [production] `serde_value_struct_field` in `FactRecord` — `so older records read and write byte for byte as before. #[serde(default, skip_serializing_if = "Option::is_none")] pub source_window: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L928 [production] `from_slice` in `count_unexpired` — `match serde_json::from_slice::<FactRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L2839 [cfg(test)] `from_slice` in `an_undated_fact_has_no_valid_from_and_reads_as_its_save_time` — `serde_json::from_slice(&serde_json::to_vec(&undated).unwrap()).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L2976 [cfg(test)] `from_value` in `rename_slug_rows_matches_move_slug_bindings` — `serde_json::from_value(out["ids"].clone()).unwrap()`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L3119 [cfg(test)] `from_value` in `update_slug_moves_the_facts_of_the_renamed_page` — `let ids: Vec<u64> = serde_json::from_value(out["ids"].clone()).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L3234 [cfg(test)] `from_value` in `a_retention_purge_expires_the_facts_of_the_purged_page` — `let ids: Vec<u64> = serde_json::from_value(out["ids"].clone()).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L3281 [cfg(test)] `from_value` in `a_deep_keyword_duplicate_query_walks_every_fact_on_one_deep_thread` — `&serde_json::from_value(json!({ "input": input, "sourceId": "default" }))`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L3286 [cfg(test)] `from_value` in `a_deep_keyword_duplicate_query_walks_every_fact_on_one_deep_thread` — `let q: DuplicateQuery = serde_json::from_value(json!({ "sourceId": "default",`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/federation_exposure.rs`
- L31 [production] `from_slice` in `source_pages` — `match serde_json::from_slice::<PageRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/field_usage.rs`
- L61 [production] `serde_value_struct_field` in `TypeTally` — `sampled: Vec<(u64, Value)>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L150 [cfg(test)] `serde_value_function_argument` in `put` — `frontmatter: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L82 [production] `from_slice` in `read_field_usage_samples` — `let head = match serde_json::from_slice::<PageHead>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L110 [production] `from_slice` in `read_field_usage_samples` — `let page = match serde_json::from_slice::<PageRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L151 [cfg(test)] `from_value` in `put` — `let input: PageInput = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/fingerprint_fixture.rs`
- L70 [production] `from_str` in `fixture` — `let raw: Raw = serde_json::from_str(FIXTURE).expect("fact_fingerprints.json parses");`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/format.rs`
- L242 [production] `from_slice` in `read_in_as` — `let value: serde_json::Value = serde_json::from_slice(&bytes)`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L252 [production] `from_value` in `read_in_as` — `serde_json::from_value(value)`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/generations/activations.rs`
- L47 [production] `serde_value_struct_field` in `ActivationRecord` — `members: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L102 [production] `from_slice` in `all_activations` — `rows.push((id, serde_json::from_slice(&v)?));`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L121 [production] `from_slice` in `unfinished_request_ids` — `match serde_json::from_slice::<crate::journal::RequestRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L324 [production] `from_slice` in `list_pending_generation_members` — `let item: super::ItemRecord = serde_json::from_slice(&v)?;`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L398 [production] `from_slice` in `list_generation_orphan_candidates` — `let item: super::ItemRecord = serde_json::from_slice(&v)?;`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/generations/atom_reads.rs`
- L59 [production] `from_slice` in `held_atom_inputs` — `let record = match serde_json::from_slice::<GenerationRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L195 [production] `from_slice` in `list_atom_write_receipts` — `match serde_json::from_slice::<RequestRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/generations/chronicle_events.rs`
- L94 [production] `serde_value_function_argument` in `event_text` — `frontmatter: &Map<String, Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L403 [cfg(test)] `serde_value_function_argument` in `page` — `frontmatter: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L112 [production] `from_slice` in `held_items` — `match serde_json::from_slice::<ItemRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L175 [production] `from_slice` in `list_retired_generation_item_keys` — `let item: ItemRecord = serde_json::from_slice(&bytes)?;`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L318 [production] `from_slice` in `list_chronicle_coverage_gap_rows` — `match serde_json::from_slice::<crate::timeline::TimelineRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L404 [cfg(test)] `from_value` in `page` — `let input: PageInput = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L641 [cfg(test)] `from_value` in `coverage_gap_rows_skip_other_types_deleted_pages_and_pages_an_event_projects` — `let input: PageInput = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L663 [cfg(test)] `from_value` in `coverage_gap_rows_skip_other_types_deleted_pages_and_pages_an_event_projects` — `.restore_event_projection(&serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/generations/derivation_inputs.rs`
- L186 [production] `from_slice` in `remove_source_edges` — `let edge: EdgeRecord = serde_json::from_slice(&value)?;`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L286 [production] `from_slice` in `derivation_rows` — `let edge: EdgeRecord = serde_json::from_slice(&v)?;`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/generations/doctor_reads.rs`
- L111 [production] `from_slice` in `retired_items` — `let item: ItemRecord = serde_json::from_slice(&value)?;`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/generations/fence_evidence.rs`
- L38 [production] `from_slice` in `page_versions` — `match serde_json::from_slice::<VersionRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L70 [production] `from_slice` in `list_recorded_fence_item_keys` — `match serde_json::from_slice::<GenerationRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L92 [production] `from_slice` in `list_recorded_fence_item_keys` — `let record: ItemRecord = serde_json::from_slice(&bytes)?;`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/generations/fence_restore.rs`
- L59 [production] `from_slice` in `list_owned_generation_items` — `let item: ItemRecord = serde_json::from_slice(&v)?;`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/generations/lost_fence.rs`
- L67 [production] `from_slice` in `list_retired_fence_items` — `let item: ItemRecord = serde_json::from_slice(&v)?;`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/generations/needs_rederive.rs`
- L380 [cfg(test)] `serde_value_function_argument` in `input` — `value: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L158 [production] `from_slice` in `migration_marks` — `let row: RederiveRecord = serde_json::from_slice(&value)?;`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L234 [production] `from_slice` in `remove_source_rows` — `let mut row: RederiveRecord = serde_json::from_slice(&value)?;`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L381 [cfg(test)] `from_value` in `input` — `serde_json::from_value(value).unwrap()`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L831 [cfg(test)] `from_value` in `mark` — `let args: MarkRederiveArgs = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L842 [cfg(test)] `from_value` in `a_mark_names_each_row_once_and_a_source_delete_removes_its_rows` — `serde_json::from_value(json!({ "id": "side", "config": {} })).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/generations/page_rows.rs`
- L148 [production] `serde_value_function_argument` in `text_of` — `object: &Map<String, Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L170 [production] `from_slice` in `read_generation_page_rows` — `match serde_json::from_slice::<PageRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/generations/repair.rs`
- L487 [cfg(test)] `serde_value_function_argument` in `ids` — `rows: &[Value]`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L156 [production] `from_slice` in `read_generation_items_by_ids` — `let item: ItemRecord = serde_json::from_slice(&v)?;`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L229 [production] `from_slice` in `list_restorable_generation_rows` — `let record: GenerationRecord = serde_json::from_slice(&v)?;`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/generations.rs`
- L146 [production] `serde_value_struct_field` in `GenerationRecord` — `completeness: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L150 [production] `serde_value_struct_field` in `GenerationRecord` — `#[serde(default)] held_context: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L152 [production] `serde_value_struct_field` in `GenerationRecord` — `#[serde(default)] proposal: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L190 [production] `serde_value_struct_field` in `ItemRecord` — `so no `deserialize_with` is needed. #[serde(default)] preimage: Option<crate::jsonb_exact::Exact<Value>>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L253 [production] `serde_value_struct_field` in `LedgerItemInput` — `#[serde(default)] pub preimage: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L498 [production] `serde_value_struct_field` in `JsonbColumn` — `value: &'a Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L1410 [production] `serde_value_struct_field` in `GenerationItemView` — `pub preimage: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L489 [production] `serde_value_function_argument` in `fence_text` — `completeness: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L1659 [production] `serde_value_function_argument` in `seed_item` — `preimage: Option<Exact<Value>>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L1694 [production] `serde_value_function_argument` in `proposes_key` — `proposal: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L554 [production] `from_str` in `jsonb_text` — `let value: Value = serde_json::from_str(text).map_err(|e| {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L603 [production] `from_slice` in `read_live_generation_row` — `match serde_json::from_slice::<ItemRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L1031 [production] `from_slice` in `list_held_generation_input_rows` — `match serde_json::from_slice::<GenerationRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L1184 [production] `from_slice` in `read_generation_valve` — `match serde_json::from_slice::<ItemRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L1326 [production] `from_slice` in `scrub_generation_text_rows` — `let mut item: ItemRecord = serde_json::from_slice(&v)?;`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L1378 [production] `from_slice` in `source_records` — `match serde_json::from_slice::<GenerationRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L1450 [production] `from_slice` in `source_live_lineage_views` — `let item: ItemRecord = serde_json::from_slice(&v)?;`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L1486 [production] `from_slice` in `source_generation_views` — `let item: ItemRecord = serde_json::from_slice(&v)?;`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L1840 [cfg(test)] `from_value` in `put_open_page` — `let input: crate::pages::PageInput = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L1845 [cfg(test)] `from_value` in `put_open_page` — `serde_json::from_value(json!({"sourceId": "default"})).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L1884 [cfg(test)] `from_slice` in `a_generation_write_and_a_reader_page_put_in_one_write_set_the_flag` — `serde_json::from_slice(&tx.get(&page)?.unwrap())?;`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L2090 [cfg(test)] `from_slice` in `an_attempt_and_a_reader_page_put_in_one_write_set_the_flag` — `serde_json::from_slice(&tx.get(&page)?.unwrap())?;`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L2486 [cfg(test)] `from_value` in `the_purge_probe_reads_the_preserved_jsonb_text_with_its_digits` — `let probe: crate::facts::purge_plan::PurgeProbeArgs = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L2519 [cfg(test)] `from_value` in `the_purge_probe_prints_a_seeded_preimage_with_its_digits` — `let probe: crate::facts::purge_plan::PurgeProbeArgs = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/guest_promotions/holder_unproven_tests.rs`
- L60 [cfg(test)] `from_value` in `put` — `serde_json::from_value(json!({"type": "note", "title": slug, "compiled_truth": "body"}))`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L62 [cfg(test)] `from_value` in `put` — `let opts: PutPageOptions = serde_json::from_value(json!({ "sourceId": source })).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L68 [cfg(test)] `from_value` in `link` — `serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L124 [cfg(test)] `from_value` in `scenario` — `let guest_mark: GuestMarkInsert = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L147 [cfg(test)] `from_value` in `read_outs` — `let query: GuestRefPagesQuery = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L424 [cfg(test)] `from_slice` in `a_build_before_the_mark_reads_a_marked_record_with_every_other_field_intact` — `let read: RecordOfTheBuildBeforeTheMark = serde_json::from_slice(&bytes).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L440 [cfg(test)] `from_str` in `a_build_before_the_mark_reads_a_marked_record_with_every_other_field_intact` — `let frozen: RecordOfTheBuildBeforeTheMark = serde_json::from_str(MARKED_FULL).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L453 [cfg(test)] `from_slice` in `old_remove_promotion` — `&mut |key, value| match serde_json::from_slice::<RecordOfTheBuildBeforeTheMark>(value) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/guest_promotions.rs`
- L165 [production] `from_slice` in `stored_promotions` — `let row = serde_json::from_slice::<PromotionRecord>(value).map_err(StoreError::from)?;`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/identity_auto.rs`
- L89 [production] `serde_value_function_argument` in `value_texts` — `v: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L56 [production] `Value::deserialize` in `whole_number` — `let v = Value::deserialize(d)?;`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/identity_reviews.rs`
- L53 [production] `serde_value_struct_field` in `ReviewRecord` — `members: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L120 [production] `serde_value_struct_field` in `DecisionInput` — `pub members: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L262 [production] `from_slice` in `all_reviews` — `.map(|(id, v)| Ok((id, serde_json::from_slice(&v)?)))`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L709 [cfg(test)] `from_value` in `a_record_written_before_evidence_reads_none` — `let rec: ReviewRecord = serde_json::from_value(old).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/import_members.rs`
- L185 [production] `serde_value_struct_field` in `Place` — `start: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L186 [production] `serde_value_struct_field` in `Place` — `end: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L437 [cfg(test)] `serde_value_function_argument` in `chunk` — `extra: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-store/src/jobs/access_tokens.rs`
- L59 [production] `serde_value_struct_field` in `TokenRecord` — `pub(crate) permissions: crate::jsonb_exact::Exact<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L227 [production] `serde_value_struct_field` in `TokenInsert` — `#[serde(default)] pub permissions: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L609 [production] `serde_value_function_argument` in `write_access_token_grant` — `permissions: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L168 [production] `from_slice` in `each_token` — `&mut |_, v| match serde_json::from_slice::<TokenRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L546 [production] `from_slice` in `read_active_access_token_by_hash` — `match serde_json::from_slice::<TokenRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L552 [production] `from_slice` in `read_active_access_token_by_hash` — `let is_target = match serde_json::from_slice::<Value>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L925 [cfg(test)] `from_value` in `insert` — `let row = serde_json::from_value(row).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/jobs/attachments.rs`
- L52 [production] `from_slice` in `attachments_of` — `&mut |_, v| match serde_json::from_slice(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/jobs/checks.rs`
- L59 [production] `serde_value_struct_field` in `DeadDreamSpec` — `/// `{ base key: ISO time }`. #[serde(default)] pub resets: BTreeMap<String, Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L74 [production] `serde_value_function_argument` in `jsonb_has` — `value: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L419 [production] `from_slice` in `list_persistent_writer_contention` — `&mut |_, v| match serde_json::from_slice::<IngestRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L817 [cfg(test)] `from_value` in `admit` — `let spec: AdmitSpec = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L832 [cfg(test)] `from_value` in `cancel` — `let opts: CancelOpts = serde_json::from_value(json!({})).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L877 [cfg(test)] `from_value` in `a_dead_child_with_no_error_text_does_not_veto_the_phase` — `serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/jobs/client_grants.rs`
- L39 [production] `serde_value_struct_field` in `AuditRecord` — `before_grant: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L40 [production] `serde_value_struct_field` in `AuditRecord` — `after_grant: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L162 [production] `serde_value_function_argument` in `text_of` — `value: Option<&Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L176 [production] `serde_value_function_argument` in `delegation_grant` — `data: &Map<String, Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L243 [production] `serde_value_function_argument` in `append_audit` — `before_grant: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L244 [production] `serde_value_function_argument` in `append_audit` — `after_grant: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L421 [production] `serde_value_function_argument` in `replace_source_config` — `config: &Map<String, Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L158 [production] `from_str` in `parse_document` — `serde_json::from_str(text).map_err(|e| StoreError::invalid(format!("{what}: not JSON: {e}")))`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L266 [production] `from_slice` in `all_audit` — `&mut |_, v| match serde_json::from_slice::<AuditRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/jobs/drain_lease.rs`
- L59 [production] `serde_value_function_argument` in `write_drain_lease_holder` — `data: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-store/src/jobs/dream_reads.rs`
- L20 [production] `serde_value_function_argument` in `job_source` — `data: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L29 [production] `serde_value_function_argument` in `released_key` — `data: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-store/src/jobs/facts_extraction.rs`
- L11 [production] `serde_value_function_argument` in `names_page` — `data: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-store/src/jobs/inbox.rs`
- L50 [production] `serde_value_function_argument` in `post_inbox_message` — `payload: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L24 [production] `from_slice` in `inbox_rows` — `&mut |k, v| match serde_json::from_slice(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/jobs/mutations.rs`
- L199 [production] `serde_value_function_argument` in `update_job_progress` — `progress: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-store/src/jobs/oauth_clients.rs`
- L419 [production] `from_slice` in `each_client` — `&mut |_, v| match serde_json::from_slice::<ClientRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L466 [production] `from_value` in `seed_client` — `let mut record: ClientRecord = serde_json::from_value(serde_json::json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L487 [production] `from_slice` in `carry_over_format_5_clients` — `let mut row: serde_json::Map<String, Value> = serde_json::from_slice(&value)`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L493 [production] `from_value` in `carry_over_format_5_clients` — `let record: ClientRecord = serde_json::from_value(Value::Object(row))`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L922 [cfg(test)] `from_value` in `a_scope_split_by_a_pglite_space_holds_the_agent_word` — `serde_json::from_value(serde_json::json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/jobs/oauth_codes.rs`
- L79 [production] `from_slice` in `scan_codes` — `match serde_json::from_slice::<OauthCodeRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/jobs/oauth_tokens.rs`
- L69 [production] `from_slice` in `client_holds_token` — `match serde_json::from_slice::<OauthTokenRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L96 [production] `from_slice` in `delete_client_tokens` — `match serde_json::from_slice::<OauthTokenRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L125 [production] `from_slice` in `delete_expired_tokens` — `match serde_json::from_slice::<OauthTokenRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L154 [production] `from_slice` in `expire_all_tokens` — `match serde_json::from_slice::<OauthTokenRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L331 [production] `from_slice` in `count_oauth_access_tokens` — `&mut |_, v| match serde_json::from_slice::<OauthTokenRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/jobs/pinned_questions.rs`
- L158 [production] `from_slice` in `all_pins` — `match serde_json::from_slice::<PinRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/jobs/reads.rs`
- L155 [production] `serde_value_function_argument` in `is_unreviewed` — `authority: &Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-store/src/jobs/spend_log.rs`
- L473 [production] `from_slice` in `spend_log_rows` — `match serde_json::from_slice::<LogRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/jobs/subagent.rs`
- L107 [production] `serde_value_struct_field` in `MessageRecord` — `#[serde(deserialize_with = "crate::jsonb::de_value")] content_blocks: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L144 [production] `serde_value_struct_field` in `ToolRecord` — `#[serde(deserialize_with = "crate::jsonb::de_value")] input: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L473 [production] `serde_value_function_argument` in `input_field` — `input: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L160 [production] `from_str` in `output_value` — `Some(text) => Ok(Some(serde_json::from_str(text)?)),`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L277 [production] `from_str` in `parse_json` — `let value: Value = serde_json::from_str(text)`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L352 [production] `from_slice` in `tools_of` — `&mut |_, v| match serde_json::from_slice(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L477 [production] `from_str` in `input_field` — `let inner: Value = serde_json::from_str(text).map_err(|_| {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L536 [production] `from_slice` in `list_subagent_messages` — `&mut |_, v| match serde_json::from_slice(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L804 [production] `from_slice` in `list_subagent_timeline_append_calls` — `&mut |_, v| match serde_json::from_slice::<RequestRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L1146 [cfg(test)] `from_value` in `deleting_a_job_leaves_no_record_or_index_key_behind` — `serde_json::from_value(json!({"insert": insert, "maxSpawnDepth": 5})).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/jobs/synthesis_completions.rs`
- L35 [production] `serde_value_function_argument` in `synthesis_source` — `data: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L65 [production] `from_slice` in `archived` — `serde_json::from_slice::<CompletionRecord>(v),`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/jobs/wake.rs`
- L227 [production] `from_slice` in `scan_records` — `&mut |_, v| match serde_json::from_slice::<T>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L260 [production] `from_slice` in `open_watches` — `&mut |_, v| match serde_json::from_slice::<i64>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L742 [production] `from_slice` in `read_wake_doctor` — `let run: CronRunRecord = match serde_json::from_slice(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L806 [production] `from_slice` in `list_wake_crons` — `&mut |k, v| match serde_json::from_slice::<CronRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L1270 [production] `from_slice` in `claim_wake_forgets` — `if let Ok(id) = serde_json::from_slice::<i64>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L1346 [production] `from_slice` in `remove_cron_run` — `if serde_json::from_slice::<CronRunRecord>(v).is_ok_and(|r| r.id == id) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/jobs.rs`
- L391 [production] `serde_value_struct_field` in `JobRecord` — `#[serde(default, deserialize_with = "crate::jsonb::de_opt_value")] pub submission_authority: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L394 [production] `serde_value_struct_field` in `JobRecord` — `#[serde(deserialize_with = "crate::jsonb::de_value")] pub data: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L412 [production] `serde_value_struct_field` in `JobRecord` — `#[serde(default, deserialize_with = "crate::jsonb::de_opt_value")] pub result: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L414 [production] `serde_value_struct_field` in `JobRecord` — `#[serde(default, deserialize_with = "crate::jsonb::de_opt_value")] pub progress: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L417 [production] `serde_value_struct_field` in `JobRecord` — `#[serde(default, deserialize_with = "crate::jsonb::de_opt_value")] pub stacktrace: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L434 [production] `serde_value_struct_field` in `JobRecord` — `#[serde(default, deserialize_with = "crate::jsonb::de_opt_value")] pub quiet_hours: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L440 [production] `serde_value_struct_field` in `JobRecord` — `#[serde(default, deserialize_with = "crate::jsonb::de_opt_value")] pub spend_authorization: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L558 [production] `serde_value_struct_field` in `InboxRecord` — `#[serde(deserialize_with = "crate::jsonb::de_value")] payload: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L584 [production] `serde_value_struct_field` in `JobInsert` — `#[serde(default)] pub data: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L605 [production] `serde_value_struct_field` in `JobInsert` — `#[serde(default)] pub quiet_hours: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L609 [production] `serde_value_struct_field` in `JobInsert` — `#[serde(default)] pub submission_authority: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L668 [production] `serde_value_struct_field` in `AdmitOutcome` — `pub row: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L669 [production] `serde_value_struct_field` in `AdmitOutcome` — `pub audit: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L714 [production] `serde_value_struct_field` in `ClaimSpec` — `#[serde(default)] pub handler_timeouts: HashMap<String, Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L716 [production] `serde_value_struct_field` in `ClaimSpec` — `#[serde(default)] pub handler_lock_durations: HashMap<String, Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L541 [production] `serde_value_function_argument` in `append_stack` — `entry: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L958 [production] `serde_value_function_argument` in `post_child_done` — `payload: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L996 [production] `serde_value_function_argument` in `child_done` — `result: Option<&Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L1072 [production] `serde_value_function_argument` in `with_released_key` — `data: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L1098 [production] `serde_value_function_argument` in `decide` — `caller: Option<&Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L1218 [production] `serde_value_function_argument` in `coalesce_on_idempotency_key` — `authority: Option<&Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L1418 [production] `serde_value_function_argument` in `complete_job` — `result: Option<&Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L1474 [production] `serde_value_function_argument` in `fail_job` — `result: Option<&Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L2143 [production] `serde_value_function_argument` in `admit_in` — `authority: Option<&Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L2144 [production] `serde_value_function_argument` in `admit_in` — `spend: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L851 [production] `from_slice` in `all_rows` — `&mut |_, v| match serde_json::from_slice(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L1147 [production] `from_str` in `admit_job` — `Some(text) => Some(serde_json::from_str::<Value>(text).map_err(|e| {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L2044 [production] `from_slice` in `all_locks` — `match serde_json::from_slice(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/journal.rs`
- L108 [production] `serde_value_struct_field` in `WriteAdmission` — `pub caller_intent: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L109 [production] `serde_value_struct_field` in `WriteAdmission` — `pub intent: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L110 [production] `serde_value_struct_field` in `WriteAdmission` — `pub authority: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L123 [production] `serde_value_struct_field` in `PageMutation` — `pub page: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L124 [production] `serde_value_struct_field` in `PageMutation` — `pub options: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L125 [production] `serde_value_struct_field` in `PageMutation` — `pub authority: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L133 [production] `serde_value_struct_field` in `FinishWrite` — `pub outcome: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L216 [production] `serde_value_struct_field` in `RequestRecord` — `#[serde(deserialize_with = "crate::jsonb::de_value")] pub(crate) intent: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L218 [production] `serde_value_struct_field` in `RequestRecord` — `#[serde(deserialize_with = "crate::jsonb::de_value")] pub(crate) authority: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L222 [production] `serde_value_struct_field` in `RequestRecord` — `#[serde(default, deserialize_with = "crate::jsonb::de_opt_value")] pub(crate) outcome: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L234 [production] `serde_value_struct_field` in `RequestRecord` — `stored by the /// TypeScript journal members (`persistence.rs`). Empty for a natively admitted request. #[serde(default, flatten)] pub(crate) extra: Map<String, Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L796 [production] `serde_value_struct_field` in `WriterRegistration` — `pub grant_ceiling: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L804 [production] `serde_value_struct_field` in `WriterRecord` — `#[serde(deserialize_with = "crate::jsonb::de_value")] grant_ceiling: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L367 [production] `serde_value_function_argument` in `canonical` — `value: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L379 [production] `serde_value_function_argument` in `digest_of` — `intent: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L250 [production] `from_slice` in `request_held_staging_ids` — `match serde_json::from_slice::<RequestRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L693 [production] `from_value` in `submit_page_mutation` — `let input: PageInput = serde_json::from_value(mutation.page.clone())`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L698 [production] `from_value` in `submit_page_mutation` — `serde_json::from_value(mutation.options.clone())`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L815 [production] `from_slice` in `active_writer_ids` — `if let Ok(w) = serde_json::from_slice::<WriterRecord>(v)`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L888 [production] `from_slice` in `register_local_writer` — `if let Ok(other) = serde_json::from_slice::<WriterRecord>(v)`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L936 [production] `from_slice` in `insert_local_writer_row` — `if let Ok(other) = serde_json::from_slice::<WriterRecord>(v)`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L995 [production] `from_slice` in `list_local_writers` — `match serde_json::from_slice::<WriterRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/js_number.rs`
- L68 [production] `serde_value_function_argument` in `js_json_len` — `value: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L140 [production] `from_str` in `counts_json_strings_and_containers_as_stringify_does` — `let json: Value = serde_json::from_str(`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/jsonb/plain.rs`
- L97 [cfg(test)] `serde_value_struct_field` in `Row` — `#[serde(deserialize_with = "de_value")] value: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L106 [cfg(test)] `from_value` in `Row` — `let row: Row = serde_json::from_value(json!({"value": want})).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L110 [cfg(test)] `from_slice` in `Row` — `serde_json::from_slice(&serde_json::to_vec(&json!({"value": row.value})).unwrap())`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/jsonb.rs`
- L195 [cfg(test)] `serde_value_struct_field` in `Row` — `#[serde(deserialize_with = "de_value")] v: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L197 [cfg(test)] `serde_value_struct_field` in `Row` — `#[serde(default, deserialize_with = "de_opt_value")] o: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L199 [cfg(test)] `serde_value_struct_field` in `Row` — `#[serde(default, deserialize_with = "de_opt_value")] missing: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L201 [cfg(test)] `serde_value_struct_field` in `Row` — `#[serde(deserialize_with = "de_map")] m: Map<String, Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L27 [production] `serde_value_function_argument` in `sorted_entries` — `map: &Map<String, Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L34 [production] `serde_value_function_argument` in `order_map` — `map: Map<String, Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L41 [production] `serde_value_function_argument` in `order` — `value: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L50 [production] `serde_value_function_argument` in `ordered` — `value: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L71 [production] `serde_value_function_argument` in `arrow_text` — `value: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L80 [production] `serde_value_function_argument` in `jsonb_text` — `value: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L106 [production] `serde_value_function_argument` in `pg_jsonb_text` — `value: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L112 [production] `serde_value_function_argument` in `write_jsonb` — `value: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L133 [production] `serde_value_function_argument` in `jsonb_map_text` — `map: &Map<String, Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L139 [production] `serde_value_function_argument` in `write_jsonb_map` — `map: &Map<String, Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L56 [production] `Value::deserialize` in `de_value` — `Value::deserialize(d).map(order)`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L219 [cfg(test)] `from_str` in `decode_helpers_order_each_field` — `let row: Row = serde_json::from_str(`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L231 [cfg(test)] `from_str` in `a_null_option_decodes_as_none` — `let row: Row = serde_json::from_str(r#"{"v":null,"o":null,"m":{}}"#).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L240 [cfg(test)] `from_str` in `a_page_reads_and_answers_its_frontmatter_in_jsonb_order` — `let input: PageInput = serde_json::from_str(`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/jsonb_exact.rs`
- L70 [production] `serde_value_function_argument` in `overlay` — `value: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L96 [production] `serde_value_function_argument` in `overlay_map` — `map: &Map<String, Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L260 [production] `serde_value_function_argument` in `set_field` — `value: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L287 [production] `serde_value_function_argument` in `set` — `value: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L110 [production] `from_str` in `same_number` — `let Ok(kept) = serde_json::from_str::<Number>(text) else {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L133 [production] `from_str` in `reread` — `.and_then(|text| serde_json::from_str::<T>(&text).ok())`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L140 [production] `from_str` in `rereads_as_itself` — `serde_json::from_str::<Number>(&n.to_string()).is_ok_and(|back| back == *n)`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L170 [production] `from_str` in `serde_spelling` — `serde_json::from_str::<Number>(text).ok().is_some_and(|n| {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L208 [production] `from_str` in `from_pg_text` — `let value = serde_json::from_str::<T>(text).ok()?.ordered();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L334 [production] `from_str` in `may_lose_digits` — `let same = serde_json::from_str::<Number>(token)`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L420 [production] `from_str` in `deserialize` — `let value = serde_json::from_str::<T>(raw.get())`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/jsonb_exact_tests.rs`
- L38 [cfg(test)] `serde_value_struct_field` in `Record` — `frontmatter: Exact<Map<String, Value>>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L89 [cfg(test)] `serde_value_struct_field` in `Record` — `frontmatter: Exact<Map<String, Value>>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L48 [cfg(test)] `from_slice` in `Record` — `let back: Record = serde_json::from_slice(&bytes).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L70 [cfg(test)] `from_str` in `a_value_that_loses_nothing_keeps_no_text_and_stores_as_before` — `let value: Map<String, Value> = serde_json::from_str(text).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L100 [cfg(test)] `from_slice` in `Record` — `let back: Record = serde_json::from_slice(&bytes).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L103 [cfg(test)] `from_slice` in `Record` — `let old: Value = serde_json::from_slice(&bytes).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L201 [cfg(test)] `from_slice` in `an_adjacent_integer_replaces_the_kept_one_and_survives_a_reopen` — `serde_json::from_slice(&serde_json::to_vec(&fm).unwrap()).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L232 [cfg(test)] `from_slice` in `a_kept_integer_survives_a_reopen_that_reads_serde_text_one_bit_off` — `serde_json::from_slice(&serde_json::to_vec(&fm).unwrap()).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/keyed_index/tests.rs`
- L18 [cfg(test)] `serde_value_function_argument` in `de` — `v: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L19 [cfg(test)] `from_value` in `de` — `serde_json::from_value(v).unwrap()`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/keyed_index.rs`
- L275 [production] `from_slice` in `entries_of` — `Family::Page => page_entries(&serde_json::from_slice::<PageRecord>(value)?, &mut out),`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L277 [production] `from_slice` in `entries_of` — `let id = serde_json::from_slice::<ChunkId>(value)?.id;`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L283 [production] `from_slice` in `entries_of` — `if serde_json::from_slice::<LinkType>(value)?.link_type == SUPERSEDES_TYPE {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L288 [production] `from_slice` in `entries_of` — `if let Some(origin) = serde_json::from_slice::<TransitionOrigin>(value)?.origin_page_id`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L296 [production] `from_slice` in `entries_of` — `let row = serde_json::from_slice::<ManifestText>(value)?;`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L303 [production] `from_slice` in `entries_of` — `let source_id = serde_json::from_slice::<String>(value)?;`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L922 [production] `from_slice` in `has_supersedes` — `match serde_json::from_slice::<LinkType>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L944 [production] `from_slice` in `has_supersedes` — `&& serde_json::from_slice::<LinkType>(&value)?.link_type == SUPERSEDES_TYPE`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L962 [production] `from_slice` in `segment_text_named` — `let row = serde_json::from_slice::<ManifestText>(value)?;`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L1034 [production] `from_slice` in `for_each_segment_text_staging` — `(key_sha == sha && serde_json::from_slice::<String>(value)? == source_id)`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/keyword/arm.rs`
- L46 [production] `serde_value_struct_field` in `Hit` — `row: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L202 [cfg(test)] `serde_value_function_argument` in `opts` — `v: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L206 [cfg(test)] `serde_value_function_argument` in `slugs` — `rows: &[Value]`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L262 [cfg(test)] `serde_value_function_argument` in `put_with` — `frontmatter: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L193 [cfg(test)] `from_value` in `put` — `let input: crate::pages::PageInput = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L203 [cfg(test)] `from_value` in `opts` — `serde_json::from_value(v).unwrap()`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L263 [cfg(test)] `from_value` in `put_with` — `let input: crate::pages::PageInput = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L361 [cfg(test)] `from_value` in `exclude_private_hides_owner_only_pages_and_what_is_derived_from_them` — `serde_json::from_value(json!({ "id": id, "config": config })).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L368 [cfg(test)] `from_value` in `exclude_private_hides_owner_only_pages_and_what_is_derived_from_them` — `let input: crate::pages::PageInput = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/keyword/chunk_search.rs`
- L118 [cfg(test)] `serde_value_function_argument` in `put` — `frontmatter: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L129 [cfg(test)] `serde_value_function_argument` in `opts` — `v: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L133 [cfg(test)] `serde_value_function_argument` in `slugs` — `rows: &[Value]`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L119 [cfg(test)] `from_value` in `put` — `let input: crate::pages::PageInput = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L130 [cfg(test)] `from_value` in `opts` — `serde_json::from_value(v).unwrap()`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/keyword/cjk.rs`
- L97 [production] `serde_value_struct_field` in `CjkKeywordResult` — `pub rows: Vec<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L397 [cfg(test)] `serde_value_function_argument` in `opts` — `v: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L401 [cfg(test)] `serde_value_function_argument` in `search` — `o: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L368 [cfg(test)] `from_value` in `put` — `let input: crate::pages::PageInput = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L398 [cfg(test)] `from_value` in `opts` — `serde_json::from_value(v).unwrap()`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/keyword/filters.rs`
- L73 [production] `serde_value_struct_field` in `KeywordOptions` — `/// Frontmatter containment: every entry must hold; an entry holds when the field equals one /// of its values or is a list holding one of them. #[serde(rename = "where")] pub where_fields: Vec<(String, Vec<Value>)>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L306 [production] `serde_value_function_argument` in `meta_text` — `meta: &Map<String, Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L311 [production] `serde_value_function_argument` in `jsonb_eq` — `a: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L311 [production] `serde_value_function_argument` in `jsonb_eq` — `b: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L320 [production] `serde_value_function_argument` in `frontmatter_holds` — `frontmatter: &Map<String, Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L322 [production] `serde_value_function_argument` in `frontmatter_holds` — `values: &[Value]`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L436 [cfg(test)] `from_value` in `a_message_id_of_only_pglite_spaces_reads_blank_in_a_result_row` — `let page: PageRecord = serde_json::from_value(serde_json::json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L443 [cfg(test)] `from_value` in `a_message_id_of_only_pglite_spaces_reads_blank_in_a_result_row` — `let chunk: ChunkRecord = serde_json::from_value(serde_json::json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/keyword/frontmatter_ids.rs`
- L23 [production] `serde_value_function_argument` in `filter_page_ids_by_frontmatter` — `where_fields: &[(String, Vec<Value>)]`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L47 [cfg(test)] `serde_value_function_argument` in `page` — `frontmatter: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L48 [cfg(test)] `from_value` in `page` — `let input: PageInput = serde_json::from_value(`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L52 [cfg(test)] `from_value` in `page` — `let opts: PutPageOptions = serde_json::from_value(json!({"sourceId": "default"})).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L76 [cfg(test)] `from_value` in `keeps_the_ids_whose_page_frontmatter_holds_every_key` — `let w: Vec<(String, Vec<Value>)> = serde_json::from_value(w).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/keyword/index/tests.rs`
- L85 [cfg(test)] `serde_value_function_argument` in `opts` — `v: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L95 [cfg(test)] `serde_value_function_argument` in `put` — `frontmatter: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L86 [cfg(test)] `from_value` in `opts` — `serde_json::from_value(v).unwrap()`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L97 [cfg(test)] `from_value` in `put` — `let input: PageInput = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/keyword/index_writer.rs`
- L222 [production] `from_slice` in `page_id_of` — `serde_json::from_slice::<PageId>(record)`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/keyword/page_search.rs`
- L291 [cfg(test)] `serde_value_function_argument` in `put` — `frontmatter: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L302 [cfg(test)] `serde_value_function_argument` in `opts` — `v: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L306 [cfg(test)] `serde_value_function_argument` in `slugs` — `rows: &[Value]`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L292 [cfg(test)] `from_value` in `put` — `let input: crate::pages::PageInput = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L303 [cfg(test)] `from_value` in `opts` — `serde_json::from_value(v).unwrap()`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/keyword/parser.rs`
- L497 [cfg(test)] `from_str` in `matches_pglite_ts_parse` — `serde_json::from_str(include_str!("../../tests/fixtures/ts_parse.json"))`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/keyword/pending/tests.rs`
- L106 [cfg(test)] `from_value` in `is_pending` — `let input: crate::pages::PageInput = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/keyword/prefold/tests.rs`
- L91 [cfg(test)] `from_value` in `page` — `let input: PageInput = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L612 [cfg(test)] `from_value` in `a_purge_leaves_no_purged_word_in_the_cursor_record` — `let input: PageInput = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L924 [cfg(test)] `from_value` in `a_failed_write_keeps_nothing_of_its_step_and_resets_the_hint` — `let input: PageInput = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/keyword/title_fuzzy.rs`
- L384 [cfg(test)] `from_value` in `put` — `let input: crate::pages::PageInput = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/keyword/titles.rs`
- L461 [production] `serde_value_function_argument` in `slugs` — `result: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L150 [production] `from_slice` in `trigger_vector` — `match serde_json::from_slice::<TimelineRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L443 [production] `from_value` in `put` — `let input: crate::pages::PageInput = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L518 [production] `from_value` in `a_deep_title_query_matches_every_candidate_on_one_deep_thread` — `let all: KeywordOptions = serde_json::from_value(json!({})).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L605 [production] `from_value` in `segmented` — `serde_json::from_value(json!({"sourceId": "default"})).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L609 [production] `from_value` in `segmented` — `&serde_json::from_value(json!({"type": "note", "title": "Shell"})).unwrap(),`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L616 [production] `from_value` in `segmented` — `&serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L626 [production] `from_value` in `segmented` — `let text: crate::page_body::SegmentTextInput = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L631 [production] `from_value` in `segmented` — `serde_json::from_value(json!({"stagingId": staging})).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L635 [production] `from_value` in `segmented` — `let row: crate::page_body::ManifestRow = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L644 [production] `from_value` in `segmented` — `let flip: crate::page_body::BodyFlipInput = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L800 [production] `from_value` in `a_title_whose_vector_cannot_be_stored_is_refused_at_write_and_changes_nothing` — `let input: crate::pages::PageInput = serde_json::from_value(`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L805 [production] `from_value` in `a_title_whose_vector_cannot_be_stored_is_refused_at_write_and_changes_nothing` — `let options: crate::pages::PutPageOptions = serde_json::from_value(index).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L921 [production] `from_value` in `a_putpage_with_unchanged_values_refuses_a_vector_a_timeline_entry_made_too_big` — `let entry: crate::timeline::TimelineInput = serde_json::from_value(`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L932 [production] `from_value` in `a_putpage_with_unchanged_values_refuses_a_vector_a_timeline_entry_made_too_big` — `let input: crate::pages::PageInput = serde_json::from_value(`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L937 [production] `from_value` in `a_putpage_with_unchanged_values_refuses_a_vector_a_timeline_entry_made_too_big` — `let options: crate::pages::PutPageOptions = serde_json::from_value(index).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/keyword/tsearch.rs`
- L1641 [cfg(test)] `serde_value_function_argument` in `s` — `v: &'a Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L1628 [cfg(test)] `from_str` in `fixture` — `serde_json::from_str(include_str!("../../tests/fixtures/tsearch.json")).expect("fixture")`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/label_door.rs`
- L72 [production] `serde_value_struct_field` in `PageLabelRow` — `pub frontmatter: Map<String, Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L137 [production] `from_slice` in `source_refs` — `match serde_json::from_slice::<PageRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/legacy_postings/tests.rs`
- L67 [cfg(test)] `from_value` in `answers` — `let opts: SearchOptions = serde_json::from_value(opts).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L97 [cfg(test)] `from_value` in `old_brain` — `serde_json::from_value(json!({"type": kind, "title": slug, "compiled_truth": body}))`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L99 [cfg(test)] `from_value` in `old_brain` — `let options: PutPageOptions = serde_json::from_value(json!({})).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L107 [cfg(test)] `from_slice` in `old_brain` — `out.push(serde_json::from_slice(v).unwrap());`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L300 [cfg(test)] `from_value` in `chunk_writes_keep_no_legacy_postings` — `let input: PageInput = serde_json::from_value(`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L308 [cfg(test)] `from_value` in `chunk_writes_keep_no_legacy_postings` — `&serde_json::from_value(json!({})).unwrap(),`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L333 [cfg(test)] `from_value` in `search_keyword_answers_as_the_keyword_arm` — `let opts: SearchOptions = serde_json::from_value(opts).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L358 [cfg(test)] `from_value` in `a_concurrent_open_of_a_format_8_directory_upgrades_it` — `let input: PageInput = serde_json::from_value(`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L366 [cfg(test)] `from_value` in `a_concurrent_open_of_a_format_8_directory_upgrades_it` — `&serde_json::from_value(json!({})).unwrap(),`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/lib.rs`
- L526 [production] `from_slice` in `kept_format_record` — `let value: serde_json::Value = serde_json::from_slice(bytes)?;`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L538 [production] `from_value` in `kept_format_record` — `Ok(serde_json::from_value(value)?)`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L620 [production] `from_slice` in `get_json` — `Some(bytes) => Ok(Some(serde_json::from_slice(&bytes)?)),`. Coverage: **partial_generic_stored_read** — Generic get_json<T> stored-read helper; when T is PageRecord, frontmatter uses de_page_frontmatter (including inline read routes), but other PageRecord fields are unchanged. Other T types are outside this field-specific scope.
- L741 [production] `from_slice` in `open_dir_once` — `peeked.and_then(|b| serde_json::from_slice::<StoredFormat>(&b).ok())`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/link_queries/link_temporal.rs`
- L496 [production] `serde_value_struct_field` in `PageStatusRow` — `pub status: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L515 [production] `serde_value_struct_field` in `IdStatusRow` — `pub status: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L852 [production] `serde_value_struct_field` in `ReferrerPageDetailRow` — `pub write_origin: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L855 [production] `serde_value_struct_field` in `ReferrerPageDetailRow` — `pub frontmatter: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L904 [production] `from_slice` in `decode_all` — `.map(|(k, v)| Ok((k, serde_json::from_slice(&v)?)))`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/link_queries/relationship_refresh_tests.rs`
- L7 [cfg(test)] `from_str` in `builder_matches_typescript_bytes_for_state_event_and_scope_matrix` — `serde_json::from_str(include_str!("../../tests/fixtures/link_refresh.json")).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L10 [cfg(test)] `from_value` in `builder_matches_typescript_bytes_for_state_event_and_scope_matrix` — `let keys: Vec<RelationshipKey> = serde_json::from_value(case["keys"].clone()).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L12 [cfg(test)] `from_value` in `builder_matches_typescript_bytes_for_state_event_and_scope_matrix` — `serde_json::from_value(case["evidence"].clone()).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L47 [cfg(test)] `from_value` in `invalid_or_caller_widened_context_refuses` — `serde_json::from_value(serde_json::json!({"originPolicy":policy})).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/link_queries.rs`
- L731 [production] `serde_value_function_argument` in `is_attendance_origin_page` — `frontmatter: &serde_json::Map<String, Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L790 [production] `serde_value_function_argument` in `is_retired_attendance_frontmatter` — `frontmatter: &serde_json::Map<String, Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L513 [production] `from_slice` in `all_links` — `.map(|v| serde_json::from_slice(v).map_err(StoreError::from))`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/link_slug_reads.rs`
- L55 [production] `from_slice` in `source_pages` — `match serde_json::from_slice::<PageRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/links/link_read.rs`
- L36 [production] `serde_value_struct_field` in `EdgeTemporal` — `pub exclude_private: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L286 [production] `serde_value_function_argument` in `temporal_columns` — `row: &mut Map<String, Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-store/src/links.rs`
- L193 [production] `serde_value_struct_field` in `PathOptions` — `pub page: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L210 [production] `serde_value_function_argument` in `refuse_page` — `page: &Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L334 [production] `from_slice` in `out_links` — `.map(|v| serde_json::from_slice(v).map_err(StoreError::from))`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/list_reads.rs`
- L127 [production] `serde_value_struct_field` in `ShelfPageRow` — `pub frontmatter: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L248 [production] `serde_value_struct_field` in `PageBodyRow` — `pub frontmatter: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L400 [production] `serde_value_struct_field` in `WhoCanReadRow` — `pub frontmatter: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L131 [production] `serde_value_function_argument` in `storage_of` — `frontmatter: &Map<String, Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L136 [production] `serde_value_function_argument` in `storage_text` — `frontmatter: &Map<String, Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L141 [production] `serde_value_function_argument` in `storage_locations` — `frontmatter: &Map<String, Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L149 [production] `serde_value_function_argument` in `location_store` — `loc: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L1267 [production] `from_slice` in `read_prediction_ledger_events` — `match serde_json::from_slice::<LifetimeRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L1299 [production] `from_slice` in `read_prediction_ledger_events` — `match serde_json::from_slice::<EventRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L1406 [cfg(test)] `from_value` in `page` — `let input: PageInput = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L1531 [cfg(test)] `from_value` in `type_orphan_reads_hide_the_pages_a_page_policy_hides` — `let input: PageInput = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L1547 [cfg(test)] `from_value` in `type_orphan_reads_hide_the_pages_a_page_policy_hides` — `serde_json::from_value(json!({ "honorAliases": false, "entityPrivacy": true }))`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/meeting_pages.rs`
- L123 [production] `serde_value_function_argument` in `frontmatter_values` — `frontmatter: &serde_json::Map<String, Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L131 [production] `serde_value_function_argument` in `json_text` — `value: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L139 [production] `serde_value_function_argument` in `frontmatter_aliases` — `frontmatter: &serde_json::Map<String, Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L151 [production] `serde_value_function_argument` in `email_matches` — `frontmatter: &serde_json::Map<String, Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L159 [production] `serde_value_function_argument` in `has_email` — `frontmatter: &serde_json::Map<String, Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-store/src/memory_mutation_reads.rs`
- L531 [cfg(test)] `serde_value_function_argument` in `floor` — `value: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L536 [cfg(test)] `from_value` in `floor` — `serde_json::from_value(base).unwrap()`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L542 [cfg(test)] `from_value` in `fixture` — `let input: crate::pages::PageInput = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L629 [cfg(test)] `from_value` in `a_widened_world_rule_admits_a_private_fact_on_the_callers_own_member_page_only` — `serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/mention_state.rs`
- L386 [production] `serde_value_struct_field` in `DuePageRow` — `pub mention_ignore: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L387 [production] `serde_value_struct_field` in `DuePageRow` — `#[serde(skip_serializing_if = "Option::is_none")] pub frontmatter: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L402 [production] `serde_value_struct_field` in `CandidatePageRow` — `pub mention_ignore: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L130 [production] `from_slice` in `all_statuses` — `match serde_json::from_slice::<StatusRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L155 [production] `from_slice` in `all_page_states` — `match (id, serde_json::from_slice::<PageState>(v)) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/ontology.rs`
- L620 [cfg(test)] `serde_value_function_argument` in `action` — `v: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-store/src/owner_only/tests.rs`
- L161 [cfg(test)] `serde_value_function_argument` in `titles` — `rows: Vec<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L18 [cfg(test)] `from_value` in `seeded_store` — `let input: crate::pages::PageInput = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L24 [cfg(test)] `from_value` in `seeded_store` — `let facts: crate::facts::InsertFactsArgs = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L52 [cfg(test)] `from_value` in `search` — `serde_json::from_value(json!({ "excludePrivate": policy(form) })).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L57 [cfg(test)] `from_value` in `facts` — `let query: crate::facts::FactQuery = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L119 [cfg(test)] `from_value` in `a_native_store_has_no_marker_and_refuses_nothing` — `let input: crate::pages::PageInput = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L131 [cfg(test)] `from_value` in `add_derived_rows` — `let input: crate::pages::PageInput = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L139 [cfg(test)] `from_value` in `add_derived_rows` — `let args: crate::facts::InsertFactsArgs = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L149 [cfg(test)] `from_value` in `add_derived_rows` — `let args: crate::generations::DerivationInputsArgs = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/owner_only.rs`
- L68 [production] `serde_value_function_argument` in `owner_only_config` — `config: &Map<String, Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L351 [cfg(test)] `from_value` in `form` — `serde_json::from_value(json!(name))`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/owner_only_marks.rs`
- L639 [cfg(test)] `serde_value_function_argument` in `put` — `frontmatter: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L57 [production] `from_slice` in `timeline_rows` — `&mut |_, v| match serde_json::from_slice(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L640 [cfg(test)] `from_value` in `put` — `let input: PageInput = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L708 [cfg(test)] `from_value` in `older_build_store_on` — `serde_json::from_value(json!({ "owner_only": owner_only })).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L735 [cfg(test)] `from_value` in `an_older_build_store_with_an_owner_only_source_is_held_when_this_build_opens_it` — `serde_json::from_value(json!({ "owner_only": false })).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L823 [cfg(test)] `from_value` in `mark_state_is_held_once_a_source_is_owner_only` — `serde_json::from_value(json!({ "id": "vault", "config": { "owner_only": true } }))`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L829 [cfg(test)] `from_value` in `mark_state_is_held_once_a_source_is_owner_only` — `serde_json::from_value(json!({ "id": "vault", "config": { "owner_only": false } }))`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L840 [cfg(test)] `from_value` in `a_config_patch_that_opens_an_owner_only_source_keeps_the_brain_held` — `serde_json::from_value(json!({ "id": "vault", "config": { "owner_only": true } }))`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L854 [cfg(test)] `from_value` in `whole_config_replacement_preserves_owner_only_history` — `let source: SourceInput = serde_json::from_value(json!({ "id": "example" })).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L876 [cfg(test)] `from_value` in `deleting_an_empty_owner_only_source_holds` — `serde_json::from_value(json!({ "id": "vault", "config": { "owner_only": true } }))`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L1009 [cfg(test)] `from_value` in `deleting_an_owner_only_page_marks_the_concepts_derived_from_it` — `serde_json::from_value(json!({ "id": "vault", "config": { "owner_only": true } }))`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L1054 [cfg(test)] `from_value` in `deleting_an_owner_only_page_marks_the_rows_derived_from_it` — `serde_json::from_value(json!({ "id": "vault", "config": { "owner_only": true } }))`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L1068 [cfg(test)] `from_value` in `deleting_an_owner_only_page_marks_the_rows_derived_from_it` — `let args: crate::generations::DerivationInputsArgs = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L1089 [cfg(test)] `from_value` in `deleting_an_owner_only_fact_take_or_timeline_row_marks_what_was_derived_from_it` — `serde_json::from_value(json!({ "id": "vault", "config": { "owner_only": true } }))`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L1108 [cfg(test)] `from_value` in `deleting_an_owner_only_fact_take_or_timeline_row_marks_what_was_derived_from_it` — `let args: crate::facts::InsertFactArgs = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L1117 [cfg(test)] `from_value` in `deleting_an_owner_only_fact_take_or_timeline_row_marks_what_was_derived_from_it` — `let take: crate::takes::TakeInput = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L1123 [cfg(test)] `from_value` in `deleting_an_owner_only_fact_take_or_timeline_row_marks_what_was_derived_from_it` — `let entry: crate::timeline::TimelineInput = serde_json::from_value(`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L1128 [cfg(test)] `from_value` in `deleting_an_owner_only_fact_take_or_timeline_row_marks_what_was_derived_from_it` — `serde_json::from_value(json!({ "sourceId": "vault" })).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L1134 [cfg(test)] `from_value` in `deleting_an_owner_only_fact_take_or_timeline_row_marks_what_was_derived_from_it` — `let args: crate::generations::DerivationInputsArgs = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L1183 [cfg(test)] `from_value` in `an_older_native_store_with_pages_or_facts_is_held_at_open` — `let args: crate::facts::InsertFactsArgs = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L1222 [cfg(test)] `from_value` in `v789_store` — `record.config = serde_json::from_value(json!({ "owner_only": false })).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L1395 [cfg(test)] `from_value` in `an_older_native_store_first_opened_read_only_is_held_and_unchanged` — `let options: crate::keyword::KeywordOptions = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/page_body/derivation_sweep.rs`
- L399 [cfg(test)] `serde_value_function_argument` in `args` — `v: Value`. Coverage: **not_switched** — Page-body census candidate, but not one of the 11 changed Deserialize fields.
- L135 [production] `from_slice` in `scan` — `let d: DerivationRecord = serde_json::from_slice(value).map_err(StoreError::from)?;`. Coverage: **covered_stored_decode** — Stored DerivationRecord decode; its output/receipt fields are among the 11 changed fields.
- L400 [cfg(test)] `from_value` in `args` — `serde_json::from_value(v).unwrap()`. Coverage: **outside_narrow_scope** — Decode candidate in the page-body area, but not statically established as a decode of one of the 11 changed field-bearing records.

### `rust/crates/gbrain-store/src/page_body/health.rs`
- L82 [production] `serde_value_struct_field` in `Derivation` — `pub receipt: Value`. Coverage: **not_switched** — Page-body census candidate, but not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-store/src/page_body/purge_probe.rs`
- L199 [production] `serde_value_function_argument` in `nullable` — `value: &Value`. Coverage: **not_switched** — Page-body census candidate, but not one of the 11 changed Deserialize fields.
- L208 [production] `serde_value_function_argument` in `sql_text` — `value: &Value`. Coverage: **not_switched** — Page-body census candidate, but not one of the 11 changed Deserialize fields.
- L320 [production] `serde_value_function_argument` in `strings_of` — `value: &Value`. Coverage: **not_switched** — Page-body census candidate, but not one of the 11 changed Deserialize fields.
- L46 [production] `from_slice` in `for_each_source_text` — `let text = serde_json::from_slice::<TextRecord>(&value).map_err(StoreError::from)?;`. Coverage: **outside_narrow_scope** — Decode candidate in the page-body area, but not statically established as a decode of one of the 11 changed field-bearing records.
- L431 [production] `from_slice` in `probe_purge_derivations` — `serde_json::from_slice(value).map_err(StoreError::from)?;`. Coverage: **outside_narrow_scope** — Decode candidate in the page-body area, but not statically established as a decode of one of the 11 changed field-bearing records.
- L549 [cfg(test)] `from_slice` in `a_text_that_is_not_utf8_still_refuses_the_page_form_scan` — `let mut record: TextRecord = serde_json::from_slice(&value).unwrap();`. Coverage: **outside_narrow_scope** — Decode candidate in the page-body area, but not statically established as a decode of one of the 11 changed field-bearing records.

### `rust/crates/gbrain-store/src/page_body/purge_record.rs`
- L158 [production] `from_slice` in `backfill_source_index` — `match serde_json::from_slice::<SweepRecord>(v) {`. Coverage: **outside_narrow_scope** — Decode candidate in the page-body area, but not statically established as a decode of one of the 11 changed field-bearing records.
- L202 [production] `from_slice` in `judge_at_open` — `&mut |_, v| match serde_json::from_slice::<SweepRecord>(v) {`. Coverage: **outside_narrow_scope** — Decode candidate in the page-body area, but not statically established as a decode of one of the 11 changed field-bearing records.

### `rust/crates/gbrain-store/src/page_body/purge_sweep/tests/upgrade.rs`
- L167 [production] `from_value` in `after_the_upgrade_a_text_a_page_still_names_survives_the_sweep_and_the_delete` — `let deleted: Vec<String> = serde_json::from_value(swept["deleted"].clone()).unwrap();`. Coverage: **outside_narrow_scope** — Decode candidate in the page-body area, but not statically established as a decode of one of the 11 changed field-bearing records.
- L230 [production] `from_value` in `after_the_upgrade_a_text_a_page_still_names_survives_the_sweep_and_the_delete` — `let deleted: Vec<String> = serde_json::from_value(swept["deleted"].clone()).unwrap();`. Coverage: **outside_narrow_scope** — Decode candidate in the page-body area, but not statically established as a decode of one of the 11 changed field-bearing records.
- L308 [production] `from_slice` in `measure_the_format_25_upgrade` — `let mut row: serde_json::Value = serde_json::from_slice(&manifest_value).unwrap();`. Coverage: **outside_narrow_scope** — Decode candidate in the page-body area, but not statically established as a decode of one of the 11 changed field-bearing records.

### `rust/crates/gbrain-store/src/page_body/purge_sweep.rs`
- L179 [production] `from_slice` in `claim_chunk` — `let text = serde_json::from_slice::<TextRecord>(&value).map_err(StoreError::from)?;`. Coverage: **outside_narrow_scope** — Decode candidate in the page-body area, but not statically established as a decode of one of the 11 changed field-bearing records.
- L512 [cfg(test)] `from_value` in `add_page` — `&serde_json::from_value(json!({"type": "note", "title": slug})).unwrap(),`. Coverage: **outside_narrow_scope** — Decode candidate in the page-body area, but not statically established as a decode of one of the 11 changed field-bearing records.
- L523 [cfg(test)] `from_value` in `add_page` — `&serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Decode candidate in the page-body area, but not statically established as a decode of one of the 11 changed field-bearing records.
- L545 [cfg(test)] `from_value` in `add_page` — `serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Decode candidate in the page-body area, but not statically established as a decode of one of the 11 changed field-bearing records.
- L726 [cfg(test)] `from_value` in `closed_staging` — `&serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Decode candidate in the page-body area, but not statically established as a decode of one of the 11 changed field-bearing records.
- L753 [cfg(test)] `from_value` in `closed_staging` — `let admission: crate::journal::WriteAdmission = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Decode candidate in the page-body area, but not statically established as a decode of one of the 11 changed field-bearing records.

### `rust/crates/gbrain-store/src/page_body/segment_rewrite.rs`
- L31 [production] `serde_value_struct_field` in `SegmentedRewritePage` — `pub frontmatter: Value`. Coverage: **serialize_only_not_switched** — Serialize-only output field, not a Deserialize input or switched field.
- L34 [production] `serde_value_struct_field` in `SegmentedRewritePage` — `pub body_flags: Option<Value>`. Coverage: **serialize_only_not_switched** — Serialize-only output field, not a Deserialize input or switched field.
- L48 [production] `serde_value_struct_field` in `SegmentedGenerationLock` — `pub body_flags: Option<Value>`. Coverage: **serialize_only_not_switched** — Serialize-only output field, not a Deserialize input or switched field.
- L344 [cfg(test)] `from_value` in `setting_deleted_at_on_a_live_page_notes_it_for_the_sources_derivation_sweeps` — `&serde_json::from_value(serde_json::json!({ "requestId": "d0000000-0000-4000-8000-0000000000d1",`. Coverage: **outside_narrow_scope** — Decode candidate in the page-body area, but not statically established as a decode of one of the 11 changed field-bearing records.
- L368 [cfg(test)] `from_value` in `moving_the_deleted_at_of_an_already_deleted_page_notes_nothing` — `&serde_json::from_value(serde_json::json!({ "requestId": "d0000000-0000-4000-8000-0000000000d1",`. Coverage: **outside_narrow_scope** — Decode candidate in the page-body area, but not statically established as a decode of one of the 11 changed field-bearing records.

### `rust/crates/gbrain-store/src/page_body/segmented_embedding.rs`
- L74 [production] `serde_value_struct_field` in `LiveEmbedSegment` — `pub entry_state: Value`. Coverage: **not_switched** — Page-body census candidate, but not one of the 11 changed Deserialize fields.
- L92 [production] `serde_value_struct_field` in `RetiredChunkVector` — `pub token_count: Option<Value>`. Coverage: **not_switched** — Page-body census candidate, but not one of the 11 changed Deserialize fields.
- L455 [cfg(test)] `from_value` in `all` — `serde_json::from_value(json!({ "beforeChunkIndex": null, "limit": limit })).unwrap()`. Coverage: **outside_narrow_scope** — Decode candidate in the page-body area, but not statically established as a decode of one of the 11 changed field-bearing records.
- L485 [cfg(test)] `from_value` in `stale_rows_list_newest_first_and_an_install_needs_the_expected_input` — `serde_json::from_value(json!({ "beforeChunkIndex": 1, "limit": 10 })).unwrap();`. Coverage: **outside_narrow_scope** — Decode candidate in the page-body area, but not statically established as a decode of one of the 11 changed field-bearing records.
- L490 [cfg(test)] `from_value` in `stale_rows_list_newest_first_and_an_install_needs_the_expected_input` — `let only: SegmentedStaleRowsOpts = serde_json::from_value(`. Coverage: **outside_narrow_scope** — Decode candidate in the page-body area, but not statically established as a decode of one of the 11 changed field-bearing records.

### `rust/crates/gbrain-store/src/page_body/segmented_writes.rs`
- L35 [production] `serde_value_struct_field` in `SegmentedLivePageRow` — `pub body_flags: Option<Value>`. Coverage: **not_switched** — Page-body census candidate, but not one of the 11 changed Deserialize fields.
- L47 [production] `serde_value_struct_field` in `SegmentedProjectionPage` — `pub frontmatter: Value`. Coverage: **not_switched** — Page-body census candidate, but not one of the 11 changed Deserialize fields.
- L48 [production] `serde_value_struct_field` in `SegmentedProjectionPage` — `pub body_flags: Option<Value>`. Coverage: **not_switched** — Page-body census candidate, but not one of the 11 changed Deserialize fields.
- L62 [production] `serde_value_struct_field` in `SegmentedRechunkPage` — `pub frontmatter: Value`. Coverage: **not_switched** — Page-body census candidate, but not one of the 11 changed Deserialize fields.
- L64 [production] `serde_value_struct_field` in `SegmentedRechunkPage` — `pub body_flags: Option<Value>`. Coverage: **not_switched** — Page-body census candidate, but not one of the 11 changed Deserialize fields.
- L90 [production] `serde_value_struct_field` in `OccurrenceChunkRow` — `pub projected_byte_start: Option<Value>`. Coverage: **not_switched** — Page-body census candidate, but not one of the 11 changed Deserialize fields.
- L91 [production] `serde_value_struct_field` in `OccurrenceChunkRow` — `pub projected_byte_end: Option<Value>`. Coverage: **not_switched** — Page-body census candidate, but not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-store/src/page_body.rs`
- L189 [production] `serde_value_struct_field` in `ManifestRow` — `#[serde(default, deserialize_with = "crate::jsonb::plain::de_value")] pub entry_state: Value`. Coverage: **covered** — One of the 11 Deserialize-field switches in the narrow implementation scope.
- L191 [production] `serde_value_struct_field` in `ManifestRow` — `#[serde(default, deserialize_with = "crate::jsonb::plain::de_value")] pub protected_regions: Value`. Coverage: **covered** — One of the 11 Deserialize-field switches in the narrow implementation scope.
- L193 [production] `serde_value_struct_field` in `ManifestRow` — `#[serde(default, deserialize_with = "crate::jsonb::plain::de_value")] pub facts_slots: Value`. Coverage: **covered** — One of the 11 Deserialize-field switches in the narrow implementation scope.
- L197 [production] `serde_value_struct_field` in `ManifestRow` — `#[serde(default, deserialize_with = "crate::jsonb::plain::de_value")] pub outline: Value`. Coverage: **covered** — One of the 11 Deserialize-field switches in the narrow implementation scope.
- L228 [production] `serde_value_struct_field` in `BodyState` — `#[serde(default, deserialize_with = "crate::jsonb::plain::de_opt_value")] pub(crate) body_flags: Option<Value>`. Coverage: **covered** — One of the 11 Deserialize-field switches in the narrow implementation scope.
- L299 [production] `serde_value_struct_field` in `SegmentDerivationInput` — `#[serde(default, deserialize_with = "crate::jsonb::plain::de_value")] pub output: Value`. Coverage: **covered** — One of the 11 Deserialize-field switches in the narrow implementation scope.
- L301 [production] `serde_value_struct_field` in `SegmentDerivationInput` — `#[serde(default, deserialize_with = "crate::jsonb::plain::de_value")] pub receipt: Value`. Coverage: **covered** — One of the 11 Deserialize-field switches in the narrow implementation scope.
- L311 [production] `serde_value_struct_field` in `DerivationRecord` — `#[serde(deserialize_with = "crate::jsonb::plain::de_value")] output: Value`. Coverage: **covered** — One of the 11 Deserialize-field switches in the narrow implementation scope.
- L313 [production] `serde_value_struct_field` in `DerivationRecord` — `#[serde(deserialize_with = "crate::jsonb::plain::de_value")] receipt: Value`. Coverage: **covered** — One of the 11 Deserialize-field switches in the narrow implementation scope.
- L326 [production] `serde_value_struct_field` in `SegmentedPageMeta` — `#[serde(default, deserialize_with = "crate::jsonb::plain::de_opt_map")] pub frontmatter: Option<Map<String, Value>>`. Coverage: **covered** — One of the 11 Deserialize-field switches in the narrow implementation scope.
- L350 [production] `serde_value_struct_field` in `SegmentedBodyColumns` — `#[serde(default, deserialize_with = "crate::jsonb::plain::de_value")] pub body_flags: Value`. Coverage: **covered** — One of the 11 Deserialize-field switches in the narrow implementation scope.
- L506 [production] `serde_value_function_argument` in `body_error` — `detail: Value`. Coverage: **not_switched** — Page-body census candidate, but not one of the 11 changed Deserialize fields.
- L743 [production] `serde_value_function_argument` in `seed_body_state` — `columns: Value`. Coverage: **not_switched** — Page-body census candidate, but not one of the 11 changed Deserialize fields.
- L3102 [cfg(test)] `serde_value_function_argument` in `flip` — `extra: Value`. Coverage: **not_switched** — Page-body census candidate, but not one of the 11 changed Deserialize fields.
- L3143 [cfg(test)] `serde_value_function_argument` in `published_with` — `extra: Value`. Coverage: **not_switched** — Page-body census candidate, but not one of the 11 changed Deserialize fields.
- L3995 [cfg(test)] `serde_value_function_argument` in `sweep` — `options: Value`. Coverage: **not_switched** — Page-body census candidate, but not one of the 11 changed Deserialize fields.
- L719 [production] `from_slice` in `collect` — `match serde_json::from_slice::<T>(v) {`. Coverage: **partial_generic_decode** — Generic collect<T> can decode stored records, but this site does not statically establish an affected T/call path.
- L744 [production] `from_value` in `seed_body_state` — `let state: BodyState = serde_json::from_value(columns)`. Coverage: **covered_stored_decode** — Decodes BodyState; its body_flags field is among the 11 changed fields.
- L1003 [production] `from_slice` in `remove_source_rows` — `match serde_json::from_slice::<ManifestRow>(v) {`. Coverage: **covered_stored_decode** — Decodes ManifestRow; its four scoped JSON fields are among the 11 changed fields.
- L2873 [cfg(test)] `from_value` in `staging_input` — `serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Decode candidate in the page-body area, but not statically established as a decode of one of the 11 changed field-bearing records.
- L2924 [cfg(test)] `from_value` in `other_source` — `&serde_json::from_value(json!({"id": "other", "name": "other"})).unwrap(),`. Coverage: **outside_narrow_scope** — Decode candidate in the page-body area, but not statically established as a decode of one of the 11 changed field-bearing records.
- L3012 [cfg(test)] `from_value` in `deleting_a_source_refuses_while_another_page_names_its_text` — `let row: ManifestRow = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Decode candidate in the page-body area, but not statically established as a decode of one of the 11 changed field-bearing records.
- L3060 [cfg(test)] `from_value` in `staging` — `serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Decode candidate in the page-body area, but not statically established as a decode of one of the 11 changed field-bearing records.
- L3086 [cfg(test)] `from_value` in `row` — `serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Decode candidate in the page-body area, but not statically established as a decode of one of the 11 changed field-bearing records.
- L3117 [cfg(test)] `from_value` in `flip` — `serde_json::from_value(input).unwrap()`. Coverage: **outside_narrow_scope** — Decode candidate in the page-body area, but not statically established as a decode of one of the 11 changed field-bearing records.
- L3121 [cfg(test)] `from_value` in `chunk` — `serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Decode candidate in the page-body area, but not statically established as a decode of one of the 11 changed field-bearing records.
- L3147 [cfg(test)] `from_value` in `published_with` — `&serde_json::from_value(json!({"type": "note", "title": "A"})).unwrap(),`. Coverage: **outside_narrow_scope** — Decode candidate in the page-body area, but not statically established as a decode of one of the 11 changed field-bearing records.
- L3225 [cfg(test)] `from_value` in `a_segmented_page_snapshot_carries_its_body_generation_single_and_batched` — `&serde_json::from_value(json!({"type": "note", "title": "Shell"})).unwrap(),`. Coverage: **outside_narrow_scope** — Decode candidate in the page-body area, but not statically established as a decode of one of the 11 changed field-bearing records.
- L3284 [cfg(test)] `from_value` in `a_retention_purge_deletes_the_texts_only_the_purged_page_needed` — `&serde_json::from_value(json!({"type": "note", "title": "B"})).unwrap(),`. Coverage: **outside_narrow_scope** — Decode candidate in the page-body area, but not statically established as a decode of one of the 11 changed field-bearing records.
- L3320 [cfg(test)] `from_value` in `a_retention_purge_deletes_the_texts_only_the_purged_page_needed` — `.purge_deleted_pages(0.0, &serde_json::from_value(json!({})).unwrap())`. Coverage: **outside_narrow_scope** — Decode candidate in the page-body area, but not statically established as a decode of one of the 11 changed field-bearing records.
- L3340 [cfg(test)] `from_value` in `a_retention_purge_deletes_a_create_staging_at_the_purged_slug_and_its_texts` — `&serde_json::from_value(json!({"type": "note", "title": "B"})).unwrap(),`. Coverage: **outside_narrow_scope** — Decode candidate in the page-body area, but not statically established as a decode of one of the 11 changed field-bearing records.
- L3349 [cfg(test)] `from_value` in `a_retention_purge_deletes_a_create_staging_at_the_purged_slug_and_its_texts` — `let input: BodyStagingInput = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Decode candidate in the page-body area, but not statically established as a decode of one of the 11 changed field-bearing records.
- L3379 [cfg(test)] `from_value` in `a_retention_purge_deletes_a_create_staging_at_the_purged_slug_and_its_texts` — `.purge_deleted_pages(0.0, &serde_json::from_value(json!({})).unwrap())`. Coverage: **outside_narrow_scope** — Decode candidate in the page-body area, but not statically established as a decode of one of the 11 changed field-bearing records.
- L3409 [cfg(test)] `from_value` in `a_shell_holds_a_null_body_and_hash_until_a_flip_publishes_the_hash` — `&serde_json::from_value(json!({"type": "note", "title": "Shell"})).unwrap(),`. Coverage: **outside_narrow_scope** — Decode candidate in the page-body area, but not statically established as a decode of one of the 11 changed field-bearing records.
- L3628 [cfg(test)] `from_value` in `the_timeline_lead_is_the_one_a_flip_published_and_none_otherwise` — `&serde_json::from_value(json!({"type": "note", "title": "S"})).unwrap(),`. Coverage: **outside_narrow_scope** — Decode candidate in the page-body area, but not statically established as a decode of one of the 11 changed field-bearing records.
- L3997 [cfg(test)] `from_value` in `sweep` — `.sweep_segments(&serde_json::from_value(options).unwrap())`. Coverage: **outside_narrow_scope** — Decode candidate in the page-body area, but not statically established as a decode of one of the 11 changed field-bearing records.
- L4100 [cfg(test)] `from_value` in `a_request_held_staging_is_not_expired_and_keeps_its_staged_rows` — `let admission: crate::journal::WriteAdmission = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Decode candidate in the page-body area, but not statically established as a decode of one of the 11 changed field-bearing records.
- L4132 [cfg(test)] `from_value` in `a_request_inserted_through_the_persistence_api_keeps_its_staging` — `serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Decode candidate in the page-body area, but not statically established as a decode of one of the 11 changed field-bearing records.
- L4304 [cfg(test)] `from_value` in `a_shell_cannot_claim_an_origin_a_live_page_holds` — `&serde_json::from_value(`. Coverage: **outside_narrow_scope** — Decode candidate in the page-body area, but not statically established as a decode of one of the 11 changed field-bearing records.

### `rust/crates/gbrain-store/src/page_columns.rs`
- L19 [production] `serde_value_struct_field` in `PageColumns` — `page: &'a mut Map<String, Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L25 [production] `serde_value_function_argument` in `set` — `value: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L40 [production] `serde_value_function_argument` in `add_page_columns` — `page: &mut Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-store/src/page_embedding_budget.rs`
- L123 [production] `serde_value_function_argument` in `text_field` — `frontmatter: &Map<String, Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L441 [production] `Value::deserialize` in `deserialize` — `match Value::deserialize(d)? {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L630 [cfg(test)] `from_slice` in `every_f64_round_trips_bit_exact` — `serde_json::from_slice(&serde_json::to_vec(&row).unwrap()).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L639 [cfg(test)] `from_slice` in `a_record_with_plain_numbers_still_reads` — `let row: BudgetRecord = serde_json::from_slice(old).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/page_extraction_state.rs`
- L54 [production] `serde_value_struct_field` in `StateRecord` — `#[serde( default, skip_serializing_if = "Option::is_none", deserialize_with = "de_opt_value" )] input_truncated: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L182 [production] `serde_value_struct_field` in `CommitInput` — `/// The new receipt; `null` clears it. pub receipt: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L164 [production] `serde_value_function_argument` in `receipt_object` — `receipt: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L272 [production] `serde_value_function_argument` in `write_page_extraction_receipt` — `receipt: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L91 [production] `from_slice` in `all_states` — `let record = match serde_json::from_slice::<StateRecord>(value) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/page_mutation_reads.rs`
- L161 [cfg(test)] `from_value` in `the_three_reads_answer_as_their_sql_does` — `let source: SourceInput = serde_json::from_value(`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L248 [cfg(test)] `from_str` in `put` — `frontmatter: serde_json::from_str(frontmatter).ok(),`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L259 [cfg(test)] `from_value` in `member_policy` — `serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L271 [cfg(test)] `from_value` in `the_enforced_member_reads_answer_as_their_sql_does` — `serde_json::from_value(json!({ "id": "vault", "name": "vault" })).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L435 [cfg(test)] `from_value` in `hidden_slugs_read_archived_sources_and_soft_deleted_pages` — `serde_json::from_value(json!({ "id": "old", "name": "old" })).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/page_ops/relational.rs`
- L261 [cfg(test)] `from_value` in `page` — `let input: PageInput = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L265 [cfg(test)] `from_value` in `page` — `let options: PutPageOptions = serde_json::from_value(json!({})).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/page_ops/retrievals.rs`
- L77 [cfg(test)] `from_value` in `put` — `let input: PageInput = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/page_ops/stale_atoms.rs`
- L43 [production] `serde_value_function_argument` in `ck_text` — `record: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-store/src/page_ops.rs`
- L179 [production] `serde_value_function_argument` in `json_text` — `value: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L188 [production] `serde_value_function_argument` in `jsonb_text` — `value: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L1896 [cfg(test)] `serde_value_function_argument` in `put_fm` — `frontmatter: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L1920 [cfg(test)] `serde_value_function_argument` in `purged` — `options: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L1644 [cfg(test)] `from_value` in `put` — `let input: PageInput = serde_json::from_value(`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L1867 [cfg(test)] `from_value` in `revert_without_a_source_checks_only_the_pages_that_own_the_version` — `let other = serde_json::from_value(json!({"id": "other"})).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L1897 [cfg(test)] `from_value` in `put_fm` — `let input: PageInput = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L1922 [cfg(test)] `from_value` in `purged` — `.purge_deleted_pages(0.0, &serde_json::from_value(options).unwrap())`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/pages.rs`
- L140 [production] `serde_value_struct_field` in `PageRecord` — `/// Keys in jsonb order once read; Postgres's digits when f64 changed them (`jsonb_exact`). pub frontmatter: crate::jsonb_exact::Exact<Map<String, Value>>`. Coverage: **covered_scoped_decoder** — Only PageRecord.frontmatter is annotated with jsonb::plain::de_page_frontmatter: it captures RawValue text, plain-decodes the Map, and calls Exact::with_text; the Exact algorithm is unchanged.
- L183 [production] `serde_value_struct_field` in `PageRecord` — `/// The write origin JSON of the write that stamped the tier (`pages.write_origin`). `None` is /// NULL. [`write_page`] sets it. #[serde( default, skip_serializing_if = "Option::is_none", deserialize_with = "crate::jsonb::de_opt_value" )] pub write_origin: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L278 [production] `serde_value_struct_field` in `PageInput` — `pub frontmatter: Option<Map<String, Value>>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L470 [production] `serde_value_struct_field` in `VersionRecord` — `/// Keys in jsonb order once read; Postgres's digits when f64 changed them (`jsonb_exact`). pub frontmatter: crate::jsonb_exact::Exact<Map<String, Value>>`. Coverage: **unchanged_exact_outside_scope** — VersionRecord.frontmatter remains on jsonb_exact::Exact unchanged; not handled by de_page_frontmatter.
- L491 [production] `serde_value_struct_field` in `VersionRecord` — `/// The page's write origin when the snapshot was taken. #[serde( default, skip_serializing_if = "Option::is_none", deserialize_with = "crate::jsonb::de_opt_value" )] pub write_origin: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L2458 [production] `serde_value_struct_field` in `VersionPreimage` — `#[serde(deserialize_with = "crate::jsonb::de_map")] pub frontmatter: Map<String, Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L684 [production] `serde_value_function_argument` in `write_page_setting_trust` — `set: Option<(crate::trust::TrustTier, Option<Value>)>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L701 [production] `serde_value_function_argument` in `write_page_as` — `set: Option<(crate::trust::TrustTier, Option<Value>)>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L756 [production] `serde_value_function_argument` in `restore_page_trust_in` — `origin: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L797 [production] `serde_value_function_argument` in `stamp_page_trust` — `set: Option<(crate::trust::TrustTier, Option<Value>)>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L1591 [production] `serde_value_function_argument` in `add_body_generation` — `fields: &mut Map<String, Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L1017 [production] `from_slice` in `all_pages` — `match serde_json::from_slice::<PageRecord>(v) {`. Coverage: **partial_record_field_coverage** — Stored all_pages read: PageRecord.frontmatter is covered by de_page_frontmatter; remaining PageRecord fields are not part of this scoped decoder change. The same PageRecord decoder also applies on inline read routes.
- L2231 [production] `from_slice` in `get_versions` — `versions.push(serde_json::from_slice::<VersionRecord>(v).ok());`. Coverage: **unchanged_exact_outside_scope** — VersionRecord read remains unchanged; its Exact frontmatter and other Exact fields are not handled by de_page_frontmatter.
- L2310 [production] `from_slice` in `read_page_version_row` — `&mut |_, v| match serde_json::from_slice::<VersionRecord>(v) {`. Coverage: **unchanged_exact_outside_scope** — VersionRecord read remains unchanged; its Exact frontmatter and other Exact fields are not handled by de_page_frontmatter.
- L2401 [production] `from_str` in `restore_page_trust` — `Some(serde_json::from_str::<Value>(text).map_err(|e| {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L2529 [production] `from_slice` in `versions_of` — `match serde_json::from_slice::<VersionRecord>(v) {`. Coverage: **unchanged_exact_outside_scope** — VersionRecord read remains unchanged; its Exact frontmatter and other Exact fields are not handled by de_page_frontmatter.
- L2544 [production] `from_slice` in `version_generations` — `match serde_json::from_slice::<VersionRecord>(v) {`. Coverage: **unchanged_exact_outside_scope** — VersionRecord read remains unchanged; its Exact frontmatter and other Exact fields are not handled by de_page_frontmatter.
- L2563 [production] `from_slice` in `segmented_version_body_bytes` — `match serde_json::from_slice::<VersionRecord>(v) {`. Coverage: **unchanged_exact_outside_scope** — VersionRecord read remains unchanged; its Exact frontmatter and other Exact fields are not handled by de_page_frontmatter.
- L3049 [cfg(test)] `from_value` in `read_latest_version_id_at_tier_answers_the_newest_version_stamped_with_the_tier` — `serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L3104 [cfg(test)] `from_value` in `a_page_record_written_before_nullable_fields_reads_and_writes_back_unchanged` — `let page: PageRecord = serde_json::from_value(legacy.clone()).unwrap();`. Coverage: **partial_test_record_field_coverage** — Test decode of a PageRecord: frontmatter uses the scoped decoder; remaining record fields are unchanged.
- L3121 [cfg(test)] `from_value` in `a_page_record_written_before_nullable_fields_reads_and_writes_back_unchanged` — `let version: VersionRecord = serde_json::from_value(legacy_version.clone()).unwrap();`. Coverage: **unchanged_exact_outside_scope** — VersionRecord read remains unchanged; its Exact frontmatter and other Exact fields are not handled by de_page_frontmatter.
- L3139 [cfg(test)] `from_value` in `page_text_reads_null_as_empty_text_but_never_equals_it` — `serde_json::from_value::<PageText>(Value::Null).unwrap(),`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L3145 [cfg(test)] `from_value` in `page_text_reads_null_as_empty_text_but_never_equals_it` — `..serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L3535 [cfg(test)] `from_str` in `holders` — `serde_json::from_str(&error.message).unwrap()`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/people_promotions.rs`
- L12 [production] `serde_value_struct_field` in `Record` — `row: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L49 [production] `serde_value_function_argument` in `required` — `v: &'a Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L54 [production] `serde_value_function_argument` in `matches` — `row: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L54 [production] `serde_value_function_argument` in `matches` — `q: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L75 [production] `serde_value_function_argument` in `check_enum` — `v: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L85 [production] `serde_value_function_argument` in `read_people_promotion_receipt` — `q: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L96 [production] `serde_value_function_argument` in `list_pending_people_promotions` — `q: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L110 [production] `serde_value_function_argument` in `insert_people_promotion_receipt` — `input: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L170 [production] `serde_value_function_argument` in `patch_people_promotion_receipt` — `p: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L216 [production] `serde_value_function_argument` in `acquire_people_promotion_lease` — `q: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L233 [production] `serde_value_function_argument` in `release_people_promotion_lease` — `q: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L32 [production] `from_slice` in `rows` — `match serde_json::from_slice(value) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/persistence/checkpoint_rows.rs`
- L90 [production] `serde_value_function_argument` in `put_op_checkpoint_row` — `completed_keys: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L112 [production] `serde_value_function_argument` in `replace_op_checkpoint_row` — `expected: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L113 [production] `serde_value_function_argument` in `replace_op_checkpoint_row` — `completed_keys: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L58 [production] `from_slice` in `list_in` — `match serde_json::from_slice::<HousekeepingRow>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/persistence/checkpoint_validation.rs`
- L304 [cfg(test)] `serde_value_function_argument` in `records` — `rows: Vec<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L310 [cfg(test)] `serde_value_function_argument` in `with` — `value: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L306 [cfg(test)] `from_value` in `records` — `.map(|v| serde_json::from_value(v).expect("a request record"))`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/persistence/connector_attempts.rs`
- L41 [production] `serde_value_function_argument` in `has_no_stamp` — `keys: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L59 [production] `serde_value_function_argument` in `record_connector_sync_attempt_in` — `seed: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L82 [production] `serde_value_function_argument` in `first_field` — `value: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L94 [production] `serde_value_function_argument` in `write_connector_db_cursor_in` — `record: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L117 [production] `serde_value_function_argument` in `write_connector_db_cursor` — `record: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L126 [production] `serde_value_function_argument` in `record_connector_sync_attempt` — `seed: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-store/src/persistence/connector_orphans.rs`
- L88 [production] `from_slice` in `scan_op` — `match (fingerprint, serde_json::from_slice::<HousekeepingRow>(v)) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L177 [production] `from_slice` in `scan_state_op` — `match serde_json::from_slice::<HousekeepingRow>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/persistence/diagnostic_checkpoints.rs`
- L25 [production] `serde_value_function_argument` in `first_text` — `record: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L38 [production] `serde_value_function_argument` in `first` — `record: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-store/src/persistence/effect_scans.rs`
- L33 [production] `serde_value_function_argument` in `parked_targets` — `data: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L45 [production] `serde_value_function_argument` in `target_code` — `target: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-store/src/persistence/effect_worker.rs`
- L75 [production] `serde_value_function_argument` in `has_parked` — `data: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L88 [production] `serde_value_function_argument` in `without` — `data: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L101 [production] `serde_value_function_argument` in `with_key` — `data: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L101 [production] `serde_value_function_argument` in `with_key` — `value: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L112 [production] `serde_value_function_argument` in `merged` — `data: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L112 [production] `serde_value_function_argument` in `merged` — `patch: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L126 [production] `serde_value_function_argument` in `owner_key` — `stamp: Option<&Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L534 [production] `serde_value_function_argument` in `parked_with` — `data: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L229 [production] `from_str` in `claim_coalesced_git_effects_in` — `let owner: Value = serde_json::from_str(&input.owner_json)`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L338 [production] `from_str` in `claim_effect_in` — `let owner: Value = serde_json::from_str(&claim.owner_json)`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L386 [production] `from_str` in `json_param` — `serde_json::from_str(text)`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/persistence/effects.rs`
- L44 [production] `serde_value_struct_field` in `EffectRecord` — `#[serde(deserialize_with = "crate::jsonb::de_value")] pub data: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L56 [production] `serde_value_struct_field` in `EffectRecord` — `#[serde(default, deserialize_with = "crate::jsonb::de_opt_value")] pub outcome: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L58 [production] `serde_value_struct_field` in `EffectRecord` — `#[serde(default, deserialize_with = "crate::jsonb::de_opt_value")] pub recovery: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L61 [production] `serde_value_struct_field` in `EffectRecord` — `#[serde(default, deserialize_with = "crate::jsonb::de_opt_value")] pub claim_owner: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L103 [production] `serde_value_struct_field` in `QueuedEffect` — `pub data: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L410 [production] `serde_value_struct_field` in `WithdrawalEffectsSpec` — `pub data: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L170 [production] `from_slice` in `request_effects` — `match serde_json::from_slice::<EffectRecord>(value) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L199 [production] `from_slice` in `for_each_effect` — `let entry = serde_json::from_slice::<OrderEntry>(value).map_err(|e| {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L664 [cfg(test)] `from_value` in `the_owner_binding_is_the_owner_hosts_local_path_or_null` — `serde_json::from_value(json!({ "id": id, "ownerHostId": owner, "state": "active" }))`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L670 [cfg(test)] `from_value` in `the_owner_binding_is_the_owner_hosts_local_path_or_null` — `serde_json::from_value(json!({ "worktreeId": w, "hostId": host, "localPath": path, "coordinationPath": "/c" })).unwrap()`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/persistence/embedding_candidates.rs`
- L36 [production] `serde_value_function_argument` in `effect_chars` — `data: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-store/src/persistence/git_durability.rs`
- L402 [production] `serde_value_function_argument` in `requeue_parked_effect_in` — `data: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-store/src/persistence/git_effects.rs`
- L226 [cfg(test)] `serde_value_function_argument` in `effect` — `data: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L169 [production] `from_str` in `git_effect_write_in` — `let outcome: Value = serde_json::from_str(outcome_json).map_err(|e| {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/persistence/graduation_blockers.rs`
- L33 [production] `serde_value_function_argument` in `has_recovery` — `value: Option<&Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-store/src/persistence/group_publish_store.rs`
- L63 [production] `serde_value_struct_field` in `RecoveryMember` — `pub record: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L71 [production] `serde_value_struct_field` in `ResolvedRecovery` — `pub record: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L154 [production] `serde_value_function_argument` in `text` — `v: Option<&Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L162 [production] `serde_value_function_argument` in `is_string` — `v: Option<&Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L215 [production] `from_str` in `stamped` — `let mut phase: Value = serde_json::from_str(stamp)`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L514 [production] `from_str` in `group_write_in` — `let completed: Value = serde_json::from_str(doc)`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L528 [production] `from_str` in `group_write_in` — `serde_json::from_str::<Value>(doc)`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L552 [production] `from_str` in `group_write_in` — `let outcome: Value = serde_json::from_str(&m.outcome)`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/persistence/head_blocker.rs`
- L99 [production] `serde_value_function_argument` in `some_or_null` — `rows: Vec<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L326 [cfg(test)] `from_value` in `admit` — `let input: crate::persistence::WriteRequestInsert = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L342 [cfg(test)] `from_value` in `world` — `let worktree = serde_json::from_value(`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L352 [cfg(test)] `from_value` in `probe` — `serde_json::from_value(json!({ "ids": ids, "hostId": host, "priority": priority }))`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L420 [cfg(test)] `from_value` in `a_fence_a_recovery_a_mirror_and_a_running_write_are_named_on_the_head` — `let refresh: RefreshRecord = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/persistence/housekeeping.rs`
- L92 [production] `serde_value_struct_field` in `HousekeepingRow` — `#[serde(deserialize_with = "crate::jsonb::de_value")] pub(crate) completed_keys: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L54 [production] `serde_value_function_argument` in `jsonb_has` — `v: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L64 [production] `serde_value_function_argument` in `jsonb_bytes` — `v: Option<&Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-store/src/persistence/identity_downgrade.rs`
- L51 [production] `serde_value_struct_field` in `Open` — `record: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L40 [production] `serde_value_function_argument` in `field_text` — `record: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L95 [production] `serde_value_function_argument` in `open_record` — `completed_keys: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L68 [production] `from_slice` in `op_rows` — `match serde_json::from_slice::<HousekeepingRow>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L138 [production] `from_slice` in `live_slugs_at` — `match serde_json::from_slice::<PageRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/persistence/idle_probe.rs`
- L59 [production] `serde_value_function_argument` in `projection_work` — `rows: &[Value]`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L317 [cfg(test)] `from_value` in `probe` — `let spec: super::IdleProbeSpec = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L328 [cfg(test)] `from_value` in `a_queued_effect_is_work_until_effects_are_paused` — `let input: crate::persistence::WriteRequestInsert = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L339 [cfg(test)] `from_value` in `a_queued_effect_is_work_until_effects_are_paused` — `let effects: crate::persistence::PublicationEffectsSpec = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L346 [cfg(test)] `from_value` in `a_queued_effect_is_work_until_effects_are_paused` — `serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L366 [cfg(test)] `from_value` in `a_running_write_is_no_claimable_work` — `let input: crate::persistence::WriteRequestInsert = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/persistence/journal_redaction.rs`
- L67 [production] `serde_value_function_argument` in `lowered` — `value: Option<&Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-store/src/persistence/lane_head_tests.rs`
- L32 [cfg(test)] `serde_value_function_argument` in `admit_intent` — `intent: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L70 [cfg(test)] `serde_value_function_argument` in `spec` — `extra: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L34 [cfg(test)] `from_value` in `admit_intent` — `let input: WriteRequestInsert = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L75 [cfg(test)] `from_value` in `spec` — `serde_json::from_value(v).unwrap()`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L85 [cfg(test)] `from_value` in `stamp` — `serde_json::from_value(json!({ "id": id, "token": TOKEN, "leaseMs": 30000.0, "phaseJson": "{\"phase\":\"preparing\"}" })).unwrap()`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L172 [cfg(test)] `from_value` in `only_a_row_of_this_run_that_heads_its_own_group_on_this_hosts_active_worktree_is_a_head` — `&serde_json::from_value(`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L261 [cfg(test)] `from_value` in `a_fence_a_withdrawal_mirror_a_recovering_effect_and_a_backoff_hold_the_head` — `let spec: PublicationEffectsSpec = serde_json::from_value(json!({ "requestId": row_id, "revision": null, "sourceId": "default",`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L407 [cfg(test)] `from_value` in `a_released_write_is_reclaimed_only_while_queued_without_a_recovery_and_past_its_backoff` — `&serde_json::from_value(json!({ "id": "nope", "token": TOKEN, "leaseMs": 1.0 }))`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L424 [cfg(test)] `from_value` in `an_effect_is_claimed_for_recovery_only_while_it_holds_a_recovery_record` — `let queued: PublicationEffectsSpec = serde_json::from_value(json!({ "requestId": row_id, "revision": null, "sourceId": "default",`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L482 [cfg(test)] `from_value` in `a_transient_interruption_is_charged_to_the_claim_that_holds_it_and_schedules_the_backoff` — `serde_json::from_value(`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L554 [cfg(test)] `from_value` in `long_stamp` — `serde_json::from_value(json!({ "id": id, "token": TOKEN, "leaseMs": 1e30, "phaseJson": null }))`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L580 [cfg(test)] `from_value` in `a_lease_no_timestamp_can_hold_refuses_every_claim_before_anything_changes` — `s.group_write(&serde_json::from_value(renew).unwrap())`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L601 [cfg(test)] `from_value` in `a_follower_claim_with_a_lease_no_timestamp_can_hold_refuses_and_claims_nothing` — `.group_write(&serde_json::from_value(claim).unwrap())`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/persistence/lease_order_tests.rs`
- L27 [cfg(test)] `serde_value_function_argument` in `head` — `holder: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L14 [cfg(test)] `from_value` in `admit` — `let input: WriteRequestInsert = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L28 [cfg(test)] `from_value` in `head` — `let spec: ClaimableSpec = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L104 [cfg(test)] `from_value` in `a_bad_host_or_pid_refuses_as_the_casts_do` — `let spec = |v: Value| serde_json::from_value::<ClaimableSpec>(v).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/persistence/managed_connector_store.rs`
- L47 [production] `serde_value_function_argument` in `element_texts` — `v: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L78 [production] `serde_value_function_argument` in `opt_uuid` — `p: &[Value]`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L83 [production] `serde_value_function_argument` in `uuids` — `p: &[Value]`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L97 [production] `serde_value_function_argument` in `jsonb_has_key` — `data: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L108 [production] `serde_value_function_argument` in `targets_slug` — `data: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L129 [production] `serde_value_function_argument` in `read` — `p: &[Value]`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L403 [production] `serde_value_function_argument` in `write` — `p: &[Value]`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-store/src/persistence/managed_connector_store_tests.rs`
- L67 [cfg(test)] `serde_value_function_argument` in `effect` — `data: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L76 [cfg(test)] `serde_value_function_argument` in `rows` — `params: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L84 [cfg(test)] `serde_value_function_argument` in `ids` — `found: &[Value]`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L32 [cfg(test)] `from_value` in `admit` — `let input: WriteRequestInsert = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L68 [cfg(test)] `from_value` in `effect` — `let spec: super::PublicationEffectsSpec = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/persistence/managed_sync_run_store.rs`
- L56 [production] `serde_value_function_argument` in `of` — `p: &[Value]`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L93 [production] `serde_value_function_argument` in `unfinished_page_request` — `p: &[Value]`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L152 [production] `serde_value_function_argument` in `read` — `p: &[Value]`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L329 [production] `serde_value_function_argument` in `refused_checkpoint` — `p: &[Value]`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L374 [production] `serde_value_function_argument` in `write` — `p: &[Value]`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-store/src/persistence/managed_sync_status.rs`
- L43 [production] `serde_value_function_argument` in `is_text` — `v: &Option<&Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L114 [production] `serde_value_function_argument` in `freshness_aggregate` — `p: &[Value]`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L205 [production] `serde_value_function_argument` in `read` — `p: &[Value]`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L495 [production] `serde_value_function_argument` in `write` — `p: &[Value]`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L584 [cfg(test)] `serde_value_function_argument` in `request` — `extra: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L118 [production] `from_str` in `freshness_aggregate` — `let times: Value = serde_json::from_str(&text(p, 3)?)`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L352 [production] `from_value` in `read` — `let rules: KnockOnRules = serde_json::from_value(param(p, 1)?.clone())`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L571 [cfg(test)] `from_value` in `rules` — `serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L595 [cfg(test)] `from_value` in `request` — `serde_json::from_value(record).unwrap()`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/persistence/managed_sync_store.rs`
- L59 [production] `serde_value_function_argument` in `param` — `p: &[Value]`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L64 [production] `serde_value_function_argument` in `text` — `p: &[Value]`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L72 [production] `serde_value_function_argument` in `opt_text` — `p: &[Value]`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L80 [production] `serde_value_function_argument` in `texts` — `p: &[Value]`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L96 [production] `serde_value_function_argument` in `opt_texts` — `p: &[Value]`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L104 [production] `serde_value_function_argument` in `big` — `value: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L117 [production] `serde_value_function_argument` in `opt_big` — `p: &[Value]`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L125 [production] `serde_value_function_argument` in `jsonb_param` — `p: &[Value]`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L188 [production] `serde_value_function_argument` in `put_row` — `completed_keys: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L240 [production] `serde_value_function_argument` in `rows` — `items: Vec<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L250 [production] `serde_value_function_argument` in `sync_store_rows` — `params: &[Value]`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L283 [production] `serde_value_function_argument` in `sync_store_write` — `params: &[Value]`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L304 [production] `serde_value_function_argument` in `run_read` — `p: &[Value]`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L1586 [production] `serde_value_function_argument` in `pass_idle_probe` — `p: &[Value]`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L1657 [production] `serde_value_function_argument` in `revision_attestations` — `p: &[Value]`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L1716 [production] `serde_value_function_argument` in `file_removing_deletes` — `p: &[Value]`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L1778 [production] `serde_value_function_argument` in `tail_slugs` — `p: &[Value]`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L1846 [production] `serde_value_function_argument` in `run_write` — `p: &[Value]`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L2107 [production] `serde_value_function_argument` in `failure_record` — `p: &[Value]`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L2168 [production] `serde_value_function_argument` in `append_tail` — `item: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L127 [production] `from_str` in `jsonb_param` — `serde_json::from_str(&raw)`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L144 [production] `from_slice` in `op_rows` — `serde_json::from_slice::<HousekeepingRow>(v),`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L524 [production] `from_slice` in `run_read` — `match serde_json::from_slice::<TimelineRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/persistence/noop_settle.rs`
- L46 [production] `serde_value_function_argument` in `page_id_of` — `data: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-store/src/persistence/notifier.rs`
- L361 [production] `from_slice` in `read_notifier_sources_in` — `match serde_json::from_slice::<NotifierSourceRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L577 [production] `from_slice` in `has_notifier_coverage_in` — `match serde_json::from_slice::<NotifierSourceRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L626 [production] `from_slice` in `scan_markers` — `match serde_json::from_slice::<WantedMarkerRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/persistence/op_checkpoint.rs`
- L560 [production] `serde_value_struct_field` in `Parent` — `first: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L190 [production] `serde_value_function_argument` in `json_has_nul` — `value: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L298 [production] `serde_value_function_argument` in `write_op_checkpoint_records_in` — `rows: &[(String, Value)]`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L331 [production] `serde_value_function_argument` in `write_op_checkpoint_record_in` — `completed: Option<&Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L364 [production] `serde_value_function_argument` in `insert_op_checkpoint_if_absent_in` — `completed: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L383 [production] `serde_value_function_argument` in `upsert_fence_trend_run_record_in` — `record: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L417 [production] `serde_value_function_argument` in `counter_text` — `first: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L484 [production] `serde_value_function_argument` in `replace_op_checkpoint_at_version_in` — `completed: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L824 [production] `serde_value_function_argument` in `write_op_checkpoint_doc` — `doc: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L826 [production] `serde_value_function_argument` in `has_nul` — `v: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L871 [production] `serde_value_function_argument` in `write_op_checkpoint_record` — `completed: Option<&Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L881 [production] `serde_value_function_argument` in `insert_op_checkpoint_if_absent` — `completed: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L893 [production] `serde_value_function_argument` in `upsert_fence_trend_run_record` — `record: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L908 [production] `serde_value_function_argument` in `replace_op_checkpoint_at_version` — `completed: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L954 [production] `serde_value_function_argument` in `write_op_checkpoint_records` — `rows: &[(String, Value)]`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L269 [production] `from_slice` in `list_op_checkpoint_records_in` — `match (fingerprint, serde_json::from_slice::<HousekeepingRow>(v)) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L685 [production] `from_slice` in `purge_stale_checkpoints_in` — `let Ok(row) = serde_json::from_slice::<HousekeepingRow>(v) else {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L785 [production] `from_slice` in `record_atom_generation_bump` — `match (std::str::from_utf8(&k[prefix.len()..]), serde_json::from_slice::<HousekeepingRow>(v)) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L1245 [cfg(test)] `from_value` in `the_purge_keeps_a_sync_delete_tombstone_while_its_page_has_the_recorded_deleted_at` — `let input: PageInput = serde_json::from_value(`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/persistence/origin_holds.rs`
- L39 [production] `serde_value_function_argument` in `has_nul` — `v: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L57 [production] `serde_value_function_argument` in `field_text` — `doc: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L106 [production] `serde_value_function_argument` in `upsert_derived_origin_park` — `park: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-store/src/persistence/pass_blockers.rs`
- L213 [cfg(test)] `serde_value_function_argument` in `admit` — `intent: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L214 [cfg(test)] `from_value` in `admit` — `let input: WriteRequestInsert = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/persistence/projection_queue.rs`
- L548 [production] `serde_value_function_argument` in `window_row` — `high_water: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L1194 [cfg(test)] `serde_value_function_argument` in `pending` — `filter: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L139 [production] `from_slice` in `decode_job` — `Some(b'{') => return Ok(serde_json::from_slice(value)?),`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L1195 [cfg(test)] `from_value` in `pending` — `let filter: SegmentedProjectionFilter = serde_json::from_value(filter).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L1229 [cfg(test)] `from_value` in `rebuild_progress_starts_at_the_oldest_activation_job` — `serde_json::from_value(json!({ "sourceId": "elsewhere" })).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/persistence/projection_rebuild.rs`
- L690 [cfg(test)] `serde_value_function_argument` in `filter` — `v: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L694 [cfg(test)] `serde_value_function_argument` in `slugs` — `rows: &[Value]`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L691 [cfg(test)] `from_value` in `filter` — `serde_json::from_value(v).unwrap()`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L714 [cfg(test)] `from_value` in `an_image_page_is_sealable_only_with_the_importer_chunk_at_the_safe_fence` — `let c: crate::chunks::ChunkInput = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L751 [cfg(test)] `from_value` in `the_drain_reads_count_the_queue_and_list_its_rows` — `serde_json::from_value(json!({ "sourceId": "other" })).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/persistence/publication.rs`
- L142 [production] `serde_value_function_argument` in `same_uuid` — `v: Option<&Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L147 [production] `serde_value_function_argument` in `has_recovery` — `v: &Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L152 [production] `serde_value_function_argument` in `bigint` — `v: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L184 [production] `serde_value_function_argument` in `set_recovery` — `recovery: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L490 [cfg(test)] `serde_value_function_argument` in `record` — `extra: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L523 [cfg(test)] `serde_value_function_argument` in `write` — `what: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L528 [cfg(test)] `serde_value_function_argument` in `rows` — `what: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L500 [cfg(test)] `from_value` in `record` — `serde_json::from_value(row).unwrap()`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L524 [cfg(test)] `from_value` in `write` — `s.publication_journal_write(&serde_json::from_value(what).unwrap())`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L529 [cfg(test)] `from_value` in `rows` — `s.publication_journal_rows(&serde_json::from_value(what).unwrap())`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L636 [cfg(test)] `from_value` in `a_terminal_request_clears_only_its_exact_recovery_and_releases_its_bytes` — `&serde_json::from_value(json!({ "recovery_bytes": 40 })).unwrap(),`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L652 [cfg(test)] `from_value` in `a_terminal_request_clears_only_its_exact_recovery_and_releases_its_bytes` — `&serde_json::from_value(`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L711 [cfg(test)] `from_value` in `a_held_write_waits_on_the_import_its_source_has_not_landed` — `serde_json::from_value(json!({ "id": "work", "name": "work", "config": {} })).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/persistence/purge_effects.rs`
- L30 [production] `serde_value_struct_field` in `PurgeGitEffectRow` — `pub data: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L87 [production] `serde_value_function_argument` in `field_text` — `data: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L105 [production] `serde_value_function_argument` in `has_nul` — `value: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L157 [production] `from_str` in `set_purge_effect_data` — `let data: Value = serde_json::from_str(&a.data).map_err(|e| {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/persistence/receipt_compaction.rs`
- L55 [production] `serde_value_function_argument` in `arrow` — `value: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L61 [production] `serde_value_function_argument` in `in_open_sync` — `runs: &[Value]`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L61 [production] `serde_value_function_argument` in `in_open_sync` — `passes: &[Value]`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L66 [production] `serde_value_function_argument` in `in_open_run` — `runs: &[Value]`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L77 [production] `serde_value_function_argument` in `in_open_pass` — `passes: &[Value]`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-store/src/persistence/refresh_store.rs`
- L195 [production] `serde_value_function_argument` in `merge_outcome` — `left: &mut Map<String, Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L195 [production] `serde_value_function_argument` in `merge_outcome` — `right: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-store/src/persistence/retention_purge.rs`
- L158 [production] `serde_value_function_argument` in `jsonb_concat` — `left: Option<&Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L158 [production] `serde_value_function_argument` in `jsonb_concat` — `right: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L96 [production] `from_slice` in `records` — `match (fingerprint, serde_json::from_slice::<HousekeepingRow>(v)) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L348 [production] `from_str` in `record_purge_failure_record` — `let first: Value = serde_json::from_str(&row.first).map_err(|_| {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/persistence/sync_conversions.rs`
- L22 [production] `serde_value_function_argument` in `jsonb_concat` — `a: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L22 [production] `serde_value_function_argument` in `jsonb_concat` — `b: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L55 [production] `serde_value_function_argument` in `record_sync_conversion_in` — `conversion: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L91 [production] `serde_value_function_argument` in `record_sync_conversion` — `conversion: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-store/src/persistence/sync_pass_pages.rs`
- L42 [production] `serde_value_struct_field` in `SyncImportPageQuery` — `pub expected: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L85 [production] `serde_value_struct_field` in `Record` — `parser: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L58 [production] `serde_value_function_argument` in `jsonb_equal` — `a: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L58 [production] `serde_value_function_argument` in `jsonb_equal` — `b: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L108 [production] `serde_value_function_argument` in `arrow_text` — `value: Option<&Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L338 [cfg(test)] `serde_value_function_argument` in `query` — `expected: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-store/src/persistence/sync_run_reads.rs`
- L49 [production] `serde_value_function_argument` in `arrow_text` — `value: Option<&Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-store/src/persistence/topology.rs`
- L34 [production] `serde_value_struct_field` in `TopologyChangeRecord` — `#[serde(default, deserialize_with = "crate::jsonb::de_opt_value")] pub(crate) recovery: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L39 [production] `serde_value_struct_field` in `TopologyChangeRecord` — `#[serde(default, deserialize_with = "crate::jsonb::de_opt_value")] pub(crate) outcome: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L59 [production] `serde_value_struct_field` in `TopologyChangeInsert` — `#[serde(default)] pub recovery: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L66 [production] `serde_value_struct_field` in `TopologyChangeInsert` — `#[serde(default)] pub outcome: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L622 [cfg(test)] `serde_value_function_argument` in `change` — `recovery: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L635 [cfg(test)] `serde_value_function_argument` in `ids` — `rows: &[Value]`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L116 [production] `from_slice` in `all_change_records` — `match serde_json::from_slice::<TopologyChangeRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L163 [production] `from_slice` in `retire_requests_in` — `match serde_json::from_slice::<TopologyChangeRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L320 [production] `from_slice` in `topology_recoveries` — `rows.push(serde_json::from_slice::<TopologyChangeRecord>(v));`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L354 [production] `from_slice` in `topology_recoveries_of_host` — `rows.push(serde_json::from_slice::<TopologyChangeRecord>(v));`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L395 [production] `from_slice` in `topology_capacity_days` — `rows.push(serde_json::from_slice::<TopologyChangeRecord>(v));`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L440 [production] `from_slice` in `all_changes` — `rows.push(serde_json::from_slice::<TopologyChangeRecord>(v));`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L550 [production] `from_slice` in `read_topology_change_digest` — `match serde_json::from_slice::<TopologyChangeRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L577 [production] `from_slice` in `topology_terminal_bytes` — `rows.push(serde_json::from_slice::<TopologyChangeRecord>(v));`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L623 [cfg(test)] `from_value` in `change` — `let input: TopologyChangeInsert = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/persistence/topology_store.rs`
- L327 [production] `serde_value_function_argument` in `object` — `value: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L810 [production] `serde_value_function_argument` in `hold_for_owner_only` — `config: &serde_json::Map<String, Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L823 [production] `serde_value_function_argument` in `hold_for_config` — `config: &serde_json::Map<String, Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L1323 [production] `serde_value_function_argument` in `jsonb_concat` — `base: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L1323 [production] `serde_value_function_argument` in `jsonb_concat` — `extra: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-store/src/persistence/trust_scan_cursor.rs`
- L44 [production] `serde_value_function_argument` in `write_trust_scan_cursor_in` — `completed: Vec<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L63 [production] `serde_value_function_argument` in `write_trust_scan_cursor` — `completed: Vec<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-store/src/persistence/upkeep.rs`
- L86 [production] `serde_value_function_argument` in `arg` — `args: &'a [Value]`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L91 [production] `serde_value_function_argument` in `text_arg` — `args: &[Value]`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L98 [production] `serde_value_function_argument` in `opt_text_arg` — `args: &[Value]`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L108 [production] `serde_value_function_argument` in `texts_arg` — `args: &[Value]`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L114 [production] `serde_value_function_argument` in `bigint_arg` — `args: &[Value]`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L134 [production] `serde_value_function_argument` in `id_arg` — `args: &[Value]`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L270 [production] `serde_value_function_argument` in `persistence_upkeep` — `args: &[Value]`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L109 [production] `from_value` in `texts_arg` — `serde_json::from_value(arg(args, at, op)?.clone())`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L388 [production] `from_str` in `persistence_upkeep` — `let data: Value = serde_json::from_str(&data_text)`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L509 [production] `from_str` in `persistence_upkeep` — `let targets: Value = serde_json::from_str(&text_arg(args, 2, op)?)`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/persistence/worktree_admission.rs`
- L49 [production] `serde_value_struct_field` in `RefreshRecord` — `#[serde(default)] pub(crate) outcome: Map<String, Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L57 [production] `serde_value_struct_field` in `RefreshRecord` — `#[serde(default, flatten)] pub(crate) extra: Map<String, Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L443 [cfg(test)] `serde_value_function_argument` in `deferred` — `extra: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L80 [production] `from_slice` in `all_refreshes` — `match serde_json::from_slice::<RefreshRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L444 [cfg(test)] `from_value` in `deferred` — `let mut row: RequestRecord = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L654 [cfg(test)] `from_value` in `deferred_insert` — `let input: crate::persistence::WriteRequestInsert = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/persistence/worktree_claim_tests.rs`
- L52 [cfg(test)] `serde_value_function_argument` in `effect` — `data: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L93 [cfg(test)] `serde_value_function_argument` in `spec` — `extra: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L657 [cfg(test)] `serde_value_function_argument` in `probe` — `extra: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L30 [cfg(test)] `from_value` in `admit` — `let input: WriteRequestInsert = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L57 [cfg(test)] `from_value` in `effect` — `let spec: PublicationEffectsSpec = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L98 [cfg(test)] `from_value` in `spec` — `serde_json::from_value(v).unwrap()`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L124 [cfg(test)] `from_value` in `an_insert_naming_a_worktree_needs_its_row` — `let input: WriteRequestInsert = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L664 [cfg(test)] `from_value` in `probe` — `let spec: super::idle_probe::IdleProbeSpec = serde_json::from_value(v).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/persistence/worktree_rows.rs`
- L139 [production] `serde_value_function_argument` in `put` — `v: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L80 [production] `from_slice` in `read_row` — `Some(bytes) => serde_json::from_slice(&bytes).map(Some).map_err(|_| {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L234 [cfg(test)] `from_value` in `the_reader_reads_the_rows_the_binding_inserts_write` — `serde_json::from_value(serde_json::json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L239 [cfg(test)] `from_value` in `the_reader_reads_the_rows_the_binding_inserts_write` — `let bare: crate::persistence::WorktreeInsert = serde_json::from_value(serde_json::json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L249 [cfg(test)] `from_value` in `the_reader_reads_the_rows_the_binding_inserts_write` — `serde_json::from_value(serde_json::json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L285 [production] `from_slice` in `list_source_bindings` — `match serde_json::from_slice::<SourceBindingRow>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/persistence/worktrees/release.rs`
- L188 [production] `serde_value_function_argument` in `has_value` — `v: &Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L193 [production] `serde_value_function_argument` in `has_settled` — `data: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L228 [production] `serde_value_function_argument` in `with_roots` — `row: impl Fn(Value) -> Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L524 [production] `from_slice` in `SourceOf` — `&mut |_, v| match serde_json::from_slice::<SourceOf>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/persistence/worktrees.rs`
- L72 [production] `serde_value_struct_field` in `WorktreeRecord` — `#[serde(default)] pub(super) manifest: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L124 [production] `serde_value_struct_field` in `WorktreeInsert` — `#[serde(default)] pub manifest: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L231 [production] `serde_value_function_argument` in `prepared_at` — `manifest: &Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L707 [production] `serde_value_function_argument` in `kind_text` — `config: &serde_json::Map<String, Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L716 [production] `serde_value_function_argument` in `agg` — `rows: Vec<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L866 [production] `serde_value_function_argument` in `mark_worktree_draining_in` — `manifest: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L1120 [production] `serde_value_function_argument` in `mark_worktree_draining` — `manifest: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L190 [production] `from_slice` in `scan_records` — `match serde_json::from_slice::<T>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/persistence/write_claim_terms.rs`
- L63 [production] `serde_value_function_argument` in `mirror_covers` — `data: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L88 [production] `serde_value_function_argument` in `seen_bigint` — `v: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L105 [production] `serde_value_function_argument` in `check_seen` — `v: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-store/src/persistence/writer_status_queue.rs`
- L329 [production] `serde_value_function_argument` in `hold_int` — `first: Option<&Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-store/src/persistence.rs`
- L813 [production] `serde_value_struct_field` in `WriteRequestInsert` — `#[serde(default)] pub topology_generation: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L816 [production] `serde_value_struct_field` in `WriteRequestInsert` — `#[serde(default)] pub intent: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L818 [production] `serde_value_struct_field` in `WriteRequestInsert` — `#[serde(default)] pub authority: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L1081 [production] `serde_value_struct_field` in `WriteCompletion` — `#[serde(default)] pub outcome: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L1090 [production] `serde_value_struct_field` in `WriteCompletion` — `#[serde(default)] pub error_detail: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L1493 [production] `serde_value_struct_field` in `ClaimableSpec` — `pub sync_seen: Map<String, Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L250 [production] `serde_value_function_argument` in `fill_request_columns` — `row: &mut Map<String, Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L250 [production] `serde_value_function_argument` in `fill_request_columns` — `extra: &Map<String, Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L300 [production] `serde_value_function_argument` in `json_text` — `v: Option<&Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L324 [production] `serde_value_function_argument` in `sync_kind` — `intent: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L494 [production] `serde_value_function_argument` in `text_bytes` — `value: Option<&Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L836 [production] `serde_value_function_argument` in `bigint_param` — `v: &Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L401 [production] `from_str` in `jsonb_param` — `Some(t) => serde_json::from_str(t)`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L416 [production] `from_slice` in `all_requests` — `match serde_json::from_slice::<RequestRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L757 [production] `from_slice` in `all_counters` — `serde_json::from_slice::<CounterRecord>(v),`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/pg_input.rs`
- L40 [production] `serde_value_function_argument` in `json_holds_nul` — `v: &serde_json::Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-store/src/purge_version_bodies.rs`
- L77 [production] `from_slice` in `list_purge_version_bodies` — `match serde_json::from_slice::<PageRef>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L95 [production] `from_slice` in `list_purge_version_bodies` — `let v = match serde_json::from_slice::<VersionRecord>(bytes) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/raw_files/ops.rs`
- L79 [production] `serde_value_function_argument` in `merged_metadata` — `stored: &Exact<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L79 [production] `serde_value_function_argument` in `merged_metadata` — `new: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L387 [production] `serde_value_function_argument` in `claim_file_page` — `page_id: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-store/src/raw_files.rs`
- L106 [production] `serde_value_struct_field` in `RawRecord` — `/// Keys in jsonb order once read; Postgres's digits when f64 changed them (`jsonb_exact`). pub data: crate::jsonb_exact::Exact<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L133 [production] `serde_value_struct_field` in `FileRecord` — `pub metadata: crate::jsonb_exact::Exact<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L174 [production] `serde_value_struct_field` in `FileSpec` — `pub page_id: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L178 [production] `serde_value_struct_field` in `FileSpec` — `pub size_bytes: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L190 [production] `serde_value_function_argument` in `has_nul` — `value: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L216 [production] `serde_value_function_argument` in `jsonb_order` — `value: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L240 [production] `serde_value_function_argument` in `whole` — `value: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L260 [production] `serde_value_function_argument` in `int4` — `value: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L354 [production] `serde_value_function_argument` in `set_raw_row_data` — `data: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L807 [production] `serde_value_function_argument` in `list_files_for_page` — `page_id: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L828 [production] `serde_value_function_argument` in `list_files` — `limit: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L64 [production] `from_slice` in `raw_records_of` — `match serde_json::from_slice::<RawRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L202 [production] `from_str` in `jsonb` — `let value: Value = serde_json::from_str(text).map_err(|e| {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L373 [production] `from_slice` in `collect_values` — `.map(|(k, v)| Ok((k, serde_json::from_slice(&v)?)))`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L914 [cfg(test)] `from_value` in `put` — `serde_json::from_value(json!({"type": "note", "title": slug, "compiled_truth": "x"}))`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L964 [cfg(test)] `from_value` in `raw_data_takes_an_id_on_insert_keeps_it_on_update_and_names_the_probe_item` — `let probe: crate::facts::purge_plan::PurgeProbeArgs = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L1045 [cfg(test)] `from_value` in `a_source_delete_drops_only_that_sources_files` — `serde_json::from_value(json!({"id": "other"})).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/read_shared.rs`
- L23 [production] `serde_value_function_argument` in `guest` — `config: &serde_json::Map<String, Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-store/src/repair_failed_writes.rs`
- L23 [production] `serde_value_function_argument` in `text_of` — `value: Option<&Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-store/src/repair_fence_scans.rs`
- L116 [production] `serde_value_function_argument` in `protects_facts` — `regions: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-store/src/repair_plan_scans.rs`
- L59 [production] `serde_value_struct_field` in `SourceHoldRecord` — `pub record: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L125 [production] `serde_value_function_argument` in `text_of` — `value: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-store/src/repair_scans.rs`
- L216 [production] `serde_value_function_argument` in `field_text` — `value: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L865 [production] `from_slice` in `timeline_rows` — `match serde_json::from_slice::<TimelineRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/repair_secret_spans.rs`
- L42 [production] `serde_value_struct_field` in `RedactedPageFields` — `pub frontmatter: Map<String, Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L54 [production] `serde_value_struct_field` in `PageStores` — `pub raw_data: Vec<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L221 [production] `serde_value_function_argument` in `set_retained_version_body` — `frontmatter: Map<String, Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L355 [production] `serde_value_function_argument` in `set_raw_data_value` — `data: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L445 [cfg(test)] `from_value` in `fields` — `serde_json::from_value(`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L458 [cfg(test)] `from_value` in `a_segmented_page_refuses_the_inline_body_write_and_keeps_its_row_as_it_was` — `&serde_json::from_value(json!({ "type": "note", "title": "Seg" })).unwrap(),`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L491 [cfg(test)] `from_value` in `an_inline_page_still_takes_the_redacted_fields` — `let input: PageInput = serde_json::from_value(`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L529 [cfg(test)] `from_value` in `an_inline_version_refuses_a_null_body_and_keeps_its_row_and_still_restores` — `let input: PageInput = serde_json::from_value(`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L576 [cfg(test)] `from_value` in `a_segmented_version_refuses_a_text_body_and_keeps_its_row` — `&serde_json::from_value(json!({ "type": "note", "title": "Seg" })).unwrap(),`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/repair_versions.rs`
- L453 [production] `serde_value_function_argument` in `json_text` — `value: Option<&Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-store/src/restore/tests.rs`
- L15 [cfg(test)] `serde_value_function_argument` in `plan` — `sources: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L15 [cfg(test)] `serde_value_function_argument` in `plan` — `settings: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L109 [cfg(test)] `serde_value_function_argument` in `source` — `config: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L671 [cfg(test)] `serde_value_function_argument` in `patch_request` — `patch: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L16 [cfg(test)] `from_value` in `plan` — `serde_json::from_value(`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L69 [cfg(test)] `from_value` in `admit_request` — `let insert: WriteRequestInsert = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L93 [cfg(test)] `from_value` in `job` — `.admit_job(&serde_json::from_value(spec).unwrap())`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L101 [cfg(test)] `from_value` in `page` — `let input: PageInput = serde_json::from_value(`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L105 [cfg(test)] `from_value` in `page` — `let options: PutPageOptions = serde_json::from_value(json!({ "sourceId": source })).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L111 [cfg(test)] `from_value` in `source` — `serde_json::from_value(json!({ "id": id, "local_path": local_path, "config": config }))`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L171 [cfg(test)] `from_value` in `every_kind_of_unfinished_work_refuses_by_name_and_the_refusal_changes_nothing` — `let effects: PublicationEffectsSpec = serde_json::from_value(`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L188 [cfg(test)] `from_value` in `every_kind_of_unfinished_work_refuses_by_name_and_the_refusal_changes_nothing` — `let topology: TopologyChangeInsert = serde_json::from_value(`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L212 [cfg(test)] `from_value` in `a_purge_the_ledgers_lack_is_named_and_one_they_hold_is_not` — `&serde_json::from_value(`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L537 [cfg(test)] `from_str` in `quarantine_detaches_rebases_disables_cancels_and_nothing_else_moves` — `serde_json::from_str(&store.get_config(&report.inventory_key).unwrap().unwrap()).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L615 [cfg(test)] `from_value` in `archived_oauth_clients_and_local_writers_refuse_by_name_and_the_refusal_changes_nothing` — `.insert_oauth_client(&serde_json::from_value(row).unwrap())`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L746 [cfg(test)] `from_value` in `work_that_can_resume_blocks_a_restore_whatever_else_is_or_is_not_pending` — `let effects: PublicationEffectsSpec = serde_json::from_value(`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L962 [cfg(test)] `from_value` in `archived_shared_skill_state_refuses_by_name_and_the_refusal_changes_nothing` — `&serde_json::from_value(`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L975 [cfg(test)] `from_value` in `archived_shared_skill_state_refuses_by_name_and_the_refusal_changes_nothing` — `&serde_json::from_value(json!({ "sourceId": "default", "incarnation": "cccccccc-0000-4000-8000-000000000001", "epoch": "cccccccc-0000-4000-8000-000000000002",`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L990 [cfg(test)] `from_value` in `a_purge_only_the_take_ledger_holds_is_present_and_a_truly_missing_one_is_not` — `&serde_json::from_value(`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L1025 [cfg(test)] `from_value` in `a_cancelled_job_keeps_a_payload_that_is_not_an_object` — `.admit_job(&serde_json::from_value(spec).unwrap())`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L1502 [cfg(test)] `from_value` in `keyed_lookup_entries_are_classified_and_another_family_still_refuses` — `let input: crate::pages::PageInput = serde_json::from_value(serde_json::json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L1537 [cfg(test)] `from_value` in `a_keyed_brain_holding_a_guest_mark_still_refuses_restore_by_name` — `let input: PageInput = serde_json::from_value(serde_json::json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L1542 [cfg(test)] `from_value` in `a_keyed_brain_holding_a_guest_mark_still_refuses_restore_by_name` — `serde_json::from_value(serde_json::json!({"sourceId": "default"})).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L1549 [cfg(test)] `from_value` in `a_keyed_brain_holding_a_guest_mark_still_refuses_restore_by_name` — `let mark: crate::guest_marks::GuestMarkInsert = serde_json::from_value(serde_json::json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/restore.rs`
- L211 [production] `serde_value_struct_field` in `Liveness` — `#[serde(default)] recovery: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L215 [production] `serde_value_struct_field` in `Liveness` — `#[serde(default)] execution_token: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L217 [production] `serde_value_struct_field` in `Liveness` — `#[serde(default)] claim_expires_at: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L527 [production] `serde_value_function_argument` in `quarantine_source` — `inventory: &mut Vec<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L371 [production] `from_slice` in `each_record` — `match serde_json::from_slice::<T>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/retrieval_feedback.rs`
- L181 [production] `from_slice` in `scan_records` — `match serde_json::from_slice::<T>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L739 [cfg(test)] `from_value` in `a_nan_weight_clamps_to_one_as_postgres_does_and_the_store_still_reads` — `serde_json::from_value(json!({ "type": "note", "title": "A", "compiled_truth": "a" }))`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L745 [cfg(test)] `from_value` in `a_nan_weight_clamps_to_one_as_postgres_does_and_the_store_still_reads` — `serde_json::from_value(json!(["e1", "e2", "e3"].map(|id| json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/salience/health.rs`
- L27 [production] `from_slice` in `count_zero_weight_with_takes` — `match serde_json::from_slice::<SalienceRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/salience.rs`
- L504 [cfg(test)] `from_value` in `put` — `serde_json::from_value(json!({"type": "note", "title": slug, "compiled_truth": "x"}))`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L506 [cfg(test)] `from_value` in `put` — `let opts: PutPageOptions = serde_json::from_value(json!({})).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L514 [cfg(test)] `from_value` in `set` — `serde_json::from_value(json!({"slug": slug, "source_id": "default", "weight": weight}))`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L555 [cfg(test)] `from_value` in `recency_takes_the_first_matching_branch_and_zero_disables_it` — `let recency: Recency = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/secret_store.rs`
- L358 [production] `from_slice` in `all_entries` — `.map(|v| serde_json::from_slice(v).map_err(StoreError::from))`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L999 [production] `from_slice` in `read_secret_store_snapshot` — `let o: OccurrenceRecord = serde_json::from_slice(&value)?;`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/seed/chronicle/tests.rs`
- L275 [cfg(test)] `from_value` in `the_runtime_upsert_refuses_with_the_same_codes` — `serde_json::from_value(serde_json::json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/seed/decide/tests.rs`
- L79 [cfg(test)] `from_slice` in `decide_state_keeps_the_value_and_its_time` — `let record: Value = serde_json::from_slice(&read.get(&key).unwrap().unwrap()).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L586 [cfg(test)] `from_value` in `calibration_profiles_keep_ids_times_and_the_source` — `&serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/seed/decode.rs`
- L107 [production] `from_str` in `json` — `self.parse(col, |t| serde_json::from_str(t).ok())`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/seed/exact_numbers_tests.rs`
- L501 [cfg(test)] `from_value` in `a_dream_stamp_that_merges_a_new_number_replaces_the_digits_the_old_one_kept` — `let stamp = serde_json::from_value(serde_json::json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/seed/follow/remove_core.rs`
- L247 [production] `serde_value_function_argument` in `store_page` — `carry: Option<&serde_json::Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L253 [production] `from_value` in `store_page` — `(page.tags, page.tag_sources) = serde_json::from_value(carry.clone())?;`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/seed/follow/remove_history.rs`
- L250 [production] `serde_value_function_argument` in `store_generation` — `_: Option<&serde_json::Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-store/src/seed/follow/tests/owner_only.rs`
- L162 [production] `from_str` in `native_config_writers_hold_only_on_an_owner_only_new_config` — `serde_json::from_str(r#"{"owner_only": false}"#).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L164 [production] `from_str` in `native_config_writers_hold_only_on_an_owner_only_new_config` — `serde_json::from_str(r#"{"owner_only": true}"#).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L241 [production] `from_str` in `archive_restore_checkpoint_and_attach_hold_an_owner_only_source_as_sql_does` — `serde_json::from_str(r#"{"owner_only": false}"#).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L269 [production] `from_str` in `inserting_an_owner_only_source_holds_as_sql_does` — `serde_json::from_str(r#"{"owner_only": false}"#).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L271 [production] `from_str` in `inserting_an_owner_only_source_holds_as_sql_does` — `serde_json::from_str(r#"{"owner_only": true}"#).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L296 [production] `from_str` in `an_attach_with_a_taken_name_rolls_back_the_hold_as_sql_does` — `serde_json::from_str(r#"{"owner_only": false}"#).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L353 [production] `from_str` in `a_config_writer_that_changes_no_row_holds_nothing` — `serde_json::from_str(r#"{"owner_only": false}"#).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/seed/follow/tests.rs`
- L712 [cfg(test)] `from_value` in `a_deleted_page_takes_its_identity_link_state_and_transitions_and_their_entries` — `keys: vec![serde_json::from_value(`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/seed/follow.rs`
- L100 [production] `serde_value_struct_field` in `Custom` — `pub release: fn(&mut dyn KvWrite, &Row) -> Result<Option<serde_json::Value>>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L591 [production] `serde_value_struct_field` in `Todo` — `/// What the relation's own replace carried over from the old version. carry: Option<serde_json::Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L194 [production] `from_slice` in `decode` — `let identity = serde_json::from_slice(&bytes[40..]).map_err(|_| corrupt())?;`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/seed/format_5.rs`
- L77 [production] `serde_value_struct_field` in `OldItem` — `#[serde(default)] preimage: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L90 [production] `from_slice` in `generations` — `let old: OldGeneration = serde_json::from_slice(&value)`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/seed/format_tests.rs`
- L130 [cfg(test)] `from_str` in `set_record` — `let mut json: serde_json::Value = serde_json::from_str(&record).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L147 [cfg(test)] `from_str` in `set_record_raw` — `serde_json::from_str(&fs::read_to_string(dir.join(FORMAT_FILE)).unwrap()).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L1073 [cfg(test)] `from_slice` in `record_number` — `serde_json::from_slice::<StoredFormat>(&bytes)`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L1279 [cfg(test)] `from_str` in `set_format_file` — `serde_json::from_str(&fs::read_to_string(dir.join(FORMAT_FILE)).unwrap()).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L1546 [cfg(test)] `from_slice` in `the_fixture_without_a_format_record_is_a_seeded_store_the_seed_check_refuses` — `serde_json::from_slice(&value(&keys::meta(crate::seed::MANIFEST)).unwrap()).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L1812 [cfg(test)] `from_str` in `an_open_that_keeps_the_format_number_refuses_before_its_open_time_writes` — `serde_json::from_str(&fs::read_to_string(closed.join(FORMAT_FILE)).unwrap())`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L1824 [cfg(test)] `from_slice` in `an_open_that_keeps_the_format_number_refuses_before_its_open_time_writes` — `serde_json::from_slice(&tx.get(&key).unwrap().unwrap()).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/seed/history/tests.rs`
- L271 [cfg(test)] `from_value` in `files_keep_ids_times_and_the_page_index` — `let spec = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L362 [cfg(test)] `from_value` in `lookup` — `serde_json::from_value(json!({"name": name, "limit": 100})).unwrap()`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L388 [cfg(test)] `from_value` in `code_edges_chunk_keep_ids_and_every_index_key` — `&serde_json::from_value(`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L437 [cfg(test)] `from_value` in `code_edges_chunk_keep_ids_and_every_index_key` — `.add_code_edges(&[serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L503 [cfg(test)] `from_value` in `code_edges_symbol_keep_ids_and_every_index_key` — `&serde_json::from_value(json!({"chunk_id": 41, "direction": "out", "limit": 50}))`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L536 [cfg(test)] `from_value` in `code_edges_symbol_keep_ids_and_every_index_key` — `.add_code_edges(&[serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L581 [cfg(test)] `from_value` in `list_loops` — `s.list_open_loops(&serde_json::from_value(json!({})).unwrap())`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L626 [cfg(test)] `from_value` in `open_loops_keep_ids_times_status_and_the_dedup_key` — `serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L674 [cfg(test)] `from_slice` in `synthesis_evidence_keeps_created_at_and_needs_its_take` — `rows.push(serde_json::from_slice::<Value>(v).unwrap());`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L699 [cfg(test)] `from_value` in `synthesis_evidence_keeps_created_at_and_needs_its_take` — `let again = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L793 [cfg(test)] `from_value` in `trust_proposals_keep_status_decisions_and_index_keys` — `.list_trust_proposals(&serde_json::from_value(json!({"status": "all"})).unwrap())`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L829 [cfg(test)] `from_value` in `trust_proposals_keep_status_decisions_and_index_keys` — `&serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L910 [cfg(test)] `from_value` in `wanted_links_keep_checked_at_first_seen_and_the_row_key` — `let replacement = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L942 [cfg(test)] `from_value` in `page_facts_reconcile_keeps_the_watermark` — `&serde_json::from_value(json!({"marker": "<!--facts-->"})).unwrap(),`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L1135 [cfg(test)] `from_value` in `a_seeded_withdrawal_under_another_fingerprint_keeps_a_retired_fact_withdrawn` — `&serde_json::from_value(json!({"sourceIds": ["default"], "fenceKind": "fence"}))`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L1217 [cfg(test)] `from_value` in `derived_generations_and_items_read_back_through_unwithdrawn_facts` — `&serde_json::from_value(json!({"sourceIds": ["default"], "fenceKind": "fence"}))`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/seed/kept_class_tests.rs`
- L430 [cfg(test)] `from_slice` in `store_at_format` — `serde_json::from_slice(&tx.get(&keys::meta("format")).unwrap().unwrap()).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L437 [cfg(test)] `from_slice` in `store_at_format` — `serde_json::from_slice(&fs::read(dir.join(FORMAT_FILE)).unwrap()).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L1006 [cfg(test)] `from_slice` in `format_json` — `serde_json::from_slice(&fs::read(dir.join(FORMAT_FILE)).unwrap()).unwrap()`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L1026 [cfg(test)] `from_slice` in `build_case` — `serde_json::from_slice(bytes).unwrap()`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/seed/number_text_tests.rs`
- L263 [cfg(test)] `serde_value_function_argument` in `put_frontmatter` — `frontmatter: Map<String, Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-store/src/seed/privacy/tests.rs`
- L723 [cfg(test)] `serde_value_function_argument` in `de` — `v: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L830 [cfg(test)] `serde_value_function_argument` in `texts` — `rows: &[Value]`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L512 [cfg(test)] `from_value` in `assert_seeded_withdrawal_covers` — `let one: crate::facts::InsertFactArgs = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L524 [cfg(test)] `from_value` in `assert_seeded_withdrawal_covers` — `let batch: InsertFactsArgs = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L531 [cfg(test)] `from_value` in `assert_seeded_withdrawal_covers` — `serde_json::from_value(s.insert_facts(&batch).unwrap()["ids"].clone()).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L605 [cfg(test)] `from_value` in `page_purges_keep_the_tombstone_the_purge_count_reads` — `serde_json::from_value(json!({ "rows": facts, "sourceId": "default" })).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L724 [cfg(test)] `from_value` in `de` — `serde_json::from_value(v).unwrap()`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L1436 [cfg(test)] `from_value` in `locale_insert` — `let args = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L1506 [cfg(test)] `from_value` in `locale_regression_seeded_member_page_guard_refuses_the_claim` — `let args = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L1570 [cfg(test)] `from_value` in `locale_regression_seeded_anchor_checks_en_us` — `let q = serde_json::from_value(json!({"factId":id,"sourceId":"default"})).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L1581 [cfg(test)] `from_value` in `locale_regression_seeded_refusal_row_checks_en_us` — `let q = serde_json::from_value(`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L1643 [cfg(test)] `from_value` in `locale_native_bulk_insert_keeps_distinct_unicode_claims_active` — `let batch = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L1668 [cfg(test)] `from_value` in `locale_private_backing_store` — `let page = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L1675 [cfg(test)] `from_value` in `locale_private_backing_store` — `let args = serde_json::from_value(json!({"sourceId":"default", "rows":[{`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L1679 [cfg(test)] `from_value` in `locale_private_backing_store` — `s.expire_fact(&serde_json::from_value(json!({"id":id})).unwrap())`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L1693 [cfg(test)] `from_value` in `locale_regression_seeded_backing_matches_each_fact_by_its_own_hashes` — `let q = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L1712 [cfg(test)] `from_value` in `locale_regression_seeded_claim_does_not_disclose_private_subject_through_another_fold` — `let public = serde_json::from_value(`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L1718 [cfg(test)] `from_value` in `locale_regression_seeded_claim_does_not_disclose_private_subject_through_another_fold` — `let batch = serde_json::from_value(json!({"sourceId":"default","rows":[{`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L1722 [cfg(test)] `from_value` in `locale_regression_seeded_claim_does_not_disclose_private_subject_through_another_fold` — `s.expire_fact(&serde_json::from_value(json!({"id":id})).unwrap())`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L1724 [cfg(test)] `from_value` in `locale_regression_seeded_claim_does_not_disclose_private_subject_through_another_fold` — `let q = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/seed/state/tests.rs`
- L207 [cfg(test)] `from_value` in `relationship_key` — `serde_json::from_value(json!({ "from_page_id": 7, "to_page_id": 9, "link_type": "works_at" }))`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/seed/v0_60_766_tests.rs`
- L32 [cfg(test)] `from_str` in `old_records` — `let fixture: Value = serde_json::from_str(STORE).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L93 [cfg(test)] `from_str` in `new_store` — `let rows: Value = serde_json::from_str(ROWS).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L100 [cfg(test)] `from_value` in `new_store` — `let batch: Vec<super::SeedRow> = serde_json::from_value(rel[1].clone()).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L172 [cfg(test)] `from_value` in `generations_the_old_seed_wrote_list_their_unwithdrawn_facts` — `serde_json::from_value(json!({ "sourceIds": ["default"], "fenceKind": "fence" })).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L231 [cfg(test)] `from_slice` in `an_old_record_this_build_cannot_carry_refuses_the_open_with_the_reseed_steps` — `let mut g: Value = serde_json::from_slice(v).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L276 [cfg(test)] `from_slice` in `a_refused_open_gives_the_steps_that_turn_shadow_mode_back_on` — `let mut g: Value = serde_json::from_slice(v).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L383 [cfg(test)] `from_slice` in `steady` — `let mut source: Value = serde_json::from_slice(value).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/seed/wake/tests.rs`
- L43 [cfg(test)] `from_slice` in `sequence` — `serde_json::from_slice(&read.get(&key).unwrap().unwrap()).unwrap()`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L113 [cfg(test)] `from_value` in `wake_cron_runs_keep_ids_times_and_raise_the_sequence` — `s.record_wake_cron_run(&serde_json::from_value(v).unwrap())`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L152 [cfg(test)] `from_value` in `wake_forgets_keep_ids_state_and_the_pending_index` — `&serde_json::from_value(json!({ "leaseSeconds": 60, "limit": 10 })).unwrap(),`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L183 [cfg(test)] `from_value` in `wake_forget_queue_meets_a_seeded_pending_row_and_takes_the_next_id` — `&serde_json::from_value(json!({ "leaseSeconds": 60, "limit": 10 })).unwrap(),`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/session_state.rs`
- L33 [production] `serde_value_struct_field` in `SessionRecord` — `standing_entities: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L34 [production] `serde_value_struct_field` in `SessionRecord` — `surfaced_slugs: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L35 [production] `serde_value_struct_field` in `SessionRecord` — `checkpoint_manifest: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L63 [production] `serde_value_struct_field` in `SessionStateWrite` — `pub standing_entities: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L64 [production] `serde_value_struct_field` in `SessionStateWrite` — `pub surfaced_slugs: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L303 [production] `serde_value_function_argument` in `write_checkpoint_manifest` — `manifest: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L139 [production] `from_slice` in `all_rows` — `.map(|(k, v)| Ok((k, serde_json::from_slice(&v)?)))`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L396 [cfg(test)] `from_value` in `write` — `serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/shared_skill_catalog.rs`
- L58 [production] `serde_value_struct_field` in `PolicyRecord` — `policy: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L72 [production] `serde_value_struct_field` in `PolicyAuditRecord` — `policy: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L84 [production] `serde_value_struct_field` in `HeadRecord` — `pub(crate) metadata: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L98 [production] `serde_value_struct_field` in `RevisionRecord` — `pub(crate) metadata: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L99 [production] `serde_value_struct_field` in `RevisionRecord` — `pub(crate) files: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L128 [production] `serde_value_struct_field` in `SharedSkillPolicyWrite` — `pub policy: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L143 [production] `serde_value_struct_field` in `SharedSkillRevisionWrite` — `pub metadata: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L144 [production] `serde_value_struct_field` in `SharedSkillRevisionWrite` — `pub files: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L193 [production] `serde_value_function_argument` in `private_flag` — `metadata: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L178 [production] `from_slice` in `scan_json` — `match serde_json::from_slice::<T>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/shared_skill_members.rs`
- L86 [production] `serde_value_struct_field` in `MemberRecord` — `follow_policy: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L109 [production] `serde_value_struct_field` in `BatchRecord` — `evidence: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L131 [production] `serde_value_struct_field` in `SharedSkillMemberEnroll` — `pub follow_policy: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L161 [production] `serde_value_struct_field` in `SharedSkillBatchAcknowledge` — `pub evidence: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L518 [production] `serde_value_function_argument` in `rebind_shared_skill_member` — `follow_policy: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L237 [production] `from_slice` in `all_members` — `match serde_json::from_slice::<MemberRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L271 [production] `from_slice` in `member_batches` — `match serde_json::from_slice::<BatchRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L402 [production] `from_slice` in `list_shared_member_migration_rows` — `if let Ok(b) = serde_json::from_slice::<BatchRecord>(v)`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L747 [cfg(test)] `from_value` in `a_re_enrol_past_the_int4_join_count_refuses_and_changes_nothing` — `let spec: super::SharedSkillMemberEnroll = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/shared_skill_publication.rs`
- L57 [production] `serde_value_struct_field` in `PackRecord` — `manifest: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L92 [production] `serde_value_struct_field` in `IncomingRevision` — `pub metadata: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L93 [production] `serde_value_struct_field` in `IncomingRevision` — `pub files: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L116 [production] `serde_value_struct_field` in `SharedSkillPackWrite` — `pub manifest: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L149 [production] `serde_value_function_argument` in `stored_bytes` — `metadata: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L149 [production] `serde_value_function_argument` in `stored_bytes` — `files: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L242 [production] `from_slice` in `prune` — `match serde_json::from_slice::<LeaseRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/snapshot/tests.rs`
- L161 [cfg(test)] `from_value` in `a_manifest_that_does_not_add_up_is_refused_by_name_without_values` — `assert!(serde_json::from_value::<SnapshotManifest>(value).is_err());`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L164 [cfg(test)] `from_value` in `a_manifest_that_does_not_add_up_is_refused_by_name_without_values` — `assert!(serde_json::from_value::<SnapshotManifest>(value).is_err());`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L181 [cfg(test)] `from_str` in `a_manifest_read_from_javascript_numbers_accepts_whole_floats_only` — `serde_json::from_str::<SnapshotManifest>(&floated).unwrap(),`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L190 [cfg(test)] `from_str` in `a_manifest_read_from_javascript_numbers_accepts_whole_floats_only` — `serde_json::from_str::<SnapshotManifest>(&broken).is_err(),`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/source_cr_mode.rs`
- L45 [production] `from_slice` in `source_modes` — `match serde_json::from_slice::<ModeRecord>(value) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/sources/archive.rs`
- L63 [production] `serde_value_struct_field` in `ExpiredArchivedSource` — `pub config: Map<String, Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L106 [production] `from_slice` in `remove_people_promotion_receipts` — `&mut |key, value| match serde_json::from_slice::<Value>(value) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L143 [production] `from_slice` in `source_pages` — `&mut |_, v| match serde_json::from_slice::<PageRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/sources/owner_only_hold_tests.rs`
- L14 [cfg(test)] `serde_value_function_argument` in `run` — `write: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L15 [cfg(test)] `from_value` in `run` — `let write: TopologyWrite = serde_json::from_value(write).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L92 [cfg(test)] `from_value` in `deleting_the_last_empty_owner_only_incarnation_holds_a_brain_that_was_not_held` — `config: serde_json::from_value(json!({ "kind": "imessage" })).unwrap(),`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/sources.rs`
- L37 [production] `serde_value_struct_field` in `SourceRecord` — `pub config: crate::jsonb_exact::Exact<Map<String, Value>>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L87 [production] `serde_value_struct_field` in `SourceRow` — `pub config: Map<String, Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L116 [production] `serde_value_struct_field` in `SourceDetailRow` — `pub config: Map<String, Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L206 [production] `serde_value_struct_field` in `SourceInput` — `pub config: Option<Map<String, Value>>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L154 [production] `serde_value_function_argument` in `config_text` — `config: &Map<String, Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L406 [production] `serde_value_function_argument` in `update_source_config` — `patch: &Map<String, Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L169 [production] `from_slice` in `newest_live_page_us` — `match serde_json::from_slice::<crate::pages::PageRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L298 [production] `from_slice` in `all_sources` — `match serde_json::from_slice::<SourceRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L775 [cfg(test)] `from_str` in `a_record_written_before_the_sync_anchor_fields_still_reads` — `let record: SourceRecord = serde_json::from_str(old).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/stats.rs`
- L54 [production] `serde_value_struct_field` in `IngestRecord` — `#[serde(deserialize_with = "crate::jsonb::de_value")] pub(crate) pages_updated: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L251 [production] `serde_value_function_argument` in `json_has_nul` — `value: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L262 [production] `serde_value_function_argument` in `jsonb_normalize` — `value: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L83 [production] `from_slice` in `ingest_writers_since` — `match serde_json::from_slice::<IngestRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L630 [production] `from_str` in `log_ingest` — `let pages_updated: Value = serde_json::from_str(pages_json).map_err(|e| {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L682 [production] `from_slice` in `get_ingest_log` — `match serde_json::from_slice::<IngestRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/swap_fence/tests.rs`
- L31 [cfg(test)] `from_value` in `put` — `let input: PageInput = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L35 [cfg(test)] `from_value` in `put` — `let opts: PutPageOptions = serde_json::from_value(json!({"sourceId": "default"})).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/takes/fence_projection.rs`
- L51 [production] `from_str` in `records` — `serde_json::from_str::<Value>(text).map_err(|_| bad("not a JSON document"))?`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L61 [production] `from_value` in `records` — `serde_json::from_value(item).map_err(|_| bad("a record field has the wrong type"))`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/takes/grades.rs`
- L144 [production] `from_slice` in `wave_grades` — `let r: GradeRecord = serde_json::from_slice(&v)?;`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L273 [production] `from_slice` in `count_applied_take_grades` — `let r: GradeRecord = serde_json::from_slice(&bytes)?;`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L314 [production] `from_slice` in `read_latest_take_grades` — `let r: GradeRecord = serde_json::from_slice(&bytes)?;`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L361 [production] `from_slice` in `list_latest_take_grades` — `let r: GradeRecord = serde_json::from_slice(&bytes)?;`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/takes/horizons.rs`
- L133 [production] `from_slice` in `list_take_horizons` — `records.push(serde_json::from_slice(&bytes)?);`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/takes/nudges.rs`
- L91 [production] `from_slice` in `all_nudges` — `.map(|v| serde_json::from_slice(v).map_err(StoreError::from))`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/takes/prepare.rs`
- L100 [cfg(test)] `from_value` in `page_with_take` — `serde_json::from_value(json!({"type": "note", "title": "p", "compiled_truth": "x"}))`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L102 [cfg(test)] `from_value` in `page_with_take` — `let opts: PutPageOptions = serde_json::from_value(json!({"sourceId": "default"})).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L108 [cfg(test)] `from_value` in `page_with_take` — `let take: TakeInput = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L156 [cfg(test)] `from_value` in `lists_the_distinct_holders_at_the_row_numbers` — `let take: TakeInput = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/takes/proposals.rs`
- L89 [production] `serde_value_struct_field` in `TakeProposalInput` — `#[serde(default)] pub dedup_against: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L126 [production] `serde_value_struct_field` in `ProposalRecord` — `dedup_against_fence_rows: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L810 [cfg(test)] `serde_value_function_argument` in `page` — `frontmatter: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L215 [production] `from_slice` in `all_proposals` — `.map(|v| serde_json::from_slice(v).map_err(StoreError::from))`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L230 [production] `from_slice` in `for_each_claim` — `&mut |_, v| match serde_json::from_slice::<ProposalRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L811 [cfg(test)] `from_value` in `page` — `let input: PageInput = serde_json::from_value(`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L816 [cfg(test)] `from_value` in `page` — `serde_json::from_value(json!({"sourceId": "default"})).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/takes.rs`
- L323 [production] `serde_value_struct_field` in `TakeInput` — `pub page_id: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L324 [production] `serde_value_struct_field` in `TakeInput` — `pub row_num: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L332 [production] `serde_value_struct_field` in `TakeInput` — `pub superseded_by: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L342 [production] `serde_value_struct_field` in `ListTakesOptions` — `pub page_id: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L353 [production] `serde_value_struct_field` in `ListTakesOptions` — `pub offset: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L369 [production] `serde_value_struct_field` in `ActiveTakesInput` — `pub page_ids: Vec<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L395 [production] `serde_value_struct_field` in `UpdateTakeInput` — `pub page_id: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L396 [production] `serde_value_struct_field` in `UpdateTakeInput` — `pub row_num: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L406 [production] `serde_value_struct_field` in `SupersedeTakeInput` — `pub page_id: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L407 [production] `serde_value_struct_field` in `SupersedeTakeInput` — `pub old_row: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L435 [production] `serde_value_struct_field` in `ResolveTakeInput` — `pub page_id: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L436 [production] `serde_value_struct_field` in `ResolveTakeInput` — `pub row_num: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L471 [production] `serde_value_struct_field` in `FenceRowInput` — `pub row_num: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L481 [production] `serde_value_struct_field` in `EvidenceInput` — `pub synthesis_page_id: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L482 [production] `serde_value_struct_field` in `EvidenceInput` — `pub take_page_id: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L483 [production] `serde_value_struct_field` in `EvidenceInput` — `pub take_row_num: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L484 [production] `serde_value_struct_field` in `EvidenceInput` — `pub citation_index: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L517 [production] `serde_value_function_argument` in `int4` — `value: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L1860 [production] `serde_value_function_argument` in `match_take_rows` — `limit: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L1900 [production] `serde_value_function_argument` in `delete_take_rows` — `row_nums: &[Value]`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L616 [production] `from_slice` in `all_takes` — `.map(|v| serde_json::from_slice(v).map_err(StoreError::from))`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L627 [production] `from_slice` in `for_each_take` — `f(&serde_json::from_slice::<TakeRecord>(v).map_err(StoreError::from)?)`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L901 [production] `from_slice` in `remove_source_rows` — `match serde_json::from_slice::<EvidenceRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L2030 [cfg(test)] `from_value` in `put` — `serde_json::from_value(json!({"type": "note", "title": slug, "compiled_truth": "x"}))`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L2032 [cfg(test)] `from_value` in `put` — `let opts: PutPageOptions = serde_json::from_value(json!({"sourceId": source})).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L2042 [cfg(test)] `from_value` in `source` — `let input: SourceInput = serde_json::from_value(json!({"id": id, "name": id})).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L2047 [cfg(test)] `from_value` in `add` — `let input: TakeInput = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L2076 [cfg(test)] `from_value` in `a_take_tombstone_refuses_its_claim_under_star_or_the_page_and_goes_with_its_source` — `serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L2118 [cfg(test)] `from_value` in `a_page_take_purge_tombstones_each_distinct_claim_of_the_page_once` — `serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L2164 [cfg(test)] `from_value` in `cite` — `let input: EvidenceInput = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/telemetry.rs`
- L232 [production] `serde_value_struct_field` in `LogRecord` — `#[serde(default, deserialize_with = "crate::jsonb::de_opt_value")] pub params: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L268 [production] `serde_value_struct_field` in `McpRequestLogInput` — `pub params: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L303 [production] `serde_value_function_argument` in `json_has_nul` — `value: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L348 [production] `from_slice` in `read_log` — `.map(|(k, v)| Ok((k, serde_json::from_slice(&v)?)))`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L359 [production] `from_slice` in `read_rollups` — `.map(|v| serde_json::from_slice(v).map_err(StoreError::from))`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L370 [production] `from_slice` in `read_search` — `.map(|v| serde_json::from_slice(v).map_err(StoreError::from))`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L982 [cfg(test)] `from_value` in `bucket` — `serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L1286 [cfg(test)] `from_value` in `request_log_page_filters_orders_newest_first_and_counts_every_match` — `|spec: Value| s.read_mcp_request_log_page(&serde_json::from_value(spec).unwrap());`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/timeline/held.rs`
- L58 [production] `from_slice` in `list_held_timeline_rows` — `match serde_json::from_slice::<TimelineRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/timeline/tier.rs`
- L46 [cfg(test)] `serde_value_function_argument` in `stamped` — `origin: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L73 [cfg(test)] `serde_value_function_argument` in `trust` — `origin: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-store/src/timeline.rs`
- L140 [production] `serde_value_struct_field` in `TimelineOptions` — `/// A raw `eligibility` value is refused; the TypeScript member sends `eligibleOnly` instead. pub eligibility: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L369 [production] `from_slice` in `recompute_latest` — `match serde_json::from_slice::<TimelineRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L458 [production] `from_slice` in `page_entries` — `let step = serde_json::from_slice::<TimelineRecord>(v)`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L916 [cfg(test)] `from_value` in `exclude_private_hides_a_private_page_and_an_entry_whose_event_page_in_another_source_is_private` — `serde_json::from_value(json!({"id": "alt", "name": "alt"})).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L919 [cfg(test)] `from_value` in `exclude_private_hides_a_private_page_and_an_entry_whose_event_page_in_another_source_is_private` — `let input: PageInput = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L924 [cfg(test)] `from_value` in `exclude_private_hides_a_private_page_and_an_entry_whose_event_page_in_another_source_is_private` — `serde_json::from_value(json!({"sourceId": source})).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L961 [cfg(test)] `from_value` in `exclude_private_hides_a_private_page_and_an_entry_whose_event_page_in_another_source_is_private` — `let options: TimelineOptions = serde_json::from_value(options).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L991 [cfg(test)] `from_value` in `exclude_private_hides_a_private_page_and_an_entry_whose_event_page_in_another_source_is_private` — `serde_json::from_value(json!({"eligibility": {"x": 1}})).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L999 [cfg(test)] `from_value` in `eligible_only_hides_the_rows_of_a_soft_deleted_or_quarantined_page` — `let input: PageInput = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L1024 [cfg(test)] `from_value` in `eligible_only_hides_the_rows_of_a_soft_deleted_or_quarantined_page` — `serde_json::from_value(json!({"eligibleOnly": eligible_only})).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/timeline_queries/event_rows.rs`
- L301 [cfg(test)] `from_value` in `page` — `let input: PageInput = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/timeline_queries/site_reads.rs`
- L100 [production] `from_slice` in `all_entries` — `match serde_json::from_slice::<TimelineRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L114 [production] `from_slice` in `page_entries` — `match serde_json::from_slice::<TimelineRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/timeline_queries/twin_move.rs`
- L35 [production] `from_slice` in `page_entries` — `.map(|v| serde_json::from_slice(v).map_err(crate::error::StoreError::from))`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/timeline_queries.rs`
- L163 [production] `serde_value_struct_field` in `TimelineRowRemoval` — `pub id: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L176 [production] `serde_value_struct_field` in `TimelineDetailRefresh` — `pub id: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L210 [production] `serde_value_function_argument` in `entry_id` — `value: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L341 [production] `serde_value_function_argument` in `jsonb_text` — `value: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L347 [production] `serde_value_function_argument` in `write_jsonb` — `value: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L378 [production] `serde_value_function_argument` in `jsonb_field_text` — `value: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L387 [production] `serde_value_function_argument` in `event_of` — `frontmatter: &Map<String, Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L200 [production] `from_slice` in `own_entries` — `let entry: TimelineRecord = serde_json::from_slice(&bytes)?;`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L432 [production] `from_slice` in `joined_entries` — `match serde_json::from_slice::<TimelineRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/transactions.rs`
- L1491 [cfg(test)] `from_value` in `note` — `serde_json::from_value(`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/trust/allow_rules.rs`
- L129 [production] `from_slice` in `all_records` — `match serde_json::from_slice::<AllowRuleRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/trust/belief_coverage.rs`
- L380 [production] `serde_value_struct_field` in `CoverageEventRow` — `pub value: serde_json::Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L381 [production] `serde_value_struct_field` in `CoverageEventRow` — `pub cause: serde_json::Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L436 [cfg(test)] `serde_value_function_argument` in `event` — `extra: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L210 [production] `from_slice` in `list_belief_drift_candidates` — `match serde_json::from_slice::<PageRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L285 [production] `from_slice` in `list_orphan_lifetimes` — `match serde_json::from_slice::<EventRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L349 [production] `from_slice` in `read_newest_belief_event` — `&mut |_, v| match serde_json::from_slice::<EventRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L450 [cfg(test)] `from_value` in `event` — `let row: EventInsert = serde_json::from_value(base).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L455 [cfg(test)] `from_value` in `page` — `let input: crate::pages::PageInput = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/trust/belief_events.rs`
- L116 [production] `serde_value_struct_field` in `EventRecord` — `#[serde(default, deserialize_with = "crate::jsonb::de_opt_value")] pub value: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L121 [production] `serde_value_struct_field` in `EventRecord` — `#[serde(deserialize_with = "crate::jsonb::de_value")] pub cause: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L236 [production] `serde_value_struct_field` in `Cast` — `value: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L237 [production] `serde_value_struct_field` in `Cast` — `cause: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L518 [cfg(test)] `serde_value_function_argument` in `row` — `extra: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L220 [production] `from_str` in `cast_json` — `serde_json::from_str::<Value>(t)`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L404 [production] `from_slice` in `mark_belief_commits` — `match serde_json::from_slice::<i64>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L451 [production] `from_slice` in `source_events` — `match serde_json::from_slice::<EventRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L531 [cfg(test)] `from_value` in `row` — `serde_json::from_value(base).unwrap()`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L706 [cfg(test)] `from_value` in `tombstones_answer_fact_and_take_fingerprints_seeded_through_insert_fact_purge` — `serde_json::from_value(serde_json::json!({ "id": "team" })).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/trust/belief_history.rs`
- L144 [production] `serde_value_function_argument` in `holder` — `value: &Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L481 [cfg(test)] `serde_value_function_argument` in `page` — `frontmatter: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L505 [cfg(test)] `serde_value_function_argument` in `event` — `extra: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L529 [cfg(test)] `serde_value_function_argument` in `query` — `extra: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L541 [cfg(test)] `serde_value_function_argument` in `pick` — `rows: &[Value]`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L351 [production] `from_slice` in `read_belief_history_rows` — `match serde_json::from_slice::<EventRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L482 [cfg(test)] `from_value` in `page` — `let input: crate::pages::PageInput = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L518 [cfg(test)] `from_value` in `event` — `let row: EventInsert = serde_json::from_value(base).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L538 [cfg(test)] `from_value` in `query` — `serde_json::from_value(base).unwrap()`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/trust/belief_lifetimes.rs`
- L390 [cfg(test)] `from_value` in `a_moved_lifetime_is_read_by_page_id_while_the_page_keeps_its_slug` — `let input = serde_json::from_value(`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L394 [cfg(test)] `from_value` in `a_moved_lifetime_is_read_by_page_id_while_the_page_keeps_its_slug` — `let opts = serde_json::from_value(serde_json::json!({"sourceId": "default"})).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/trust/belief_purge.rs`
- L51 [production] `serde_value_struct_field` in `PurgeProbeEvent` — `pub value: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L139 [production] `from_slice` in `list_belief_events_for_purge_probe` — `match serde_json::from_slice::<EventRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L321 [cfg(test)] `from_value` in `event` — `serde_json::from_value(serde_json::json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/trust/belief_purge_ledger.rs`
- L155 [production] `serde_value_function_argument` in `field_text` — `value: &Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L168 [production] `from_slice` in `source_events` — `match serde_json::from_slice::<EventRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L484 [production] `from_str` in `rewrite_belief_event_fields` — `let value = serde_json::from_str::<Value>(&q.value)`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L618 [production] `from_slice` in `list_page_belief_lifetimes` — `match serde_json::from_slice::<LifetimeRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L811 [cfg(test)] `from_value` in `insert` — `let row: EventInsert = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/trust/belief_state.rs`
- L52 [production] `serde_value_struct_field` in `BeliefStateRows` — `pub pages: Vec<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L54 [production] `serde_value_struct_field` in `BeliefStateRows` — `pub facts: Vec<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L55 [production] `serde_value_struct_field` in `BeliefStateRows` — `pub entity_pages: Option<Vec<Value>>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L56 [production] `serde_value_struct_field` in `BeliefStateRows` — `pub takes: Vec<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L57 [production] `serde_value_struct_field` in `BeliefStateRows` — `pub links: Vec<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L58 [production] `serde_value_struct_field` in `BeliefStateRows` — `pub transitions: Vec<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L59 [production] `serde_value_struct_field` in `BeliefStateRows` — `pub endpoints: Vec<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L292 [cfg(test)] `from_value` in `page` — `let input: crate::pages::PageInput = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/trust/derivation.rs`
- L25 [production] `serde_value_struct_field` in `LowerTierSpec` — `#[serde(default)] pub origin: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L44 [production] `serde_value_struct_field` in `FrontmatterStampSpec` — `pub entries: Map<String, Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L49 [production] `serde_value_function_argument` in `has_key` — `value: Option<&Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L59 [production] `serde_value_function_argument` in `taint_counts` — `rows: impl Iterator<Item = (Option<&'a Value>, TrustTier)>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L136 [production] `from_slice` in `count_derived_row_taint` — `match serde_json::from_slice::<crate::timeline::TimelineRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/trust/held_rows.rs`
- L213 [production] `from_slice` in `timeline_rows` — `match serde_json::from_slice::<TimelineRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/trust/proposals.rs`
- L74 [production] `serde_value_struct_field` in `NewProposal` — `pub before: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L75 [production] `serde_value_struct_field` in `NewProposal` — `#[serde(default)] pub after: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L118 [production] `serde_value_struct_field` in `ProposalRecord` — `pub(crate) before_state: crate::jsonb_exact::Exact<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L119 [production] `serde_value_struct_field` in `ProposalRecord` — `pub(crate) after_state: crate::jsonb_exact::Exact<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L280 [production] `serde_value_function_argument` in `json_no_nul` — `value: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L782 [production] `serde_value_function_argument` in `update_pending_trust_proposal_after` — `after: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L809 [production] `serde_value_function_argument` in `transition_trust_proposal` — `after: Option<&Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L927 [cfg(test)] `serde_value_function_argument` in `proposal` — `before: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L945 [cfg(test)] `serde_value_function_argument` in `id_of` — `v: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L251 [production] `from_slice` in `all_records` — `match serde_json::from_slice::<ProposalRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/trust/row_tier.rs`
- L25 [production] `serde_value_function_argument` in `merged_origin` — `origin: Option<&Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L25 [production] `serde_value_function_argument` in `merged_origin` — `decision: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L96 [production] `from_str` in `set_row_trust_tier` — `let decision: Value = serde_json::from_str(decision)`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/trust/row_trust.rs`
- L30 [production] `serde_value_struct_field` in `RowTrust` — `#[serde(default, deserialize_with = "crate::jsonb::de_opt_value")] pub write_origin: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L45 [production] `serde_value_function_argument` in `extend_json` — `row: &mut Map<String, Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L114 [cfg(test)] `serde_value_function_argument` in `under` — `origin: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-store/src/trust/scan_state.rs`
- L30 [production] `from_slice` in `max_timeline_id` — `match serde_json::from_slice::<TimelineRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/trust/stamp.rs`
- L235 [production] `serde_value_struct_field` in `WriteTrust` — `/// The write origin JSON (`write_origin`). `None` stores NULL. pub origin: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L208 [production] `serde_value_function_argument` in `page_frontmatter_content` — `frontmatter: &Map<String, Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L219 [production] `serde_value_function_argument` in `page_frontmatter_content_exact` — `frontmatter: &crate::jsonb_exact::Exact<Map<String, Value>>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L366 [production] `serde_value_function_argument` in `snapshot_version` — `page_origin: Option<&Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L367 [production] `serde_value_function_argument` in `snapshot_version` — `supplied: Option<(TrustTier, Option<&Value>)>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-store/src/trust/tier_reads.rs`
- L156 [production] `serde_value_function_argument` in `always_load` — `frontmatter: &Map<String, Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L179 [production] `from_slice` in `all_versions` — `match serde_json::from_slice::<VersionRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/trust/valid_time.rs`
- L112 [production] `serde_value_function_argument` in `valid_date` — `value: Option<&Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L209 [production] `from_slice` in `page_versions` — `match serde_json::from_slice::<VersionRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/trust/withdrawals.rs`
- L158 [production] `from_slice` in `source_withdrawals` — `match serde_json::from_slice::<WithdrawalRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L399 [production] `from_slice` in `under_subject` — `match serde_json::from_slice::<WithdrawalRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L604 [production] `from_slice` in `list_fact_withdrawal_dates` — `match serde_json::from_slice::<WithdrawalRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L699 [production] `from_slice` in `read_fact_cache_watermark` — `&mut |_, v| match serde_json::from_slice::<WithdrawalRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/trust/write_gate.rs`
- L117 [production] `serde_value_struct_field` in `HoldInput` — `pub payload: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L118 [production] `serde_value_struct_field` in `HoldInput` — `pub write_origin: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L166 [production] `serde_value_struct_field` in `HoldRecord` — `#[serde(deserialize_with = "crate::jsonb::de_value")] payload: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L168 [production] `serde_value_struct_field` in `HoldRecord` — `#[serde(default, deserialize_with = "crate::jsonb::de_opt_value")] write_origin: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L250 [production] `serde_value_function_argument` in `json_no_nul` — `value: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L1051 [cfg(test)] `serde_value_function_argument` in `ids` — `rows: &[Value]`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L430 [production] `from_slice` in `all_receipts` — `match serde_json::from_slice::<ReceiptRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L521 [production] `from_slice` in `all_holds` — `match serde_json::from_slice::<HoldRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/vectors.rs`
- L81 [production] `serde_value_struct_field` in `VectorSearchOptions` — `or the text `Infinity` / `-Infinity` (JSON has no /// infinities). pub offset: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L88 [production] `serde_value_struct_field` in `VectorSearchOptions` — `/// `frontmatterWhereClauses`: every entry must hold; an entry holds when the top-level field /// equals one of its values or is a list holding one (`keyword::frontmatter_holds`). #[serde(rename = "where")] pub where_fields: Vec<(String, Vec<Value>)>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L486 [production] `serde_value_function_argument` in `resolve_offset` — `offset: &Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L1691 [cfg(test)] `serde_value_function_argument` in `page` — `extra: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L1739 [cfg(test)] `serde_value_function_argument` in `names` — `rows: &[Value]`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L1754 [cfg(test)] `serde_value_function_argument` in `opts` — `v: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L3186 [cfg(test)] `serde_value_function_argument` in `window_names` — `o: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L178 [production] `from_slice` in `ChunkId` — `Some(bytes) => Some(serde_json::from_slice::<ChunkId>(&bytes)?.id),`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L1697 [cfg(test)] `from_value` in `page` — `let input: PageInput = serde_json::from_value(input).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L1698 [cfg(test)] `from_value` in `page` — `let opts: PutPageOptions = serde_json::from_value(json!({"sourceId": source})).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L1717 [cfg(test)] `from_value` in `page` — `serde_json::from_value(chunk).unwrap()`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L1721 [cfg(test)] `from_value` in `page` — `serde_json::from_value(json!({"sourceId": source, "seal": true})).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L1755 [cfg(test)] `from_value` in `opts` — `serde_json::from_value(v).unwrap()`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L1922 [cfg(test)] `from_value` in `filters_apply_before_ranking` — `serde_json::from_value(json!({"id": "src-b", "name": "src-b"})).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L1925 [cfg(test)] `from_value` in `filters_apply_before_ranking` — `serde_json::from_value(json!({"id": "src-arch", "name": "src-arch"})).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L2106 [cfg(test)] `from_value` in `exclude_private_hides_owner_only_pages_and_what_is_derived_from_them` — `serde_json::from_value(json!({"id": "vault", "config": {"owner_only": true}})).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L2537 [cfg(test)] `from_value` in `take_vectors_rank_nearest_first_with_filters` — `serde_json::from_value(json!({"id": "side", "name": "side"})).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L2542 [cfg(test)] `from_value` in `take_vectors_rank_nearest_first_with_filters` — `let input: TakeInput = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L2569 [cfg(test)] `from_value` in `take_vectors_rank_nearest_first_with_filters` — `let o: TakesVectorOptions = serde_json::from_value(o).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L2603 [cfg(test)] `from_value` in `take_vectors_rank_nearest_first_with_filters` — `serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L2611 [cfg(test)] `from_value` in `take_vectors_rank_nearest_first_with_filters` — `serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L3163 [cfg(test)] `from_value` in `a_chunk_write_without_a_vector_leaves_the_vector_generation_alone` — `let input: PageInput = serde_json::from_value(`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L3168 [cfg(test)] `from_value` in `a_chunk_write_without_a_vector_leaves_the_vector_generation_alone` — `serde_json::from_value(json!({"sourceId": "default"})).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L3553 [cfg(test)] `from_value` in `building_the_index_reads_no_chunk_record` — `let input: TakeInput = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/volunteer_events.rs`
- L260 [production] `from_slice` in `all_events` — `match serde_json::from_slice::<VolunteerRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/wanted_links.rs`
- L687 [cfg(test)] `serde_value_function_argument` in `replacement` — `rows: serde_json::Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L173 [production] `from_slice` in `page_records` — `match serde_json::from_slice(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L197 [production] `from_slice` in `all_records` — `match serde_json::from_slice(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L326 [production] `from_slice` in `seed_wanted` — `let stored: WantedRecord = serde_json::from_slice(&bytes)?;`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L675 [cfg(test)] `from_value` in `page` — `serde_json::from_value(json!({"type": "note", "title": slug, "compiled_truth": "x"}))`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L677 [cfg(test)] `from_value` in `page` — `let options: PutPageOptions = serde_json::from_value(json!({"sourceId": source})).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L683 [cfg(test)] `from_value` in `source` — `let input: SourceInput = serde_json::from_value(json!({"id": id})).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L688 [cfg(test)] `from_value` in `replacement` — `serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/write_attribution.rs`
- L24 [production] `serde_value_function_argument` in `json_text` — `value: Option<&Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L51 [production] `serde_value_function_argument` in `row_json` — `trust_tier: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L52 [production] `serde_value_function_argument` in `row_json` — `write_origin: Option<&Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L138 [production] `from_slice` in `page_versions` — `match serde_json::from_slice::<VersionRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L151 [production] `from_slice` in `timeline_entry` — `match serde_json::from_slice::<TimelineRecord>(v) {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L351 [cfg(test)] `from_value` in `put` — `serde_json::from_value(json!({"type": "note", "title": slug, "compiled_truth": body}))`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L413 [cfg(test)] `from_value` in `a_take_or_fact_outside_its_holder_or_visibility_filter_reads_nothing` — `let take: TakeInput = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L441 [cfg(test)] `from_value` in `a_take_or_fact_outside_its_holder_or_visibility_filter_reads_nothing` — `let args: InsertFactArgs = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L491 [cfg(test)] `from_value` in `a_take_reads_the_trust_tier_and_write_origin_its_write_stamped` — `let take: TakeInput = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L518 [cfg(test)] `from_value` in `the_closed_owner_only_form_alone_hides_a_take_or_timeline_entry` — `let take: TakeInput = serde_json::from_value(json!({`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/write_guards.rs`
- L119 [production] `serde_value_struct_field` in `LivePageBodyRow` — `pub frontmatter: Map<String, Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L593 [cfg(test)] `from_value` in `a_seal_at_the_current_revision_records_the_search_timeline_and_a_stale_one_does_not` — `let input: PageInput = serde_json::from_value(`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/write_misc.rs`
- L27 [production] `serde_value_struct_field` in `SourceStateRow` — `pub config: Map<String, Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-store/src/write_receipt.rs`
- L130 [production] `serde_value_function_argument` in `extend_json` — `row: &mut Map<String, Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-store/src/write_scope/tests.rs`
- L267 [cfg(test)] `serde_value_function_argument` in `rewrite` — `f: impl Fn(&mut Value)`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L57 [cfg(test)] `from_str` in `refused` — `serde_json::from_str(&err.message).unwrap()`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L695 [cfg(test)] `from_value` in `a_projection_update_of_a_fact_stored_before_a_field_existed_passes` — `let record: crate::facts::FactRecord = serde_json::from_value(row.clone()).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L740 [cfg(test)] `from_value` in `an_origin_only_update_of_an_unknown_tier_take_passes_and_a_tier_change_is_refused` — `let input = serde_json::from_value(json!({"page_id": pid, "row_num": 1, "claim": "x",`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/write_scope.rs`
- L92 [production] `serde_value_struct_field` in `WriteScope` — `/// `COALESCE(NULLIF(current_setting('gbrain.write_sources', true), ''), '[]')::jsonb`. allowed: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L203 [production] `serde_value_function_argument` in `field` — `row: &'v Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L207 [production] `serde_value_function_argument` in `text_field` — `row: &Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L212 [production] `serde_value_function_argument` in `same` — `old: &Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L212 [production] `serde_value_function_argument` in `same` — `new: &Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L221 [production] `serde_value_function_argument` in `stripped` — `row: &Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L244 [production] `serde_value_function_argument` in `decoded` — `old: &Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L245 [production] `serde_value_function_argument` in `decoded` — `new: &Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L302 [production] `serde_value_function_argument` in `refusal` — `detail: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L547 [production] `serde_value_function_argument` in `check_source` — `old: &Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L547 [production] `serde_value_function_argument` in `check_source` — `new: &Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L588 [production] `serde_value_function_argument` in `tag_op` — `old: &Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L588 [production] `serde_value_function_argument` in `tag_op` — `new: &Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L113 [production] `from_str` in `new` — `Some(text) => serde_json::from_str(text).unwrap_or_else(|_| json!([])),`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L199 [production] `from_slice` in `decode` — `.map(|b| serde_json::from_slice::<Value>(b).map_err(StoreError::from))`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L248 [production] `from_value` in `decoded` — `let record = serde_json::from_value::<T>(row.clone()?).ok()?;`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-store/src/write_trust.rs`
- L199 [production] `from_str` in `check` — `WRITE_ORIGIN if !value.is_empty() => serde_json::from_str::<Value>(value)`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L295 [production] `from_str` in `write_trust` — `Some(origin) => Some(serde_json::from_str(origin).map_err(|e| {`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-napi/src/boundary_props.rs`
- L288 [production] `serde_value_function_argument` in `paths` — `value: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L309 [production] `serde_value_function_argument` in `node_mut` — `root: &'a mut Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L322 [production] `serde_value_function_argument` in `mutate` — `valid: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L363 [production] `serde_value_function_argument` in `json_arg` — `valid: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L398 [production] `serde_value_function_argument` in `text` — `args: &[Value]`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L402 [production] `serde_value_function_argument` in `number` — `args: &[Value]`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L407 [production] `serde_value_function_argument` in `optional` — `args: &[Value]`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L830 [production] `from_value` in `seed` — `&serde_json::from_value(page_sample()).unwrap(),`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L834 [production] `from_value` in `seed` — `let fact: InsertFactArgs = serde_json::from_value(fact_input()).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L899 [production] `from_value` in `hostile_run` — `&serde_json::from_value(page_sample()).unwrap(),`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-napi/src/families/access_members.rs`
- L21 [production] `serde_value_function_argument` in `insert_access_member` — `spec: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L129 [production] `serde_value_function_argument` in `read_access_members` — `lookup: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/access_read_log.rs`
- L22 [production] `serde_value_function_argument` in `insert_access_read_log_rows` — `rows: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L46 [production] `serde_value_function_argument` in `read_access_read_log` — `query: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L72 [production] `serde_value_function_argument` in `read_access_reads_of_pages` — `query: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L85 [production] `serde_value_function_argument` in `tally_access_reads_of_pages` — `query: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/access_rules.rs`
- L70 [production] `serde_value_function_argument` in `put_access_rule` — `rule: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L81 [production] `serde_value_function_argument` in `put_access_pending_coverage` — `row: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L93 [production] `serde_value_function_argument` in `put_access_policy_revision` — `row: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L158 [production] `serde_value_function_argument` in `read_access_policy_revisions` — `query: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L187 [production] `serde_value_function_argument` in `apply_access_rule_changes` — `changes: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L235 [production] `serde_value_function_argument` in `insert_access_policy_revision` — `row: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L319 [production] `serde_value_function_argument` in `replace_access_invalid_coverage` — `detail: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L357 [production] `serde_value_function_argument` in `record_access_migration_phase` — `receipts: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/alias_fanout_reads.rs`
- L22 [production] `serde_value_function_argument` in `find_pages_by_titles` — `query: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L37 [production] `serde_value_function_argument` in `resolve_case_sensitive_aliases` — `alias_norms: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L38 [production] `serde_value_function_argument` in `resolve_case_sensitive_aliases` — `source_ids: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L66 [production] `serde_value_function_argument` in `read_page_alias_rows` — `source_ids: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L67 [production] `serde_value_function_argument` in `read_page_alias_rows` — `slugs: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/aliases.rs`
- L53 [production] `serde_value_function_argument` in `resolve_slug_with_alias_detailed` — `sources: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L54 [production] `serde_value_function_argument` in `resolve_slug_with_alias_detailed` — `exclude_private: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L86 [production] `serde_value_function_argument` in `resolve_aliases` — `alias_norms: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L87 [production] `serde_value_function_argument` in `resolve_aliases` — `options: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L101 [production] `serde_value_function_argument` in `alias_canonical_refs` — `query: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L117 [production] `serde_value_function_argument` in `set_page_aliases` — `alias_norms: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L154 [production] `serde_value_function_argument` in `replace_derived_aliases` — `aliases: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L170 [production] `serde_value_function_argument` in `list_alias_targets` — `source_ids: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/belief_ledger.rs`
- L52 [production] `serde_value_function_argument` in `read_belief_tombstones` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L65 [production] `serde_value_function_argument` in `read_belief_redactions` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L78 [production] `serde_value_function_argument` in `insert_belief_redaction` — `row: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L91 [production] `serde_value_function_argument` in `release_belief_redactions` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L104 [production] `serde_value_function_argument` in `insert_belief_events` — `rows: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L117 [production] `serde_value_function_argument` in `mark_belief_commits` — `ids: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L130 [production] `serde_value_function_argument` in `read_open_belief_lifetimes` — `pairs: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L153 [production] `serde_value_function_argument` in `mint_belief_lifetime` — `mint: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L166 [production] `serde_value_function_argument` in `rename_belief_lifetime` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L179 [production] `serde_value_function_argument` in `read_moved_belief_lifetimes` — `ids: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L192 [production] `serde_value_function_argument` in `read_belief_history_rows` — `query: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L205 [production] `serde_value_function_argument` in `list_visible_belief_lifetimes` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L239 [production] `serde_value_function_argument` in `read_belief_state_rows` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L326 [production] `serde_value_function_argument` in `list_belief_baseline_pending` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/belief_purge.rs`
- L58 [production] `serde_value_function_argument` in `register_purge_redaction` — `row: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L71 [production] `serde_value_function_argument` in `release_purge_redactions_for_field` — `row: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L97 [production] `serde_value_function_argument` in `replay_page_purges` — `row: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/belief_purge_ledger.rs`
- L26 [production] `serde_value_function_argument` in `list_derived_stream_slugs` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L39 [production] `serde_value_function_argument` in `list_missing_preimages` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L52 [production] `serde_value_function_argument` in `redact_purged_belief_keys` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L65 [production] `serde_value_function_argument` in `read_legacy_claim_fingerprints` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L102 [production] `serde_value_function_argument` in `rewrite_belief_event_fields` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L115 [production] `serde_value_function_argument` in `rechain_belief_prior_hash` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L197 [production] `serde_value_function_argument` in `list_purge_carrier_versions` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/brief_reads.rs`
- L17 [production] `serde_value_function_argument` in `brief_policy` — `policy: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L25 [production] `serde_value_function_argument` in `whole` — `value: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L47 [production] `serde_value_function_argument` in `read_brief_meeting_pages` — `policy: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L48 [production] `serde_value_function_argument` in `read_brief_meeting_pages` — `eligibility: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L72 [production] `serde_value_function_argument` in `read_brief_email_alias_pages` — `policy: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L73 [production] `serde_value_function_argument` in `read_brief_email_alias_pages` — `eligibility: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L89 [production] `serde_value_function_argument` in `read_brief_world_facts` — `fact_ids: Vec<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L90 [production] `serde_value_function_argument` in `read_brief_world_facts` — `policy: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L91 [production] `serde_value_function_argument` in `read_brief_world_facts` — `eligibility: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L113 [production] `serde_value_function_argument` in `read_brief_edit_page` — `max_bytes: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L114 [production] `serde_value_function_argument` in `read_brief_edit_page` — `policy: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L115 [production] `serde_value_function_argument` in `read_brief_edit_page` — `eligibility: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L138 [production] `serde_value_function_argument` in `read_brief_timeline_entry` — `page_id: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L140 [production] `serde_value_function_argument` in `read_brief_timeline_entry` — `policy: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L141 [production] `serde_value_function_argument` in `read_brief_timeline_entry` — `eligibility: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L158 [production] `serde_value_function_argument` in `read_brief_page_versions` — `page_id: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L160 [production] `serde_value_function_argument` in `read_brief_page_versions` — `max_bytes: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L161 [production] `serde_value_function_argument` in `read_brief_page_versions` — `limit: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/calibration_profiles.rs`
- L21 [production] `serde_value_function_argument` in `get_latest_calibration_profile` — `spec: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L33 [production] `serde_value_function_argument` in `is_calibration_profile_unchanged` — `spec: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L45 [production] `serde_value_function_argument` in `insert_calibration_profile` — `row: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/chronicle_events.rs`
- L34 [production] `serde_value_function_argument` in `read_chronicle_depth_row` — `spec: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L47 [production] `serde_value_function_argument` in `list_retired_generation_item_keys` — `spec: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L60 [production] `serde_value_function_argument` in `list_event_projection_rows` — `spec: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L73 [production] `serde_value_function_argument` in `list_page_content_hashes` — `spec: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L86 [production] `serde_value_function_argument` in `list_live_generation_items` — `spec: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L99 [production] `serde_value_function_argument` in `read_event_projection_id` — `spec: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L112 [production] `serde_value_function_argument` in `page_slug_exists` — `spec: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L125 [production] `serde_value_function_argument` in `delete_event_projections` — `spec: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L138 [production] `serde_value_function_argument` in `restore_event_projection` — `spec: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L151 [production] `serde_value_function_argument` in `list_orphaned_chronicle_owners` — `spec: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L173 [production] `serde_value_function_argument` in `list_chronicle_event_slot_rows` — `spec: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/chronicle_executor.rs`
- L19 [production] `serde_value_function_argument` in `arg` — `args: &[Value]`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L31 [production] `serde_value_function_argument` in `chronicle_executor` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L41 [production] `serde_value_function_argument` in `statement` — `a: &[Value]`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L144 [cfg(test)] `from_value` in `campaign` — `serde_json::from_value(json!({ "type": "note", "title": "t", "compiled_truth": "b" }))`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L147 [cfg(test)] `from_value` in `campaign` — `serde_json::from_value(json!({ "sourceId": "default", "index": false })).unwrap();`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

### `rust/crates/gbrain-napi/src/families/chronicle_ledger.rs`
- L20 [production] `serde_value_function_argument` in `upsert_chronicle_row` — `row: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L34 [production] `serde_value_function_argument` in `reserve_chronicle_judge_slot` — `key: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/chronicle_reads.rs`
- L19 [production] `serde_value_function_argument` in `read_chronicle_backfill_batch` — `query: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/chronicle_state.rs`
- L22 [production] `serde_value_function_argument` in `upsert_chronicle_row_checked` — `row: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L35 [production] `serde_value_function_argument` in `read_chronicle_row` — `key: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/chunk_queries.rs`
- L49 [production] `serde_value_function_argument` in `get_chunk_page` — `options: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L62 [production] `serde_value_function_argument` in `get_chunk_windows` — `requests: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L63 [production] `serde_value_function_argument` in `get_chunk_windows` — `options: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L77 [production] `serde_value_function_argument` in `count_chunkless_pages_with_content` — `options: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L93 [production] `serde_value_function_argument` in `list_chunkless_pages_with_content` — `options: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L108 [production] `serde_value_function_argument` in `find_code_definitions` — `input: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L122 [production] `serde_value_function_argument` in `list_symbol_types_for_name` — `input: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L136 [production] `serde_value_function_argument` in `find_code_ref_chunks` — `input: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L150 [production] `serde_value_function_argument` in `count_oversized_embed_skips` — `input: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L163 [production] `serde_value_function_argument` in `code_chunks_exist` — `input: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L177 [production] `serde_value_function_argument` in `has_unsealed_pages` — `input: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L191 [production] `serde_value_function_argument` in `list_qualified_symbol_names` — `input: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L205 [production] `serde_value_function_argument` in `list_symbol_languages` — `input: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L219 [production] `serde_value_function_argument` in `list_supported_chunk_ids` — `input: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L233 [production] `serde_value_function_argument` in `list_symbol_chunk_ids` — `input: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L247 [production] `serde_value_function_argument` in `list_walk_chunk_rows` — `input: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L261 [production] `serde_value_function_argument` in `read_reindex_spend_inputs` — `input: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L275 [production] `serde_value_function_argument` in `list_withdrawal_chunks` — `input: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L289 [production] `serde_value_function_argument` in `delete_chunks_for_pages` — `input: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L302 [production] `serde_value_function_argument` in `delete_chunks_except` — `input: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L316 [production] `serde_value_function_argument` in `list_contextual_mode_candidates` — `input: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L329 [production] `serde_value_function_argument` in `resolve_frozen_hits` — `input: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L344 [production] `serde_value_function_argument` in `read_segment_regions` — `hits: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/chunks.rs`
- L26 [production] `serde_value_function_argument` in `upsert_chunks` — `chunks: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L27 [production] `serde_value_function_argument` in `upsert_chunks` — `options: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L42 [production] `serde_value_function_argument` in `get_chunks` — `options: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L55 [production] `serde_value_function_argument` in `delete_chunks` — `options: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/cli_entities.rs`
- L29 [production] `serde_value_function_argument` in `read_mention_index_status` — `query: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L43 [production] `serde_value_function_argument` in `count_mention_due_since` — `query: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L58 [production] `serde_value_function_argument` in `recount_mention_index_status` — `query: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L72 [production] `serde_value_function_argument` in `count_pages_due_for_mentions` — `query: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L85 [production] `serde_value_function_argument` in `count_pages_due_for_mentions_at` — `query: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L98 [production] `serde_value_function_argument` in `read_identity_sibling_candidates` — `query: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L116 [production] `serde_value_function_argument` in `read_sibling_group_rows` — `policy: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L164 [production] `serde_value_function_argument` in `read_live_page_types` — `policy: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L186 [production] `serde_value_function_argument` in `read_trigram_candidates` — `policy: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L236 [production] `serde_value_function_argument` in `read_named_entity_slugs` — `policy: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L299 [production] `serde_value_function_argument` in `read_retirement_hop` — `policy: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L318 [production] `serde_value_function_argument` in `read_entity_card_rows` — `matcher: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L319 [production] `serde_value_function_argument` in `read_entity_card_rows` — `policy: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L341 [production] `serde_value_function_argument` in `read_ignored_privacy_label_pages` — `scope: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L372 [production] `serde_value_function_argument` in `list_name_variant_candidates` — `query: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L403 [production] `serde_value_function_argument` in `list_visible_name_variant_candidates` — `query: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L404 [production] `serde_value_function_argument` in `list_visible_name_variant_candidates` — `policy: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L427 [production] `serde_value_function_argument` in `list_name_variant_card_candidates` — `query: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L428 [production] `serde_value_function_argument` in `list_name_variant_card_candidates` — `policy: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L452 [production] `serde_value_function_argument` in `read_visible_variant_pages` — `policy: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L508 [production] `serde_value_function_argument` in `read_page_titles_by_id` — `ids: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L531 [production] `serde_value_function_argument` in `read_page_chunker_version` — `page_id: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/cli_reads_admin.rs`
- L23 [production] `serde_value_function_argument` in `list_visible_page_slugs` — `policy: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/cli_reads_doctor_brain.rs`
- L18 [production] `serde_value_function_argument` in `list_interim_stored_object_counts` — `input: serde_json::Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/cli_reads_doctor_checkpoints.rs`
- L18 [production] `serde_value_function_argument` in `write_doctor_last_known` — `input: serde_json::Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L69 [production] `serde_value_function_argument` in `read_held_hit_rows` — `query: serde_json::Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/cli_reads_doctor_drift.rs`
- L17 [production] `serde_value_function_argument` in `list_drift_live_rows` — `input: serde_json::Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L29 [production] `serde_value_function_argument` in `list_drift_version_rows` — `input: serde_json::Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/cli_reads_doctor_facts_trust.rs`
- L18 [production] `serde_value_function_argument` in `count_conversation_pipeline_pages` — `input: serde_json::Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L46 [production] `serde_value_function_argument` in `count_row_trust_tiers` — `input: serde_json::Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L58 [production] `serde_value_function_argument` in `count_claim_lifted_rows` — `input: serde_json::Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L70 [production] `serde_value_function_argument` in `count_legacy_unknown_by_source` — `input: serde_json::Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/cli_reads_doctor_fence.rs`
- L17 [production] `serde_value_function_argument` in `list_fence_census_sources` — `input: serde_json::Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L29 [production] `serde_value_function_argument` in `read_fence_pass_horizon` — `input: serde_json::Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L41 [production] `serde_value_function_argument` in `list_fence_census_pages` — `input: serde_json::Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L53 [production] `serde_value_function_argument` in `list_live_fence_page_ids` — `input: serde_json::Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L65 [production] `serde_value_function_argument` in `read_fence_checkpoint_record` — `input: serde_json::Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L77 [production] `serde_value_function_argument` in `write_fence_scan_record` — `input: serde_json::Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L89 [production] `serde_value_function_argument` in `upsert_fence_candidate_part` — `input: serde_json::Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L101 [production] `serde_value_function_argument` in `clear_fence_candidate_parts` — `input: serde_json::Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L113 [production] `serde_value_function_argument` in `list_fence_candidate_records` — `input: serde_json::Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L125 [production] `serde_value_function_argument` in `count_segmented_fence_pages` — `input: serde_json::Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/cli_reads_doctor_search.rs`
- L106 [production] `serde_value_function_argument` in `count_atom_extraction_backlog` — `query: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L120 [production] `serde_value_function_argument` in `read_projection_backlog` — `scope: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/cli_reads_doctor_terminal.rs`
- L16 [production] `serde_value_function_argument` in `read_terminal_failure_groups` — `input: serde_json::Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L28 [production] `serde_value_function_argument` in `list_terminal_failure_batch` — `input: serde_json::Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/cli_reads_export.rs`
- L22 [production] `serde_value_function_argument` in `list_export_page_keys` — `q: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L66 [production] `serde_value_function_argument` in `read_export_page_rows` — `ids: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L78 [production] `serde_value_function_argument` in `normalize_fence_lines` — `bodies: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L79 [production] `serde_value_function_argument` in `normalize_fence_lines` — `timelines: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/cli_reads_import.rs`
- L66 [production] `serde_value_function_argument` in `list_guest_source_ids` — `source_ids: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L87 [production] `serde_value_function_argument` in `read_page_trust_rows` — `lookup: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L99 [production] `serde_value_function_argument` in `read_row_trust_rows` — `lookup: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L166 [production] `serde_value_function_argument` in `filter_pages_at_revision` — `refs: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/cli_reads_ops.rs`
- L23 [production] `serde_value_function_argument` in `scan_exact_batch` — `input: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L35 [production] `serde_value_function_argument` in `next_live_page_after` — `after_page_id: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L47 [production] `serde_value_function_argument` in `list_exact_identity_candidates` — `input: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L56 [production] `serde_value_function_argument` in `rank_entities` — `input: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L67 [production] `serde_value_function_argument` in `list_extraction_pending_pages` — `input: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L80 [production] `serde_value_function_argument` in `read_rank_coverage` — `input: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L93 [production] `serde_value_function_argument` in `read_exact_snippet_chunks` — `input: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L105 [production] `serde_value_function_argument` in `list_exact_rescan_chunks` — `input: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/cli_reads_search_pages.rs`
- L32 [production] `serde_value_function_argument` in `generated_pages_in` — `ids: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L44 [production] `serde_value_function_argument` in `live_page_ids_at` — `refs: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L57 [production] `serde_value_function_argument` in `read_page_twin_candidates` — `query: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L71 [production] `serde_value_function_argument` in `read_page_twin_meta` — `ids: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/cli_reads_sweep.rs`
- L17 [production] `serde_value_function_argument` in `list_facts_fence_pages` — `input: serde_json::Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L29 [production] `serde_value_function_argument` in `list_sweep_stale_pages` — `input: serde_json::Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L41 [production] `serde_value_function_argument` in `list_sweep_deferred_pages` — `input: serde_json::Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L53 [production] `serde_value_function_argument` in `list_page_refs_for_slugs` — `input: serde_json::Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/cli_sources.rs`
- L93 [production] `serde_value_function_argument` in `read_reason_purge_tombstones` — `pair: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L111 [production] `serde_value_function_argument` in `write_reason_purge_tombstones` — `pairs: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L195 [production] `serde_value_function_argument` in `read_page_identity` — `page_id: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L238 [production] `serde_value_function_argument` in `insert_source` — `config: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L255 [production] `serde_value_function_argument` in `read_sources_not_readable` — `policy: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/code_edges.rs`
- L20 [production] `serde_value_function_argument` in `add_code_edges` — `edges: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L32 [production] `serde_value_function_argument` in `delete_code_edges_for_chunks` — `chunk_ids: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L45 [production] `serde_value_function_argument` in `clear_code_edges_leaving_chunks` — `chunk_ids: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L58 [production] `serde_value_function_argument` in `get_callers_of` — `lookup: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L71 [production] `serde_value_function_argument` in `get_callees_of` — `lookup: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L84 [production] `serde_value_function_argument` in `get_edges_by_chunk` — `options: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L108 [production] `serde_value_function_argument` in `get_code_traversal_cache` — `key: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L121 [production] `serde_value_function_argument` in `put_code_traversal_cache` — `row: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L134 [production] `serde_value_function_argument` in `clear_code_traversal_cache` — `scope: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/concept_rebuild.rs`
- L26 [production] `serde_value_function_argument` in `read_held_concept` — `page_id: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L39 [production] `serde_value_function_argument` in `is_concept_still_held` — `page_id: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L57 [production] `serde_value_function_argument` in `lock_held_concept` — `page_id: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L80 [production] `serde_value_function_argument` in `lock_live_concept_members` — `members: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L108 [production] `serde_value_function_argument` in `list_concept_incoming_links` — `page_id: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L122 [production] `serde_value_function_argument` in `carry_concept_incoming_links` — `incoming: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L123 [production] `serde_value_function_argument` in `carry_concept_incoming_links` — `old_id: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L140 [production] `serde_value_function_argument` in `read_tombstone_window` — `page_id: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L153 [production] `serde_value_function_argument` in `read_concept_stated_kinds` — `page_id: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L156 [production] `serde_value_function_argument` in `read_concept_stated_kinds` — `lists: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L173 [production] `serde_value_function_argument` in `read_rebuild_access` — `page_id: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L174 [production] `serde_value_function_argument` in `read_rebuild_access` — `open_policy: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L191 [production] `serde_value_function_argument` in `read_held_concept_rows` — `member_policy: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/config.rs`
- L71 [production] `serde_value_function_argument` in `get_config_values` — `keys: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/connector_orphans.rs`
- L24 [production] `serde_value_function_argument` in `list_orphan_connector_checkpoints` — `loadable: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L47 [production] `serde_value_function_argument` in `count_connector_checkpoints_keyed` — `keys: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L67 [production] `serde_value_function_argument` in `delete_orphan_connector_checkpoint` — `loadable: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/contradictions.rs`
- L22 [production] `serde_value_function_argument` in `write_contradictions_run` — `row: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L56 [production] `serde_value_function_argument` in `get_contradiction_cache_entry` — `key: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L69 [production] `serde_value_function_argument` in `put_contradiction_cache_entry` — `entry: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/decide_proposals.rs`
- L21 [production] `serde_value_function_argument` in `insert_decide_proposal` — `input: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L52 [production] `serde_value_function_argument` in `list_decide_proposals` — `options: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L65 [production] `serde_value_function_argument` in `list_pending_contradictions` — `filter: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L77 [production] `serde_value_function_argument` in `transition_decide_proposal` — `input: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L104 [production] `serde_value_function_argument` in `insert_decide_review_proposal` — `input: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L138 [production] `serde_value_function_argument` in `transition_decide_review_proposal` — `input: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L185 [production] `serde_value_function_argument` in `apply_decide_review_queue` — `op: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L213 [production] `serde_value_function_argument` in `apply_decide_sweep_deferred` — `op: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/decide_store.rs`
- L63 [production] `serde_value_function_argument` in `insert_decide_spend` — `rows: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L93 [production] `serde_value_function_argument` in `insert_decide_receipts` — `rows: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L187 [production] `serde_value_function_argument` in `insert_decide_calibration` — `row: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L202 [production] `serde_value_function_argument` in `store_decide_qualification` — `q: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/derivation_trust.rs`
- L24 [production] `serde_value_function_argument` in `lower_trust_tier` — `spec: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L37 [production] `serde_value_function_argument` in `count_derived_row_taint` — `spec: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L50 [production] `serde_value_function_argument` in `stamp_page_frontmatter` — `spec: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/dream.rs`
- L34 [production] `serde_value_function_argument` in `put_dream_verdict` — `verdict: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/dream_config.rs`
- L23 [production] `serde_value_function_argument` in `ensure_dream_map_config_row` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L36 [production] `serde_value_function_argument` in `lock_dream_map_config_row` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L49 [production] `serde_value_function_argument` in `write_dream_map_config_row` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L62 [production] `serde_value_function_argument` in `record_dream_breaker_reset` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/dream_cycle.rs`
- L52 [production] `serde_value_function_argument` in `list_dream_job_created_at` — `ids: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L95 [production] `serde_value_function_argument` in `list_dream_child_job_timings` — `ids: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L120 [production] `serde_value_function_argument` in `stamp_dream_page_provenance` — `stamp: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L144 [production] `serde_value_function_argument` in `count_dream_provenance_pages` — `query: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L170 [production] `serde_value_function_argument` in `list_dream_atom_pages` — `policy: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L216 [production] `serde_value_function_argument` in `list_consolidation_claim_values` — `ids: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L229 [production] `serde_value_function_argument` in `list_consolidation_claim_shapes` — `ids: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L255 [production] `serde_value_function_argument` in `list_readers_sourced_fact_ids` — `ids: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/edge_proposals.rs`
- L29 [production] `serde_value_function_argument` in `list_edge_contradiction_candidates` — `query: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L57 [production] `serde_value_function_argument` in `record_edge_proposal` — `proposal: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L165 [production] `serde_value_function_argument` in `list_edge_proposal_cli_rows` — `filter: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/embed_stale_work.rs`
- L17 [production] `serde_value_function_argument` in `count_archived_embedding_work` — `options: serde_json::Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L32 [production] `serde_value_function_argument` in `count_embed_pending_projections` — `scope: serde_json::Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L47 [production] `serde_value_function_argument` in `list_embed_pending_projections` — `scope: serde_json::Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L63 [production] `serde_value_function_argument` in `list_embed_projection_repair_pages` — `scope: serde_json::Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L120 [production] `serde_value_function_argument` in `has_embedding_signature_drift` — `options: serde_json::Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L146 [production] `serde_value_function_argument` in `invalidate_content_drift_chunks` — `window: serde_json::Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/embedding_catalog.rs`
- L31 [production] `serde_value_function_argument` in `read_stale_fact_embedding_census` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L44 [production] `serde_value_function_argument` in `list_stale_fact_embedding_batch` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L111 [production] `serde_value_function_argument` in `read_chunk_vector_column` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L130 [production] `serde_value_function_argument` in `has_stored_vectors` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L143 [production] `serde_value_function_argument` in `count_stale_fact_embeddings` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L157 [production] `serde_value_function_argument` in `install_fact_embeddings` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/embedding_install.rs`
- L23 [production] `serde_value_function_argument` in `read_embedding_completion` — `page_id: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L24 [production] `serde_value_function_argument` in `read_embedding_completion` — `options: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L38 [production] `serde_value_function_argument` in `install_chunk_embeddings` — `page_id: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L39 [production] `serde_value_function_argument` in `install_chunk_embeddings` — `rows: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L53 [production] `serde_value_function_argument` in `lock_effect_claim_row` — `effect_id: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/embeddings.rs`
- L26 [production] `serde_value_function_argument` in `get_embeddings_by_chunk_ids` — `ids: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L39 [production] `serde_value_function_argument` in `cosines_by_chunk_ids` — `ids: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L72 [production] `serde_value_function_argument` in `count_stale_chunks` — `options: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L94 [production] `serde_value_function_argument` in `sum_stale_chunk_chars` — `options: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L107 [production] `serde_value_function_argument` in `list_stale_chunks` — `options: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L120 [production] `serde_value_function_argument` in `set_page_embedding_signature` — `options: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L150 [production] `serde_value_function_argument` in `invalidate_stale_signature_embeddings` — `options: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L164 [production] `serde_value_function_argument` in `invalidate_content_drift_embeddings` — `options: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L179 [production] `serde_value_function_argument` in `read_embedding_state_counts` — `options: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L192 [production] `serde_value_function_argument` in `list_embedding_state_rows` — `options: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L207 [production] `serde_value_function_argument` in `get_chunks_with_embeddings` — `options: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L220 [production] `serde_value_function_argument` in `update_take_embeddings` — `rows: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L233 [production] `serde_value_function_argument` in `get_take_embeddings` — `ids: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L246 [production] `serde_value_function_argument` in `count_stale_takes` — `options: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L258 [production] `serde_value_function_argument` in `list_stale_takes` — `options: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/entity_identities.rs`
- L22 [production] `serde_value_function_argument` in `link_entity_identity` — `input: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L52 [production] `serde_value_function_argument` in `list_entity_identities` — `filter: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L67 [production] `serde_value_function_argument` in `read_entity_identity_ids_for_pages` — `source_ids: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L68 [production] `serde_value_function_argument` in `read_entity_identity_ids_for_pages` — `slugs: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L95 [production] `serde_value_function_argument` in `list_entity_key_rows` — `opts: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L116 [production] `serde_value_function_argument` in `list_restricted_identity_members` — `members: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L117 [production] `serde_value_function_argument` in `list_restricted_identity_members` — `policy: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L134 [production] `serde_value_function_argument` in `apply_identity_decisions` — `input: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/eval_capture.rs`
- L20 [production] `serde_value_function_argument` in `log_eval_candidate` — `input: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L34 [production] `serde_value_function_argument` in `list_eval_candidates` — `filter: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L89 [production] `serde_value_function_argument` in `list_eval_capture_failures` — `filter: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/eval_harness_reads.rs`
- L24 [production] `serde_value_function_argument` in `get_facts_by_ids` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L38 [production] `serde_value_function_argument` in `find_live_facts_by_text` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L54 [production] `serde_value_function_argument` in `has_table` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L63 [production] `serde_value_function_argument` in `has_column` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L83 [production] `serde_value_function_argument` in `scan_text_columns` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L104 [production] `serde_value_function_argument` in `restore_managed_persistence` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/extract_bookkeeping.rs`
- L45 [production] `serde_value_function_argument` in `upsert_extract_rollup_day` — `delta: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/extraction.rs`
- L23 [production] `serde_value_function_argument` in `count_stale_pages_for_extraction` — `options: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L39 [production] `serde_value_function_argument` in `read_extraction_lag_counts` — `options: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L52 [production] `serde_value_function_argument` in `list_stale_pages_for_extraction` — `options: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L64 [production] `serde_value_function_argument` in `mark_pages_extracted_batch` — `refs: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L81 [production] `serde_value_function_argument` in `read_page_comparison_columns` — `refs: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L95 [production] `serde_value_function_argument` in `mark_pages_attendance_blocked` — `refs: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L109 [production] `serde_value_function_argument` in `count_stale_frontmatter_key_pages` — `options: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L124 [production] `serde_value_function_argument` in `list_stale_frontmatter_key_pages` — `options: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L139 [production] `serde_value_function_argument` in `strip_stale_frontmatter_keys` — `options: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/fact_relink.rs`
- L26 [production] `serde_value_function_argument` in `upsert_fact_relink_attempt` — `attempt: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L27 [production] `serde_value_function_argument` in `upsert_fact_relink_attempt` — `opts: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L43 [production] `serde_value_function_argument` in `list_fact_relink_outcomes` — `fact_ids: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L44 [production] `serde_value_function_argument` in `list_fact_relink_outcomes` — `outcomes: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L72 [production] `serde_value_function_argument` in `count_fact_relink_outcomes` — `source_ids: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/fact_relink_writes.rs`
- L26 [production] `serde_value_function_argument` in `place_relinked_fact` — `placement: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L40 [production] `serde_value_function_argument` in `link_conversation_fact` — `link: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L54 [production] `serde_value_function_argument` in `list_conversation_relink_pages` — `q: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/facts.rs`
- L25 [production] `serde_value_function_argument` in `insert_fact` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L34 [production] `serde_value_function_argument` in `insert_facts` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L46 [production] `serde_value_function_argument` in `delete_facts_for_page` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L56 [production] `serde_value_function_argument` in `expire_fact` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L68 [production] `serde_value_function_argument` in `expire_fact_until` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L81 [production] `serde_value_function_argument` in `list_facts_by_entity` — `query: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L94 [production] `serde_value_function_argument` in `list_facts_since` — `query: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L107 [production] `serde_value_function_argument` in `list_facts_keyset` — `query: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L120 [production] `serde_value_function_argument` in `list_facts_by_session` — `query: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L133 [production] `serde_value_function_argument` in `list_supersessions` — `query: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L147 [production] `serde_value_function_argument` in `find_candidate_duplicates` — `query: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L160 [production] `serde_value_function_argument` in `find_trajectory` — `query: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L185 [production] `serde_value_function_argument` in `list_fence_retire_candidates` — `target: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L214 [production] `serde_value_function_argument` in `list_fact_ids_by_source_prefix` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L243 [production] `serde_value_function_argument` in `restore_fact_preimage` — `preimage: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L268 [production] `serde_value_function_argument` in `list_unattributed_facts` — `query: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L282 [production] `serde_value_function_argument` in `page_collapse_facts` — `ids: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L283 [production] `serde_value_function_argument` in `page_collapse_facts` — `body_ids: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/facts_captured.rs`
- L31 [production] `serde_value_function_argument` in `list_fence_rewrite_rows` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L44 [production] `serde_value_function_argument` in `expire_captured_facts` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L57 [production] `serde_value_function_argument` in `list_expired_fact_ids` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L70 [production] `serde_value_function_argument` in `list_source_incarnations` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L83 [production] `serde_value_function_argument` in `read_entity_rehome_state` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L96 [production] `serde_value_function_argument` in `rehome_entity_facts` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/facts_conversation.rs`
- L30 [production] `serde_value_function_argument` in `read_newest_conversation_fact_id` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L43 [production] `serde_value_function_argument` in `max_conversation_row_num` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L56 [production] `serde_value_function_argument` in `lock_page_by_id` — `page_id: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L69 [production] `serde_value_function_argument` in `list_held_fact_slots` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L82 [production] `serde_value_function_argument` in `count_active_conversation_facts` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L95 [production] `serde_value_function_argument` in `count_page_conversation_facts` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L108 [production] `serde_value_function_argument` in `count_conversation_window_facts` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L121 [production] `serde_value_function_argument` in `count_conversation_facts_outside_windows` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L134 [production] `serde_value_function_argument` in `stamp_conversation_source_windows` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L147 [production] `serde_value_function_argument` in `move_conversation_source_windows` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L160 [production] `serde_value_function_argument` in `delete_conversation_outcome_rows` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L173 [production] `serde_value_function_argument` in `clear_conversation_page_facts` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L186 [production] `serde_value_function_argument` in `narrow_conversation_expired_copies` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L199 [production] `serde_value_function_argument` in `find_spent_conversation_request` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L212 [production] `serde_value_function_argument` in `list_conversation_batch_requests` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L225 [production] `serde_value_function_argument` in `read_stored_conversation_entry` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L238 [production] `serde_value_function_argument` in `read_principal_counters` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L251 [production] `serde_value_function_argument` in `count_conversation_pages_to_extract` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L264 [production] `serde_value_function_argument` in `list_merged_entity_aliases` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L277 [production] `serde_value_function_argument` in `list_entity_hint_pages` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L290 [production] `serde_value_function_argument` in `list_active_derived_owner_entities` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L303 [production] `serde_value_function_argument` in `read_relink_source` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L316 [production] `serde_value_function_argument` in `read_reextract_outcome_row` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L329 [production] `serde_value_function_argument` in `read_conversation_slot_value_hash` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L342 [production] `serde_value_function_argument` in `list_purge_tombstone_matches` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L355 [production] `serde_value_function_argument` in `find_same_claim_fence_row` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L368 [production] `serde_value_function_argument` in `find_ontology_twin` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L381 [production] `serde_value_function_argument` in `list_unbacked_conversation_rows` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L394 [production] `serde_value_function_argument` in `list_unlinked_conversation_rows` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L407 [production] `serde_value_function_argument` in `list_cleared_relinked_facts` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L420 [production] `serde_value_function_argument` in `read_fact_context` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L433 [production] `serde_value_function_argument` in `count_embedded_facts_among` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/facts_cycle.rs`
- L25 [production] `serde_value_function_argument` in `list_active_facts_for_entity` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L38 [production] `serde_value_function_argument` in `list_fresh_extraction_outcomes` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L54 [production] `serde_value_function_argument` in `read_fact_subject` — `id: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L66 [production] `serde_value_function_argument` in `facts_or_aliases_may_match` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L79 [production] `serde_value_function_argument` in `read_fact_for_forget` — `id: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L92 [production] `serde_value_function_argument` in `list_facts_for_page` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L105 [production] `serde_value_function_argument` in `count_legacy_facts_pending` — `source_id: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L118 [production] `serde_value_function_argument` in `count_unconsolidated_facts_by_source` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L131 [production] `serde_value_function_argument` in `find_bulk_fact_days` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L144 [production] `serde_value_function_argument` in `max_fence_row_num` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L157 [production] `serde_value_function_argument` in `read_page_file_origin` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L170 [production] `serde_value_function_argument` in `read_live_stored_body` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L183 [production] `serde_value_function_argument` in `read_fence_row_occupant` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L196 [production] `serde_value_function_argument` in `list_stored_fence_fact_rows` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L209 [production] `serde_value_function_argument` in `count_world_facts` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/facts_cycle_fence.rs`
- L37 [production] `serde_value_function_argument` in `list_fence_row_supersession` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L50 [production] `serde_value_function_argument` in `set_fact_superseded_by` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L63 [production] `serde_value_function_argument` in `expire_fact_in_place` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L76 [production] `serde_value_function_argument` in `expire_and_detach_fact` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L89 [production] `serde_value_function_argument` in `update_fence_fact_cells` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L102 [production] `serde_value_function_argument` in `list_held_widening_fact_ids` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L115 [production] `serde_value_function_argument` in `list_expirable_fact_ids_of_deleted_page` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L128 [production] `serde_value_function_argument` in `read_deleted_page_body` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L141 [production] `serde_value_function_argument` in `expire_facts_by_ids` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/facts_doctor.rs`
- L26 [production] `serde_value_function_argument` in `list_conversation_fact_rows` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L39 [production] `serde_value_function_argument` in `count_redacted_facts` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L67 [production] `serde_value_function_argument` in `count_unlinked_facts_by_origin` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L80 [production] `serde_value_function_argument` in `count_unlinked_fact_stats` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L93 [production] `serde_value_function_argument` in `list_unlinked_conversation_slugs` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L106 [production] `serde_value_function_argument` in `count_fact_embedding_coverage` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L119 [production] `serde_value_function_argument` in `count_segmented_census_pages` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/facts_forget.rs`
- L23 [production] `serde_value_function_argument` in `expire_fact_superseded` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L36 [production] `serde_value_function_argument` in `expire_fact_at_date` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L49 [production] `serde_value_function_argument` in `read_withdrawal_anchor` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/facts_held.rs`
- L24 [production] `serde_value_function_argument` in `held_entity_page_deleted` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L37 [production] `serde_value_function_argument` in `held_target_page_live` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L50 [production] `serde_value_function_argument` in `read_held_access_state` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L63 [production] `serde_value_function_argument` in `list_held_move_rows` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L76 [production] `serde_value_function_argument` in `list_struck_held_rows` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L89 [production] `serde_value_function_argument` in `read_held_row_visibility` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L99 [production] `serde_value_function_argument` in `held_move_due` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L111 [production] `serde_value_function_argument` in `read_held_config_value` — `name: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L124 [production] `serde_value_function_argument` in `read_held_page_location` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L137 [production] `serde_value_function_argument` in `read_held_versions_edited` — `request_id: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L150 [production] `serde_value_function_argument` in `scan_unfenced_fact_rows` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L163 [production] `serde_value_function_argument` in `list_held_fact_rows` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L176 [production] `serde_value_function_argument` in `list_fenced_facts_of_missing_pages` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/facts_holding_purges.rs`
- L22 [production] `serde_value_function_argument` in `insert_holding_page_purges` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/facts_labels.rs`
- L21 [production] `serde_value_function_argument` in `list_label_fact_candidates` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L35 [production] `serde_value_function_argument` in `list_segmented_label_pages` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L49 [production] `serde_value_function_argument` in `has_active_audit_marker` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/facts_loops.rs`
- L26 [production] `serde_value_function_argument` in `upsert_open_loop` — `input: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L36 [production] `serde_value_function_argument` in `list_open_loops` — `opts: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/facts_phantom.rs`
- L25 [production] `serde_value_function_argument` in `list_phantom_fact_rows` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L38 [production] `serde_value_function_argument` in `list_canonical_fence_row_nums` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L51 [production] `serde_value_function_argument` in `list_active_fact_ids_of_page` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L64 [production] `serde_value_function_argument` in `list_fact_ids_still_on_page` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L77 [production] `serde_value_function_argument` in `move_fact_to_page` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L100 [production] `serde_value_function_argument` in `list_root_page_slugs_after` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L133 [production] `serde_value_function_argument` in `list_link_ids_on_page` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L146 [production] `serde_value_function_argument` in `repoint_inbound_links` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L159 [production] `serde_value_function_argument` in `repoint_outbound_links` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/facts_provenance.rs`
- L22 [production] `serde_value_function_argument` in `list_fact_provenance` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/facts_purge.rs`
- L31 [production] `serde_value_function_argument` in `count_fact_fingerprint_leftovers` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L44 [production] `serde_value_function_argument` in `list_derived_rows` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L58 [production] `serde_value_function_argument` in `record_derivation_inputs` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L71 [production] `serde_value_function_argument` in `load_purge_target` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L84 [production] `serde_value_function_argument` in `plan_fact_purge_ids` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L97 [production] `serde_value_function_argument` in `list_relink_candidate_rows` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L110 [production] `serde_value_function_argument` in `count_relink_candidates` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L123 [production] `serde_value_function_argument` in `list_similar_active_facts` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L136 [production] `serde_value_function_argument` in `find_active_single_fact` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L149 [production] `serde_value_function_argument` in `list_unfenced_fact_rows` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L162 [production] `serde_value_function_argument` in `list_held_fence_fact_rows` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L175 [production] `serde_value_function_argument` in `list_withdrawal_slugs` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L188 [production] `serde_value_function_argument` in `expire_facts_by_withdrawal` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L201 [production] `serde_value_function_argument` in `list_facts_reconcile_backlog` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L214 [production] `serde_value_function_argument` in `settle_facts_reconcile` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L227 [production] `serde_value_function_argument` in `lock_reconcile_revision` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L240 [production] `serde_value_function_argument` in `select_facts_reconcile_drain` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L253 [production] `serde_value_function_argument` in `insert_fact_purge` — `row: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L266 [production] `serde_value_function_argument` in `upsert_page_purges` — `row: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L279 [production] `serde_value_function_argument` in `insert_take_purge` — `row: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/facts_purge_journal.rs`
- L22 [production] `serde_value_function_argument` in `read_delete_page_request` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L35 [production] `serde_value_function_argument` in `list_purge_effects` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/facts_purge_receipt.rs`
- L26 [production] `serde_value_function_argument` in `list_segmented_page_bodies` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L39 [production] `serde_value_function_argument` in `list_segmented_version_bodies` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L52 [production] `serde_value_function_argument` in `list_fact_contexts_for_purge_probe` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L66 [production] `serde_value_function_argument` in `list_nearest_facts_for_purge` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L79 [production] `serde_value_function_argument` in `list_page_source_paths_for_purge` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L98 [production] `serde_value_function_argument` in `list_page_prose_hits` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L111 [production] `serde_value_function_argument` in `count_purge_fingerprint_residue` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/facts_purge_tx.rs`
- L26 [production] `serde_value_function_argument` in `list_purge_stream_slugs` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L39 [production] `serde_value_function_argument` in `list_purged_page_revisions` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L52 [production] `serde_value_function_argument` in `set_purge_version_body` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L65 [production] `serde_value_function_argument` in `redact_version_change_reasons` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L78 [production] `serde_value_function_argument` in `expire_derived_facts` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L91 [production] `serde_value_function_argument` in `deactivate_derived_takes` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L104 [production] `serde_value_function_argument` in `soft_delete_derived_pages` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L117 [production] `serde_value_function_argument` in `find_purge_blocked_publication` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L130 [production] `serde_value_function_argument` in `mark_needs_rederive` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L153 [production] `serde_value_function_argument` in `list_segmented_versions_for_purge` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L176 [production] `serde_value_function_argument` in `delete_unreferenced_purged_texts` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/facts_quoted.rs`
- L22 [production] `serde_value_function_argument` in `list_readable_page_slugs` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/facts_recall.rs`
- L53 [production] `serde_value_function_argument` in `read_own_member_fact_ids` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L90 [production] `serde_value_function_argument` in `list_nearest_facts` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L100 [production] `serde_value_function_argument` in `list_slot_rows` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L112 [production] `serde_value_function_argument` in `read_unslotted_transition_rows` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L125 [production] `serde_value_function_argument` in `list_pool_unbacked_keys` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L138 [production] `serde_value_function_argument` in `list_call_off_cue_facts` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L151 [production] `serde_value_function_argument` in `list_pool_entity_pairs` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L164 [production] `serde_value_function_argument` in `list_pooled_fact_rows` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/facts_remember.rs`
- L30 [production] `serde_value_function_argument` in `read_fact_entity_slug_by_id` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L43 [production] `serde_value_function_argument` in `read_supersession_replacement` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L56 [production] `serde_value_function_argument` in `link_superseded_fact` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L69 [production] `serde_value_function_argument` in `list_facts_to_retire_from_page` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L82 [production] `serde_value_function_argument` in `list_fact_rows_by_ids` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L95 [production] `serde_value_function_argument` in `read_fact_visibility` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L108 [production] `serde_value_function_argument` in `read_fact_activity` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L121 [production] `serde_value_function_argument` in `read_review_accepted_mark` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L134 [production] `serde_value_function_argument` in `read_pair_fact_row` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L147 [production] `serde_value_function_argument` in `expire_superseded_fact` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L160 [production] `serde_value_function_argument` in `retire_superseded_fact` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L173 [production] `serde_value_function_argument` in `restore_superseded_fact` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L186 [production] `serde_value_function_argument` in `read_replacement_target` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L199 [production] `serde_value_function_argument` in `read_member_page_withdrawal` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L212 [production] `serde_value_function_argument` in `read_claim_withdrawal` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/facts_repair.rs`
- L32 [production] `serde_value_function_argument` in `list_extractor_facts_for_classification` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L46 [production] `serde_value_function_argument` in `list_session_facts_for_classification` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L59 [production] `serde_value_function_argument` in `list_session_fact_twins` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L73 [production] `serde_value_function_argument` in `list_captured_facts_for_classification` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L87 [production] `serde_value_function_argument` in `list_world_facts_from_private_sources` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L101 [production] `serde_value_function_argument` in `count_label_facts` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L115 [production] `serde_value_function_argument` in `count_purged_page_facts` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L128 [production] `serde_value_function_argument` in `list_unwithdrawn_facts` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L141 [production] `serde_value_function_argument` in `list_closed_consolidation_ties` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L154 [production] `serde_value_function_argument` in `list_pageless_entity_facts` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L167 [production] `serde_value_function_argument` in `list_ontology_fact_candidates` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L180 [production] `serde_value_function_argument` in `list_duplicate_fact_rows` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L193 [production] `serde_value_function_argument` in `list_facts_on_valid_day` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L206 [production] `serde_value_function_argument` in `read_live_page_by_path` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L219 [production] `serde_value_function_argument` in `list_purged_page_fact_candidates` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L232 [production] `serde_value_function_argument` in `list_facts_home_candidates` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L245 [production] `serde_value_function_argument` in `list_held_home_rows` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L258 [production] `serde_value_function_argument` in `list_orphaned_fence_rows` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L271 [production] `serde_value_function_argument` in `read_fact_snapshots` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/facts_rest.rs`
- L25 [production] `serde_value_function_argument` in `list_claim_conflict_pairs` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L38 [production] `serde_value_function_argument` in `count_claim_conflict_pairs` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L51 [production] `serde_value_function_argument` in `read_live_fact_entity_page` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L64 [production] `serde_value_function_argument` in `list_contested_proposal_pairs` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L77 [production] `serde_value_function_argument` in `expire_facts_of_gone_pages` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/facts_session_takes.rs`
- L25 [production] `serde_value_function_argument` in `list_agent_session_take_candidates` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L39 [production] `serde_value_function_argument` in `list_settled_session_facts` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L52 [production] `serde_value_function_argument` in `reattribute_session_facts` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L65 [production] `serde_value_function_argument` in `retire_session_takes` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L78 [production] `serde_value_function_argument` in `list_other_attributed_fact_ids` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L91 [production] `serde_value_function_argument` in `list_inactive_take_ids` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/facts_text_repair.rs`
- L22 [production] `serde_value_function_argument` in `list_redacted_fact_candidates` — `query: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L35 [production] `serde_value_function_argument` in `restore_redacted_fact_texts` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L48 [production] `serde_value_function_argument` in `list_projected_fence_rows` — `query: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L61 [production] `serde_value_function_argument` in `list_unexpired_fact_ids` — `query: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L74 [production] `serde_value_function_argument` in `expire_fact_with_note` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L87 [production] `serde_value_function_argument` in `expire_page_facts_by_source` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L100 [production] `serde_value_function_argument` in `read_max_fact_row_num` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L113 [production] `serde_value_function_argument` in `has_active_fact_text` — `query: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L136 [production] `serde_value_function_argument` in `list_fence_fact_row_nums` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L149 [production] `serde_value_function_argument` in `read_live_fact_row_tier` — `query: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/facts_trust.rs`
- L25 [production] `serde_value_function_argument` in `list_facts_for_relevance` — `query: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L38 [production] `serde_value_function_argument` in `count_uncomparable_facts` — `query: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L51 [production] `serde_value_function_argument` in `match_saved_facts` — `query: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L64 [production] `serde_value_function_argument` in `list_lexical_contest_candidates` — `query: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L77 [production] `serde_value_function_argument` in `list_facts_from_quoted_pages` — `query: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L90 [production] `serde_value_function_argument` in `list_fact_quoted_page_matches` — `query: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L103 [production] `serde_value_function_argument` in `list_owner_tier_facts` — `query: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L116 [production] `serde_value_function_argument` in `read_entity_newest_facts` — `query: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/facts_trust_owner.rs`
- L24 [production] `serde_value_function_argument` in `read_fact_for_owner_action` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L43 [production] `serde_value_function_argument` in `list_standing_preferences` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/facts_trust_reads.rs`
- L25 [production] `serde_value_function_argument` in `list_single_fact_metadata` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L38 [production] `serde_value_function_argument` in `list_unpreviewed_trust_facts` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L51 [production] `serde_value_function_argument` in `list_restated_private_copies` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/facts_write_path.rs`
- L27 [production] `serde_value_function_argument` in `list_live_page_titles` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L40 [production] `serde_value_function_argument` in `list_page_alias_names` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L53 [production] `serde_value_function_argument` in `list_capture_duplicate_candidates` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L66 [production] `serde_value_function_argument` in `list_oversized_stale_facts` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L79 [production] `serde_value_function_argument` in `list_live_person_titles` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L92 [production] `serde_value_function_argument` in `list_live_entity_pages` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L105 [production] `serde_value_function_argument` in `list_fence_row_claims` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L118 [production] `serde_value_function_argument` in `adopt_fact_into_fence` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L131 [production] `serde_value_function_argument` in `list_page_states` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L144 [production] `serde_value_function_argument` in `count_segmented_versions_of_page` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L157 [production] `serde_value_function_argument` in `compute_fact_fingerprints` — `texts: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L184 [production] `serde_value_function_argument` in `lock_agent_writeback_setting` — `key: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/fence_projection.rs`
- L63 [production] `serde_value_function_argument` in `has_fence_absent_hold` — `key: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/field_usage.rs`
- L23 [production] `serde_value_function_argument` in `read_field_usage_samples` — `query: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/file_claims.rs`
- L31 [production] `serde_value_function_argument` in `list_file_claim_candidates` — `read: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/files_ops.rs`
- L49 [production] `serde_value_function_argument` in `upsert_file_row` — `spec: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L62 [production] `serde_value_function_argument` in `register_file_row` — `spec: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L87 [production] `serde_value_function_argument` in `claim_file_page` — `page_id: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L99 [production] `serde_value_function_argument` in `count_files_registered_elsewhere` — `identity: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L125 [production] `serde_value_function_argument` in `list_readable_files` — `policy: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L140 [production] `serde_value_function_argument` in `read_readable_file` — `policy: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L155 [production] `serde_value_function_argument` in `read_readable_page_id` — `policy: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L169 [production] `serde_value_function_argument` in `count_unreadable_files_at` — `policy: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/generations.rs`
- L25 [production] `serde_value_function_argument` in `read_live_generation_row` — `key: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L38 [production] `serde_value_function_argument` in `activate_generation_rows` — `key: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L40 [production] `serde_value_function_argument` in `activate_generation_rows` — `row: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L41 [production] `serde_value_function_argument` in `activate_generation_rows` — `items: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L56 [production] `serde_value_function_argument` in `record_held_generation_row` — `key: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L57 [production] `serde_value_function_argument` in `record_held_generation_row` — `row: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L88 [production] `serde_value_function_argument` in `list_orphaned_fence_hold_rows` — `filter: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L101 [production] `serde_value_function_argument` in `clear_fence_hold_rows` — `key: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L114 [production] `serde_value_function_argument` in `read_generation_restored` — `key: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L141 [production] `serde_value_function_argument` in `held_generation_rows_for_input` — `key: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L165 [production] `serde_value_function_argument` in `read_held_generation_context` — `key: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L189 [production] `serde_value_function_argument` in `count_generation_attempt` — `key: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L214 [production] `serde_value_function_argument` in `read_generation_valve` — `key: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L228 [production] `serde_value_function_argument` in `bump_generation_valve` — `key: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L272 [production] `serde_value_function_argument` in `record_generation_activation` — `key: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L273 [production] `serde_value_function_argument` in `record_generation_activation` — `row: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L367 [production] `serde_value_function_argument` in `list_unmatched_generation_rows` — `filter: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L383 [production] `serde_value_function_argument` in `list_restorable_generation_rows` — `filter: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L398 [production] `serde_value_function_argument` in `list_held_generation_rows` — `filter: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L446 [production] `serde_value_function_argument` in `list_recorded_fence_item_keys` — `key: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L530 [production] `serde_value_function_argument` in `read_live_generation_id` — `key: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L543 [production] `serde_value_function_argument` in `read_generation_page_rows` — `query: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/git_durability.rs`
- L20 [production] `serde_value_function_argument` in `git_durability_rows` — `what: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L32 [production] `serde_value_function_argument` in `git_durability_write` — `what: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/git_effects.rs`
- L17 [production] `serde_value_function_argument` in `git_effect_rows` — `what: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L28 [production] `serde_value_function_argument` in `git_effect_write` — `what: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/graph.rs`
- L23 [production] `serde_value_function_argument` in `traverse_graph` — `depth: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L24 [production] `serde_value_function_argument` in `traverse_graph` — `options: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L39 [production] `serde_value_function_argument` in `traverse_paths` — `options: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L52 [production] `serde_value_function_argument` in `traverse_paths_detailed` — `options: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/group_publish_store.rs`
- L17 [production] `serde_value_function_argument` in `group_rows` — `what: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L25 [production] `serde_value_function_argument` in `group_write` — `what: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/guest_marks.rs`
- L22 [production] `serde_value_function_argument` in `insert_guest_mark` — `mark: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L49 [production] `serde_value_function_argument` in `link_guest_promotion` — `link: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L87 [production] `serde_value_function_argument` in `read_guest_ref_pages` — `query: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/import_members.rs`
- L23 [production] `serde_value_function_argument` in `get_page_seal_state` — `page_id: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L37 [production] `serde_value_function_argument` in `refresh_page_origin` — `refresh: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L88 [production] `serde_value_function_argument` in `write_text_projection_seal` — `seal: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L101 [production] `serde_value_function_argument` in `move_chunk_indexes` — `page_id: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L102 [production] `serde_value_function_argument` in `move_chunk_indexes` — `waves: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/jobs/access_tokens.rs`
- L18 [production] `serde_value_function_argument` in `insert_access_token` — `row: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/jobs/checks.rs`
- L30 [production] `serde_value_function_argument` in `read_global_maintenance_deaths` — `spec: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L68 [production] `serde_value_function_argument` in `list_facts_absorb_jobs_still_dead` — `spec: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L87 [production] `serde_value_function_argument` in `read_queued_spend_rows` — `spec: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L100 [production] `serde_value_function_argument` in `list_build_skew_stacktrace_lines` — `spec: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L113 [production] `serde_value_function_argument` in `count_dead_dream_submission_rows` — `spec: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L126 [production] `serde_value_function_argument` in `list_facts_absorb_jobs_by_key_prefix` — `spec: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/jobs/credential_binding.rs`
- L40 [production] `serde_value_function_argument` in `write_credential_binding` — `binding: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L124 [production] `serde_value_function_argument` in `read_access_credentials` — `by: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/jobs/credentials.rs`
- L157 [production] `serde_value_function_argument` in `insert_oauth_token` — `row: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L195 [production] `serde_value_function_argument` in `convert_legacy_access_token_grant` — `columns: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L210 [production] `serde_value_function_argument` in `write_access_token_grant` — `columns: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L212 [production] `serde_value_function_argument` in `write_access_token_grant` — `permissions: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L323 [production] `serde_value_function_argument` in `issue_oauth_tokens` — `rows: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L336 [production] `serde_value_function_argument` in `insert_oauth_code` — `row: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/jobs/grants.rs`
- L19 [production] `serde_value_function_argument` in `persist_oauth_client_grant` — `input: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L32 [production] `serde_value_function_argument` in `insert_oauth_client_grant` — `row: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L33 [production] `serde_value_function_argument` in `insert_oauth_client_grant` — `audit: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L98 [production] `serde_value_function_argument` in `replace_source_config` — `config: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/jobs/health.rs`
- L19 [production] `serde_value_function_argument` in `read_queue_health_signals` — `spec: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L38 [production] `serde_value_function_argument` in `read_queue_divergence` — `spec: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/jobs/insight.rs`
- L19 [production] `serde_value_function_argument` in `read_job_insight` — `spec: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/jobs/ops.rs`
- L105 [production] `serde_value_function_argument` in `update_job_progress` — `progress: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L119 [production] `serde_value_function_argument` in `add_job_tokens` — `tokens: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L135 [production] `serde_value_function_argument` in `delay_active_job` — `opts: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L214 [production] `serde_value_function_argument` in `cancel_jobs` — `opts: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L241 [production] `serde_value_function_argument` in `prune_jobs` — `spec: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L285 [production] `serde_value_function_argument` in `post_inbox_message` — `payload: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L436 [production] `serde_value_function_argument` in `has_overdue_watchdog_suspect` — `spec: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L485 [production] `serde_value_function_argument` in `list_job_page` — `spec: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L513 [production] `serde_value_function_argument` in `insert_job_attachment` — `input: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/jobs/pinned_questions.rs`
- L18 [production] `serde_value_function_argument` in `insert_pinned_question` — `row: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L42 [production] `serde_value_function_argument` in `list_pinned_questions` — `filter: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/jobs/revocation.rs`
- L100 [production] `serde_value_function_argument` in `insert_oauth_grant_audit` — `row: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/jobs/spend.rs`
- L18 [production] `serde_value_function_argument` in `read_job_spend_tree` — `spec: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L31 [production] `serde_value_function_argument` in `insert_spend_reservation` — `row: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L44 [production] `serde_value_function_argument` in `expire_spend_reservations` — `scope: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L83 [production] `serde_value_function_argument` in `insert_lease_pressure` — `row: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L96 [production] `serde_value_function_argument` in `count_lease_pressure` — `filter: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/jobs/spend_log.rs`
- L20 [production] `serde_value_function_argument` in `reserve_client_spend` — `spec: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L33 [production] `serde_value_function_argument` in `reserve_group_spend` — `spec: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L73 [production] `serde_value_function_argument` in `insert_spend_log` — `row: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L102 [production] `serde_value_function_argument` in `insert_oauth_client` — `row: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L153 [production] `serde_value_function_argument` in `patch_oauth_client` — `patch: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L154 [production] `serde_value_function_argument` in `patch_oauth_client` — `guard: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/jobs/status.rs`
- L28 [production] `serde_value_function_argument` in `count_jobs_by_status` — `filter: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L89 [production] `serde_value_function_argument` in `read_waiting_scope_state` — `spec: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L135 [production] `serde_value_function_argument` in `read_queued_page_chars` — `spec: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/jobs/subagent.rs`
- L54 [production] `serde_value_function_argument` in `insert_subagent_message` — `message: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L219 [production] `serde_value_function_argument` in `record_subagent_tool_executions` — `rows: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L238 [production] `serde_value_function_argument` in `start_subagent_tool_execution` — `row: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L251 [production] `serde_value_function_argument` in `complete_subagent_tool_execution` — `target: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L265 [production] `serde_value_function_argument` in `fail_subagent_tool_execution` — `target: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L267 [production] `serde_value_function_argument` in `fail_subagent_tool_execution` — `fallback: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/jobs/wake.rs`
- L18 [production] `serde_value_function_argument` in `open_wake_watch` — `spec: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L30 [production] `serde_value_function_argument` in `list_wake_watches` — `spec: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L43 [production] `serde_value_function_argument` in `end_wake_watches` — `spec: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L102 [production] `serde_value_function_argument` in `record_wake_cron_run` — `spec: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L162 [production] `serde_value_function_argument` in `settle_wake_watch` — `spec: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L209 [production] `serde_value_function_argument` in `claim_wake_forgets` — `spec: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L222 [production] `serde_value_function_argument` in `settle_wake_forget` — `spec: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/jobs.rs`
- L49 [production] `serde_value_function_argument` in `admit_job` — `spec: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L89 [production] `serde_value_function_argument` in `write_drain_lease_holder` — `data: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L142 [production] `serde_value_function_argument` in `coalesce_on_idempotency_key` — `authority: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L154 [production] `serde_value_function_argument` in `list_jobs` — `filter: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L164 [production] `serde_value_function_argument` in `claim_next_job` — `spec: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L192 [production] `serde_value_function_argument` in `complete_job` — `result: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L213 [production] `serde_value_function_argument` in `fail_job` — `result: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L246 [production] `serde_value_function_argument` in `acquire_cycle_lock` — `opts: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L260 [production] `serde_value_function_argument` in `refresh_cycle_lock` — `opts: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L274 [production] `serde_value_function_argument` in `release_cycle_lock` — `opts: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L288 [production] `serde_value_function_argument` in `delete_cycle_lock_if_stale` — `opts: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L302 [production] `serde_value_function_argument` in `take_page_embedding_lease` — `opts: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L316 [production] `serde_value_function_argument` in `renew_page_embedding_lease` — `opts: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L330 [production] `serde_value_function_argument` in `release_page_embedding_lease` — `opts: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L343 [production] `serde_value_function_argument` in `read_cycle_locks` — `filter: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/journal.rs`
- L30 [production] `serde_value_function_argument` in `register_local_writer` — `writer: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L43 [production] `serde_value_function_argument` in `insert_local_writer_row` — `writer: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L89 [production] `serde_value_function_argument` in `admit_write` — `admission: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L90 [production] `serde_value_function_argument` in `admit_write` — `limits: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L106 [production] `serde_value_function_argument` in `get_write_request` — `principal: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L122 [production] `serde_value_function_argument` in `get_write_receipt` — `principal: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L139 [production] `serde_value_function_argument` in `finish_write` — `principal: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L141 [production] `serde_value_function_argument` in `finish_write` — `finish: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L165 [production] `serde_value_function_argument` in `submit_page_mutation` — `mutation: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L166 [production] `serde_value_function_argument` in `submit_page_mutation` — `limits: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L184 [production] `serde_value_function_argument` in `lock_persistence_counters` — `keys: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L199 [production] `serde_value_function_argument` in `read_write_request` — `principal: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L229 [production] `serde_value_function_argument` in `list_write_request_rows` — `principal: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L231 [production] `serde_value_function_argument` in `list_write_request_rows` — `filter: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L248 [production] `serde_value_function_argument` in `list_incarnation_requests` — `filter: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L282 [production] `serde_value_function_argument` in `insert_write_request` — `row: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L295 [production] `serde_value_function_argument` in `insert_write_request_group` — `rows: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L310 [production] `serde_value_function_argument` in `stamp_write_claim` — `stamp: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L322 [production] `serde_value_function_argument` in `complete_write_row` — `completion: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L334 [production] `serde_value_function_argument` in `compact_terminal_intent` — `compaction: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L346 [production] `serde_value_function_argument` in `cancel_write_row` — `cancellation: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L358 [production] `serde_value_function_argument` in `renew_write_claim` — `stamp: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L370 [production] `serde_value_function_argument` in `insert_publication_effects` — `spec: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L382 [production] `serde_value_function_argument` in `insert_withdrawal_effects` — `spec: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L394 [production] `serde_value_function_argument` in `insert_remirror_effects` — `spec: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L417 [production] `serde_value_function_argument` in `release_unpublished_claim` — `release: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L428 [production] `serde_value_function_argument` in `expire_stale_write_claims` — `spec: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L440 [production] `serde_value_function_argument` in `has_claimable_write` — `spec: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L453 [production] `serde_value_function_argument` in `select_claimable_write` — `spec: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L466 [production] `serde_value_function_argument` in `select_claimable_lane_head` — `spec: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L478 [production] `serde_value_function_argument` in `stamp_lane_head_claim` — `stamp: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L490 [production] `serde_value_function_argument` in `charge_transient_interruption` — `charge: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L505 [production] `serde_value_function_argument` in `reclaim_released_write` — `stamp: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L517 [production] `serde_value_function_argument` in `read_counter_rows` — `keys: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L648 [production] `serde_value_function_argument` in `claim_housekeeping_turn` — `claim: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L659 [production] `serde_value_function_argument` in `complete_housekeeping_turn` — `turn: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L734 [production] `serde_value_function_argument` in `true_up_reservations` — `rows: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L843 [production] `serde_value_function_argument` in `stamp_effect_claim` — `claim: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L855 [production] `serde_value_function_argument` in `claim_effect_recovery` — `claim: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L867 [production] `serde_value_function_argument` in `claim_coalesced_git_effects` — `input: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L902 [production] `serde_value_function_argument` in `read_head_blocker_rows` — `spec: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L926 [production] `serde_value_function_argument` in `read_incomplete_sync_receipt` — `spec: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L938 [production] `serde_value_function_argument` in `read_open_pass_work` — `spec: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L950 [production] `serde_value_function_argument` in `read_incomplete_sync_receipt_rows` — `spec: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L967 [production] `serde_value_function_argument` in `list_open_pass_checkpoint_blockers` — `spec: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L983 [production] `serde_value_function_argument` in `list_worktree_blocker_requests` — `spec: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L996 [production] `serde_value_function_argument` in `read_identity_downgrade_rows` — `spec: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L1055 [production] `serde_value_function_argument` in `probe_idle_work` — `spec: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L1089 [production] `serde_value_function_argument` in `read_noop_embedding_candidates` — `spec: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L1114 [production] `serde_value_function_argument` in `settle_effect` — `settle: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L1288 [production] `serde_value_function_argument` in `list_pending_segmented_projections` — `filter: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L1304 [production] `serde_value_function_argument` in `select_projection_window_jobs` — `cursor: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L1364 [production] `serde_value_function_argument` in `list_queued_page_projections` — `filter: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L1376 [production] `serde_value_function_argument` in `read_projection_job_reason` — `key: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L1388 [production] `serde_value_function_argument` in `delete_projection_job` — `job: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L1400 [production] `serde_value_function_argument` in `mark_projection_rebuild_failed` — `job: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L1548 [production] `serde_value_function_argument` in `probe_projection_window_candidates` — `candidates: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L1591 [production] `serde_value_function_argument` in `renew_deferred_replacement_claim` — `job: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L1644 [production] `serde_value_function_argument` in `read_image_seal_pages` — `rows: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L1671 [production] `serde_value_function_argument` in `clear_image_seal_vectors` — `chunks: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L1685 [production] `serde_value_function_argument` in `seal_image_pages` — `pages: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L1753 [production] `serde_value_function_argument` in `rekey_projection_job` — `job: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L1766 [production] `serde_value_function_argument` in `stamp_deferred_projection_job` — `job: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L1782 [production] `serde_value_function_argument` in `touch_unclaimed_projection_job` — `job: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L1794 [production] `serde_value_function_argument` in `defer_projection_job` — `job: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L1806 [production] `serde_value_function_argument` in `insert_topology_change` — `input: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/keyword.rs`
- L24 [production] `serde_value_struct_field` in `FrontmatterIdsArgs` — `#[serde(rename = "where")] where_fields: Vec<(String, Vec<Value>)>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L59 [production] `serde_value_function_argument` in `search_keyword_chunks` — `options: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L74 [production] `serde_value_function_argument` in `search_keyword_cjk` — `options: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L75 [production] `serde_value_function_argument` in `search_keyword_cjk` — `run: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L93 [production] `serde_value_function_argument` in `count_keyword_pages` — `options: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L107 [production] `serde_value_function_argument` in `search_keyword_pages` — `options: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L123 [production] `serde_value_function_argument` in `search_keyword_arm` — `options: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L153 [production] `serde_value_function_argument` in `search_titles_attempts` — `attempts: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L156 [production] `serde_value_function_argument` in `search_titles_attempts` — `options: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L176 [production] `serde_value_function_argument` in `filter_page_ids_by_frontmatter` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/label_door.rs`
- L37 [production] `serde_value_function_argument` in `list_origin_dependents` — `origins: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/link_queries.rs`
- L30 [production] `serde_value_function_argument` in `replace_derived_links` — `items: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L31 [production] `serde_value_function_argument` in `replace_derived_links` — `refresh: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L45 [production] `serde_value_function_argument` in `remove_links_by_pages_and_source` — `pages: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L46 [production] `serde_value_function_argument` in `remove_links_by_pages_and_source` — `options: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L63 [production] `serde_value_function_argument` in `list_link_sources` — `options: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L75 [production] `serde_value_function_argument` in `get_backlink_counts` — `ids: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L76 [production] `serde_value_function_argument` in `get_backlink_counts` — `scope: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L90 [production] `serde_value_function_argument` in `get_adjacency_boosts` — `ids: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L91 [production] `serde_value_function_argument` in `get_adjacency_boosts` — `scope: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L104 [production] `serde_value_function_argument` in `relational_fanout` — `seeds: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L105 [production] `serde_value_function_argument` in `relational_fanout` — `options: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L118 [production] `serde_value_function_argument` in `relational_chain_hop` — `frontier: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L119 [production] `serde_value_function_argument` in `relational_chain_hop` — `options: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L132 [production] `serde_value_function_argument` in `find_orphan_pages` — `options: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L150 [production] `serde_value_function_argument` in `superseding_page_slugs` — `ids: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L151 [production] `serde_value_function_argument` in `superseding_page_slugs` — `scope: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L164 [production] `serde_value_function_argument` in `pages_linking_to` — `from_ids: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L165 [production] `serde_value_function_argument` in `pages_linking_to` — `to_ids: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L179 [production] `serde_value_function_argument` in `inbound_link_coverage` — `input: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L193 [production] `serde_value_function_argument` in `list_junk_entity_hubs` — `input: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L207 [production] `serde_value_function_argument` in `count_entity_pages` — `input: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L221 [production] `serde_value_function_argument` in `entity_graph_coverage` — `input: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L235 [production] `serde_value_function_argument` in `entity_feature_coverage` — `input: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L255 [production] `serde_value_function_argument` in `count_foreign_edges` — `input: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L269 [production] `serde_value_function_argument` in `list_live_page_summaries` — `input: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L283 [production] `serde_value_function_argument` in `count_inbound_links` — `input: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L297 [production] `serde_value_function_argument` in `read_entity_inbound_edges` — `input: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L311 [production] `serde_value_function_argument` in `list_link_endpoint_pages` — `input: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L325 [production] `serde_value_function_argument` in `list_pages_titled_in` — `input: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L339 [production] `serde_value_function_argument` in `probe_page_types` — `input: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L353 [production] `serde_value_function_argument` in `read_long_page_sizes` — `input: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L368 [production] `serde_value_function_argument` in `word_lexemes` — `words: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L382 [production] `serde_value_function_argument` in `read_link_context_matches` — `asks: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L396 [production] `serde_value_function_argument` in `read_link_context_origin_pages` — `ids: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/link_temporal.rs`
- L20 [production] `serde_value_function_argument` in `read_link_relationship_evidence` — `input: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L34 [production] `serde_value_function_argument` in `write_link_relationship_state` — `input: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L48 [production] `serde_value_function_argument` in `link_relationship_keys_for_pages` — `input: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L62 [production] `serde_value_function_argument` in `stale_link_relationship_keys` — `input: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L76 [production] `serde_value_function_argument` in `link_relationship_keys_for_origin` — `input: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L90 [production] `serde_value_function_argument` in `link_relationship_keys_touching` — `input: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L104 [production] `serde_value_function_argument` in `apply_link_temporal_rows` — `input: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L118 [production] `serde_value_function_argument` in `write_manual_link_transitions` — `input: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L132 [production] `serde_value_function_argument` in `remove_manual_link_transitions` — `input: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L146 [production] `serde_value_function_argument` in `list_relationship_note_rows` — `input: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L160 [production] `serde_value_function_argument` in `edge_validity_counts` — `input: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L174 [production] `serde_value_function_argument` in `list_page_status_by_ref` — `input: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L188 [production] `serde_value_function_argument` in `list_record_metadata_rows` — `input: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L203 [production] `serde_value_function_argument` in `read_referrer_group_rows` — `input: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L228 [production] `serde_value_function_argument` in `read_referrer_page_details` — `input: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L243 [production] `serde_value_function_argument` in `read_referrer_target_counts` — `input: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L258 [production] `serde_value_function_argument` in `list_referrer_target_sources` — `input: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L273 [production] `serde_value_function_argument` in `count_referrer_rows` — `input: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L287 [production] `serde_value_function_argument` in `read_referrer_rows` — `input: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L302 [production] `serde_value_function_argument` in `read_referrer_types` — `input: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L316 [production] `serde_value_function_argument` in `read_referrer_record_candidates` — `input: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L330 [production] `serde_value_function_argument` in `read_referrer_record_pages` — `input: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L375 [production] `serde_value_function_argument` in `count_pending_projection_pages` — `input: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L389 [production] `serde_value_function_argument` in `projection_rebuild_progress` — `scope: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L419 [production] `serde_value_function_argument` in `read_projection_readiness` — `scope: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/links.rs`
- L25 [production] `serde_value_function_argument` in `add_link` — `options: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L37 [production] `serde_value_function_argument` in `add_links_batch` — `links: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L38 [production] `serde_value_function_argument` in `add_links_batch` — `refresh: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L55 [production] `serde_value_function_argument` in `remove_link` — `options: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L68 [production] `serde_value_function_argument` in `get_links` — `options: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L81 [production] `serde_value_function_argument` in `get_backlinks` — `options: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/list_reads.rs`
- L44 [production] `serde_value_function_argument` in `resolve_chain_anchor_rows` — `scope: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L58 [production] `serde_value_function_argument` in `probe_target_rows` — `scope: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L78 [production] `serde_value_function_argument` in `list_card_rows` — `query: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L131 [production] `serde_value_function_argument` in `probe_retype_rows` — `query: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L171 [production] `serde_value_function_argument` in `count_live_pages_by_type` — `scope: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L183 [production] `serde_value_function_argument` in `list_type_orphan_rows` — `scope: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L250 [production] `serde_value_function_argument` in `read_chat_census_rows` — `query: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L280 [production] `serde_value_function_argument` in `read_page_access_allowed` — `policy: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L295 [production] `serde_value_function_argument` in `read_page_folder_rules_allowed` — `policy: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L325 [production] `serde_value_function_argument` in `read_forecast_predictions` — `query: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L357 [production] `serde_value_function_argument` in `find_card_rows` — `query: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/managed_sync_store.rs`
- L20 [production] `serde_value_function_argument` in `sync_store_rows` — `params: Vec<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L31 [production] `serde_value_function_argument` in `sync_store_write` — `params: Vec<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/manual_links.rs`
- L20 [production] `serde_value_function_argument` in `manual_link_rows` — `what: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L32 [production] `serde_value_function_argument` in `manual_link_write` — `what: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/memory_mutation_reads.rs`
- L71 [production] `serde_value_function_argument` in `fact_readable_under` — `spec: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L84 [production] `serde_value_function_argument` in `read_remote_forget_tier` — `spec: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L97 [production] `serde_value_function_argument` in `read_forget_target` — `spec: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L121 [production] `serde_value_function_argument` in `read_linked_fact_copies` — `spec: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L134 [production] `serde_value_function_argument` in `has_hidden_fact_copy` — `spec: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L147 [production] `serde_value_function_argument` in `owner_reaches_fact` — `spec: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L160 [production] `serde_value_function_argument` in `read_fact_withdrawal_claim` — `spec: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/mention_state.rs`
- L31 [production] `serde_value_function_argument` in `write_mention_index_status` — `patch: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L141 [production] `serde_value_function_argument` in `insert_derived_alias_rows` — `rows: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L155 [production] `serde_value_function_argument` in `upsert_page_alias_state` — `pages: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L208 [production] `serde_value_function_argument` in `apply_gazetteer_entry_changes` — `removed: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L209 [production] `serde_value_function_argument` in `apply_gazetteer_entry_changes` — `added: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L297 [production] `serde_value_function_argument` in `upsert_page_mention_state` — `pages: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L489 [production] `serde_value_function_argument` in `store_segment_derivations_if_live` — `rows: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/moved_page_reads.rs`
- L71 [production] `serde_value_function_argument` in `list_attendance_matches` — `query: serde_json::Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/notifier.rs`
- L32 [production] `serde_value_function_argument` in `claim_notifier_lease` — `claim: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L88 [production] `serde_value_function_argument` in `read_notifier_sources` — `source_ids: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L102 [production] `serde_value_function_argument` in `write_notifier_state` — `patch: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L115 [production] `serde_value_function_argument` in `write_notifier_coverage` — `coverage: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L143 [production] `serde_value_function_argument` in `read_notifier_status_rows` — `source_ids: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L163 [production] `serde_value_function_argument` in `upsert_wanted_marker` — `marker: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L195 [production] `serde_value_function_argument` in `read_wanted_markers` — `source_ids: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L208 [production] `serde_value_function_argument` in `read_due_wanted_markers` — `source_ids: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L221 [production] `serde_value_function_argument` in `read_first_due` — `source_ids: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L234 [production] `serde_value_function_argument` in `prune_satisfied_wanted_markers` — `source_ids: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L304 [production] `serde_value_function_argument` in `read_notifier_first_due` — `source_ids: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/ontology.rs`
- L23 [production] `serde_value_function_argument` in `merge_ontology_fact` — `obs: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L33 [production] `serde_value_function_argument` in `get_ontology` — `query: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L45 [production] `serde_value_function_argument` in `discover_ontology_dimensions` — `query: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L58 [production] `serde_value_function_argument` in `find_ontology_conflicts` — `query: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L87 [production] `serde_value_function_argument` in `list_belief_stream_slugs` — `ids: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/ontology_repair.rs`
- L22 [production] `serde_value_function_argument` in `list_rekey_losers` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L35 [production] `serde_value_function_argument` in `repoint_superseded_to_kept` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L48 [production] `serde_value_function_argument` in `clear_ontology_slots` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L61 [production] `serde_value_function_argument` in `delete_rekey_losers` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L74 [production] `serde_value_function_argument` in `restore_ontology_fact` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/op_checkpoint.rs`
- L18 [production] `serde_value_struct_field` in `RecordRow` — `record: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L39 [production] `serde_value_function_argument` in `record_atom_generation_bump` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L66 [production] `serde_value_function_argument` in `write_op_checkpoint_keys` — `keys: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L81 [production] `serde_value_function_argument` in `append_op_checkpoint_paths` — `paths: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L119 [production] `serde_value_function_argument` in `read_op_checkpoint_records` — `fingerprints: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L134 [production] `serde_value_function_argument` in `write_op_checkpoint_records` — `rows: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L151 [production] `serde_value_function_argument` in `read_sync_import_page_rows` — `query: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L152 [production] `serde_value_function_argument` in `read_sync_import_page_rows` — `window: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L194 [production] `serde_value_function_argument` in `insert_op_checkpoint_if_absent` — `completed_keys: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L209 [production] `serde_value_function_argument` in `upsert_fence_trend_run_record` — `record: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L237 [production] `serde_value_function_argument` in `replace_op_checkpoint_at_version` — `completed_keys: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L253 [production] `serde_value_function_argument` in `write_op_checkpoint_record` — `completed_keys: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L284 [production] `serde_value_function_argument` in `record_connector_sync_attempt` — `seed: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L297 [production] `serde_value_function_argument` in `write_connector_db_cursor` — `record: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L310 [production] `serde_value_function_argument` in `record_sync_conversion` — `conversion: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L325 [production] `serde_value_function_argument` in `read_repair_busy_rows` — `opts: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L362 [production] `serde_value_function_argument` in `put_op_checkpoint_row` — `completed_keys: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L376 [production] `serde_value_function_argument` in `replace_op_checkpoint_row` — `expected: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L377 [production] `serde_value_function_argument` in `replace_op_checkpoint_row` — `completed_keys: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/page_body.rs`
- L25 [production] `serde_value_function_argument` in `allocate_body_occurrence_ids` — `count: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L38 [production] `serde_value_function_argument` in `stage_segment_texts` — `texts: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L39 [production] `serde_value_function_argument` in `stage_segment_texts` — `options: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L68 [production] `serde_value_function_argument` in `stage_manifest_rows` — `rows: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L83 [production] `serde_value_function_argument` in `read_segmented_embed_page` — `reference: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L95 [production] `serde_value_function_argument` in `read_manifest` — `page_id: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L96 [production] `serde_value_function_argument` in `read_manifest` — `options: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L112 [production] `serde_value_function_argument` in `create_segmented_page_shell` — `meta: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L113 [production] `serde_value_function_argument` in `create_segmented_page_shell` — `options: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L129 [production] `serde_value_function_argument` in `flip_body_generation` — `input: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L141 [production] `serde_value_function_argument` in `stage_segment_chunks` — `page_id: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L142 [production] `serde_value_function_argument` in `stage_segment_chunks` — `generation: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L143 [production] `serde_value_function_argument` in `stage_segment_chunks` — `chunks: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L163 [production] `serde_value_function_argument` in `read_segmented_seal_lead` — `page_id: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L176 [production] `serde_value_function_argument` in `seal_segmented_page` — `page_id: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L194 [production] `serde_value_function_argument` in `open_body_staging` — `input: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L208 [production] `serde_value_function_argument` in `set_body_staging_state` — `options: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L222 [production] `serde_value_function_argument` in `sweep_segments` — `options: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L234 [production] `serde_value_function_argument` in `read_segment_derivations` — `page_id: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L235 [production] `serde_value_function_argument` in `read_segment_derivations` — `options: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L250 [production] `serde_value_function_argument` in `upsert_segment_derivations` — `rows: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L264 [production] `serde_value_function_argument` in `record_derivation_purge_row` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L277 [production] `serde_value_function_argument` in `read_derivation_purge_state` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L290 [production] `serde_value_function_argument` in `continue_derivation_sweep` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L303 [production] `serde_value_function_argument` in `retire_segment_derivations` — `page_id: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L304 [production] `serde_value_function_argument` in `retire_segment_derivations` — `live_occurrence_ids: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L305 [production] `serde_value_function_argument` in `retire_segment_derivations` — `options: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L343 [production] `serde_value_function_argument` in `list_chunked_occurrences` — `occurrences: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L359 [production] `serde_value_function_argument` in `read_retired_chunk_vectors` — `occurrences: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L375 [production] `serde_value_function_argument` in `has_stale_segment_chunks` — `live: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L390 [production] `serde_value_function_argument` in `retire_stale_segment_chunks` — `live: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L427 [production] `serde_value_function_argument` in `delete_unstaged_segment_chunks` — `page_id: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L428 [production] `serde_value_function_argument` in `delete_unstaged_segment_chunks` — `generation: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L429 [production] `serde_value_function_argument` in `delete_unstaged_segment_chunks` — `keep_chunk_indexes: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L450 [production] `serde_value_function_argument` in `delete_rewritten_segment_derivations` — `spec: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L475 [production] `serde_value_function_argument` in `list_segmented_rechunk_candidates` — `scope: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L501 [production] `serde_value_function_argument` in `list_occurrence_chunks` — `occurrences: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L625 [production] `serde_value_function_argument` in `list_segmented_stale_rows` — `opts: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L640 [production] `serde_value_function_argument` in `read_segment_chunk_input_hashes` — `chunk_indexes: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L656 [production] `serde_value_function_argument` in `install_segmented_vectors` — `updates: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/page_embedding_budget.rs`
- L22 [production] `serde_value_function_argument` in `read_page_embedding_budget` — `page_id: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L34 [production] `serde_value_function_argument` in `record_page_embedding_hold` — `page_id: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L35 [production] `serde_value_function_argument` in `record_page_embedding_hold` — `reason: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L49 [production] `serde_value_function_argument` in `open_page_embedding_hold` — `page_id: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L61 [production] `serde_value_function_argument` in `reserve_page_embedding` — `page_id: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L62 [production] `serde_value_function_argument` in `reserve_page_embedding` — `input: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L75 [production] `serde_value_function_argument` in `settle_page_embedding_reservation` — `page_id: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L76 [production] `serde_value_function_argument` in `settle_page_embedding_reservation` — `settle: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/page_extraction_state.rs`
- L38 [production] `serde_value_function_argument` in `commit_page_extraction` — `commit: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L50 [production] `serde_value_function_argument` in `read_page_extraction_receipt` — `page_id: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L64 [production] `serde_value_function_argument` in `clear_page_extraction_state` — `page_id: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L78 [production] `serde_value_function_argument` in `write_page_extraction_receipt` — `page_id: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L80 [production] `serde_value_function_argument` in `write_page_extraction_receipt` — `pipeline_version: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L81 [production] `serde_value_function_argument` in `write_page_extraction_receipt` — `receipt: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/page_mutation_reads.rs`
- L56 [production] `serde_value_function_argument` in `read_member_page_readable` — `policy: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L85 [production] `serde_value_function_argument` in `read_hidden_page_slugs` — `policy: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/page_ops.rs`
- L24 [production] `serde_value_function_argument` in `read_page_snapshots_batch` — `refs: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L25 [production] `serde_value_function_argument` in `read_page_snapshots_batch` — `options: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L42 [production] `serde_value_function_argument` in `find_duplicate_page` — `query: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L55 [production] `serde_value_function_argument` in `find_duplicate_pages` — `inputs: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L71 [production] `serde_value_function_argument` in `delete_pages` — `options: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L84 [production] `serde_value_function_argument` in `soft_delete_pages` — `options: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L97 [production] `serde_value_function_argument` in `purge_deleted_pages` — `options: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L113 [production] `serde_value_function_argument` in `resolve_slugs_by_paths` — `options: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L122 [production] `serde_value_function_argument` in `find_pages` — `query: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L134 [production] `serde_value_function_argument` in `count_pages_by` — `query: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L146 [production] `serde_value_function_argument` in `get_all_slugs` — `options: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L174 [production] `serde_value_function_argument` in `list_prefix_sampled_pages` — `options: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L186 [production] `serde_value_function_argument` in `list_corpus_sample` — `options: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L209 [production] `serde_value_function_argument` in `get_content_flags_by_page_ids` — `scope: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L223 [production] `serde_value_function_argument` in `get_unverified_extraction_page_ids` — `scope: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L248 [production] `serde_value_function_argument` in `get_effective_dates` — `refs: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L249 [production] `serde_value_function_argument` in `get_effective_dates` — `scope: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L265 [production] `serde_value_function_argument` in `read_admitted_page_refs` — `refs: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L266 [production] `serde_value_function_argument` in `read_admitted_page_refs` — `scope: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L282 [production] `serde_value_function_argument` in `read_readable_entity_pages` — `slugs: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L283 [production] `serde_value_function_argument` in `read_readable_entity_pages` — `scope: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L299 [production] `serde_value_function_argument` in `read_admitted_page_date_fields` — `refs: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L300 [production] `serde_value_function_argument` in `read_admitted_page_date_fields` — `scope: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L326 [production] `serde_value_function_argument` in `read_page_synopses` — `refs: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L327 [production] `serde_value_function_argument` in `read_page_synopses` — `scope: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L358 [production] `serde_value_function_argument` in `revert_to_version` — `options: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/page_purge_holds.rs`
- L36 [production] `serde_value_function_argument` in `upsert_derived_origin_park` — `park: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/page_purge_journal.rs`
- L48 [production] `serde_value_function_argument` in `sweep_journal_chunk` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L71 [production] `serde_value_function_argument` in `redact_write_request_row` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/page_purge_sweep.rs`
- L183 [production] `serde_value_function_argument` in `delete_purged_slug_holds` — `pages: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/page_visibility.rs`
- L30 [production] `serde_value_function_argument` in `read_page_hidden_from_caller` — `policy: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L48 [production] `serde_value_function_argument` in `read_write_visibility_probe` — `policy: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L78 [production] `serde_value_function_argument` in `read_caller_page_access` — `pages: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L79 [production] `serde_value_function_argument` in `read_caller_page_access` — `policy: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L99 [production] `serde_value_function_argument` in `read_private_only_slugs` — `policy: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/pages.rs`
- L24 [production] `serde_value_function_argument` in `read_page_snapshot` — `options: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L38 [production] `serde_value_function_argument` in `put_page` — `page: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L39 [production] `serde_value_function_argument` in `put_page` — `options: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L55 [production] `serde_value_function_argument` in `list_pages` — `filters: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L67 [production] `serde_value_function_argument` in `count_pages` — `options: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L77 [production] `serde_value_function_argument` in `lock_page_keys` — `keys: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L92 [production] `serde_value_function_argument` in `resolve_slugs` — `options: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L105 [production] `serde_value_function_argument` in `soft_delete_page` — `options: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L120 [production] `serde_value_function_argument` in `restore_page` — `options: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L135 [production] `serde_value_function_argument` in `delete_page` — `options: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L210 [production] `serde_value_function_argument` in `list_origin_claimants` — `input: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L240 [production] `serde_value_function_argument` in `list_repair_scan_pages` — `query: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L254 [production] `serde_value_function_argument` in `list_file_tombstones` — `query: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L295 [production] `serde_value_function_argument` in `list_contact_row_pages` — `query: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L320 [production] `serde_value_function_argument` in `list_atom_fence_candidates` — `query: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L383 [production] `serde_value_function_argument` in `list_segmented_page_pairs` — `pairs: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L457 [production] `serde_value_function_argument` in `list_drift_conflict_groups` — `query: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/part7_repair33.rs`
- L32 [production] `serde_value_function_argument` in `insert_impact_log_row` — `row: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L59 [production] `serde_value_function_argument` in `rewrite_timeline_row_by_id` — `row: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/people_promotions.rs`
- L12 [production] `serde_value_function_argument` in `read_people_promotion_receipt` — `input: serde_json::Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L20 [production] `serde_value_function_argument` in `list_pending_people_promotions` — `input: serde_json::Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L28 [production] `serde_value_function_argument` in `insert_people_promotion_receipt` — `input: serde_json::Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L36 [production] `serde_value_function_argument` in `patch_people_promotion_receipt` — `input: serde_json::Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L44 [production] `serde_value_function_argument` in `acquire_people_promotion_lease` — `input: serde_json::Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L52 [production] `serde_value_function_argument` in `release_people_promotion_lease` — `input: serde_json::Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/persistence_upkeep.rs`
- L21 [production] `serde_value_function_argument` in `persistence_upkeep` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/publication_journal.rs`
- L20 [production] `serde_value_function_argument` in `publication_journal_rows` — `what: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L32 [production] `serde_value_function_argument` in `publication_journal_write` — `what: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/purge_effects.rs`
- L23 [production] `serde_value_function_argument` in `list_git_effects_carrying_reason` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L37 [production] `serde_value_function_argument` in `list_page_git_effects_for_strip` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L50 [production] `serde_value_function_argument` in `set_purge_effect_data` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/purge_plan.rs`
- L28 [production] `serde_value_function_argument` in `has_live_page_slug` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L41 [production] `serde_value_function_argument` in `read_purge_take_pages` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L54 [production] `serde_value_function_argument` in `count_purge_carrying_versions` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L67 [production] `serde_value_function_argument` in `list_stagings_holding_claim` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L80 [production] `serde_value_function_argument` in `count_purge_review_rows` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L93 [production] `serde_value_function_argument` in `match_purge_candidates` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L106 [production] `serde_value_function_argument` in `list_requests_carrying_claim` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L119 [production] `serde_value_function_argument` in `list_requests_holding_stagings` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L132 [production] `serde_value_function_argument` in `list_segmented_purge_bodies` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L145 [production] `serde_value_function_argument` in `count_legacy_derived_pages` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L158 [production] `serde_value_function_argument` in `probe_purge_derivations` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L171 [production] `serde_value_function_argument` in `list_derivation_claim_forms` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L184 [production] `serde_value_function_argument` in `list_page_source_paths` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L197 [production] `serde_value_function_argument` in `list_fact_neighbours` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L210 [production] `serde_value_function_argument` in `count_purge_probe` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L223 [production] `serde_value_function_argument` in `list_purge_probe_items` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L236 [production] `serde_value_function_argument` in `count_purge_store_probe` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L249 [production] `serde_value_function_argument` in `list_purge_store_probe_items` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/raw_files.rs`
- L24 [production] `serde_value_function_argument` in `put_raw_data` — `options: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L44 [production] `serde_value_function_argument` in `get_raw_data` — `options: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L54 [production] `serde_value_function_argument` in `upsert_file` — `spec: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L77 [production] `serde_value_function_argument` in `list_files_for_page` — `page_id: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L89 [production] `serde_value_function_argument` in `list_files` — `limit: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/reflex_reads.rs`
- L15 [production] `serde_value_function_argument` in `reflex_policy` — `policy: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L34 [production] `serde_value_function_argument` in `read_reflex_live_keys` — `policy: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L49 [production] `serde_value_function_argument` in `read_reflex_pages` — `matcher: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L50 [production] `serde_value_function_argument` in `read_reflex_pages` — `policy: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L70 [production] `serde_value_function_argument` in `read_brief_entity_pages` — `policy: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L71 [production] `serde_value_function_argument` in `read_brief_entity_pages` — `eligibility: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/refresh_store.rs`
- L17 [production] `serde_value_function_argument` in `refresh_rows` — `what: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L25 [production] `serde_value_function_argument` in `refresh_write` — `what: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/remote_links.rs`
- L53 [production] `serde_value_function_argument` in `read_link_target_pages` — `policy: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L73 [production] `serde_value_function_argument` in `read_page_hidden_from_writer` — `policy: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L88 [production] `serde_value_function_argument` in `rearm_links_effects` — `spec: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/repair_applies.rs`
- L25 [production] `serde_value_function_argument` in `restore_consolidation_tie` — `tie: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L39 [production] `serde_value_function_argument` in `list_live_duplicate_rows` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L52 [production] `serde_value_function_argument` in `supersede_duplicate_facts` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L65 [production] `serde_value_function_argument` in `link_struck_duplicate_facts` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L78 [production] `serde_value_function_argument` in `list_committed_restore_pages` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L112 [production] `serde_value_function_argument` in `restore_extractor_fact` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L125 [production] `serde_value_function_argument` in `move_fact_claim_dates` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L139 [production] `serde_value_function_argument` in `lock_approved_facts` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L152 [production] `serde_value_function_argument` in `expire_approved_facts` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L165 [production] `serde_value_function_argument` in `tighten_database_fact_visibility` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L188 [production] `serde_value_function_argument` in `tighten_fenced_fact_visibility` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L202 [production] `serde_value_function_argument` in `detach_fence_row_facts` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L215 [production] `serde_value_function_argument` in `has_database_only_claim` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L228 [production] `serde_value_function_argument` in `list_page_access_keys` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/repair_page_reads.rs`
- L24 [production] `serde_value_function_argument` in `list_live_page_ids_by_slugs` — `query: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L37 [production] `serde_value_function_argument` in `list_live_slug_sources` — `query: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L50 [production] `serde_value_function_argument` in `restore_unwithdrawn_fact` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L63 [production] `serde_value_function_argument` in `delete_orphaned_fence_hold_row` — `key: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/restore.rs`
- L22 [production] `serde_value_function_argument` in `restore_census` — `purge_request_ids: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L39 [production] `serde_value_function_argument` in `restore_quarantine` — `plan: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/retrieval_feedback.rs`
- L19 [production] `serde_value_function_argument` in `insert_retrieval_events` — `events: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L53 [production] `serde_value_function_argument` in `apply_retrieval_ratings` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/salience.rs`
- L22 [production] `serde_value_function_argument` in `batch_load_emotional_inputs` — `slugs: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L35 [production] `serde_value_function_argument` in `set_emotional_weight_batch` — `rows: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L49 [production] `serde_value_function_argument` in `get_recent_salience` — `options: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L63 [production] `serde_value_function_argument` in `get_salience_scores` — `input: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/schema_detect.rs`
- L25 [production] `serde_value_function_argument` in `page_type_totals` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L38 [production] `serde_value_function_argument` in `page_prefix_samples` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L51 [production] `serde_value_function_argument` in `count_pages_by_type_for_source` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L64 [production] `serde_value_function_argument` in `count_live_pages_at_path_prefix` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L77 [production] `serde_value_function_argument` in `probe_untyped_path_prefix` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/search.rs`
- L23 [production] `serde_value_function_argument` in `search_keyword` — `options: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/secret_store.rs`
- L44 [production] `serde_value_function_argument` in `insert_secret_entry` — `row: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L59 [production] `serde_value_function_argument` in `insert_secret_occurrence` — `o: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L93 [production] `serde_value_function_argument` in `list_secret_entry_summaries` — `filter: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L142 [production] `serde_value_function_argument` in `insert_backup_secret_entry` — `row: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L170 [production] `serde_value_function_argument` in `insert_backup_secret_occurrence` — `o: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L300 [production] `serde_value_function_argument` in `set_retained_version_body` — `frontmatter: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L324 [production] `serde_value_function_argument` in `delete_chunks_by_ids` — `ids: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L338 [production] `serde_value_function_argument` in `set_redacted_page_fields` — `fields: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L365 [production] `serde_value_function_argument` in `set_raw_data_value` — `data: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/seed.rs`
- L66 [production] `serde_value_function_argument` in `import_relation` — `rows: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L67 [production] `serde_value_function_argument` in `import_relation` — `digests: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L105 [production] `serde_value_function_argument` in `replace_relation_rows` — `keys: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L106 [production] `serde_value_function_argument` in `replace_relation_rows` — `rows: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L107 [production] `serde_value_function_argument` in `replace_relation_rows` — `digests: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L133 [production] `serde_value_function_argument` in `replace_interval` — `rows: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L134 [production] `serde_value_function_argument` in `replace_interval` — `digests: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L209 [production] `serde_value_function_argument` in `allocator_check` — `primary_max: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L226 [production] `serde_value_function_argument` in `allocator_advance` — `primary_floor: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/session_state.rs`
- L25 [production] `serde_value_function_argument` in `upsert_session_state` — `write: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L85 [production] `serde_value_function_argument` in `write_checkpoint_manifest` — `manifest: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/shared_skill_members.rs`
- L29 [production] `serde_value_function_argument` in `read_shared_skill_member` — `by: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L61 [production] `serde_value_function_argument` in `enroll_shared_skill_member` — `spec: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L76 [production] `serde_value_function_argument` in `rebind_shared_skill_member` — `follow_policy: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L99 [production] `serde_value_function_argument` in `issue_shared_skill_delivery_batch` — `spec: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L127 [production] `serde_value_function_argument` in `acknowledge_shared_skill_delivery_batch` — `spec: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L153 [production] `serde_value_function_argument` in `write_shared_skill_policy` — `write: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L181 [production] `serde_value_function_argument` in `write_shared_skill_revision` — `write: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L195 [production] `serde_value_function_argument` in `read_shared_skill_revision` — `key: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L209 [production] `serde_value_function_argument` in `list_shared_skill_catalog_heads` — `query: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/shared_skill_publication.rs`
- L51 [production] `serde_value_function_argument` in `read_shared_skill_pack` — `key: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L64 [production] `serde_value_function_argument` in `list_shared_skill_head_keys` — `query: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L78 [production] `serde_value_function_argument` in `read_shared_skill_head_revisions` — `query: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L92 [production] `serde_value_function_argument` in `check_shared_skill_publication` — `check: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L106 [production] `serde_value_function_argument` in `write_shared_skill_pack` — `write: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L119 [production] `serde_value_function_argument` in `read_shared_skill_retention` — `key: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/snapshot.rs`
- L131 [production] `serde_value_function_argument` in `snapshot_to` — `options: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L177 [production] `serde_value_function_argument` in `verify_store_dir` — `options: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/sources.rs`
- L24 [production] `serde_value_function_argument` in `list_all_sources` — `options: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L39 [production] `serde_value_function_argument` in `upsert_source` — `input: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L51 [production] `serde_value_function_argument` in `update_source_config` — `patch: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L140 [production] `serde_value_function_argument` in `mark_source_synced` — `options: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L152 [production] `serde_value_function_argument` in `advance_sync_checkpoint` — `input: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/stats.rs`
- L41 [production] `serde_value_function_argument` in `get_stats` — `options: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L54 [production] `serde_value_function_argument` in `get_health` — `options: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L66 [production] `serde_value_function_argument` in `count_onboard_signal` — `input: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L94 [production] `serde_value_function_argument` in `log_ingest` — `entry: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L105 [production] `serde_value_function_argument` in `get_ingest_log` — `options: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L117 [production] `serde_value_function_argument` in `list_enrich_candidates` — `options: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L130 [production] `serde_value_function_argument` in `find_anomalies` — `options: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/sync_run_reads.rs`
- L23 [production] `serde_value_function_argument` in `read_admitted_write_requests` — `principal: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L24 [production] `serde_value_function_argument` in `read_admitted_write_requests` — `request_ids: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L42 [production] `serde_value_function_argument` in `read_page_revision_writer` — `page_id: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L81 [production] `serde_value_function_argument` in `read_sync_admission_effects` — `input: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/synopsis_tier.rs`
- L20 [production] `serde_value_function_argument` in `read_synopsis_tier_sources` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/tags.rs`
- L22 [production] `serde_value_function_argument` in `get_tags` — `options: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L37 [production] `serde_value_function_argument` in `add_tag` — `options: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L52 [production] `serde_value_function_argument` in `remove_tag` — `options: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L66 [production] `serde_value_function_argument` in `prune_frontmatter_tags` — `keep: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L67 [production] `serde_value_function_argument` in `prune_frontmatter_tags` — `options: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L83 [production] `serde_value_function_argument` in `add_page_tags_by_id` — `page_id: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L84 [production] `serde_value_function_argument` in `add_page_tags_by_id` — `tags: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L85 [production] `serde_value_function_argument` in `add_page_tags_by_id` — `options: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/tail_reads.rs`
- L25 [production] `serde_value_function_argument` in `list_live_chunks_by_ids` — `input: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L39 [production] `serde_value_function_argument` in `list_live_takes_by_ids` — `input: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L52 [production] `serde_value_function_argument` in `read_pages_for_version_history` — `page_ids: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/takes/proposals.rs`
- L25 [production] `serde_value_function_argument` in `list_pending_take_proposals` — `spec: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L116 [production] `serde_value_function_argument` in `supersede_stale_take_proposals` — `spec: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L130 [production] `serde_value_function_argument` in `take_proposal_cached` — `key: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L156 [production] `serde_value_function_argument` in `insert_take_proposal` — `input: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L196 [production] `serde_value_function_argument` in `list_propose_takes_candidate_pages` — `scope: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L223 [production] `serde_value_function_argument` in `write_op_checkpoint_doc` — `doc: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/takes/reads.rs`
- L39 [production] `serde_value_function_argument` in `plan_fact_purge_takes` — `input: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L64 [production] `serde_value_function_argument` in `list_held_fence_take_rows` — `spec: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L77 [production] `serde_value_function_argument` in `read_take_preimages` — `input: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L110 [production] `serde_value_function_argument` in `count_mcp_resolved_takes` — `input: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L286 [production] `serde_value_function_argument` in `read_page_tier_rows` — `ids: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L313 [production] `serde_value_function_argument` in `list_take_ids_leaving_fence` — `fence: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L327 [production] `serde_value_function_argument` in `list_take_preimages` — `ids: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L328 [production] `serde_value_function_argument` in `list_take_preimages` — `incoming: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L342 [production] `serde_value_function_argument` in `delete_takes_by_ids` — `ids: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L419 [production] `serde_value_function_argument` in `record_take_holders_used` — `holders: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L433 [production] `serde_value_function_argument` in `read_take_grade` — `input: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L446 [production] `serde_value_function_argument` in `insert_take_grade` — `input: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L459 [production] `serde_value_function_argument` in `delete_take_grade` — `input: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L472 [production] `serde_value_function_argument` in `list_latest_take_grades` — `input: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L484 [production] `serde_value_function_argument` in `read_latest_take_grades` — `take_ids: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L496 [production] `serde_value_function_argument` in `read_live_take_page` — `input: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L519 [production] `serde_value_function_argument` in `upsert_take_horizon` — `input: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L544 [production] `serde_value_function_argument` in `list_take_horizons` — `take_ids: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L557 [production] `serde_value_function_argument` in `list_horizon_scan_rows` — `source_id: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L580 [production] `serde_value_function_argument` in `revert_wave_take_resolutions` — `input: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L593 [production] `serde_value_function_argument` in `unapply_wave_take_grades` — `input: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L606 [production] `serde_value_function_argument` in `list_take_nudges` — `input: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L619 [production] `serde_value_function_argument` in `purge_take_nudges_by_wave` — `input: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L632 [production] `serde_value_function_argument` in `insert_take_nudge` — `input: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/takes.rs`
- L35 [production] `serde_value_function_argument` in `add_takes_batch` — `rows: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L47 [production] `serde_value_function_argument` in `list_takes` — `options: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L59 [production] `serde_value_function_argument` in `list_active_takes_for_pages` — `input: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L69 [production] `serde_value_function_argument` in `search_takes` — `options: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L78 [production] `serde_value_function_argument` in `update_take` — `input: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L87 [production] `serde_value_function_argument` in `supersede_take` — `input: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L96 [production] `serde_value_function_argument` in `resolve_take` — `input: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L108 [production] `serde_value_function_argument` in `get_scorecard` — `options: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L120 [production] `serde_value_function_argument` in `get_calibration_curve` — `options: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L132 [production] `serde_value_function_argument` in `add_synthesis_evidence` — `rows: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L147 [production] `serde_value_function_argument` in `match_take_rows` — `rows: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L148 [production] `serde_value_function_argument` in `match_take_rows` — `limit: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L162 [production] `serde_value_function_argument` in `delete_take_rows` — `row_nums: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/telemetry.rs`
- L21 [production] `serde_value_function_argument` in `record_search_telemetry` — `bucket: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L44 [production] `serde_value_function_argument` in `log_mcp_request` — `row: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L144 [production] `serde_value_function_argument` in `reclaim_budget_reservations` — `key: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L158 [production] `serde_value_function_argument` in `reserve_budget_reservation` — `key: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L159 [production] `serde_value_function_argument` in `reserve_budget_reservation` — `spec: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L174 [production] `serde_value_function_argument` in `dispatch_budget_reservation` — `key: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L189 [production] `serde_value_function_argument` in `settle_budget_reservation` — `key: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L204 [production] `serde_value_function_argument` in `release_budget_reservation` — `key: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L230 [production] `serde_value_function_argument` in `log_chat_usage` — `row: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L253 [production] `serde_value_function_argument` in `read_mcp_request_log_page` — `input: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L264 [production] `serde_value_function_argument` in `ledger_key` — `key: &Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/timeline.rs`
- L23 [production] `serde_value_function_argument` in `add_timeline_entry` — `entry: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L24 [production] `serde_value_function_argument` in `add_timeline_entry` — `options: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L38 [production] `serde_value_function_argument` in `add_timeline_entries_batch` — `entries: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L70 [production] `serde_value_function_argument` in `get_timeline` — `options: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/timeline_queries.rs`
- L36 [production] `serde_value_function_argument` in `get_timeline_for_date` — `options: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L50 [production] `serde_value_function_argument` in `get_since` — `options: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L63 [production] `serde_value_function_argument` in `get_on_this_day` — `options: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L77 [production] `serde_value_function_argument` in `get_last_seen` — `options: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L90 [production] `serde_value_function_argument` in `upsert_event_projection` — `input: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L103 [production] `serde_value_function_argument` in `remove_timeline_rows` — `rows: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L118 [production] `serde_value_function_argument` in `update_timeline_details` — `rows: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L133 [production] `serde_value_function_argument` in `insert_canonical_timeline_rows` — `rows: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L168 [production] `serde_value_function_argument` in `list_stored_timeline_rows_ordered` — `input: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L181 [production] `serde_value_function_argument` in `delete_timeline_rows` — `input: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L195 [production] `serde_value_function_argument` in `stored_timeline_rows_by_page_ids` — `input: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L208 [production] `serde_value_function_argument` in `count_segmented_timeline_pages` — `input: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L222 [production] `serde_value_function_argument` in `count_timeline_comment_markup_rows` — `input: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L235 [production] `serde_value_function_argument` in `list_timeline_orphan_pages` — `input: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L249 [production] `serde_value_function_argument` in `list_timeline_history_pages` — `input: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L289 [production] `serde_value_function_argument` in `list_timeline_markup_rows` — `input: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L303 [production] `serde_value_function_argument` in `list_materialized_marker_pages` — `input: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L318 [production] `serde_value_function_argument` in `rewrite_timeline_row` — `row: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L332 [production] `serde_value_function_argument` in `list_date_bullet_pages` — `input: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L346 [production] `serde_value_function_argument` in `list_connector_fence_pages` — `input: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/topology_store.rs`
- L17 [production] `serde_value_function_argument` in `topology_rows` — `what: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L25 [production] `serde_value_function_argument` in `topology_write` — `what: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/transactions.rs`
- L101 [production] `serde_value_function_argument` in `hold_page_keys` — `keys: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/trust.rs`
- L117 [production] `serde_value_function_argument` in `list_fact_withdrawal_dates` — `claims: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L174 [production] `serde_value_function_argument` in `list_purged_take_rows` — `takes: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L218 [production] `serde_value_function_argument` in `upsert_write_gate_receipt` — `input: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L235 [production] `serde_value_function_argument` in `upsert_page_write_gate_receipt` — `receipt: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L290 [production] `serde_value_function_argument` in `upsert_write_gate_hold` — `input: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L305 [production] `serde_value_function_argument` in `list_write_gate_hold_rows` — `opts: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L343 [production] `serde_value_function_argument` in `add_trust_allow_rule` — `rule: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L382 [production] `serde_value_function_argument` in `list_trust_allow_rules` — `opts: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/trust_fence.rs`
- L31 [production] `serde_value_function_argument` in `list_fence_fact_rows` — `target: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L46 [production] `serde_value_function_argument` in `list_held_timeline_rows` — `spec: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L61 [production] `serde_value_function_argument` in `list_held_take_rows` — `spec: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L77 [production] `serde_value_function_argument` in `list_held_fence_cells` — `input: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L92 [production] `serde_value_function_argument` in `read_fence_overlay_rows` — `input: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L106 [production] `serde_value_function_argument` in `list_fence_row_trust` — `keys: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L120 [production] `serde_value_function_argument` in `restore_page_trust` — `spec: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L131 [production] `serde_value_function_argument` in `list_held_rows` — `q: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L144 [production] `serde_value_function_argument` in `list_guarded_take_rows` — `q: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/trust_proposals.rs`
- L24 [production] `serde_value_function_argument` in `insert_trust_proposal` — `input: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L44 [production] `serde_value_function_argument` in `list_trust_proposals` — `filter: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L58 [production] `serde_value_function_argument` in `list_unreadable_privacy_hold_ids` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L83 [production] `serde_value_function_argument` in `update_pending_trust_proposal_after` — `after: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L99 [production] `serde_value_function_argument` in `transition_trust_proposal` — `after: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L100 [production] `serde_value_function_argument` in `transition_trust_proposal` — `decided_by: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L118 [production] `serde_value_function_argument` in `list_accepted_take_removals` — `query: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/trust_scan.rs`
- L26 [production] `serde_value_function_argument` in `write_trust_scan_cursor` — `completed_keys: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L40 [production] `serde_value_function_argument` in `list_claim_pending_source_ids` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/trust_tier_reads.rs`
- L31 [production] `serde_value_function_argument` in `list_core_page_rows` — `spec: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L44 [production] `serde_value_function_argument` in `list_trust_scan_rows` — `spec: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L57 [production] `serde_value_function_argument` in `count_unscanned_trust_rows` — `spec: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L70 [production] `serde_value_function_argument` in `list_version_trust_tiers` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L83 [production] `serde_value_function_argument` in `list_version_reason_writers` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L96 [production] `serde_value_function_argument` in `list_page_refs_by_ids` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L110 [production] `serde_value_function_argument` in `list_page_quote_tiers` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L123 [production] `serde_value_function_argument` in `list_page_trust_tiers_by_key` — `refs: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L136 [production] `serde_value_function_argument` in `lock_live_pages_by_key` — `refs: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L149 [production] `serde_value_function_argument` in `list_valid_time_identities` — `spec: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L162 [production] `serde_value_function_argument` in `pick_valid_time_edition` — `spec: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L175 [production] `serde_value_function_argument` in `list_amendments_not_applied` — `spec: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L188 [production] `serde_value_function_argument` in `read_page_version_edition` — `spec: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L201 [production] `serde_value_function_argument` in `read_cursor_edition` — `spec: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/twin_merge.rs`
- L23 [production] `serde_value_function_argument` in `move_twin_relationships` — `ids: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L37 [production] `serde_value_function_argument` in `move_twin_page_children` — `input: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/vectors.rs`
- L22 [production] `serde_value_function_argument` in `search_vector` — `options: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L35 [production] `serde_value_function_argument` in `search_takes_vector` — `options: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/versions.rs`
- L27 [production] `serde_value_function_argument` in `create_version` — `options: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L42 [production] `serde_value_function_argument` in `get_versions` — `options: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L75 [production] `serde_value_function_argument` in `prune_inline_versions_by_id` — `spec: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L104 [production] `serde_value_function_argument` in `stamp_version_change_reason` — `spec: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L119 [production] `serde_value_function_argument` in `list_versions_by_change_reason` — `query: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L134 [production] `serde_value_function_argument` in `replace_version_change_reasons` — `spec: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L149 [production] `serde_value_function_argument` in `list_retained_version_bodies` — `query: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L163 [production] `serde_value_function_argument` in `list_overwrite_candidates` — `query: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L177 [production] `serde_value_function_argument` in `list_versions_after` — `query: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L191 [production] `serde_value_function_argument` in `list_overwrite_live_pages` — `query: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L216 [production] `serde_value_function_argument` in `read_version_content` — `query: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L231 [production] `serde_value_function_argument` in `read_archived_version_body` — `query: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L267 [production] `serde_value_function_argument` in `list_purge_version_bodies` — `query: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/visibility_scans.rs`
- L24 [production] `serde_value_function_argument` in `list_open_facts_window` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L37 [production] `serde_value_function_argument` in `count_open_fact_reasons` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L50 [production] `serde_value_function_argument` in `list_labelled_pages` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L63 [production] `serde_value_function_argument` in `list_live_label_rows` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L76 [production] `serde_value_function_argument` in `list_contextual_retrieval_modes` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L89 [production] `serde_value_function_argument` in `list_unembedded_chunk_pages` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L102 [production] `serde_value_function_argument` in `list_clear_dependents` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L115 [production] `serde_value_function_argument` in `list_open_twin_rows` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L128 [production] `serde_value_function_argument` in `list_atom_lineage_rows` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L141 [production] `serde_value_function_argument` in `list_chronicle_event_visibility_rows` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L154 [production] `serde_value_function_argument` in `list_alias_only_private_pages` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L167 [production] `serde_value_function_argument` in `list_concept_lineage_rows` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L180 [production] `serde_value_function_argument` in `list_concept_input_rows` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L193 [production] `serde_value_function_argument` in `list_named_visibility_rows` — `args: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/volunteer_events.rs`
- L19 [production] `serde_value_function_argument` in `insert_volunteer_events` — `rows: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L44 [production] `serde_value_function_argument` in `read_volunteer_usage` — `source_ids: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/wanted_links.rs`
- L22 [production] `serde_value_function_argument` in `lock_registered_source_ids` — `source_ids: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L38 [production] `serde_value_function_argument` in `replace_wanted_link_rows` — `origin: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L39 [production] `serde_value_function_argument` in `replace_wanted_link_rows` — `replacement: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L57 [production] `serde_value_function_argument` in `list_wanted_pages` — `query: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/withdrawal_commit.rs`
- L27 [production] `serde_value_function_argument` in `lock_fact_for_withdrawal` — `spec: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L79 [production] `serde_value_function_argument` in `read_page_revisions` — `ids: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L106 [production] `serde_value_function_argument` in `read_fact_withdrawn_row` — `spec: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L119 [production] `serde_value_function_argument` in `read_fact_withdrawn_backing` — `spec: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/withdrawal_discovery.rs`
- L23 [production] `serde_value_function_argument` in `read_withdrawal_discovery` — `read: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/withdrawal_fence.rs`
- L21 [production] `serde_value_function_argument` in `has_withdrawn_fence_claim` — `claims: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/worktrees.rs`
- L112 [production] `serde_value_function_argument` in `upsert_host_binding` — `input: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L172 [production] `serde_value_function_argument` in `mark_worktree_draining` — `manifest: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L260 [production] `serde_value_function_argument` in `insert_worktree` — `input: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L272 [production] `serde_value_function_argument` in `insert_host_binding` — `input: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L284 [production] `serde_value_function_argument` in `insert_source_binding` — `input: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/write_attribution.rs`
- L22 [production] `serde_value_function_argument` in `read_write_request_attributions` — `ids: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L35 [production] `serde_value_function_argument` in `read_local_writer_lanes` — `ids: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L49 [production] `serde_value_function_argument` in `read_page_revision_attribution` — `page_id: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L63 [production] `serde_value_function_argument` in `read_version_attributions` — `versions: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L76 [production] `serde_value_function_argument` in `read_oldest_version_attribution` — `page_id: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L89 [production] `serde_value_function_argument` in `read_row_attribution` — `target: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/write_guards.rs`
- L22 [production] `serde_value_function_argument` in `read_page_origin` — `target: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L36 [production] `serde_value_function_argument` in `list_origin_claims` — `opts: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L52 [production] `serde_value_function_argument` in `bind_page_origin` — `bind: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L65 [production] `serde_value_function_argument` in `stamp_page_ingest` — `stamp: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L78 [production] `serde_value_function_argument` in `seal_imported_page` — `seal: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L101 [production] `serde_value_function_argument` in `read_page_indexing_state` — `page_id: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L118 [production] `serde_value_function_argument` in `read_inline_page_regions` — `page_id: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L152 [production] `serde_value_function_argument` in `detach_page_origin` — `page_id: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L185 [production] `serde_value_function_argument` in `bump_page_knowledge_revision` — `page_id: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L199 [production] `serde_value_function_argument` in `remove_page_frontmatter_keys` — `page_id: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/write_trust.rs`
- L28 [production] `serde_value_function_argument` in `apply_write_trust` — `names: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L29 [production] `serde_value_function_argument` in `apply_write_trust` — `values: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L44 [production] `serde_value_function_argument` in `read_write_trust` — `names: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/families/writer_release.rs`
- L21 [production] `serde_value_function_argument` in `writer_release_rows` — `what: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L56 [production] `serde_value_function_argument` in `add_persistence_counters` — `delta: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.

### `rust/crates/gbrain-napi/src/store_binding.rs`
- L87 [production] `serde_value_function_argument` in `arg` — `value: Option<Value>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L99 [production] `serde_value_function_argument` in `required` — `value: Value`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L167 [production] `serde_value_function_argument` in `run_with` — `call: fn(&Store, W) -> Result<Value, TaskError>`. Coverage: **outside_narrow_scope** — Not one of the 11 changed Deserialize fields.
- L93 [production] `from_value` in `arg` — `serde_json::from_value(value).map_err(|e| StoreError::invalid(format!("{what}: {e}")))`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.
- L100 [production] `from_value` in `required` — `serde_json::from_value(value).map_err(|e| StoreError::invalid(format!("{what}: {e}")))`. Coverage: **outside_narrow_scope** — Not statically linked to one of the 11 changed fields.

## Corrected approved narrow scope
The implementation switches 11 Deserialize fields in `rust/crates/gbrain-store/src/page_body.rs`: ManifestRow (`entry_state`, `protected_regions`, `facts_slots`, `outline`); BodyState (`body_flags`); SegmentDerivationInput (`output`, `receipt`); DerivationRecord (`output`, `receipt`); SegmentedPageMeta input (`frontmatter`); and SegmentedBodyColumns (`body_flags`). The `SegmentedRewritePage.frontmatter` and `body_flags`, and `SegmentedGenerationLock.body_flags`, in `page_body/segment_rewrite.rs` are Serialize-only outputs; they are not Deserialize arguments and are not switched. Stored decode sites are annotated per-site; the generic collect<T> remains partial, PageRecord.frontmatter is additionally covered by the separately scoped raw-preserving decoder; PageRecord stored reads remain partial at record level, and the generic get_json<T> remains partial.

## PageRecord scoped raw-preserving decoder
`PageRecord.frontmatter` alone is annotated with `jsonb::plain::de_page_frontmatter`. It captures the `RawValue` text as `Exact` already did, plain-decodes the `Map`, and calls `Exact::with_text`; the `Exact` algorithm is unchanged. The numeric-preservation unit test covers `1.50`, `98765432109876543210`, and a nested `RawValue` key. The field is covered, but stored PageRecord reads are partial at record level: frontmatter is covered and the rest of the record is unchanged. `PageRecord` uses the generic `get_json<T>` stored-read helper as well as explicit reads; because the shared PageRecord frontmatter decoder is part of the type, it necessarily benefits inline reads too. The `get_json<T>` census entry is marked partial because it also serves unrelated record types. `VersionRecord.frontmatter` and other Exact fields remain unchanged. No global sweep.

## Other uncovered areas for later global sweep
All Value-bearing declarations and decoder paths outside the exact 11 fields remain out of scope: source/config objects; secrets; persistence, journal and checkpoint records; facts, trust and generations; page inputs and general page operations; takes; timeline; restore; eval capture/harness; shared skills, embeddings, vectors, links, access, jobs, telemetry, seeds; N-API binding/family APIs and boundary properties; remaining page-body types and generic decoders; and other store modules listed in the per-file table. Census presence does not authorize shared-visitor use in those areas.

## Static-census limitations
This is static text matching, not a Rust AST/type-check or complete call-graph proof. It covers named struct fields, named function arguments, and syntactically qualified serde_json decode call forms, but can miss aliases, imported/renamed Value paths, tuple/newtype fields, macro-generated code, trait-driven deserialization, helper wrappers, and unusual syntax. Container names are nearest textual function/struct declarations, not semantic AST enclosure. `cfg(test)` recognizes test-only filename convention and brace-delimited inline `#[cfg(test)] mod` blocks; unusual cfg arrangements may be misclassified. Decoder hits may be test constructors or non-Value record decodes; stored-read status/target shape requires source-level validation. The scan does not prove every dynamic or generic decode path and does not characterize runtime behavior.


## Final scoped stored-frontmatter implementation

At 9ccf784688, PageRecord.frontmatter uses both de_page_frontmatter and ser_page_frontmatter. Raw text is captured with serde's raw-text newtype protocol, plain-decoded and passed to unchanged Exact::with_text numeric handling. On output, ordinary frontmatter keeps its original serializer; reserved-key text uses the validated raw-text protocol to avoid RawValue's rejection of literal user keys. Numeric-digit and round-trip unit cases cover this. Generic PageRecord reads remain partial field coverage, not a global JSON guarantee. The other eleven scoped fields retain the coverage annotations above.
