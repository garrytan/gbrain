/**
 * Scoped MCP Audit Receipts — Unexposed server-side async-batched `relay_audit`
 * sink bound to (run_id, assignment_id, question_id, worker_id) per GSKI-323,
 * tamper-evident hash chaining (+ optional HMAC), distinct-peer identities,
 * rejection/drop counters, and LF-normalized SHA-256 excerpt hashing.
 */
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { chmodSync, closeSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, realpathSync } from 'node:fs';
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

export interface AuditAppendChainedResult {
  written: RelayAuditRecord[];
  ignored: RelayAuditRecord[];
}

export interface RelayAuditWriter {
  writeBatch(records: readonly RelayAuditRecord[]): Promise<void | AuditWriteBatchResult> | void | AuditWriteBatchResult;
  appendChainedBatch?(
    rawRecords: readonly RelayAuditRecord[],
    opts?: { hmacSecret?: string | Buffer },
  ): Promise<AuditAppendChainedResult> | AuditAppendChainedResult;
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

function chainAuditRecord(
  raw: RelayAuditRecord,
  prev: AuditChainTip,
  hmacSecret?: string | Buffer,
): RelayAuditRecord {
  const rec: RelayAuditRecord = {
    ...raw,
    seq: prev.seq + 1,
    prev_receipt_sha256: prev.receipt_sha256,
  };
  rec.receipt_sha256 = computeAuditReceiptSha256(rec);
  if (hmacSecret !== undefined) {
    rec.receipt_hmac_sha256 = computeAuditReceiptHmac(rec.receipt_sha256, hmacSecret);
  }
  return rec;
}

function isEnoent(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' && 'code' in err && (err as { code?: string }).code === 'ENOENT');
}

function lstatAuditPathOrNull(path: string) {
  try {
    return lstatSync(path);
  } catch (err: unknown) {
    if (isEnoent(err)) return null;
    throw err;
  }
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

function fileNeedsLeadingNewline(absPath: string): boolean {
  let fd: number | null = null;
  try {
    const st = lstatAuditPathOrNull(absPath);
    if (!st || st.size === 0 || st.isSymbolicLink() || !st.isFile()) return false;
    fd = openSync(absPath, 'r');
    const buf = Buffer.allocUnsafe(1);
    const n = readSync(fd, buf, 0, 1, st.size - 1);
    return n === 1 && buf[0] !== 0x0a;
  } catch (err: unknown) {
    if (isEnoent(err)) return false;
    throw err;
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

export function createNdjsonAuditWriter(filePath: string): RelayAuditWriter {
  const absPath = resolve(filePath);
  const assertSafeNdjsonPath = (): void => {
    if (lstatAuditPathOrNull(absPath)?.isSymbolicLink()) {
      throw new RangeError('Refusing symlinked NDJSON audit log path.');
    }
    const parentDir = dirname(absPath);
    if (lstatAuditPathOrNull(parentDir) !== null) {
      const canonicalPath = join(realpathSync(parentDir), basename(absPath));
      if (lstatAuditPathOrNull(canonicalPath)?.isSymbolicLink()) {
        throw new RangeError('Refusing symlinked NDJSON audit log path.');
      }
    }
  };
  assertSafeNdjsonPath();

  let initialized = false;
  let checkTrailingNewline = true;
  let tipsLoaded = false;
  let tipsEvicted = false;
  let evictedTipBloom: Uint32Array | null = null;
  const persistedTips = new Map<string, AuditChainTip>();
  let writeQueue: Promise<void> = Promise.resolve();
  const enqueue = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = writeQueue.then(fn, fn);
    writeQueue = next.then(() => undefined, () => undefined);
    return next;
  };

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
    assertSafeNdjsonPath();
    let content: string;
    try {
      content = readFileSync(absPath, 'utf8');
    } catch (err: unknown) {
      if (isEnoent(err)) return null;
      throw err;
    }
    let found: AuditChainTip | null = null;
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
    if (targetStream !== undefined && found) {
      setBoundedTip(targetStream, found);
    }
    return found;
  };

  const ensureTipsLoaded = (): void => {
    if (tipsLoaded) return;
    scanFileForTips();
    tipsLoaded = true;
  };

  const lookupTip = (streamKey: string): AuditChainTip | null => {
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
  };
  const writeBatchImpl = async (records: readonly RelayAuditRecord[]): Promise<void> => {
    if (records.length === 0) return;
    if (!initialized) {
      await mkdir(dirname(absPath), { recursive: true, mode: 0o700 });
      initialized = true;
    }
    assertSafeNdjsonPath();
    const prefix = checkTrailingNewline && fileNeedsLeadingNewline(absPath) ? '\n' : '';
    const payload = prefix + records.map(r => JSON.stringify(r)).join('\n') + '\n';
    try {
      await appendFile(absPath, payload, { encoding: 'utf8', mode: 0o600 });
      checkTrailingNewline = false;
      if (process.platform !== 'win32' && !lstatAuditPathOrNull(absPath)?.isSymbolicLink()) {
        await chmod(absPath, 0o600).catch(() => {});
      }
    } catch (err) {
      persistedTips.clear();
      tipsLoaded = false;
      tipsEvicted = false;
      evictedTipBloom = null;
      checkTrailingNewline = true;
      throw err;
    }
    if (tipsLoaded) {
      for (const r of records) {
        if (typeof r.seq === 'number' && Number.isSafeInteger(r.seq) && r.seq >= 1 && typeof r.receipt_sha256 === 'string' && SHA256_HEX_RE.test(r.receipt_sha256)) {
          setBoundedTip(streamKeyForRecord(r), { seq: r.seq, receipt_sha256: r.receipt_sha256.toLowerCase() });
        }
      }
    }
  };
  return {
    writeBatch: (records) => enqueue(() => writeBatchImpl(records)),
    appendChainedBatch: (records, opts) => enqueue(async () => {
      const tipsByStream = new Map<string, AuditChainTip>();
      const batchSeen = new Set<string>();
      const written: RelayAuditRecord[] = [];
      const ignored: RelayAuditRecord[] = [];
      for (const rec of records) {
        if (batchSeen.has(rec.event_id)) { ignored.push(rec); continue; }
        batchSeen.add(rec.event_id);
        const stream = streamKeyForRecord(rec);
        const cur = tipsByStream.get(stream) ?? lookupTip(stream) ?? { seq: 0, receipt_sha256: GENESIS_AUDIT_CHAIN_HASH };
        const chained = chainAuditRecord(rec, cur, opts?.hmacSecret);
        written.push(chained);
        tipsByStream.set(stream, { seq: chained.seq!, receipt_sha256: chained.receipt_sha256! });
      }
      if (written.length > 0) await writeBatchImpl(written);
      return { written, ignored };
    }),
    lastChainTipForStream: lookupTip,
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
const FOREIGN_AUDIT_MARKER_TABLES = [
  'relay_tokens',
  'relay_requests',
  'relay_v2_grants',
  'relay_v2_sessions',
  'relay_v2_mailbox_routes',
  'pages',
  'oauth_clients',
] as const;

function assertSafeAuditDbPath(dbPath: string): void {
  if (dbPath === ':memory:') return;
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

function initSqliteAuditSchema(db: Database): void {
  const existingTables = new Set(
    (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map(r => r.name),
  );
  for (const marker of FOREIGN_AUDIT_MARKER_TABLES) {
    if (existingTables.has(marker)) {
      throw new RangeError(`Refusing to open foreign database containing table '${marker}'.`);
    }
  }
  if (existingTables.has(RELAY_AUDIT_TABLE)) {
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
  db.run(`CREATE UNIQUE INDEX IF NOT EXISTS idx_relay_audit_stream_seq_uniq ON ${RELAY_AUDIT_TABLE}(COALESCE(run_id, ''), seq) WHERE seq IS NOT NULL`);
}

export function createSqliteAuditWriter(dbPath: string): RelayAuditWriter {
  assertSafeAuditDbPath(dbPath);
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
    initSqliteAuditSchema(db);
    tightenPerms();
    const insertStmt = db.prepare(`
      INSERT INTO ${RELAY_AUDIT_TABLE}
        (event_id, ts_ms, namespace_id, agent_id, worker_id, grant_id, token_sha256, tool, outcome, ok, status, code, latency_ms,
         result_bytes, byte_length, run_id, assignment_id, question_id, gbrain_slug, gbrain_lookup_key, gbrain_source_id,
         sender_agent_id, recipient_agent_id, peer_exchange_id, thread_id, policy_epoch, reason,
         seq, prev_receipt_sha256, receipt_sha256, receipt_hmac_sha256)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(event_id) DO NOTHING
    `);
    const tipByRunStmt = db.prepare(
      `SELECT seq, receipt_sha256 FROM ${RELAY_AUDIT_TABLE} WHERE run_id = ? AND seq IS NOT NULL ORDER BY seq DESC LIMIT 1`,
    );
    const tipGlobalStmt = db.prepare(
      `SELECT seq, receipt_sha256 FROM ${RELAY_AUDIT_TABLE} WHERE COALESCE(run_id, '') = '' AND seq IS NOT NULL ORDER BY seq DESC LIMIT 1`,
    );
    const insertOne = (r: RelayAuditRecord) => insertStmt.run(
      r.event_id, r.ts_ms, r.namespace_id, r.agent_id, r.worker_id, r.grant_id, r.token_sha256,
      r.tool, r.outcome, r.ok ? 1 : 0, r.status, r.code, r.latency_ms,
      r.result_bytes ?? null, r.byte_length ?? null,
      r.run_id && r.run_id.length > 0 ? r.run_id : null, r.assignment_id ?? null, r.question_id ?? null,
      r.gbrain_slug ?? null, r.gbrain_lookup_key ?? null, r.gbrain_source_id ?? null,
      r.sender_agent_id ?? null, r.recipient_agent_id ?? null,
      r.peer_exchange_id ?? null, r.thread_id ?? null, r.policy_epoch ?? null, r.reason ?? null,
      r.seq ?? null, r.prev_receipt_sha256 ?? null, r.receipt_sha256 ?? null, r.receipt_hmac_sha256 ?? null,
    );
    const queryExistingEventIds = (eventIds: readonly string[]): Set<string> => {
      const found = new Set<string>();
      if (eventIds.length === 0) return found;
      const unique = [...new Set(eventIds)];
      const CHUNK = 400;
      for (let i = 0; i < unique.length; i += CHUNK) {
        const slice = unique.slice(i, i + CHUNK);
        const placeholders = slice.map(() => '?').join(', ');
        const stmt = db.prepare(`SELECT event_id FROM ${RELAY_AUDIT_TABLE} WHERE event_id IN (${placeholders})`);
        try {
          const rows = stmt.all(...slice) as Array<{ event_id?: string }>;
          for (const row of rows) {
            if (typeof row.event_id === 'string') found.add(row.event_id);
          }
        } finally {
          stmt.finalize();
        }
      }
      return found;
    };
    const queryStreamTip = (streamKey: string): AuditChainTip | null => {
      const row = (streamKey === GLOBAL_STREAM_KEY
        ? tipGlobalStmt.get()
        : tipByRunStmt.get(streamKey.startsWith(RUN_STREAM_PREFIX) ? streamKey.slice(RUN_STREAM_PREFIX.length) : streamKey)) as
        | { seq?: number; receipt_sha256?: string }
        | null;
      if (!row) return null;
      if (typeof row.seq !== 'number' || !Number.isSafeInteger(row.seq) || row.seq < 1 || typeof row.receipt_sha256 !== 'string' || !SHA256_HEX_RE.test(row.receipt_sha256)) {
        throw new RangeError('Corrupted audit chain tip in SQLite.');
      }
      return { seq: row.seq, receipt_sha256: row.receipt_sha256.toLowerCase() };
    };
    const runImmediateTx = <T>(fn: () => T): T => {
      db.run('BEGIN IMMEDIATE');
      try {
        const result = fn();
        db.run('COMMIT');
        return result;
      } catch (err) {
        try { db.run('ROLLBACK'); } catch { /* silent-read-ok: best-effort rollback before rethrowing */ }
        throw err;
      }
    };
    let closed = false;
    const assertOpen = () => {
      if (closed) throw new RangeError('SQLite audit writer is closed');
    };
    return {
      writeBatch(records) {
        assertOpen();
        if (records.length === 0) return;
        const ignored = runImmediateTx(() => {
          const out: RelayAuditRecord[] = [];
          for (const r of records) {
            if (insertOne(r).changes === 0) out.push(r);
          }
          return out;
        });
        tightenPerms();
        return ignored.length > 0 ? { ignored } : undefined;
      },
      appendChainedBatch(rawRecords, opts) {
        assertOpen();
        if (rawRecords.length === 0) return { written: [], ignored: [] };
        const result = runImmediateTx(() => {
          const existingIds = queryExistingEventIds(rawRecords.map(r => r.event_id));
          const batchSeen = new Set<string>();
          const liveTips = new Map<string, AuditChainTip>();
          const writtenRecs: RelayAuditRecord[] = [];
          const ignoredRecs: RelayAuditRecord[] = [];
          for (const raw of rawRecords) {
            if (batchSeen.has(raw.event_id) || existingIds.has(raw.event_id)) {
              ignoredRecs.push(raw);
              continue;
            }
            batchSeen.add(raw.event_id);
            const stream = streamKeyForRecord(raw);
            const prev = liveTips.get(stream) ?? queryStreamTip(stream) ?? { seq: 0, receipt_sha256: GENESIS_AUDIT_CHAIN_HASH };
            const rec = chainAuditRecord(raw, prev, opts?.hmacSecret);
            if (insertOne(rec).changes === 0) {
              ignoredRecs.push(raw);
              continue;
            }
            liveTips.set(stream, { seq: rec.seq!, receipt_sha256: rec.receipt_sha256! });
            writtenRecs.push(rec);
          }
          return { written: writtenRecs, ignored: ignoredRecs };
        });
        tightenPerms();
        return result;
      },
      existingEventIds(eventIds: readonly string[]): Set<string> {
        assertOpen();
        return queryExistingEventIds(eventIds);
      },
      lastChainTipForStream(streamKey: string): AuditChainTip | null {
        assertOpen();
        return queryStreamTip(streamKey);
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

function wellFormedStr(v: string): string {
  return v.toWellFormed();
}

function sanitizeAuditRecord(entry: RelayAuditInput): RelayAuditRecord {
  const tokenSha = SHA256_HEX_RE.test(entry.token_sha256)
    ? entry.token_sha256.toLowerCase()
    : createHash('sha256').update(wellFormedStr(entry.token_sha256), 'utf8').digest('hex');
  const ok = entry.ok ?? (entry.outcome === 'allow');
  const status = entry.status ?? (ok ? 200 : 403);
  const byteLength = entry.byte_length ?? entry.result_bytes;
  const tsMs = typeof entry.ts_ms === 'number' && Number.isFinite(entry.ts_ms) ? Math.floor(entry.ts_ms) : Date.now();
  const runId = typeof entry.run_id === 'string' && entry.run_id.length > 0 ? wellFormedStr(entry.run_id) : undefined;
  return {
    event_id: entry.event_id !== undefined ? wellFormedStr(entry.event_id) : randomBytes(16).toString('hex'),
    ts_ms: tsMs,
    namespace_id: wellFormedStr(entry.namespace_id),
    agent_id: wellFormedStr(entry.agent_id),
    worker_id: wellFormedStr(entry.worker_id ?? entry.agent_id),
    grant_id: wellFormedStr(entry.grant_id),
    token_sha256: tokenSha,
    tool: wellFormedStr(entry.tool),
    outcome: entry.outcome,
    ok,
    status,
    code: wellFormedStr(entry.code),
    latency_ms: Number.isFinite(entry.latency_ms) ? Math.max(0, Math.round(entry.latency_ms)) : 0,
    ...(entry.result_bytes !== undefined ? { result_bytes: entry.result_bytes } : {}),
    ...(byteLength !== undefined ? { byte_length: byteLength } : {}),
    ...(runId !== undefined ? { run_id: runId } : {}),
    ...(entry.assignment_id !== undefined ? { assignment_id: wellFormedStr(entry.assignment_id) } : {}),
    ...(entry.question_id !== undefined ? { question_id: wellFormedStr(entry.question_id) } : {}),
    ...(entry.gbrain_slug !== undefined ? { gbrain_slug: wellFormedStr(entry.gbrain_slug) } : {}),
    ...(entry.gbrain_lookup_key !== undefined ? { gbrain_lookup_key: wellFormedStr(entry.gbrain_lookup_key) } : {}),
    ...(entry.gbrain_source_id !== undefined ? { gbrain_source_id: wellFormedStr(entry.gbrain_source_id) } : {}),
    ...(entry.sender_agent_id !== undefined ? { sender_agent_id: wellFormedStr(entry.sender_agent_id) } : {}),
    ...(entry.recipient_agent_id !== undefined ? { recipient_agent_id: wellFormedStr(entry.recipient_agent_id) } : {}),
    ...(entry.peer_exchange_id !== undefined ? { peer_exchange_id: wellFormedStr(entry.peer_exchange_id) } : {}),
    ...(entry.thread_id !== undefined ? { thread_id: wellFormedStr(entry.thread_id) } : {}),
    ...(entry.policy_epoch !== undefined && Number.isFinite(entry.policy_epoch) ? { policy_epoch: Math.floor(entry.policy_epoch) } : {}),
    ...(entry.reason !== undefined ? { reason: wellFormedStr(entry.reason) } : {}),
  };
}

function selectAuditBatchCount(
  queue: readonly RelayAuditRecord[],
  head: number,
  maxBatchSize: number,
  singlePerStream: boolean,
): number {
  const limit = Math.min(queue.length - head, maxBatchSize);
  if (!singlePerStream) return limit;
  const batchStreams = new Set<string>();
  let count = 0;
  for (let i = 0; i < limit; i++) {
    const stream = streamKeyForRecord(queue[head + i]!);
    if (batchStreams.has(stream)) break;
    batchStreams.add(stream);
    count++;
  }
  return count;
}

function matchIgnoredAuditRecords(
  chainedBatch: readonly RelayAuditRecord[],
  ignored: readonly RelayAuditRecord[],
): { ignoredIds: Set<string>; ignoredStreams: Set<string>; ignoredMatched: RelayAuditRecord[] } {
  const batchById = new Map(chainedBatch.map(r => [r.event_id, r]));
  const ignoredIds = new Set<string>();
  const ignoredStreams = new Set<string>();
  const ignoredMatched: RelayAuditRecord[] = [];
  for (const rec of ignored) {
    const matched = batchById.get(rec.event_id);
    if (!matched || ignoredIds.has(rec.event_id)) continue;
    ignoredIds.add(rec.event_id);
    ignoredStreams.add(streamKeyForRecord(matched));
    ignoredMatched.push(matched);
  }
  return { ignoredIds, ignoredStreams, ignoredMatched };
}

export function createRelayAuditSink(opts: RelayAuditSinkOptions): RelayAuditSink {
  const maxBatchSize = typeof opts.maxBatchSize === 'number' && Number.isFinite(opts.maxBatchSize) ? Math.max(1, Math.floor(opts.maxBatchSize)) : 64;
  const flushIntervalMs = typeof opts.flushIntervalMs === 'number' && Number.isFinite(opts.flushIntervalMs) ? Math.max(10, Math.floor(opts.flushIntervalMs)) : 250;
  const maxQueueSize = typeof opts.maxQueueSize === 'number' && Number.isFinite(opts.maxQueueSize) ? Math.max(maxBatchSize, Math.floor(opts.maxQueueSize)) : Math.max(maxBatchSize, 10_000);
  const hmacSecret = opts.hmacSecret;
  const canRecoverTips = typeof opts.writer.lastChainTipForStream === 'function';
  const queue: RelayAuditRecord[] = [];
  let queueHead = 0;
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

  const queueLength = () => queue.length - queueHead;
  const dequeueBatch = (): RelayAuditRecord[] => {
    const count = selectAuditBatchCount(queue, queueHead, maxBatchSize, !opts.writer.appendChainedBatch);
    const batch = queue.slice(queueHead, queueHead + count);
    queueHead += count;
    if (queueHead >= queue.length) {
      queue.length = 0;
      queueHead = 0;
    } else if (queueHead >= 1024 && queueHead * 2 >= queue.length) {
      queue.splice(0, queueHead);
      queueHead = 0;
    }
    return batch;
  };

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
      const persisted = opts.writer.lastChainTipForStream(stream);
      if (persisted !== null) {
        if (!Number.isSafeInteger(persisted.seq) || persisted.seq < 1 || !SHA256_HEX_RE.test(persisted.receipt_sha256)) {
          throw new RangeError('Invalid persisted audit chain tip.');
        }
        return { seq: persisted.seq, receipt_sha256: persisted.receipt_sha256.toLowerCase() };
      }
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

  const reportDrainError = (err: unknown, droppedCount: number) => {
    if (opts.onError) {
      try { opts.onError(err); } catch { /* silent-read-ok: user error callback must not break sink */ }
    } else {
      process.stderr.write(`[gbrain relay_audit] writeBatch failed (${droppedCount} records dropped): ${err instanceof Error ? err.message : String(err)}\n`);
    }
  };

  const clearTimer = () => {
    if (timer !== null) { clearTimeout(timer); timer = null; }
  };

  const drainLoop = async (): Promise<void> => {
    while (queueLength() > 0) {
      clearTimer();
      const rawBatch = dequeueBatch();
      if (opts.writer.appendChainedBatch) {
        try {
          const res = await opts.writer.appendChainedBatch(
            rawBatch,
            hmacSecret !== undefined ? { hmacSecret } : undefined,
          );
          for (const rec of res.written) {
            commitStreamTip(streamKeyForRecord(rec), { seq: rec.seq!, receipt_sha256: rec.receipt_sha256! });
          }
          if (res.written.length > 0) {
            const lastRec = res.written[res.written.length - 1]!;
            lastSeq = lastRec.seq!;
            lastReceiptSha256 = lastRec.receipt_sha256!;
            written += res.written.length;
            batches++;
          }
          for (const rec of res.ignored) trackDrop(rec, 'duplicate');
        } catch (err) {
          errors++;
          for (const rec of rawBatch) trackDrop(rec, 'write_error');
          reportDrainError(err, rawBatch.length);
        }
        continue;
      }

      let pendingDrop: RelayAuditRecord[] = rawBatch;
      const stagedTips = new Map<string, AuditChainTip>();
      let writeAttempted = false;
      try {
        const persistedDups = opts.writer.existingEventIds
          ? opts.writer.existingEventIds(rawBatch.map(r => r.event_id))
          : null;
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
        pendingDrop = toChain;

        const chainedBatch: RelayAuditRecord[] = [];
        for (const raw of toChain) {
          const stream = streamKeyForRecord(raw);
          const prev = stagedTips.get(stream) ?? readPersistedStreamTip(stream);
          const rec = chainAuditRecord(raw, prev, hmacSecret);
          stagedTips.set(stream, { seq: rec.seq!, receipt_sha256: rec.receipt_sha256! });
          chainedBatch.push(rec);
        }
        pendingDrop = chainedBatch;

        writeAttempted = true;
        const writeRes = await opts.writer.writeBatch(chainedBatch);
        const ignored = writeRes && Array.isArray(writeRes.ignored) ? writeRes.ignored : [];
        if (ignored.length > 0) {
          const { ignoredIds, ignoredStreams, ignoredMatched } = matchIgnoredAuditRecords(chainedBatch, ignored);
          for (const [stream, tip] of stagedTips) {
            if (!ignoredStreams.has(stream)) {
              commitStreamTip(stream, tip);
            } else if (canRecoverTips) {
              chainTipByStream.delete(stream);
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
          written += Math.max(0, chainedBatch.length - ignoredMatched.length);
          for (const rec of ignoredMatched) trackDrop(rec, 'duplicate');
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
        if (writeAttempted && canRecoverTips) {
          for (const stream of stagedTips.keys()) chainTipByStream.delete(stream);
        }
        errors++;
        for (const rec of pendingDrop) trackDrop(rec, 'write_error');
        reportDrainError(err, pendingDrop.length);
      }
    }
  };

  const startDrain = (): Promise<void> => {
    if (!draining) {
      draining = drainLoop().finally(() => {
        draining = null;
        if (queueLength() > 0 && !closed) scheduleTimer();
      });
    }
    return draining;
  };

  const scheduleTimer = () => {
    if (timer !== null || closed) return;
    timer = setTimeout(() => {
      timer = null;
      if (queueLength() > 0) void startDrain();
    }, flushIntervalMs);
    timer.unref?.();
  };

  return {
    record(entry) {
      trackRejection(entry);
      if (closed || queueLength() >= maxQueueSize) {
        trackDrop(entry, closed ? 'closed' : 'queue_full');
        return false;
      }
      queue.push(sanitizeAuditRecord(entry));
      if (queueLength() >= maxBatchSize) void startDrain();
      else scheduleTimer();
      return true;
    },
    async flush() {
      clearTimer();
      while (queueLength() > 0 || draining !== null) await startDrain();
    },
    close() {
      if (closingPromise) return closingPromise;
      closed = true;
      clearTimer();
      closingPromise = (async () => {
        try {
          while (queueLength() > 0 || draining !== null) await startDrain();
        } finally {
          await opts.writer.close?.();
        }
      })();
      return closingPromise;
    },
    stats() {
      return {
        queued: queueLength(),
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
