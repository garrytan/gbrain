/**
 * Scoped MCP Audit Receipts — Deterministic LF-normalized excerpt verification receipts,
 * chunk-to-line mapping, and async-batched `relay_audit` sink (strictly
 * unexposed to MCP).
 */
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync } from 'node:fs';
import { appendFile, chmod, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { Database } from 'bun:sqlite';

export const RELAY_AUDIT_TABLE = 'relay_audit';
const RELAY_AUDIT_TOOL_RE = /(?:^|_)relay_audit(?:$|_)/i;

export interface LineSpan {
  line_start: number;
  line_end: number;
  excerpt: string;
  excerpt_sha256: string;
}

export interface DocumentLineIndex {
  normalized: string;
  lines: readonly string[];
  total_lines: number;
  line_byte_starts: readonly number[];
  sha256: string;
}

export interface ChunkLocatorInput {
  text?: string;
  byte_start?: number | null;
  byte_end?: number | null;
  line_start?: number | null;
  line_end?: number | null;
  occurrence?: number;
}

export interface ChunkLineMapping extends LineSpan {
  anchor: 'explicit_lines' | 'byte_span' | 'text_unique' | 'text_occurrence';
  ambiguous?: boolean;
}

export interface CitationReceipt {
  kind: 'page' | 'skill';
  slug?: string;
  qualified_id?: string;
  source_id?: string;
  revision: string;
  sha256: string;
  excerpt_sha256: string;
  line_start: number;
  line_end: number;
}

export interface CitationVerificationResult {
  valid: boolean;
  reason?: 'sha256_mismatch' | 'invalid_line_range' | 'excerpt_sha256_mismatch';
}

export interface RelayAuditRecord {
  event_id: string;
  ts_ms: number;
  namespace_id: string;
  agent_id: string;
  grant_id: string;
  token_sha256: string;
  tool: string;
  outcome: 'allow' | 'deny' | 'error';
  code: string;
  latency_ms: number;
  result_bytes?: number;
  citations?: CitationReceipt[];
}

export type RelayAuditInput = Omit<RelayAuditRecord, 'event_id' | 'ts_ms'> & {
  event_id?: string;
  ts_ms?: number;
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
  errors: number;
  closed: boolean;
}

export interface RelayAuditSink {
  record(entry: RelayAuditInput): boolean;
  flush(): Promise<void>;
  close(): Promise<void>;
  stats(): RelayAuditSinkStats;
}

export interface RelayAuditSinkOptions {
  writer: RelayAuditWriter;
  maxBatchSize?: number;
  flushIntervalMs?: number;
  maxQueueSize?: number;
  onError?: (err: unknown) => void;
}

/** Normalize CRLF and bare CR line endings to LF. */
export function normalizeLf(text: string): string {
  return text.replace(/\r\n|\r/g, '\n');
}

/** Lowercase hex SHA-256 over UTF-8 bytes of LF-normalized text. */
export function computeExcerptSha256(text: string): string {
  return createHash('sha256').update(normalizeLf(text), 'utf8').digest('hex');
}

/** Compute deterministic lock_sha256 over canonical LF-normalized skill content & metadata. */
export function computeSkillLockSha256(input: {
  qualified_id?: string;
  name: string;
  revision?: string;
  description: string;
  triggers: readonly string[];
  body: string;
}): string {
  const payload = JSON.stringify([
    input.qualified_id ?? '',
    input.name,
    input.revision ?? '',
    normalizeLf(input.description),
    input.triggers.map(normalizeLf),
    normalizeLf(input.body),
  ]);
  return createHash('sha256').update(payload, 'utf8').digest('hex');
}

/** True when a tool name attempts to access or mutate `relay_audit`. */
export function isRelayAuditToolName(name: string): boolean {
  return RELAY_AUDIT_TOOL_RE.test(name.trim());
}

/** Precompute 1-based line arrays and UTF-8 byte starts over LF-normalized text. */
export function buildDocumentLineIndex(text: string): DocumentLineIndex {
  const normalized = normalizeLf(text);
  const sha256 = createHash('sha256').update(normalized, 'utf8').digest('hex');
  if (normalized.length === 0) {
    return { normalized, lines: [], total_lines: 0, line_byte_starts: [], sha256 };
  }
  const trimmedTrailing = normalized.endsWith('\n') ? normalized.slice(0, -1) : normalized;
  const lines = trimmedTrailing.split('\n');
  const lineByteStarts: number[] = new Array(lines.length);
  let offset = 0;
  for (let i = 0; i < lines.length; i++) {
    lineByteStarts[i] = offset;
    offset += Buffer.byteLength(lines[i]!, 'utf8') + 1;
  }
  return { normalized, lines, total_lines: lines.length, line_byte_starts: lineByteStarts, sha256 };
}

/** Slice 1-based inclusive [lineStart..lineEnd] from a document or prebuilt index. */
export function sliceDocumentLines(
  indexOrText: DocumentLineIndex | string,
  lineStart: number,
  lineEnd: number,
): LineSpan | null {
  const idx = typeof indexOrText === 'string' ? buildDocumentLineIndex(indexOrText) : indexOrText;
  if (
    !Number.isSafeInteger(lineStart) || !Number.isSafeInteger(lineEnd) ||
    lineStart < 1 || lineEnd < lineStart || lineEnd > idx.total_lines
  ) {
    return null;
  }
  const excerpt = idx.lines.slice(lineStart - 1, lineEnd).join('\n');
  return {
    line_start: lineStart,
    line_end: lineEnd,
    excerpt,
    excerpt_sha256: computeExcerptSha256(excerpt),
  };
}

/** Count 1-based line number of raw byte offset (handling LF, CRLF, and lone CR identically). */
function rawLineAtByte(buf: Buffer, byteOffset: number): number {
  let line = 1;
  for (let i = 0; i < byteOffset; i++) {
    const b = buf[i];
    if (b === 0x0a) {
      line++;
    } else if (b === 0x0d && (i + 1 >= buf.length || buf[i + 1] !== 0x0a)) {
      line++;
    }
  }
  return line;
}

/** Map a raw UTF-8 byte range [byteStart, byteEnd) into 1-based inclusive line numbers and LF-normalized excerpt hash. */
export function mapByteSpanToLines(rawText: string, byteStart: number, byteEnd: number): LineSpan | null {
  const buf = Buffer.from(rawText, 'utf8');
  if (
    !Number.isSafeInteger(byteStart) || !Number.isSafeInteger(byteEnd) ||
    byteStart < 0 || byteEnd < byteStart || byteEnd > buf.length
  ) {
    return null;
  }
  if (buf.length === 0) return null;
  const lineStart = rawLineAtByte(buf, byteStart);
  const lastByte = byteEnd > byteStart ? byteEnd - 1 : byteStart;
  const lineEnd = rawLineAtByte(buf, lastByte);
  const excerpt = normalizeLf(buf.subarray(byteStart, byteEnd).toString('utf8'));
  return {
    line_start: lineStart,
    line_end: lineEnd,
    excerpt,
    excerpt_sha256: createHash('sha256').update(excerpt, 'utf8').digest('hex'),
  };
}

function charOffsetToLine(normalized: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset; i++) {
    if (normalized.charCodeAt(i) === 0x0a) line++;
  }
  return line;
}

