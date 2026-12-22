/**
 * What an import into the Rust engine does with every table of the Postgres schema. Deny by default: a table a migration
 * adds must get a row here before the source reader (pg17-source-reader.ts) opens a brain, and test/pg17-manifest.test.ts
 * fails until it has one. Which engine has a table, its row filter and why it exists come from GRADUATION_INVENTORY.
 *
 * - authoritative, copied: state nothing else can recreate.
 * - rebuildable, copied: derived rows that cost money to recreate (embeddings, model answers).
 * - rebuildable, skipped: derived rows and pending derivation work. That a target can recreate them is not shown yet.
 * - retired, skipped: locks, leases, planner and migration bookkeeping of the SQL engines.
 *
 * Everything the inventory carries between the SQL engines as user data or security state is copied here too. Some operational
 * tables it carries are skipped: an SQL engine takes over the other's watermarks, counters and locks, a different engine starts its own.
 */
import { GRADUATION_INVENTORY } from '../persistence/graduation-inventory.ts';

export type Disposition = 'authoritative' | 'rebuildable' | 'retired';
export interface ManifestEntry {
  table: string;
  disposition: Disposition;
  copied: boolean;
  engines: { pglite: boolean; postgres: boolean };
  /** SQL condition on the rows that are copied; the others belong to the source engine itself. */
  rowFilter?: string;
  /** Losing or changing a row of this table changes who may read or write. */
  security: boolean;
}

const AUTHORITATIVE = `
  access_group_members access_groups access_handovers access_member_links access_member_sources access_members access_pending_coverage
  access_policy_migrations access_policy_revisions access_policy_state access_read_log access_rules access_tokens action_intents belief_commit_marks
  belief_events belief_page_lifetimes belief_redactions belief_retier_manifest budget_ledger calibration_profiles chat_usage_log
  chronicle_judge_reservations chronicle_page_state code_edges_chunk code_edges_symbol config context_volunteer_events conversation_publication_clock core_edit_notices
  decide_calibrations decide_proposals decide_review_proposals decide_review_queue decide_spend decide_state decide_sweep_deferred decision_receipts
  derivation_inputs derived_generation_activations derived_generation_attempts derived_generation_items derived_generation_valve derived_generations
  dream_synthesis_completions drift_decisions entity_identities entity_identity_reviews episode_enrollments episode_evidence episode_replay_seals
  episode_source_cleanup_claims eval_candidates eval_capture_failures eval_contradictions_runs eval_takes_quality_runs fact_purges
  fact_relink_attempts fact_withdrawals facts files git_canonical_brain guest_marks guest_promotions guest_sources ingest_applied_captures ingest_log learning_items
  link_edge_proposals link_relationships link_transitions links loop_suppressions mcp_request_log mcp_request_log_rollup mcp_spend_log
  mcp_spend_reservations memory_proposals migration_impact_log minion_attachments minion_budget_log minion_inbox minion_jobs minion_lease_pressure_log
  minion_self_fix_log model_batch_attempts model_batch_items model_batch_source_grants model_batches needs_rederive oauth_clients oauth_grant_audit
  oauth_refresh_rotations oauth_tokens op_checkpoint_paths op_checkpoints open_loops owner_only_marks page_aliases page_body_manifest
  page_body_staging_parts page_body_staging_texts page_body_stagings page_derivation_spend page_embedding_budget page_extraction_state
  page_label_guards page_purges page_retrievals page_segment_derivation_purge_pages page_segment_derivation_purges page_segment_texts page_versions
  pages people_promotion_receipts persistence_brain persistence_effects persistence_host_bindings persistence_local_writers persistence_requests
  persistence_source_bindings persistence_topology_changes persistence_worktree_refreshes persistence_worktrees pinned_questions question_evidence
  raw_data reason_purge_tombstones retrieval_event_links retrieval_event_pages retrieval_events retrieval_feedback retrieval_weights search_telemetry
  secret_store secret_store_occurrence session_context_state shared_skill_delivery_batches shared_skill_heads shared_skill_members shared_skill_packs
  shared_skill_policies shared_skill_policy_audit shared_skill_revision_leases shared_skill_revisions shared_skill_state slug_aliases
  slug_rename_history source_ingestion_receipts sources subagent_messages subagent_tool_executions sync_wanted_markers synthesis_evidence tags
  take_domain_assignments take_horizons take_nudge_log take_proposals take_purges takes task_corrections tasks think_ab_results timeline_entries
  trust_allow_rules trust_proposals wake_cron_runs wake_crons wake_forgets wake_subscriptions wake_terms_acceptances wanted_links
  write_gate_hold_rechecks write_gate_holds write_gate_receipts`;

