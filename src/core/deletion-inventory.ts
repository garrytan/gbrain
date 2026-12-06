/**
 * The deletion-target inventory (#5575 CEO-22, ENG-12): one registry that
 * classifies every table holding text, JSON, bytes, lexemes or vectors, so a
 * purge receipt can say exactly what it swept, what it hid, what it probed and
 * reported, and what is out of its reach. `test/deletion-inventory.test.ts`
 * fails when a migration adds a text-bearing column this registry does not
 * list, so a new store is classified before it ships.
 *
 * Classes:
 * - `swept`: purge removes or redacts matching content (`adapter` names how).
 * - `retained_inactive`: rows purge hides and marks `needs_rederive`.
 * - `out_of_scope` with a reason:
 *   - `probed_reported`: may carry memory text purge does not rewrite; the
 *     verification probes `probe` columns and lists matches as residuals;
 *   - `text_free_ledger`: tombstones and edges (hashes and ids only);
 *   - `secret_material`: credential hashes and grants;
 *   - `no_memory_text`: identifiers, hashes, enums, operational metadata.
 *
 * "Verified" in a receipt applies only to the swept scope. Purge removes
 * content from live stores; it never claims physical erasure.
 */

export type InventoryClass = 'swept' | 'retained_inactive' | 'out_of_scope';
export type OutOfScopeReason = 'probed_reported' | 'text_free_ledger' | 'secret_material' | 'no_memory_text';
export interface InventoryEntry {
  table: string;
  class: InventoryClass;
  /** The swept adapter, or the out-of-scope reason. */
  reason: string;
  /** Every text-bearing column (text, varchar, json/jsonb, bytea, arrays, tsvector, vector) at registration. */
  columns: readonly string[];
  /** For `probed_reported`: the columns the verification probes for the claim. */
  probe?: readonly string[];
}

