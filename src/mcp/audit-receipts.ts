/**
 * Scoped MCP Audit Receipts — Unexposed server-side async-batched `relay_audit`
 * sink bound to (run_id, assignment_id, question_id, worker_id) per GSKI-323,
 * tamper-evident hash chaining (+ optional HMAC), distinct-peer identities,
 * rejection/drop counters, and LF-normalized SHA-256 excerpt hashing.
 */
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { appendFile, chmod, mkdir } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { Database } from 'bun:sqlite';
import { safeHexEqual } from '../core/timing-safe.ts';

export const RELAY_AUDIT_TABLE = 'relay_audit';
export const GENESIS_AUDIT_CHAIN_HASH = '0'.repeat(64);
const RELAY_AUDIT_TOOL_RE = /(?:^|_)relay_audit(?:$|_)/i;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;
const GLOBAL_STREAM_KEY = 'global';
const RUN_STREAM_PREFIX = 'run:';
const MAX_REJECTED_CODES = 256;
const MAX_TRACKED_STREAMS = 4_096;
const MAX_DROPPED_RUN_KEYS = 4_096;
const OVERFLOW_BLOOM_WORDS = 1_024; // 4 KiB fixed memory (32,768 bits)
const OVERFLOW_BLOOM_BITS = OVERFLOW_BLOOM_WORDS * 32;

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
  gbrain_source_id?: string;
  sender_agent_id?: string;
  recipient_agent_id?: string;
  peer_exchange_id?: string;
  thread_id?: string;
  policy_epoch?: number;
  reason?: string;
  seq?: number;
  prev_receipt_sha256?: string;
  receipt_sha256?: string;
  receipt_hmac_sha256?: string;
}

export type RelayAuditInput = Omit<
  RelayAuditRecord,
  'event_id' | 'ts_ms' | 'worker_id' | 'ok' | 'status' | 'seq' | 'prev_receipt_sha256' | 'receipt_sha256' | 'receipt_hmac_sha256'
> & {
  event_id?: string;
  ts_ms?: number;
  worker_id?: string;
  ok?: boolean;
  status?: number;
};

export interface AuditChainTip {
  seq: number;
  receipt_sha256: string;
}

export interface AuditWriteBatchResult {
  ignored?: readonly RelayAuditRecord[];
}

export interface RelayAuditWriter {
  writeBatch(records: readonly RelayAuditRecord[]): Promise<void | AuditWriteBatchResult> | void | AuditWriteBatchResult;
  close?(): Promise<void> | void;
  lastChainTipForStream?(streamKey: string): AuditChainTip | null;
  existingEventIds?(eventIds: readonly string[]): Set<string>;
}

export interface RelayAuditSinkStats {
  queued: number;
  written: number;
  batches: number;
  dropped: number;
  dropped_by_run: Record<string, number>;
  errors: number;
  closed: boolean;
  rejected: number;
  rejected_by_code: Record<string, number>;
  self_peer_rejected: number;
  last_seq: number;
  last_receipt_sha256: string;
}

export interface RelayAuditSink {
  record(entry: RelayAuditInput): boolean;
  flush(): Promise<void>;
  close(): Promise<void>;
  stats(): RelayAuditSinkStats;
  droppedForRun(runId: string): number;
}

export type RelayAuditDropReason = 'closed' | 'queue_full' | 'write_error' | 'duplicate';

export interface RelayAuditSinkOptions {
  writer: RelayAuditWriter;
  maxBatchSize?: number;
  flushIntervalMs?: number;
  maxQueueSize?: number;
  hmacSecret?: string | Buffer;
  onError?: (err: unknown) => void;
  onDrop?: (entry: RelayAuditInput | RelayAuditRecord, reason: RelayAuditDropReason) => void;
}

export interface AuditChainVerificationError {
  index: number;
  event_id?: string;
  reason: 'invalid_anchor' | 'missing_chain_fields' | 'seq_gap' | 'chain_break' | 'hash_mismatch' | 'hmac_missing' | 'hmac_mismatch';
}

