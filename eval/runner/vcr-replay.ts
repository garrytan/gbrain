/**
 * VCR saved-tool-response record/replay cassette engine (R149).
 *
 * Records tool calls to a tamper-evident JSONL cassette carrying:
 *   - Header record (schema version, cassette_id, namespace, metadata)
 *   - Entry records (seq, occurrence, tool, canonical args, request_sha256,
 *     verbatim response or error, response_sha256, latency_ms, recorded_at)
 *   - Footer record (entry_count, entries_sha256, cassette_sha256)
 *
 * Enables reranker, packing, and compaction ablations to replay exact saved
 * tool responses at $0 live database or API tool cost.
 *
 * Fail-closed by default (`strict: true`):
 *   - Verifies every entry's request_sha256, response_sha256, entries_sha256,
 *     and cassette_sha256 before serving any call.
 *   - Refuses any unrecorded tool call, request-hash mismatch, or exhausted
 *     occurrence instead of falling through to live network or database calls.
 */
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { HarnessError, type Arm } from './cat40/loop.ts';

export const VCR_CASSETTE_SCHEMA = 'gbrain-evals/vcr-cassette/v1' as const;

export type VcrErrorCode =
  | 'INVALID_ARGS'
  | 'MALFORMED_CASSETTE'
  | 'CASSETTE_NOT_FOUND'
  | 'CASSETTE_DIGEST_MISMATCH'
  | 'ENTRY_HASH_MISMATCH'
  | 'UNRECORDED_TOOL_CALL'
  | 'REQUEST_HASH_MISMATCH'
  | 'OCCURRENCE_EXHAUSTED'
  | 'RECORDER_ALREADY_FINALIZED'
  | 'RECORDER_IN_FLIGHT';

export interface VcrErrorDetails {
  tool?: string;
  namespace?: string | null;
  scope?: string | null;
  expected_sha256?: string;
  actual_sha256?: string;
  seq?: number;
  occurrence?: number;
  recorded_count?: number;
}

export class VcrError extends Error {
  constructor(
    readonly code: VcrErrorCode,
    message: string,
    readonly details: VcrErrorDetails = {},
  ) {
    super(message);
    this.name = 'VcrError';
  }
}

export interface VcrCassetteHeader {
  record_type: 'header';
  schema: typeof VCR_CASSETTE_SCHEMA;
  cassette_id: string;
  created_at: string;
  namespace: string | null;
  metadata: Record<string, unknown>;
}

export interface VcrCassetteEntry {
  record_type: 'entry';
  seq: number;
  occurrence: number;
  namespace: string | null;
  scope: string | null;
  tool: string;
  args: Record<string, unknown>;
  request_sha256: string;
  response: string | null;
  is_error: boolean;
  error_message: string | null;
  /** Preserved Error subclass name (e.g. 'HarnessError') so replay restores infrastructure error types. */
  error_name?: string | null;
  response_sha256: string;
  latency_ms: number;
  recorded_at: string;
}

export interface VcrCassetteFooter {
  record_type: 'footer';
  entry_count: number;
  entries_sha256: string;
  cassette_sha256: string;
  finalized_at: string;
}

export interface VcrCassette {
  header: VcrCassetteHeader;
  entries: VcrCassetteEntry[];
  footer: VcrCassetteFooter;
}

export function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/**
 * Deterministic canonical JSON serialization with sorted object keys.
 * Fails closed on non-finite numbers, circular references, symbols, bigints, and functions.
 */
export function canonicalJson(value: unknown): string {
  const active = new WeakSet<object>();

  const serialize = (node: unknown, path: string): string => {
    if (node === null) return 'null';
    if (typeof node === 'boolean') return node ? 'true' : 'false';
    if (typeof node === 'string') return JSON.stringify(node);
    if (typeof node === 'number') {
      if (!Number.isFinite(node)) {
        throw new VcrError('INVALID_ARGS', `non-finite number at ${path} cannot be canonically fingerprinted`);
      }
      return Object.is(node, -0) ? '0' : JSON.stringify(node);
    }
    if (typeof node !== 'object') {
      throw new VcrError('INVALID_ARGS', `unsupported value type "${typeof node}" at ${path} in VCR payload`);
    }
    if (active.has(node)) {
      throw new VcrError('INVALID_ARGS', `circular reference at ${path} in VCR payload`);
    }
    active.add(node);
    try {
      if (Array.isArray(node)) {
        const items = node.map((item, idx) =>
          item === undefined ? 'null' : serialize(item, `${path}[${idx}]`),
        );
        return `[${items.join(',')}]`;
      }
      const record = node as Record<string, unknown>;
      const keys = Object.keys(record).sort();
      const parts: string[] = [];
      for (const k of keys) {
        const v = record[k];
        if (v === undefined) continue;
        parts.push(`${JSON.stringify(k)}:${serialize(v, `${path}.${k}`)}`);
      }
      return `{${parts.join(',')}}`;
    } finally {
      active.delete(node);
    }
  };

  return serialize(value, '$');
}