const REBUILDABLE_COPIED = `
  content_chunks conversation_parser_llm_cache dream_verdicts eval_contradictions_cache extract_atoms_page_state extract_atoms_transcript_state
  page_segment_derivations people_candidate_labels take_grade_cache`;

const REBUILDABLE_SKIPPED = `
  chunk_fts code_traversal_cache extract_rollup_7d mention_gazetteer_entries mention_index_status
  page_facts_reconcile page_generation_clock page_mention_state page_projection_jobs page_view_digests query_cache`;

const RETIRED = `
  budget_reservations engine_writer_coverage_gaps engine_writer_observations engine_writer_sessions file_migration_ledger gbrain_cycle_locks
  oauth_codes page_write_guards persistence_consumers persistence_counters persistence_graduation persistence_writer_protocols
  planner_stats_deltas planner_stats_state subagent_rate_leases sync_notifier_leases sync_notifier_sources trust_policy_state`;

/** Skipped tables whose rows still set a lower bound on the target: the reader records them once, at the end. */
export const FLOOR_TABLES = ['page_generation_clock', 'persistence_counters'] as const;

/** Sequences no column owns. Every other sequence is found through the copied table that owns it. */
export const UNOWNED_SEQUENCES = ['graph_generation_seq', 'page_body_occurrence_id_seq', 'page_generation_clock_seq'] as const;

const names = (block: string) => block.trim().split(/\s+/);
const inventory = new Map(GRADUATION_INVENTORY.entries.map(e => [e.relation, e]));

function entry(table: string, disposition: Disposition, copied: boolean): ManifestEntry {
  const row = inventory.get(table);
  return {
    table, disposition, copied,
    engines: { pglite: row?.engines.pglite ?? false, postgres: row?.engines.postgres ?? false },
    ...(row?.rowFilter ? { rowFilter: row.rowFilter } : {}),
    security: row?.lossKind === 'security',
  };
}

export const IMPORT_MANIFEST: readonly ManifestEntry[] = [
  ...names(AUTHORITATIVE).map(t => entry(t, 'authoritative', true)),
  ...names(REBUILDABLE_COPIED).map(t => entry(t, 'rebuildable', true)),
  ...names(REBUILDABLE_SKIPPED).map(t => entry(t, 'rebuildable', false)),
  ...names(RETIRED).map(t => entry(t, 'retired', false)),
].sort((a, b) => (a.table < b.table ? -1 : 1));

/** Why a table is left out, for the reports that name it. */
export const EXCLUDED_BECAUSE: Record<Exclude<Disposition, 'authoritative'>, string> = {
  rebuildable: 'derived rows and pending derivation work, which the target would have to recreate',
  retired: 'locks, leases, one-time codes and bookkeeping of the running PostgreSQL engine',
};

export interface ManifestCheck { unclassified: string[]; missing: string[] }

/** Compares the tables an engine really has with the manifest, in both directions. */
export function checkTables(live: readonly string[], engine: 'pglite' | 'postgres', manifest: readonly ManifestEntry[] = IMPORT_MANIFEST): ManifestCheck {
  const expected = new Set(manifest.filter(e => e.engines[engine]).map(e => e.table));
  const present = new Set(live);
  return { unclassified: live.filter(t => !expected.has(t)).sort(), missing: [...expected].filter(t => !present.has(t)).sort() };
}
