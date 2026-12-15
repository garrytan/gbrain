export const STORE_ABSENT_PROBE_TABLES: ReadonlySet<string> = new Set([
  'conversation_parser_llm_cache',
  'eval_takes_quality_runs', 'memory_proposals', 'migration_impact_log', 'persistence_graduation',
  'source_ingestion_receipts', 'think_ab_results',
  // The store keeps no raw upload parts.
  'page_body_staging_parts',
  // The store keeps no learning ledger (master's v334 learning_items; the nightly learning pass is TypeScript-only).
  'learning_items',
  // Provider batch items and people candidate labels are not stored natively.
  // Promotion receipts have their own 0x34 store and are not absent.
  'model_batch_items', 'people_candidate_labels',
  // Private Gnosis tables (v352) are Postgres/PGLite-only and not stored natively in Rust.
  'gnosis_actions', 'gnosis_annotations', 'gnosis_attempts', 'gnosis_generation_heads',
  'gnosis_grants', 'gnosis_history', 'gnosis_idea_policies', 'gnosis_previews',
  'gnosis_profiles', 'gnosis_scans', 'gnosis_source_readers', 'gnosis_span_readers', 'gnosis_work',
]);

export const RECEIPT_ABSENT_SLUG_STORES: ReadonlySet<string> = new Set([
  'core_edit_notices',
]);
