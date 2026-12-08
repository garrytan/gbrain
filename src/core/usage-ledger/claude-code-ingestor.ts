/**
 * Independent second harness ingestor: Local Claude Code native JSONL
 * session transcripts (~/.claude/projects/<project>/<session>.jsonl) and OTel log exports
 * (OTLP resourceLogs JSON or NDJSON batches, and flat NDJSON claude_code.api_request /
 * claude_code.tool_result events).
 *
 * Design guarantees:
 *   1. Collapses streaming assistant chunks sharing (sessionId, message.id |
 *      requestId) so partial chunks are never double-counted, and reconciles
 *      later more-complete observations when re-importing active transcripts.
 *   2. Deterministic shared event_id ("cc:req:<requestId>") and run_key
 *      ("claude_code:<sessionId>") so JSONL + OTel observers deduplicate
 *      cleanly; OTel events lacking a stable request ID are skipped for
 *      sessions with authoritative transcript observations instead of
 *      double-billing.
 *   3. Distinguishes absent cache counters (cache_status: "unavailable", null
 *      counters) from explicit numeric zero measurements.
 *   4. Defers unresolved tool_use calls until their tool_result arrives.
 *   5. Projects agent_runs from the deduplicated destination usage_events for
 *      each affected session so time windows and split fragments reconcile
 *      with zero drift.
 *   6. Stores zero prompt text, assistant text, or tool arguments/outputs.
 */
import type { Database } from 'bun:sqlite';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { roundUsd } from './pricing.ts';
import { ingestRecordsIntoDb, withUsageLedger } from './store.ts';
import {
  USAGE_CONTRACT_VERSION,
  USAGE_PRICING_VERSION,
  UsageLedgerError,
  type CacheStatus,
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
    uncorrelated_otel_skipped: number;
  };
}

interface ParsedOtelUsage {
  record: UsageEventRecord;
  hasStableRequestId: boolean;
}

