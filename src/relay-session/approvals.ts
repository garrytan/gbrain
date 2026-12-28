/**
 * RFC 8785 JCS canonical approval schema, deterministic risk_tier classification,
 * and once-only atomic CAS approval resolution for GBrain Agent Relay v2 (§7.2).
 */
import { randomUUID } from 'node:crypto';
import { safeHexEqual } from '../core/timing-safe.ts';
import {
  RelayV2Error,
  relayEpochMismatchError,
  relayIdempotencyConflictError,
  relaySecretBlockedError,
} from './errors.ts';
import { relayV2Sanitize } from './sanitize.ts';
import type { RelayV2Store } from './store.ts';
import { enqueueWebhookDeliveriesForEventInTx } from './webhooks.ts';
import { sha256Hex } from './store-rows.ts';
import type {
  RelayV2ApprovalActionKind,
  RelayV2ApprovalStatus,
  RelayV2CommandKind,
  RelayV2CommandStatus,
  RelayV2GrantRecord,
  RelayV2RiskTier,
} from './types.ts';

export interface RelayV2CommandRecord {
  command_id: string;
  session_id: string;
  principal_id: string;
  grant_id: string;
  target_id: string;
  kind: RelayV2CommandKind;
  idempotency_key: string;
  request_hash: string;
  expected_epoch: number | null;
  payload: Record<string, unknown>;
  status: RelayV2CommandStatus;
  attempt_token: string | null;
  attempt_expires_at: string | null;
  native_receipt: Record<string, unknown> | null;
  result: Record<string, unknown> | null;
  error_code: string | null;
  created_at: string;
  updated_at: string;
  expires_at: string;
}

export interface RelayV2ApprovalRecord {
  approval_id: string;
  session_id: string;
  lease_epoch: number;
  worker_incarnation_id: string;
  event_seq: number;
  native_request_id: string;
  action_kind: RelayV2ApprovalActionKind;
  canonical_action_json: string;
  canonical_action_sha256: string;
  risk_tier: RelayV2RiskTier;
  display_title: string;
  display_summary: string;
  form_schema: Record<string, unknown> | null;
  url_target: string | null;
  status: RelayV2ApprovalStatus;
  decided_by_principal_id: string | null;
  decided_by_grant_id: string | null;
  decision_note: string | null;
  form_values: Record<string, unknown> | null;
  delivery_command_id: string | null;
  delivery_status: 'none' | 'queued' | 'delivered' | 'invalidated';
  created_at: string;
  expires_at: string;
  resolved_at: string | null;
}


const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const SENSITIVE_FILE_PATH_PATTERNS: readonly RegExp[] = [
  /(?:^|\/)\.git(?:\/|$)/i,
  /(?:^|\/)\.gitattributes$/i,
  /(?:^|\/)\.gitmodules$/i,
  /(?:^|\/)\.claude(?:\/|$)/i,
  /(?:^|\/)\.codex(?:\/|$)/i,
  /(?:^|\/)\.gemini(?:\/|$)/i,
  /(?:^|\/)\.opencode(?:\/|$)/i,
  /(?:^|\/)\.mcp\.json$/i,
  /(?:^|\/)\.env(?:\..+)?$/i,
  /(?:^|\/)\.envrc$/i,
];

function parseJsonOrNull<T = Record<string, unknown>>(raw: unknown): T | null {
  if (typeof raw !== 'string' || raw.length === 0) return null;
  try {
    return JSON.parse(raw) as T;
  } catch { // silent-read-ok: malformed JSON column degrades to null on row mapping
    return null;
  }
}

export function mapCommandRow(row: Record<string, unknown>): RelayV2CommandRecord {
  return {
    command_id: String(row.command_id),
    session_id: String(row.session_id),
    principal_id: String(row.principal_id),
    grant_id: String(row.grant_id),
    target_id: String(row.target_id),
    kind: String(row.kind) as RelayV2CommandKind,
    idempotency_key: String(row.idempotency_key),
    request_hash: String(row.request_hash),
    expected_epoch: row.expected_epoch == null ? null : Number(row.expected_epoch),
    payload: parseJsonOrNull(row.payload_json) ?? {},
    status: String(row.status) as RelayV2CommandStatus,
    attempt_token: row.attempt_token == null ? null : String(row.attempt_token),
    attempt_expires_at: row.attempt_expires_at == null ? null : String(row.attempt_expires_at),
    native_receipt: parseJsonOrNull(row.native_receipt_json),
    result: parseJsonOrNull(row.result_json),
    error_code: row.error_code == null ? null : String(row.error_code),
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
    expires_at: String(row.expires_at),
  };
}

