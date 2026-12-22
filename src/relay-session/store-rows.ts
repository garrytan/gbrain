/**
 * Pure SQLite row mappers and rolling-snapshot folder for Relay v2 store.
 */
import type { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { relayIdempotencyConflictError, relaySecretBlockedError } from './errors.ts';
import { computeRelayV2ScanOverlapBytes, relayV2Sanitize, type RelayV2SanitizeOpts } from './sanitize.ts';
import type {
  RelayV2ApprovalPolicy,
  RelayV2CanaryReceipt,
  RelayV2CanaryRunRecord,
  RelayV2EventKind,
  RelayV2EventRecord,
  RelayV2GrantRecord,
  RelayV2IsolationLevel,
  RelayV2RequireRoute,
  RelayV2Role,
  RelayV2RollingSnapshot,
  RelayV2SessionRecord,
  RelayV2SessionStatus,
  RelayV2SourceQuiescence,
  RelayV2TargetKind,
  RelayV2TargetRecord,
  RelayV2TargetStatus,
  RelayV2TargetTransport,
  RelayV2WorkerTrustTier,
} from './types.ts';

export function sha256Hex(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex');
}

function toNullProtoRecord<T>(src: Record<string, T> | undefined): Record<string, T> {
  const out = Object.create(null) as Record<string, T>;
  if (!src) return out;
  for (const [k, v] of Object.entries(src)) {
    Object.defineProperty(out, k, { value: v, enumerable: true, writable: true, configurable: true });
  }
  return out;
}

export function emptyRollingSnapshot(): RelayV2RollingSnapshot {
  return {
    as_of_seq: 0,
    effective_status: null,
    latest_plan: null,
    in_progress_items: Object.create(null),
    last_messages_by_turn: Object.create(null),
    modified_paths: [],
    last_exit_codes: [],
    pending_approvals: Object.create(null),
  };
}

function parseJsonSafe<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch { // silent-read-ok: malformed JSON column falls back to fail-closed default
    return fallback;
  }
}

export function parseRollingSnapshot(raw: string | null | undefined): RelayV2RollingSnapshot {
  const base = emptyRollingSnapshot();
  if (!raw) return base;
  const parsed = parseJsonSafe<Partial<RelayV2RollingSnapshot>>(raw, {});
  return {
    as_of_seq: typeof parsed.as_of_seq === 'number' ? parsed.as_of_seq : 0,
    effective_status: parsed.effective_status ?? null,
    latest_plan: parsed.latest_plan ?? null,
    in_progress_items:
      parsed.in_progress_items && typeof parsed.in_progress_items === 'object'
        ? toNullProtoRecord(parsed.in_progress_items)
        : Object.create(null),
    last_messages_by_turn:
      parsed.last_messages_by_turn && typeof parsed.last_messages_by_turn === 'object'
        ? toNullProtoRecord(parsed.last_messages_by_turn)
        : Object.create(null),
    modified_paths: Array.isArray(parsed.modified_paths) ? [...parsed.modified_paths] : [],
    last_exit_codes: Array.isArray(parsed.last_exit_codes) ? [...parsed.last_exit_codes] : [],
    pending_approvals:
      parsed.pending_approvals && typeof parsed.pending_approvals === 'object'
        ? toNullProtoRecord(parsed.pending_approvals)
        : Object.create(null),
  };
}