type Row = [table: string, cls: InventoryClass, reason: string, columns: string, probe?: string];
const ROWS: readonly Row[] = [
  ['access_group_members', 'out_of_scope', 'no_memory_text', 'group_id member_id'],
  ['access_groups', 'out_of_scope', 'no_memory_text', 'id'],
  ['access_member_links', 'out_of_scope', 'no_memory_text', 'system external_id member_id'],
  ['access_handovers', 'out_of_scope', 'no_memory_text', 'id member_id owner_id plan_hash choices items commits state undo_of'],
  ['access_member_sources', 'out_of_scope', 'no_memory_text', 'member_id source_id'],
  ['access_members', 'out_of_scope', 'no_memory_text', 'id display_name email kind'],
  ['access_pending_coverage', 'out_of_scope', 'no_memory_text', 'source_id prefix reason detail'],
  ['access_policy_migrations', 'out_of_scope', 'no_memory_text', 'id source_id direction phase receipts'],
  ['access_policy_revisions', 'out_of_scope', 'no_memory_text', 'source_id rules digest origin proposed_by approved_by change_kind operation_id'],
  ['access_policy_state', 'out_of_scope', 'no_memory_text', 'source_id'],
  ['access_read_log', 'out_of_scope', 'no_memory_text', 'member audience operation transport result_code'],
  ['access_rules', 'out_of_scope', 'no_memory_text', 'source_id rule_id prefix readable_by created_by'],
  ['access_tokens', 'out_of_scope', 'secret_material', 'name token_hash scopes permissions source_grant source_id federated_read allowed_operations takes_holders min_trust private_pages private_facts member_id may_act_for attest_actor attest_ops attest_read attest_sources'],
  ['belief_events', 'swept', 'belief_ledger', 'event_key source_id slug subject_kind subject_key event_type origin trust_tier writer_tier tier_basis visibility value value_hash prior_hash state_hash cause claim_fp redacted_fields'],
  ['belief_page_lifetimes', 'out_of_scope', 'text_free_ledger', 'source_id slug'],
  ['belief_redactions', 'out_of_scope', 'text_free_ledger', 'source_id subject_key field field_hash released_hash'],
  ['belief_retier_manifest', 'out_of_scope', 'text_free_ledger', 'source_id subject_kind subject_key from_tier to_tier'],
  ['budget_ledger', 'out_of_scope', 'no_memory_text', 'scope resolver_id'],
  ['budget_reservations', 'out_of_scope', 'no_memory_text', 'reservation_id scope resolver_id status'],
  ['calibration_profiles', 'out_of_scope', 'probed_reported', 'source_id holder wave_version domain_scorecards pattern_statements active_bias_tags model_id', 'pattern_statements domain_scorecards'],
  ['chat_usage_log', 'out_of_scope', 'no_memory_text', 'model provider phase'],
  ['chronicle_judge_reservations', 'out_of_scope', 'no_memory_text', 'source_id content_hash'],
  ['chronicle_page_state', 'out_of_scope', 'no_memory_text', 'source_id content_hash slug state reason trigger principal_kind principal_id event_slugs event_hashes campaign_id pricing_policy judge_input_hash judge_window_hash'],
  ['code_edges_chunk', 'out_of_scope', 'no_memory_text', 'from_symbol_qualified to_symbol_qualified edge_type edge_metadata source_id'],
  ['code_edges_symbol', 'out_of_scope', 'no_memory_text', 'from_symbol_qualified to_symbol_qualified edge_type edge_metadata source_id'],
  ['code_traversal_cache', 'out_of_scope', 'no_memory_text', 'symbol_qualified source_id response_json'],
  ['config', 'out_of_scope', 'no_memory_text', 'key value'],
  ['content_chunks', 'swept', 'chunks', 'chunk_text chunk_source embedding model embedded_text_hash embedding_input_hash language symbol_name symbol_type modality embedding_image embedding_multimodal parent_symbol_path doc_comment symbol_name_qualified search_vector'],
  ['context_volunteer_events', 'swept', 'page_names', 'source_id slug match_arm rationale channel session_id'],
  ['conversation_parser_llm_cache', 'out_of_scope', 'probed_reported', 'content_sha256 model_id call_shape value_json', 'value_json'],
  ['core_edit_notices', 'swept', 'core_notice_base', 'source_id slug revision base_revision base_text actor'],
  ['decide_calibrations', 'out_of_scope', 'no_memory_text', 'slot call_site provider model_resolved metric qualification policy_fingerprint dataset_hash split_hash calibrate_ids_hash pack_shape notes'],
  ['decide_proposals', 'swept', 'review_rows', 'source_id sweep_id direction model_resolved status before_state after_state'],
  ['decide_review_proposals', 'swept', 'review_rows', 'kind source_id sweep_id a_ref b_ref subject visibility model_resolved question_version status receipt'],
  ['decide_review_queue', 'swept', 'review_rows', 'kind source_id a_ref b_ref evidence reason'],
  ['decide_spend', 'out_of_scope', 'no_memory_text', 'request_id source_id slot provider model_resolved lane outcome'],
  ['decide_state', 'out_of_scope', 'no_memory_text', 'key value'],
  ['decide_sweep_deferred', 'out_of_scope', 'no_memory_text', 'source_id slot reason'],
  ['decision_receipts', 'out_of_scope', 'probed_reported', 'decision_id source_id slot mode provider model_alias model_resolved question_kind state_hash question_hash answer_choice outcome subject_ref call_site lane policy_fingerprint calibration_ref error_reason run_meta', 'run_meta'],
  ['derivation_inputs', 'out_of_scope', 'text_free_ledger', 'derived_table derived_id input_table input_id source_id'],
  ['derived_generation_activations', 'out_of_scope', 'no_memory_text', 'id source_id kind owner_key input_pin item_set_hash state members'],
  ['derived_generation_attempts', 'out_of_scope', 'no_memory_text', 'hold_id source_id kind owner_key codes'],
  ['derived_generation_items', 'swept', 'generation_ledger', 'item_key identity_hash action preimage', 'preimage'],
  ['derived_generation_valve', 'out_of_scope', 'no_memory_text', 'source_id kind window_key'],
  ['derived_generations', 'swept', 'generation_ledger', 'source_id kind owner_key state run_id operation_id hold_id input_pin completeness item_set_hash held_reason held_context proposal locator activation_id', 'held_context proposal'],
  ['dream_synthesis_completions', 'out_of_scope', 'no_memory_text', 'source_id idempotency_key'],
  ['dream_verdicts', 'out_of_scope', 'probed_reported', 'file_path content_hash reasons content_type segments entities model', 'segments entities reasons'],
  ['drift_decisions', 'out_of_scope', 'probed_reported', 'reasoning applied_by', 'reasoning'],
  ['engine_writer_coverage_gaps', 'out_of_scope', 'no_memory_text', 'code'],
  ['engine_writer_observations', 'out_of_scope', 'no_memory_text', 'host_id application_name process_kind gbrain_version'],
  ['engine_writer_sessions', 'out_of_scope', 'no_memory_text', 'application_name client_addr'],
  ['entity_identities', 'out_of_scope', 'no_memory_text', 'entity_id source_id established_by'],
  ['entity_identity_reviews', 'out_of_scope', 'no_memory_text', 'decision_id verdict members group_id entity_id canonical_source_id canonical_slug decided_by origin home_source_id git_blob evidence git_export'],
  ['eval_candidates', 'out_of_scope', 'probed_reported', 'tool_name query retrieved_slugs source_ids detail detail_resolved salience_param recency_param salience_resolved recency_resolved salience_source recency_source embedding_column schema_pack_per_source', 'query'],
  ['eval_capture_failures', 'out_of_scope', 'no_memory_text', 'reason'],
  ['eval_contradictions_cache', 'out_of_scope', 'probed_reported', 'chunk_a_hash chunk_b_hash model_id prompt_version truncation_policy verdict', 'verdict'],
  ['eval_contradictions_runs', 'out_of_scope', 'probed_reported', 'run_id judge_model prompt_version source_tier_breakdown report_json', 'report_json'],
  ['eval_takes_quality_runs', 'out_of_scope', 'probed_reported', 'receipt_sha8_corpus receipt_sha8_prompt receipt_sha8_models receipt_sha8_rubric rubric_version verdict dim_scores receipt_json receipt_disk_path', 'receipt_json'],
  ['extract_atoms_page_state', 'out_of_scope', 'no_memory_text', 'content_hash input_sha256'],
  ['extract_atoms_transcript_state', 'out_of_scope', 'no_memory_text', 'source_id file_path content_hash'],
  ['extract_rollup_7d', 'out_of_scope', 'no_memory_text', 'kind source_id halt_reasons'],
  ['fact_purges', 'out_of_scope', 'text_free_ledger', 'source_id visibility subject fact_hash actor reason'],
  ['fact_relink_attempts', 'out_of_scope', 'probed_reported', 'source_id outcome reason tier model target_slug run_id', 'reason'],
  ['fact_withdrawals', 'out_of_scope', 'text_free_ledger', 'source_id visibility subject fact_hash'],
  ['facts', 'swept', 'fact', 'source_id entity_slug fact kind visibility notability context source source_session embedding source_markdown_slug claim_metric claim_unit claim_period event_type dimension value value_hash dim_status embedding_model embedded_text_hash write_principal_kind write_principal_id last_write_principal_kind last_write_principal_id attributed_to trust_tier write_origin source_window'],
  ['files', 'swept', 'page_files', 'source_id page_slug filename storage_path mime_type content_hash metadata'],
  ['gbrain_cycle_locks', 'out_of_scope', 'no_memory_text', 'id holder_host'],
  ['guest_marks', 'out_of_scope', 'no_memory_text', 'source_id slug_at_write audience_member group_slug sender_label writer_kind writer_id request_id'],
  ['guest_promotions', 'out_of_scope', 'no_memory_text', 'target_source_id target_slug promoted_by_kind promoted_by_id request_id'],
  ['guest_sources', 'out_of_scope', 'no_memory_text', 'source_id writers trust_ceiling'],
  ['ingest_applied_captures', 'out_of_scope', 'no_memory_text', 'idempotency_key source_id slug result'],
  ['ingest_log', 'out_of_scope', 'probed_reported', 'source_id source_type source_ref pages_updated summary writer_version', 'summary pages_updated'],
  ['learning_items', 'out_of_scope', 'probed_reported', 'source_id kind target_table state subject_slug subject_source_id prior_revision member_id decided_by', 'subject_slug'],
  ['link_edge_proposals', 'out_of_scope', 'probed_reported', 'source_id link_type evidence_hash status model generated_line detail', 'generated_line detail'],
  ['link_relationships', 'out_of_scope', 'no_memory_text', 'link_type scope source_id semantics status_now evidence_hash'],
  ['link_transitions', 'out_of_scope', 'no_memory_text', 'source_id link_type kind date_precision producer line_hash link_source'],
  ['links', 'out_of_scope', 'probed_reported', 'link_type context link_source link_kind origin_field resolution_type assertion_tense', 'context'],
  ['loop_suppressions', 'out_of_scope', 'no_memory_text', 'source_id kind value'],
  ['mcp_request_log', 'out_of_scope', 'probed_reported', 'token_name agent_name operation status params error_message', 'params error_message'],
  ['mcp_request_log_rollup', 'out_of_scope', 'no_memory_text', 'token_name'],
  ['mcp_spend_log', 'out_of_scope', 'no_memory_text', 'client_id token_name operation provider model budget_key'],
  ['mcp_spend_reservations', 'out_of_scope', 'no_memory_text', 'client_id model provider status usage_unknown_reason budget_key'],
  ['memory_proposals', 'out_of_scope', 'probed_reported', 'principal_kind principal_id system external_id member_id source_id kind operation slug to_slug payload payload_digest expected_revision authority state reason decided_by error_code', 'payload reason'],
  ['mention_gazetteer_entries', 'swept', 'page_names', 'source_id name_norm target_slug'],
  ['mention_index_status', 'out_of_scope', 'no_memory_text', 'source_id state policy_fingerprint error'],
  ['migration_impact_log', 'out_of_scope', 'probed_reported', 'remediation_id metric_name source_id brain_id idempotency_key applied_by details', 'details'],
  ['model_batch_attempts', 'out_of_scope', 'no_memory_text', 'batch_id custom_id request_hash outcome usage'],
  ['model_batch_items', 'swept', 'model_batch_answers', 'phase source_id origin_kind origin_key request_hash state result_body publication_ref'],
  ['model_batch_source_grants', 'out_of_scope', 'no_memory_text', 'source_id source_incarnation'],
  ['model_batches', 'out_of_scope', 'no_memory_text', 'id provider provider_batch_id phase source_id source_incarnation model scope_fingerprint state manifest_hash last_error spend_reservations'],
  ['minion_attachments', 'out_of_scope', 'probed_reported', 'filename content_type content storage_uri sha256', 'content'],
  ['minion_budget_log', 'out_of_scope', 'no_memory_text', 'event_type model'],
  ['minion_inbox', 'out_of_scope', 'probed_reported', 'sender payload', 'payload'],
  ['minion_jobs', 'out_of_scope', 'probed_reported', 'name queue status submission_authority data backoff_type lock_token on_child_fail idempotency_key private_queue_owner_token result progress error_text stacktrace quiet_hours stagger_key spend_authorization', 'data result error_text'],
  ['minion_lease_pressure_log', 'out_of_scope', 'no_memory_text', 'lease_key queue_name job_name model provider'],
  ['minion_self_fix_log', 'out_of_scope', 'no_memory_text', 'classifier_bucket policy_applied outcome'],
  ['needs_rederive', 'out_of_scope', 'text_free_ledger', 'derived_table derived_id source_id reason'],
  ['oauth_clients', 'out_of_scope', 'secret_material', 'client_id client_secret_hash client_name redirect_uris grant_types scope token_endpoint_auth_method source_id federated_read bound_tools bound_source_id bound_brain_id bound_slug_prefixes surface surface_set_by allowed_operations delegated_slug_prefixes delegated_namespace grant_profile grant_repair_reasons source_grant takes_holders min_trust registered_via private_pages private_facts member_id may_act_for attest_actor attest_ops attest_read attest_sources'],
  ['oauth_codes', 'out_of_scope', 'secret_material', 'code_hash client_id scopes code_challenge code_challenge_method redirect_uri state resource'],
  ['oauth_grant_audit', 'out_of_scope', 'no_memory_text', 'client_id actor action before_grant after_grant'],
  ['oauth_refresh_rotations', 'out_of_scope', 'secret_material', 'token_hash client_id family_id replaced_by_hash sealed_pair'],
  ['oauth_tokens', 'out_of_scope', 'secret_material', 'token_hash token_type client_id scopes resource grant_type family_id'],
  ['op_checkpoint_paths', 'out_of_scope', 'no_memory_text', 'op fingerprint path'],
  ['op_checkpoints', 'out_of_scope', 'no_memory_text', 'op fingerprint completed_keys'],
  ['open_loops', 'swept', 'open_loops', 'source_id dedup_key loop_type counterparty_slug counterparty_source_id counterparty_email summary evidence thread_id page_slug status detector closed_by'],
  ['owner_only_marks', 'out_of_scope', 'text_free_ledger', 'row_table row_id'],
  ['page_aliases', 'swept', 'page_aliases', 'source_id alias_norm slug origin alias_text'],
  ['page_body_manifest', 'swept', 'segment_manifest', 'region source_id sha256 cut_kind entry_state protected_regions facts_slots outline hash_state'],
  ['page_body_staging_parts', 'swept', 'body_stagings', 'sha256 body', 'body'],
  ['page_body_stagings', 'swept', 'body_stagings', 'kind principal_kind principal_id source_id slug mode declared_sha256 state'],
  ['page_body_staging_texts', 'swept', 'body_stagings', 'source_id sha256'],
  ['page_derivation_spend', 'out_of_scope', 'no_memory_text', 'family'],
  ['page_embedding_budget', 'out_of_scope', 'no_memory_text', 'state reason embedding_signature'],
  ['page_extraction_state', 'out_of_scope', 'no_memory_text', 'pipeline watermark_sha256 input_truncated'],
  ['page_facts_reconcile', 'out_of_scope', 'no_memory_text', 'outcome'],
  ['page_label_guards', 'out_of_scope', 'no_memory_text', 'tier'],
  ['page_mention_state', 'out_of_scope', 'no_memory_text', 'source_id'],
  ['page_projection_jobs', 'out_of_scope', 'no_memory_text', 'slug reason'],
  ['page_purges', 'out_of_scope', 'text_free_ledger', 'source_id content_hash slug'],
  ['page_segment_derivations', 'swept', 'segment_derivations', 'pipeline segment_sha256 context_hash state output receipt', 'output receipt'],
  ['page_segment_derivation_purges', 'swept', 'segment_derivations', 'source_id needles patterns page_ids phase recheck cursor_pipeline stalled_reason pending_reason'],
  ['page_segment_texts', 'swept', 'segment_texts', 'source_id sha256 body', 'body'],
  ['page_view_digests', 'out_of_scope', 'no_memory_text', 'revision view audience sha256'],
  ['page_versions', 'swept', 'page_versions', 'compiled_truth frontmatter timeline title type tags source_path write_principal_kind write_principal_id archived_principal_kind archived_principal_id trust_tier write_origin body_storage content_hash change_reason'],
  ['page_write_guards', 'out_of_scope', 'no_memory_text', 'slug'],
  ['people_candidate_labels', 'swept', 'people_stores', 'source_id candidate_id evidence_hash label model suggested_aliases fact_ids'],
  ['people_promotion_receipts', 'swept', 'people_stores', 'id source_id source_incarnation candidate_id digest mode target_slug state step plan page_request_id move_request_id page_revision outcome invalidated_reason lease_until lease_holder'],
  ['pages', 'swept', 'page_body', 'source_id slug type page_kind title compiled_truth timeline frontmatter content_hash content_author content_author_hash effective_date_source import_filename database_only_reason withheld_source_path contextual_retrieval_mode corpus_generation search_vector source_path ingested_via source_uri source_kind embedding_signature revision_principal_kind revision_principal_id trust_tier write_origin body_storage body_flags truth_lead timeline_lead links_extract_failure page_readers folder_rule_ids'],
  ['persistence_consumers', 'out_of_scope', 'no_memory_text', 'kind mode pool version nonce minted_under persistence_home host_json_path pid_ns boot_id process_start capabilities'],
  ['persistence_counters', 'out_of_scope', 'no_memory_text', 'key'],
  ['persistence_effects', 'swept', 'effect_recovery', 'kind data state source_id error_code outcome recovery claim_owner'],
  ['persistence_graduation', 'out_of_scope', 'probed_reported', 'role state source_data_dir trigger_bypass table_receipts replay_probe timings doctor rollback', 'table_receipts'],
  ['persistence_host_bindings', 'out_of_scope', 'no_memory_text', 'local_path coordination_path git_durability'],
  ['persistence_local_writers', 'out_of_scope', 'secret_material', 'lane credential_hash grant_ceiling'],
  ['persistence_requests', 'swept', 'request_intent', 'principal_kind principal_id operation source_id slug digest intent authority state recovery outcome error_code error_message blocked_reason target_kind admitter_version consumer_version error_detail claim_phase client_request_id deferred_import_from'],
  ['persistence_source_bindings', 'out_of_scope', 'no_memory_text', 'source_id relative_path'],
  ['persistence_topology_changes', 'out_of_scope', 'probed_reported', 'digest operation source_id state recovery outcome', 'recovery outcome'],
  ['persistence_worktree_refreshes', 'out_of_scope', 'probed_reported', 'source_ids state old_head target_head upstream_ref preserved_uncommitted outcome', 'outcome'],
  ['persistence_worktrees', 'out_of_scope', 'no_memory_text', 'state manifest'],
  ['pinned_questions', 'out_of_scope', 'probed_reported', 'source_id slug question scope_slug_prefix scope_entity state inactive_reason publish_mode model origin created_by answer answer_model last_error lease_token lease_owner', 'question answer last_error'],
  ['planner_stats_deltas', 'out_of_scope', 'no_memory_text', 'table_name'],
  ['planner_stats_state', 'out_of_scope', 'no_memory_text', 'table_name'],
  ['query_cache', 'swept', 'query_cache', 'id query_text source_id embedding results meta knobs_hash page_generations'],
  ['question_evidence', 'out_of_scope', 'text_free_ledger', 'sentence_id kind source_id page_slug page_revision content_hash'],
  ['raw_data', 'out_of_scope', 'probed_reported', 'source data', 'source data'],
  ['reason_purge_tombstones', 'out_of_scope', 'text_free_ledger', 'source_id commit_sha path'],
  ['retrieval_event_links', 'swept', 'retrieval_feedback', 'event_id source_id edge_key to_slug'],
  ['retrieval_event_pages', 'swept', 'retrieval_feedback', 'event_id source_id slug content_hash'],
  ['retrieval_events', 'out_of_scope', 'no_memory_text', 'id client_id op'],
  ['retrieval_feedback', 'swept', 'retrieval_feedback', 'event_id signal element_kind source_id element_key client_id'],
  ['retrieval_weights', 'swept', 'retrieval_feedback', 'source_id element_kind element_key content_hash'],
  ['search_telemetry', 'out_of_scope', 'no_memory_text', 'date mode intent'],
  ['secret_store', 'out_of_scope', 'secret_material', 'id source_id rule ciphertext nonce tag key_id key_host value_mac status'],
  ['secret_store_occurrence', 'out_of_scope', 'no_memory_text', 'entry_id source_id slug field origin commit_sha path pre_field_sha256 created_by'],
  ['session_context_state', 'out_of_scope', 'probed_reported', 'source_id client_id session_id standing_entities surfaced_slugs checkpoint_manifest', 'checkpoint_manifest standing_entities'],
  ['shared_skill_delivery_batches', 'out_of_scope', 'no_memory_text', 'view_token authority_digest revisions evidence'],
  ['shared_skill_heads', 'out_of_scope', 'no_memory_text', 'source_id pack_id name metadata policy_epoch'],
  ['shared_skill_members', 'out_of_scope', 'no_memory_text', 'principal_kind principal_id adapter follow_policy desired_view acknowledged_view'],
  ['shared_skill_packs', 'out_of_scope', 'no_memory_text', 'source_id pack_id manifest manifest_hash'],
  ['shared_skill_policies', 'out_of_scope', 'no_memory_text', 'source_id policy'],
  ['shared_skill_policy_audit', 'out_of_scope', 'no_memory_text', 'source_id principal_kind principal_id previous_epoch policy'],
  ['shared_skill_revision_leases', 'out_of_scope', 'no_memory_text', 'lease_kind source_id pack_id name principal_kind principal_id'],
  ['shared_skill_revisions', 'out_of_scope', 'probed_reported', 'source_id pack_id name metadata files policy_epoch', 'files metadata'],
  ['shared_skill_state', 'out_of_scope', 'secret_material', 'token_secret'],
  ['slug_aliases', 'out_of_scope', 'no_memory_text', 'source_id alias_slug canonical_slug notes'],
  ['slug_rename_history', 'out_of_scope', 'no_memory_text', 'source_id old_slug new_slug'],
  ['source_ingestion_receipts', 'out_of_scope', 'probed_reported', 'source_id approved_revision profile schema_fingerprint extractor_version phase outcome counts checkpoint_refs diagnostic policy_fingerprint', 'diagnostic'],
  ['sources', 'out_of_scope', 'no_memory_text', 'id name local_path last_commit config contextual_retrieval_mode chunker_version upstream_commit'],
  ['subagent_messages', 'out_of_scope', 'probed_reported', 'role content_blocks provider_id model', 'content_blocks'],
  ['subagent_rate_leases', 'out_of_scope', 'no_memory_text', 'key'],
  ['subagent_tool_executions', 'out_of_scope', 'probed_reported', 'tool_use_id tool_name input status output error provider_id', 'input output'],
  ['sync_notifier_leases', 'out_of_scope', 'no_memory_text', 'host_id owner_id resident_kind'],
  ['sync_notifier_sources', 'out_of_scope', 'probed_reported', 'source_id source_incarnation syncer_host_id state reason last_error_code last_error trace_path observed_head detection_mode owner_host_id owner_kind', 'last_error'],
  ['sync_wanted_markers', 'out_of_scope', 'no_memory_text', 'source_id intent source_incarnation wanted_head requested_by'],
  ['tags', 'out_of_scope', 'no_memory_text', 'tag tag_source'],
  ['take_domain_assignments', 'out_of_scope', 'no_memory_text', 'domain pack source'],
  ['take_horizons', 'out_of_scope', 'text_free_ledger', 'claim_sha256 basis'],
  ['take_grade_cache', 'out_of_scope', 'probed_reported', 'prompt_version judge_model_id evidence_signature wave_version verdict', 'verdict'],
  ['take_nudge_log', 'out_of_scope', 'no_memory_text', 'source_id nudge_pattern channel wave_version'],
  ['take_proposals', 'swept', 'take_proposals', 'source_id page_slug content_hash prompt_version wave_version proposal_run_id status claim_text kind holder domain dedup_against_fence_rows model_id acted_by'],
  ['take_purges', 'out_of_scope', 'text_free_ledger', 'source_id subject claim_hash'],
  ['takes', 'swept', 'take', 'claim kind holder since_date until_date source resolved_unit resolved_source resolved_by embedding resolved_quality embedding_model embedded_text_hash write_principal_kind write_principal_id last_write_principal_kind last_write_principal_id trust_tier write_origin'],
  ['think_ab_results', 'out_of_scope', 'probed_reported', 'source_id wave_version question baseline_answer with_calibration_answer preferred model_id notes', 'question baseline_answer with_calibration_answer'],
  ['timeline_entries', 'out_of_scope', 'probed_reported', 'source summary detail write_principal_kind write_principal_id last_write_principal_kind last_write_principal_id trust_tier write_origin', 'summary detail'],
  ['trust_allow_rules', 'out_of_scope', 'no_memory_text', 'source_id uri_prefix reason_family created_by removed_by reason'],
  ['trust_proposals', 'swept', 'review_rows', 'action source_id target_table related_table before_state after_state proposer proposer_principal_kind proposer_principal_id status decided_principal_kind decided_principal_id'],
  ['wake_cron_runs', 'out_of_scope', 'no_memory_text', 'name status'],
  ['wake_crons', 'out_of_scope', 'no_memory_text', 'name'],
  ['wake_forgets', 'out_of_scope', 'no_memory_text', 'wake_user state last_error'],
  ['wake_subscriptions', 'out_of_scope', 'no_memory_text', 'event target target_ref principal_kind principal_id member_id wake_user ws_subscription_id state delivered_marker last_error'],
  ['wake_terms_acceptances', 'out_of_scope', 'no_memory_text', 'principal_key terms_version'],
  ['wanted_links', 'out_of_scope', 'probed_reported', 'source_id producer ref_kind target_source_id target_ref link_type context', 'context'],
  ['write_gate_hold_rechecks', 'out_of_scope', 'text_free_ledger', 'source_id observed_version'],
  ['write_gate_holds', 'swept', 'review_rows', 'kind source_id slug page_id page_candidates fingerprint payload write_origin tier reason_families reasons request_id status decided_by',
    // The ids carry no text: the probe reads the columns it read before the hold followed the page id.
    'kind source_id slug fingerprint payload write_origin tier reason_families reasons request_id status decided_by'],
  ['write_gate_receipts', 'out_of_scope', 'text_free_ledger', 'target_table target_id source_id content_hash tier verdict reason_families reasons request_id'],
];

