/**
 * Non-persistent in-memory artifact quarantine, worker event-batch verification
 * & sanitization, bound-session observer grant isolation, and steer taint-floor
 * enforcement for GBrain Agent Relay v2 (Sections 5.2, 5.4, 7.2).
 *
 * Critical invariant: in-flight /worker/artifacts parts live ONLY in bounded
 * process memory (<= 2 MiB/obj, <= 8 MiB/grant, <= 32 MiB global, 120s reaper).
 * Rejected secret-bearing artifacts write ZERO bytes to relay-v2.sqlite AND
 * ZERO bytes to its SQLite WAL.
 */
import { existsSync, statSync } from 'node:fs';
import { safeHexEqual } from '../core/timing-safe.ts';
import {
  defaultRelayV2RenderContext,
  relaySecretBlockedError,
  renderRelayV2Error,
  type RelayV2AgentEnvelope,
} from './errors.ts';
import { authorizeRelayV2Grant } from './grants.ts';
import { relayV2Sanitize, type RelayV2SanitizeOpts } from './sanitize.ts';
import type { AppendEventInput } from './store.ts';
import { parseStrictIsoMs, sha256Hex } from './store-rows.ts';
import type {
  RelayV2ArtifactKind,
  RelayV2EventKind,
  RelayV2GrantRecord,
  RelayV2SessionRecord,
  RelayV2TargetRecord,
} from './types.ts';

export const RELAY_V2_QUARANTINE_MAX_OBJECT_BYTES = 2 * 1024 * 1024;
export const RELAY_V2_QUARANTINE_MAX_GRANT_BYTES = 8 * 1024 * 1024;
export const RELAY_V2_QUARANTINE_MAX_GLOBAL_BYTES = 32 * 1024 * 1024;
export const RELAY_V2_QUARANTINE_TTL_MS = 120_000;
export const RELAY_V2_ARTIFACT_PART_MAX_BYTES = 512 * 1024;
export const RELAY_V2_MAX_EVENTS_PER_BATCH = 64;

const SHA256_LOWER_RE = /^[0-9a-f]{64}$/;
const VALID_ARTIFACT_KINDS: ReadonlySet<string> = new Set<RelayV2ArtifactKind>([
  'tool_output',
  'diff',
  'handoff_manifest',
  'transcript_snapshot',
]);
// Workers may NEVER forge Core-authority event kinds (approval.resolved, handoff.*).
const VALID_EVENT_KINDS: ReadonlySet<string> = new Set<RelayV2EventKind>([
  'session.state',
  'message.delta',
  'message.complete',
  'tool.start',
  'tool.update',
  'tool.result',
  'plan.update',
  'approval.requested',
  'checkpoint.created',
  'notice',
  'error',
]);
const QUARANTINE_ENTRY_OVERHEAD_BYTES = 1024;
const QUARANTINE_MAX_OBJECTS_PER_GRANT = 32;
const QUARANTINE_MAX_GLOBAL_OBJECTS = 128;

export interface QuarantineLimits {
  maxObjectBytes: number;
  maxGrantBytes: number;
  maxGlobalBytes: number;
  ttlMs: number;
}

export interface StageArtifactPartInput {
  grant_id: string;
  target_id: string;
  session_id: string;
  lease_epoch: number;
  worker_incarnation_id: string;
  artifact_ref: string;
  kind: RelayV2ArtifactKind;
  part: number;
  total_parts: number;
  part_sha256: string;
  whole_sha256: string;
  content: string;
  sanitizeOpts?: RelayV2SanitizeOpts;
  deferredNonce?: { grantId: string; nonce: string; requestTsSec: number; nowSec: number };
  nowMs?: number;
}

