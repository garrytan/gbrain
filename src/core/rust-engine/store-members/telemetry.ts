import { throwIfRequestAborted } from '../../request-signal.ts';
import type { ChatUsageAggregateRow, ChatUsageLogRow, ChatUsageWindow } from '../../engine-sql/chat-usage.ts';
import { storeCall, type StoreMember } from './common.ts';

/** Appends one chat usage ledger row; `created_at` crosses as ISO text (a Date) or the caller's text, null for now. */
export const logChatUsage: StoreMember<[row: ChatUsageLogRow], void> = async (brain, row) => {
  const created = row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at ?? null;
  await storeCall({ member: 'logChatUsage' }, () => brain.logChatUsage({ ...row, created_at: created }));
};

export const readChatUsage: StoreMember<[days: number], ChatUsageWindow> = async (brain, days) => {
  throwIfRequestAborted();
  const out: { rows: Array<Record<string, unknown>>; logged_since: string | null } =
    await storeCall({ member: 'readChatUsage' }, () => brain.readChatUsage(days ?? null));
  const rows: ChatUsageAggregateRow[] = out.rows.map((row) => ({
    model: String(row.model), phase: row.phase === null || row.phase === undefined ? null : String(row.phase),
    calls: Number(row.calls), input_tokens: Number(row.input_tokens), output_tokens: Number(row.output_tokens),
    cache_read_tokens: Number(row.cache_read_tokens), cache_write_tokens: Number(row.cache_write_tokens),
    cost_usd: row.cost_usd === null || row.cost_usd === undefined ? null : Number(row.cost_usd), unpriced_calls: Number(row.unpriced_calls),
  }));
  return { rows, logged_since: out.logged_since ?? null };
};