export const DELETION_INVENTORY: readonly InventoryEntry[] = ROWS.map(([table, cls, reason, columns, probe]) => ({
  table, class: cls, reason, columns: columns.split(' '), ...(probe ? { probe: probe.split(' ') } : {}),
}));

export const DELETION_INVENTORY_BY_TABLE: ReadonlyMap<string, InventoryEntry> = new Map(DELETION_INVENTORY.map(e => [e.table, e]));

/** Rows reached through derivation_inputs are hidden in their own table and marked needs_rederive. */
export const DERIVED_ARTIFACTS_ENTRY: InventoryEntry = {
  table: 'derived_artifacts', class: 'retained_inactive', reason: 'needs_rederive', columns: [],
};

/** Stores outside the database. `swept` ones purge checks and cleans; `out_of_reach` ones it can only name. */
export interface OnDiskStore { store: string; status: 'swept' | 'out_of_reach'; detail: string }
export const ON_DISK_STORES: readonly OnDiskStore[] = [
  { store: 'canonical_markdown', status: 'swept', detail: 'The page file is rewritten without the row by the post-commit mirror effect (managed sources) and committed as "gbrain: purge fact <hash8>".' },
  { store: 'fence_tmp_evidence', status: 'swept', detail: 'A quarantined <page file>.tmp left by a failed fence write is deleted when it carries the claim.' },
  { store: 'facts_write_failures_log', status: 'out_of_reach', detail: '~/.gbrain/facts.write_failures.jsonl keeps fence-write warnings; purge reports whether it mentions the claim and never rewrites it.' },
  { store: 'exports', status: 'out_of_reach', detail: 'Markdown exports and compiled context files written before the purge keep their copy.' },
];