export function mapApprovalRow(row: Record<string, unknown>): RelayV2ApprovalRecord {
  return {
    approval_id: String(row.approval_id),
    session_id: String(row.session_id),
    lease_epoch: Number(row.lease_epoch),
    worker_incarnation_id: String(row.worker_incarnation_id),
    event_seq: Number(row.event_seq),
    native_request_id: String(row.native_request_id),
    action_kind: String(row.action_kind) as RelayV2ApprovalActionKind,
    canonical_action_json: String(row.canonical_action_json),
    canonical_action_sha256: String(row.canonical_action_sha256),
    risk_tier: String(row.risk_tier) as RelayV2RiskTier,
    display_title: String(row.display_title),
    display_summary: String(row.display_summary),
    form_schema: parseJsonOrNull(row.form_schema_json),
    url_target: row.url_target == null ? null : String(row.url_target),
    status: String(row.status) as RelayV2ApprovalStatus,
    decided_by_principal_id: row.decided_by_principal_id == null ? null : String(row.decided_by_principal_id),
    decided_by_grant_id: row.decided_by_grant_id == null ? null : String(row.decided_by_grant_id),
    decision_note: row.decision_note == null ? null : String(row.decision_note),
    form_values: parseJsonOrNull(row.form_values_json),
    delivery_command_id: row.delivery_command_id == null ? null : String(row.delivery_command_id),
    delivery_status: String(row.delivery_status ?? 'none') as RelayV2ApprovalRecord['delivery_status'],
    created_at: String(row.created_at),
    expires_at: String(row.expires_at),
    resolved_at: row.resolved_at == null ? null : String(row.resolved_at),
  };
}


export function canonicalizeJcs(value: unknown): string {
  if (value === null) return 'null';
  const t = typeof value;
  if (t === 'boolean') return value ? 'true' : 'false';
  if (t === 'number') {
    if (!Number.isFinite(value as number)) {
      throw new Error('RFC 8785 JCS refuses non-finite numbers');
    }
    return Object.is(value, -0) ? '0' : JSON.stringify(value);
  }
  if (t === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) {
    return '[' + value.map((item) => (item === undefined ? 'null' : canonicalizeJcs(item))).join(',') + ']';
  }
  if (t === 'object') {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record)
      .filter((k) => record[k] !== undefined)
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    return '{' + keys.map((k) => JSON.stringify(k) + ':' + canonicalizeJcs(record[k])).join(',') + '}';
  }
  throw new Error('Unsupported value type for RFC 8785 JCS: ' + t);
}

function isOutsideWorkspacePath(pathRel: string): boolean {
  const normalized = pathRel.replace(/\\/g, '/');
  if (normalized.startsWith('/') || /^[a-zA-Z]:/.test(normalized)) return true;
  if (normalized.includes('\0')) return true;
  const parts = normalized.split('/');
  let depth = 0;
  for (const part of parts) {
    if (part === '' || part === '.') continue;
    if (part === '..') {
      depth--;
      if (depth < 0) return true;
    } else {
      depth++;
    }
  }
  return false;
}

function isSensitiveFilePath(pathRel: string): boolean {
  const normalized = pathRel.replace(/\\/g, '/');
  return SENSITIVE_FILE_PATH_PATTERNS.some((re) => re.test(normalized));
}

