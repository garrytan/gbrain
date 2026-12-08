export const STORE_ABSENT_PROBE_TABLES: ReadonlySet<string> = new Set([
  'conversation_parser_llm_cache', 'drift_decisions',
  'eval_takes_quality_runs', 'link_edge_proposals', 'memory_proposals', 'migration_impact_log', 'persistence_graduation',
  'persistence_worktree_refreshes', 'session_context_state', 'shared_skill_revisions',
  'source_ingestion_receipts', 'sync_notifier_sources', 'take_grade_cache', 'think_ab_results',
  // The store keeps no raw upload parts and no retrieval event, feedback or weight record.
  'page_body_staging_parts', 'retrieval_event_links', 'retrieval_event_pages', 'retrieval_feedback',
  'retrieval_weights',
  // The store keeps no learning ledger (master's v334 learning_items; the nightly learning pass is TypeScript-only).
  'learning_items',
  // The store keeps no provider batch items and no people candidate labels or promotion receipts (master's v346 and v347
  // tables, written only through raw SQL, which the Rust engine refuses), so a purge's probe of one finds nothing.
  'model_batch_items', 'people_candidate_labels', 'people_promotion_receipts',
]);

export const RECEIPT_ABSENT_SLUG_STORES: ReadonlySet<string> = new Set([
  'core_edit_notices', 'retrieval_event_pages', 'retrieval_event_links', 'retrieval_feedback', 'retrieval_weights',
]);