/** Map a chunk (by explicit lines, UTF-8 byte span, or text match) into deterministic 1-based lines + excerpt_sha256. */
export function mapChunkToLines(documentText: string, chunk: ChunkLocatorInput): ChunkLineMapping | null {
  const idx = buildDocumentLineIndex(documentText);
  if (chunk.line_start != null && chunk.line_end != null) {
    const sliced = sliceDocumentLines(idx, chunk.line_start, chunk.line_end);
    return sliced ? { ...sliced, anchor: 'explicit_lines' } : null;
  }
  if (chunk.byte_start != null && chunk.byte_end != null) {
    const mapped = mapByteSpanToLines(documentText, chunk.byte_start, chunk.byte_end);
    return mapped ? { ...mapped, anchor: 'byte_span' } : null;
  }
  if (typeof chunk.text === 'string' && chunk.text.length > 0) {
    const needle = normalizeLf(chunk.text);
    const first = idx.normalized.indexOf(needle);
    if (first === -1) return null;
    const second = idx.normalized.indexOf(needle, first + 1);
    const targetOcc = chunk.occurrence ?? 0;
    if (!Number.isSafeInteger(targetOcc) || targetOcc < 0) return null;
    let at = first;
    for (let occ = 0; occ < targetOcc; occ++) {
      at = idx.normalized.indexOf(needle, at + 1);
      if (at === -1) return null;
    }
    const lineStart = charOffsetToLine(idx.normalized, at);
    const endIdx = at + needle.length - 1;
    const effectiveEnd = needle.endsWith('\n') && endIdx > at ? endIdx - 1 : endIdx;
    const lineEnd = charOffsetToLine(idx.normalized, effectiveEnd);
    return {
      line_start: lineStart,
      line_end: lineEnd,
      excerpt: needle,
      excerpt_sha256: createHash('sha256').update(needle, 'utf8').digest('hex'),
      anchor: second === -1 ? 'text_unique' : 'text_occurrence',
      ...(second !== -1 ? { ambiguous: true } : {}),
    };
  }
  return null;
}