function normalizeArgsObject(args: Record<string, unknown>): Record<string, unknown> {
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    throw new VcrError('INVALID_ARGS', 'VCR tool args must be a plain object');
  }
  return JSON.parse(canonicalJson(args)) as Record<string, unknown>;
}

export function computeRequestFingerprint(input: {
  tool: string;
  args: Record<string, unknown>;
  namespace?: string | null;
  scope?: string | null;
}): string {
  if (typeof input.tool !== 'string' || !input.tool.trim()) {
    throw new VcrError('INVALID_ARGS', 'VCR tool name must be a non-empty string');
  }
  const normalizedArgs = normalizeArgsObject(input.args);
  return sha256Hex(canonicalJson({
    v: 1,
    namespace: input.namespace ?? null,
    scope: input.scope ?? null,
    tool: input.tool,
    args: normalizedArgs,
  }));
}

export function computeResponseDigest(input: {
  response: string | null;
  is_error: boolean;
  error_message: string | null;
  error_name?: string | null;
}): string {
  return sha256Hex(canonicalJson({
    v: 1,
    response: input.response,
    is_error: input.is_error,
    error_message: input.error_message,
    ...(input.error_name !== undefined && input.error_name !== null ? { error_name: input.error_name } : {}),
  }));
}

export function computeCassetteDigests(
  header: VcrCassetteHeader,
  entries: readonly VcrCassetteEntry[],
): { entries_sha256: string; cassette_sha256: string } {
  const entriesStream = entries.map(e => canonicalJson(e)).join('\n');
  const entriesSha = sha256Hex(entriesStream);
  const cassetteSha = sha256Hex(canonicalJson({
    header,
    entry_count: entries.length,
    entries_sha256: entriesSha,
  }));
  return { entries_sha256: entriesSha, cassette_sha256: cassetteSha };
}

export function serializeVcrCassette(cassette: VcrCassette): string {
  const lines = [
    canonicalJson(cassette.header),
    ...cassette.entries.map(e => canonicalJson(e)),
    canonicalJson(cassette.footer),
  ];
  return lines.join('\n') + '\n';
}

/**
 * Parses a VCR JSONL cassette and verifies every structural and cryptographic invariant:
 * schema version, sequential seq numbers, per-fingerprint occurrence indices, per-entry
 * request_sha256 & response_sha256, entries_sha256, and overall cassette_sha256.
 */
