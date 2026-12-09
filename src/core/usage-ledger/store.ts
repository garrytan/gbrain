/**
 * Standalone SQLite sidecar store ($GBRAIN_HOME/.gbrain/usage.sqlite).
 *
 * Enforces mode 0600, PRAGMA journal_mode = WAL, PRAGMA busy_timeout = 5000,
 * PRAGMA secure_delete = ON, and PRAGMA user_version = 1. Fails closed with
 * usage_schema_too_new if user_version > supported reader version.
 */
import { Database } from 'bun:sqlite';
import { dirname } from 'node:path';
import {
  deriveClient,
  ensureSecureDir,
  ensureSecureFileMode,
  parseAgentAndSource,
  resolveUsageDbPath,
  validateHarnessName,
} from './paths.ts';
import { priceUsageEvent } from './pricing.ts';
import {
  USAGE_CONTRACT_VERSION,
  USAGE_SCHEMA_VERSION,
  UsageLedgerError,
  type AgentRunRecord,
  type CacheStatus,
  type IngestCounts,
  type ToolEventRecord,
  type UsageEventRecord,
  type UsageLedgerPathOptions,
  type UsageLedgerRecord,
} from './types.ts';

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS usage_events (
  event_id TEXT PRIMARY KEY,
  source_db_id TEXT,
  source_row_id INTEGER,
  timestamp_ms INTEGER NOT NULL,
  harness TEXT NOT NULL,
  client TEXT NOT NULL DEFAULT 'unknown',
  agent_id TEXT NOT NULL DEFAULT 'default',
  session_id TEXT NOT NULL DEFAULT '',
  session_key TEXT NOT NULL DEFAULT '',
  run_id TEXT,
  run_key TEXT,
  provider TEXT NOT NULL DEFAULT '',
  model TEXT NOT NULL,
  resolved_ref TEXT,
  harness_id TEXT,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cache_read_tokens INTEGER,
  cache_write_tokens INTEGER,
  total_tokens INTEGER NOT NULL DEFAULT 0,
  cache_status TEXT NOT NULL DEFAULT 'measured',
  prompt_prefix_hash TEXT,
  pricing_version TEXT NOT NULL,
  pricing_status TEXT NOT NULL,
  input_cost_usd REAL,
  output_cost_usd REAL,
  cache_read_cost_usd REAL,
  cache_write_cost_usd REAL,
  cost_usd REAL,
  ingested_at_ms INTEGER NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_usage_events_source_row
  ON usage_events(source_db_id, source_row_id)
  WHERE source_db_id IS NOT NULL AND source_row_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_usage_events_ts ON usage_events(timestamp_ms DESC);
CREATE INDEX IF NOT EXISTS idx_usage_events_harness_ts ON usage_events(harness, timestamp_ms DESC);
CREATE INDEX IF NOT EXISTS idx_usage_events_session_key ON usage_events(session_key, timestamp_ms ASC);
CREATE INDEX IF NOT EXISTS idx_usage_events_session_id ON usage_events(session_id, timestamp_ms ASC);
CREATE INDEX IF NOT EXISTS idx_usage_events_run_key ON usage_events(run_key);

CREATE TABLE IF NOT EXISTS tool_events (
  event_id TEXT PRIMARY KEY,
  source_db_id TEXT,
  source_row_id INTEGER,
  timestamp_ms INTEGER NOT NULL,
  harness TEXT NOT NULL,
  client TEXT NOT NULL DEFAULT 'unknown',
  agent_id TEXT NOT NULL DEFAULT 'default',
  session_id TEXT NOT NULL DEFAULT '',
  session_key TEXT NOT NULL DEFAULT '',
  run_id TEXT,
  run_key TEXT,
  tool_name TEXT NOT NULL,
  success INTEGER NOT NULL DEFAULT 1,
  duration_ms INTEGER,
  ingested_at_ms INTEGER NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_tool_events_source_row
  ON tool_events(source_db_id, source_row_id)
  WHERE source_db_id IS NOT NULL AND source_row_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_tool_events_session_key ON tool_events(session_key, timestamp_ms ASC);
CREATE INDEX IF NOT EXISTS idx_tool_events_session_id ON tool_events(session_id, timestamp_ms ASC);
CREATE INDEX IF NOT EXISTS idx_tool_events_harness_ts ON tool_events(harness, timestamp_ms DESC);

CREATE TABLE IF NOT EXISTS agent_runs (
  run_key TEXT PRIMARY KEY,
  harness TEXT NOT NULL,
  client TEXT NOT NULL DEFAULT 'unknown',
  agent_id TEXT NOT NULL DEFAULT 'default',
  session_key TEXT NOT NULL DEFAULT '',
  trigger_kind TEXT NOT NULL DEFAULT 'unknown',
  status TEXT NOT NULL,
  started_at_ms INTEGER NOT NULL,
  ended_at_ms INTEGER,
  duration_ms INTEGER,
  error_code TEXT,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  updated_at_ms INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_agent_runs_started ON agent_runs(started_at_ms DESC);
CREATE INDEX IF NOT EXISTS idx_agent_runs_harness_status ON agent_runs(harness, status, started_at_ms DESC);

CREATE TABLE IF NOT EXISTS spool_stats (
  harness TEXT PRIMARY KEY,
  dropped_events INTEGER NOT NULL DEFAULT 0,
  dropped_bytes INTEGER NOT NULL DEFAULT 0,
  last_ingest_ms INTEGER,
  updated_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS import_watermarks (
  source_db_id TEXT NOT NULL,
  table_name TEXT NOT NULL,
  last_row_id INTEGER NOT NULL DEFAULT 0,
  last_timestamp_ms INTEGER,
  updated_at_ms INTEGER NOT NULL,
  PRIMARY KEY (source_db_id, table_name)
);
`;

export function mapSqliteError(err: unknown, context: string): UsageLedgerError {
  if (err instanceof UsageLedgerError) return err;
  const msg = err instanceof Error ? err.message : String(err);
  const sqliteCode = typeof (err as { code?: unknown })?.code === 'string'
    ? (err as { code: string }).code.toLowerCase()
    : '';
  const combined = `${sqliteCode} ${msg.toLowerCase()}`;
  if (combined.includes('sqlite_busy') || combined.includes('database is locked') || combined.includes('busy')) {
    return new UsageLedgerError('usage_ledger_timeout', `Usage ledger lock timeout during ${context}.`, true);
  }
  if (
    combined.includes('sqlite_constraint')
    || combined.includes('constraint failed')
    || combined.includes('sqlite_mismatch')
    || combined.includes('datatype mismatch')
    || combined.includes('sqlite_range')
    || combined.includes('sqlite_toobig')
  ) {
    return new UsageLedgerError('usage_contract_mismatch', `Usage ledger rejected invalid row during ${context}: ${msg}`, false);
  }
  return new UsageLedgerError('usage_ledger_unavailable', `Usage ledger unavailable during ${context}.`, true);
}

export function openUsageLedger(opts: UsageLedgerPathOptions = {}): Database {
  const dbPath = resolveUsageDbPath(opts);
  ensureSecureDir(dirname(dbPath));

  let db: Database | null = null;
  try {
    db = new Database(dbPath, { create: true });
    ensureSecureFileMode(dbPath);
    db.exec('PRAGMA busy_timeout = 5000;');
    db.exec('PRAGMA journal_mode = WAL;');
    db.exec('PRAGMA secure_delete = ON;');
    ensureSecureFileMode(`${dbPath}-wal`);
    ensureSecureFileMode(`${dbPath}-shm`);

    const versionRow = db.query('PRAGMA user_version').get() as { user_version: number } | null;
    const version = Number(versionRow?.user_version ?? 0);
    if (version > USAGE_SCHEMA_VERSION) {
      db.close();
      db = null;
      throw new UsageLedgerError(
        'usage_schema_too_new',
        `Usage ledger schema version ${version} is newer than supported version ${USAGE_SCHEMA_VERSION}.`,
        false,
      );
    }
    if (version < USAGE_SCHEMA_VERSION) {
      db.exec('BEGIN IMMEDIATE;');
      try {
        db.exec(SCHEMA_SQL);
        db.exec(`PRAGMA user_version = ${USAGE_SCHEMA_VERSION};`);
        db.exec('COMMIT;');
      } catch (inner) {
        db.exec('ROLLBACK;');
        throw inner;
      }
    }
    return db;
  } catch (err) {
    if (db) {
      try { db.close(); } catch { // silent-read-ok: best-effort close of already-failed SQLite handle before rethrowing
      }
    }
    throw mapSqliteError(err, 'open');
  }
}

export function withUsageLedger<T>(opts: UsageLedgerPathOptions, fn: (db: Database) => T): T {
  const db = openUsageLedger(opts);
  try {
    return fn(db);
  } catch (err) {
    throw mapSqliteError(err, 'query');
  } finally {
    db.close();
  }
}

function intOrZero(v: unknown): number {
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) && n >= 0 ? Math.trunc(n) : 0;
}

function nullableNonNegInt(v: unknown): number | null {
  if (v === null || v === undefined) return null;
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) && n >= 0 ? Math.trunc(n) : null;
}

function normalizeCacheStatus(
  rawStatus: unknown,
  cacheRead: number | null,
  cacheWrite: number | null,
): CacheStatus {
  if (rawStatus === 'measured' || rawStatus === 'unknown-legacy' || rawStatus === 'unavailable') {
    return rawStatus;
  }
  if (cacheRead === null && cacheWrite === null) return 'unknown-legacy';
  return 'measured';
}

function requirePositiveTimestamp(raw: unknown, field: string, recordType: string): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) {
    throw new UsageLedgerError(
      'usage_contract_mismatch',
      `${recordType} requires a positive finite ${field}.`,
      false,
    );
  }
  return Math.trunc(raw);
}

function requireNonNegNumber(raw: unknown, field: string, recordType: string): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) {
    throw new UsageLedgerError(
      'usage_contract_mismatch',
      `${recordType} requires a non-negative finite ${field}.`,
      false,
    );
  }
  return Math.trunc(raw);
}

function assertOptionalString(obj: Record<string, unknown>, field: string, recordType: string): void {
  const val = obj[field];
  if (val !== undefined && val !== null && typeof val !== 'string') {
    throw new UsageLedgerError('usage_contract_mismatch', `${recordType} field ${field} must be a string or null.`, false);
  }
}

function assertOptionalFiniteNumber(obj: Record<string, unknown>, field: string, recordType: string): void {
  const val = obj[field];
  if (val !== undefined && val !== null && (typeof val !== 'number' || !Number.isFinite(val))) {
    throw new UsageLedgerError('usage_contract_mismatch', `${recordType} field ${field} must be a finite number or null.`, false);
  }
}

function assertOptionalBoolean(obj: Record<string, unknown>, field: string, recordType: string): void {
  const val = obj[field];
  if (val !== undefined && val !== null && typeof val !== 'boolean') {
    throw new UsageLedgerError('usage_contract_mismatch', `${recordType} field ${field} must be a boolean or null.`, false);
  }
}

export function validateRecordEnvelope(raw: unknown): UsageLedgerRecord {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new UsageLedgerError('usage_contract_mismatch', 'Event record must be a JSON object.', false);
  }
  const obj = raw as Record<string, unknown>;
  if (obj.contract_version !== USAGE_CONTRACT_VERSION) {
    throw new UsageLedgerError(
      'usage_contract_mismatch',
      `Unsupported contract_version: expected "${USAGE_CONTRACT_VERSION}".`,
      false,
    );
  }
  if (obj.record_type === 'usage_event') {
    if (typeof obj.event_id !== 'string' || !obj.event_id.trim()) {
      throw new UsageLedgerError('usage_contract_mismatch', 'usage_event requires string event_id.', false);
    }
    if (typeof obj.model !== 'string' || !obj.model.trim()) {
      throw new UsageLedgerError('usage_contract_mismatch', 'usage_event requires string model.', false);
    }
    requirePositiveTimestamp(obj.timestamp_ms, 'timestamp_ms', 'usage_event');
    requireNonNegNumber(obj.input_tokens, 'input_tokens', 'usage_event');
    requireNonNegNumber(obj.output_tokens, 'output_tokens', 'usage_event');
    for (const f of [
      'source_db_id', 'harness', 'client', 'agent_id', 'session_id', 'session_key',
      'run_id', 'run_key', 'provider', 'resolved_ref', 'harness_id', 'cache_status',
      'prompt_prefix_hash', 'pricing_status', 'pricing_version',
    ]) {
      assertOptionalString(obj, f, 'usage_event');
    }
    for (const f of ['source_row_id', 'cache_read_tokens', 'cache_write_tokens', 'total_tokens', 'cost_usd']) {
      assertOptionalFiniteNumber(obj, f, 'usage_event');
    }
  } else if (obj.record_type === 'tool_event') {
    if (typeof obj.event_id !== 'string' || !obj.event_id.trim() || typeof obj.tool_name !== 'string' || !obj.tool_name.trim()) {
      throw new UsageLedgerError('usage_contract_mismatch', 'tool_event requires event_id and tool_name.', false);
    }
    requirePositiveTimestamp(obj.timestamp_ms, 'timestamp_ms', 'tool_event');
    for (const f of ['source_db_id', 'harness', 'client', 'agent_id', 'session_id', 'session_key', 'run_id', 'run_key']) {
      assertOptionalString(obj, f, 'tool_event');
    }
    for (const f of ['source_row_id', 'duration_ms']) {
      assertOptionalFiniteNumber(obj, f, 'tool_event');
    }
    assertOptionalBoolean(obj, 'success', 'tool_event');
  } else if (obj.record_type === 'agent_run') {
    if (typeof obj.run_key !== 'string' || !obj.run_key.trim() || typeof obj.status !== 'string' || !obj.status.trim()) {
      throw new UsageLedgerError('usage_contract_mismatch', 'agent_run requires run_key and status.', false);
    }
    requirePositiveTimestamp(obj.started_at_ms, 'started_at_ms', 'agent_run');
    for (const f of ['harness', 'client', 'agent_id', 'session_key', 'trigger_kind', 'error_code']) {
      assertOptionalString(obj, f, 'agent_run');
    }
    for (const f of ['ended_at_ms', 'duration_ms', 'input_tokens', 'output_tokens']) {
      assertOptionalFiniteNumber(obj, f, 'agent_run');
    }
  } else {
    throw new UsageLedgerError(
      'usage_contract_mismatch',
      `Unsupported record_type: ${String(obj.record_type ?? '')}`,
      false,
    );
  }
  return obj as unknown as UsageLedgerRecord;
}

export function parseNdjsonRecords(text: string): UsageLedgerRecord[] {
  const out: UsageLedgerRecord[] = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new UsageLedgerError(
        'usage_contract_mismatch',
        `Malformed JSON on line ${i + 1}.`,
        false,
      );
    }
    out.push(validateRecordEnvelope(parsed));
  }
  return out;
}

function prepareIngestStatements(db: Database) {
  return {
    insertUsage: db.prepare(`
      INSERT OR IGNORE INTO usage_events (
        event_id, source_db_id, source_row_id, timestamp_ms, harness, client, agent_id,
        session_id, session_key, run_id, run_key, provider, model, resolved_ref, harness_id,
        input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, total_tokens,
        cache_status, prompt_prefix_hash, pricing_version, pricing_status,
        input_cost_usd, output_cost_usd, cache_read_cost_usd, cache_write_cost_usd, cost_usd,
        ingested_at_ms
      ) VALUES (
        $event_id, $source_db_id, $source_row_id, $timestamp_ms, $harness, $client, $agent_id,
        $session_id, $session_key, $run_id, $run_key, $provider, $model, $resolved_ref, $harness_id,
        $input_tokens, $output_tokens, $cache_read_tokens, $cache_write_tokens, $total_tokens,
        $cache_status, $prompt_prefix_hash, $pricing_version, $pricing_status,
        $input_cost_usd, $output_cost_usd, $cache_read_cost_usd, $cache_write_cost_usd, $cost_usd,
        $ingested_at_ms
      )
    `),
    getExistingClaudeUsage: db.prepare(`
      SELECT timestamp_ms, provider, model, resolved_ref,
             input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, total_tokens, cache_status
      FROM usage_events
      WHERE event_id = $event_id AND harness = 'claude_code' AND source_db_id IS NULL
    `),
    reconcileClaudeUsage: db.prepare(`
      UPDATE usage_events SET
        timestamp_ms = $timestamp_ms,
        input_tokens = $input_tokens,
        output_tokens = $output_tokens,
        cache_read_tokens = $cache_read_tokens,
        cache_write_tokens = $cache_write_tokens,
        total_tokens = $total_tokens,
        cache_status = $cache_status,
        pricing_version = $pricing_version,
        pricing_status = $pricing_status,
        input_cost_usd = $input_cost_usd,
        output_cost_usd = $output_cost_usd,
        cache_read_cost_usd = $cache_read_cost_usd,
        cache_write_cost_usd = $cache_write_cost_usd,
        cost_usd = $cost_usd,
        ingested_at_ms = $ingested_at_ms
      WHERE event_id = $event_id
        AND harness = 'claude_code'
        AND source_db_id IS NULL
    `),
    insertTool: db.prepare(`
      INSERT OR IGNORE INTO tool_events (
        event_id, source_db_id, source_row_id, timestamp_ms, harness, client, agent_id,
        session_id, session_key, run_id, run_key, tool_name, success, duration_ms, ingested_at_ms
      ) VALUES (
        $event_id, $source_db_id, $source_row_id, $timestamp_ms, $harness, $client, $agent_id,
        $session_id, $session_key, $run_id, $run_key, $tool_name, $success, $duration_ms, $ingested_at_ms
      )
    `),
    reconcileClaudeTool: db.prepare(`
      UPDATE tool_events SET
        success = CASE WHEN $success = 0 THEN 0 ELSE success END,
        duration_ms = COALESCE($duration_ms, duration_ms),
        ingested_at_ms = $ingested_at_ms
      WHERE event_id = $event_id
        AND harness = 'claude_code'
        AND source_db_id IS NULL
        AND (($success = 0 AND success != 0) OR (duration_ms IS NULL AND $duration_ms IS NOT NULL))
    `),
    upsertRun: db.prepare(`
      INSERT INTO agent_runs (
        run_key, harness, client, agent_id, session_key, trigger_kind, status,
        started_at_ms, ended_at_ms, duration_ms, error_code, input_tokens, output_tokens, updated_at_ms
      ) VALUES (
        $run_key, $harness, $client, $agent_id, $session_key, $trigger_kind, $status,
        $started_at_ms, $ended_at_ms, $duration_ms, $error_code, $input_tokens, $output_tokens, $updated_at_ms
      )
      ON CONFLICT(run_key) DO UPDATE SET
        client = CASE WHEN agent_runs.client = 'unknown' THEN excluded.client ELSE agent_runs.client END,
        agent_id = CASE WHEN agent_runs.agent_id = 'unknown' THEN excluded.agent_id ELSE agent_runs.agent_id END,
        session_key = CASE WHEN agent_runs.session_key = '' THEN excluded.session_key ELSE agent_runs.session_key END,
        status = CASE
          WHEN agent_runs.status IN ('completed', 'failed', 'cancelled') AND excluded.status = 'running'
          THEN agent_runs.status
          ELSE excluded.status
        END,
        started_at_ms = MIN(agent_runs.started_at_ms, excluded.started_at_ms),
        ended_at_ms = COALESCE(excluded.ended_at_ms, agent_runs.ended_at_ms),
        duration_ms = COALESCE(excluded.duration_ms, agent_runs.duration_ms),
        error_code = COALESCE(excluded.error_code, agent_runs.error_code),
        input_tokens = MAX(agent_runs.input_tokens, excluded.input_tokens),
        output_tokens = MAX(agent_runs.output_tokens, excluded.output_tokens),
        updated_at_ms = excluded.updated_at_ms
    `),
    touchSpoolStat: db.prepare(`
      INSERT INTO spool_stats (harness, dropped_events, dropped_bytes, last_ingest_ms, updated_at_ms)
      VALUES ($harness, 0, 0, $last_ingest_ms, $updated_at_ms)
      ON CONFLICT(harness) DO UPDATE SET
        last_ingest_ms = MAX(COALESCE(spool_stats.last_ingest_ms, 0), excluded.last_ingest_ms),
        updated_at_ms = excluded.updated_at_ms
    `),
  };
}

export function ingestRecordsIntoDb(
  db: Database,
  records: readonly UsageLedgerRecord[],
  opts: { defaultHarness?: string; nowMs?: number; skipTransaction?: boolean } = {},
): IngestCounts {
  const nowMs = opts.nowMs ?? Date.now();
  const counts: IngestCounts = {
    usage_events: { inserted: 0, deduplicated: 0 },
    tool_events: { inserted: 0, deduplicated: 0 },
    agent_runs: { upserted: 0 },
    inserted: 0,
    deduplicated: 0,
    dropped_events: 0,
    dropped_bytes: 0,
  };

  const {
    insertUsage,
    getExistingClaudeUsage,
    reconcileClaudeUsage,
    insertTool,
    reconcileClaudeTool,
    upsertRun,
    touchSpoolStat,
  } = prepareIngestStatements(db);

  const latestTsByHarness = new Map<string, number>();
  const noteTs = (harness: string, ts: number) => {
    const prev = latestTsByHarness.get(harness) ?? 0;
    if (ts > prev) latestTsByHarness.set(harness, ts);
  };

  const executeIngest = () => {
    for (const rawRec of records) {
      const rec = validateRecordEnvelope(rawRec);
      const harness = validateHarnessName(String(rec.harness || opts.defaultHarness || 'unknown'));

      if (rec.record_type === 'usage_event') {
        const u = rec as UsageEventRecord;
        if (!u.event_id || typeof u.event_id !== 'string') {
          throw new UsageLedgerError('usage_contract_mismatch', 'usage_event requires string event_id.', false);
        }
        if (!u.model || typeof u.model !== 'string') {
          throw new UsageLedgerError('usage_contract_mismatch', 'usage_event requires string model.', false);
        }
        const tsMs = intOrZero(u.timestamp_ms) || nowMs;
        const inputTokens = intOrZero(u.input_tokens);
        const outputTokens = intOrZero(u.output_tokens);
        const rawCacheRead = nullableNonNegInt(u.cache_read_tokens);
        const rawCacheWrite = nullableNonNegInt(u.cache_write_tokens);
        const cacheStatus = normalizeCacheStatus(u.cache_status, rawCacheRead, rawCacheWrite);
        const cacheRead = cacheStatus === 'unknown-legacy'
          ? null
          : cacheStatus === 'unavailable'
            ? rawCacheRead
            : (rawCacheRead ?? 0);
        const cacheWrite = cacheStatus === 'unknown-legacy'
          ? null
          : cacheStatus === 'unavailable'
            ? rawCacheWrite
            : (rawCacheWrite ?? 0);
        const totalTokens = intOrZero(u.total_tokens) || (inputTokens + outputTokens + (cacheRead ?? 0) + (cacheWrite ?? 0));
        const sessionKey = String(u.session_key ?? '').trim();
        const sessionId = String(u.session_id ?? '').trim();
        const client = deriveClient(sessionKey, u.client, harness);
        const agentId = parseAgentAndSource(sessionKey, u.agent_id).agent;
        const pricing = priceUsageEvent({
          provider: u.provider,
          model: u.model,
          resolved_ref: u.resolved_ref,
          input_tokens: inputTokens,
          output_tokens: outputTokens,
          cache_read_tokens: cacheRead,
          cache_write_tokens: cacheWrite,
        });
        const res = insertUsage.run({
          $event_id: u.event_id,
          $source_db_id: u.source_db_id ?? null,
          $source_row_id: u.source_row_id ?? null,
          $timestamp_ms: tsMs,
          $harness: harness,
          $client: client,
          $agent_id: agentId,
          $session_id: sessionId,
          $session_key: sessionKey,
          $run_id: u.run_id ?? null,
          $run_key: u.run_key ?? (u.run_id ? `${harness}:${u.run_id}` : null),
          $provider: String(u.provider ?? '').trim(),
          $model: u.model.trim(),
          $resolved_ref: u.resolved_ref ?? null,
          $harness_id: u.harness_id ?? harness,
          $input_tokens: inputTokens,
          $output_tokens: outputTokens,
          $cache_read_tokens: cacheRead,
          $cache_write_tokens: cacheWrite,
          $total_tokens: totalTokens,
          $cache_status: cacheStatus,
          $prompt_prefix_hash: u.prompt_prefix_hash ?? null,
          $pricing_version: pricing.pricing_version,
          $pricing_status: pricing.pricing_status,
          $input_cost_usd: pricing.input_cost_usd,
          $output_cost_usd: pricing.output_cost_usd,
          $cache_read_cost_usd: pricing.cache_read_cost_usd,
          $cache_write_cost_usd: pricing.cache_write_cost_usd,
          $cost_usd: pricing.cost_usd,
          $ingested_at_ms: nowMs,
        });
        if (res.changes > 0) {
          counts.usage_events.inserted++;
          counts.inserted++;
        } else {
          if (harness === 'claude_code' && u.source_db_id == null) {
            const prev = getExistingClaudeUsage.get({ $event_id: u.event_id }) as {
              timestamp_ms: number;
              provider: string;
              model: string;
              resolved_ref: string | null;
              input_tokens: number;
              output_tokens: number;
              cache_read_tokens: number | null;
              cache_write_tokens: number | null;
              total_tokens: number;
              cache_status: string;
            } | null;
            if (prev) {
              const mergedInput = Math.max(prev.input_tokens, inputTokens);
              const mergedOutput = Math.max(prev.output_tokens, outputTokens);
              const keepPrevCache = prev.cache_status === 'measured' && cacheStatus !== 'measured';
              const mergedCacheRead = keepPrevCache
                ? prev.cache_read_tokens
                : cacheRead !== null && prev.cache_read_tokens !== null
                  ? Math.max(prev.cache_read_tokens, cacheRead)
                  : (cacheRead ?? prev.cache_read_tokens);
              const mergedCacheWrite = keepPrevCache
                ? prev.cache_write_tokens
                : cacheWrite !== null && prev.cache_write_tokens !== null
                  ? Math.max(prev.cache_write_tokens, cacheWrite)
                  : (cacheWrite ?? prev.cache_write_tokens);
              const mergedCacheStatus = prev.cache_status === 'measured' || cacheStatus === 'measured'
                ? 'measured'
                : cacheStatus;
              const mergedTotal = Math.max(
                prev.total_tokens,
                mergedInput + mergedOutput + (mergedCacheRead ?? 0) + (mergedCacheWrite ?? 0),
              );
              const improved = mergedInput > prev.input_tokens
                || mergedOutput > prev.output_tokens
                || mergedTotal > prev.total_tokens
                || (prev.cache_status !== 'measured' && mergedCacheStatus === 'measured')
                || (mergedCacheRead !== null && (prev.cache_read_tokens === null || mergedCacheRead > prev.cache_read_tokens))
                || (mergedCacheWrite !== null && (prev.cache_write_tokens === null || mergedCacheWrite > prev.cache_write_tokens));
              if (improved) {
                const repriced = priceUsageEvent({
                  provider: prev.provider || u.provider,
                  model: prev.model || u.model,
                  resolved_ref: prev.resolved_ref ?? u.resolved_ref,
                  input_tokens: mergedInput,
                  output_tokens: mergedOutput,
                  cache_read_tokens: mergedCacheRead,
                  cache_write_tokens: mergedCacheWrite,
                });
                reconcileClaudeUsage.run({
                  $event_id: u.event_id,
                  $timestamp_ms: Math.max(prev.timestamp_ms, tsMs),
                  $input_tokens: mergedInput,
                  $output_tokens: mergedOutput,
                  $cache_read_tokens: mergedCacheRead,
                  $cache_write_tokens: mergedCacheWrite,
                  $total_tokens: mergedTotal,
                  $cache_status: mergedCacheStatus,
                  $pricing_version: repriced.pricing_version,
                  $pricing_status: repriced.pricing_status,
                  $input_cost_usd: repriced.input_cost_usd,
                  $output_cost_usd: repriced.output_cost_usd,
                  $cache_read_cost_usd: repriced.cache_read_cost_usd,
                  $cache_write_cost_usd: repriced.cache_write_cost_usd,
                  $cost_usd: repriced.cost_usd,
                  $ingested_at_ms: nowMs,
                });
              }
            }
          }
          counts.usage_events.deduplicated++;
          counts.deduplicated++;
        }
        noteTs(harness, tsMs);
      } else if (rec.record_type === 'tool_event') {
        const t = rec as ToolEventRecord;
        if (!t.event_id || !t.tool_name) {
          throw new UsageLedgerError('usage_contract_mismatch', 'tool_event requires event_id and tool_name.', false);
        }
        const tsMs = intOrZero(t.timestamp_ms) || nowMs;
        const sessionKey = String(t.session_key ?? '').trim();
        const sessionId = String(t.session_id ?? '').trim();
        const client = deriveClient(sessionKey, t.client, harness);
        const agentId = parseAgentAndSource(sessionKey, t.agent_id).agent;
        const res = insertTool.run({
          $event_id: t.event_id,
          $source_db_id: t.source_db_id ?? null,
          $source_row_id: t.source_row_id ?? null,
          $timestamp_ms: tsMs,
          $harness: harness,
          $client: client,
          $agent_id: agentId,
          $session_id: sessionId,
          $session_key: sessionKey,
          $run_id: t.run_id ?? null,
          $run_key: t.run_key ?? (t.run_id ? `${harness}:${t.run_id}` : null),
          $tool_name: t.tool_name.trim(),
          $success: t.success ? 1 : 0,
          $duration_ms: nullableNonNegInt(t.duration_ms),
          $ingested_at_ms: nowMs,
        });
        if (res.changes > 0) {
          counts.tool_events.inserted++;
          counts.inserted++;
        } else {
          if (harness === 'claude_code' && t.source_db_id == null) {
            reconcileClaudeTool.run({
              $event_id: t.event_id,
              $success: t.success ? 1 : 0,
              $duration_ms: nullableNonNegInt(t.duration_ms),
              $ingested_at_ms: nowMs,
            });
          }
          counts.tool_events.deduplicated++;
          counts.deduplicated++;
        }
        noteTs(harness, tsMs);
      } else {
        const r = rec as AgentRunRecord;
        if (!r.run_key || !r.status) {
          throw new UsageLedgerError('usage_contract_mismatch', 'agent_run requires run_key and status.', false);
        }
        const startedMs = intOrZero(r.started_at_ms) || nowMs;
        const endedMs = nullableNonNegInt(r.ended_at_ms);
        const sessionKey = String(r.session_key ?? '').trim();
        const client = deriveClient(sessionKey, r.client, harness);
        const agentId = parseAgentAndSource(sessionKey, r.agent_id).agent;
        upsertRun.run({
          $run_key: r.run_key,
          $harness: harness,
          $client: client,
          $agent_id: agentId,
          $session_key: sessionKey,
          $trigger_kind: String(r.trigger_kind ?? 'unknown').trim() || 'unknown',
          $status: r.status.trim(),
          $started_at_ms: startedMs,
          $ended_at_ms: endedMs,
          $duration_ms: nullableNonNegInt(r.duration_ms),
          $error_code: r.error_code ?? null,
          $input_tokens: intOrZero(r.input_tokens),
          $output_tokens: intOrZero(r.output_tokens),
          $updated_at_ms: nowMs,
        });
        counts.agent_runs.upserted++;
        noteTs(harness, endedMs ?? startedMs);
      }
    }

    for (const [harness, ts] of latestTsByHarness.entries()) {
      touchSpoolStat.run({
        $harness: harness,
        $last_ingest_ms: ts,
        $updated_at_ms: nowMs,
      });
    }
  };

  if (opts.skipTransaction) {
    executeIngest();
  } else {
    db.transaction(executeIngest)();
  }
  return counts;
}

export function ingestUsageRecords(
  records: readonly UsageLedgerRecord[],
  opts: UsageLedgerPathOptions & { defaultHarness?: string; nowMs?: number } = {},
): IngestCounts {
  return withUsageLedger(opts, (db) => ingestRecordsIntoDb(db, records, opts));
}