export function validateAndClassifyApprovalAction(
  actionKind: RelayV2ApprovalActionKind,
  rawAction: Record<string, unknown>,
  opts: { allowlistedReadOnlyMcpTools?: ReadonlySet<string> } = {},
): {
  action: Record<string, unknown>;
  risk_tier: RelayV2RiskTier;
  default_title: string;
  default_summary: string;
  url_target: string | null;
} {
  if (!rawAction || typeof rawAction !== 'object' || Array.isArray(rawAction)) {
    throw new Error('Approval action must be a non-null object');
  }
  switch (actionKind) {
    case 'command': {
      const argv = rawAction.argv;
      const cwdRel = rawAction.cwd_rel;
      const envKeys = rawAction.env_keys;
      if (
        !Array.isArray(argv) ||
        argv.length === 0 ||
        !argv.every((x) => typeof x === 'string' && x.length > 0) ||
        typeof cwdRel !== 'string' ||
        !Array.isArray(envKeys) ||
        !envKeys.every((x) => typeof x === 'string')
      ) {
        throw new Error('command approval requires { argv: string[], cwd_rel: string, env_keys: string[] }');
      }
      const action = { argv: [...argv], cwd_rel: cwdRel, env_keys: [...envKeys] };
      return {
        action,
        risk_tier: 'high',
        default_title: 'Run command: ' + argv[0],
        default_summary: 'Execute ' + argv.join(' ') + ' in ' + (cwdRel || '.'),
        url_target: null,
      };
    }
    case 'file_change': {
      const pathRel = rawAction.path_rel;
      const rawPathsRel = rawAction.paths_rel;
      const op = rawAction.op;
      const diffSha = rawAction.diff_sha256;
      if (
        typeof pathRel !== 'string' ||
        pathRel.length === 0 ||
        !['create', 'modify', 'delete', 'chmod'].includes(String(op)) ||
        typeof diffSha !== 'string' ||
        !SHA256_HEX_RE.test(diffSha)
      ) {
        throw new Error('file_change approval requires { path_rel, op: create|modify|delete|chmod, diff_sha256 }');
      }
      let extraPaths: string[] | null = null;
      if (rawPathsRel !== undefined) {
        if (
          !Array.isArray(rawPathsRel) ||
          rawPathsRel.length === 0 ||
          rawPathsRel.length > 256 ||
          !rawPathsRel.every((p) => typeof p === 'string' && p.length > 0)
        ) {
          throw new Error('file_change paths_rel must be a non-empty array of <= 256 non-empty path strings');
        }
        extraPaths = [...new Set([pathRel, ...(rawPathsRel as string[])])].sort();
      }
      const allPaths = extraPaths ?? [pathRel];
      const high = allPaths.some((p) => isOutsideWorkspacePath(p) || isSensitiveFilePath(p));
      const action: Record<string, unknown> = {
        path_rel: pathRel,
        ...(extraPaths ? { paths_rel: extraPaths } : {}),
        op: String(op),
        diff_sha256: diffSha,
      };
      const multiSuffix = extraPaths && extraPaths.length > 1 ? ' (+' + (extraPaths.length - 1) + ')' : '';
      return {
        action,
        risk_tier: high ? 'high' : 'medium',
        default_title: String(op) + ' file: ' + pathRel + multiSuffix,
        default_summary:
          'File ' + String(op) + ' on ' + allPaths.join(', ') + ' (sha256:' + diffSha.slice(0, 12) + ')',
        url_target: null,
      };
    }
    case 'mcp_tool': {
      const server = rawAction.server;
      const tool = rawAction.tool;
      const argsSha = rawAction.args_sha256;
      if (
        typeof server !== 'string' ||
        server.length === 0 ||
        typeof tool !== 'string' ||
        tool.length === 0 ||
        typeof argsSha !== 'string' ||
        !SHA256_HEX_RE.test(argsSha)
      ) {
        throw new Error('mcp_tool approval requires { server, tool, args_sha256 }');
      }
      const ann =
        rawAction.annotations && typeof rawAction.annotations === 'object' && !Array.isArray(rawAction.annotations)
          ? (rawAction.annotations as Record<string, unknown>)
          : null;
      const hasVerifiedAnnotations =
        ann !== null &&
        typeof ann.readOnlyHint === 'boolean' &&
        typeof ann.destructiveHint === 'boolean' &&
        typeof ann.openWorldHint === 'boolean';
      let riskTier: RelayV2RiskTier = 'high';
      if (hasVerifiedAnnotations && !ann!.destructiveHint && !ann!.openWorldHint) {
        const allowKey = server + ':' + tool;
        riskTier = ann!.readOnlyHint && opts.allowlistedReadOnlyMcpTools?.has(allowKey) ? 'low' : 'medium';
      }
      const action: Record<string, unknown> = {
        server,
        tool,
        args_sha256: argsSha,
        ...(hasVerifiedAnnotations
          ? {
              annotations: {
                readOnlyHint: Boolean(ann!.readOnlyHint),
                destructiveHint: Boolean(ann!.destructiveHint),
                openWorldHint: Boolean(ann!.openWorldHint),
              },
            }
          : {}),
      };
      return {
        action,
        risk_tier: riskTier,
        default_title: 'Call MCP tool: ' + server + '/' + tool,
        default_summary: 'Invoke ' + server + '/' + tool + ' (args sha256:' + argsSha.slice(0, 12) + ')',
        url_target: null,
      };
    }
    case 'permission': {
      const capability = rawAction.capability;
      const scope = rawAction.scope;
      if (typeof capability !== 'string' || !capability || typeof scope !== 'string' || !scope) {
        throw new Error('permission approval requires { capability, scope }');
      }
      return {
        action: { capability, scope },
        risk_tier: 'high',
        default_title: 'Grant permission: ' + capability,
        default_summary: 'Permission ' + capability + ' on ' + scope,
        url_target: null,
      };
    }
    case 'elicitation_form': {
      const schemaSha = rawAction.schema_sha256;
      if (typeof schemaSha !== 'string' || !SHA256_HEX_RE.test(schemaSha)) {
        throw new Error('elicitation_form approval requires { schema_sha256 }');
      }
      return {
        action: { schema_sha256: schemaSha },
        risk_tier: 'medium',
        default_title: 'Submit elicitation form',
        default_summary: 'Structured form input (schema sha256:' + schemaSha.slice(0, 12) + ')',
        url_target: null,
      };
    }
    case 'elicitation_url': {
      const urlHttps = rawAction.url_https;
      const registrableDomain = rawAction.registrable_domain;
      if (
        typeof urlHttps !== 'string' ||
        !urlHttps.startsWith('https://') ||
        typeof registrableDomain !== 'string' ||
        registrableDomain.trim().length === 0
      ) {
        throw new Error('elicitation_url approval requires { url_https (https://), registrable_domain }');
      }
      let parsed: URL;
      try {
        parsed = new URL(urlHttps);
      } catch { // silent-read-ok: invalid URL fails closed immediately below
        throw new Error('elicitation_url url_https is not a valid URL');
      }
      if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
        throw new Error('elicitation_url requires credential-free https:// URL');
      }
      const host = parsed.hostname.toLowerCase();
      const domain = registrableDomain.trim().toLowerCase();
      if (host !== domain && !host.endsWith('.' + domain)) {
        throw new Error('elicitation_url registrable_domain does not match URL hostname');
      }
      return {
        action: { url_https: urlHttps, registrable_domain: domain },
        risk_tier: 'high',
        default_title: 'Open external URL on ' + domain,
        default_summary: 'External HTTPS interaction with verified domain ' + domain,
        url_target: urlHttps,
      };
    }
  }
}

