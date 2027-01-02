/**
 * What `gbrain engine copy` does with each table of a Postgres brain. Every table is in exactly one of these lists. A table that is in none stops the
 * copy, so nothing is left behind without a word (test/brain-copy.test.ts keeps the lists complete).
 */
import { DEFAULT_SHARED_PACK_ID } from '../shared-skills/setup-bundle.ts';

/** Rows of their own in the copy, or read into one. */
export const COPIED = [
  'pages', 'content_chunks', 'page_versions', 'links', 'timeline_entries', 'takes', 'facts', 'sources', 'access_members', 'access_member_sources',
  'access_groups', 'access_group_members', 'page_purges', 'fact_withdrawals', 'fact_purges', 'page_body_manifest', 'page_segment_texts',
] as const;

/**
 * Rows that belong to a page. The copy has no field for them, so it keeps each as it is, beside its page, for the brain's owner. `page` is what the
 * row's page is, in SQL over `t` and `p`; a row whose page is gone is kept beside its source, which `source` names.
 */
export const KEPT_WITH_PAGE: Readonly<Record<string, { page: string; source: string }>> = {
  tags: { page: 'p.id = t.page_id', source: 'NULL' },
  raw_data: { page: 'p.id = t.page_id', source: 'NULL' },
  wanted_links: { page: 'p.id = t.origin_page_id', source: 't.source_id' },
  link_transitions: { page: 'p.id = t.from_page_id', source: 't.source_id' },
  link_relationships: { page: 'p.id = t.from_page_id', source: 't.source_id' },
  synthesis_evidence: { page: 'p.id = t.synthesis_page_id', source: 'NULL' },
  entity_identities: { page: 'p.id = t.page_id', source: 't.source_id' },
  page_label_guards: { page: 'p.id = t.page_id', source: 'NULL' },
  core_edit_notices: { page: 'p.id = t.page_id', source: 't.source_id' },
  page_aliases: { page: '(p.source_id, p.slug) = (t.source_id, t.slug)', source: 't.source_id' },
  slug_aliases: { page: '(p.source_id, p.slug) = (t.source_id, t.canonical_slug)', source: 't.source_id' },
  slug_rename_history: { page: '(p.source_id, p.slug) = (t.source_id, t.new_slug)', source: 't.source_id' },
};
/** What an entry, a take, a fact or a page was made from, and whether it has to be made again. Kept beside the row it is about. */
export const KEPT_WITH_ROW = ['derivation_inputs', 'needs_rederive', 'owner_only_marks'] as const;

