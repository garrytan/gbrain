
// ---- the 7-day extract rollup, from the store's day rows (extract_bookkeeping.rs list_extract_rollup_days) -----------

/** A stored `extract_rollup_7d` day row as the store returns it. */
interface RollupDayRow {
  kind: string; source_id: string; day: string; cost_usd: number; halt_count: number; eval_fail_count: number; eval_pass_count: number;
  round_completed_count: number; expected_limit_count: number; rollup_write_failures: number; halt_reasons: Record<string, unknown>;
  updated_at_us: number;
}

export {};