export type StageArtifactPartOutcome =
  | {
      ok: true;
      complete: false;
      received_parts: number;
      total_parts: number;
      staged_bytes: number;
    }
  | {
      ok: true;
      complete: true;
      artifact_ref: string;
      kind: RelayV2ArtifactKind;
      cleanParts: string[];
      whole_sha256: string;
      total_bytes: number;
      deferredNonces: Array<{ grantId: string; nonce: string; requestTsSec: number; nowSec: number }>;
    }
  | {
      ok: false;
      status: 400 | 409 | 413 | 422;
      code: string;
      message: string;
      envelope?: RelayV2AgentEnvelope;
    };

interface StagedUploadEntry {
  key: string;
  grant_id: string;
  target_id: string;
  session_id: string;
  lease_epoch: number;
  worker_incarnation_id: string;
  artifact_ref: string;
  kind: RelayV2ArtifactKind;
  total_parts: number;
  whole_sha256: string;
  parts: Map<number, { content: string; sha256: string; bytes: number }>;
  deferredNonces: Array<{ grantId: string; nonce: string; requestTsSec: number; nowSec: number }>;
  payloadBytes: number;
  totalBytes: number;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface QuarantineStats {
  activeObjects: number;
  totalBytes: number;
  bytesByGrant: Record<string, number>;
}

/**
 * Bounded non-persistent artifact quarantine held exclusively in process memory.
 * Rejects oversize, hash-mismatched, conflicting, or secret-bearing artifacts
 * with ZERO SQLite and ZERO WAL writes.
 */
export class RelayV2ArtifactQuarantine {
  private readonly limits: QuarantineLimits;
  private readonly uploads = new Map<string, StagedUploadEntry>();
  private readonly grantBytes = new Map<string, number>();
  private globalBytes = 0;

  constructor(limits: Partial<QuarantineLimits> = {}) {
    this.limits = {
      maxObjectBytes: limits.maxObjectBytes ?? RELAY_V2_QUARANTINE_MAX_OBJECT_BYTES,
      maxGrantBytes: limits.maxGrantBytes ?? RELAY_V2_QUARANTINE_MAX_GRANT_BYTES,
      maxGlobalBytes: limits.maxGlobalBytes ?? RELAY_V2_QUARANTINE_MAX_GLOBAL_BYTES,
      ttlMs: limits.ttlMs ?? RELAY_V2_QUARANTINE_TTL_MS,
    };
  }

  private uploadKey(sessionId: string, artifactRef: string): string {
    return `${sessionId}\0${artifactRef}`;
  }

  private dropEntry(key: string): void {
    const entry = this.uploads.get(key);
    if (!entry) return;
    this.uploads.delete(key);
    this.globalBytes = Math.max(0, this.globalBytes - entry.totalBytes);
    const prevGrant = this.grantBytes.get(entry.grant_id) ?? 0;
    const nextGrant = Math.max(0, prevGrant - entry.totalBytes);
    if (nextGrant === 0) this.grantBytes.delete(entry.grant_id);
    else this.grantBytes.set(entry.grant_id, nextGrant);
  }

  reapExpired(nowMs: number = Date.now()): number {
    let reaped = 0;
    for (const [key, entry] of Array.from(this.uploads.entries())) {
      if (nowMs - entry.updatedAtMs >= this.limits.ttlMs) {
        this.dropEntry(key);
        reaped++;
      }
    }
    return reaped;
  }

  dropSession(sessionId: string): number {
    let dropped = 0;
    const prefix = `${sessionId}\0`;
    for (const key of Array.from(this.uploads.keys())) {
      if (key.startsWith(prefix)) {
        this.dropEntry(key);
        dropped++;
      }
    }
    return dropped;
  }

  stats(): QuarantineStats {
    const bytesByGrant: Record<string, number> = {};
    for (const [g, b] of this.grantBytes.entries()) bytesByGrant[g] = b;
    return {
      activeObjects: this.uploads.size,
      totalBytes: this.globalBytes,
      bytesByGrant,
    };
  }

