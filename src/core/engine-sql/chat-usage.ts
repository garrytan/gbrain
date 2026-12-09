

/**
 * One `chat_usage_log` row. `created_at` defaults to the database clock; the sink never sets it (parity fixtures age a
 * row with it).
 */
export interface ChatUsageLogRow {
  model: string;
  provider: string | null;
  phase: string | null;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  cost_usd: number | null;
  created_at?: Date | string | null;
}

const LOG_CHAT_USAGE_SQL = `INSERT INTO chat_usage_log
         (model, provider, phase, input_tokens, output_tokens,
          cache_read_tokens, cache_write_tokens, cost_usd, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, COALESCE($9::timestamptz, now()))`;

/** Appends one row to the chat usage ledger (the engine chat usage sink). */
export async function logChatUsage(exec: { executeRaw(sql: string, params?: unknown[]): Promise<unknown[]> }, r: ChatUsageLogRow): Promise<void> {
  await exec.executeRaw(LOG_CHAT_USAGE_SQL, [
    r.model, r.provider, r.phase, r.input_tokens, r.output_tokens, r.cache_read_tokens, r.cache_write_tokens, r.cost_usd,
    r.created_at ?? null,
  ]);
}