/** Build a canonical citation receipt verifiable offline at $0 from the document text alone. */
export function buildCitationReceipt(params: {
  kind: 'page' | 'skill';
  slug?: string;
  qualified_id?: string;
  source_id?: string;
  revision: string;
  documentText: string;
  chunk: ChunkLocatorInput;
}): CitationReceipt | null {
  const idx = buildDocumentLineIndex(params.documentText);
  const mapped = mapChunkToLines(params.documentText, params.chunk);
  if (!mapped) return null;
  const canonical = sliceDocumentLines(idx, mapped.line_start, mapped.line_end);
  if (!canonical) return null;
  return {
    kind: params.kind,
    ...(params.slug !== undefined ? { slug: params.slug } : {}),
    ...(params.qualified_id !== undefined ? { qualified_id: params.qualified_id } : {}),
    ...(params.source_id !== undefined ? { source_id: params.source_id } : {}),
    revision: params.revision,
    sha256: idx.sha256,
    excerpt_sha256: canonical.excerpt_sha256,
    line_start: canonical.line_start,
    line_end: canonical.line_end,
  };
}

/** Verify a citation receipt against raw document text (CRLF/CR/LF agnostic). */
export function verifyCitationReceipt(documentText: string, receipt: CitationReceipt): CitationVerificationResult {
  const idx = buildDocumentLineIndex(documentText);
  if (idx.sha256 !== receipt.sha256) return { valid: false, reason: 'sha256_mismatch' };
  const slice = sliceDocumentLines(idx, receipt.line_start, receipt.line_end);
  if (!slice) return { valid: false, reason: 'invalid_line_range' };
  if (slice.excerpt_sha256 !== receipt.excerpt_sha256) return { valid: false, reason: 'excerpt_sha256_mismatch' };
  return { valid: true };
}

/** Async buffered NDJSON writer for relay_audit (mode 0600, no per-event fsync). */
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
      if (process.platform !== 'win32') {
        await chmod(filePath, 0o600).catch(() => {});
      }
    },
  };
}