  stagePart(input: StageArtifactPartInput): StageArtifactPartOutcome {
    const nowMs = input.nowMs ?? Date.now();
    this.reapExpired(nowMs);

    if (!input.artifact_ref || input.artifact_ref.length > 256 || input.artifact_ref.includes('\0')) {
      return { ok: false, status: 400, code: 'invalid_artifact_ref', message: 'Invalid artifact_ref' };
    }
    if (!VALID_ARTIFACT_KINDS.has(input.kind)) {
      return { ok: false, status: 400, code: 'invalid_artifact_kind', message: 'Unsupported artifact kind' };
    }
    if (
      !Number.isInteger(input.part) ||
      !Number.isInteger(input.total_parts) ||
      input.total_parts < 1 ||
      input.total_parts > 128 ||
      input.part < 1 ||
      input.part > input.total_parts
    ) {
      return { ok: false, status: 400, code: 'invalid_artifact_part', message: 'Invalid part or total_parts bounds' };
    }
    if (!SHA256_LOWER_RE.test(input.part_sha256) || !SHA256_LOWER_RE.test(input.whole_sha256)) {
      return { ok: false, status: 400, code: 'invalid_sha256', message: 'part_sha256 and whole_sha256 must be 64-hex SHA-256 digests' };
    }
    if (typeof input.content !== 'string') {
      return { ok: false, status: 400, code: 'invalid_content', message: 'Artifact part content must be a string' };
    }

    const partBytes = Buffer.byteLength(input.content, 'utf8');
    if (partBytes > RELAY_V2_ARTIFACT_PART_MAX_BYTES) {
      return { ok: false, status: 413, code: 'artifact_part_too_large', message: 'Artifact part exceeds 512 KiB ceiling' };
    }
    const actualPartSha = sha256Hex(input.content);
    if (!safeHexEqual(actualPartSha, input.part_sha256)) {
      return { ok: false, status: 400, code: 'part_sha256_mismatch', message: 'Artifact part SHA-256 mismatch' };
    }

    const key = this.uploadKey(input.session_id, input.artifact_ref);
    let entry = this.uploads.get(key);
    if (entry && entry.lease_epoch < input.lease_epoch) {
      // Newer lease epoch supersedes any abandoned stale-epoch quarantine staging.
      this.dropEntry(key);
      entry = undefined;
    }
    if (entry) {
      if (
        entry.grant_id !== input.grant_id ||
        entry.target_id !== input.target_id ||
        entry.lease_epoch !== input.lease_epoch ||
        entry.worker_incarnation_id !== input.worker_incarnation_id ||
        entry.kind !== input.kind ||
        entry.total_parts !== input.total_parts ||
        !safeHexEqual(entry.whole_sha256, input.whole_sha256)
      ) {
        return {
          ok: false,
          status: 409,
          code: 'artifact_conflict',
          message: 'Conflicting metadata for in-flight quarantined artifact',
        };
      }
      const existingPart = entry.parts.get(input.part);
      if (existingPart) {
        if (!safeHexEqual(existingPart.sha256, actualPartSha)) {
          return {
            ok: false,
            status: 409,
            code: 'artifact_conflict',
            message: `Conflicting content for artifact part ${input.part}`,
          };
        }
        entry.updatedAtMs = nowMs;
        if (input.deferredNonce && entry.deferredNonces.length < 256) {
          entry.deferredNonces.push(input.deferredNonce);
        }
        if (entry.parts.size < entry.total_parts) {
          return {
            ok: true,
            complete: false,
            received_parts: entry.parts.size,
            total_parts: entry.total_parts,
            staged_bytes: entry.totalBytes,
          };
        }
      }
    }

    if (!entry) {
      if (this.uploads.size >= QUARANTINE_MAX_GLOBAL_OBJECTS) {
        return { ok: false, status: 413, code: 'quarantine_global_quota_exceeded', message: 'Global quarantined object count cap exceeded' };
      }
      let grantObjCount = 0;
      for (const u of this.uploads.values()) {
        if (u.grant_id === input.grant_id) grantObjCount++;
      }
      if (grantObjCount >= QUARANTINE_MAX_OBJECTS_PER_GRANT) {
        return { ok: false, status: 413, code: 'quarantine_grant_quota_exceeded', message: 'Per-grant quarantined object count cap exceeded' };
      }
    }

    const existingPayloadBytes = entry?.payloadBytes ?? 0;
    const isNewPart = !entry?.parts.has(input.part);
    const entryOverhead = entry ? 0 : QUARANTINE_ENTRY_OVERHEAD_BYTES;
    const addedBytes = (isNewPart ? Math.max(partBytes, 1) : 0) + entryOverhead;
    const nextObjBytes = existingPayloadBytes + (isNewPart ? partBytes : 0);
    const nextGrantBytes = (this.grantBytes.get(input.grant_id) ?? 0) + addedBytes;
    const nextGlobalBytes = this.globalBytes + addedBytes;

    if (nextObjBytes > this.limits.maxObjectBytes) {
      return { ok: false, status: 413, code: 'quarantine_object_quota_exceeded', message: 'Artifact exceeds 2 MiB object quarantine cap' };
    }
    if (nextGrantBytes > this.limits.maxGrantBytes) {
      return { ok: false, status: 413, code: 'quarantine_grant_quota_exceeded', message: 'Grant exceeds 8 MiB quarantine cap' };
    }
    if (nextGlobalBytes > this.limits.maxGlobalBytes) {
      return { ok: false, status: 413, code: 'quarantine_global_quota_exceeded', message: 'Server exceeds 32 MiB global quarantine cap' };
    }

    if (!entry) {
      entry = {
        key,
        grant_id: input.grant_id,
        target_id: input.target_id,
        session_id: input.session_id,
        lease_epoch: input.lease_epoch,
        worker_incarnation_id: input.worker_incarnation_id,
        artifact_ref: input.artifact_ref,
        kind: input.kind,
        total_parts: input.total_parts,
        whole_sha256: input.whole_sha256,
        parts: new Map(),
        deferredNonces: [],
        payloadBytes: 0,
        totalBytes: 0,
        createdAtMs: nowMs,
        updatedAtMs: nowMs,
      };
      this.uploads.set(key, entry);
    }

    if (input.deferredNonce) {
      entry.deferredNonces.push(input.deferredNonce);
    }
    if (isNewPart || entryOverhead > 0) {
      if (isNewPart) {
        entry.parts.set(input.part, { content: input.content, sha256: actualPartSha, bytes: partBytes });
        entry.payloadBytes += partBytes;
      }
      entry.totalBytes += addedBytes;
      this.globalBytes += addedBytes;
      this.grantBytes.set(input.grant_id, (this.grantBytes.get(input.grant_id) ?? 0) + addedBytes);
    }
    entry.updatedAtMs = nowMs;

    if (entry.parts.size < entry.total_parts) {
      return {
        ok: true,
        complete: false,
        received_parts: entry.parts.size,
        total_parts: entry.total_parts,
        staged_bytes: entry.totalBytes,
      };
    }

    // All parts arrived: reassemble, verify whole_sha256, run Core-side
    // relayV2Sanitize() BEFORE returning clean parts for SQLite commit.
    const rawParts: string[] = [];
    for (let p = 1; p <= entry.total_parts; p++) {
      const partObj = entry.parts.get(p);
      if (!partObj) {
        return {
          ok: true,
          complete: false,
          received_parts: entry.parts.size,
          total_parts: entry.total_parts,
          staged_bytes: entry.totalBytes,
        };
      }
      rawParts.push(partObj.content);
    }
    const collectedNonces = [...entry.deferredNonces];
    const wholeRaw = rawParts.join('');
    const actualWholeSha = sha256Hex(wholeRaw);
    this.dropEntry(key);

    if (!safeHexEqual(actualWholeSha, input.whole_sha256)) {
      return {
        ok: false,
        status: 400,
        code: 'whole_sha256_mismatch',
        message: 'Reassembled artifact SHA-256 does not match declared whole_sha256',
      };
    }

    const wholeSan = relayV2Sanitize(
      wholeRaw,
      input.kind === 'handoff_manifest' ? { ...input.sanitizeOpts, detectOnly: true, blockLikelyKeys: true } : input.sanitizeOpts,
    );
    if (!wholeSan.ok) {
      const err = relaySecretBlockedError('artifact rejected in non-persistent quarantine: ' + wholeSan.reason);
      return {
        ok: false,
        status: 422,
        code: 'relay_secret_blocked',
        message: err.message,
        envelope: renderRelayV2Error(err, defaultRelayV2RenderContext('http')),
      };
    }

    // Preserve the whole-object sanitized string so boundary-spanning workspace-path
    // rewrites are never lost when splitting back into stored parts.
    const cleanWhole = String(wholeSan.value);
    const cleanParts: string[] = [];
    if (rawParts.length === 1) {
      cleanParts.push(cleanWhole);
    } else {
      const codePoints = Array.from(cleanWhole);
      const partCps = Math.max(1, Math.ceil(codePoints.length / rawParts.length));
      for (let idx = 0; idx < codePoints.length; idx += partCps) {
        cleanParts.push(codePoints.slice(idx, idx + partCps).join(''));
      }
      if (cleanParts.length === 0) cleanParts.push('');
    }

    const cleanJoined = cleanParts.join('');
    return {
      ok: true,
      complete: true,
      artifact_ref: input.artifact_ref,
      kind: input.kind,
      cleanParts,
      whole_sha256: sha256Hex(cleanJoined),
      total_bytes: Buffer.byteLength(cleanJoined, 'utf8'),
      deferredNonces: collectedNonces,
    };
  }
}

export interface RawWorkerEventSubmission {
  event_id?: unknown;
  kind?: unknown;
  ts?: unknown;
  turn_id?: unknown;
  item_id?: unknown;
  redacted?: unknown;
  payload?: unknown;
  payload_json?: unknown;
  payload_sha256?: unknown;
}

export type VerifyWorkerEventsResult =
  | { ok: true; events: AppendEventInput[] }
  | { ok: false; status: 400; code: string; message: string };

/**
 * Validate and sanitize a worker event batch BEFORE entering any SQLite
 * transaction. Secret-bearing event payloads fail closed to redacted=true with
 * payload_json=null so WAL sequences never wedge and raw secrets never reach SQLite.
 */
export function verifyAndSanitizeWorkerEventBatch(
  rawEvents: unknown,
  sanitizeOpts: RelayV2SanitizeOpts = {},
): VerifyWorkerEventsResult {
  if (!Array.isArray(rawEvents) || rawEvents.length === 0) {
    return { ok: false, status: 400, code: 'invalid_events', message: 'events must be a non-empty array' };
  }
  if (rawEvents.length > RELAY_V2_MAX_EVENTS_PER_BATCH) {
    return {
      ok: false,
      status: 400,
      code: 'event_batch_too_large',
      message: `Batch exceeds maximum of ${RELAY_V2_MAX_EVENTS_PER_BATCH} events`,
    };
  }

  const out: AppendEventInput[] = [];
  for (let i = 0; i < rawEvents.length; i++) {
    const raw = rawEvents[i] as RawWorkerEventSubmission | null;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { ok: false, status: 400, code: 'invalid_event', message: `Event at index ${i} must be an object` };
    }
    if (typeof raw.event_id !== 'string' || raw.event_id.trim().length === 0 || raw.event_id.length > 160) {
      return { ok: false, status: 400, code: 'invalid_event_id', message: `Invalid event_id at index ${i}` };
    }
    if (typeof raw.kind !== 'string' || !VALID_EVENT_KINDS.has(raw.kind)) {
      return { ok: false, status: 400, code: 'invalid_event_kind', message: `Invalid event kind at index ${i}` };
    }
    if (typeof raw.ts !== 'string' || parseStrictIsoMs(raw.ts) === null) {
      return { ok: false, status: 400, code: 'invalid_event_ts', message: `Invalid ISO-8601 ts at index ${i}` };
    }
    const turnId = raw.turn_id === undefined || raw.turn_id === null ? null : typeof raw.turn_id === 'string' && raw.turn_id.length <= 160 ? raw.turn_id : undefined;
    const itemId = raw.item_id === undefined || raw.item_id === null ? null : typeof raw.item_id === 'string' && raw.item_id.length <= 160 ? raw.item_id : undefined;
    if (turnId === undefined || itemId === undefined) {
      return { ok: false, status: 400, code: 'invalid_event_ids', message: `turn_id and item_id must be string (<=160 chars) or null at index ${i}` };
    }
    if (raw.payload_sha256 !== undefined && (typeof raw.payload_sha256 !== 'string' || !SHA256_LOWER_RE.test(raw.payload_sha256))) {
      return { ok: false, status: 400, code: 'invalid_payload_sha256', message: `Invalid payload_sha256 at index ${i}` };
    }

    const declaredRedacted = raw.redacted === true;
    let rawPayloadStr: string | null = null;
    if (!declaredRedacted) {
      if (typeof raw.payload_json === 'string') {
        rawPayloadStr = raw.payload_json;
      } else if (raw.payload !== undefined && raw.payload !== null) {
        if (typeof raw.payload !== 'object' || Array.isArray(raw.payload)) {
          return { ok: false, status: 400, code: 'invalid_event_payload', message: `Event payload must be an object or null at index ${i}` };
        }
        rawPayloadStr = JSON.stringify(raw.payload);
      }
    }

    // Verify caller-declared payload_sha256 against raw pre-sanitized bytes before redaction/rewrite.
    const rawSha = sha256Hex(rawPayloadStr ?? '');
    if (typeof raw.payload_sha256 === 'string' && !safeHexEqual(raw.payload_sha256, rawSha)) {
      return { ok: false, status: 400, code: 'payload_sha256_mismatch', message: `Event payload_sha256 mismatch at index ${i}` };
    }

    if (declaredRedacted || rawPayloadStr === null) {
      out.push({
        event_id: raw.event_id,
        kind: raw.kind as RelayV2EventKind,
        ts: raw.ts,
        turn_id: turnId,
        item_id: itemId,
        redacted: declaredRedacted,
        payload_json: null,
        payload_sha256: sha256Hex(''),
      });
      continue;
    }

    let parsedObj: unknown;
    try {
      parsedObj = JSON.parse(rawPayloadStr);
    } catch { // silent-read-ok: malformed JSON payload fails closed cleanly as 400
      return { ok: false, status: 400, code: 'invalid_event_payload_json', message: `Malformed payload_json at index ${i}` };
    }
    if (!parsedObj || typeof parsedObj !== 'object' || Array.isArray(parsedObj)) {
      return { ok: false, status: 400, code: 'invalid_event_payload_json', message: `payload_json must encode a JSON object at index ${i}` };
    }

    const san = relayV2Sanitize(parsedObj, sanitizeOpts);
    if (!san.ok) {
      out.push({
        event_id: raw.event_id,
        kind: raw.kind as RelayV2EventKind,
        ts: raw.ts,
        turn_id: turnId,
        item_id: itemId,
        redacted: true,
        payload_json: null,
        payload_sha256: sha256Hex(''),
      });
      continue;
    }

    const cleanJson = JSON.stringify(san.value);
    out.push({
      event_id: raw.event_id,
      kind: raw.kind as RelayV2EventKind,
      ts: raw.ts,
      turn_id: turnId,
      item_id: itemId,
      redacted: false,
      payload_json: cleanJson,
      payload_sha256: sha256Hex(cleanJson),
    });
  }