export interface AuditChainVerificationResult {
  ok: boolean;
  count: number;
  last_seq: number;
  last_receipt_sha256: string;
  errors: AuditChainVerificationError[];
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

function streamKeyForRecord(rec: { run_id?: string }): string {
  return typeof rec.run_id === 'string' && rec.run_id.length > 0 ? `${RUN_STREAM_PREFIX}${rec.run_id}` : GLOBAL_STREAM_KEY;
}

function overflowBloomProbes(key: string): [number, number, number] {
  const digest = createHash('sha256').update(key, 'utf8').digest();
  return [
    digest.readUInt32BE(0) % OVERFLOW_BLOOM_BITS,
    digest.readUInt32BE(4) % OVERFLOW_BLOOM_BITS,
    digest.readUInt32BE(8) % OVERFLOW_BLOOM_BITS,
  ];
}

function markOverflowBloom(bloom: Uint32Array, key: string): void {
  for (const bit of overflowBloomProbes(key)) {
    bloom[bit >>> 5]! |= 1 << (bit & 31);
  }
}

function testOverflowBloom(bloom: Uint32Array, key: string): boolean {
  for (const bit of overflowBloomProbes(key)) {
    if ((bloom[bit >>> 5]! & (1 << (bit & 31))) === 0) return false;
  }
  return true;
}

/** Deterministic payload projection hashed into receipt_sha256 (excludes hash/HMAC envelopes). */
function canonicalAuditHashInput(rec: RelayAuditRecord): string {
  const ordered: Record<string, unknown> = {
    agent_id: rec.agent_id,
    assignment_id: rec.assignment_id ?? null,
    byte_length: rec.byte_length ?? null,
    code: rec.code,
    event_id: rec.event_id,
    gbrain_lookup_key: rec.gbrain_lookup_key ?? null,
    gbrain_slug: rec.gbrain_slug ?? null,
    gbrain_source_id: rec.gbrain_source_id ?? null,
    grant_id: rec.grant_id,
    latency_ms: rec.latency_ms,
    namespace_id: rec.namespace_id,
    ok: rec.ok,
    outcome: rec.outcome,
    peer_exchange_id: rec.peer_exchange_id ?? null,
    policy_epoch: rec.policy_epoch ?? null,
    prev_receipt_sha256: rec.prev_receipt_sha256 ?? null,
    question_id: rec.question_id ?? null,
    ...(rec.reason !== undefined ? { reason: rec.reason } : {}),
    recipient_agent_id: rec.recipient_agent_id ?? null,
    result_bytes: rec.result_bytes ?? null,
    run_id: rec.run_id ?? null,
    sender_agent_id: rec.sender_agent_id ?? null,
    seq: rec.seq ?? null,
    status: rec.status,
    thread_id: rec.thread_id ?? null,
    token_sha256: rec.token_sha256,
    tool: rec.tool,
    ts_ms: rec.ts_ms,
    worker_id: rec.worker_id,
  };
  return JSON.stringify(ordered);
}

export function computeAuditReceiptSha256(rec: RelayAuditRecord): string {
  return createHash('sha256').update(canonicalAuditHashInput(rec), 'utf8').digest('hex');
}

export function computeAuditReceiptHmac(receiptSha256: string, hmacSecret: string | Buffer): string {
  return createHmac('sha256', hmacSecret).update(receiptSha256, 'utf8').digest('hex');
}

export function verifyAuditReceiptChain(
  records: readonly RelayAuditRecord[],
  opts?: { hmacSecret?: string | Buffer; expectedStartSeq?: number; expectedPrevHash?: string },
): AuditChainVerificationResult {
  const errors: AuditChainVerificationError[] = [];
  if (opts?.expectedPrevHash !== undefined && (typeof opts.expectedPrevHash !== 'string' || !SHA256_HEX_RE.test(opts.expectedPrevHash))) {
    return {
      ok: false,
      count: records.length,
      last_seq: 0,
      last_receipt_sha256: GENESIS_AUDIT_CHAIN_HASH,
      errors: [{ index: -1, reason: 'invalid_anchor' }],
    };
  }
  if (opts?.expectedStartSeq !== undefined && (typeof opts.expectedStartSeq !== 'number' || !Number.isSafeInteger(opts.expectedStartSeq) || opts.expectedStartSeq < 1)) {
    return {
      ok: false,
      count: records.length,
      last_seq: 0,
      last_receipt_sha256: GENESIS_AUDIT_CHAIN_HASH,
      errors: [{ index: -1, reason: 'invalid_anchor' }],
    };
  }

  const startSeq = opts?.expectedStartSeq ?? 1;
  const anchorHash = (opts?.expectedPrevHash ?? GENESIS_AUDIT_CHAIN_HASH).toLowerCase();
  const tips = new Map<string, AuditChainTip>();
  let lastSeq = 0;
  let lastHash = anchorHash;

  for (let i = 0; i < records.length; i++) {
    const rec = records[i]!;
    const stream = streamKeyForRecord(rec);
    const prevTip = tips.get(stream);
    const expectedSeq = prevTip ? prevTip.seq + 1 : startSeq;
    const expectedPrev = prevTip ? prevTip.receipt_sha256 : anchorHash;

    if (
      typeof rec.seq !== 'number' ||
      !Number.isSafeInteger(rec.seq) ||
      rec.seq < 1 ||
      typeof rec.prev_receipt_sha256 !== 'string' ||
      !SHA256_HEX_RE.test(rec.prev_receipt_sha256) ||
      typeof rec.receipt_sha256 !== 'string' ||
      !SHA256_HEX_RE.test(rec.receipt_sha256)
    ) {
      errors.push({ index: i, event_id: rec.event_id, reason: 'missing_chain_fields' });
      continue;
    }

    if (rec.seq !== expectedSeq) {
      errors.push({ index: i, event_id: rec.event_id, reason: 'seq_gap' });
    }
    if (!safeHexEqual(rec.prev_receipt_sha256.toLowerCase(), expectedPrev)) {
      errors.push({ index: i, event_id: rec.event_id, reason: 'chain_break' });
    }
    const recomputed = computeAuditReceiptSha256(rec);
    if (!safeHexEqual(rec.receipt_sha256.toLowerCase(), recomputed)) {
      errors.push({ index: i, event_id: rec.event_id, reason: 'hash_mismatch' });
    }
    if (opts?.hmacSecret !== undefined) {
      if (typeof rec.receipt_hmac_sha256 !== 'string' || !SHA256_HEX_RE.test(rec.receipt_hmac_sha256)) {
        errors.push({ index: i, event_id: rec.event_id, reason: 'hmac_missing' });
      } else {
        const expectedMac = computeAuditReceiptHmac(recomputed, opts.hmacSecret);
        if (!safeHexEqual(rec.receipt_hmac_sha256.toLowerCase(), expectedMac)) {
          errors.push({ index: i, event_id: rec.event_id, reason: 'hmac_mismatch' });
        }
      }
    }

    tips.set(stream, { seq: rec.seq, receipt_sha256: rec.receipt_sha256.toLowerCase() });
    lastSeq = rec.seq;
    lastHash = rec.receipt_sha256.toLowerCase();
  }

  return {
    ok: errors.length === 0,
    count: records.length,
    last_seq: lastSeq,
    last_receipt_sha256: lastHash,
    errors,
  };
}

export function createNdjsonAuditWriter(filePath: string): RelayAuditWriter {
  let initialized = false;
  let tipsLoaded = false;
  let tipsEvicted = false;
  let evictedTipBloom: Uint32Array | null = null;
  const persistedTips = new Map<string, AuditChainTip>();

  const setBoundedTip = (key: string, tip: AuditChainTip): void => {
    const cur = persistedTips.get(key);
    if (cur && tip.seq < cur.seq) return;
    if (persistedTips.has(key)) {
      persistedTips.delete(key);
    } else if (persistedTips.size >= MAX_TRACKED_STREAMS) {
      const oldest = persistedTips.keys().next().value;
      if (oldest !== undefined) {
        persistedTips.delete(oldest);
        tipsEvicted = true;
        if (!evictedTipBloom) evictedTipBloom = new Uint32Array(OVERFLOW_BLOOM_WORDS);
        markOverflowBloom(evictedTipBloom, oldest);
      }
    }
    persistedTips.set(key, tip);
  };

  const scanFileForTips = (targetStream?: string): AuditChainTip | null => {
    if (!existsSync(filePath)) return null;
    let found: AuditChainTip | null = null;
    try {
      const content = readFileSync(filePath, 'utf8');
      for (const rawLine of content.split('\n')) {
        const line = rawLine.trim();
        if (!line) continue;
        try {
          const parsed = JSON.parse(line) as Partial<RelayAuditRecord>;
          if (
            typeof parsed.seq === 'number' &&
            Number.isSafeInteger(parsed.seq) &&
            parsed.seq >= 1 &&
            typeof parsed.receipt_sha256 === 'string' &&
            SHA256_HEX_RE.test(parsed.receipt_sha256)
          ) {
            const key = streamKeyForRecord({ run_id: typeof parsed.run_id === 'string' ? parsed.run_id : undefined });
            const tip = { seq: parsed.seq, receipt_sha256: parsed.receipt_sha256.toLowerCase() };
            if (targetStream !== undefined) {
              if (key === targetStream && (!found || tip.seq >= found.seq)) found = tip;
            } else {
              setBoundedTip(key, tip);
            }
          }
        } catch { /* silent-read-ok: ignore partial trailing JSON line when loading prior NDJSON chain tips */ }
      }
    } catch { /* silent-read-ok: unreadable prior NDJSON falls back to genesis */ }
    if (targetStream !== undefined && found) {
      setBoundedTip(targetStream, found);
    }
    return found;
  };

  const ensureTipsLoaded = (): void => {
    if (tipsLoaded) return;
    tipsLoaded = true;
    scanFileForTips();
  };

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
      if (tipsLoaded) {
        for (const r of records) {
          if (
            typeof r.seq === 'number' &&
            Number.isSafeInteger(r.seq) &&
            r.seq >= 1 &&
            typeof r.receipt_sha256 === 'string' &&
            SHA256_HEX_RE.test(r.receipt_sha256)
          ) {
            setBoundedTip(streamKeyForRecord(r), { seq: r.seq, receipt_sha256: r.receipt_sha256.toLowerCase() });
          }
        }
      }
    },
    lastChainTipForStream(streamKey: string): AuditChainTip | null {
      ensureTipsLoaded();
      const cached = persistedTips.get(streamKey);
      if (cached) {
        persistedTips.delete(streamKey);
        persistedTips.set(streamKey, cached);
        return cached;
      }
      if (tipsEvicted && evictedTipBloom && testOverflowBloom(evictedTipBloom, streamKey)) {
        return scanFileForTips(streamKey);
      }
      return null;
    },
  };
}