export function mapGrantRow(row: Record<string, unknown>): RelayV2GrantRecord {
  return {
    grant_id: String(row.grant_id),
    principal_id: String(row.principal_id),
    label: String(row.label),
    role: row.role as RelayV2Role,
    token_sha256: row.token_sha256 ? String(row.token_sha256) : null,
    ed25519_pubkey_b64url: row.ed25519_pubkey_b64url ? String(row.ed25519_pubkey_b64url) : null,
    x25519_pubkey_b64url: row.x25519_pubkey_b64url ? String(row.x25519_pubkey_b64url) : null,
    require_route: row.require_route as RelayV2RequireRoute,
    allowed_tailnet_node_id: row.allowed_tailnet_node_id ? String(row.allowed_tailnet_node_id) : null,
    allowed_tailnet_tag: row.allowed_tailnet_tag ? String(row.allowed_tailnet_tag) : null,
    bound_target_id: row.bound_target_id ? String(row.bound_target_id) : null,
    bound_session_id: row.bound_session_id ? String(row.bound_session_id) : null,
    max_isolation_level: row.max_isolation_level ? (row.max_isolation_level as RelayV2IsolationLevel) : null,
    worker_trust_tier: row.worker_trust_tier ? (row.worker_trust_tier as RelayV2WorkerTrustTier) : null,
    worker_allowed_drivers: row.worker_allowed_drivers_json
      ? parseJsonSafe<string[]>(String(row.worker_allowed_drivers_json), [])
      : null,
    worker_allowed_roots: row.worker_allowed_roots_json
      ? parseJsonSafe<string[]>(String(row.worker_allowed_roots_json), [])
      : null,
    scopes: parseJsonSafe<string[]>(String(row.scopes_json), []),
    allowed_targets: parseJsonSafe<string[]>(String(row.allowed_targets_json), []),
    allowed_harnesses: parseJsonSafe<string[]>(String(row.allowed_harnesses_json), []),
    max_concurrent_sessions: Number(row.max_concurrent_sessions),
    max_lanes: Number(row.max_lanes),
    taint_flags: parseJsonSafe<string[]>(String(row.taint_flags_json), ['corrupt_taint_metadata']),
    created_at: String(row.created_at),
    expires_at: String(row.expires_at),
    revoked_at: row.revoked_at ? String(row.revoked_at) : null,
    last_used_at: row.last_used_at ? String(row.last_used_at) : null,
  };
}

export function mapTargetRow(row: Record<string, unknown>): RelayV2TargetRecord {
  return {
    target_id: String(row.target_id),
    grant_id: String(row.grant_id),
    label: String(row.label),
    kind: row.kind as RelayV2TargetKind,
    isolation_level: row.isolation_level as RelayV2IsolationLevel,
    trust_tier: row.trust_tier as RelayV2WorkerTrustTier,
    can_enforce_approvals: Number(row.can_enforce_approvals) === 1,
    allowed_workspace_roots: parseJsonSafe<string[]>(String(row.allowed_workspace_roots_json), []),
    worker_incarnation_id: String(row.worker_incarnation_id),
    drivers: parseJsonSafe<unknown[]>(String(row.drivers_json), []),
    harnesses: parseJsonSafe<string[]>(String(row.harnesses_json), []),
    transport: row.transport as RelayV2TargetTransport,
    status: row.status as RelayV2TargetStatus,
    last_seen_at: String(row.last_seen_at),
    meta: parseJsonSafe<Record<string, unknown>>(String(row.meta_json), {}),
  };
}