export function parseAndVerifyVcrCassette(jsonl: string): VcrCassette {
  const rawLines = jsonl.split(/\r?\n/).filter(l => l.trim().length > 0);
  if (rawLines.length < 2) {
    throw new VcrError(
      'MALFORMED_CASSETTE',
      `VCR cassette requires at least header and footer lines (found ${rawLines.length})`,
    );
  }

  let parsedRecords: unknown[];
  try {
    parsedRecords = rawLines.map((line, i) => {
      try {
        return JSON.parse(line);
      } catch (e) {
        throw new VcrError('MALFORMED_CASSETTE', `invalid JSON on line ${i + 1}: ${(e as Error).message}`);
      }
    });
  } catch (e) {
    if (e instanceof VcrError) throw e;
    throw new VcrError('MALFORMED_CASSETTE', (e as Error).message);
  }

  const first = parsedRecords[0] as Partial<VcrCassetteHeader> | null;
  if (!first || typeof first !== 'object' || first.record_type !== 'header') {
    throw new VcrError('MALFORMED_CASSETTE', 'first JSONL record must have record_type="header"');
  }
  if (first.schema !== VCR_CASSETTE_SCHEMA) {
    throw new VcrError(
      'MALFORMED_CASSETTE',
      `unsupported VCR cassette schema ${JSON.stringify(first.schema)} (expected ${VCR_CASSETTE_SCHEMA})`,
    );
  }
  if (typeof first.cassette_id !== 'string' || !first.cassette_id.trim()) {
    throw new VcrError('MALFORMED_CASSETTE', 'VCR cassette header missing cassette_id');
  }
  if (typeof first.created_at !== 'string' || !first.created_at.trim()) {
    throw new VcrError('MALFORMED_CASSETTE', 'VCR cassette header missing created_at');
  }
  if (first.namespace !== null && typeof first.namespace !== 'string') {
    throw new VcrError('MALFORMED_CASSETTE', 'VCR cassette header namespace must be string or null');
  }
  if (!first.metadata || typeof first.metadata !== 'object' || Array.isArray(first.metadata)) {
    throw new VcrError('MALFORMED_CASSETTE', 'VCR cassette header metadata must be an object');
  }
  const header = first as VcrCassetteHeader;

  const last = parsedRecords[parsedRecords.length - 1] as Partial<VcrCassetteFooter> | null;
  if (!last || typeof last !== 'object' || last.record_type !== 'footer') {
    throw new VcrError('MALFORMED_CASSETTE', 'last JSONL record must have record_type="footer" (cassette may be truncated or unfinalized)');
  }
  const footer = last as VcrCassetteFooter;

  const entries: VcrCassetteEntry[] = [];
  const occCounter = new Map<string, number>();

  for (let idx = 1; idx < parsedRecords.length - 1; idx++) {
    const raw = parsedRecords[idx] as Partial<VcrCassetteEntry> | null;
    if (!raw || typeof raw !== 'object' || raw.record_type !== 'entry') {
      throw new VcrError('MALFORMED_CASSETTE', `record ${idx + 1} must have record_type="entry"`);
    }
    const expectedSeq = idx - 1;
    if (raw.seq !== expectedSeq) {
      throw new VcrError(
        'MALFORMED_CASSETTE',
        `entry seq mismatch at line ${idx + 1}: expected ${expectedSeq}, got ${String(raw.seq)}`,
        { seq: expectedSeq },
      );
    }
    if (typeof raw.tool !== 'string' || !raw.tool.trim()) {
      throw new VcrError('MALFORMED_CASSETTE', `entry seq=${expectedSeq} missing tool name`, { seq: expectedSeq });
    }
    if (!raw.args || typeof raw.args !== 'object' || Array.isArray(raw.args)) {
      throw new VcrError('MALFORMED_CASSETTE', `entry seq=${expectedSeq} args must be a plain object`, { seq: expectedSeq, tool: raw.tool });
    }
    if (raw.namespace !== null && typeof raw.namespace !== 'string') {
      throw new VcrError('MALFORMED_CASSETTE', `entry seq=${expectedSeq} namespace must be string or null`, { seq: expectedSeq, tool: raw.tool });
    }
    if (raw.scope !== null && typeof raw.scope !== 'string') {
      throw new VcrError('MALFORMED_CASSETTE', `entry seq=${expectedSeq} scope must be string or null`, { seq: expectedSeq, tool: raw.tool });
    }
    if (typeof raw.is_error !== 'boolean') {
      throw new VcrError('MALFORMED_CASSETTE', `entry seq=${expectedSeq} is_error must be boolean`, { seq: expectedSeq, tool: raw.tool });
    }
    if (raw.response !== null && typeof raw.response !== 'string') {
      throw new VcrError('MALFORMED_CASSETTE', `entry seq=${expectedSeq} response must be string or null`, { seq: expectedSeq, tool: raw.tool });
    }
    if (raw.error_message !== null && typeof raw.error_message !== 'string') {
      throw new VcrError('MALFORMED_CASSETTE', `entry seq=${expectedSeq} error_message must be string or null`, { seq: expectedSeq, tool: raw.tool });
    }
    if (typeof raw.latency_ms !== 'number' || !Number.isFinite(raw.latency_ms) || raw.latency_ms < 0) {
      throw new VcrError('MALFORMED_CASSETTE', `entry seq=${expectedSeq} latency_ms must be a non-negative finite number`, { seq: expectedSeq, tool: raw.tool });
    }

    const recomputedReq = computeRequestFingerprint({
      tool: raw.tool,
      args: raw.args,
      namespace: raw.namespace,
      scope: raw.scope,
    });
    if (raw.request_sha256 !== recomputedReq) {
      throw new VcrError(
        'ENTRY_HASH_MISMATCH',
        `entry seq=${expectedSeq} (${raw.tool}) request_sha256 mismatch: recorded=${String(raw.request_sha256)}, recomputed=${recomputedReq}`,
        { seq: expectedSeq, tool: raw.tool, expected_sha256: recomputedReq, actual_sha256: String(raw.request_sha256) },
      );
    }

    const expectedOcc = occCounter.get(recomputedReq) ?? 0;
    if (raw.occurrence !== expectedOcc) {
      throw new VcrError(
        'MALFORMED_CASSETTE',
        `entry seq=${expectedSeq} (${raw.tool}) occurrence mismatch: expected ${expectedOcc}, got ${String(raw.occurrence)}`,
        { seq: expectedSeq, tool: raw.tool, occurrence: expectedOcc },
      );
    }
    occCounter.set(recomputedReq, expectedOcc + 1);

    if (raw.error_name !== undefined && raw.error_name !== null && typeof raw.error_name !== 'string') {
      throw new VcrError('MALFORMED_CASSETTE', `entry seq=${expectedSeq} error_name must be string or null`, { seq: expectedSeq, tool: raw.tool });
    }
    const recomputedResp = computeResponseDigest({
      response: raw.response,
      is_error: raw.is_error,
      error_message: raw.error_message,
      error_name: raw.error_name ?? null,
    });
    if (raw.response_sha256 !== recomputedResp) {
      throw new VcrError(
        'ENTRY_HASH_MISMATCH',
        `entry seq=${expectedSeq} (${raw.tool}) response_sha256 mismatch: recorded=${String(raw.response_sha256)}, recomputed=${recomputedResp}`,
        { seq: expectedSeq, tool: raw.tool, expected_sha256: recomputedResp, actual_sha256: String(raw.response_sha256) },
      );
    }

    entries.push(raw as VcrCassetteEntry);
  }

  if (footer.entry_count !== entries.length) {
    throw new VcrError(
      'CASSETTE_DIGEST_MISMATCH',
      `cassette footer entry_count (${String(footer.entry_count)}) disagrees with parsed entry count (${entries.length})`,
    );
  }
  const digests = computeCassetteDigests(header, entries);
  if (footer.entries_sha256 !== digests.entries_sha256) {
    throw new VcrError(
      'CASSETTE_DIGEST_MISMATCH',
      `cassette entries_sha256 mismatch: footer=${String(footer.entries_sha256)}, recomputed=${digests.entries_sha256}`,
      { expected_sha256: digests.entries_sha256, actual_sha256: String(footer.entries_sha256) },
    );
  }
  if (footer.cassette_sha256 !== digests.cassette_sha256) {
    throw new VcrError(
      'CASSETTE_DIGEST_MISMATCH',
      `cassette_sha256 mismatch: footer=${String(footer.cassette_sha256)}, recomputed=${digests.cassette_sha256}`,
      { expected_sha256: digests.cassette_sha256, actual_sha256: String(footer.cassette_sha256) },
    );
  }

  return { header, entries, footer };
}