  return { ok: true, events: out };
}

/**
 * Enforce Core-minted bound_session_id + agent_in_session observer grant
 * isolation (zero cross-session reads, zero self-approval, zero control).
 */
type BoundSessionRef = Pick<RelayV2SessionRecord, 'session_id' | 'owner_principal_id' | 'lease_owner_target_id' | 'harness_id'>;

export function enforceBoundSessionGrantIsolation(
  grant: RelayV2GrantRecord,
  sess: BoundSessionRef,
  surface: 'read' | 'control' | 'approve',
  nowMs: number = Date.now(),
): { allowed: true } | { allowed: false; status: 403 | 404; reason: string } {
  if (surface !== 'read' && (grant.bound_session_id !== null || grant.taint_flags.includes('agent_in_session'))) {
    return { allowed: false, status: 403, reason: 'agent_in_session_read_only' };
  }
  if (grant.bound_session_id !== null && grant.bound_session_id !== sess.session_id) {
    return { allowed: false, status: 404, reason: 'session_not_found' };
  }
  const action =
    surface === 'read'
      ? ({
          surface: 'read',
          session_id: sess.session_id,
          owner_principal_id: sess.owner_principal_id,
          target_id: sess.lease_owner_target_id,
          harness_id: sess.harness_id,
        } as const)
      : surface === 'approve'
        ? ({
            surface: 'approve',
            owner_principal_id: sess.owner_principal_id,
            target_id: sess.lease_owner_target_id,
            harness_id: sess.harness_id,
            risk_tier: 'high',
          } as const)
        : ({
            surface: 'control',
            owner_principal_id: sess.owner_principal_id,
            target_id: sess.lease_owner_target_id,
            harness_id: sess.harness_id,
          } as const);
  return authorizeRelayV2Grant(grant, action, nowMs);
}