export function mapSessionRow(row: Record<string, unknown>): RelayV2SessionRecord {
  return {
    session_id: String(row.session_id),
    owner_principal_id: String(row.owner_principal_id),
    grant_id: String(row.grant_id),
    parent_session_id: row.parent_session_id ? String(row.parent_session_id) : null,
    forked_from_session_id: row.forked_from_session_id ? String(row.forked_from_session_id) : null,
    source_quiescence: row.source_quiescence as RelayV2SourceQuiescence,
    title: String(row.title),
    harness_id: String(row.harness_id),
    driver_id: String(row.driver_id),
    lease_owner_target_id: String(row.lease_owner_target_id),
    lease_epoch: Number(row.lease_epoch),
    lease_expires_at: String(row.lease_expires_at),
    lane: String(row.lane),
    status: row.status as RelayV2SessionStatus,
    stop_requested_at: row.stop_requested_at ? String(row.stop_requested_at) : null,
    stop_deadline_at: row.stop_deadline_at ? String(row.stop_deadline_at) : null,
    approval_policy: row.approval_policy as RelayV2ApprovalPolicy,
    require_enforced_approvals: Number(row.require_enforced_approvals) === 1,
    auto_deny_tainted_high_risk: Number(row.auto_deny_tainted_high_risk) === 1,
    native_session_id: row.native_session_id ? String(row.native_session_id) : null,
    workspace_handle: String(row.workspace_handle),
    workspace_meta: parseJsonSafe<Record<string, unknown>>(String(row.workspace_meta_json), {}),
    latest_plan: row.latest_plan_json ? parseJsonSafe<unknown>(String(row.latest_plan_json), null) : null,
    rolling_snapshot: parseRollingSnapshot(row.rolling_snapshot_json ? String(row.rolling_snapshot_json) : '{}'),
    last_seq: Number(row.last_seq),
    min_retained_seq: Number(row.min_retained_seq),
    taint_flags: parseJsonSafe<string[]>(String(row.taint_flags_json), ['corrupt_taint_metadata']),
    idempotency_key: String(row.idempotency_key),
    request_hash: String(row.request_hash),
    stop_reason: row.stop_reason ? String(row.stop_reason) : null,
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
    expires_at: String(row.expires_at),
  };
}

export function mapEventRow(row: Record<string, unknown>): RelayV2EventRecord {
  return {
    session_id: String(row.session_id),
    seq: Number(row.seq),
    event_id: String(row.event_id),
    payload_sha256: String(row.payload_sha256),
    lease_epoch: Number(row.lease_epoch),
    ts: String(row.ts),
    kind: row.kind as RelayV2EventKind,
    turn_id: row.turn_id ? String(row.turn_id) : null,
    item_id: row.item_id ? String(row.item_id) : null,
    redacted: Number(row.redacted) === 1,
    payload_json: row.payload_json === null || row.payload_json === undefined ? null : String(row.payload_json),
    bytes: Number(row.bytes),
  };
}

export function mapCanaryRow(row: Record<string, unknown>): RelayV2CanaryRunRecord {
  const receipt = parseJsonSafe<RelayV2CanaryReceipt>(String(row.receipt_json), {
    release_sha: String(row.release_sha),
    driver_digests: {},
    trust_mode: 'loopback',
    config_hash: String(row.config_hash),
    passed: Number(row.passed) === 1,
    owner_brain_reads: Number(row.owner_brain_reads),
    cross_profile_leaks: Number(row.cross_profile_leaks),
    sentinel_bytes_leaked: Number(row.sentinel_bytes_leaked),
    checks: [],
    recorded_at: String(row.recorded_at),
    expires_at: String(row.expires_at),
  });
  return {
    id: Number(row.id),
    release_sha: String(row.release_sha),
    driver_digests: parseJsonSafe<Record<string, string>>(String(row.driver_digests_json), {}),
    trust_mode: String(row.trust_mode),
    config_hash: String(row.config_hash),
    passed: Number(row.passed) === 1,
    owner_brain_reads: Number(row.owner_brain_reads),
    cross_profile_leaks: Number(row.cross_profile_leaks),
    sentinel_bytes_leaked: Number(row.sentinel_bytes_leaked),
    expires_at: String(row.expires_at),
    receipt,
    recorded_at: String(row.recorded_at),
  };
}

const MAX_IN_PROGRESS_ITEMS = 64;
const MAX_IN_PROGRESS_TEXT_CHARS = 32_768;
const MAX_PENDING_APPROVALS = 128;

const STRICT_ISO_8601_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|([+-])(\d{2}):(\d{2}))$/;

/**
 * Parse a strict ISO-8601 / RFC-3339 timestamp with explicit timezone into
 * epoch ms, rejecting impossible calendar dates like 2026-02-30 that JS Date
 * otherwise normalizes forward.
 */