/** Residuals no purge can reach. Listed first in every receipt. */
export const OUT_OF_REACH_RESIDUALS: ReadonlyArray<{ store: string; detail: string }> = [
  { store: 'git_history', detail: 'Earlier commits in the brain repository (and every clone and remote) still contain the row; purge lists them and never rewrites history.' },
  { store: 'other_clones', detail: 'Other checkouts, pulled copies and pushed remotes of the brain repository are outside this host.' },
  { store: 'backups', detail: 'A backup taken before the purge restores the content and an older purge ledger.' },
  { store: 'provider_copies', detail: 'Embedding, decision and chat providers that received the text keep whatever their retention keeps.' },
  { store: 'database_physical', detail: 'Deleted rows stay in table pages, indexes and the write-ahead log until vacuum and WAL recycling; replicas and point-in-time recovery windows keep them longer.' },
];

/**
 * The Rust engine's store keeps keyspaces, not tables (rust/docs/store/keyspaces.md). One entry per keyspace of
 * the store's catalog (`gbrain_store::keyspaces::KEYSPACES`), and one per record kind for the tags whose next byte
 * names one (`A` takes, `R` keyword, `a` telemetry). `tables` names the SQL tables above whose rows, or an index
 * over them, the keyspace keeps; the keyspace shares their class. An entry with no table says why in `none`, and
 * is out of scope with that reason. `test/deletion-inventory.test.ts` fails when the catalog gains a tag or kind
 * this list does not name, or when an entry names a table the inventory above does not list.
 */