interface ParsedClaudeFile {
  sourceKind: 'jsonl' | 'otel';
  usage: ParsedOtelUsage[];
  tools: ToolEventRecord[];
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

function optionalNonNegInt(raw: unknown): number | null {
  if (raw === undefined || raw === null || raw === '') return null;
  const n = typeof raw === 'number' ? raw : Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.trunc(n) : null;
}

function inferProviderForModel(model: string): string {
  const lower = model.toLowerCase();
  if (lower.includes(':')) return lower.split(':')[0];
  if (lower.includes('/')) return lower.split('/')[0];
  if (lower.startsWith('claude-')) return 'anthropic';
  return '';
}

function canonicalClaudeEventId(
  sessionId: string,
  requestId: string | null,
  messageId: string | null,
  fallbackKey: string,
): string {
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
  outUsage: ParsedOtelUsage[],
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
    const cacheRead = optionalNonNegInt(attrs.cache_read_tokens ?? attrs.cache_read_input_tokens);
    const cacheWrite = optionalNonNegInt(
      attrs.cache_creation_tokens ?? attrs.cache_creation_input_tokens ?? attrs.cache_write_tokens,
    );
    const cacheStatus: CacheStatus = cacheRead !== null && cacheWrite !== null ? 'measured' : 'unavailable';
    const provider = String(attrs.provider ?? '').trim() || inferProviderForModel(model);
    const eventId = requestId
      ? `cc:req:${requestId}`
      : `cc:otel:${sessionId}:${tsMs}:${model}:${inputTokens}:${outputTokens}:${cacheRead ?? 'n'}:${cacheWrite ?? 'n'}`;

    outUsage.push({
      hasStableRequestId: Boolean(requestId),
      record: {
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
        total_tokens: inputTokens + outputTokens + (cacheRead ?? 0) + (cacheWrite ?? 0),
        cache_status: cacheStatus,
        prompt_prefix_hash: null,
      },
    });
  } else if (eventName === 'claude_code.tool_result' || eventName === 'tool_result') {
    const toolName = String(attrs.tool_name ?? attrs['tool.name'] ?? '').trim();
    if (!toolName) return;
    const callId = String(attrs.tool_call_id ?? attrs['tool.call_id'] ?? `otel-tool-${tsMs}-${index}`).trim();
    const successRaw = attrs.success;
    const success = typeof successRaw === 'boolean' ? successRaw : String(successRaw ?? 'true') !== 'false';
    const duration = optionalNonNegInt(attrs.duration_ms);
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

function collectOtelFromObject(
  obj: Record<string, unknown>,
  fallbackNowMs: number,
  counter: { idx: number },
  usage: ParsedOtelUsage[],
  tools: ToolEventRecord[],
): void {
  if (Array.isArray(obj.resourceLogs)) {
    const resourceLogs = obj.resourceLogs as Array<{
      scopeLogs?: Array<{ logRecords?: Array<Record<string, unknown>> }>;
    }>;
    for (const rl of resourceLogs) {
      for (const sl of rl?.scopeLogs ?? []) {
        for (const lr of sl?.logRecords ?? []) {
          if (!lr || typeof lr !== 'object') continue;
          const attrs = readOtelAttrMap(lr.attributes);
          const bodyObj = lr.body as { stringValue?: string } | string | undefined;
          const bodyName = typeof bodyObj === 'string' ? bodyObj : bodyObj?.stringValue ?? '';
          const eventName = String(attrs['event.name'] ?? bodyName ?? '');
          const tsMs = parseTimestampMs(lr.timeUnixNano ?? lr.observedTimeUnixNano ?? lr.timestamp) ?? fallbackNowMs;
          parseOtelRecord(eventName, attrs, tsMs, counter.idx++, usage, tools);
        }
      }
    }
    return;
  }

  const attrs = readOtelAttrMap(obj.attributes ?? obj);
  const bodyObj = obj.body as { stringValue?: string } | string | undefined;
  const bodyName = typeof bodyObj === 'string' ? bodyObj : bodyObj?.stringValue ?? '';
  const eventName = String(attrs['event.name'] ?? obj.event_name ?? obj.name ?? bodyName ?? '');
  const tsMs = parseTimestampMs(obj.timeUnixNano ?? obj.timestamp_ms ?? obj.timestamp) ?? fallbackNowMs;
  parseOtelRecord(eventName, attrs, tsMs, counter.idx++, usage, tools);
}

function parseOtelFile(content: string, fallbackNowMs: number): ParsedClaudeFile {
  const usage: ParsedOtelUsage[] = [];
  const tools: ToolEventRecord[] = [];
  const trimmed = content.trim();
  if (!trimmed) return { sourceKind: 'otel', usage, tools };

  const counter = { idx: 0 };
  let parsedFull: unknown = null;
  if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
    try { parsedFull = JSON.parse(trimmed); } catch { parsedFull = null; }
  }

  if (Array.isArray(parsedFull)) {
    for (const item of parsedFull) {
      if (item && typeof item === 'object' && !Array.isArray(item)) {
        collectOtelFromObject(item as Record<string, unknown>, fallbackNowMs, counter, usage, tools);
      }
    }
  } else if (parsedFull && typeof parsedFull === 'object') {
    collectOtelFromObject(parsedFull as Record<string, unknown>, fallbackNowMs, counter, usage, tools);
  } else {
    for (const line of trimmed.split(/\r?\n/)) {
      const l = line.trim();
      if (!l) continue;
      let obj: unknown;
      try { obj = JSON.parse(l); } catch { continue; }
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
        collectOtelFromObject(obj as Record<string, unknown>, fallbackNowMs, counter, usage, tools);
      }
    }
  }

  return { sourceKind: 'otel', usage, tools };
}

