/**
 * Independent second harness ingestor: Local Claude Code native JSONL
 * session transcripts (~/.claude/projects/<project>/<session>.jsonl) and OTel log exports
 * (OTLP resourceLogs JSON or flat NDJSON claude_code.api_request /
 * claude_code.tool_result events).
 *
 * Design guarantees:
 *   1. Collapses streaming assistant chunks sharing (sessionId, message.id |
 *      requestId) so partial chunks are never double-counted.
 *   2. Deterministic shared event_id ("cc:req:<requestId>") and run_key
 *      ("claude_code:<sessionId>") so JSONL + OTel observers watching the same
 *      requests deduplicate cleanly with 0 double-counted tokens or USD.
 *   3. Stores zero prompt text, assistant text, or tool arguments/outputs.
 *   4. Includes closed-window reconciliation against source-of-truth totals.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { roundUsd } from './pricing.ts';
import { ingestRecordsIntoDb, withUsageLedger } from './store.ts';
import {
  USAGE_CONTRACT_VERSION,
  USAGE_PRICING_VERSION,
  UsageLedgerError,
  type AgentRunRecord,
  type ToolEventRecord,
  type UsageEventRecord,
  type UsageLedgerPathOptions,
  type UsageLedgerRecord,
} from './types.ts';

export type ClaudeCodeImportFormat = 'auto' | 'jsonl' | 'otel';

export interface ImportClaudeCodeOptions extends UsageLedgerPathOptions {
  format?: ClaudeCodeImportFormat;
  sinceMs?: number;
  untilMs?: number;
  nowMs?: number;
}

export interface ImportClaudeCodeResponse {
  ok: true;
  contract_version: typeof USAGE_CONTRACT_VERSION;
  pricing_version: string;
  import: {
    source_path: string;
    files_scanned: number;
    usage_events: { inserted: number; deduplicated: number };
    tool_events: { inserted: number; deduplicated: number };
    agent_runs: { upserted: number };
    inserted: number;
    deduplicated: number;
  };
}

function parseTimestampMs(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return raw > 1e15 ? Math.floor(raw / 1_000_000) : Math.trunc(raw);
  }
  if (typeof raw === 'string' && raw.trim()) {
    const trimmed = raw.trim();
    if (/^\d+$/.test(trimmed)) {
      const n = Number(trimmed);
      if (Number.isFinite(n)) return n > 1e15 ? Math.floor(n / 1_000_000) : Math.trunc(n);
    }
    const parsed = Date.parse(trimmed);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function nonNegInt(raw: unknown): number {
  const n = typeof raw === 'number' ? raw : Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.trunc(n) : 0;
}

function inferProviderForModel(model: string): string {
  const lower = model.toLowerCase();
  if (lower.includes(':')) return lower.split(':')[0];
  if (lower.includes('/')) return lower.split('/')[0];
  if (lower.startsWith('claude-')) return 'anthropic';
  return '';
}

function canonicalClaudeEventId(sessionId: string, requestId: string | null, messageId: string | null, fallbackKey: string): string {
  if (requestId) return `cc:req:${requestId}`;
  if (messageId) return `cc:msg:${sessionId}:${messageId}`;
  return `cc:line:${sessionId}:${fallbackKey}`;
}

function collectInputFiles(targetPath: string): string[] {
  if (!existsSync(targetPath)) {
    throw new UsageLedgerError('usage_ledger_unavailable', 'Claude Code source path does not exist.', false);
  }
  const st = statSync(targetPath);
  if (st.isFile()) return [targetPath];
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.jsonl') || entry.name.endsWith('.json')) out.push(full);
    }
  };
  walk(targetPath);
  return out.sort();
}

function readOtelAttrMap(attrs: unknown): Record<string, string | number | boolean> {
  const map: Record<string, string | number | boolean> = {};
  if (Array.isArray(attrs)) {
    for (const entry of attrs) {
      if (!entry || typeof entry !== 'object') continue;
      const key = String((entry as { key?: unknown }).key ?? '');
      const val = (entry as { value?: Record<string, unknown> }).value;
      if (!key || !val || typeof val !== 'object') continue;
      if (typeof val.stringValue === 'string') map[key] = val.stringValue;
      else if (typeof val.intValue === 'string' || typeof val.intValue === 'number') map[key] = Number(val.intValue);
      else if (typeof val.doubleValue === 'number') map[key] = val.doubleValue;
      else if (typeof val.boolValue === 'boolean') map[key] = val.boolValue;
    }
  } else if (attrs && typeof attrs === 'object') {
    for (const [k, v] of Object.entries(attrs as Record<string, unknown>)) {
      if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') map[k] = v;
    }
  }
  return map;
}

function parseOtelRecord(
  eventName: string,
  attrs: Record<string, string | number | boolean>,
  tsMs: number,
  index: number,
  outUsage: UsageEventRecord[],
  outTools: ToolEventRecord[],
): void {
  const sessionId = String(attrs['session.id'] ?? attrs.session_id ?? 'unknown').trim() || 'unknown';
  const sessionKey = `claude_code:session:${sessionId}`;
  const requestId = attrs['request.id'] ? String(attrs['request.id']).trim()
    : attrs.request_id ? String(attrs.request_id).trim()
    : attrs['run.id'] ? String(attrs['run.id']).trim()
    : null;
  const runKey = `claude_code:${sessionId}`;

  if (eventName === 'claude_code.api_request' || eventName === 'api_request') {
    const model = String(attrs.model ?? '').trim();
    if (!model) return;
    const inputTokens = nonNegInt(attrs.input_tokens ?? attrs['gen_ai.usage.input_tokens']);
    const outputTokens = nonNegInt(attrs.output_tokens ?? attrs['gen_ai.usage.output_tokens']);
    const cacheRead = nonNegInt(attrs.cache_read_tokens ?? attrs.cache_read_input_tokens);
    const cacheWrite = nonNegInt(attrs.cache_creation_tokens ?? attrs.cache_creation_input_tokens ?? attrs.cache_write_tokens);
    const provider = String(attrs.provider ?? '').trim() || inferProviderForModel(model);
    outUsage.push({
      contract_version: 'v1',
      record_type: 'usage_event',
      event_id: canonicalClaudeEventId(sessionId, requestId, null, `otel-${tsMs}-${index}`),
      source_db_id: null,
      source_row_id: null,
      timestamp_ms: tsMs,
      harness: 'claude_code',
      client: 'cli',
      agent_id: 'claude-code',
      session_id: sessionId,
      session_key: sessionKey,
      run_id: requestId ?? sessionId,
      run_key: runKey,
      provider,
      model,
      resolved_ref: provider ? `${provider}/${model}` : model,
      harness_id: 'claude_code',
      input_tokens: inputTokens,
      output_tokens: outputTokens,
      cache_read_tokens: cacheRead,
      cache_write_tokens: cacheWrite,
      total_tokens: inputTokens + outputTokens + cacheRead + cacheWrite,
      cache_status: 'measured',
      prompt_prefix_hash: null,
    });
  } else if (eventName === 'claude_code.tool_result' || eventName === 'tool_result') {
    const toolName = String(attrs.tool_name ?? attrs['tool.name'] ?? '').trim();
    if (!toolName) return;
    const callId = String(attrs.tool_call_id ?? attrs['tool.call_id'] ?? `otel-tool-${tsMs}-${index}`).trim();
    const successRaw = attrs.success;
    const success = typeof successRaw === 'boolean' ? successRaw : String(successRaw ?? 'true') !== 'false';
    const duration = attrs.duration_ms !== undefined ? nonNegInt(attrs.duration_ms) : null;
    outTools.push({
      contract_version: 'v1',
      record_type: 'tool_event',
      event_id: `cc:tool:${callId}`,
      source_db_id: null,
      source_row_id: null,
      timestamp_ms: tsMs,
      harness: 'claude_code',
      client: 'cli',
      agent_id: 'claude-code',
      session_id: sessionId,
      session_key: sessionKey,
      run_id: requestId ?? sessionId,
      run_key: runKey,
      tool_name: toolName,
      success,
      duration_ms: duration,
    });
  }
}

function parseOtelFile(content: string, fallbackNowMs: number): UsageLedgerRecord[] {
  const usage: UsageEventRecord[] = [];
  const tools: ToolEventRecord[] = [];
  const trimmed = content.trim();
  if (!trimmed) return [];

  let parsedFull: unknown = null;
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try { parsedFull = JSON.parse(trimmed); } catch { parsedFull = null; }
  }

  let idx = 0;
  if (parsedFull && typeof parsedFull === 'object' && Array.isArray((parsedFull as { resourceLogs?: unknown }).resourceLogs)) {
    const resourceLogs = (parsedFull as { resourceLogs: Array<{ scopeLogs?: Array<{ logRecords?: Array<Record<string, unknown>> }> }> }).resourceLogs;
    for (const rl of resourceLogs) {
      for (const sl of rl.scopeLogs ?? []) {
        for (const lr of sl.logRecords ?? []) {
          const attrs = readOtelAttrMap(lr.attributes);
          const bodyObj = lr.body as { stringValue?: string } | string | undefined;
          const bodyName = typeof bodyObj === 'string' ? bodyObj : bodyObj?.stringValue ?? '';
          const eventName = String(attrs['event.name'] ?? bodyName ?? '');
          const tsMs = parseTimestampMs(lr.timeUnixNano ?? lr.observedTimeUnixNano ?? lr.timestamp) ?? fallbackNowMs;
          parseOtelRecord(eventName, attrs, tsMs, idx++, usage, tools);
        }
      }
    }
  } else {
    for (const line of trimmed.split(/\r?\n/)) {
      const l = line.trim();
      if (!l) continue;
      let obj: Record<string, unknown>;
      try { obj = JSON.parse(l) as Record<string, unknown>; } catch { continue; }
      const attrs = readOtelAttrMap(obj.attributes ?? obj);
      const bodyObj = obj.body as { stringValue?: string } | string | undefined;
      const bodyName = typeof bodyObj === 'string' ? bodyObj : bodyObj?.stringValue ?? '';
      const eventName = String(attrs['event.name'] ?? obj.event_name ?? obj.name ?? bodyName ?? '');
      const tsMs = parseTimestampMs(obj.timeUnixNano ?? obj.timestamp_ms ?? obj.timestamp) ?? fallbackNowMs;
      parseOtelRecord(eventName, attrs, tsMs, idx++, usage, tools);
    }
  }

  const runs = synthesizeAgentRuns(usage);
  return [...usage, ...tools, ...runs];
}

function parseClaudeJsonlTranscript(filePath: string, content: string, fallbackNowMs: number): UsageLedgerRecord[] {
  const defaultSessionId = basename(filePath, '.jsonl');
  const collapsedUsage = new Map<string, UsageEventRecord>();
  const toolUses = new Map<string, { sessionId: string; runId: string; toolName: string; tsMs: number }>();
  const toolResults = new Map<string, { success: boolean; tsMs: number }>();
  const sessionBounds = new Map<string, { startMs: number; endMs: number }>();

  const noteBounds = (sid: string, tsMs: number) => {
    const b = sessionBounds.get(sid);
    if (!b) sessionBounds.set(sid, { startMs: tsMs, endMs: tsMs });
    else {
      if (tsMs < b.startMs) b.startMs = tsMs;
      if (tsMs > b.endMs) b.endMs = tsMs;
    }
  };

  let lineIndex = 0;
  for (const rawLine of content.split(/\r?\n/)) {
    lineIndex += 1;
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    let entry: Record<string, unknown>;
    try { entry = JSON.parse(trimmed) as Record<string, unknown>; } catch { continue; }

    const sessionId = typeof entry.sessionId === 'string' && entry.sessionId.trim()
      ? entry.sessionId.trim()
      : defaultSessionId;
    const tsMs = parseTimestampMs(entry.timestamp) ?? fallbackNowMs;
    noteBounds(sessionId, tsMs);

    const msg = entry.message as Record<string, unknown> | undefined;
    if (!msg || typeof msg !== 'object') continue;

    if (entry.type === 'assistant') {
      const requestId = typeof entry.requestId === 'string' && entry.requestId.trim() ? entry.requestId.trim() : null;
      const messageId = typeof msg.id === 'string' && msg.id.trim() ? msg.id.trim() : null;
      const uuid = typeof entry.uuid === 'string' && entry.uuid.trim() ? entry.uuid.trim() : `l${lineIndex}`;
      const runId = requestId ?? messageId ?? uuid;
      const eventId = canonicalClaudeEventId(sessionId, requestId, messageId, uuid);

      const blocks = Array.isArray(msg.content) ? msg.content : [];
      for (const blk of blocks) {
        if (!blk || typeof blk !== 'object') continue;
        const b = blk as Record<string, unknown>;
        if (b.type === 'tool_use' && typeof b.id === 'string' && typeof b.name === 'string') {
          toolUses.set(b.id, { sessionId, runId, toolName: b.name, tsMs });
        }
      }

      const usage = msg.usage as Record<string, unknown> | undefined;
      const model = typeof msg.model === 'string' ? msg.model.trim() : '';
      if (usage && typeof usage === 'object' && model) {
        const inputTokens = nonNegInt(usage.input_tokens);
        const outputTokens = nonNegInt(usage.output_tokens);
        const cacheRead = nonNegInt(usage.cache_read_input_tokens ?? usage.cache_read_tokens);
        const cacheWrite = nonNegInt(usage.cache_creation_input_tokens ?? usage.cache_write_tokens);
        const provider = inferProviderForModel(model);
        const sessionKey = `claude_code:session:${sessionId}`;
        const runKey = `claude_code:${sessionId}`;
        const candidate: UsageEventRecord = {
          contract_version: 'v1',
          record_type: 'usage_event',
          event_id: eventId,
          source_db_id: null,
          source_row_id: null,
          timestamp_ms: tsMs,
          harness: 'claude_code',
          client: 'cli',
          agent_id: 'claude-code',
          session_id: sessionId,
          session_key: sessionKey,
          run_id: runId,
          run_key: runKey,
          provider,
          model,
          resolved_ref: provider ? `${provider}/${model}` : model,
          harness_id: 'claude_code',
          input_tokens: inputTokens,
          output_tokens: outputTokens,
          cache_read_tokens: cacheRead,
          cache_write_tokens: cacheWrite,
          total_tokens: inputTokens + outputTokens + cacheRead + cacheWrite,
          cache_status: 'measured',
          prompt_prefix_hash: null,
        };
        const prev = collapsedUsage.get(eventId);
        // Keep the latest / highest-output chunk for the same requestId/message.id
        if (!prev || candidate.output_tokens >= prev.output_tokens) {
          collapsedUsage.set(eventId, candidate);
        }
      }
    } else if (entry.type === 'user') {
      const blocks = Array.isArray(msg.content) ? msg.content : [];
      for (const blk of blocks) {
        if (!blk || typeof blk !== 'object') continue;
        const b = blk as Record<string, unknown>;
        if (b.type === 'tool_result' && typeof b.tool_use_id === 'string') {
          toolResults.set(b.tool_use_id, { success: b.is_error !== true, tsMs });
        }
      }
    }
  }

  const usageRecords = [...collapsedUsage.values()];
  const toolRecords: ToolEventRecord[] = [];
  for (const [toolUseId, tu] of toolUses.entries()) {
    const res = toolResults.get(toolUseId);
    const durationMs = res ? Math.max(0, res.tsMs - tu.tsMs) : null;
    const toolSessionKey = `claude_code:session:${tu.sessionId}`;
    const toolRunKey = `claude_code:${tu.sessionId}`;
    toolRecords.push({
      contract_version: 'v1',
      record_type: 'tool_event',
      event_id: `cc:tool:${toolUseId}`,
      source_db_id: null,
      source_row_id: null,
      timestamp_ms: tu.tsMs,
      harness: 'claude_code',
      client: 'cli',
      agent_id: 'claude-code',
      session_id: tu.sessionId,
      session_key: toolSessionKey,
      run_id: tu.runId,
      run_key: toolRunKey,
      tool_name: tu.toolName,
      success: res ? res.success : true,
      duration_ms: durationMs,
    });
  }

  const runs = synthesizeAgentRuns(usageRecords, sessionBounds);
  return [...usageRecords, ...toolRecords, ...runs];
}

function synthesizeAgentRuns(
  usageRecords: readonly UsageEventRecord[],
  sessionBounds?: Map<string, { startMs: number; endMs: number }>,
): AgentRunRecord[] {
  const bySession = new Map<string, { startMs: number; endMs: number; input: number; output: number }>();
  for (const u of usageRecords) {
    const sid = u.session_id || 'unknown';
    const cur = bySession.get(sid);
    if (!cur) {
      const bounds = sessionBounds?.get(sid);
      bySession.set(sid, {
        startMs: bounds ? Math.min(bounds.startMs, u.timestamp_ms) : u.timestamp_ms,
        endMs: bounds ? Math.max(bounds.endMs, u.timestamp_ms) : u.timestamp_ms,
        input: u.input_tokens,
        output: u.output_tokens,
      });
    } else {
      if (u.timestamp_ms < cur.startMs) cur.startMs = u.timestamp_ms;
      if (u.timestamp_ms > cur.endMs) cur.endMs = u.timestamp_ms;
      cur.input += u.input_tokens;
      cur.output += u.output_tokens;
    }
  }
  return [...bySession.entries()].map(([sid, agg]) => {
    const runKey = `claude_code:${sid}`;
    const sessionKey = `claude_code:session:${sid}`;
    return {
    contract_version: 'v1',
    record_type: 'agent_run',
    run_key: runKey,
    harness: 'claude_code',
    client: 'cli',
    agent_id: 'claude-code',
    session_key: sessionKey,
    trigger_kind: 'cli',
    status: 'completed',
    started_at_ms: agg.startMs,
    ended_at_ms: agg.endMs,
    duration_ms: Math.max(0, agg.endMs - agg.startMs),
    error_code: null,
    input_tokens: agg.input,
    output_tokens: agg.output,
    };
  });
}

function detectFormat(filePath: string, content: string, requested: ClaudeCodeImportFormat): 'jsonl' | 'otel' {
  if (requested !== 'auto') return requested;
  if (filePath.endsWith('.json')) return 'otel';
  const head = content.slice(0, 4096);
  if (head.includes('"resourceLogs"') || head.includes('claude_code.api_request') || head.includes('timeUnixNano')) {
    return 'otel';
  }
  return 'jsonl';
}

export function importClaudeCodeUsage(
  targetPath: string,
  opts: ImportClaudeCodeOptions = {},
): ImportClaudeCodeResponse {
  const format = opts.format ?? 'auto';
  const nowMs = opts.nowMs ?? Date.now();
  const files = collectInputFiles(targetPath);

  const allRecords: UsageLedgerRecord[] = [];
  for (const file of files) {
    const content = readFileSync(file, 'utf8');
    const resolvedFormat = detectFormat(file, content, format);
    const parsed = resolvedFormat === 'otel'
      ? parseOtelFile(content, nowMs)
      : parseClaudeJsonlTranscript(file, content, nowMs);
    for (const rec of parsed) {
      const ts = rec.record_type === 'agent_run' ? rec.started_at_ms : rec.timestamp_ms;
      if (opts.sinceMs !== undefined && ts < opts.sinceMs) continue;
      if (opts.untilMs !== undefined && ts > opts.untilMs) continue;
      allRecords.push(rec);
    }
  }

  const counts = withUsageLedger(opts, (db) =>
    ingestRecordsIntoDb(db, allRecords, { defaultHarness: 'claude_code', nowMs }),
  );

  return {
    ok: true,
    contract_version: USAGE_CONTRACT_VERSION,
    pricing_version: USAGE_PRICING_VERSION,
    import: {
      source_path: targetPath,
      files_scanned: files.length,
      usage_events: counts.usage_events,
      tool_events: counts.tool_events,
      agent_runs: counts.agent_runs,
      inserted: counts.inserted,
      deduplicated: counts.deduplicated,
    },
  };
}

export interface ClaudeCodeReconciliationExpected {
  turn_count: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  total_tokens: number;
  known_cost_usd: number;
}

export interface ClaudeCodeReconciliationResult {
  reconciled: boolean;
  from_ms: number;
  to_ms: number;
  actual: ClaudeCodeReconciliationExpected;
  expected: ClaudeCodeReconciliationExpected;
  turn_drift: number;
  token_drift: number;
  cost_drift_usd: number;
}

export function reconcileClaudeCodeWindow(opts: UsageLedgerPathOptions & {
  fromMs: number;
  toMs: number;
  expected: ClaudeCodeReconciliationExpected;
}): ClaudeCodeReconciliationResult {
  const row = withUsageLedger(opts, (db) =>
    db.prepare(`
      SELECT COUNT(*) AS turn_count,
             COALESCE(SUM(input_tokens), 0) AS input_tokens,
             COALESCE(SUM(output_tokens), 0) AS output_tokens,
             COALESCE(SUM(COALESCE(cache_read_tokens, 0)), 0) AS cache_read_tokens,
             COALESCE(SUM(COALESCE(cache_write_tokens, 0)), 0) AS cache_write_tokens,
             COALESCE(SUM(total_tokens), 0) AS total_tokens,
             COALESCE(SUM(CASE WHEN pricing_status != 'unknown' THEN COALESCE(cost_usd, 0) ELSE 0 END), 0) AS known_cost_usd
      FROM usage_events
      WHERE harness = 'claude_code'
        AND timestamp_ms >= $from_ms
        AND timestamp_ms <= $to_ms
    `).get({ $from_ms: opts.fromMs, $to_ms: opts.toMs }) as {
      turn_count: number;
      input_tokens: number;
      output_tokens: number;
      cache_read_tokens: number;
      cache_write_tokens: number;
      total_tokens: number;
      known_cost_usd: number;
    },
  );

  const actual: ClaudeCodeReconciliationExpected = {
    turn_count: Number(row.turn_count),
    input_tokens: Number(row.input_tokens),
    output_tokens: Number(row.output_tokens),
    cache_read_tokens: Number(row.cache_read_tokens),
    cache_write_tokens: Number(row.cache_write_tokens),
    total_tokens: Number(row.total_tokens),
    known_cost_usd: roundUsd(Number(row.known_cost_usd)),
  };

  const turnDrift = actual.turn_count - opts.expected.turn_count;
  const tokenDrift = actual.total_tokens - opts.expected.total_tokens;
  const costDrift = roundUsd(actual.known_cost_usd - opts.expected.known_cost_usd);
  const reconciled =
    turnDrift === 0 &&
    tokenDrift === 0 &&
    actual.input_tokens === opts.expected.input_tokens &&
    actual.output_tokens === opts.expected.output_tokens &&
    actual.cache_read_tokens === opts.expected.cache_read_tokens &&
    actual.cache_write_tokens === opts.expected.cache_write_tokens &&
    Math.abs(costDrift) < 1e-9;

  return {
    reconciled,
    from_ms: opts.fromMs,
    to_ms: opts.toMs,
    actual,
    expected: opts.expected,
    turn_drift: turnDrift,
    token_drift: tokenDrift,
    cost_drift_usd: costDrift,
  };
}