export interface RustStoreEntry {
  /** The tag byte, as its one ASCII character. */
  tag: string;
  /** The record kind byte after the tag, for `A`, `R` and `a`. */
  kind?: number;
  /** The catalog's record name for a kind, or the family for a tag. */
  name: string;
  tables: readonly string[];
  /** True when the keyspace only indexes rows another keyspace keeps. */
  index?: true;
  /** For an entry with no table: the out-of-scope reason and what the keyspace holds. */
  none?: { reason: OutOfScopeReason; detail: string };
}

type RustRow = [tag: string, kind: number | null, name: string, tables: string, index?: 'index', none?: [OutOfScopeReason, string]];
const RUST_ROWS: readonly RustRow[] = [
  ['0', null, 'guest_sources', 'guest_sources'],
  ['1', null, 'reason_tombstones', 'reason_purge_tombstones'],
  ['3', null, 'secret_store', 'secret_store secret_store_occurrence'],
  ['A', 0x01, 'take', 'takes'],
  ['A', 0x02, 'take_by_row', 'takes', 'index'],
  ['A', 0x03, 'take_evidence', '', undefined, ['no_memory_text', 'synthesis_evidence rows: page ids, take row numbers and a citation index; the SQL table has no text-bearing column, so it has no row above']],
  ['A', 0x04, 'take_cited', '', 'index', ['no_memory_text', 'the reverse index of take_evidence (synthesis_evidence): ids only']],
  ['A', 0x05, 'take_grade', 'take_grade_cache'],
  ['A', 0x06, 'take_horizon', 'take_horizons'],
  ['A', 0x07, 'take_nudge', 'take_nudge_log'],
  ['A', 0x08, 'take_proposal', 'take_proposals'],
  ['A', 0x09, 'take_proposal_idempotency', 'take_proposals', 'index'],
  ['A', 0x0A, 'extract_rollup_day', 'extract_rollup_7d'],
  ['B', null, 'embeddings', 'content_chunks takes pages page_embedding_budget'],
  ['C', null, 'core', 'config'],
  ['D', null, 'core', 'timeline_entries', 'index'],
  ['E', null, 'core', 'timeline_entries'],
  ['F', null, 'facts', 'facts open_loops fact_relink_attempts page_purges page_facts_reconcile derived_generations derived_generation_items fact_purges'],
  ['G', null, 'core', 'timeline_entries', 'index'],
  ['H', null, 'code_edges', 'code_edges_chunk code_edges_symbol'],
  ['I', null, 'core', 'pages', 'index'],
  ['J', null, 'core', 'persistence_requests'],
  ['K', null, 'core', 'content_chunks'],
  ['L', null, 'core', 'links'],
  ['M', null, 'core', 'owner_only_marks pages'],
  ['N', null, 'ontology', '', undefined, ['no_memory_text', 'no record is written under N: ontology dimension rows are facts rows under F']],
  ['O', null, 'core', 'links', 'index'],
  ['P', null, 'core', 'pages'],
  ['Q', null, 'contradictions', 'eval_contradictions_runs eval_contradictions_cache'],
  ['R', 0x00, 'keyword_index_state', '', undefined, ['no_memory_text', 'the keyword index build state: counters and generations, rebuilt from pages and chunks']],
  ['R', 0x01, 'keyword_chunk_posting', 'content_chunks', 'index'],
  ['R', 0x02, 'keyword_page_posting', 'pages', 'index'],
  ['R', 0x03, 'keyword_title_trigram', 'pages', 'index'],
  ['R', 0x04, 'keyword_slug_basename', 'pages', 'index'],
  ['R', 0x05, 'keyword_chunk_forward', 'content_chunks', 'index'],
  ['R', 0x06, 'keyword_page_forward', 'pages', 'index'],
  ['R', 0x07, 'keyword_chunk_pending', 'content_chunks', 'index'],
  ['R', 0x08, 'keyword_page_pending', 'pages', 'index'],
  ['R', 0x09, 'keyword_pending_count', '', undefined, ['no_memory_text', 'how many pending keyword records exist: one counter, no text']],
  ['R', 0x0A, 'keyword_prefold_cursor', 'pages content_chunks', 'index'],
  ['S', null, 'core', 'sources'],
  ['T', null, 'core', 'content_chunks', 'index'],
  ['U', null, 'core', 'links', 'index'],
  ['V', null, 'core', 'page_versions'],
  ['W', null, 'core', 'persistence_local_writers'],
  ['X', null, 'vectors', '', undefined, ['no_memory_text', 'no record is written under X: the vectors family reads the embeddings under B']],
  ['Y', null, 'dream', 'dream_verdicts'],
  ['Z', null, 'eval_capture', 'eval_candidates eval_capture_failures decide_state decide_spend decision_receipts decide_calibrations calibration_profiles decide_proposals decide_review_proposals decide_review_queue decide_sweep_deferred'],
  ['a', 0x01, 'search_telemetry', 'search_telemetry'],
  ['a', 0x02, 'mcp_request_log', 'mcp_request_log'],
  ['a', 0x03, 'mcp_request_log_rollup', 'mcp_request_log_rollup'],
  ['a', 0x04, 'retrieval_events', 'retrieval_events'],
  ['a', 0x05, 'retrieval_event_pages', 'retrieval_event_pages'],
  ['a', 0x06, 'retrieval_event_links', 'retrieval_event_links'],
  ['a', 0x07, 'retrieval_feedback', 'retrieval_feedback'],
  ['a', 0x08, 'retrieval_weights', 'retrieval_weights'],
  ['a', 0x09, 'budget_ledger', 'budget_ledger'],
  ['a', 0x0A, 'budget_reservations', 'budget_reservations'],
  ['a', 0x0B, 'chat_usage_log', 'chat_usage_log'],
  ['b', null, 'page_body', 'page_segment_texts page_body_manifest page_body_stagings page_segment_derivations pages page_body_staging_texts'],
  ['c', null, 'chunk_queries', '', undefined, ['no_memory_text', 'no record is written under c: the chunk_queries family reads K, T and b']],
  ['d', null, 'persistence', 'persistence_counters op_checkpoints persistence_topology_changes page_projection_jobs persistence_effects op_checkpoint_paths'],
  ['e', null, 'extraction', 'pages'],
  ['f', null, 'jobs', 'dream_synthesis_completions'],
  ['g', null, 'code_edges', 'code_traversal_cache'],
  ['h', null, 'generations', 'derived_generations derived_generation_items derived_generation_attempts derived_generation_valve derived_generation_activations'],
  ['i', null, 'entity_identities', 'entity_identities'],
  ['j', null, 'core', 'persistence_requests', 'index'],
  ['k', null, 'aliases', 'slug_aliases page_aliases pages slug_rename_history'],
  ['l', null, 'core', 'links', 'index'],
  ['m', null, 'jobs', 'minion_jobs minion_inbox gbrain_cycle_locks minion_attachments wake_subscriptions wake_forgets wake_terms_acceptances wake_crons wake_cron_runs subagent_messages subagent_tool_executions mcp_spend_reservations minion_lease_pressure_log mcp_spend_log oauth_clients access_tokens'],
  ['n', null, 'stats', 'ingest_log'],
  ['o', null, 'core', 'pages', 'index'],
  ['p', null, 'page_ops', '', undefined, ['no_memory_text', 'page_retrievals rows: a page id and the time it was last retrieved; the SQL table has no text-bearing column, so it has no row above']],
  ['q', null, 'link_queries', 'link_relationships link_transitions wanted_links'],
  ['r', null, 'raw_files', 'raw_data files'],
  ['s', null, 'salience', 'pages'],
  ['t', null, 'trust', 'fact_withdrawals write_gate_receipts write_gate_holds trust_proposals'],
  ['u', null, 'timeline_queries', 'timeline_entries', 'index'],
  ['v', null, 'relations', '', undefined, ['no_memory_text', 'the relation catalog: no record is built under v yet']],
  ['w', null, 'transactions', '', undefined, ['no_memory_text', 'the lock queue: held in memory, no record is written under w']],
  ['x', null, 'access_members', 'access_members access_groups access_group_members access_member_links'],
  ['y', null, 'session_state', 'session_context_state'],
  ['z', null, 'access_rules', 'access_policy_state access_rules access_pending_coverage access_policy_revisions pages access_policy_migrations'],
  ['~', null, 'family_escape', '', undefined, ['no_memory_text', 'the family escape: it only starts a two-byte family tag, and no record is written under ~ alone']],
];

export const RUST_STORE_INVENTORY: readonly RustStoreEntry[] = RUST_ROWS.map(([tag, kind, name, tables, index, none]) => ({
  tag, ...(kind === null ? {} : { kind }), name, tables: tables ? tables.split(' ') : [],
  ...(index ? { index: true as const } : {}), ...(none ? { none: { reason: none[0], detail: none[1] } } : {}),
}));
