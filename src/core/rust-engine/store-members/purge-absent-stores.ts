const STORE_ABSENT_PROBE_TABLES: ReadonlySet<string> = new Set([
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
]);

const RECEIPT_ABSENT_SLUG_STORES: ReadonlySet<string> = new Set([
  'core_edit_notices',
]);

/**
 * The one list of relations the store holds no rows for. Every one is still a table of both SQL engines, so the purge replay
 * probe (`readPurgeReplaySchema`, regclass-names.ts) finds it as `to_regclass` does, while `relationExists`, which asks
 * whether the store holds the table, refuses it. Add a table here and both follow; test/rust-engine-live-relation-names.test.ts
 * pins the two answers for each name.
 */
export const UNSTORED_RELATIONS: ReadonlySet<string> = new Set([
  ...STORE_ABSENT_PROBE_TABLES, ...RECEIPT_ABSENT_SLUG_STORES, 'page_view_digests', 'drift_decisions', 'query_cache',
]);