export function loadVcrCassette(filePath: string): VcrCassette {
  if (!existsSync(filePath)) {
    throw new VcrError('CASSETTE_NOT_FOUND', `VCR cassette file not found: ${filePath}`);
  }
  return parseAndVerifyVcrCassette(readFileSync(filePath, 'utf8'));
}

export function verifyVcrCassetteFile(
  filePath: string,
): { ok: true; cassette_sha256: string; entries_sha256: string; entry_count: number; cassette: VcrCassette }
  | { ok: false; code: VcrErrorCode; error: string } {
  try {
    const cassette = loadVcrCassette(filePath);
    return {
      ok: true,
      cassette_sha256: cassette.footer.cassette_sha256,
      entries_sha256: cassette.footer.entries_sha256,
      entry_count: cassette.footer.entry_count,
      cassette,
    };
  } catch (e) {
    if (e instanceof VcrError) {
      return { ok: false, code: e.code, error: e.message };
    }
    return { ok: false, code: 'MALFORMED_CASSETTE', error: (e as Error).message };
  }
}

export interface VcrRecorderOptions {
  cassetteId: string;
  namespace?: string | null;
  metadata?: Record<string, unknown>;
  /** Optional output path written atomically on finalize(). */
  filePath?: string;
  nowIso?: () => string;
  clockMs?: () => number;
}

export class VcrRecorder {
  private readonly header: VcrCassetteHeader;
  private readonly entriesBySeq = new Map<number, VcrCassetteEntry>();
  private readonly occByHash = new Map<string, number>();
  private readonly filePath?: string;
  private readonly nowIso: () => string;
  private readonly clockMs: () => number;
  private nextSeq = 0;
  private inFlight = 0;
  private finalized = false;
  private finalizing = false;