function parseClaudeJsonlTranscript(filePath: string, content: string, fallbackNowMs: number): ParsedClaudeFile {
  const defaultSessionId = basename(filePath, '.jsonl');
  const collapsedUsage = new Map<string, UsageEventRecord>();
  const toolUses = new Map<string, { sessionId: string; runId: string; toolName: string; tsMs: number }>();
  const toolResults = new Map<string, { success: boolean; tsMs: number }>();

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
        const cacheRead = optionalNonNegInt(usage.cache_read_input_tokens ?? usage.cache_read_tokens);
        const cacheWrite = optionalNonNegInt(usage.cache_creation_input_tokens ?? usage.cache_write_tokens);
        const cacheStatus: CacheStatus = cacheRead !== null && cacheWrite !== null ? 'measured' : 'unavailable';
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
          total_tokens: inputTokens + outputTokens + (cacheRead ?? 0) + (cacheWrite ?? 0),
          cache_status: cacheStatus,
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

  const usageRecords: ParsedOtelUsage[] = [...collapsedUsage.values()].map((record) => ({
    record,
    hasStableRequestId: true,
  }));

  // Emit tool_events only once their tool_result has been observed so pending
  // calls in active transcripts are never prematurely recorded as successful.
  const toolRecords: ToolEventRecord[] = [];
  for (const [toolUseId, tu] of toolUses.entries()) {
    const res = toolResults.get(toolUseId);
    if (!res) continue;
    const durationMs = Math.max(0, res.tsMs - tu.tsMs);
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
      success: res.success,
      duration_ms: durationMs,
    });
  }

  return { sourceKind: 'jsonl', usage: usageRecords, tools: toolRecords };
}