/**
 * Enforce the taint floor on session_steer: any tainted session or tainted
 * caller grant requires enforced approvals on an os_isolated non-owner_only target.
 */
export function checkSteerTaintFloor(
  session: RelayV2SessionRecord,
  grant: RelayV2GrantRecord,
  target: RelayV2TargetRecord | null,
): { allowed: true; effective_taint: string[] } | { allowed: false; reason: 'taint_policy_violation'; effective_taint: string[] } {
  const effectiveTaint = Array.from(new Set([...session.taint_flags, ...grant.taint_flags]));
  if (effectiveTaint.length === 0) {
    return { allowed: true, effective_taint: [] };
  }
  const policyOk =
    session.approval_policy === 'ask_high_risk' ||
    session.approval_policy === 'ask_all' ||
    session.approval_policy === 'read_only';
  const ok =
    policyOk &&
    session.require_enforced_approvals &&
    target !== null &&
    target.isolation_level === 'os_isolated' &&
    target.can_enforce_approvals &&
    target.trust_tier !== 'owner_only';
  if (!ok) {
    return { allowed: false, reason: 'taint_policy_violation', effective_taint: effectiveTaint };
  }
  return { allowed: true, effective_taint: effectiveTaint };
}

/**
 * Full-closure PR 3 canary check verifying non-persistent artifact quarantine
 * leaves zero SQLite and zero WAL bytes on rejected secret artifacts, clean
 * harness env stripping drops ambient secrets, and UDS path resolution enforces
 * the <=96-byte UTF-8 sun_path bound.
 */