  constructor(opts: VcrRecorderOptions) {
    if (typeof opts.cassetteId !== 'string' || !opts.cassetteId.trim()) {
      throw new VcrError('INVALID_ARGS', 'VcrRecorder requires a non-empty cassetteId');
    }
    this.nowIso = opts.nowIso ?? (() => new Date().toISOString());
    this.clockMs = opts.clockMs ?? (() => performance.now());
    this.filePath = opts.filePath;
    const meta = opts.metadata ? (JSON.parse(canonicalJson(opts.metadata)) as Record<string, unknown>) : {};
    this.header = {
      record_type: 'header',
      schema: VCR_CASSETTE_SCHEMA,
      cassette_id: opts.cassetteId.trim(),
      created_at: this.nowIso(),
      namespace: opts.namespace ?? null,
      metadata: meta,
    };
  }

  get entryCount(): number {
    return this.entriesBySeq.size;
  }

  get inFlightCount(): number {
    return this.inFlight;
  }

  async recordCall(
    tool: string,
    args: Record<string, unknown>,
    executor: () => Promise<string> | string,
    callOpts: { namespace?: string | null; scope?: string | null } = {},
  ): Promise<string> {
    if (this.finalized || this.finalizing) {
      throw new VcrError('RECORDER_ALREADY_FINALIZED', 'cannot record tool calls after VcrRecorder.finalize()');
    }
    const namespace = callOpts.namespace !== undefined ? callOpts.namespace : this.header.namespace;
    const scope = callOpts.scope ?? null;
    const normalizedArgs = normalizeArgsObject(args);
    const requestSha = computeRequestFingerprint({ tool, args: normalizedArgs, namespace, scope });
    // Claim seq and per-fingerprint occurrence synchronously before awaiting executor
    // so concurrent identical calls never collide or invert strict-sequence ordering.
    const seq = this.nextSeq++;
    const occurrence = this.occByHash.get(requestSha) ?? 0;
    this.occByHash.set(requestSha, occurrence + 1);
    this.inFlight += 1;

    const t0 = this.clockMs();
    try {
      const response = await executor();
      const latencyMs = Math.max(0, Math.round((this.clockMs() - t0) * 1000) / 1000);
      const responseSha = computeResponseDigest({ response, is_error: false, error_message: null, error_name: null });
      this.entriesBySeq.set(seq, {
        record_type: 'entry',
        seq,
        occurrence,
        namespace,
        scope,
        tool,
        args: normalizedArgs,
        request_sha256: requestSha,
        response,
        is_error: false,
        error_message: null,
        response_sha256: responseSha,
        latency_ms: latencyMs,
        recorded_at: this.nowIso(),
      });
      return response;
    } catch (err) {
      const latencyMs = Math.max(0, Math.round((this.clockMs() - t0) * 1000) / 1000);
      const errorMessage = err instanceof Error ? err.message : String(err);
      const errorName = err instanceof Error && err.name && err.name !== 'Error' ? err.name : null;
      const responseSha = computeResponseDigest({ response: null, is_error: true, error_message: errorMessage, error_name: errorName });
      this.entriesBySeq.set(seq, {
        record_type: 'entry',
        seq,
        occurrence,
        namespace,
        scope,
        tool,
        args: normalizedArgs,
        request_sha256: requestSha,
        response: null,
        is_error: true,
        error_message: errorMessage,
        ...(errorName ? { error_name: errorName } : {}),
        response_sha256: responseSha,
        latency_ms: latencyMs,
        recorded_at: this.nowIso(),
      });
      throw err;
    } finally {
      this.inFlight -= 1;
    }
  }

  /** Wraps an Arm so every tool call executes live and is recorded verbatim into this cassette. */
  wrapArm(
    arm: Arm,
    opts: { namespace?: string | null; scope?: () => string | null } = {},
  ): Arm {
    return {
      name: arm.name,
      systemHint: () => arm.systemHint(),
      tools: () => arm.tools(),
      ...(arm.toolsVersion ? { toolsVersion: () => arm.toolsVersion!() } : {}),
      ...(arm.nativeAnthropic ? { nativeAnthropic: () => arm.nativeAnthropic!() } : {}),
      writeTools: () => arm.writeTools(),
      call: (tool, args) =>
        this.recordCall(tool, args, () => arm.call(tool, args), {
          namespace: opts.namespace,
          scope: opts.scope ? opts.scope() : null,
        }),
    };
  }