export function getPendingApprovalRecords(
  store: RelayV2Store,
  sessionId: string,
  nowIso: string = new Date().toISOString(),
): RelayV2ApprovalRecord[] {
  const rows = store
    .prepareStatement(
      "SELECT * FROM relay_v2_approvals WHERE session_id = ? AND ((status = 'pending' AND expires_at > ?) OR delivery_status = 'queued') ORDER BY event_seq ASC",
    )
    .all(sessionId, nowIso) as Record<string, unknown>[];
  return rows.map(mapApprovalRow);
}

export function getApprovalById(store: RelayV2Store, approvalId: string): RelayV2ApprovalRecord | null {
  const row = store
    .prepareStatement('SELECT * FROM relay_v2_approvals WHERE approval_id = ?')
    .get(approvalId) as Record<string, unknown> | null;
  return row ? mapApprovalRow(row) : null;
}


export interface CanonicalApprovalEnvelopeInput {
  session_id: string;
  target_id: string;
  workspace_handle: string;
  lease_epoch: number;
  worker_incarnation_id: string;
  native_request_id: string;
  action_kind: RelayV2ApprovalActionKind;
  action: Record<string, unknown>;
  sanitizeOpts?: import('./sanitize.ts').RelayV2SanitizeOpts;
  allowlistedReadOnlyMcpTools?: ReadonlySet<string>;
}