function rowToAuditRecord(row: Record<string, unknown>): RelayAuditRecord {
  const rec: RelayAuditRecord = {
    event_id: String(row.event_id),
    ts_ms: Number(row.ts_ms),
    namespace_id: String(row.namespace_id),
    agent_id: String(row.agent_id),
    worker_id: String(row.worker_id ?? row.agent_id),
    grant_id: String(row.grant_id),
    token_sha256: String(row.token_sha256),
    tool: String(row.tool),
    outcome: String(row.outcome) as RelayAuditRecord['outcome'],
    ok: Number(row.ok) === 1,
    status: Number(row.status),
    code: String(row.code),
    latency_ms: Number(row.latency_ms),
  };
  if (row.result_bytes != null) rec.result_bytes = Number(row.result_bytes);
  if (row.byte_length != null) rec.byte_length = Number(row.byte_length);
  if (row.run_id != null) rec.run_id = String(row.run_id);
  if (row.assignment_id != null) rec.assignment_id = String(row.assignment_id);
  if (row.question_id != null) rec.question_id = String(row.question_id);
  if (row.gbrain_slug != null) rec.gbrain_slug = String(row.gbrain_slug);
  if (row.gbrain_lookup_key != null) rec.gbrain_lookup_key = String(row.gbrain_lookup_key);
  if (row.gbrain_source_id != null) rec.gbrain_source_id = String(row.gbrain_source_id);
  if (row.sender_agent_id != null) rec.sender_agent_id = String(row.sender_agent_id);
  if (row.recipient_agent_id != null) rec.recipient_agent_id = String(row.recipient_agent_id);
  if (row.peer_exchange_id != null) rec.peer_exchange_id = String(row.peer_exchange_id);
  if (row.thread_id != null) rec.thread_id = String(row.thread_id);
  if (row.policy_epoch != null) rec.policy_epoch = Number(row.policy_epoch);
  if (row.reason != null) rec.reason = String(row.reason);
  if (row.seq != null) rec.seq = Number(row.seq);
  if (row.prev_receipt_sha256 != null) rec.prev_receipt_sha256 = String(row.prev_receipt_sha256);
  if (row.receipt_sha256 != null) rec.receipt_sha256 = String(row.receipt_sha256);
  if (row.receipt_hmac_sha256 != null) rec.receipt_hmac_sha256 = String(row.receipt_hmac_sha256);
  return rec;
}