  /** Seals the cassette with its SHA-256 digest and writes atomically (owner-only 0600) when a path is provided. */
  finalize(outPath?: string): VcrCassette {
    if (this.finalized || this.finalizing) {
      throw new VcrError('RECORDER_ALREADY_FINALIZED', 'VcrRecorder.finalize() was already called');
    }
    if (this.inFlight > 0) {
      throw new VcrError('RECORDER_IN_FLIGHT', `cannot finalize VCR cassette while ${this.inFlight} tool call(s) are still in flight`);
    }
    this.finalizing = true;
    try {
      const orderedEntries: VcrCassetteEntry[] = [];
      for (let seq = 0; seq < this.nextSeq; seq++) {
        const e = this.entriesBySeq.get(seq);
        if (!e) {
          throw new VcrError('MALFORMED_CASSETTE', `missing recorded entry for seq=${seq} during finalize()`);
        }
        orderedEntries.push(e);
      }
      const digests = computeCassetteDigests(this.header, orderedEntries);
      const footer: VcrCassetteFooter = {
        record_type: 'footer',
        entry_count: orderedEntries.length,
        entries_sha256: digests.entries_sha256,
        cassette_sha256: digests.cassette_sha256,
        finalized_at: this.nowIso(),
      };
      const cassette: VcrCassette = {
        header: this.header,
        entries: orderedEntries,
        footer,
      };

      const dest = outPath ?? this.filePath;
      if (dest) {
        mkdirSync(dirname(dest), { recursive: true });
        const tmp = join(dirname(dest), `.${basename(dest)}.tmp-${randomBytes(6).toString('hex')}`);
        try {
          writeFileSync(tmp, serializeVcrCassette(cassette), { encoding: 'utf8', mode: 0o600 });
          chmodSync(tmp, 0o600);
          renameSync(tmp, dest);
        } catch (ioErr) {
          try { if (existsSync(tmp)) unlinkSync(tmp); } catch { /* ignore cleanup error */ }
          throw ioErr;
        }
      }
      this.finalized = true;
      return cassette;
    } finally {
      this.finalizing = false;
    }
  }
}

export type VcrMatchOrder = 'by-fingerprint' | 'strict-sequence';

export interface VcrReplayerOptions {
  /** Default true (fail-closed): refuses unrecorded calls or hash mismatches with zero live fallback. */
  strict?: boolean;
  /** Default 'by-fingerprint' (supports reranker/packing/compaction ablations); 'strict-sequence' enforces exact global seq order. */
  matchOrder?: VcrMatchOrder;
  /** Allow reusing the final recorded response when a fingerprint is called more times than recorded. Default false. */
  reuseRepeated?: boolean;
  /** Default namespace applied when a call omits namespace. */
  defaultNamespace?: string | null;
  /** Invoked ONLY when strict === false and no matching cassette entry exists. */
  fallbackCall?: (tool: string, args: Record<string, unknown>) => Promise<string> | string;
}

export interface VcrReplayStats {
  cassette_id: string;
  cassette_sha256: string;
  strict: boolean;
  match_order: VcrMatchOrder;
  total_entries: number;
  hits: number;
  misses: number;
  unrecorded_refusals: number;
  sequence_mismatches: number;
  recorded_latency_ms_total: number;
  replay_wall_ms_total: number;
}

export class VcrReplayer {
  readonly cassette: VcrCassette;
  readonly strict: boolean;
  readonly matchOrder: VcrMatchOrder;
  readonly reuseRepeated: boolean;
  private readonly defaultNamespace: string | null;
  private readonly fallbackCall?: (tool: string, args: Record<string, unknown>) => Promise<string> | string;
  private readonly entriesByHash = new Map<string, VcrCassetteEntry[]>();
  private readonly consumedByHash = new Map<string, number>();
  private nextSeq = 0;
  private hits = 0;
  private misses = 0;
  private unrecordedRefusals = 0;
  private sequenceMismatches = 0;
  private recordedLatencyMsTotal = 0;
  private replayWallMsTotal = 0;