export interface CanonicalApprovalEnvelopeResult {
  action: Record<string, unknown>;
  risk_tier: RelayV2RiskTier;
  default_title: string;
  default_summary: string;
  url_target: string | null;
  canonical_action_json: string;
  canonical_action_sha256: string;
}

/**
 * Single source of truth for RFC 8785 JCS domain-separated approval envelopes
 * shared by Core (`createSessionApproval`) and southbound drivers so
 * `canonical_action_sha256` matches bit-for-bit on both sides.
 */
export function computeCanonicalApprovalEnvelope(
  input: CanonicalApprovalEnvelopeInput,
): CanonicalApprovalEnvelopeResult {
  const validated = validateAndClassifyApprovalAction(input.action_kind, input.action, {
    allowlistedReadOnlyMcpTools: input.allowlistedReadOnlyMcpTools,
  });
  const actionSan = relayV2Sanitize(validated.action, input.sanitizeOpts ?? {});
  if (!actionSan.ok) throw relaySecretBlockedError('approval action blocked: ' + actionSan.reason);
  const cleanAction = actionSan.value as Record<string, unknown>;
  const canonicalObj = {
    domain: 'gbrain-relay-v2-approval',
    v: 1,
    session_id: input.session_id,
    target_id: input.target_id,
    workspace_handle: input.workspace_handle,
    lease_epoch: input.lease_epoch,
    worker_incarnation_id: input.worker_incarnation_id,
    native_request_id: input.native_request_id,
    action_kind: input.action_kind,
    action: cleanAction,
  };
  const canonicalJson = canonicalizeJcs(canonicalObj);
  return {
    action: cleanAction,
    risk_tier: validated.risk_tier,
    default_title: validated.default_title,
    default_summary: validated.default_summary,
    url_target: validated.url_target,
    canonical_action_json: canonicalJson,
    canonical_action_sha256: sha256Hex(canonicalJson),
  };
}

export interface CreateApprovalInput {
  session_id: string;
  lease_epoch: number;
  worker_incarnation_id: string;
  native_request_id: string;
  action_kind: RelayV2ApprovalActionKind;
  action: Record<string, unknown>;
  display_title?: string;
  display_summary?: string;
  form_schema?: Record<string, unknown> | null;
  expires_at?: string;
  turn_id?: string | null;
  item_id?: string | null;
  allowlistedReadOnlyMcpTools?: ReadonlySet<string>;
  now?: Date;
}