export function readSqliteAuditRecords(
  dbPath: string,
  filter?: { runId?: string; namespaceId?: string; limit?: number },
): RelayAuditRecord[] {
  const db = new Database(dbPath, { readonly: true });
  try {
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (filter?.runId !== undefined) {
      clauses.push('run_id = ?');
      params.push(filter.runId);
    }
    if (filter?.namespaceId !== undefined) {
      clauses.push('namespace_id = ?');
      params.push(filter.namespaceId);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const hasLimit = filter?.limit !== undefined && Number.isFinite(filter.limit) && filter.limit > 0;
    const limitClause = hasLimit ? 'LIMIT ?' : '';
    if (hasLimit) params.push(Math.floor(filter!.limit!));
    const rows = db.prepare(
      `SELECT * FROM ${RELAY_AUDIT_TABLE} ${where} ORDER BY COALESCE(seq, 0) ASC, ts_ms ASC, rowid ASC ${limitClause}`,
    ).all(...params) as Array<Record<string, unknown>>;
    return rows.map(rowToAuditRecord);
  } finally {
    db.close();
  }
}

const RESERVED_AUDIT_DB_BASENAMES = new Set(['relay.sqlite', 'relay-v2.sqlite']);

function lstatAuditPathOrNull(path: string) {
  try {
    return lstatSync(path);
  } catch (err: unknown) {
    if (err && typeof err === 'object' && 'code' in err && (err as { code?: string }).code === 'ENOENT') return null;
    throw err;
  }
}

export function createSqliteAuditWriter(dbPath: string): RelayAuditWriter {
  if (dbPath !== ':memory:') {
    const absPath = resolve(dbPath);
    if (RESERVED_AUDIT_DB_BASENAMES.has(basename(absPath).toLowerCase())) {
      throw new RangeError(`Refusing to alias reserved relay database name: ${basename(absPath)}`);
    }
    const parentDir = dirname(absPath);
    if (lstatAuditPathOrNull(parentDir) === null) {
      mkdirSync(parentDir, { recursive: true, mode: 0o700 });
      if (process.platform !== 'win32') chmodSync(parentDir, 0o700);
    }
    const canonicalDbPath = join(realpathSync(parentDir), basename(absPath));
    for (const candidate of [absPath, `${absPath}-wal`, `${absPath}-shm`, canonicalDbPath, `${canonicalDbPath}-wal`, `${canonicalDbPath}-shm`]) {
      if (lstatAuditPathOrNull(candidate)?.isSymbolicLink()) {
        throw new RangeError('Refusing symlinked relay audit database or WAL sidecar.');
      }
    }
  }
  const db = new Database(dbPath, { create: true });
  const tightenPerms = () => {
    if (dbPath === ':memory:' || process.platform === 'win32') return;
    for (const p of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
      try {
        if (lstatAuditPathOrNull(p)?.isSymbolicLink()) continue;
        chmodSync(p, 0o600);
      } catch { /* silent-read-ok: sidecar wal/shm may not exist yet */ }
    }
  };
  try {
    tightenPerms();
    const preExisting = db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`).get(RELAY_AUDIT_TABLE) as { name?: string } | null;
    if (preExisting) {
      const preCols = new Set(
        (db.query(`PRAGMA table_info(${RELAY_AUDIT_TABLE})`).all() as Array<{ name: string }>).map(c => c.name),
      );
      if (!preCols.has('event_id') || !preCols.has('namespace_id')) {
        throw new RangeError(`Refusing to mutate incompatible pre-existing '${RELAY_AUDIT_TABLE}' table lacking event_id/namespace_id.`);
      }
    }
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
        gbrain_lookup_key TEXT,
        gbrain_source_id TEXT,
        sender_agent_id TEXT,
        recipient_agent_id TEXT,
        peer_exchange_id TEXT,
        thread_id TEXT,
        policy_epoch INTEGER,
        reason TEXT,
        seq INTEGER,
        prev_receipt_sha256 TEXT,
        receipt_sha256 TEXT,
        receipt_hmac_sha256 TEXT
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
      ['gbrain_source_id', 'TEXT'],
      ['sender_agent_id', 'TEXT'],
      ['recipient_agent_id', 'TEXT'],
      ['peer_exchange_id', 'TEXT'],
      ['thread_id', 'TEXT'],
      ['policy_epoch', 'INTEGER'],
      ['reason', 'TEXT'],
      ['seq', 'INTEGER'],
      ['prev_receipt_sha256', 'TEXT'],
      ['receipt_sha256', 'TEXT'],
      ['receipt_hmac_sha256', 'TEXT'],
    ] as const) {
      if (!existingCols.has(col)) db.run(`ALTER TABLE ${RELAY_AUDIT_TABLE} ADD COLUMN ${col} ${def}`);
    }
    db.run(`CREATE INDEX IF NOT EXISTS idx_relay_audit_ns_ts ON ${RELAY_AUDIT_TABLE}(namespace_id, ts_ms)`);
    db.run(`CREATE INDEX IF NOT EXISTS idx_relay_audit_run_worker ON ${RELAY_AUDIT_TABLE}(run_id, assignment_id, worker_id)`);
    db.run(`CREATE INDEX IF NOT EXISTS idx_relay_audit_run_seq ON ${RELAY_AUDIT_TABLE}(run_id, seq)`);
    tightenPerms();
    const insertStmt = db.prepare(`
      INSERT OR IGNORE INTO ${RELAY_AUDIT_TABLE}
        (event_id, ts_ms, namespace_id, agent_id, worker_id, grant_id, token_sha256, tool, outcome, ok, status, code, latency_ms,
         result_bytes, byte_length, run_id, assignment_id, question_id, gbrain_slug, gbrain_lookup_key, gbrain_source_id,
         sender_agent_id, recipient_agent_id, peer_exchange_id, thread_id, policy_epoch, reason,
         seq, prev_receipt_sha256, receipt_sha256, receipt_hmac_sha256)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const tipByRunStmt = db.prepare(
      `SELECT seq, receipt_sha256 FROM ${RELAY_AUDIT_TABLE} WHERE run_id = ? AND seq IS NOT NULL AND receipt_sha256 IS NOT NULL ORDER BY seq DESC LIMIT 1`,
    );
    const tipGlobalStmt = db.prepare(
      `SELECT seq, receipt_sha256 FROM ${RELAY_AUDIT_TABLE} WHERE (run_id IS NULL OR run_id = '') AND seq IS NOT NULL AND receipt_sha256 IS NOT NULL ORDER BY seq DESC LIMIT 1`,
    );
    const insertTx = db.transaction((records: readonly RelayAuditRecord[]): RelayAuditRecord[] => {
      const ignored: RelayAuditRecord[] = [];
      for (const r of records) {
        const res = insertStmt.run(
          r.event_id, r.ts_ms, r.namespace_id, r.agent_id, r.worker_id, r.grant_id, r.token_sha256,
          r.tool, r.outcome, r.ok ? 1 : 0, r.status, r.code, r.latency_ms,
          r.result_bytes ?? null, r.byte_length ?? null,
          r.run_id ?? null, r.assignment_id ?? null, r.question_id ?? null,
          r.gbrain_slug ?? null, r.gbrain_lookup_key ?? null, r.gbrain_source_id ?? null,
          r.sender_agent_id ?? null, r.recipient_agent_id ?? null,
          r.peer_exchange_id ?? null, r.thread_id ?? null, r.policy_epoch ?? null, r.reason ?? null,
          r.seq ?? null, r.prev_receipt_sha256 ?? null, r.receipt_sha256 ?? null, r.receipt_hmac_sha256 ?? null,
        );
        if (res.changes === 0) ignored.push(r);
      }
      return ignored;
    });
    let closed = false;
    return {
      writeBatch(records) {
        if (records.length === 0) return;
        if (closed) return { ignored: [...records] };
        const ignored = insertTx(records);
        tightenPerms();
        return ignored.length > 0 ? { ignored } : undefined;
      },
      existingEventIds(eventIds: readonly string[]): Set<string> {
        const found = new Set<string>();
        if (closed || eventIds.length === 0) return found;
        const unique = [...new Set(eventIds)];
        const CHUNK = 400;
        for (let i = 0; i < unique.length; i += CHUNK) {
          const slice = unique.slice(i, i + CHUNK);
          const placeholders = slice.map(() => '?').join(', ');
          const rows = db.prepare(
            `SELECT event_id FROM ${RELAY_AUDIT_TABLE} WHERE event_id IN (${placeholders})`,
          ).all(...slice) as Array<{ event_id?: string }>;
          for (const row of rows) {
            if (typeof row.event_id === 'string') found.add(row.event_id);
          }
        }
        return found;
      },
      lastChainTipForStream(streamKey: string): AuditChainTip | null {
        if (closed) return null;
        const row = (streamKey === GLOBAL_STREAM_KEY
          ? tipGlobalStmt.get()
          : tipByRunStmt.get(streamKey.startsWith(RUN_STREAM_PREFIX) ? streamKey.slice(RUN_STREAM_PREFIX.length) : streamKey)) as
          | { seq?: number; receipt_sha256?: string }
          | null;
        if (!row || typeof row.seq !== 'number' || typeof row.receipt_sha256 !== 'string' || !SHA256_HEX_RE.test(row.receipt_sha256)) {
          return null;
        }
        return { seq: row.seq, receipt_sha256: row.receipt_sha256.toLowerCase() };
      },
      close() {
        if (closed) return;
        closed = true;
        try {
          insertStmt.finalize();
          tipByRunStmt.finalize();
          tipGlobalStmt.finalize();
          tightenPerms();
        } finally {
          db.close();
        }
      },
    };
  } catch (err) {
    try { db.close(); } catch { /* silent-read-ok: best-effort close before rethrowing init error */ }
    throw err;
  }
}

function sanitizeAuditRecord(entry: RelayAuditInput): RelayAuditRecord {
  const tokenSha = SHA256_HEX_RE.test(entry.token_sha256)
    ? entry.token_sha256.toLowerCase()
    : createHash('sha256').update(entry.token_sha256, 'utf8').digest('hex');
  const ok = entry.ok ?? (entry.outcome === 'allow');
  const status = entry.status ?? (ok ? 200 : 403);
  const byteLength = entry.byte_length ?? entry.result_bytes;
  const tsMs = typeof entry.ts_ms === 'number' && Number.isFinite(entry.ts_ms) ? Math.floor(entry.ts_ms) : Date.now();
  const runId = typeof entry.run_id === 'string' && entry.run_id.length > 0 ? entry.run_id : undefined;
  return {
    event_id: entry.event_id ?? randomBytes(16).toString('hex'),
    ts_ms: tsMs,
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
    ...(runId !== undefined ? { run_id: runId } : {}),
    ...(entry.assignment_id !== undefined ? { assignment_id: entry.assignment_id } : {}),
    ...(entry.question_id !== undefined ? { question_id: entry.question_id } : {}),
    ...(entry.gbrain_slug !== undefined ? { gbrain_slug: entry.gbrain_slug } : {}),
    ...(entry.gbrain_lookup_key !== undefined ? { gbrain_lookup_key: entry.gbrain_lookup_key } : {}),
    ...(entry.gbrain_source_id !== undefined ? { gbrain_source_id: entry.gbrain_source_id } : {}),
    ...(entry.sender_agent_id !== undefined ? { sender_agent_id: entry.sender_agent_id } : {}),
    ...(entry.recipient_agent_id !== undefined ? { recipient_agent_id: entry.recipient_agent_id } : {}),
    ...(entry.peer_exchange_id !== undefined ? { peer_exchange_id: entry.peer_exchange_id } : {}),
    ...(entry.thread_id !== undefined ? { thread_id: entry.thread_id } : {}),
    ...(entry.policy_epoch !== undefined && Number.isFinite(entry.policy_epoch) ? { policy_epoch: Math.floor(entry.policy_epoch) } : {}),
    ...(entry.reason !== undefined ? { reason: entry.reason } : {}),
  };
}

export function createRelayAuditSink(opts: RelayAuditSinkOptions): RelayAuditSink {
  const maxBatchSize = typeof opts.maxBatchSize === 'number' && Number.isFinite(opts.maxBatchSize) ? Math.max(1, Math.floor(opts.maxBatchSize)) : 64;
  const flushIntervalMs = typeof opts.flushIntervalMs === 'number' && Number.isFinite(opts.flushIntervalMs) ? Math.max(10, Math.floor(opts.flushIntervalMs)) : 250;
  const maxQueueSize = typeof opts.maxQueueSize === 'number' && Number.isFinite(opts.maxQueueSize) ? Math.max(maxBatchSize, Math.floor(opts.maxQueueSize)) : Math.max(maxBatchSize, 10_000);
  const hmacSecret = opts.hmacSecret;
  const canRecoverTips = typeof opts.writer.lastChainTipForStream === 'function';
  const queue: RelayAuditRecord[] = [];
  let timer: ReturnType<typeof setTimeout> | null = null;
  let draining: Promise<void> | null = null;
  let closingPromise: Promise<void> | null = null;
  let closed = false;
  let written = 0;
  let batches = 0;
  let dropped = 0;
  let errors = 0;
  let rejected = 0;
  let selfPeerRejected = 0;
  let lastSeq = 0;
  let lastReceiptSha256 = GENESIS_AUDIT_CHAIN_HASH;
  const droppedByRun = new Map<string, number>();
  let overflowDrops = 0;
  let overflowDropBloom: Uint32Array | null = null;
  const rejectedByCode = new Map<string, number>();
  const chainTipByStream = new Map<string, AuditChainTip>();

  const trackRejection = (entry: RelayAuditInput) => {
    if (entry.outcome !== 'deny' && entry.code !== 'SELF_PEER_FORBIDDEN') return;
    rejected++;
    const codeKey = rejectedByCode.has(entry.code) || rejectedByCode.size < MAX_REJECTED_CODES ? entry.code : '__overflow__';
    rejectedByCode.set(codeKey, (rejectedByCode.get(codeKey) ?? 0) + 1);
    if (entry.code === 'SELF_PEER_FORBIDDEN') selfPeerRejected++;
  };

  const commitStreamTip = (stream: string, tip: AuditChainTip): void => {
    if (chainTipByStream.has(stream)) {
      chainTipByStream.delete(stream);
    } else if (canRecoverTips && chainTipByStream.size >= MAX_TRACKED_STREAMS) {
      const oldest = chainTipByStream.keys().next().value;
      if (oldest !== undefined) chainTipByStream.delete(oldest);
    }
    chainTipByStream.set(stream, tip);
  };

  const readPersistedStreamTip = (stream: string): AuditChainTip => {
    const cached = chainTipByStream.get(stream);
    if (cached) return cached;
    if (opts.writer.lastChainTipForStream) {
      try {
        const persisted = opts.writer.lastChainTipForStream(stream);
        if (persisted && Number.isSafeInteger(persisted.seq) && persisted.seq >= 1 && SHA256_HEX_RE.test(persisted.receipt_sha256)) {
          return { seq: persisted.seq, receipt_sha256: persisted.receipt_sha256.toLowerCase() };
        }
      } catch { /* silent-read-ok: fallback to genesis tip if reader unavailable */ }
    }
    return { seq: 0, receipt_sha256: GENESIS_AUDIT_CHAIN_HASH };
  };

  const trackDrop = (entry: RelayAuditInput | RelayAuditRecord, reason: RelayAuditDropReason) => {
    dropped++;
    const rawKey = typeof entry.run_id === 'string' && entry.run_id.length > 0 ? entry.run_id : '__unbound__';
    if (rawKey !== '__overflow__' && (droppedByRun.has(rawKey) || droppedByRun.size < MAX_DROPPED_RUN_KEYS)) {
      droppedByRun.set(rawKey, (droppedByRun.get(rawKey) ?? 0) + 1);
    } else {
      overflowDrops++;
      if (!overflowDropBloom) overflowDropBloom = new Uint32Array(OVERFLOW_BLOOM_WORDS);
      markOverflowBloom(overflowDropBloom, rawKey);
    }
    if (opts.onDrop) {
      try { opts.onDrop(entry, reason); } catch { /* silent-read-ok: user drop callback errors must not break sink */ }
    }
  };

  const clearTimer = () => {
    if (timer !== null) { clearTimeout(timer); timer = null; }
  };

  const drainLoop = async (): Promise<void> => {
    while (queue.length > 0) {
      clearTimer();
      const rawBatch = queue.splice(0, maxBatchSize);
      let persistedDups: Set<string> | null = null;
      if (opts.writer.existingEventIds) {
        try {
          persistedDups = opts.writer.existingEventIds(rawBatch.map(r => r.event_id));
        } catch {
          persistedDups = null;
        }
      }
      const batchSeen = new Set<string>();
      const toChain: RelayAuditRecord[] = [];
      for (const rec of rawBatch) {
        if (batchSeen.has(rec.event_id) || persistedDups?.has(rec.event_id)) {
          trackDrop(rec, 'duplicate');
          continue;
        }
        batchSeen.add(rec.event_id);
        toChain.push(rec);
      }
      if (toChain.length === 0) continue;

      const stagedTips = new Map<string, AuditChainTip>();
      const chainedBatch: RelayAuditRecord[] = [];
      for (const raw of toChain) {
        const stream = streamKeyForRecord(raw);
        const prev = stagedTips.get(stream) ?? readPersistedStreamTip(stream);
        const rec: RelayAuditRecord = {
          ...raw,
          seq: prev.seq + 1,
          prev_receipt_sha256: prev.receipt_sha256,
        };
        rec.receipt_sha256 = computeAuditReceiptSha256(rec);
        if (hmacSecret !== undefined) {
          rec.receipt_hmac_sha256 = computeAuditReceiptHmac(rec.receipt_sha256, hmacSecret);
        }
        stagedTips.set(stream, { seq: rec.seq!, receipt_sha256: rec.receipt_sha256 });
        chainedBatch.push(rec);
      }

      try {
        const writeRes = await opts.writer.writeBatch(chainedBatch);
        const ignored = writeRes && Array.isArray(writeRes.ignored) ? writeRes.ignored : [];
        if (ignored.length > 0) {
          const ignoredIds = new Set(ignored.map(r => r.event_id));
          const ignoredStreams = new Set(ignored.map(r => streamKeyForRecord(r)));
          for (const [stream, tip] of stagedTips) {
            if (!ignoredStreams.has(stream)) {
              commitStreamTip(stream, tip);
            } else if (canRecoverTips) {
              chainTipByStream.delete(stream);
            } else {
              let lastGood: AuditChainTip | null = null;
              for (const rec of chainedBatch) {
                if (streamKeyForRecord(rec) !== stream) continue;
                if (ignoredIds.has(rec.event_id)) break;
                lastGood = { seq: rec.seq!, receipt_sha256: rec.receipt_sha256! };
              }
              if (lastGood) commitStreamTip(stream, lastGood);
            }
          }
          for (let i = chainedBatch.length - 1; i >= 0; i--) {
            const rec = chainedBatch[i]!;
            if (!ignoredIds.has(rec.event_id)) {
              lastSeq = rec.seq!;
              lastReceiptSha256 = rec.receipt_sha256!;
              break;
            }
          }
          written += Math.max(0, chainedBatch.length - ignored.length);
          for (const rec of ignored) trackDrop(rec, 'duplicate');
        } else {
          for (const [stream, tip] of stagedTips) {
            commitStreamTip(stream, tip);
          }
          const lastRec = chainedBatch[chainedBatch.length - 1]!;
          lastSeq = lastRec.seq!;
          lastReceiptSha256 = lastRec.receipt_sha256!;
          written += chainedBatch.length;
        }
        batches++;
      } catch (err) {
        errors++;
        for (const rec of chainedBatch) trackDrop(rec, 'write_error');
        if (opts.onError) {
          try { opts.onError(err); } catch { /* silent-read-ok: user error callback must not break sink */ }
        } else {
          process.stderr.write(`[gbrain relay_audit] writeBatch failed (${chainedBatch.length} records dropped): ${err instanceof Error ? err.message : String(err)}\n`);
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
      trackRejection(entry);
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
      return {
        queued: queue.length,
        written,
        batches,
        dropped,
        dropped_by_run: {
          ...Object.fromEntries(droppedByRun),
          ...(overflowDrops > 0 ? { __overflow__: overflowDrops } : {}),
        },
        errors,
        closed,
        rejected,
        rejected_by_code: Object.fromEntries(rejectedByCode),
        self_peer_rejected: selfPeerRejected,
        last_seq: lastSeq,
        last_receipt_sha256: lastReceiptSha256,
      };
    },
    droppedForRun(runId: string) {
      if (runId !== '__overflow__') {
        const exact = droppedByRun.get(runId);
        if (exact !== undefined) return exact;
      }
      if (overflowDrops > 0 && overflowDropBloom && testOverflowBloom(overflowDropBloom, runId)) {
        return overflowDrops;
      }
      return 0;
    },
  };
}