/** The copy can't hold these. It stops at the first row, unless its owner names the kind in `--leave-out`. */
export const LEFT_OUT: Readonly<Record<string, { what: string; tables: readonly string[] }>> = {
  connections: { what: 'keys and sign-ins of apps and people', tables: ['access_tokens', 'access_member_links', 'oauth_clients', 'oauth_codes', 'oauth_tokens', 'oauth_refresh_rotations', 'oauth_grant_audit'] },
  secrets: { what: 'stored secrets', tables: ['secret_store', 'secret_store_occurrence'] },
  attachments: { what: 'attached files and libraries', tables: ['files', 'libraries', 'library_grants'] },
  tasks: { what: 'tasks and open loops', tables: ['tasks', 'task_corrections', 'open_loops', 'loop_suppressions', 'action_intents'] },
  beliefs: { what: 'the history of what was believed when', tables: ['belief_events', 'belief_redactions', 'belief_page_lifetimes', 'belief_commit_marks', 'belief_retier_manifest', 'drift_decisions', 'learning_items'] },
  skills: { what: 'shared skills, with those that gbrain itself put into the brain', tables: ['shared_skill_heads', 'shared_skill_members', 'shared_skill_packs', 'shared_skill_policies', 'shared_skill_policy_audit', 'shared_skill_revisions'] },
  guests: { what: 'guests and their notes', tables: ['guest_sources', 'guest_marks', 'guest_promotions'] },
  proposals: { what: 'proposals and held saves that wait for a decision', tables: ['decide_proposals', 'decide_review_proposals', 'decide_calibrations', 'decision_receipts', 'write_gate_holds', 'write_gate_hold_rechecks', 'write_gate_receipts', 'memory_proposals', 'link_edge_proposals', 'take_proposals', 'trust_proposals'] },
  questions: { what: 'pinned questions', tables: ['pinned_questions', 'question_evidence'] },
  people: { what: 'decisions about who is the same person', tables: ['entity_identity_reviews', 'people_promotion_receipts'] },
  calibration: { what: 'how good predictions were, and ratings of answers', tables: ['calibration_profiles', 'take_domain_assignments', 'take_grade_cache', 'take_horizons', 'retrieval_feedback', 'retrieval_weights'] },
  wakes: { what: 'wake-ups for agents', tables: ['wake_crons', 'wake_subscriptions', 'wake_terms_acceptances', 'wake_forgets'] },
  'trust-rules': { what: 'rules about whom to trust', tables: ['trust_allow_rules'] },
  'kept-pages': { what: 'pages kept from deletion', tables: ['kept_pages', 'kept_page_rows'] },
  'purged-takes': { what: 'notes that keep purged takes and purged history from coming back', tables: ['take_purges', 'reason_purge_tombstones'] },
  episodes: { what: 'engineering episodes', tables: ['episode_enrollments', 'episode_evidence', 'episode_replay_seals'] },
};
/** What of these comes in while a brain is copied to move it stops the move, though anything else that is left out may: they say what must not come back, or must not go. */
export const STOP_A_MOVE: ReadonlySet<string> = new Set(['take_purges', 'reason_purge_tombstones', 'belief_redactions', 'kept_pages', 'kept_page_rows']);
/** When a kind holds only what gbrain itself put into the brain and nobody has used. Then nobody has to name it. */
export const ONLY_OURS: Readonly<Record<string, string>> = {
  skills: `NOT EXISTS (SELECT 1 FROM shared_skill_members) AND NOT EXISTS (SELECT 1 FROM shared_skill_packs WHERE pack_id <> '${DEFAULT_SHARED_PACK_ID}')
    AND NOT EXISTS (SELECT 1 FROM shared_skill_revisions WHERE pack_id <> '${DEFAULT_SHARED_PACK_ID}')
    AND (SELECT count(*) FROM shared_skill_revisions) = (SELECT count(*) FROM shared_skill_heads WHERE NOT deleted) AND (SELECT count(*) FROM shared_skill_policy_audit) < 2`,
  episodes: `NOT EXISTS (SELECT 1 FROM episode_evidence) AND NOT EXISTS (SELECT 1 FROM episode_replay_seals)
    AND NOT EXISTS (SELECT 1 FROM episode_enrollments WHERE state->>'personal_default' IS DISTINCT FROM 'true')`,
};
/** That one of the owner's keys reads only some of the sources. The Rust engine has no such list, so he has to name this. */
export const SOURCE_LIMITS = 'source-limits';
/** Kinds without a list of tables: columns, tables that no gbrain made, and what a key may read. */
export const LEFT_OUT_COLUMNS = {
  [SOURCE_LIMITS]: 'which sources each of the owner\'s keys reads',
  'other-tables': 'tables that gbrain didn\'t make',
  'image-embeddings': 'embeddings of images',
  'other-embeddings': 'embeddings of another model or length than search uses',
} as const;

/** A copy without these would show somebody what is closed to them, so there is no leaving them out. */
export const REFUSED: Readonly<Record<string, string>> = {
  access_rules: 'folders that only some people may read',
  access_pending_coverage: 'folders that are being closed right now',
  access_handovers: 'an unfinished handover from one member to another',
};