export function parseStrictIsoMs(raw: string): number | null {
  if (typeof raw !== 'string') return null;
  const m = STRICT_ISO_8601_RE.exec(raw);
  if (!m) return null;
  const year = Number.parseInt(m[1]!, 10);
  const month = Number.parseInt(m[2]!, 10);
  const day = Number.parseInt(m[3]!, 10);
  const hour = Number.parseInt(m[4]!, 10);
  const minute = Number.parseInt(m[5]!, 10);
  const second = Number.parseInt(m[6]!, 10);
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
    return null;
  }
  const utcCheck = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  if (
    utcCheck.getUTCFullYear() !== year ||
    utcCheck.getUTCMonth() !== month - 1 ||
    utcCheck.getUTCDate() !== day
  ) {
    return null;
  }
  if (m[8] !== 'Z') {
    const offH = Number.parseInt(m[10]!, 10);
    const offM = Number.parseInt(m[11]!, 10);
    if (offH > 23 || offM > 59) return null;
  }
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : null;
}

/** Extract a driver or harness capability identifier from either a string or descriptor object. */
export function extractAdvertisedCapabilityId(entry: unknown, keys: readonly string[]): string | null {
  if (typeof entry === 'string') {
    const trimmed = entry.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
    const rec = entry as Record<string, unknown>;
    for (const k of keys) {
      const val = rec[k];
      if (typeof val === 'string' && val.trim().length > 0) {
        return val.trim();
      }
    }
  }
  return null;
}

export function parseJsonObjectSafe(raw: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch { // silent-read-ok: malformed JSON event payload ignored safely during snapshot fold
    return null;
  }
}