export function createSessionApproval(
  store: RelayV2Store,
  input: CreateApprovalInput,
): { approval: RelayV2ApprovalRecord; deduplicated: boolean } {
  const now = input.now ?? new Date();
  const nowIso = now.toISOString();
  const expiresAt = input.expires_at ?? new Date(now.getTime() + 15 * 60 * 1000).toISOString();
  const validated = validateAndClassifyApprovalAction(input.action_kind, input.action, {
    allowlistedReadOnlyMcpTools: input.allowlistedReadOnlyMcpTools,
  });
  const sanitizeOpts = store.getSanitizeOptsForSession(input.session_id);
  const actionSan = relayV2Sanitize(validated.action, sanitizeOpts);
  if (!actionSan.ok) throw relaySecretBlockedError('approval action blocked: ' + actionSan.reason);
  const textSan = relayV2Sanitize(
    { title: input.display_title ?? validated.default_title, summary: input.display_summary ?? validated.default_summary },
    sanitizeOpts,
  );
  if (!textSan.ok) throw relaySecretBlockedError('approval display text blocked: ' + textSan.reason);
  const cleanText = textSan.value as { title: string; summary: string };

  let cleanFormSchema: Record<string, unknown> | null = null;
  if (input.form_schema !== undefined && input.form_schema !== null) {
    const formSan = relayV2Sanitize(input.form_schema, sanitizeOpts);
    if (!formSan.ok) throw relaySecretBlockedError('approval form_schema blocked: ' + formSan.reason);
    cleanFormSchema = formSan.value as Record<string, unknown>;
    if (input.action_kind === 'elicitation_form') {
      const actualSchemaSha = sha256Hex(canonicalizeJcs(cleanFormSchema));
      if (!safeHexEqual(String(validated.action.schema_sha256), actualSchemaSha)) {
        throw new Error('form_schema_sha256_mismatch');
      }
    }
  }

  return store.runInImmediateTx(() => {
    const sess = store.getSession(input.session_id);
    if (!sess) throw new Error('Session not found: ' + input.session_id);
    if (sess.lease_epoch !== input.lease_epoch) {
      throw relayEpochMismatchError(input.session_id, input.lease_epoch, sess.lease_epoch);
    }
    const canonicalObj = {
      domain: 'gbrain-relay-v2-approval',
      v: 1,
      session_id: sess.session_id,
      target_id: sess.lease_owner_target_id,
      workspace_handle: sess.workspace_handle,
      lease_epoch: input.lease_epoch,
      worker_incarnation_id: input.worker_incarnation_id,
      native_request_id: input.native_request_id,
      action_kind: input.action_kind,
      action: actionSan.value,
    };
    const canonicalJson = canonicalizeJcs(canonicalObj);
    const canonicalSha = sha256Hex(canonicalJson);

    const existing = store
      .prepareStatement(
        'SELECT * FROM relay_v2_approvals WHERE session_id = ? AND lease_epoch = ? AND worker_incarnation_id = ? AND native_request_id = ?',
      )
      .get(input.session_id, input.lease_epoch, input.worker_incarnation_id, input.native_request_id) as Record<string, unknown> | null;
    if (existing) {
      const mapped = mapApprovalRow(existing);
      if (!safeHexEqual(mapped.canonical_action_sha256, canonicalSha)) {
        throw new RelayV2Error({
          code: 'relay_idempotency_conflict',
          errorClass: 'caller',
          reason: 'approval_conflict',
          message: 'Native approval request changed canonical action hash on replay; rejected.',
          why: 'Call-bound approvals are immutable for a given (session, epoch, incarnation, native_request_id).',
          suggestion: 'Inspect the original pending approval instead of mutating its canonical action.',
          retryable: false,
          notAdmitted: true,
          httpStatus: 409,
          fix: { consent: [], actor: 'agent', why: 'Conflicting approval action rejected.', requires_exclusive: false },
        });
      }
      return { approval: mapped, deduplicated: true };
    }

    const approvalId = 'apr_' + randomUUID().replace(/-/g, '');
    const eventSeq = sess.last_seq + 1;
    const eventId = 'apr_req_' + approvalId;
    const eventPayload = JSON.stringify({
      approval_id: approvalId,
      native_request_id: input.native_request_id,
      action_kind: input.action_kind,
      canonical_action_sha256: canonicalSha,
      risk_tier: validated.risk_tier,
      display_title: cleanText.title,
      display_summary: cleanText.summary,
      ...(validated.url_target ? { url_target: validated.url_target } : {}),
    });
    const eventPayloadSha = sha256Hex(eventPayload);
    const eventBytes = Buffer.byteLength(eventPayload, 'utf8');

    store
      .prepareStatement(
        "INSERT INTO relay_v2_session_events (session_id, seq, event_id, payload_sha256, lease_epoch, ts, kind, turn_id, item_id, redacted, payload_json, bytes) VALUES (?, ?, ?, ?, ?, ?, 'approval.requested', ?, ?, 0, ?, ?)",
      )
      .run(sess.session_id, eventSeq, eventId, eventPayloadSha, input.lease_epoch, nowIso, input.turn_id ?? null, input.item_id ?? null, eventPayload, eventBytes);
    store
      .prepareStatement(
        'INSERT INTO relay_v2_event_dedupe (session_id, event_id, seq, payload_sha256, expires_at) VALUES (?, ?, ?, ?, ?)',
      )
      .run(sess.session_id, eventId, eventSeq, eventPayloadSha, new Date(now.getTime() + 86_400_000).toISOString());
    enqueueWebhookDeliveriesForEventInTx(store, {
      sessionId: sess.session_id,
      eventSeq,
      eventId,
      eventKind: 'approval.requested',
      eventTs: nowIso,
      leaseEpoch: input.lease_epoch,
      redacted: false,
      payloadJson: eventPayload,
      nowMs: now.getTime(),
    });
    store
      .prepareStatement('UPDATE relay_v2_sessions SET last_seq = ?, updated_at = ? WHERE session_id = ?')
      .run(eventSeq, nowIso, sess.session_id);
    store
      .prepareStatement(
        "INSERT INTO relay_v2_approvals (approval_id, session_id, lease_epoch, worker_incarnation_id, event_seq, native_request_id, action_kind, canonical_action_json, canonical_action_sha256, risk_tier, display_title, display_summary, form_schema_json, url_target, status, delivery_status, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', 'none', ?, ?)",
      )
      .run(
        approvalId, sess.session_id, input.lease_epoch, input.worker_incarnation_id, eventSeq,
        input.native_request_id, input.action_kind, canonicalJson, canonicalSha, validated.risk_tier,
        cleanText.title, cleanText.summary, cleanFormSchema ? JSON.stringify(cleanFormSchema) : null,
        validated.url_target, nowIso, expiresAt,
      );
    return { approval: getApprovalById(store, approvalId)!, deduplicated: false };
  });
}

