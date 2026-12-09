export const STORE_ABSENT_PROBE_TABLES: ReadonlySet<string> = new Set([
  'conversation_parser_llm_cache',
  'eval_takes_quality_runs', 'memory_proposals', 'migration_impact_log', 'persistence_graduation',
  'source_ingestion_receipts', 'think_ab_results',
  // The store keeps no raw upload parts.
  'page_body_staging_parts',
  // The store keeps no learning ledger (master's v334 learning_items; the nightly learning pass is TypeScript-only).
  'learning_items',
  // The store keeps no provider batch items and no people candidate labels or promotion receipts (master's v346 and v347
  // tables, written only through raw SQL, which the Rust engine refuses); relationExists refuses these probes too.
  'model_batch_items', 'people_candidate_labels', 'people_promotion_receipts',
]);

export const RECEIPT_ABSENT_SLUG_STORES: ReadonlySet<string> = new Set([
  'core_edit_notices',
]);