/** Isolated 0600 SQLite WAL writer for relay_audit (synchronous=NORMAL, decoupled from synchronous=FULL). */
export function createSqliteAuditWriter(dbPath: string): RelayAuditWriter {
  mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
  const db = new Database(dbPath, { create: true });
  const tightenPerms = () => {
    if (process.platform === 'win32') return;
    for (const p of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
      try { chmodSync(p, 0o600); } catch { /* sidecar may not exist yet */ }
    }
  };
  tightenPerms();
  const initStatements = [
    'PRAGMA journal_mode = WAL',
    'PRAGMA synchronous = NORMAL',
    'PRAGMA busy_timeout = 5000',
    'PRAGMA wal_autocheckpoint = 1000',
    `CREATE TABLE IF NOT EXISTS ${RELAY_AUDIT_TABLE} (
      event_id TEXT PRIMARY KEY,
      ts_ms INTEGER NOT NULL,
      namespace_id TEXT NOT NULL,
      agent_id TEXT NOT NULL,
      grant_id TEXT NOT NULL,
      token_sha256 TEXT NOT NULL,
      tool TEXT NOT NULL,
      outcome TEXT NOT NULL,
      code TEXT NOT NULL,
      latency_ms INTEGER NOT NULL,
      result_bytes INTEGER,
      citations_json TEXT
    )`,
    `CREATE INDEX IF NOT EXISTS idx_relay_audit_ns_ts ON ${RELAY_AUDIT_TABLE}(namespace_id, ts_ms)`,
  ];
  for (const stmt of initStatements) db.run(stmt);
  tightenPerms();
  const insertStmt = db.prepare(`
    INSERT OR IGNORE INTO ${RELAY_AUDIT_TABLE}
      (event_id, ts_ms, namespace_id, agent_id, grant_id, token_sha256, tool, outcome, code, latency_ms, result_bytes, citations_json)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const insertTx = db.transaction((records: readonly RelayAuditRecord[]) => {
    for (const r of records) {
      insertStmt.run(
        r.event_id,
        r.ts_ms,
        r.namespace_id,
        r.agent_id,
        r.grant_id,
        r.token_sha256,
        r.tool,
        r.outcome,
        r.code,
        r.latency_ms,
        r.result_bytes ?? null,
        r.citations ? JSON.stringify(r.citations) : null,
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
}

function sanitizeAuditRecord(entry: RelayAuditInput): RelayAuditRecord {
  const tokenSha = /^[0-9a-f]{64}$/i.test(entry.token_sha256)
    ? entry.token_sha256.toLowerCase()
    : createHash('sha256').update(entry.token_sha256, 'utf8').digest('hex');
  return {
    event_id: entry.event_id ?? randomBytes(16).toString('hex'),
    ts_ms: entry.ts_ms ?? Date.now(),
    namespace_id: entry.namespace_id,
    agent_id: entry.agent_id,
    grant_id: entry.grant_id,
    token_sha256: tokenSha,
    tool: entry.tool,
    outcome: entry.outcome,
    code: entry.code,
    latency_ms: Math.max(0, Math.round(entry.latency_ms)),
    ...(entry.result_bytes !== undefined ? { result_bytes: entry.result_bytes } : {}),
    ...(entry.citations && entry.citations.length > 0 ? { citations: entry.citations } : {}),
  };
}

/** Async-batched relay_audit sink with deterministic flush() and close(). */
export function createRelayAuditSink(opts: RelayAuditSinkOptions): RelayAuditSink {
  const maxBatchSize = Math.max(1, opts.maxBatchSize ?? 64);
  const flushIntervalMs = Math.max(10, opts.flushIntervalMs ?? 250);
  const maxQueueSize = Math.max(maxBatchSize, opts.maxQueueSize ?? 10_000);
  const queue: RelayAuditRecord[] = [];
  let timer: ReturnType<typeof setTimeout> | null = null;
  let draining: Promise<void> | null = null;
  let closed = false;
  let written = 0;
  let batches = 0;
  let dropped = 0;
  let errors = 0;

  const clearTimer = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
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
        dropped += batch.length;
        if (opts.onError) {
          try { opts.onError(err); } catch { /* never let observer error crash drain */ }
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

  let closingPromise: Promise<void> | null = null;

  return {
    record(entry) {
      if (closed) {
        dropped++;
        return false;
      }
      if (queue.length >= maxQueueSize) {
        dropped++;
        return false;
      }
      queue.push(sanitizeAuditRecord(entry));
      if (queue.length >= maxBatchSize) {
        void startDrain();
      } else {
        scheduleTimer();
      }
      return true;
    },
    async flush() {
      clearTimer();
      while (queue.length > 0 || draining !== null) {
        await startDrain();
      }
    },
    close() {
      if (closingPromise) return closingPromise;
      closed = true;
      clearTimer();
      closingPromise = (async () => {
        try {
          while (queue.length > 0 || draining !== null) {
            await startDrain();
          }
        } finally {
          await opts.writer.close?.();
        }
      })();
      return closingPromise;
    },
    stats() {
      return { queued: queue.length, written, batches, dropped, errors, closed };
    },
  };
}