export interface ResolveApprovalInput {
  session_id: string;
  approval_id: string;
  decision: 'approve' | 'deny';
  expected_canonical_sha256: string;
  grant: RelayV2GrantRecord;
  idempotency_key: string;
  form_values?: Record<string, unknown>;
  note?: string;
  now?: Date;
}

export function resolveSessionApprovalInStore(
  store: RelayV2Store,
  input: ResolveApprovalInput,
): {
  approval: RelayV2ApprovalRecord;
  command: RelayV2CommandRecord;
  idempotent_replay: boolean;
  auto_denied_tainted_high_risk: boolean;
  taint_warning: boolean;
} {
  const now = input.now ?? new Date();
  const nowIso = now.toISOString();
  const sanitizeOpts = store.getSanitizeOptsForSession(input.session_id);
  let cleanNote: string | undefined;
  if (input.note !== undefined) {
    const noteSan = relayV2Sanitize(input.note, sanitizeOpts);
    if (!noteSan.ok) throw relaySecretBlockedError('approval note blocked: ' + noteSan.reason);
    cleanNote = String(noteSan.value);
  }
  let cleanFormValues: Record<string, unknown> | undefined;
  if (input.form_values !== undefined) {
    const formSan = relayV2Sanitize(input.form_values, sanitizeOpts);
    if (!formSan.ok) throw relaySecretBlockedError('approval form_values blocked: ' + formSan.reason);
    cleanFormValues = formSan.value as Record<string, unknown>;
  }
  const requestHash = sha256Hex(
    canonicalizeJcs({
      kind: 'approve',
      session_id: input.session_id,
      approval_id: input.approval_id,
      decision: input.decision,
      expected_canonical_sha256: input.expected_canonical_sha256,
      form_values: cleanFormValues ?? null,
      note: cleanNote ?? null,
    }),
  );

  const txResult = store.runInImmediateTx(() => {
    const sess = store.getSession(input.session_id);
    if (!sess) throw new Error('session_not_found');

    const existingCmdRow = store
      .prepareStatement('SELECT * FROM relay_v2_commands WHERE session_id = ? AND idempotency_key = ?')
      .get(input.session_id, input.idempotency_key) as Record<string, unknown> | null;
    if (existingCmdRow) {
      const existingCmd = mapCommandRow(existingCmdRow);
      if (existingCmd.request_hash !== requestHash) throw relayIdempotencyConflictError(input.idempotency_key);
      const existingApr = getApprovalById(store, input.approval_id);
      if (!existingApr) throw new Error('approval_not_found');
      return {
        expired: false as const,
        approval: existingApr,
        command: existingCmd,
        idempotent_replay: true,
        auto_denied_tainted_high_risk:
          existingApr.status === 'denied' && input.decision === 'approve' && sess.auto_deny_tainted_high_risk,
        taint_warning: sess.taint_flags.length > 0,
      };
    }

    const approval = getApprovalById(store, input.approval_id);
    if (!approval || approval.session_id !== input.session_id) throw new Error('approval_not_found');
    if (approval.status !== 'pending') throw new Error('approval_already_resolved:' + approval.status);
    if (Date.parse(approval.expires_at) <= now.getTime()) {
      // Commit the expiry transition cleanly before surfacing approval_expired outside the tx.
      store
        .prepareStatement("UPDATE relay_v2_approvals SET status = 'expired', resolved_at = ? WHERE approval_id = ? AND status = 'pending'")
        .run(nowIso, approval.approval_id);
      return { expired: true as const };
    }
    if (input.grant.taint_flags.length > 0 && approval.risk_tier === 'high') {
      throw new Error('tainted_approver_blocked_high_risk');
    }
    if (!SHA256_HEX_RE.test(input.expected_canonical_sha256) || !safeHexEqual(approval.canonical_action_sha256, input.expected_canonical_sha256)) {
      throw new Error('canonical_action_sha256_mismatch');
    }

    const autoDenied =
      input.decision === 'approve' &&
      sess.auto_deny_tainted_high_risk &&
      sess.taint_flags.length > 0 &&
      approval.risk_tier === 'high';
    const effectiveDecision: 'approve' | 'deny' = autoDenied ? 'deny' : input.decision;
    const resolvedStatus: RelayV2ApprovalStatus = effectiveDecision === 'approve' ? 'approved' : 'denied';
    const commandId = 'cmd_' + randomUUID().replace(/-/g, '');

    const cas = store
      .prepareStatement(
        "UPDATE relay_v2_approvals SET status = ?, decided_by_principal_id = ?, decided_by_grant_id = ?, decision_note = ?, form_values_json = ?, delivery_command_id = ?, delivery_status = 'queued', resolved_at = ? WHERE approval_id = ? AND session_id = ? AND status = 'pending'",
      )
      .run(
        resolvedStatus, input.grant.principal_id, input.grant.grant_id,
        autoDenied ? 'auto_denied_tainted_high_risk' : (cleanNote ?? null),
        cleanFormValues ? JSON.stringify(cleanFormValues) : null,
        commandId, nowIso, approval.approval_id, input.session_id,
      );
    if (cas.changes !== 1) throw new Error('approval_already_resolved');

    const payload = {
      approval_id: approval.approval_id,
      native_request_id: approval.native_request_id,
      decision: effectiveDecision,
      canonical_action_sha256: approval.canonical_action_sha256,
      ...(cleanFormValues ? { form_values: cleanFormValues } : {}),
      ...(cleanNote ? { note: cleanNote } : {}),
    };
    store
      .prepareStatement(
        "INSERT INTO relay_v2_commands (command_id, session_id, principal_id, grant_id, target_id, kind, idempotency_key, request_hash, expected_epoch, payload_json, status, created_at, updated_at, expires_at) VALUES (?, ?, ?, ?, ?, 'approve', ?, ?, ?, ?, 'queued', ?, ?, ?)",
      )
      .run(
        commandId, sess.session_id, input.grant.principal_id, input.grant.grant_id,
        sess.lease_owner_target_id, input.idempotency_key, requestHash, sess.lease_epoch,
        JSON.stringify(payload), nowIso, nowIso, new Date(now.getTime() + 900_000).toISOString(),
      );
    const cmdRow = store.prepareStatement('SELECT * FROM relay_v2_commands WHERE command_id = ?').get(commandId) as Record<string, unknown>;
    return {
      expired: false as const,
      approval: getApprovalById(store, approval.approval_id)!,
      command: mapCommandRow(cmdRow),
      idempotent_replay: false,
      auto_denied_tainted_high_risk: autoDenied,
      taint_warning: sess.taint_flags.length > 0,
    };
  });
  if (txResult.expired) {
    throw new Error('approval_expired');
  }
  return {
    approval: txResult.approval,
    command: txResult.command,
    idempotent_replay: txResult.idempotent_replay,
    auto_denied_tainted_high_risk: txResult.auto_denied_tainted_high_risk,
    taint_warning: txResult.taint_warning,
  };
}

export function markApprovalDelivered(
  store: RelayV2Store,
  approvalId: string,
  commandId: string,
  nowIso: string = new Date().toISOString(),
): void {
  store.runInImmediateTx(() => {
    store
      .prepareStatement("UPDATE relay_v2_approvals SET delivery_status = 'delivered' WHERE approval_id = ? AND delivery_command_id = ? AND delivery_status = 'queued'")
      .run(approvalId, commandId);
    store
      .prepareStatement("UPDATE relay_v2_commands SET status = 'applied', updated_at = ? WHERE command_id = ? AND status IN ('queued', 'leased')")
      .run(nowIso, commandId);
  });
}

