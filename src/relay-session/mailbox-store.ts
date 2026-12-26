/**
 * Durable SQLite store operations for GBrain Agent Relay v2 Peer Mailbox.
 *
 * Uses RelayV2Store.prepareStatement() / runInImmediateTx() ONLY so every
 * prepared statement finalizes synchronously on store.close(). Zero BrainEngine
 * or src/relay/ coupling.
 */
import { createHash, randomUUID } from 'node:crypto';
import {
  RelayV2Error,
  relayIdempotencyConflictError,
  relayMailboxE2eeInvalidError,
  relayMailboxE2eeRequiredError,
  relayMailboxLeaseConflictError,
  relayMailboxRouteForbiddenError,
  relaySecretBlockedError,
} from './errors.ts';
import { authorizeRelayV2Grant } from './grants.ts';
import { verifyMailboxE2eeV1Envelope } from './mailbox-e2ee.ts';
import { relayV2Sanitize } from './sanitize.ts';
import type { RelayV2Store } from './store.ts';
import {
  RELAY_V2_MAILBOX_DEFAULT_RETENTION_SECONDS,
  RELAY_V2_MAILBOX_MAX_RETENTION_SECONDS,
  type RelayV2E2eeV1Envelope,
  type RelayV2GrantRecord,
  type RelayV2MailboxContentMode,
  type RelayV2MailboxMessageRecord,
  type RelayV2MailboxMessageStatus,
  type RelayV2MailboxRouteRecord,
  type RelayV2MailboxScope,
  type RelayV2MailboxThreadRecord,
} from './types.ts';
import { enqueueMailboxWebhookDeliveriesInTx } from './webhooks.ts';

const PRINCIPAL_ID_RE = /^[A-Za-z0-9._:@/-]{1,128}$/;
const THREAD_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const MESSAGE_ID_RE = /^[A-Za-z0-9._:-]{8,128}$/;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const MAX_PLAINTEXT_BODY_BYTES = 196_608;
const MAX_METADATA_BYTES = 1_024;
const MAX_METADATA_KEYS = 8;

function canonicalizeValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalizeValue);
  if (value && typeof value === 'object') {
    const src = value as Record<string, unknown>;
    const out: Record<string, unknown> = Object.create(null);
    for (const k of Object.keys(src).sort()) {
      Object.defineProperty(out, k, {
        value: canonicalizeValue(src[k]),
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
    return out;
  }
  return value;
}

export function computeMailboxRequestHash(parts: {
  op: 'send' | 'reply';
  to_principal_id: string;
  thread_id: string | null;
  in_reply_to: string | null;
  message_id: string | null;
  content_mode: RelayV2MailboxContentMode;
  body: unknown;
  metadata: Record<string, string | number | boolean | null> | null;
}): string {
  const canonical = JSON.stringify(canonicalizeValue(parts));
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

function mapRouteRow(row: Record<string, unknown>): RelayV2MailboxRouteRecord {
  return {
    route_id: String(row.route_id),
    from_principal_id: String(row.from_principal_id),
    to_principal_id: String(row.to_principal_id),
    require_e2ee: Number(row.require_e2ee) === 1,
    allowed_thread_prefix: row.allowed_thread_prefix ? String(row.allowed_thread_prefix) : null,
    retention_seconds:
      row.retention_seconds === null || row.retention_seconds === undefined ? null : Number(row.retention_seconds),
    created_at: String(row.created_at),
    revoked_at: row.revoked_at ? String(row.revoked_at) : null,
  };
}

function mapThreadRow(row: Record<string, unknown>): RelayV2MailboxThreadRecord {
  return {
    thread_id: String(row.thread_id),
    participant_a: String(row.participant_a),
    participant_b: String(row.participant_b),
    created_by_principal_id: String(row.created_by_principal_id),
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
  };
}

function mapMessageRow(row: Record<string, unknown>): RelayV2MailboxMessageRecord {
  let parsedBody: Record<string, unknown> | RelayV2E2eeV1Envelope | null = null;
  if (typeof row.body_json === 'string' && row.body_json.length > 0) {
    try { parsedBody = JSON.parse(row.body_json) as Record<string, unknown>; } catch { /* silent-read-ok */ }
  }
  let parsedMeta: Record<string, string | number | boolean | null> | null = null;
  if (typeof row.metadata_json === 'string' && row.metadata_json.length > 0) {
    try { parsedMeta = JSON.parse(row.metadata_json) as Record<string, string | number | boolean | null>; } catch { /* silent-read-ok */ }
  }
  return {
    message_id: String(row.message_id),
    seq: Number(row.seq),
    thread_id: String(row.thread_id),
    in_reply_to: row.in_reply_to ? String(row.in_reply_to) : null,
    from_principal_id: String(row.from_principal_id),
    to_principal_id: String(row.to_principal_id),
    from_grant_id: String(row.from_grant_id),
    idempotency_key: String(row.idempotency_key),
    request_hash: String(row.request_hash),
    content_mode: String(row.content_mode) as RelayV2MailboxContentMode,
    body: parsedBody,
    metadata: parsedMeta,
    status: String(row.status) as RelayV2MailboxMessageStatus,
    lease_id: row.lease_id ? String(row.lease_id) : null,
    lease_expires_at: row.lease_expires_at ? String(row.lease_expires_at) : null,
    leased_by_grant_id: row.leased_by_grant_id ? String(row.leased_by_grant_id) : null,
    delivery_count: Number(row.delivery_count ?? 0),
    last_leased_at: row.last_leased_at ? String(row.last_leased_at) : null,
    acked_at: row.acked_at ? String(row.acked_at) : null,
    acked_by_grant_id: row.acked_by_grant_id ? String(row.acked_by_grant_id) : null,
    acked_lease_id: row.acked_lease_id ? String(row.acked_lease_id) : null,
    created_at: String(row.created_at),
    expires_at: String(row.expires_at),
    purged_at: row.purged_at ? String(row.purged_at) : null,
  };
}

export function validatePrincipalId(raw: string, field = 'principal_id'): string {
  const trimmed = raw.trim();
  if (!PRINCIPAL_ID_RE.test(trimmed)) {
    throw new MailboxBadRequestError(`${field} must match ^[A-Za-z0-9._:@/-]{1,128}$`);
  }
  return trimmed;
}

function normalizedPair(a: string, b: string): [string, string] {
  return a <= b ? [a, b] : [b, a];
}

// ── Route ACL CRUD & Revocation ─────────────────────────────────────────────

export interface CreateMailboxRouteInput {
  from_principal_id: string;
  to_principal_id: string;
  bidirectional?: boolean;
  require_e2ee?: boolean;
  allowed_thread_prefix?: string | null;
  retention_seconds?: number | null;
  now?: Date;
}

export function createMailboxRoute(
  store: RelayV2Store,
  input: CreateMailboxRouteInput,
): RelayV2MailboxRouteRecord[] {
  const from = validatePrincipalId(input.from_principal_id, 'from_principal_id');
  const to = validatePrincipalId(input.to_principal_id, 'to_principal_id');
  if (input.allowed_thread_prefix !== undefined && input.allowed_thread_prefix !== null) {
    if (!THREAD_ID_RE.test(input.allowed_thread_prefix)) {
      throw new Error('allowed_thread_prefix must match ^[A-Za-z0-9._:-]{1,128}$');
    }
  }
  if (input.retention_seconds !== undefined && input.retention_seconds !== null) {
    if (!Number.isInteger(input.retention_seconds) || input.retention_seconds < 60 || input.retention_seconds > RELAY_V2_MAILBOX_MAX_RETENTION_SECONDS) {
      throw new Error(`retention_seconds must be an integer between 60 and ${RELAY_V2_MAILBOX_MAX_RETENTION_SECONDS}`);
    }
  }
  const nowIso = (input.now ?? new Date()).toISOString();
  const pairs: Array<[string, string]> = input.bidirectional && from !== to ? [[from, to], [to, from]] : [[from, to]];

  const requestedRequireE2ee = Boolean(input.require_e2ee);
  const requestedPrefix = input.allowed_thread_prefix ?? null;
  const requestedRetention = input.retention_seconds ?? null;

  return store.runInImmediateTx(() => {
    const existingByPair = new Map<string, RelayV2MailboxRouteRecord>();
    for (const [src, dst] of pairs) {
      const existingRow = store
        .prepareStatement('SELECT * FROM relay_v2_mailbox_routes WHERE from_principal_id = ? AND to_principal_id = ? AND revoked_at IS NULL LIMIT 1')
        .get(src, dst) as Record<string, unknown> | null;
      if (existingRow) {
        const mapped = mapRouteRow(existingRow);
        if (
          mapped.require_e2ee !== requestedRequireE2ee ||
          mapped.allowed_thread_prefix !== requestedPrefix ||
          mapped.retention_seconds !== requestedRetention
        ) {
          throw new MailboxBadRequestError(
            `Active mailbox route ${mapped.route_id} (${src} -> ${dst}) already exists with conflicting policy (require_e2ee=${mapped.require_e2ee}, allowed_thread_prefix=${String(mapped.allowed_thread_prefix)}, retention_seconds=${String(mapped.retention_seconds)}); revoke it before recreating with different options.`,
            'route_policy_conflict',
          );
        }
        existingByPair.set(`${src}\0${dst}`, mapped);
      }
    }

    const out: RelayV2MailboxRouteRecord[] = [];
    for (const [src, dst] of pairs) {
      const existing = existingByPair.get(`${src}\0${dst}`);
      if (existing) {
        out.push(existing);
        continue;
      }
      const routeId = 'rt_' + randomUUID().replace(/-/g, '');
      store
        .prepareStatement(
          'INSERT INTO relay_v2_mailbox_routes (route_id, from_principal_id, to_principal_id, require_e2ee, allowed_thread_prefix, retention_seconds, created_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?, ?, NULL)',
        )
        .run(
          routeId,
          src,
          dst,
          input.require_e2ee ? 1 : 0,
          input.allowed_thread_prefix ?? null,
          input.retention_seconds ?? null,
          nowIso,
        );
      const inserted = store
        .prepareStatement('SELECT * FROM relay_v2_mailbox_routes WHERE route_id = ?')
        .get(routeId) as Record<string, unknown>;
      out.push(mapRouteRow(inserted));
    }
    return out;
  });
}

export function listMailboxRoutes(
  store: RelayV2Store,
  opts: { from_principal_id?: string; to_principal_id?: string; include_revoked?: boolean } = {},
): RelayV2MailboxRouteRecord[] {
  const where: string[] = [];
  const params: Array<string> = [];
  if (opts.from_principal_id) { where.push('from_principal_id = ?'); params.push(opts.from_principal_id); }
  if (opts.to_principal_id) { where.push('to_principal_id = ?'); params.push(opts.to_principal_id); }
  if (!opts.include_revoked) { where.push('revoked_at IS NULL'); }
  const clause = where.length > 0 ? ' WHERE ' + where.join(' AND ') : '';
  const rows = store
    .prepareStatement('SELECT * FROM relay_v2_mailbox_routes' + clause + ' ORDER BY created_at DESC, route_id ASC')
    .all(...params) as Record<string, unknown>[];
  return rows.map(mapRouteRow);
}

export function getActiveMailboxRoute(
  store: RelayV2Store,
  fromPrincipalId: string,
  toPrincipalId: string,
): RelayV2MailboxRouteRecord | null {
  const row = store
    .prepareStatement('SELECT * FROM relay_v2_mailbox_routes WHERE from_principal_id = ? AND to_principal_id = ? AND revoked_at IS NULL LIMIT 1')
    .get(fromPrincipalId, toPrincipalId) as Record<string, unknown> | null;
  return row ? mapRouteRow(row) : null;
}

export function listActiveInboundRouteIds(
  store: RelayV2Store,
  toPrincipalId: string,
  fromPrincipalId?: string,
): Array<{ route_id: string; from_principal_id: string }> {
  if (fromPrincipalId) {
    return store
      .prepareStatement('SELECT route_id, from_principal_id FROM relay_v2_mailbox_routes WHERE to_principal_id = ? AND from_principal_id = ? AND revoked_at IS NULL ORDER BY route_id ASC')
      .all(toPrincipalId, fromPrincipalId) as Array<{ route_id: string; from_principal_id: string }>;
  }
  return store
    .prepareStatement('SELECT route_id, from_principal_id FROM relay_v2_mailbox_routes WHERE to_principal_id = ? AND revoked_at IS NULL ORDER BY route_id ASC')
    .all(toPrincipalId) as Array<{ route_id: string; from_principal_id: string }>;
}

export interface RevokeMailboxRouteResult {
  revoked_routes: number;
  cancelled_webhooks: number;
  affected_principals: string[];
}

export function revokeMailboxRoute(
  store: RelayV2Store,
  opts: { route_id?: string; from_principal_id?: string; to_principal_id?: string; bidirectional?: boolean; now?: Date },
): RevokeMailboxRouteResult {
  const nowIso = (opts.now ?? new Date()).toISOString();
  return store.runInImmediateTx(() => {
    let targetRows: Array<{ route_id: string; from_principal_id: string; to_principal_id: string }> = [];
    if (opts.route_id) {
      targetRows = store
        .prepareStatement('SELECT route_id, from_principal_id, to_principal_id FROM relay_v2_mailbox_routes WHERE route_id = ? AND revoked_at IS NULL')
        .all(opts.route_id) as Array<{ route_id: string; from_principal_id: string; to_principal_id: string }>;
    } else if (opts.from_principal_id && opts.to_principal_id) {
      if (opts.bidirectional) {
        targetRows = store
          .prepareStatement(
            'SELECT route_id, from_principal_id, to_principal_id FROM relay_v2_mailbox_routes WHERE ((from_principal_id = ? AND to_principal_id = ?) OR (from_principal_id = ? AND to_principal_id = ?)) AND revoked_at IS NULL',
          )
          .all(opts.from_principal_id, opts.to_principal_id, opts.to_principal_id, opts.from_principal_id) as Array<{
          route_id: string;
          from_principal_id: string;
          to_principal_id: string;
        }>;
      } else {
        targetRows = store
          .prepareStatement(
            'SELECT route_id, from_principal_id, to_principal_id FROM relay_v2_mailbox_routes WHERE from_principal_id = ? AND to_principal_id = ? AND revoked_at IS NULL',
          )
          .all(opts.from_principal_id, opts.to_principal_id) as Array<{
          route_id: string;
          from_principal_id: string;
          to_principal_id: string;
        }>;
      }
    } else {
      throw new Error('revokeMailboxRoute requires route_id OR (from_principal_id and to_principal_id)');
    }

    let cancelledWebhooks = 0;
    const affected = new Set<string>();
    for (const r of targetRows) {
      store.prepareStatement('UPDATE relay_v2_mailbox_routes SET revoked_at = ? WHERE route_id = ? AND revoked_at IS NULL').run(nowIso, r.route_id);
      const whDrop = store
        .prepareStatement(
          `UPDATE relay_v2_webhook_deliveries
           SET status = 'dlq', last_error = 'route_revoked'
           WHERE status = 'pending'
             AND mailbox_message_id IN (
               SELECT message_id FROM relay_v2_mailbox_messages
               WHERE from_principal_id = ? AND to_principal_id = ?
             )`,
        )
        .run(r.from_principal_id, r.to_principal_id);
      cancelledWebhooks += whDrop.changes;
      affected.add(r.from_principal_id);
      affected.add(r.to_principal_id);
    }

    return {
      revoked_routes: targetRows.length,
      cancelled_webhooks: cancelledWebhooks,
      affected_principals: [...affected],
    };
  });
}

// ── Send & Reply ────────────────────────────────────────────────────────────

export class MailboxNotFoundError extends Error {
  readonly status = 404 as const;
  readonly code = 'mailbox_not_found' as const;
  constructor(message = 'Mailbox resource not found') {
    super(message);
    this.name = 'MailboxNotFoundError';
  }
}

export class MailboxBadRequestError extends Error {
  readonly status = 400 as const;
  readonly code: string;
  constructor(message: string, code = 'invalid_request') {
    super(message);
    this.name = 'MailboxBadRequestError';
    this.code = code;
  }
}

export class MailboxExpiredError extends Error {
  readonly status = 410 as const;
  readonly code = 'mailbox_message_expired' as const;
  constructor(message = 'Mailbox message has expired or been purged') {
    super(message);
    this.name = 'MailboxExpiredError';
  }
}

export class MailboxUnauthorizedError extends Error {
  readonly status = 401 as const;
  readonly code = 'unauthorized' as const;
  constructor(message = 'unauthorized') {
    super(message);
    this.name = 'MailboxUnauthorizedError';
  }
}

function verifyActivePeerGrantInTx(
  store: RelayV2Store,
  grant: RelayV2GrantRecord,
  scopes: readonly RelayV2MailboxScope[],
  nowMs: number,
): RelayV2GrantRecord {
  const fresh = store.getGrantById(grant.grant_id);
  if (
    !fresh ||
    fresh.principal_id !== grant.principal_id ||
    fresh.revoked_at !== null ||
    !(Date.parse(fresh.expires_at) > nowMs)
  ) {
    throw new MailboxUnauthorizedError();
  }
  for (const scope of scopes) {
    const authz = authorizeRelayV2Grant(fresh, { surface: 'mailbox', scope }, nowMs);
    if (!authz.allowed) {
      throw relayMailboxRouteForbiddenError(authz.reason);
    }
  }
  return fresh;
}

export interface SendMailboxMessageInput {
  op: 'send' | 'reply';
  grant: RelayV2GrantRecord;
  to_principal_id?: string;
  idempotency_key: string;
  thread_id?: string;
  message_id?: string;
  in_reply_to?: string | null;
  content_mode: RelayV2MailboxContentMode;
  body: unknown;
  metadata?: unknown;
  ttl_seconds?: number;
  serverRequireE2ee?: boolean;
  defaultRetentionSeconds?: number;
  now?: Date;
}

export interface SendMailboxMessageResult {
  deduplicated: boolean;
  message: RelayV2MailboxMessageRecord;
}

function validateMetadata(raw: unknown, store: RelayV2Store): Record<string, string | number | boolean | null> | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new MailboxBadRequestError('metadata must be a flat JSON object');
  }
  const obj = raw as Record<string, unknown>;
  const keys = Object.keys(obj);
  if (keys.length > MAX_METADATA_KEYS) {
    throw new MailboxBadRequestError(`metadata may contain at most ${MAX_METADATA_KEYS} keys`);
  }
  const out: Record<string, string | number | boolean | null> = Object.create(null);
  for (const k of keys) {
    if (k.length === 0 || k.length > 64 || CONTROL_CHAR_RE.test(k)) {
      throw new MailboxBadRequestError('metadata key is invalid');
    }
    const v = obj[k];
    if (v !== null && typeof v !== 'string' && typeof v !== 'number' && typeof v !== 'boolean') {
      throw new MailboxBadRequestError('metadata values must be string, number, boolean, or null');
    }
    if (typeof v === 'number' && !Number.isFinite(v)) {
      throw new MailboxBadRequestError('metadata numeric values must be finite');
    }
    Object.defineProperty(out, k, {
      value: v,
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  const serialized = JSON.stringify(out);
  if (Buffer.byteLength(serialized, 'utf8') > MAX_METADATA_BYTES) {
    throw new MailboxBadRequestError(`metadata exceeds ${MAX_METADATA_BYTES} bytes`);
  }
  const san = relayV2Sanitize(out, { ...store.getSanitizeOptsForSession(undefined), blockLikelyKeys: true });
  if (!san.ok) throw relaySecretBlockedError('secret_in_metadata');
  return san.value as Record<string, string | number | boolean | null>;
}

function nextRecipientSeqInTx(store: RelayV2Store, recipientPrincipalId: string): number {
  store
    .prepareStatement('INSERT OR IGNORE INTO relay_v2_mailbox_sequences (principal_id, last_seq) VALUES (?, 0)')
    .run(recipientPrincipalId);
  store
    .prepareStatement('UPDATE relay_v2_mailbox_sequences SET last_seq = last_seq + 1 WHERE principal_id = ?')
    .run(recipientPrincipalId);
  const row = store
    .prepareStatement('SELECT last_seq FROM relay_v2_mailbox_sequences WHERE principal_id = ?')
    .get(recipientPrincipalId) as { last_seq: number };
  return row.last_seq;
}

export function sendMailboxMessage(
  store: RelayV2Store,
  input: SendMailboxMessageInput,
): SendMailboxMessageResult {
  const fromPrincipal = input.grant.principal_id;
  const idemKey = typeof input.idempotency_key === 'string' ? input.idempotency_key.trim() : '';
  if (!idemKey || idemKey.length > 256 || CONTROL_CHAR_RE.test(idemKey)) {
    throw new MailboxBadRequestError('idempotency_key must be a non-empty string up to 256 characters');
  }
  if (input.content_mode !== 'plaintext' && input.content_mode !== 'e2ee_v1') {
    throw new MailboxBadRequestError('content_mode must be "plaintext" or "e2ee_v1"');
  }
  if (!input.body || typeof input.body !== 'object' || Array.isArray(input.body)) {
    throw new MailboxBadRequestError('body must be a non-null JSON object');
  }
  if (input.thread_id !== undefined && !THREAD_ID_RE.test(input.thread_id)) {
    throw new MailboxBadRequestError('thread_id must match ^[A-Za-z0-9._:-]{1,128}$');
  }
  if (input.message_id !== undefined && !MESSAGE_ID_RE.test(input.message_id)) {
    throw new MailboxBadRequestError('message_id must match ^[A-Za-z0-9._:-]{8,128}$');
  }
  if (input.in_reply_to !== undefined && input.in_reply_to !== null && !MESSAGE_ID_RE.test(input.in_reply_to)) {
    throw new MailboxBadRequestError('in_reply_to must match ^[A-Za-z0-9._:-]{8,128}$');
  }
  if (input.content_mode === 'e2ee_v1' && (!input.thread_id || !input.message_id)) {
    throw relayMailboxE2eeInvalidError('e2ee_requires_explicit_thread_and_message_id');
  }
  if (input.op === 'reply' && (!input.thread_id || !input.in_reply_to)) {
    throw new MailboxBadRequestError('POST /relay/v2/mailbox/reply requires both thread_id and in_reply_to');
  }
  if (input.op === 'send' && !input.to_principal_id) {
    throw new MailboxBadRequestError('POST /relay/v2/mailbox/send requires to_principal_id');
  }
  if (input.content_mode === 'e2ee_v1' && !input.to_principal_id) {
    throw relayMailboxE2eeInvalidError('e2ee_requires_explicit_to_principal_id');
  }

  const sanOpts = { ...store.getSanitizeOptsForSession(undefined), blockLikelyKeys: true };
  const idSanInput = {
    thread_id: input.thread_id ?? null,
    message_id: input.message_id ?? null,
    idempotency_key: idemKey,
  };
  const idSan = relayV2Sanitize(idSanInput, sanOpts);
  if (!idSan.ok) throw relaySecretBlockedError('secret_in_mailbox_identifier');
  const sanIds = idSan.value as Record<string, unknown>;
  if (
    sanIds.thread_id !== idSanInput.thread_id ||
    sanIds.message_id !== idSanInput.message_id ||
    sanIds.idempotency_key !== idSanInput.idempotency_key
  ) {
    throw relaySecretBlockedError('secret_in_mailbox_identifier');
  }

  const sanitizedMeta = validateMetadata(input.metadata, store);
  const now = input.now ?? new Date();
  const nowMs = now.getTime();
  const nowIso = now.toISOString();
  const requiredScopes: RelayV2MailboxScope[] =
    input.op === 'reply'
      ? ['mailbox:reply']
      : input.in_reply_to
        ? ['mailbox:send', 'mailbox:reply']
        : ['mailbox:send'];

  return store.runInImmediateTx(() => {
    const activeGrant = verifyActivePeerGrantInTx(store, input.grant, requiredScopes, nowMs);
    const senderPrincipal = activeGrant.principal_id;

    // 1. Validate caller-supplied target principal and enforce directed route ACL upfront
    //    when to_principal_id is supplied (for derived-target replies, participant checks run
    //    before deriving target and route ACL runs immediately after).
    let resolvedThreadId = input.thread_id ?? null;
    let resolvedToPrincipal = input.to_principal_id ? validatePrincipalId(input.to_principal_id, 'to_principal_id') : null;
    let route: RelayV2MailboxRouteRecord | null = null;
    if (resolvedToPrincipal) {
      route = getActiveMailboxRoute(store, senderPrincipal, resolvedToPrincipal);
      if (!route) {
        throw relayMailboxRouteForbiddenError('route_not_allowed');
      }
    }

    if (input.in_reply_to) {
      const parentRow = store
        .prepareStatement('SELECT thread_id, from_principal_id, to_principal_id FROM relay_v2_mailbox_messages WHERE message_id = ?')
        .get(input.in_reply_to) as { thread_id: string; from_principal_id: string; to_principal_id: string } | null;
      if (!parentRow || (parentRow.from_principal_id !== senderPrincipal && parentRow.to_principal_id !== senderPrincipal)) {
        throw new MailboxNotFoundError();
      }
      if (resolvedThreadId && resolvedThreadId !== parentRow.thread_id) {
        throw new MailboxBadRequestError('in_reply_to belongs to a different thread', 'invalid_reply_target');
      }
      resolvedThreadId = parentRow.thread_id;
      const otherParticipant =
        parentRow.from_principal_id === senderPrincipal ? parentRow.to_principal_id : parentRow.from_principal_id;
      if (!resolvedToPrincipal) {
        resolvedToPrincipal = otherParticipant;
      } else if (resolvedToPrincipal !== otherParticipant) {
        throw new MailboxNotFoundError();
      }
    }

    const deferThreadLookup = input.op === 'send' && !input.in_reply_to && resolvedToPrincipal !== null;
    let existingThread: RelayV2MailboxThreadRecord | null = null;
    if (resolvedThreadId && !deferThreadLookup) {
      const tRow = store
        .prepareStatement('SELECT * FROM relay_v2_mailbox_threads WHERE thread_id = ?')
        .get(resolvedThreadId) as Record<string, unknown> | null;
      if (tRow) {
        existingThread = mapThreadRow(tRow);
        if (existingThread.participant_a !== senderPrincipal && existingThread.participant_b !== senderPrincipal) {
          throw new MailboxNotFoundError();
        }
        const other =
          existingThread.participant_a === senderPrincipal ? existingThread.participant_b : existingThread.participant_a;
        if (!resolvedToPrincipal) {
          resolvedToPrincipal = other;
        } else if (resolvedToPrincipal !== other) {
          throw new MailboxNotFoundError();
        }
      } else if (input.op === 'reply') {
        throw new MailboxNotFoundError();
      }
    }

    if (!resolvedToPrincipal) {
      throw new MailboxBadRequestError('to_principal_id is required');
    }

    // 2. Enforce active directed peer route ACL if target principal was derived from thread/reply
    if (!route) {
      route = getActiveMailboxRoute(store, senderPrincipal, resolvedToPrincipal);
      if (!route) {
        throw relayMailboxRouteForbiddenError('route_not_allowed');
      }
    }

    // 3. Check caller-scoped idempotency BEFORE mutating state
    const requestHash = computeMailboxRequestHash({
      op: input.op,
      to_principal_id: resolvedToPrincipal,
      thread_id: input.thread_id ?? null,
      in_reply_to: input.in_reply_to ?? null,
      message_id: input.message_id ?? null,
      content_mode: input.content_mode,
      body: input.body,
      metadata: sanitizedMeta,
    });
    const existingByIdem = store
      .prepareStatement('SELECT * FROM relay_v2_mailbox_messages WHERE from_principal_id = ? AND idempotency_key = ?')
      .get(senderPrincipal, idemKey) as Record<string, unknown> | null;
    if (existingByIdem) {
      if (String(existingByIdem.request_hash) !== requestHash) {
        throw relayIdempotencyConflictError(idemKey, 'payload_mismatch');
      }
      return { deduplicated: true, message: mapMessageRow(existingByIdem) };
    }

    const finalThreadId = resolvedThreadId ?? 'mth_' + randomUUID().replace(/-/g, '');
    if (route.allowed_thread_prefix && !finalThreadId.startsWith(route.allowed_thread_prefix)) {
      throw relayMailboxRouteForbiddenError('thread_prefix_not_allowed');
    }

    const finalMessageId = input.message_id ?? 'mmsg_' + randomUUID().replace(/-/g, '');

    // 4. Enforce E2EE policy & sanitize or verify ciphertext BEFORE global thread_id / message_id
    //    lookups so invalid-body or disallowed-prefix probes cannot act as zero-write existence oracles.
    const effectiveRequireE2ee = Boolean(input.serverRequireE2ee) || route.require_e2ee;
    if (effectiveRequireE2ee && input.content_mode !== 'e2ee_v1') {
      throw relayMailboxE2eeRequiredError(senderPrincipal, resolvedToPrincipal);
    }

    let finalBodyJson: string;
    if (input.content_mode === 'e2ee_v1') {
      const verified = verifyMailboxE2eeV1Envelope({
        envelope: input.body,
        threadId: finalThreadId,
        messageId: finalMessageId,
        fromPrincipalId: senderPrincipal,
        toPrincipalId: resolvedToPrincipal,
        expectedSenderEd25519PubkeyB64Url: activeGrant.ed25519_pubkey_b64url,
      });
      if (!verified.ok) {
        throw relayMailboxE2eeInvalidError(verified.reason);
      }
      finalBodyJson = JSON.stringify(verified.envelope);
    } else {
      const rawJson = JSON.stringify(input.body);
      if (Buffer.byteLength(rawJson, 'utf8') > MAX_PLAINTEXT_BODY_BYTES) {
        throw new MailboxBadRequestError(`body exceeds ${MAX_PLAINTEXT_BODY_BYTES} bytes`);
      }
      const san = relayV2Sanitize(input.body, sanOpts);
      if (!san.ok) throw relaySecretBlockedError('secret_in_mailbox_body');
      finalBodyJson = JSON.stringify(san.value);
    }

    const ownMsgIdCollision = store
      .prepareStatement(
        'SELECT 1 FROM relay_v2_mailbox_messages WHERE message_id = ? AND (from_principal_id = ? OR to_principal_id = ?) LIMIT 1',
      )
      .get(finalMessageId, senderPrincipal, senderPrincipal);
    if (ownMsgIdCollision) {
      throw relayIdempotencyConflictError(idemKey, 'message_id_conflict');
    }

    if (deferThreadLookup && resolvedThreadId) {
      const tRow = store
        .prepareStatement('SELECT * FROM relay_v2_mailbox_threads WHERE thread_id = ?')
        .get(resolvedThreadId) as Record<string, unknown> | null;
      if (tRow) {
        existingThread = mapThreadRow(tRow);
        if (existingThread.participant_a !== senderPrincipal && existingThread.participant_b !== senderPrincipal) {
          throw new MailboxNotFoundError();
        }
        const other =
          existingThread.participant_a === senderPrincipal ? existingThread.participant_b : existingThread.participant_a;
        if (resolvedToPrincipal !== other) {
          throw new MailboxNotFoundError();
        }
      }
    }

    const msgIdCollision = store
      .prepareStatement('SELECT 1 FROM relay_v2_mailbox_messages WHERE message_id = ? LIMIT 1')
      .get(finalMessageId);
    if (msgIdCollision) {
      throw relayIdempotencyConflictError(idemKey, 'message_id_conflict');
    }

    // 5. Compute retention TTL & persist thread + sequence + message + webhooks atomically
    const maxAllowedTtl = Math.min(
      RELAY_V2_MAILBOX_MAX_RETENTION_SECONDS,
      route.retention_seconds ?? input.defaultRetentionSeconds ?? RELAY_V2_MAILBOX_DEFAULT_RETENTION_SECONDS,
    );
    const requestedTtl =
      input.ttl_seconds !== undefined && Number.isInteger(input.ttl_seconds)
        ? Math.max(60, Math.min(input.ttl_seconds, maxAllowedTtl))
        : maxAllowedTtl;
    const expiresAt = new Date(nowMs + requestedTtl * 1000).toISOString();

    if (!existingThread) {
      const [pA, pB] = normalizedPair(fromPrincipal, resolvedToPrincipal);
      store
        .prepareStatement(
          'INSERT INTO relay_v2_mailbox_threads (thread_id, participant_a, participant_b, created_by_principal_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
        )
        .run(finalThreadId, pA, pB, fromPrincipal, nowIso, nowIso);
    } else {
      store
        .prepareStatement('UPDATE relay_v2_mailbox_threads SET updated_at = ? WHERE thread_id = ?')
        .run(nowIso, finalThreadId);
    }

    const seq = nextRecipientSeqInTx(store, resolvedToPrincipal);
    store
      .prepareStatement(
        `INSERT INTO relay_v2_mailbox_messages (
          message_id, seq, thread_id, in_reply_to, from_principal_id, to_principal_id, from_grant_id,
          idempotency_key, request_hash, content_mode, body_json, metadata_json, status,
          delivery_count, created_at, expires_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', 0, ?, ?)`,
      )
      .run(
        finalMessageId,
        seq,
        finalThreadId,
        input.in_reply_to ?? null,
        fromPrincipal,
        resolvedToPrincipal,
        input.grant.grant_id,
        idemKey,
        requestHash,
        input.content_mode,
        finalBodyJson,
        sanitizedMeta ? JSON.stringify(sanitizedMeta) : null,
        nowIso,
        expiresAt,
      );

    enqueueMailboxWebhookDeliveriesInTx(store, {
      eventKind: 'mailbox.message.received',
      messageId: finalMessageId,
      seq,
      threadId: finalThreadId,
      inReplyTo: input.in_reply_to ?? null,
      fromPrincipalId: fromPrincipal,
      toPrincipalId: resolvedToPrincipal,
      contentMode: input.content_mode,
      createdAt: nowIso,
      expiresAt,
      nowMs,
    });

    const inserted = store
      .prepareStatement('SELECT * FROM relay_v2_mailbox_messages WHERE message_id = ?')
      .get(finalMessageId) as Record<string, unknown>;
    return { deduplicated: false, message: mapMessageRow(inserted) };
  });
}

// ── Atomic Poll/Lease, Idempotent Ack, Status & SSE Read ────────────────────

export function computeHighestAckedSeqInTx(store: RelayV2Store, toPrincipalId: string, nowIso: string): number {
  const firstUnacked = store
    .prepareStatement(
      "SELECT MIN(seq) AS min_seq FROM relay_v2_mailbox_messages WHERE to_principal_id = ? AND status IN ('queued', 'leased') AND expires_at > ?",
    )
    .get(toPrincipalId, nowIso) as { min_seq: number | null } | null;
  if (firstUnacked && firstUnacked.min_seq !== null) {
    return Math.max(0, firstUnacked.min_seq - 1);
  }
  const seqRow = store
    .prepareStatement('SELECT last_seq FROM relay_v2_mailbox_sequences WHERE principal_id = ?')
    .get(toPrincipalId) as { last_seq: number } | null;
  return seqRow?.last_seq ?? 0;
}

export interface PollMailboxResult {
  messages: RelayV2MailboxMessageRecord[];
  next_after_seq: number;
  highest_acked_seq: number;
  has_more: boolean;
  earliest_lease_expires_ms: number | null;
}

export function getMailboxHighestAckedSeq(
  store: RelayV2Store,
  recipientPrincipalId: string,
  now: Date = new Date(),
): number {
  return computeHighestAckedSeqInTx(store, recipientPrincipalId, now.toISOString());
}

export interface PeekMailboxPollResult {
  has_claimable: boolean;
  highest_acked_seq: number;
  earliest_lease_expires_ms: number | null;
}

/**
 * Read-only pre-check before pollMailboxMessages() so idle long-poll loops
 * never acquire BEGIN IMMEDIATE SQLite write locks when no messages are claimable.
 */
export function peekMailboxPollState(
  store: RelayV2Store,
  opts: {
    grant: RelayV2GrantRecord;
    after_seq: number;
    thread_id?: string;
    from_principal_id?: string;
    now?: Date;
  },
): PeekMailboxPollResult {
  const now = opts.now ?? new Date();
  const nowMs = now.getTime();
  const nowIso = now.toISOString();
  const activeGrant = verifyActivePeerGrantInTx(store, opts.grant, ['mailbox:poll'], nowMs);
  const recipient = activeGrant.principal_id;
  const activeInbound = listActiveInboundRouteIds(store, recipient, opts.from_principal_id);
  if (activeInbound.length === 0) {
    throw relayMailboxRouteForbiddenError('no_active_inbound_route');
  }

  const clauses = [
    'm.to_principal_id = ?',
    'm.seq > ?',
    'm.expires_at > ?',
    "(m.status = 'queued' OR (m.status = 'leased' AND m.lease_expires_at <= ?))",
    'EXISTS (SELECT 1 FROM relay_v2_mailbox_routes r WHERE r.from_principal_id = m.from_principal_id AND r.to_principal_id = m.to_principal_id AND r.revoked_at IS NULL)',
  ];
  const params: Array<string | number> = [recipient, opts.after_seq, nowIso, nowIso];
  if (opts.thread_id) { clauses.push('m.thread_id = ?'); params.push(opts.thread_id); }
  if (opts.from_principal_id) { clauses.push('m.from_principal_id = ?'); params.push(opts.from_principal_id); }

  const candidate = store
    .prepareStatement(`SELECT 1 FROM relay_v2_mailbox_messages m WHERE ${clauses.join(' AND ')} LIMIT 1`)
    .get(...params);
  if (candidate) {
    return { has_claimable: true, highest_acked_seq: 0, earliest_lease_expires_ms: null };
  }

  let earliestLeaseMs: number | null = null;
  const nextLeaseRow = store
    .prepareStatement(
      `SELECT MIN(m.lease_expires_at) AS next_exp
       FROM relay_v2_mailbox_messages m
       WHERE m.to_principal_id = ? AND m.seq > ? AND m.status = 'leased' AND m.lease_expires_at > ? AND m.expires_at > ?
         AND EXISTS (SELECT 1 FROM relay_v2_mailbox_routes r WHERE r.from_principal_id = m.from_principal_id AND r.to_principal_id = m.to_principal_id AND r.revoked_at IS NULL)`,
    )
    .get(recipient, opts.after_seq, nowIso, nowIso) as { next_exp: string | null } | null;
  if (nextLeaseRow?.next_exp) {
    const parsed = Date.parse(nextLeaseRow.next_exp);
    if (Number.isFinite(parsed)) earliestLeaseMs = parsed;
  }
  return {
    has_claimable: false,
    highest_acked_seq: computeHighestAckedSeqInTx(store, recipient, nowIso),
    earliest_lease_expires_ms: earliestLeaseMs,
  };
}

export function pollMailboxMessages(
  store: RelayV2Store,
  opts: {
    grant: RelayV2GrantRecord;
    after_seq: number;
    limit: number;
    lease_ms: number;
    thread_id?: string;
    from_principal_id?: string;
    now?: Date;
  },
): PollMailboxResult {
  const now = opts.now ?? new Date();
  const nowMs = now.getTime();
  const nowIso = now.toISOString();
  const leaseUntilIso = new Date(nowMs + opts.lease_ms).toISOString();

  return store.runInImmediateTx(() => {
    const activeGrant = verifyActivePeerGrantInTx(store, opts.grant, ['mailbox:poll'], nowMs);
    const recipient = activeGrant.principal_id;
    const activeInbound = listActiveInboundRouteIds(store, recipient, opts.from_principal_id);
    if (activeInbound.length === 0) {
      throw relayMailboxRouteForbiddenError('no_active_inbound_route');
    }

    const clauses = [
      'm.to_principal_id = ?',
      'm.seq > ?',
      'm.expires_at > ?',
      "(m.status = 'queued' OR (m.status = 'leased' AND m.lease_expires_at <= ?))",
      'EXISTS (SELECT 1 FROM relay_v2_mailbox_routes r WHERE r.from_principal_id = m.from_principal_id AND r.to_principal_id = m.to_principal_id AND r.revoked_at IS NULL)',
    ];
    const params: Array<string | number> = [recipient, opts.after_seq, nowIso, nowIso];
    if (opts.thread_id) { clauses.push('m.thread_id = ?'); params.push(opts.thread_id); }
    if (opts.from_principal_id) { clauses.push('m.from_principal_id = ?'); params.push(opts.from_principal_id); }

    const candidates = store
      .prepareStatement(
        `SELECT m.* FROM relay_v2_mailbox_messages m WHERE ${clauses.join(' AND ')} ORDER BY m.seq ASC LIMIT ?`,
      )
      .all(...params, opts.limit + 1) as Record<string, unknown>[];

    const hasMore = candidates.length > opts.limit;
    const toLease = hasMore ? candidates.slice(0, opts.limit) : candidates;
    const claimed: RelayV2MailboxMessageRecord[] = [];
    let maxSeq = opts.after_seq;

    for (const row of toLease) {
      const msgId = String(row.message_id);
      const leaseId = 'ml_' + randomUUID().replace(/-/g, '');
      const upd = store
        .prepareStatement(
          `UPDATE relay_v2_mailbox_messages
           SET status = 'leased', lease_id = ?, lease_expires_at = ?, leased_by_grant_id = ?,
               delivery_count = delivery_count + 1, last_leased_at = ?
           WHERE message_id = ? AND (status = 'queued' OR (status = 'leased' AND lease_expires_at <= ?))`,
        )
        .run(leaseId, leaseUntilIso, opts.grant.grant_id, nowIso, msgId, nowIso);
      if (upd.changes !== 1) continue;
      const fresh = store
        .prepareStatement('SELECT * FROM relay_v2_mailbox_messages WHERE message_id = ?')
        .get(msgId) as Record<string, unknown>;
      const mapped = mapMessageRow(fresh);
      claimed.push(mapped);
      if (mapped.seq > maxSeq) maxSeq = mapped.seq;
    }

    let earliestLeaseMs: number | null = null;
    if (claimed.length === 0) {
      const nextLeaseRow = store
        .prepareStatement(
          `SELECT MIN(m.lease_expires_at) AS next_exp
           FROM relay_v2_mailbox_messages m
           WHERE m.to_principal_id = ? AND m.seq > ? AND m.status = 'leased' AND m.lease_expires_at > ? AND m.expires_at > ?
             AND EXISTS (SELECT 1 FROM relay_v2_mailbox_routes r WHERE r.from_principal_id = m.from_principal_id AND r.to_principal_id = m.to_principal_id AND r.revoked_at IS NULL)`,
        )
        .get(recipient, opts.after_seq, nowIso, nowIso) as { next_exp: string | null } | null;
      if (nextLeaseRow?.next_exp) {
        const parsed = Date.parse(nextLeaseRow.next_exp);
        if (Number.isFinite(parsed)) earliestLeaseMs = parsed;
      }
    }

    return {
      messages: claimed,
      next_after_seq: maxSeq,
      highest_acked_seq: computeHighestAckedSeqInTx(store, recipient, nowIso),
      has_more: hasMore,
      earliest_lease_expires_ms: earliestLeaseMs,
    };
  });
}

export interface AckMailboxMessageResult {
  message_id: string;
  thread_id: string;
  lease_id: string;
  status: 'acked';
  already_acked: boolean;
  acked_at: string;
  from_principal_id: string;
}

export function ackMailboxMessage(
  store: RelayV2Store,
  opts: { grant: RelayV2GrantRecord; message_id: string; lease_id: string; now?: Date },
): AckMailboxMessageResult {
  if (!MESSAGE_ID_RE.test(opts.message_id) || !opts.lease_id || opts.lease_id.length > 128) {
    throw new MailboxBadRequestError('message_id and lease_id are required');
  }
  const now = opts.now ?? new Date();
  const nowMs = now.getTime();
  const nowIso = now.toISOString();

  return store.runInImmediateTx(() => {
    const activeGrant = verifyActivePeerGrantInTx(store, opts.grant, ['mailbox:ack'], nowMs);
    const row = store
      .prepareStatement('SELECT * FROM relay_v2_mailbox_messages WHERE message_id = ?')
      .get(opts.message_id) as Record<string, unknown> | null;
    if (!row || String(row.to_principal_id) !== activeGrant.principal_id) {
      throw new MailboxNotFoundError();
    }
    const msg = mapMessageRow(row);
    const activeRoute = getActiveMailboxRoute(store, msg.from_principal_id, msg.to_principal_id);
    if (!activeRoute) {
      throw relayMailboxRouteForbiddenError('route_revoked');
    }
    if (msg.status === 'purged' || msg.status === 'expired' || !(Date.parse(msg.expires_at) > nowMs)) {
      throw new MailboxExpiredError();
    }
    if (msg.status === 'acked') {
      if (msg.acked_lease_id === opts.lease_id && msg.acked_at) {
        return {
          message_id: msg.message_id,
          thread_id: msg.thread_id,
          lease_id: opts.lease_id,
          status: 'acked',
          already_acked: true,
          acked_at: msg.acked_at,
          from_principal_id: msg.from_principal_id,
        };
      }
      throw relayMailboxLeaseConflictError('already_acked_with_different_lease');
    }
    if (msg.status !== 'leased' || msg.lease_id !== opts.lease_id) {
      throw relayMailboxLeaseConflictError('lease_mismatch');
    }
    if (!msg.lease_expires_at || !(Date.parse(msg.lease_expires_at) > nowMs)) {
      throw relayMailboxLeaseConflictError('lease_expired');
    }

    const upd = store
      .prepareStatement(
        `UPDATE relay_v2_mailbox_messages
         SET status = 'acked', lease_id = NULL, lease_expires_at = NULL,
             acked_at = ?, acked_by_grant_id = ?, acked_lease_id = ?
         WHERE message_id = ? AND status = 'leased' AND lease_id = ? AND lease_expires_at > ?`,
      )
      .run(nowIso, opts.grant.grant_id, opts.lease_id, msg.message_id, opts.lease_id, nowIso);
    if (upd.changes !== 1) {
      throw relayMailboxLeaseConflictError('lease_race');
    }

    enqueueMailboxWebhookDeliveriesInTx(store, {
      eventKind: 'mailbox.message.acked',
      messageId: msg.message_id,
      seq: msg.seq,
      threadId: msg.thread_id,
      inReplyTo: msg.in_reply_to,
      fromPrincipalId: msg.from_principal_id,
      toPrincipalId: msg.to_principal_id,
      contentMode: msg.content_mode,
      createdAt: msg.created_at,
      expiresAt: msg.expires_at,
      ackedAt: nowIso,
      nowMs,
    });

    return {
      message_id: msg.message_id,
      thread_id: msg.thread_id,
      lease_id: opts.lease_id,
      status: 'acked',
      already_acked: false,
      acked_at: nowIso,
      from_principal_id: msg.from_principal_id,
    };
  });
}

export function formatMailboxMessageStatus(m: RelayV2MailboxMessageRecord) {
  return {
    message_id: m.message_id,
    seq: m.seq,
    thread_id: m.thread_id,
    in_reply_to: m.in_reply_to,
    from_principal_id: m.from_principal_id,
    to_principal_id: m.to_principal_id,
    content_mode: m.content_mode,
    status: m.status,
    delivery_count: m.delivery_count,
    created_at: m.created_at,
    last_leased_at: m.last_leased_at,
    acked_at: m.acked_at,
    expires_at: m.expires_at,
  };
}

export function getMailboxMessageStatus(
  store: RelayV2Store,
  principalId: string,
  messageId: string,
) {
  const row = store
    .prepareStatement('SELECT * FROM relay_v2_mailbox_messages WHERE message_id = ?')
    .get(messageId) as Record<string, unknown> | null;
  if (!row) throw new MailboxNotFoundError();
  const msg = mapMessageRow(row);
  if (msg.from_principal_id !== principalId && msg.to_principal_id !== principalId) {
    throw new MailboxNotFoundError();
  }
  return formatMailboxMessageStatus(msg);
}

export function getMailboxThreadStatus(
  store: RelayV2Store,
  principalId: string,
  threadId: string,
  limit = 50,
) {
  const tRow = store
    .prepareStatement('SELECT * FROM relay_v2_mailbox_threads WHERE thread_id = ?')
    .get(threadId) as Record<string, unknown> | null;
  if (!tRow) throw new MailboxNotFoundError();
  const thread = mapThreadRow(tRow);
  if (thread.participant_a !== principalId && thread.participant_b !== principalId) {
    throw new MailboxNotFoundError();
  }
  const safeLimit = Math.max(1, Math.min(limit, 100));
  const countRow = store
    .prepareStatement('SELECT COUNT(*) AS cnt FROM relay_v2_mailbox_messages WHERE thread_id = ?')
    .get(threadId) as { cnt: number };
  const msgRows = store
    .prepareStatement('SELECT * FROM relay_v2_mailbox_messages WHERE thread_id = ? ORDER BY created_at ASC, message_id ASC LIMIT ?')
    .all(threadId, safeLimit) as Record<string, unknown>[];
  return {
    thread: {
      thread_id: thread.thread_id,
      participants: [thread.participant_a, thread.participant_b],
      message_count: Number(countRow.cnt ?? 0),
      created_at: thread.created_at,
      updated_at: thread.updated_at,
    },
    messages: msgRows.map((r) => formatMailboxMessageStatus(mapMessageRow(r))),
  };
}

export function getMailboxSummary(store: RelayV2Store, principalId: string, now: Date = new Date()) {
  const nowIso = now.toISOString();
  return store.runInReadTx(() => {
    const inbound = listMailboxRoutes(store, { to_principal_id: principalId }).map((r) => r.from_principal_id);
    const outbound = listMailboxRoutes(store, { from_principal_id: principalId }).map((r) => r.to_principal_id);
    const counts = store
      .prepareStatement(
        `SELECT
          SUM(CASE WHEN status = 'queued' AND expires_at > ? THEN 1 ELSE 0 END) AS queued_cnt,
          SUM(CASE WHEN status = 'leased' AND expires_at > ? THEN 1 ELSE 0 END) AS leased_cnt,
          SUM(CASE WHEN status = 'acked' THEN 1 ELSE 0 END) AS acked_cnt
         FROM relay_v2_mailbox_messages WHERE to_principal_id = ?`,
      )
      .get(nowIso, nowIso, principalId) as { queued_cnt: number | null; leased_cnt: number | null; acked_cnt: number | null };
    const seqRow = store
      .prepareStatement('SELECT last_seq FROM relay_v2_mailbox_sequences WHERE principal_id = ?')
      .get(principalId) as { last_seq: number } | null;
    return {
      principal_id: principalId,
      active_inbound_routes: inbound,
      active_outbound_routes: outbound,
      queued_inbound_count: Number(counts?.queued_cnt ?? 0),
      leased_inbound_count: Number(counts?.leased_cnt ?? 0),
      acked_inbound_count: Number(counts?.acked_cnt ?? 0),
      last_inbox_seq: seqRow?.last_seq ?? 0,
      highest_acked_seq: computeHighestAckedSeqInTx(store, principalId, nowIso),
    };
  });
}

export function readMailboxEventsForSse(
  store: RelayV2Store,
  opts: {
    to_principal_id: string;
    after_seq: number;
    from_principal_id?: string;
    thread_id?: string;
    limit?: number;
    now?: Date;
  },
): RelayV2MailboxMessageRecord[] {
  const nowIso = (opts.now ?? new Date()).toISOString();
  const clauses = [
    'm.to_principal_id = ?',
    'm.seq > ?',
    "m.status != 'purged'",
    'm.expires_at > ?',
    'EXISTS (SELECT 1 FROM relay_v2_mailbox_routes r WHERE r.from_principal_id = m.from_principal_id AND r.to_principal_id = m.to_principal_id AND r.revoked_at IS NULL)',
  ];
  const params: Array<string | number> = [opts.to_principal_id, opts.after_seq, nowIso];
  if (opts.from_principal_id) { clauses.push('m.from_principal_id = ?'); params.push(opts.from_principal_id); }
  if (opts.thread_id) { clauses.push('m.thread_id = ?'); params.push(opts.thread_id); }
  const lim = Math.max(1, Math.min(opts.limit ?? 100, 200));
  const rows = store
    .prepareStatement(`SELECT m.* FROM relay_v2_mailbox_messages m WHERE ${clauses.join(' AND ')} ORDER BY m.seq ASC LIMIT ?`)
    .all(...params, lim) as Record<string, unknown>[];
  return rows.map(mapMessageRow);
}

// ── Retention Sweep & Operator Purge ────────────────────────────────────────

export function sweepExpiredMailboxMessagesInTx(store: RelayV2Store, nowIso: string): number {
  const expiredRows = store
    .prepareStatement(
      "SELECT message_id FROM relay_v2_mailbox_messages WHERE status IN ('queued', 'leased', 'acked', 'expired') AND expires_at <= ? LIMIT 500",
    )
    .all(nowIso) as Array<{ message_id: string }>;
  if (expiredRows.length === 0) return 0;

  let purged = 0;
  const scrubMsg = store.prepareStatement(
    "UPDATE relay_v2_mailbox_messages SET status = 'purged', body_json = NULL, metadata_json = NULL, lease_id = NULL, lease_expires_at = NULL, purged_at = ? WHERE message_id = ? AND status != 'purged'",
  );
  const dropWh = store.prepareStatement(
    "UPDATE relay_v2_webhook_deliveries SET status = 'dlq', last_error = 'message_expired' WHERE mailbox_message_id = ? AND status = 'pending'",
  );
  for (const r of expiredRows) {
    const res = scrubMsg.run(nowIso, r.message_id);
    if (res.changes === 1) {
      purged++;
      dropWh.run(r.message_id);
    }
  }
  return purged;
}

export interface PurgeMailboxOpts {
  thread_id?: string;
  message_id?: string;
  expired?: boolean;
  before?: string;
  hard_delete?: boolean;
  now?: Date;
}

export function purgeMailboxMessages(
  store: RelayV2Store,
  opts: PurgeMailboxOpts,
): { purged_messages: number; hard_deleted: number; cancelled_webhooks: number } {
  const selectors = [opts.thread_id, opts.message_id, opts.expired ? '1' : undefined, opts.before].filter(Boolean);
  if (selectors.length !== 1) {
    throw new Error('purgeMailboxMessages requires exactly one selector: thread_id, message_id, expired, or before');
  }
  const nowIso = (opts.now ?? new Date()).toISOString();
  if (opts.before && !Number.isFinite(Date.parse(opts.before))) {
    throw new Error(`Invalid --before timestamp: ${opts.before}`);
  }

  return store.runInImmediateTx(() => {
    let whereSql: string;
    let params: string[];
    if (opts.thread_id) {
      whereSql = 'thread_id = ?';
      params = [opts.thread_id];
    } else if (opts.message_id) {
      whereSql = 'message_id = ?';
      params = [opts.message_id];
    } else if (opts.expired) {
      whereSql = 'expires_at <= ?';
      params = [nowIso];
    } else {
      whereSql = 'created_at < ?';
      params = [new Date(Date.parse(opts.before!)).toISOString()];
    }

    const targets = store
      .prepareStatement(`SELECT message_id FROM relay_v2_mailbox_messages WHERE ${whereSql}`)
      .all(...params) as Array<{ message_id: string }>;

    let purged = 0;
    let hardDeleted = 0;
    let cancelledWebhooks = 0;
    for (const t of targets) {
      const whRes = store
        .prepareStatement("UPDATE relay_v2_webhook_deliveries SET status = 'dlq', last_error = 'message_purged' WHERE mailbox_message_id = ? AND status = 'pending'")
        .run(t.message_id);
      cancelledWebhooks += whRes.changes;
      if (opts.hard_delete) {
        const del = store.prepareStatement('DELETE FROM relay_v2_mailbox_messages WHERE message_id = ?').run(t.message_id);
        hardDeleted += del.changes;
      } else {
        const upd = store
          .prepareStatement(
            "UPDATE relay_v2_mailbox_messages SET status = 'purged', body_json = NULL, metadata_json = NULL, lease_id = NULL, lease_expires_at = NULL, purged_at = ? WHERE message_id = ? AND status != 'purged'",
          )
          .run(nowIso, t.message_id);
        purged += upd.changes;
      }
    }
    return { purged_messages: purged, hard_deleted: hardDeleted, cancelled_webhooks: cancelledWebhooks };
  });
}

export function isRelayV2Error(err: unknown): err is RelayV2Error {
  return err instanceof RelayV2Error;
}
