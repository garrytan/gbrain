import { throwIfRequestAborted } from '../../request-signal.ts';
import type { ChatUsageAggregateRow, ChatUsageWindow } from '../../engine-sql/chat-usage.ts';
import type { McpRequestLogRow } from '../../engine-sql/telemetry.ts';
import type { McpLifetimeUsageRow } from '../../engine-sql/telemetry.ts';
type StoreRow = Record<string,unknown>;
const toDate = (value:unknown):Date|null => value == null ? null : new Date(String(value));
import type { SearchTelemetryBucket, SearchTelemetryRow } from '../../engine-sql/telemetry.ts';

import { storeCall, type StoreMember } from './common.ts';
export const recordSearchTelemetry: StoreMember<[bucket: SearchTelemetryBucket], void> = async (brain, bucket) => {
  await storeCall({ member: 'recordSearchTelemetry' }, () => brain.recordSearchTelemetry(bucket));
};

export const readSearchStats: StoreMember<[cutoffDate: string], SearchTelemetryRow[]> = (brain, cutoffDate) =>
  storeCall({ member: 'readSearchStats' }, () => brain.readSearchStats(cutoffDate ?? null));

export const readMcpLifetimeUsage: StoreMember<[tokenNames: readonly string[]], McpLifetimeUsageRow[]> = async (brain, tokenNames) => {
  const rows: StoreRow[] = await storeCall({ member: 'readMcpLifetimeUsage' },
    () => brain.readMcpLifetimeUsage(tokenNames === null || tokenNames === undefined ? null : [...tokenNames]));
  return rows.map((r) => ({ token_name: String(r.token_name), requests: Number(r.requests), last_used_at: toDate(r.last_used_at) }));
};

export const logMcpRequest: StoreMember<[row: McpRequestLogRow], void> = async (brain, row) => {
  const created = row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at ?? null;
  await storeCall({ member: 'logMcpRequest' }, () => brain.logMcpRequest({ ...row, created_at: created }));
};

import type { ChatUsageLogRow } from '../../engine-sql/chat-usage.ts';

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
