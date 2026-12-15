/**
 * Scoped MCP Audit Receipts — Unexposed server-side async-batched `relay_audit`
 * sink bound to (run_id, assignment_id, question_id, worker_id) per GSKI-323,
 * plus LF-normalized SHA-256 excerpt hashing for expected_sha256 drift checks.
 */
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync } from 'node:fs';
import { appendFile, chmod, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { Database } from 'bun:sqlite';

export const RELAY_AUDIT_TABLE = 'relay_audit';
const RELAY_AUDIT_TOOL_RE = /(?:^|_)relay_audit(?:$|_)/i;

export interface RelayAuditRecord {
  event_id: string;
  ts_ms: number;
  namespace_id: string;
  agent_id: string;
  worker_id: string;
  grant_id: string;
  token_sha256: string;
  tool: string;
  outcome: 'allow' | 'deny' | 'error';
  ok: boolean;
  status: number;
  code: string;
  latency_ms: number;
  result_bytes?: number;
  byte_length?: number;
  run_id?: string;
  assignment_id?: string;
  question_id?: string;
  gbrain_slug?: string;
  gbrain_lookup_key?: string;
}

export type RelayAuditInput = Omit<RelayAuditRecord, 'event_id' | 'ts_ms' | 'worker_id' | 'ok' | 'status'> & {
  event_id?: string;
  ts_ms?: number;
  worker_id?: string;
  ok?: boolean;
  status?: number;
};

export interface RelayAuditWriter {
  writeBatch(records: readonly RelayAuditRecord[]): Promise<void> | void;
  close?(): Promise<void> | void;
}

export interface RelayAuditSinkStats {
  queued: number;
  written: number;
  batches: number;
  dropped: number;
  dropped_by_run: Record<string, number>;
  errors: number;
  closed: boolean;
}

export interface RelayAuditSink {
  record(entry: RelayAuditInput): boolean;
  flush(): Promise<void>;
  close(): Promise<void>;
  stats(): RelayAuditSinkStats;
  droppedForRun(runId: string): number;
}

export interface RelayAuditSinkOptions {
  writer: RelayAuditWriter;
  maxBatchSize?: number;
  flushIntervalMs?: number;
  maxQueueSize?: number;
  onError?: (err: unknown) => void;
  onDrop?: (entry: RelayAuditInput | RelayAuditRecord, reason: 'closed' | 'queue_full' | 'write_error') => void;
}

export function normalizeLf(text: string): string {
  return text.replace(/\r\n|\r/g, '\n');
}

export function computeExcerptSha256(text: string): string {
  return createHash('sha256').update(normalizeLf(text), 'utf8').digest('hex');
}

export function isRelayAuditToolName(name: string): boolean {
  return RELAY_AUDIT_TOOL_RE.test(name.trim());
}

export function createNdjsonAuditWriter(filePath: string): RelayAuditWriter {
  let initialized = false;
  return {
    async writeBatch(records) {
      if (records.length === 0) return;
      if (!initialized) {
        await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
        initialized = true;
      }
      const payload = records.map(r => JSON.stringify(r)).join('\n') + '\n';
      await appendFile(filePath, payload, { encoding: 'utf8', mode: 0o600 });
      if (process.platform !== 'win32') await chmod(filePath, 0o600).catch(() => {});
    },
  };
}

export function createSqliteAuditWriter(dbPath: string): RelayAuditWriter {
  mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
  const db = new Database(dbPath, { create: true });
  const tightenPerms = () => {
    if (process.platform === 'win32') return;
    for (const p of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
      try { chmodSync(p, 0o600); } catch {}
    }
  };
  try {
  tightenPerms();
  for (const stmt of [
    'PRAGMA journal_mode = WAL',
    'PRAGMA synchronous = NORMAL',
    'PRAGMA busy_timeout = 5000',
    'PRAGMA wal_autocheckpoint = 1000',
    `CREATE TABLE IF NOT EXISTS ${RELAY_AUDIT_TABLE} (
      event_id TEXT PRIMARY KEY,
      ts_ms INTEGER NOT NULL,
      namespace_id TEXT NOT NULL,
      agent_id TEXT NOT NULL,
      worker_id TEXT NOT NULL,
      grant_id TEXT NOT NULL,
      token_sha256 TEXT NOT NULL,
      tool TEXT NOT NULL,
      outcome TEXT NOT NULL,
      ok INTEGER NOT NULL,
      status INTEGER NOT NULL,
      code TEXT NOT NULL,
      latency_ms INTEGER NOT NULL,
      result_bytes INTEGER,
      byte_length INTEGER,
      run_id TEXT,
      assignment_id TEXT,
      question_id TEXT,
      gbrain_slug TEXT,
      gbrain_lookup_key TEXT
    )`,
  ]) {
    db.run(stmt);
  }
  const existingCols = new Set(
    (db.query(`PRAGMA table_info(${RELAY_AUDIT_TABLE})`).all() as Array<{ name: string }>).map(c => c.name),
  );
  for (const [col, def] of [
    ['worker_id', "TEXT NOT NULL DEFAULT ''"],
    ['ok', 'INTEGER NOT NULL DEFAULT 0'],
    ['status', 'INTEGER NOT NULL DEFAULT 0'],
    ['byte_length', 'INTEGER'],
    ['run_id', 'TEXT'],
    ['assignment_id', 'TEXT'],
    ['question_id', 'TEXT'],
    ['gbrain_slug', 'TEXT'],
    ['gbrain_lookup_key', 'TEXT'],
  ] as const) {
    if (!existingCols.has(col)) db.run(`ALTER TABLE ${RELAY_AUDIT_TABLE} ADD COLUMN ${col} ${def}`);
  }
  db.run(`CREATE INDEX IF NOT EXISTS idx_relay_audit_ns_ts ON ${RELAY_AUDIT_TABLE}(namespace_id, ts_ms)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_relay_audit_run_worker ON ${RELAY_AUDIT_TABLE}(run_id, assignment_id, worker_id)`);
  tightenPerms();
  const insertStmt = db.prepare(`
    INSERT OR IGNORE INTO ${RELAY_AUDIT_TABLE}
      (event_id, ts_ms, namespace_id, agent_id, worker_id, grant_id, token_sha256, tool, outcome, ok, status, code, latency_ms, result_bytes, byte_length, run_id, assignment_id, question_id, gbrain_slug, gbrain_lookup_key)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const insertTx = db.transaction((records: readonly RelayAuditRecord[]) => {
    for (const r of records) {
      insertStmt.run(
        r.event_id, r.ts_ms, r.namespace_id, r.agent_id, r.worker_id, r.grant_id, r.token_sha256,
        r.tool, r.outcome, r.ok ? 1 : 0, r.status, r.code, r.latency_ms,
        r.result_bytes ?? null, r.byte_length ?? null,
        r.run_id ?? null, r.assignment_id ?? null, r.question_id ?? null,
        r.gbrain_slug ?? null, r.gbrain_lookup_key ?? null,
      );
    }
  });
  let closed = false;
  return {
    writeBatch(records) {
      if (closed || records.length === 0) return;
      insertTx(records);
      tightenPerms();
    },
    close() {
      if (closed) return;
      closed = true;
      try { tightenPerms(); } finally { db.close(); }
    },
  };
  } catch (err) {
    try { db.close(); } catch { /* silent-read-ok: best-effort close before rethrowing init error */ }
    throw err;
  }
}

function sanitizeAuditRecord(entry: RelayAuditInput): RelayAuditRecord {
  const tokenSha = /^[0-9a-f]{64}$/i.test(entry.token_sha256)
    ? entry.token_sha256.toLowerCase()
    : createHash('sha256').update(entry.token_sha256, 'utf8').digest('hex');
  const ok = entry.ok ?? (entry.outcome === 'allow');
  const status = entry.status ?? (ok ? 200 : 403);
  const byteLength = entry.byte_length ?? entry.result_bytes;
  return {
    event_id: entry.event_id ?? randomBytes(16).toString('hex'),
    ts_ms: entry.ts_ms ?? Date.now(),
    namespace_id: entry.namespace_id,
    agent_id: entry.agent_id,
    worker_id: entry.worker_id ?? entry.agent_id,
    grant_id: entry.grant_id,
    token_sha256: tokenSha,
    tool: entry.tool,
    outcome: entry.outcome,
    ok,
    status,
    code: entry.code,
    latency_ms: Number.isFinite(entry.latency_ms) ? Math.max(0, Math.round(entry.latency_ms)) : 0,
    ...(entry.result_bytes !== undefined ? { result_bytes: entry.result_bytes } : {}),
    ...(byteLength !== undefined ? { byte_length: byteLength } : {}),
    ...(entry.run_id !== undefined ? { run_id: entry.run_id } : {}),
    ...(entry.assignment_id !== undefined ? { assignment_id: entry.assignment_id } : {}),
    ...(entry.question_id !== undefined ? { question_id: entry.question_id } : {}),
    ...(entry.gbrain_slug !== undefined ? { gbrain_slug: entry.gbrain_slug } : {}),
    ...(entry.gbrain_lookup_key !== undefined ? { gbrain_lookup_key: entry.gbrain_lookup_key } : {}),
  };
}

export function createRelayAuditSink(opts: RelayAuditSinkOptions): RelayAuditSink {
  const maxBatchSize = typeof opts.maxBatchSize === 'number' && Number.isFinite(opts.maxBatchSize) ? Math.max(1, Math.floor(opts.maxBatchSize)) : 64;
  const flushIntervalMs = typeof opts.flushIntervalMs === 'number' && Number.isFinite(opts.flushIntervalMs) ? Math.max(10, Math.floor(opts.flushIntervalMs)) : 250;
  const maxQueueSize = typeof opts.maxQueueSize === 'number' && Number.isFinite(opts.maxQueueSize) ? Math.max(maxBatchSize, Math.floor(opts.maxQueueSize)) : Math.max(maxBatchSize, 10_000);
  const queue: RelayAuditRecord[] = [];
  let timer: ReturnType<typeof setTimeout> | null = null;
  let draining: Promise<void> | null = null;
  let closingPromise: Promise<void> | null = null;
  let closed = false;
  let written = 0;
  let batches = 0;
  let dropped = 0;
  let errors = 0;
  const MAX_DROPPED_RUN_KEYS = 4096;
  const droppedByRun = new Map<string, number>();

  const trackDrop = (entry: RelayAuditInput | RelayAuditRecord, reason: 'closed' | 'queue_full' | 'write_error') => {
    dropped++;
    const rawKey = typeof entry.run_id === 'string' && entry.run_id.length > 0 ? entry.run_id : '__unbound__';
    const key = droppedByRun.has(rawKey) || droppedByRun.size < MAX_DROPPED_RUN_KEYS ? rawKey : '__overflow__';
    droppedByRun.set(key, (droppedByRun.get(key) ?? 0) + 1);
    if (opts.onDrop) {
      try { opts.onDrop(entry, reason); } catch {}
    }
  };

  const clearTimer = () => {
    if (timer !== null) { clearTimeout(timer); timer = null; }
  };

  const drainLoop = async (): Promise<void> => {
    while (queue.length > 0) {
      clearTimer();
      const batch = queue.splice(0, maxBatchSize);
      try {
        await opts.writer.writeBatch(batch);
        written += batch.length;
        batches++;
      } catch (err) {
        errors++;
        for (const rec of batch) trackDrop(rec, 'write_error');
        if (opts.onError) {
          try { opts.onError(err); } catch {}
        } else {
          process.stderr.write(`[gbrain relay_audit] writeBatch failed (${batch.length} records dropped): ${err instanceof Error ? err.message : String(err)}\n`);
        }
      }
    }
  };

  const startDrain = (): Promise<void> => {
    if (!draining) {
      draining = drainLoop().finally(() => {
        draining = null;
        if (queue.length > 0 && !closed) scheduleTimer();
      });
    }
    return draining;
  };

  const scheduleTimer = () => {
    if (timer !== null || closed) return;
    timer = setTimeout(() => {
      timer = null;
      if (queue.length > 0) void startDrain();
    }, flushIntervalMs);
    timer.unref?.();
  };

  return {
    record(entry) {
      if (closed || queue.length >= maxQueueSize) {
        trackDrop(entry, closed ? 'closed' : 'queue_full');
        return false;
      }
      queue.push(sanitizeAuditRecord(entry));
      if (queue.length >= maxBatchSize) void startDrain();
      else scheduleTimer();
      return true;
    },
    async flush() {
      clearTimer();
      while (queue.length > 0 || draining !== null) await startDrain();
    },
    close() {
      if (closingPromise) return closingPromise;
      closed = true;
      clearTimer();
      closingPromise = (async () => {
        try {
          while (queue.length > 0 || draining !== null) await startDrain();
        } finally {
          await opts.writer.close?.();
        }
      })();
      return closingPromise;
    },
    stats() {
      return { queued: queue.length, written, batches, dropped, dropped_by_run: Object.fromEntries(droppedByRun), errors, closed };
    },
    droppedForRun(runId: string) {
      return droppedByRun.get(runId) ?? 0;
    },
  };
}