  private constructor(cassette: VcrCassette, opts: VcrReplayerOptions = {}) {
    // Re-verify in-memory cassette integrity before trusting any entry.
    const verified = parseAndVerifyVcrCassette(serializeVcrCassette(cassette));
    this.cassette = verified;
    this.strict = opts.strict ?? true;
    this.matchOrder = opts.matchOrder ?? 'by-fingerprint';
    this.reuseRepeated = opts.reuseRepeated ?? false;
    this.defaultNamespace = opts.defaultNamespace !== undefined ? opts.defaultNamespace : verified.header.namespace;
    this.fallbackCall = opts.fallbackCall;
    for (const entry of verified.entries) {
      const list = this.entriesByHash.get(entry.request_sha256) ?? [];
      list.push(entry);
      this.entriesByHash.set(entry.request_sha256, list);
    }
  }

  static fromFile(filePath: string, opts: VcrReplayerOptions = {}): VcrReplayer {
    return new VcrReplayer(loadVcrCassette(filePath), opts);
  }

  static fromCassette(cassette: VcrCassette, opts: VcrReplayerOptions = {}): VcrReplayer {
    return new VcrReplayer(cassette, opts);
  }

  /** Returns a new verified VcrReplayer omitting any entry whose namespace is in `excludedNamespaces`. */
  filterExcludingNamespaces(excludedNamespaces: ReadonlySet<string>): VcrReplayer {
    const kept: VcrCassetteEntry[] = [];
    const occCounter = new Map<string, number>();
    for (const entry of this.cassette.entries) {
      if (entry.namespace !== null && excludedNamespaces.has(entry.namespace)) continue;
      const occ = occCounter.get(entry.request_sha256) ?? 0;
      occCounter.set(entry.request_sha256, occ + 1);
      kept.push({
        ...structuredClone(entry),
        seq: kept.length,
        occurrence: occ,
      });
    }
    const digests = computeCassetteDigests(this.cassette.header, kept);
    const filtered: VcrCassette = {
      header: structuredClone(this.cassette.header),
      entries: kept,
      footer: {
        record_type: 'footer',
        entry_count: kept.length,
        entries_sha256: digests.entries_sha256,
        cassette_sha256: digests.cassette_sha256,
        finalized_at: this.cassette.footer.finalized_at,
      },
    };
    return new VcrReplayer(filtered, {
      strict: this.strict,
      matchOrder: this.matchOrder,
      reuseRepeated: this.reuseRepeated,
      defaultNamespace: this.defaultNamespace,
      fallbackCall: this.fallbackCall,
    });
  }

  reset(): void {
    this.consumedByHash.clear();
    this.nextSeq = 0;
    this.hits = 0;
    this.misses = 0;
    this.unrecordedRefusals = 0;
    this.sequenceMismatches = 0;
    this.recordedLatencyMsTotal = 0;
    this.replayWallMsTotal = 0;
  }