/** Logs, jobs, caches and the state of the database's own machinery. The copy names them with their counts and doesn't bring them. */
export const NOT_NEEDED = [
  'access_policy_migrations', 'access_policy_revisions', 'access_policy_state', 'access_read_log', 'budget_ledger', 'budget_reservations', 'chat_usage_log',
  'chronicle_judge_reservations', 'chronicle_page_state', 'chunk_fts', 'code_edges_chunk', 'code_edges_symbol', 'code_traversal_cache', 'config', 'context_volunteer_events',
  'conversation_parser_llm_cache', 'conversation_publication_clock', 'decide_review_queue', 'decide_spend', 'decide_state', 'decide_sweep_deferred',
  'derived_generation_activations', 'derived_generation_attempts', 'derived_generation_items', 'derived_generation_valve', 'derived_generations', 'dream_synthesis_completions',
  'dream_verdicts', 'engine_shadow_capture_gaps', 'engine_shadow_capture_state', 'engine_shadow_row_images', 'engine_writer_coverage_gaps', 'engine_writer_observations', 'engine_writer_sessions', 'episode_source_cleanup_claims', 'eval_candidates',
  'eval_capture_failures', 'eval_contradictions_cache', 'eval_contradictions_runs', 'eval_takes_quality_runs', 'extract_atoms_page_state', 'extract_atoms_transcript_state',
  'extract_rollup_7d', 'fact_relink_attempts', 'file_migration_ledger', 'gbrain_cycle_locks', 'git_canonical_brain', 'ingest_applied_captures', 'ingest_log', 'library_session_taint',
  'mcp_request_log', 'mcp_request_log_rollup', 'mcp_spend_log', 'mcp_spend_reservations', 'mention_gazetteer_entries', 'mention_index_status', 'migration_impact_log',
  'minion_attachments', 'minion_budget_log', 'minion_inbox', 'minion_jobs', 'minion_lease_pressure_log', 'minion_self_fix_log', 'model_batch_attempts', 'model_batch_items',
  'model_batch_source_grants', 'model_batches', 'op_checkpoint_paths', 'op_checkpoints', 'page_body_staging_parts', 'page_body_staging_texts',
  'page_body_stagings', 'page_derivation_spend', 'page_embedding_budget', 'page_extraction_state', 'page_facts_reconcile', 'page_generation_clock', 'page_mention_state',
  'page_projection_jobs', 'page_retrievals', 'page_segment_derivation_purge_pages', 'page_segment_derivation_purges', 'page_segment_derivations', 'page_view_digests',
  'page_write_guards', 'people_candidate_labels', 'persistence_brain', 'persistence_consumers', 'persistence_counters', 'persistence_effects', 'persistence_graduation',
  'persistence_host_bindings', 'persistence_local_writers', 'persistence_requests', 'persistence_source_bindings', 'persistence_topology_changes', 'persistence_worktree_refreshes',
  'persistence_worktrees', 'persistence_writer_protocols', 'planner_stats_deltas', 'planner_stats_state', 'query_cache', 'retrieval_event_links', 'retrieval_event_pages', 'retrieval_events', 'search_telemetry',
  'session_context_state', 'shared_skill_delivery_batches', 'shared_skill_revision_leases', 'shared_skill_state', 'source_ingestion_receipts', 'subagent_messages',
  'subagent_rate_leases', 'subagent_tool_executions', 'sync_notifier_leases', 'sync_notifier_sources', 'sync_wanted_markers', 'take_nudge_log', 'think_ab_results',
  'trust_policy_state', 'wake_cron_runs',
] as const;

export type Fate = 'copied' | 'kept' | 'refused' | 'not_needed' | { leave_out: string };

export const FATES: ReadonlyMap<string, Fate> = new Map<string, Fate>([
  ...COPIED.map(t => [t, 'copied'] as const),
  ...[...Object.keys(KEPT_WITH_PAGE), ...KEPT_WITH_ROW].map(t => [t, 'kept'] as const),
  ...Object.entries(LEFT_OUT).flatMap(([kind, { tables }]) => tables.map(t => [t, { leave_out: kind }] as const)),
  ...Object.keys(REFUSED).map(t => [t, 'refused'] as const),
  ...NOT_NEEDED.map(t => [t, 'not_needed'] as const),
]);