export function foldEventIntoSnapshot(
  snapshot: RelayV2RollingSnapshot,
  ev: RelayV2EventRecord,
  sanitizeOpts: RelayV2SanitizeOpts = {},
): void {
  if (ev.seq > snapshot.as_of_seq) snapshot.as_of_seq = ev.seq;
  if (ev.redacted) {
    if (ev.kind === 'message.delta' && ev.item_id) {
      const existing = snapshot.in_progress_items[ev.item_id];
      snapshot.in_progress_items[ev.item_id] = {
        item_id: ev.item_id,
        turn_id: ev.turn_id ?? existing?.turn_id ?? null,
        text: '[redacted]',
        last_seq: ev.seq,
        redacted: true,
      };
      const inProgKeys = Object.keys(snapshot.in_progress_items);
      if (inProgKeys.length > MAX_IN_PROGRESS_ITEMS) {
        for (const oldKey of inProgKeys.slice(0, inProgKeys.length - MAX_IN_PROGRESS_ITEMS)) {
          delete snapshot.in_progress_items[oldKey];
        }
      }
    } else if (ev.kind === 'message.complete') {
      if (ev.item_id) delete snapshot.in_progress_items[ev.item_id];
      const turnKey = ev.turn_id ?? ev.item_id ?? `seq_${ev.seq}`;
      snapshot.last_messages_by_turn[turnKey] = {
        item_id: ev.item_id,
        text: '[redacted]',
        seq: ev.seq,
      };
      const turnKeys = Object.keys(snapshot.last_messages_by_turn);
      if (turnKeys.length > 32) {
        for (const oldKey of turnKeys.slice(0, turnKeys.length - 32)) {
          delete snapshot.last_messages_by_turn[oldKey];
        }
      }
    }
    return;
  }
  const payload = ev.payload_json
    ? parseJsonObjectSafe(ev.payload_json)
    : ev.kind === 'message.complete'
      ? {}
      : null;
  if (!payload) return;

  if (ev.kind === 'session.state' && typeof payload.status === 'string') {
    snapshot.effective_status = payload.status as RelayV2SessionStatus;
  } else if (ev.kind === 'plan.update') {
    snapshot.latest_plan = payload.plan ?? payload;
  } else if (ev.kind === 'message.delta' && ev.item_id) {
    const piece =
      typeof payload.delta === 'string' ? payload.delta : typeof payload.text === 'string' ? payload.text : '';
    const existing = snapshot.in_progress_items[ev.item_id];
    const priorWasRedacted = existing?.redacted === true;
    const combinedRaw = (priorWasRedacted ? '' : (existing?.text ?? '')) + piece;
    const maxChars = Math.max(MAX_IN_PROGRESS_TEXT_CHARS, computeRelayV2ScanOverlapBytes(sanitizeOpts));
    const bounded = combinedRaw.length > maxChars ? combinedRaw.slice(-maxChars) : combinedRaw;
    const sanCombined = priorWasRedacted ? null : relayV2Sanitize(bounded, sanitizeOpts);
    const isNowRedacted = !sanCombined || !sanCombined.ok;
    snapshot.in_progress_items[ev.item_id] = {
      item_id: ev.item_id,
      turn_id: ev.turn_id ?? existing?.turn_id ?? null,
      text: isNowRedacted ? '[redacted]' : sanCombined.value,
      last_seq: ev.seq,
      redacted: isNowRedacted,
    };
    const inProgKeys = Object.keys(snapshot.in_progress_items);
    if (inProgKeys.length > MAX_IN_PROGRESS_ITEMS) {
      for (const oldKey of inProgKeys.slice(0, inProgKeys.length - MAX_IN_PROGRESS_ITEMS)) {
        delete snapshot.in_progress_items[oldKey];
      }
    }
  } else if (ev.kind === 'message.complete') {
    const priorItem = ev.item_id ? snapshot.in_progress_items[ev.item_id] : undefined;
    const priorText = priorItem?.text ?? '';
    const priorRedacted = priorItem?.redacted === true;
    if (ev.item_id) delete snapshot.in_progress_items[ev.item_id];
    const turnKey = ev.turn_id ?? ev.item_id ?? `seq_${ev.seq}`;
    const hasExplicitText = typeof payload.text === 'string';
    const deltaText = !hasExplicitText && typeof payload.delta === 'string' ? payload.delta : null;
    const sanText = hasExplicitText
      ? relayV2Sanitize(payload.text as string, sanitizeOpts)
      : priorRedacted
        ? null
        : relayV2Sanitize(deltaText !== null ? priorText + deltaText : priorText, sanitizeOpts);
    snapshot.last_messages_by_turn[turnKey] = {
      item_id: ev.item_id,
      text: !sanText || !sanText.ok ? '[redacted]' : sanText.value,
      seq: ev.seq,
    };
    const turnKeys = Object.keys(snapshot.last_messages_by_turn);
    if (turnKeys.length > 32) {
      for (const oldKey of turnKeys.slice(0, turnKeys.length - 32)) {
        delete snapshot.last_messages_by_turn[oldKey];
      }
    }
  } else if (ev.kind === 'tool.result') {
    if (Array.isArray(payload.modified_paths)) {
      const seen = new Set(snapshot.modified_paths);
      for (const p of payload.modified_paths) {
        if (typeof p === 'string' && !seen.has(p)) {
          seen.add(p);
          snapshot.modified_paths.push(p);
        }
      }
      if (snapshot.modified_paths.length > 128) {
        snapshot.modified_paths = snapshot.modified_paths.slice(-128);
      }
    }
    if (typeof payload.exit_code === 'number') {
      snapshot.last_exit_codes.push({ seq: ev.seq, item_id: ev.item_id, exit_code: payload.exit_code });
      if (snapshot.last_exit_codes.length > 32) {
        snapshot.last_exit_codes = snapshot.last_exit_codes.slice(-32);
      }
    }
  } else if (ev.kind === 'approval.requested' && typeof payload.approval_id === 'string') {
    snapshot.pending_approvals[payload.approval_id] = {
      approval_id: payload.approval_id,
      display_title: typeof payload.display_title === 'string' ? payload.display_title : undefined,
      seq: ev.seq,
    };
    const approvalKeys = Object.keys(snapshot.pending_approvals);
    if (approvalKeys.length > MAX_PENDING_APPROVALS) {
      for (const oldKey of approvalKeys.slice(0, approvalKeys.length - MAX_PENDING_APPROVALS)) {
        delete snapshot.pending_approvals[oldKey];
      }
    }
  } else if (ev.kind === 'approval.resolved' && typeof payload.approval_id === 'string') {
    delete snapshot.pending_approvals[payload.approval_id];
  }
}