  async replayEntry(
    tool: string,
    args: Record<string, unknown>,
    callOpts: { namespace?: string | null; scope?: string | null } = {},
  ): Promise<{ entry: VcrCassetteEntry | null; response: string }> {
    const t0 = performance.now();
    const namespace = callOpts.namespace !== undefined ? callOpts.namespace : this.defaultNamespace;
    const scope = callOpts.scope ?? null;
    const actualHash = computeRequestFingerprint({ tool, args, namespace, scope });

    let matched: VcrCassetteEntry | null = null;

    if (this.matchOrder === 'strict-sequence') {
      const expected = this.cassette.entries[this.nextSeq];
      if (!expected) {
        if (this.strict || !this.fallbackCall) {
          this.unrecordedRefusals += 1;
          throw new VcrError(
            'UNRECORDED_TOOL_CALL',
            `strict VCR replay refused unrecorded tool call #${this.nextSeq} (${tool}, request_sha256=${actualHash}): cassette exhausted (${this.cassette.entries.length} entries)`,
            { tool, namespace, scope, actual_sha256: actualHash, seq: this.nextSeq },
          );
        }
        this.misses += 1;
        const live = await this.fallbackCall(tool, args);
        this.replayWallMsTotal += Math.max(0, performance.now() - t0);
        return { entry: null, response: live };
      }
      if (expected.request_sha256 !== actualHash) {
        this.sequenceMismatches += 1;
        throw new VcrError(
          'REQUEST_HASH_MISMATCH',
          `strict VCR replay mismatch at seq=${this.nextSeq}: expected ${expected.tool} (${expected.request_sha256}), got ${tool} (${actualHash})`,
          {
            tool,
            namespace,
            scope,
            seq: this.nextSeq,
            expected_sha256: expected.request_sha256,
            actual_sha256: actualHash,
          },
        );
      }
      this.nextSeq += 1;
      matched = expected;
    } else {
      const list = this.entriesByHash.get(actualHash);
      if (!list || list.length === 0) {
        if (this.strict || !this.fallbackCall) {
          this.unrecordedRefusals += 1;
          throw new VcrError(
            'UNRECORDED_TOOL_CALL',
            `strict VCR replay refused unrecorded tool call ${tool} (request_sha256=${actualHash}, namespace=${String(namespace)}, scope=${String(scope)})`,
            { tool, namespace, scope, actual_sha256: actualHash },
          );
        }
        this.misses += 1;
        const live = await this.fallbackCall(tool, args);
        this.replayWallMsTotal += Math.max(0, performance.now() - t0);
        return { entry: null, response: live };
      }
      const occ = this.consumedByHash.get(actualHash) ?? 0;
      if (occ >= list.length) {
        if (this.reuseRepeated) {
          matched = list[list.length - 1]!;
          this.consumedByHash.set(actualHash, occ + 1);
        } else if (this.strict || !this.fallbackCall) {
          this.unrecordedRefusals += 1;
          throw new VcrError(
            'OCCURRENCE_EXHAUSTED',
            `strict VCR replay refused extra call #${occ + 1} for ${tool} (request_sha256=${actualHash}): only ${list.length} occurrence(s) recorded`,
            { tool, namespace, scope, actual_sha256: actualHash, occurrence: occ, recorded_count: list.length },
          );
        } else {
          this.misses += 1;
          const live = await this.fallbackCall(tool, args);
          this.replayWallMsTotal += Math.max(0, performance.now() - t0);
          return { entry: null, response: live };
        }
      } else {
        matched = list[occ]!;
        this.consumedByHash.set(actualHash, occ + 1);
      }
    }

    this.hits += 1;
    this.recordedLatencyMsTotal += matched.latency_ms;
    this.replayWallMsTotal += Math.max(0, performance.now() - t0);

    if (matched.is_error) {
      const msg = matched.error_message ?? `VCR replayed error from ${matched.tool}`;
      if (matched.error_name === 'HarnessError') {
        throw new HarnessError(msg);
      }
      const err = new Error(msg);
      if (matched.error_name) err.name = matched.error_name;
      throw err;
    }
    return { entry: structuredClone(matched), response: matched.response ?? '' };
  }

  async call(
    tool: string,
    args: Record<string, unknown>,
    callOpts: { namespace?: string | null; scope?: string | null } = {},
  ): Promise<string> {
    const { response } = await this.replayEntry(tool, args, callOpts);
    return response;
  }

  /**
   * Wraps a template Arm for $0-tool-cost replay. The template arm's call() method is NEVER
   * called under strict replay; optional transformResponse supports reranker/packing/compaction
   * ablations over exact replayed tool payloads.
   */
  wrapArm(
    templateArm: Pick<Arm, 'name' | 'systemHint' | 'tools' | 'writeTools' | 'toolsVersion' | 'nativeAnthropic'>,
    opts: {
      namespace?: string | null;
      scope?: () => string | null;
      transformResponse?: (response: string, entry: VcrCassetteEntry | null) => string;
    } = {},
  ): Arm {
    return {
      name: templateArm.name,
      systemHint: () => templateArm.systemHint(),
      tools: () => templateArm.tools(),
      ...(templateArm.toolsVersion ? { toolsVersion: () => templateArm.toolsVersion!() } : {}),
      ...(templateArm.nativeAnthropic ? { nativeAnthropic: () => templateArm.nativeAnthropic!() } : {}),
      writeTools: () => templateArm.writeTools(),
      call: async (tool, args) => {
        const { entry, response } = await this.replayEntry(tool, args, {
          namespace: opts.namespace,
          scope: opts.scope ? opts.scope() : null,
        });
        return opts.transformResponse ? opts.transformResponse(response, entry) : response;
      },
    };
  }

  stats(): VcrReplayStats {
    return {
      cassette_id: this.cassette.header.cassette_id,
      cassette_sha256: this.cassette.footer.cassette_sha256,
      strict: this.strict,
      match_order: this.matchOrder,
      total_entries: this.cassette.entries.length,
      hits: this.hits,
      misses: this.misses,
      unrecorded_refusals: this.unrecordedRefusals,
      sequence_mismatches: this.sequenceMismatches,
      recorded_latency_ms_total: Math.round(this.recordedLatencyMsTotal * 1000) / 1000,
      replay_wall_ms_total: Math.round(this.replayWallMsTotal * 1000) / 1000,
    };
  }
}