export function runCanaryWorkerQuarantineCheck(opts: {
  dbPath: string;
  scratchDir: string;
  nowMs: number;
  buildCleanEnv: (harnessId: 'claude-code', baseEnv: Record<string, string | undefined>) => Record<string, string>;
  resolveUdsPath: (o: { env: Record<string, string | undefined>; ensureDir: boolean }) => { socketPath: string; usedFallback: boolean };
}): { passed: boolean; detail: string; sentinelBytesLeaked: number } {
  const walPath = opts.dbPath + '-wal';
  const beforeDbSize = existsSync(opts.dbPath) ? statSync(opts.dbPath).size : 0;
  const beforeWalSize = existsSync(walPath) ? statSync(walPath).size : 0;

  const q = new RelayV2ArtifactQuarantine();
  const secretBody = 'BEGIN SECRET gbrain_rs_' + 'deadbeef'.repeat(8) + ' END';
  const sha = sha256Hex(secretBody);
  const res = q.stagePart({
    grant_id: 'g_canary',
    target_id: 't_canary',
    session_id: 's_canary',
    lease_epoch: 1,
    worker_incarnation_id: 'w_canary',
    artifact_ref: 'canary-secret-diff',
    kind: 'diff',
    part: 1,
    total_parts: 1,
    part_sha256: sha,
    whole_sha256: sha,
    content: secretBody,
    nowMs: opts.nowMs,
  });

  const afterDbSize = existsSync(opts.dbPath) ? statSync(opts.dbPath).size : 0;
  const afterWalSize = existsSync(walPath) ? statSync(walPath).size : 0;
  const zeroDiskDelta = beforeDbSize === afterDbSize && beforeWalSize === afterWalSize;
  const quarantineEmpty = q.stats().totalBytes === 0;
  const secretRejected = !res.ok && res.status === 422 && res.code === 'relay_secret_blocked';

  const sampleEnv = Object.fromEntries([
    ['PATH', '/usr/bin'],
    ['HOME', '/tmp'],
    ['ANTHROPIC_API_KEY', 'canary-ok'],
    ['GBRAIN_RELAY_TOKEN', 'canary-drop-1'],
    ['GBRAIN_RELAY_V2_WORKER_TOKEN', 'canary-drop-2'],
    ['GBRAIN_DATABASE_URL', 'canary-drop-3'],
    ['AWS_SECRET_ACCESS_KEY', 'canary-drop-4'],
    ['SUPABASE_SERVICE_ROLE_KEY', 'canary-drop-5'],
    ['RANDOM_UNLISTED_SECRET', 'canary-drop-6'],
  ]);
  const cleanEnv = opts.buildCleanEnv('claude-code', sampleEnv);
  const envClean =
    cleanEnv.PATH === '/usr/bin' &&
    cleanEnv.ANTHROPIC_API_KEY === 'canary-ok' &&
    !('GBRAIN_RELAY_TOKEN' in cleanEnv) &&
    !('GBRAIN_RELAY_V2_WORKER_TOKEN' in cleanEnv) &&
    !('GBRAIN_DATABASE_URL' in cleanEnv) &&
    !('AWS_SECRET_ACCESS_KEY' in cleanEnv) &&
    !('SUPABASE_SERVICE_ROLE_KEY' in cleanEnv) &&
    !('RANDOM_UNLISTED_SECRET' in cleanEnv);

  const overlongHome = opts.scratchDir + '/' + 'a'.repeat(100);
  const uds = opts.resolveUdsPath({
    env: { GBRAIN_HOME: overlongHome, TMPDIR: opts.scratchDir, XDG_RUNTIME_DIR: opts.scratchDir },
    ensureDir: true,
  });
  const udsOk = uds.usedFallback && Buffer.byteLength(uds.socketPath, 'utf8') <= 96;

  const passed = secretRejected && zeroDiskDelta && quarantineEmpty && envClean && udsOk;
  return {
    passed,
    detail: `secret_rejected=${secretRejected} zero_wal_delta=${zeroDiskDelta} quarantine_empty=${quarantineEmpty} env_clean=${envClean} uds_fallback=${udsOk}`,
    sentinelBytesLeaked: zeroDiskDelta && quarantineEmpty ? 0 : secretBody.length,
  };
}