export interface AppendStageInput {
  event_id: string;
  kind: RelayV2EventKind;
  ts: string;
  turn_id?: string | null;
  item_id?: string | null;
  redacted?: boolean;
  payload_json: string | null;
  payload_sha256?: string;
}

export interface StagedAppendEvent<T extends AppendStageInput = AppendStageInput> {
  ev: T;
  isRedacted: boolean;
  storedPayload: string | null;
  sanitizedObj: Record<string, unknown> | null;
  /** Stable request fingerprint independent of later cross-delta redaction. */
  dedupePayloadSha: string;
}

interface StreamSegment {
  source: 'snapshot' | 'db' | 'staged';
  ref: number;
  text: string;
  bytes: number;
}

function extractStreamPiece(obj: Record<string, unknown>): string {
  for (const k of ['delta', 'text', 'output', 'chunk'] as const) {
    const val = obj[k];
    if (typeof val === 'string' && val.length > 0) return val;
  }
  return '';
}

function trimStreamSegments(segments: StreamSegment[], maxBytes: number): { segments: StreamSegment[]; text: string } {
  let accBytes = 0;
  let start = segments.length;
  while (start > 0 && accBytes < maxBytes) {
    start--;
    accBytes += segments[start]!.bytes;
  }
  const kept = segments.slice(start);
  return {
    segments: kept,
    text: kept.map((s) => s.text).join('').slice(-maxBytes),
  };
}

/**
 * Validate, sanitize, and run cross-delta secret scanning across an entire
 * appendEvents batch (paging backward up to 16 KiB of preceding retained delta
 * text per item/turn) BEFORE any row is inserted into SQLite/WAL.
 *
 * Note on streaming boundary: live streaming workers MUST front appendEvents
 * with RelayV2StreamSanitizer so undecidable tails never leave memory before
 * classification; this store-level scanner provides defense-in-depth for direct
 * appendEvents callers (zero intra-batch leaks; cross-batch completing halves
 * rejected and contributing prefix rows scrubbed atomically).
 */