function projectClaudeRunsFromDb(
  db: Database,
  affectedSessions: ReadonlySet<string>,
  nowMs: number,
): number {
  if (affectedSessions.size === 0) return 0;
  const queryAgg = db.prepare(`
    SELECT MIN(timestamp_ms) AS start_ms,
           MAX(timestamp_ms) AS end_ms,
           COALESCE(SUM(input_tokens), 0) AS input_tokens,
           COALESCE(SUM(output_tokens), 0) AS output_tokens,
           COUNT(*) AS event_count
    FROM usage_events
    WHERE harness = 'claude_code' AND session_id = $sid
  `);
  const upsertExactRun = db.prepare(`
    INSERT INTO agent_runs (
      run_key, harness, client, agent_id, session_key, trigger_kind, status,
      started_at_ms, ended_at_ms, duration_ms, error_code, input_tokens, output_tokens, updated_at_ms
    ) VALUES (
      $run_key, 'claude_code', 'cli', 'claude-code', $session_key, 'cli', 'completed',
      $started_at_ms, $ended_at_ms, $duration_ms, NULL, $input_tokens, $output_tokens, $updated_at_ms
    )
    ON CONFLICT(run_key) DO UPDATE SET
      started_at_ms = excluded.started_at_ms,
      ended_at_ms = excluded.ended_at_ms,
      duration_ms = excluded.duration_ms,
      input_tokens = excluded.input_tokens,
      output_tokens = excluded.output_tokens,
      updated_at_ms = excluded.updated_at_ms
  `);

  let upserted = 0;
  for (const sid of affectedSessions) {
    const agg = queryAgg.get({ $sid: sid }) as {
      start_ms: number | null;
      end_ms: number | null;
      input_tokens: number;
      output_tokens: number;
      event_count: number;
    } | null;
    if (!agg || agg.event_count === 0 || agg.start_ms === null || agg.end_ms === null) continue;
    const runKey = `claude_code:${sid}`;
    const sessionKey = `claude_code:session:${sid}`;
    upsertExactRun.run({
      $run_key: runKey,
      $session_key: sessionKey,
      $started_at_ms: Number(agg.start_ms),
      $ended_at_ms: Number(agg.end_ms),
      $duration_ms: Math.max(0, Number(agg.end_ms) - Number(agg.start_ms)),
      $input_tokens: Number(agg.input_tokens),
      $output_tokens: Number(agg.output_tokens),
      $updated_at_ms: nowMs,
    });
    upserted += 1;
  }
  return upserted;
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

  const inWindow = (tsMs: number): boolean => {
    if (opts.sinceMs !== undefined && tsMs < opts.sinceMs) return false;
    if (opts.untilMs !== undefined && tsMs > opts.untilMs) return false;
    return true;
  };

  const jsonlUsage: UsageEventRecord[] = [];
  const otelUsage: ParsedOtelUsage[] = [];
  const allTools: ToolEventRecord[] = [];
  const jsonlSessionsInBatch = new Set<string>();

  for (const file of files) {
    const content = readFileSync(file, 'utf8');
    const resolvedFormat = detectFormat(file, content, format);
    const parsed = resolvedFormat === 'otel'
      ? parseOtelFile(content, nowMs)
      : parseClaudeJsonlTranscript(file, content, nowMs);

    for (const item of parsed.usage) {
      if (!inWindow(item.record.timestamp_ms)) continue;
      const sid = String(item.record.session_id ?? '').trim() || 'unknown';
      if (parsed.sourceKind === 'jsonl') {
        jsonlUsage.push(item.record);
        jsonlSessionsInBatch.add(sid);
      } else {
        otelUsage.push(item);
      }
    }
    for (const tool of parsed.tools) {
      if (!inWindow(tool.timestamp_ms)) continue;
      allTools.push(tool);
    }
  }

  let uncorrelatedOtelSkipped = 0;

  const outcome = withUsageLedger(opts, (db) => {
    const existingTranscriptSessions = new Set<string>(jsonlSessionsInBatch);
    const needDbCheck = new Set<string>();
    for (const item of otelUsage) {
      const sid = String(item.record.session_id ?? '').trim() || 'unknown';
      if (!item.hasStableRequestId && !existingTranscriptSessions.has(sid)) {
        needDbCheck.add(sid);
      }
    }
    if (needDbCheck.size > 0) {
      const checkStmt = db.prepare(`
        SELECT 1 AS hit FROM usage_events
        WHERE harness = 'claude_code' AND session_id = $sid AND event_id NOT LIKE 'cc:otel:%'
        LIMIT 1
      `);
      for (const sid of needDbCheck) {
        if (checkStmt.get({ $sid: sid })) {
          existingTranscriptSessions.add(sid);
        }
      }
    }

    const acceptedOtelUsage: UsageEventRecord[] = [];
    for (const item of otelUsage) {
      const sid = String(item.record.session_id ?? '').trim() || 'unknown';
      if (!item.hasStableRequestId && existingTranscriptSessions.has(sid)) {
        uncorrelatedOtelSkipped += 1;
        continue;
      }
      acceptedOtelUsage.push(item.record);
    }

    const recordsToIngest: UsageLedgerRecord[] = [...jsonlUsage, ...acceptedOtelUsage, ...allTools];
    const counts = ingestRecordsIntoDb(db, recordsToIngest, { defaultHarness: 'claude_code', nowMs });

    const affectedSessions = new Set<string>();
    for (const u of jsonlUsage) affectedSessions.add(String(u.session_id ?? '').trim() || 'unknown');
    for (const u of acceptedOtelUsage) affectedSessions.add(String(u.session_id ?? '').trim() || 'unknown');
    const runsUpserted = projectClaudeRunsFromDb(db, affectedSessions, nowMs);
    counts.agent_runs.upserted = runsUpserted;

    return counts;
  });

  return {
    ok: true,
    contract_version: USAGE_CONTRACT_VERSION,
    pricing_version: USAGE_PRICING_VERSION,
    import: {
      source_path: targetPath,
      files_scanned: files.length,
      usage_events: outcome.usage_events,
      tool_events: outcome.tool_events,
      agent_runs: outcome.agent_runs,
      inserted: outcome.inserted,
      deduplicated: outcome.deduplicated,
      uncorrelated_otel_skipped: uncorrelatedOtelSkipped,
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
      WHERE harness = 'claude_code' AND timestamp_ms >= $from_ms AND timestamp_ms <= $to_ms
    `).get({ $from_ms: opts.fromMs, $to_ms: opts.toMs }) as ClaudeCodeReconciliationExpected,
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
  const reconciled = turnDrift === 0 && tokenDrift === 0 && Math.abs(costDrift) < 1e-9;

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