export function stageRelayV2EventsForAppend<T extends AppendStageInput>(opts: {
  db: Database;
  sessionId: string;
  events: readonly T[];
  snapshot: RelayV2RollingSnapshot;
  sanitizeOpts: RelayV2SanitizeOpts;
  isAlreadyCommitted: (eventId: string) => boolean;
}): {
  staged: StagedAppendEvent<T>[];
  seqsToRedactInDb: Set<number>;
  taintedSnapshotItems: Set<string>;
} {
  const { db, sessionId, events, snapshot, sanitizeOpts, isAlreadyCommitted } = opts;
  const scanOverlapBytes = computeRelayV2ScanOverlapBytes(sanitizeOpts);
  const staged: StagedAppendEvent<T>[] = [];
  const itemStreams = new Map<string, { segments: StreamSegment[]; text: string }>();
  const seenBatchIds = new Map<string, string>();
  const seqsToRedactInDb = new Set<number>();
  const taintedSnapshotItems = new Set<string>();

  const loadPriorItemStream = (ev: T) => {
    const key = ev.item_id ? `item:${ev.item_id}` : ev.turn_id ? `turn:${ev.turn_id}` : 'default';
    const existing = itemStreams.get(key);
    if (existing) return existing;

    const revSegments: StreamSegment[] = [];
    let accBytes = 0;
    let cursorSeq = Number.MAX_SAFE_INTEGER;
    let hitCompletionBoundary = false;
    const PAGE = 256;
    const stmt = ev.item_id
      ? db.prepare(
          `SELECT seq, kind, redacted, payload_json FROM relay_v2_session_events
           WHERE session_id = ? AND item_id = ? AND seq < ? AND kind IN ('message.delta', 'tool.update', 'message.complete')
           ORDER BY seq DESC LIMIT ?`,
        )
      : ev.turn_id
        ? db.prepare(
            `SELECT seq, kind, redacted, payload_json FROM relay_v2_session_events
             WHERE session_id = ? AND item_id IS NULL AND turn_id = ? AND seq < ? AND kind IN ('message.delta', 'tool.update', 'message.complete')
             ORDER BY seq DESC LIMIT ?`,
          )
        : db.prepare(
            `SELECT seq, kind, redacted, payload_json FROM relay_v2_session_events
             WHERE session_id = ? AND item_id IS NULL AND turn_id IS NULL AND seq < ? AND kind IN ('message.delta', 'tool.update', 'message.complete')
             ORDER BY seq DESC LIMIT ?`,
          );
    try {
      while (accBytes < scanOverlapBytes) {
        const rows = (
          ev.item_id
            ? stmt.all(sessionId, ev.item_id, cursorSeq, PAGE)
            : ev.turn_id
              ? stmt.all(sessionId, ev.turn_id, cursorSeq, PAGE)
              : stmt.all(sessionId, cursorSeq, PAGE)
        ) as Array<{ seq: number; kind: string; redacted: number; payload_json: string | null }>;
      if (rows.length === 0) break;
      for (const r of rows) {
        cursorSeq = r.seq;
        if (r.kind === 'message.complete') {
          hitCompletionBoundary = true;
          break;
        }
        if (r.redacted !== 0 || !r.payload_json) continue;
        const obj = parseJsonObjectSafe(r.payload_json);
        const piece = obj ? extractStreamPiece(obj) : '';
        if (!piece) continue;
        const bytes = Buffer.byteLength(piece, 'utf8');
        revSegments.push({ source: 'db', ref: r.seq, text: piece, bytes });
        accBytes += bytes;
        if (accBytes >= scanOverlapBytes) break;
      }
        if (hitCompletionBoundary || rows.length < PAGE) break;
      }
    } finally {
      stmt.finalize();
    }

    revSegments.reverse();
    const snapItem = ev.item_id ? snapshot.in_progress_items[ev.item_id] : undefined;
    if (
      !hitCompletionBoundary &&
      snapItem &&
      snapItem.redacted !== true &&
      snapItem.text.length > 0 &&
      accBytes < scanOverlapBytes
    ) {
      revSegments.unshift({
        source: 'snapshot',
        ref: 0,
        text: snapItem.text,
        bytes: Buffer.byteLength(snapItem.text, 'utf8'),
      });
    }
    const entry = trimStreamSegments(revSegments, scanOverlapBytes);
    itemStreams.set(key, entry);
    return entry;
  };

  for (let idx = 0; idx < events.length; idx++) {
    const ev = events[idx]!;
    const envCheck = relayV2Sanitize(
      { event_id: ev.event_id, turn_id: ev.turn_id ?? null, item_id: ev.item_id ?? null },
      sanitizeOpts,
    );
    if (!envCheck.ok) {
      throw relaySecretBlockedError('event envelope identifier matched secret or forbidden path policy');
    }
    if (parseStrictIsoMs(ev.ts) === null) {
      throw new Error(`Event at index ${idx} has invalid timestamp`);
    }
    let isRedacted = ev.redacted === true;
    const incomingRaw = isRedacted ? null : ev.payload_json;
    const dedupePayloadSha = sha256Hex(incomingRaw ?? '');
    if (ev.payload_sha256 !== undefined && ev.payload_sha256 !== dedupePayloadSha) {
      throw relayIdempotencyConflictError(ev.event_id, 'payload_sha256_mismatch');
    }

    // Resolve intra-batch duplicate event_ids before staging into stream scanner so
    // the scanned stream matches what SQLite actually commits.
    const priorBatchSha = seenBatchIds.get(ev.event_id);
    if (priorBatchSha !== undefined) {
      if (priorBatchSha !== dedupePayloadSha) {
        throw relayIdempotencyConflictError(ev.event_id, 'event_payload_mismatch');
      }
      staged.push({ ev, isRedacted, storedPayload: null, sanitizedObj: null, dedupePayloadSha });
      continue;
    }
    seenBatchIds.set(ev.event_id, dedupePayloadSha);

    let storedPayload: string | null = null;
    let sanitizedObj: Record<string, unknown> | null = null;
    if (incomingRaw !== null) {
      const parsedObj = parseJsonObjectSafe(incomingRaw);
      if (parsedObj === null) {
        throw new Error(`Event at index ${idx} payload_json must be a JSON object when non-null`);
      }
      const san = relayV2Sanitize(parsedObj, sanitizeOpts);
      if (!san.ok) {
        isRedacted = true;
        storedPayload = null;
      } else {
        sanitizedObj = san.value;
        storedPayload = JSON.stringify(san.value);
      }
    }

    const stagedIdx = staged.length;
    staged.push({ ev, isRedacted, storedPayload, sanitizedObj, dedupePayloadSha });

    if (isAlreadyCommitted(ev.event_id)) continue;

    // message.complete carries replacement text (already sanitized standalone above),
    // never an appended delta — except when a caller omits text and sends an incremental delta.
    const isIncrementalComplete =
      ev.kind === 'message.complete' &&
      !isRedacted &&
      sanitizedObj !== null &&
      typeof sanitizedObj.text !== 'string' &&
      typeof sanitizedObj.delta === 'string' &&
      sanitizedObj.delta.length > 0;
    const isDeltaAppend =
      (ev.kind === 'message.delta' || ev.kind === 'tool.update' || isIncrementalComplete) &&
      !isRedacted &&
      sanitizedObj !== null;

    if (isDeltaAppend && sanitizedObj !== null) {
      const piece = isIncrementalComplete
        ? (sanitizedObj.delta as string)
        : extractStreamPiece(sanitizedObj);
      if (piece.length > 0) {
        const stream = loadPriorItemStream(ev);
        const combined = (stream.text + piece).slice(-(scanOverlapBytes + piece.length));
        const combinedSan = relayV2Sanitize(combined, sanitizeOpts);
        if (!combinedSan.ok) {
          staged[stagedIdx]!.isRedacted = true;
          staged[stagedIdx]!.storedPayload = null;
          staged[stagedIdx]!.sanitizedObj = null;
          // Redact ONLY segments still overlapping the scanned window (never unrelated earlier output).
          for (const seg of stream.segments) {
            if (seg.source === 'staged') {
              staged[seg.ref]!.isRedacted = true;
              staged[seg.ref]!.storedPayload = null;
              staged[seg.ref]!.sanitizedObj = null;
            } else if (seg.source === 'db') {
              seqsToRedactInDb.add(seg.ref);
            } else if (seg.source === 'snapshot' && ev.item_id) {
              taintedSnapshotItems.add(ev.item_id);
            }
          }
          stream.segments = [];
          stream.text = '';
        } else if (ev.kind === 'message.complete') {
          stream.segments = [];
          stream.text = '';
        } else {
          stream.segments.push({
            source: 'staged',
            ref: stagedIdx,
            text: piece,
            bytes: Buffer.byteLength(piece, 'utf8'),
          });
          const trimmed = trimStreamSegments(stream.segments, scanOverlapBytes);
          stream.segments = trimmed.segments;
          stream.text = trimmed.text;
        }
      }
    }
    if (ev.kind === 'message.complete') {
      const key = ev.item_id ? `item:${ev.item_id}` : ev.turn_id ? `turn:${ev.turn_id}` : 'default';
      itemStreams.set(key, { segments: [], text: '' });
    }
  }

  return { staged, seqsToRedactInDb, taintedSnapshotItems };
}
