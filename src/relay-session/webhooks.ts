/**
 * Standard Webhooks v1.0.0 signing, verification, replay defense, fail-closed
 * outbound delivery (forced through net-guard-v2), circuit breaker, DLQ, and
 * revoked-grant drop for GBrain Agent Relay v2.
 *
 * Strictly engine-free; uses RelayV2Store.prepareStatement() so every prepared
 * statement finalizes synchronously before db.close(). Zero src/relay/ imports.
 */
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { stripUrlSecrets } from '../core/url-redact.ts';
import { authorizeRelayV2Grant } from './grants.ts';
import {
  NET_GUARD_V2_DEFAULT_TIMEOUT_MS,
  NetGuardV2Error,
  pinnedOutboundRequest,
  resolveAndPinOutboundTarget,
  validateOutboundUrl,
  type NetGuardV2LookupFn,
  type NetGuardV2Policy,
} from './net-guard-v2.ts';
import { relayV2Sanitize } from './sanitize.ts';
import type { RelayV2Store } from './store.ts';
import type {
  RelayV2EventKind,
  RelayV2WebhookDeliveryStatus,
  RelayV2WebhookStatus,
} from './types.ts';

export const STANDARD_WEBHOOK_SECRET_PREFIX = 'whsec_' as const;
export const STANDARD_WEBHOOK_DEFAULT_TOLERANCE_SEC = 300 as const;
export const RELAY_V2_WEBHOOK_DEFAULT_TTL_DAYS = 30 as const;
export const RELAY_V2_WEBHOOK_DEFAULT_MAX_ATTEMPTS = 5 as const;
export const RELAY_V2_WEBHOOK_DEFAULT_CIRCUIT_THRESHOLD = 10 as const;
export const RELAY_V2_WEBHOOK_DEFAULT_CLAIM_LEASE_MS = 30_000 as const;
export const RELAY_V2_WEBHOOK_DEFAULT_BACKOFF_MS: readonly number[] = [5_000, 30_000, 120_000, 600_000];

const STRICT_BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const WEBHOOK_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const EPOCH_SEC_RE = /^\d{9,12}$/;
const VALID_EVENT_KINDS: ReadonlySet<string> = new Set([
  '*',
  'session.state',
  'message.delta',
  'message.complete',
  'tool.start',
  'tool.update',
  'tool.result',
  'plan.update',
  'approval.requested',
  'approval.resolved',
  'checkpoint.created',
  'handoff.started',
  'handoff.completed',
  'handoff.failed',
  'notice',
  'error',
]);
export const VALID_MAILBOX_WEBHOOK_EVENT_KINDS: ReadonlySet<string> = new Set([
  'mailbox.message.received',
  'mailbox.message.acked',
]);

export interface RelayV2WebhookRecord {
  webhook_id: string;
  grant_id: string;
  url: string;
  event_kinds: string[];
  session_filter: string | null;
  status: RelayV2WebhookStatus;
  consecutive_failures: number;
  created_at: string;
  expires_at: string;
}

export interface RelayV2WebhookDeliveryRecord {
  delivery_id: string;
  webhook_id: string;
  session_id: string | null;
  mailbox_message_id: string | null;
  event_seq: number;
  payload_json: string;
  status: RelayV2WebhookDeliveryStatus;
  attempts: number;
  next_attempt_at: string;
  last_status_code: number | null;
  last_error: string | null;
  created_at: string;
}

// ── Standard Webhooks v1.0.0 Signing & Verification ──────────────────────────

export function mintStandardWebhookSecret(): string {
  return STANDARD_WEBHOOK_SECRET_PREFIX + randomBytes(32).toString('base64');
}

export function parseStandardWebhookSecret(secret: string): Buffer {
  if (typeof secret !== 'string' || !secret.startsWith(STANDARD_WEBHOOK_SECRET_PREFIX)) {
    throw new Error('Standard Webhooks secret must start with whsec_');
  }
  const b64 = secret.slice(STANDARD_WEBHOOK_SECRET_PREFIX.length);
  if (!b64 || b64.length % 4 !== 0 || !STRICT_BASE64_RE.test(b64)) {
    throw new Error('Standard Webhooks secret must contain valid base64 bytes');
  }
  const key = Buffer.from(b64, 'base64');
  if (key.byteLength < 24 || key.byteLength > 64) {
    throw new Error('Standard Webhooks decoded secret must be between 24 and 64 bytes');
  }
  return key;
}

export function signStandardWebhook(params: {
  secret: string;
  webhookId: string;
  timestampSec: number;
  rawBody: string | Buffer;
}): { 'webhook-id': string; 'webhook-timestamp': string; 'webhook-signature': string } {
  if (!WEBHOOK_ID_RE.test(params.webhookId)) {
    throw new Error('Invalid webhook-id format (must match ^[A-Za-z0-9_-]{1,128}$)');
  }
  if (!Number.isInteger(params.timestampSec) || params.timestampSec <= 0) {
    throw new Error('webhook-timestamp must be a positive integer Unix epoch second');
  }
  const key = parseStandardWebhookSecret(params.secret);
  const tsStr = String(params.timestampSec);
  const bodyBuf = Buffer.isBuffer(params.rawBody) ? params.rawBody : Buffer.from(params.rawBody, 'utf8');
  const signed = Buffer.concat([Buffer.from(params.webhookId + '.' + tsStr + '.', 'utf8'), bodyBuf]);
  const sigB64 = createHmac('sha256', key).update(signed).digest('base64');
  return {
    'webhook-id': params.webhookId,
    'webhook-timestamp': tsStr,
    'webhook-signature': 'v1,' + sigB64,
  };
}

export type VerifyStandardWebhookResult =
  | { ok: true; webhookId: string; timestampSec: number }
  | { ok: false; reason: string };

export function verifyStandardWebhook(params: {
  secret: string;
  webhookId: string | null | undefined;
  webhookTimestamp: string | null | undefined;
  webhookSignature: string | null | undefined;
  rawBody: string | Buffer;
  nowSec?: number;
  toleranceSec?: number;
  seenIds?: Set<string>;
}): VerifyStandardWebhookResult {
  let key: Buffer;
  try {
    key = parseStandardWebhookSecret(params.secret);
  } catch {
    return { ok: false, reason: 'invalid_secret' };
  }
  const wid = typeof params.webhookId === 'string' ? params.webhookId.trim() : '';
  const wts = typeof params.webhookTimestamp === 'string' ? params.webhookTimestamp.trim() : '';
  const wsig = typeof params.webhookSignature === 'string' ? params.webhookSignature.trim() : '';
  if (!WEBHOOK_ID_RE.test(wid)) return { ok: false, reason: 'invalid_webhook_id' };
  if (!EPOCH_SEC_RE.test(wts)) return { ok: false, reason: 'invalid_timestamp' };
  if (!wsig || wsig.length > 2048) return { ok: false, reason: 'invalid_signature_header' };

  const tsSec = Number.parseInt(wts, 10);
  const nowSec = params.nowSec ?? Math.floor(Date.now() / 1000);
  const toleranceSec = Math.max(0, params.toleranceSec ?? STANDARD_WEBHOOK_DEFAULT_TOLERANCE_SEC);
  if (Math.abs(nowSec - tsSec) > toleranceSec) {
    return { ok: false, reason: 'timestamp_out_of_window' };
  }

  const bodyBuf = Buffer.isBuffer(params.rawBody) ? params.rawBody : Buffer.from(params.rawBody, 'utf8');
  const signed = Buffer.concat([Buffer.from(wid + '.' + wts + '.', 'utf8'), bodyBuf]);
  const expectedMac = createHmac('sha256', key).update(signed).digest();

  const tokens = wsig.split(/\s+/).filter(Boolean);
  if (tokens.length === 0 || tokens.length > 16) {
    return { ok: false, reason: 'invalid_signature_count' };
  }

  let matched = false;
  for (const tok of tokens) {
    if (!tok.startsWith('v1,')) continue;
    const b64 = tok.slice(3);
    if (!b64 || b64.length % 4 !== 0 || !STRICT_BASE64_RE.test(b64)) continue;
    const cand = Buffer.from(b64, 'base64');
    if (cand.byteLength !== expectedMac.byteLength) continue;
    if (timingSafeEqual(cand, expectedMac)) {
      matched = true;
      break;
    }
  }
  if (!matched) return { ok: false, reason: 'signature_mismatch' };

  // Check & record seenIds strictly AFTER cryptographic verification (prevents unauthenticated poisoning).
  if (params.seenIds) {
    if (params.seenIds.has(wid)) return { ok: false, reason: 'replay_detected' };
    params.seenIds.add(wid);
  }
  return { ok: true, webhookId: wid, timestampSec: tsSec };
}

// ── Store Row Mapping & CRUD ────────────────────────────────────────────────

function redactWebhookDisplayUrl(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    return u.origin + (u.pathname && u.pathname !== '/' ? '/[redacted]' : '');
  } catch {
    return stripUrlSecrets(rawUrl);
  }
}

function mapWebhookRow(row: Record<string, unknown>, redactUrl = false): RelayV2WebhookRecord {
  let kinds: string[] = [];
  try {
    const parsed = JSON.parse(String(row.event_kinds_json ?? '[]'));
    if (Array.isArray(parsed)) kinds = parsed.filter((x): x is string => typeof x === 'string');
  } catch { /* silent-read-ok */ }
  const rawUrl = String(row.url ?? '');
  return {
    webhook_id: String(row.webhook_id),
    grant_id: String(row.grant_id),
    url: redactUrl ? redactWebhookDisplayUrl(rawUrl) : rawUrl,
    event_kinds: kinds,
    session_filter: row.session_filter ? String(row.session_filter) : null,
    status: String(row.status) as RelayV2WebhookStatus,
    consecutive_failures: Number(row.consecutive_failures ?? 0),
    created_at: String(row.created_at),
    expires_at: String(row.expires_at),
  };
}

function mapDeliveryRow(row: Record<string, unknown>): RelayV2WebhookDeliveryRecord {
  return {
    delivery_id: String(row.delivery_id),
    webhook_id: String(row.webhook_id),
    session_id: row.session_id ? String(row.session_id) : null,
    mailbox_message_id: row.mailbox_message_id ? String(row.mailbox_message_id) : null,
    event_seq: Number(row.event_seq),
    payload_json: String(row.payload_json),
    status: String(row.status) as RelayV2WebhookDeliveryStatus,
    attempts: Number(row.attempts ?? 0),
    next_attempt_at: String(row.next_attempt_at),
    last_status_code: row.last_status_code === null || row.last_status_code === undefined ? null : Number(row.last_status_code),
    last_error: row.last_error ? stripUrlSecrets(String(row.last_error)) : null,
    created_at: String(row.created_at),
  };
}

export interface CreateRelayV2WebhookInput {
  grant_id: string;
  url: string;
  event_kinds: readonly string[];
  session_filter?: string | null;
  ttl_days?: number;
  secret?: string;
  netGuardPolicy?: NetGuardV2Policy;
  now?: Date;
}

export function createRelayV2Webhook(
  store: RelayV2Store,
  input: CreateRelayV2WebhookInput,
): { webhook: RelayV2WebhookRecord; secret: string } {
  const now = input.now ?? new Date();
  const nowMs = now.getTime();
  const nowIso = now.toISOString();
  const ttlDays = Math.max(1, Math.min(input.ttl_days ?? RELAY_V2_WEBHOOK_DEFAULT_TTL_DAYS, 365));
  const expiresAt = new Date(nowMs + ttlDays * 86_400_000).toISOString();

  // Fail-closed outbound URL check BEFORE persistence.
  validateOutboundUrl(input.url, input.netGuardPolicy);

  const cleanedKinds = [...new Set(input.event_kinds.map((k) => k.trim()).filter(Boolean))];
  if (cleanedKinds.length === 0) throw new Error('At least one event kind is required for a webhook');
  for (const k of cleanedKinds) {
    if (!VALID_EVENT_KINDS.has(k) && !VALID_MAILBOX_WEBHOOK_EVENT_KINDS.has(k)) {
      throw new Error('Invalid webhook event kind: ' + k);
    }
  }
  const sessionFilter = input.session_filter && input.session_filter.trim().length > 0 ? input.session_filter.trim() : null;
  const secret = input.secret ?? mintStandardWebhookSecret();
  parseStandardWebhookSecret(secret);

  return store.runInImmediateTx(() => {
    const grant = store.getGrantById(input.grant_id);
    if (!grant) throw new Error('grant_not_found:' + input.grant_id);
    if (grant.revoked_at !== null || !(Date.parse(grant.expires_at) > nowMs)) {
      throw new Error('grant_revoked_or_expired');
    }
    if (grant.role === 'worker') {
      throw new Error('worker_grant_cannot_own_webhook');
    }
    if (grant.role === 'peer') {
      if (sessionFilter !== null) {
        throw new Error('peer_grant_cannot_use_session_filter');
      }
      for (const k of cleanedKinds) {
        if (!VALID_MAILBOX_WEBHOOK_EVENT_KINDS.has(k)) {
          throw new Error('Peer grant webhook may only subscribe to mailbox event kinds (got: ' + k + ')');
        }
      }
    } else {
      for (const k of cleanedKinds) {
        if (VALID_MAILBOX_WEBHOOK_EVENT_KINDS.has(k)) {
          throw new Error('Mailbox webhook event kind requires a peer grant (got role: ' + grant.role + ')');
        }
      }
    }
    const webhookId = 'wh_' + randomUUID().replace(/-/g, '');
    store
      .prepareStatement(
        `INSERT INTO relay_v2_webhooks (webhook_id, grant_id, url, secret_plain, event_kinds_json, session_filter, status, consecutive_failures, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, 'active', 0, ?, ?)`,
      )
      .run(webhookId, grant.grant_id, input.url, secret, JSON.stringify(cleanedKinds), sessionFilter, nowIso, expiresAt);
    const row = store.prepareStatement('SELECT * FROM relay_v2_webhooks WHERE webhook_id = ?').get(webhookId) as Record<string, unknown>;
    return { webhook: mapWebhookRow(row, true), secret };
  });
}

export function listRelayV2Webhooks(
  store: RelayV2Store,
  opts: { grantId?: string; includeDisabled?: boolean; redactUrls?: boolean } = {},
): RelayV2WebhookRecord[] {
  const clauses: string[] = [];
  const params: Array<string | number> = [];
  if (opts.grantId) { clauses.push('grant_id = ?'); params.push(opts.grantId); }
  if (!opts.includeDisabled) { clauses.push("status != 'disabled'"); }
  const where = clauses.length > 0 ? ' WHERE ' + clauses.join(' AND ') : '';
  const rows = store
    .prepareStatement('SELECT * FROM relay_v2_webhooks' + where + ' ORDER BY created_at DESC, webhook_id ASC')
    .all(...params) as Record<string, unknown>[];
  return rows.map((r) => mapWebhookRow(r, opts.redactUrls !== false));
}

export function setRelayV2WebhookStatus(
  store: RelayV2Store,
  webhookId: string,
  nextStatus: RelayV2WebhookStatus,
  opts: { now?: Date } = {},
): { ok: boolean; reason?: string; webhook?: RelayV2WebhookRecord } {
  const nowMs = (opts.now ?? new Date()).getTime();
  return store.runInImmediateTx(() => {
    const row = store.prepareStatement('SELECT * FROM relay_v2_webhooks WHERE webhook_id = ?').get(webhookId) as Record<string, unknown> | null;
    if (!row) return { ok: false, reason: 'webhook_not_found' };
    if (nextStatus === 'active') {
      const grant = store.getGrantById(String(row.grant_id));
      if (!grant || grant.revoked_at !== null || !(Date.parse(grant.expires_at) > nowMs) || grant.role === 'worker') {
        return { ok: false, reason: 'grant_revoked_or_expired' };
      }
      if (!(Date.parse(String(row.expires_at)) > nowMs)) {
        return { ok: false, reason: 'webhook_expired' };
      }
      store.prepareStatement("UPDATE relay_v2_webhooks SET status = 'active', consecutive_failures = 0 WHERE webhook_id = ?").run(webhookId);
    } else {
      store.prepareStatement('UPDATE relay_v2_webhooks SET status = ? WHERE webhook_id = ?').run(nextStatus, webhookId);
    }
    const updated = store.prepareStatement('SELECT * FROM relay_v2_webhooks WHERE webhook_id = ?').get(webhookId) as Record<string, unknown>;
    return { ok: true, webhook: mapWebhookRow(updated, true) };
  });
}

export function deleteRelayV2Webhook(store: RelayV2Store, webhookId: string): boolean {
  return store.runInImmediateTx(() => {
    const res = store.prepareStatement('DELETE FROM relay_v2_webhooks WHERE webhook_id = ?').run(webhookId);
    return res.changes > 0;
  });
}

export function listRelayV2WebhookDeliveries(
  store: RelayV2Store,
  opts: { webhookId?: string; status?: RelayV2WebhookDeliveryStatus; limit?: number } = {},
): RelayV2WebhookDeliveryRecord[] {
  const clauses: string[] = [];
  const params: Array<string | number> = [];
  if (opts.webhookId) { clauses.push('webhook_id = ?'); params.push(opts.webhookId); }
  if (opts.status) { clauses.push('status = ?'); params.push(opts.status); }
  const where = clauses.length > 0 ? ' WHERE ' + clauses.join(' AND ') : '';
  const limit = Math.max(1, Math.min(opts.limit ?? 50, 200));
  params.push(limit);
  const rows = store
    .prepareStatement('SELECT * FROM relay_v2_webhook_deliveries' + where + ' ORDER BY created_at DESC, rowid DESC LIMIT ?')
    .all(...params) as Record<string, unknown>[];
  return rows.map(mapDeliveryRow);
}

export function replayRelayV2WebhookDlq(
  store: RelayV2Store,
  opts: { webhookId?: string; deliveryId?: string; now?: Date } = {},
): { replayed: number; refused: number } {
  const now = opts.now ?? new Date();
  const nowMs = now.getTime();
  const nowIso = now.toISOString();
  return store.runInImmediateTx(() => {
    const clauses = ["status = 'dlq'"];
    const params: Array<string | number> = [];
    if (opts.webhookId) { clauses.push('webhook_id = ?'); params.push(opts.webhookId); }
    if (opts.deliveryId) { clauses.push('delivery_id = ?'); params.push(opts.deliveryId); }
    const rows = store
      .prepareStatement('SELECT delivery_id, webhook_id, session_id, mailbox_message_id, payload_json FROM relay_v2_webhook_deliveries WHERE ' + clauses.join(' AND '))
      .all(...params) as Array<{ delivery_id: string; webhook_id: string; session_id: string | null; mailbox_message_id: string | null; payload_json: string }>;
    let replayed = 0;
    let refused = 0;
    for (const r of rows) {
      const whRow = store.prepareStatement('SELECT grant_id, status, expires_at FROM relay_v2_webhooks WHERE webhook_id = ?').get(r.webhook_id) as { grant_id: string; status: string; expires_at: string } | null;
      const grant = whRow ? store.getGrantById(whRow.grant_id) : null;
      let grantValid = false;
      if (whRow && whRow.status !== 'disabled' && Date.parse(whRow.expires_at) > nowMs && grant && grant.revoked_at === null && Date.parse(grant.expires_at) > nowMs && grant.role !== 'worker') {
        if (r.mailbox_message_id) {
          grantValid = checkMailboxWebhookAuthz(store, grant, r.mailbox_message_id, r.payload_json, nowMs).ok;
        } else if (r.session_id) {
          const sess = store.getSession(r.session_id);
          grantValid = Boolean(
            sess &&
              authorizeRelayV2Grant(grant, { surface: 'read', session_id: sess.session_id, owner_principal_id: sess.owner_principal_id, target_id: sess.lease_owner_target_id, harness_id: sess.harness_id }, nowMs).allowed,
          );
        }
      }
      if (!grantValid) {
        refused++;
        continue;
      }
      const upd = store
        .prepareStatement("UPDATE relay_v2_webhook_deliveries SET status = 'pending', attempts = 0, next_attempt_at = ?, last_error = NULL WHERE delivery_id = ? AND status = 'dlq'")
        .run(nowIso, r.delivery_id);
      if (upd.changes === 1) {
        replayed++;
        if (whRow!.status === 'paused_circuit_open') {
          store.prepareStatement("UPDATE relay_v2_webhooks SET status = 'active', consecutive_failures = 0 WHERE webhook_id = ?").run(r.webhook_id);
        }
      }
    }
    return { replayed, refused };
  });
}

// ── Transactional Enqueue Hook (Called Inside Event-Append Transactions) ────

export interface EnqueueWebhookEventInput {
  sessionId: string;
  eventSeq: number;
  eventId: string;
  eventKind: RelayV2EventKind | string;
  eventTs: string;
  leaseEpoch: number;
  redacted: boolean;
  payloadJson: string | null;
  nowMs?: number;
}

/**
 * Retroactively scrub pending & DLQ webhook delivery payloads inside the same
 * SQLite transaction when cross-delta secret scanning redacts a prior event seq.
 * Updating next_attempt_at also invalidates any in-flight dispatcher claim lease
 * before socket.write() so stale unredacted bytes cannot leave the host.
 */
export function scrubWebhookDeliveriesForSeqInTx(
  store: RelayV2Store,
  sessionId: string,
  eventSeq: number,
  nowIso: string,
): number {
  const rows = store
    .prepareStatement(
      "SELECT delivery_id, payload_json FROM relay_v2_webhook_deliveries WHERE session_id = ? AND event_seq = ? AND status IN ('pending', 'dlq')",
    )
    .all(sessionId, eventSeq) as Array<{ delivery_id: string; payload_json: string }>;
  let scrubbed = 0;
  for (const r of rows) {
    let evType = 'notice';
    try {
      const parsed = JSON.parse(r.payload_json) as { type?: unknown };
      if (typeof parsed?.type === 'string' && parsed.type.length > 0 && parsed.type.length <= 64) {
        evType = parsed.type;
      }
    } catch { /* silent-read-ok */ }
    const redactedPayload = JSON.stringify({
      type: evType,
      timestamp: nowIso,
      data: { session_id: sessionId, seq: eventSeq, redacted: true },
    });
    const upd = store
      .prepareStatement(
        "UPDATE relay_v2_webhook_deliveries SET payload_json = ?, next_attempt_at = CASE WHEN status = 'pending' THEN ? ELSE next_attempt_at END WHERE delivery_id = ? AND status IN ('pending', 'dlq')",
      )
      .run(redactedPayload, nowIso, r.delivery_id);
    scrubbed += upd.changes;
  }
  return scrubbed;
}

export function collectWebhookSecretNeedles(store: RelayV2Store): string[] {
  const needles: string[] = [];
  try {
    const rows = store.prepareStatement('SELECT secret_plain FROM relay_v2_webhooks').all() as Array<{ secret_plain?: string }>;
    for (const r of rows) {
      if (typeof r.secret_plain === 'string' && r.secret_plain.length >= 8) {
        needles.push(r.secret_plain);
        if (r.secret_plain.startsWith('whsec_') && r.secret_plain.length > 14) needles.push(r.secret_plain.slice(6));
      }
    }
  } catch { /* silent-read-ok: table unavailable during partial init */ }
  return needles;
}

export function enqueueWebhookDeliveriesForEventInTx(
  store: RelayV2Store,
  input: EnqueueWebhookEventInput,
): number {
  const nowMs = input.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const hooks = store
    .prepareStatement("SELECT webhook_id, grant_id, event_kinds_json, session_filter FROM relay_v2_webhooks WHERE status != 'disabled' AND expires_at > ?")
    .all(nowIso) as Array<{ webhook_id: string; grant_id: string; event_kinds_json: string; session_filter: string | null }>;
  if (hooks.length === 0) return 0;

  const sess = store.getSession(input.sessionId);
  if (!sess) return 0;

  let parsedPayload: unknown = null;
  if (!input.redacted && input.payloadJson !== null) {
    try { parsedPayload = JSON.parse(input.payloadJson); } catch { parsedPayload = null; }
  }
  const rawEnvelope = {
    type: input.eventKind,
    timestamp: input.eventTs,
    data: {
      session_id: input.sessionId,
      seq: input.eventSeq,
      event_id: input.eventId,
      lease_epoch: input.leaseEpoch,
      target_id: sess.lease_owner_target_id,
      harness_id: sess.harness_id,
      redacted: input.redacted,
      payload: parsedPayload,
    },
  };
  const sanOpts = store.getSanitizeOptsForSession(input.sessionId);
  const san = relayV2Sanitize(rawEnvelope, sanOpts);
  const safeEnvelopeJson = san.ok
    ? JSON.stringify(san.value)
    : JSON.stringify({
        type: input.eventKind,
        timestamp: input.eventTs,
        data: {
          session_id: input.sessionId,
          seq: input.eventSeq,
          event_id: input.eventId,
          lease_epoch: input.leaseEpoch,
          redacted: true,
          payload: null,
        },
      });

  let enqueued = 0;
  for (const wh of hooks) {
    if (wh.session_filter && wh.session_filter !== input.sessionId) continue;
    let kinds: string[] = [];
    try { kinds = JSON.parse(wh.event_kinds_json) as string[]; } catch { continue; }
    if (!kinds.includes('*') && !kinds.includes(input.eventKind)) continue;

    const grant = store.getGrantById(wh.grant_id);
    if (!grant || grant.revoked_at !== null || !(Date.parse(grant.expires_at) > nowMs) || grant.role === 'worker') {
      continue;
    }
    const authz = authorizeRelayV2Grant(
      grant,
      {
        surface: 'read',
        session_id: sess.session_id,
        owner_principal_id: sess.owner_principal_id,
        target_id: sess.lease_owner_target_id,
        harness_id: sess.harness_id,
      },
      nowMs,
    );
    if (!authz.allowed) continue;

    const dup = store
      .prepareStatement('SELECT 1 FROM relay_v2_webhook_deliveries WHERE webhook_id = ? AND session_id = ? AND event_seq = ? LIMIT 1')
      .get(wh.webhook_id, input.sessionId, input.eventSeq);
    if (dup) continue;

    const deliveryId = 'msg_' + randomUUID().replace(/-/g, '');
    store
      .prepareStatement(
        "INSERT INTO relay_v2_webhook_deliveries (delivery_id, webhook_id, session_id, mailbox_message_id, event_seq, payload_json, status, attempts, next_attempt_at, last_status_code, last_error, created_at) VALUES (?, ?, ?, NULL, ?, ?, 'pending', 0, ?, NULL, NULL, ?)",
      )
      .run(deliveryId, wh.webhook_id, input.sessionId, input.eventSeq, safeEnvelopeJson, nowIso, nowIso);
    enqueued++;
  }
  return enqueued;
}

export interface EnqueueMailboxWebhookInput {
  eventKind: 'mailbox.message.received' | 'mailbox.message.acked';
  messageId: string;
  seq: number;
  threadId: string;
  inReplyTo: string | null;
  fromPrincipalId: string;
  toPrincipalId: string;
  contentMode: 'plaintext' | 'e2ee_v1';
  createdAt: string;
  expiresAt: string;
  ackedAt?: string | null;
  nowMs?: number;
}

function extractWebhookEventType(payloadJson: string): string {
  try {
    const parsed = JSON.parse(payloadJson) as { type?: unknown };
    if (typeof parsed?.type === 'string' && parsed.type.length > 0 && parsed.type.length <= 64) {
      return parsed.type;
    }
  } catch { /* silent-read-ok */ }
  return 'mailbox.message.received';
}

function checkMailboxWebhookAuthz(
  store: RelayV2Store,
  grant: NonNullable<ReturnType<RelayV2Store['getGrantById']>>,
  mailboxMessageId: string,
  payloadJson: string,
  nowMs: number,
): { ok: true } | { ok: false; reason: string } {
  if (grant.role !== 'peer') return { ok: false, reason: 'grant_unauthorized' };
  const msg = store
    .prepareStatement(
      'SELECT from_principal_id, to_principal_id, status, expires_at FROM relay_v2_mailbox_messages WHERE message_id = ?',
    )
    .get(mailboxMessageId) as {
    from_principal_id: string;
    to_principal_id: string;
    status: string;
    expires_at: string;
  } | null;
  if (!msg || msg.status === 'purged' || msg.status === 'expired' || !(Date.parse(msg.expires_at) > nowMs)) {
    return { ok: false, reason: 'message_expired' };
  }
  const eventType = extractWebhookEventType(payloadJson);
  const isAcked = eventType === 'mailbox.message.acked';
  const expectedPrincipal = isAcked ? msg.from_principal_id : msg.to_principal_id;
  const requiredScope = isAcked ? 'mailbox:status' : 'mailbox:poll';
  if (grant.principal_id !== expectedPrincipal || !grant.scopes.includes(requiredScope)) {
    return { ok: false, reason: 'grant_unauthorized' };
  }
  const activeRoute = store
    .prepareStatement(
      'SELECT 1 FROM relay_v2_mailbox_routes WHERE from_principal_id = ? AND to_principal_id = ? AND revoked_at IS NULL LIMIT 1',
    )
    .get(msg.from_principal_id, msg.to_principal_id);
  if (!activeRoute) return { ok: false, reason: 'route_revoked' };
  return { ok: true };
}

export function enqueueMailboxWebhookDeliveriesInTx(
  store: RelayV2Store,
  input: EnqueueMailboxWebhookInput,
): number {
  const nowMs = input.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const hooks = store
    .prepareStatement("SELECT webhook_id, grant_id, event_kinds_json FROM relay_v2_webhooks WHERE status != 'disabled' AND expires_at > ?")
    .all(nowIso) as Array<{ webhook_id: string; grant_id: string; event_kinds_json: string }>;
  if (hooks.length === 0) return 0;

  const targetPrincipal = input.eventKind === 'mailbox.message.acked' ? input.fromPrincipalId : input.toPrincipalId;
  const requiredScope = input.eventKind === 'mailbox.message.acked' ? 'mailbox:status' : 'mailbox:poll';

  const envelopeJson = JSON.stringify({
    type: input.eventKind,
    timestamp: input.ackedAt ?? input.createdAt,
    data: {
      message_id: input.messageId,
      seq: input.seq,
      thread_id: input.threadId,
      in_reply_to: input.inReplyTo,
      from_principal_id: input.fromPrincipalId,
      to_principal_id: input.toPrincipalId,
      content_mode: input.contentMode,
      created_at: input.createdAt,
      expires_at: input.expiresAt,
      ...(input.ackedAt ? { acked_at: input.ackedAt } : {}),
    },
  });

  let enqueued = 0;
  for (const wh of hooks) {
    let kinds: string[] = [];
    try { kinds = JSON.parse(wh.event_kinds_json) as string[]; } catch { continue; }
    if (!kinds.includes(input.eventKind)) continue;

    const grant = store.getGrantById(wh.grant_id);
    if (
      !grant ||
      grant.role !== 'peer' ||
      grant.revoked_at !== null ||
      !(Date.parse(grant.expires_at) > nowMs) ||
      grant.principal_id !== targetPrincipal ||
      !grant.scopes.includes(requiredScope)
    ) {
      continue;
    }

    const dup = store
      .prepareStatement("SELECT 1 FROM relay_v2_webhook_deliveries WHERE webhook_id = ? AND mailbox_message_id = ? AND json_extract(payload_json, '$.type') = ? LIMIT 1")
      .get(wh.webhook_id, input.messageId, input.eventKind);
    if (dup) continue;

    const deliveryId = 'msg_' + randomUUID().replace(/-/g, '');
    store
      .prepareStatement(
        "INSERT INTO relay_v2_webhook_deliveries (delivery_id, webhook_id, session_id, mailbox_message_id, event_seq, payload_json, status, attempts, next_attempt_at, last_status_code, last_error, created_at) VALUES (?, ?, NULL, ?, ?, ?, 'pending', 0, ?, NULL, NULL, ?)",
      )
      .run(deliveryId, wh.webhook_id, input.messageId, input.seq, envelopeJson, nowIso, nowIso);
    enqueued++;
  }
  return enqueued;
}

// ── 3-Step Fail-Closed Delivery Engine ──────────────────────────────────────

class PreSendDroppedError extends Error {
  readonly dropReason: string;
  constructor(dropReason: string) {
    super('Pre-send webhook drop: ' + dropReason);
    this.dropReason = dropReason;
  }
}

export interface DeliverWebhooksOnceOptions {
  now?: () => number;
  batchSize?: number;
  maxAttempts?: number;
  circuitOpenThreshold?: number;
  backoffMs?: readonly number[];
  claimLeaseMs?: number;
  timeoutMs?: number;
  netGuardPolicy?: NetGuardV2Policy;
  lookupAll?: NetGuardV2LookupFn;
  ca?: string | Buffer | ReadonlyArray<string | Buffer>;
}

export interface DeliverWebhooksSummary {
  claimed: number;
  delivered: number;
  retried: number;
  dlq: number;
  dropped_revoked: number;
  ssrf_blocked: number;
}

interface ClaimedDelivery {
  delivery_id: string;
  webhook_id: string;
  session_id: string | null;
  mailbox_message_id: string | null;
  event_seq: number;
  payload_json: string;
  attempts: number;
  url: string;
  secret_plain: string;
  grant_id: string;
  /** Tries a paused endpoint again: a failure leaves the event's own attempts alone, a success ends the pause. */
  probe: boolean;
  /** This claim's `next_attempt_at`: the row is ours to send and to settle only while it holds this value. */
  lease_until: string;
}

const DUE_DELIVERIES_SQL = `SELECT d.delivery_id, d.webhook_id, d.session_id, d.mailbox_message_id, d.event_seq, d.payload_json, d.attempts, d.next_attempt_at,
                w.url, w.secret_plain, w.grant_id, w.status AS wh_status, w.expires_at AS wh_expires_at
         FROM relay_v2_webhook_deliveries d
         JOIN relay_v2_webhooks w ON w.webhook_id = d.webhook_id
         WHERE d.status = 'pending' AND d.next_attempt_at <= ?`;
type DueDeliveryRow = Omit<ClaimedDelivery, 'probe' | 'lease_until'> & { next_attempt_at: string; wh_status: string; wh_expires_at: string };

/**
 * The delivery that tries a paused endpoint again: the oldest due one whose endpoint has waited out its last failure.
 * That wait is the `next_attempt_at` of the delivery that failed, also when it went to the DLQ; a probe in flight holds
 * its claim lease there. One per pass, so endpoints that hang can't use up the lease of the deliveries claimed with it.
 */
function nextPausedProbe(store: RelayV2Store, nowIso: string): DueDeliveryRow[] {
  const paused = store
    .prepareStatement("SELECT webhook_id FROM relay_v2_webhooks WHERE status = 'paused_circuit_open' AND expires_at > ?")
    .all(nowIso) as Array<{ webhook_id: string }>;
  const due = paused.flatMap(({ webhook_id }) => {
    const waiting = store
      .prepareStatement("SELECT 1 FROM relay_v2_webhook_deliveries WHERE webhook_id = ? AND status IN ('pending', 'dlq') AND next_attempt_at > ? LIMIT 1")
      .get(webhook_id, nowIso);
    if (waiting) return [];
    const row = store
      .prepareStatement(DUE_DELIVERIES_SQL + ' AND d.webhook_id = ? ORDER BY d.next_attempt_at ASC, d.rowid ASC LIMIT 1')
      .get(nowIso, webhook_id) as DueDeliveryRow | null;
    return row ? [row] : [];
  });
  return due.sort((x, y) => (x.next_attempt_at < y.next_attempt_at ? -1 : x.next_attempt_at > y.next_attempt_at ? 1 : 0)).slice(0, 1);
}

function computeBackoffDelayMs(attemptNum: number, schedule: readonly number[]): number {
  if (schedule.length === 0) return 5_000;
  const idx = Math.max(0, Math.min(attemptNum - 1, schedule.length - 1));
  return schedule[idx]!;
}

export async function deliverDueWebhooksOnce(
  store: RelayV2Store,
  opts: DeliverWebhooksOnceOptions = {},
): Promise<DeliverWebhooksSummary> {
  const nowFn = opts.now ?? Date.now;
  const batchSize = Math.max(1, Math.min(opts.batchSize ?? 16, 64));
  const maxAttempts = Math.max(1, opts.maxAttempts ?? RELAY_V2_WEBHOOK_DEFAULT_MAX_ATTEMPTS);
  const circuitThreshold = Math.max(1, opts.circuitOpenThreshold ?? RELAY_V2_WEBHOOK_DEFAULT_CIRCUIT_THRESHOLD);
  const backoffSchedule = opts.backoffMs ?? RELAY_V2_WEBHOOK_DEFAULT_BACKOFF_MS;
  const claimLeaseMs = Math.max(500, opts.claimLeaseMs ?? RELAY_V2_WEBHOOK_DEFAULT_CLAIM_LEASE_MS);
  const timeoutMs = opts.timeoutMs ?? NET_GUARD_V2_DEFAULT_TIMEOUT_MS;

  const summary: DeliverWebhooksSummary = {
    claimed: 0,
    delivered: 0,
    retried: 0,
    dlq: 0,
    dropped_revoked: 0,
    ssrf_blocked: 0,
  };

  // Step 1: Atomically claim due pending deliveries with a lease bump so overlapping ticks never double-send.
  const claimNowMs = nowFn();
  const claimNowIso = new Date(claimNowMs).toISOString();
  const leaseUntilIso = new Date(claimNowMs + claimLeaseMs).toISOString();

  const claimed: ClaimedDelivery[] = store.runInImmediateTx(() => {
    const probes = nextPausedProbe(store, claimNowIso);
    const rows = [
      ...probes,
      ...(store
        .prepareStatement(DUE_DELIVERIES_SQL + " AND (w.status != 'paused_circuit_open' OR w.expires_at <= ?) ORDER BY d.next_attempt_at ASC, d.rowid ASC LIMIT ?")
        .all(claimNowIso, claimNowIso, Math.max(1, batchSize - probes.length)) as DueDeliveryRow[]),
    ];

    const out: ClaimedDelivery[] = [];
    for (const r of rows) {
      const grant = store.getGrantById(r.grant_id);
      const grantRevoked = !grant || grant.revoked_at !== null || !(Date.parse(grant.expires_at) > claimNowMs) || grant.role === 'worker';
      if (grantRevoked) {
        store.prepareStatement("UPDATE relay_v2_webhook_deliveries SET status = 'dlq', last_error = 'grant_revoked' WHERE delivery_id = ? AND status = 'pending'").run(r.delivery_id);
        store.prepareStatement("UPDATE relay_v2_webhooks SET status = 'disabled' WHERE webhook_id = ? AND status != 'disabled'").run(r.webhook_id);
        summary.dropped_revoked++;
        summary.dlq++;
        continue;
      }
      if (r.wh_status === 'disabled' || !(Date.parse(r.wh_expires_at) > claimNowMs)) {
        const errReason = r.wh_status === 'disabled' ? 'webhook_disabled' : 'webhook_expired';
        store.prepareStatement("UPDATE relay_v2_webhook_deliveries SET status = 'dlq', last_error = ? WHERE delivery_id = ? AND status = 'pending'").run(errReason, r.delivery_id);
        summary.dropped_revoked++;
        summary.dlq++;
        continue;
      }
      if (r.mailbox_message_id !== null) {
        const mbAuth = checkMailboxWebhookAuthz(store, grant, r.mailbox_message_id, r.payload_json, claimNowMs);
        if (!mbAuth.ok) {
          store.prepareStatement("UPDATE relay_v2_webhook_deliveries SET status = 'dlq', last_error = ? WHERE delivery_id = ? AND status = 'pending'").run(mbAuth.reason, r.delivery_id);
          summary.dropped_revoked++;
          summary.dlq++;
          continue;
        }
      } else {
        const sess = r.session_id ? store.getSession(r.session_id) : null;
        if (!sess || !authorizeRelayV2Grant(grant, { surface: 'read', session_id: sess.session_id, owner_principal_id: sess.owner_principal_id, target_id: sess.lease_owner_target_id, harness_id: sess.harness_id }, claimNowMs).allowed) {
          store.prepareStatement("UPDATE relay_v2_webhook_deliveries SET status = 'dlq', last_error = 'grant_unauthorized' WHERE delivery_id = ? AND status = 'pending'").run(r.delivery_id);
          summary.dropped_revoked++;
          summary.dlq++;
          continue;
        }
      }
      const upd = store
        .prepareStatement("UPDATE relay_v2_webhook_deliveries SET next_attempt_at = ? WHERE delivery_id = ? AND status = 'pending'")
        .run(leaseUntilIso, r.delivery_id);
      if (upd.changes === 1) out.push({ ...r, probe: r.wh_status === 'paused_circuit_open', lease_until: leaseUntilIso });
    }
    return out;
  });

  summary.claimed = claimed.length;

  /** Records a failed attempt while this claim still holds; `giveUp` sends the event to the DLQ whatever is left of its attempts. */
  const recordFailure = (item: ClaimedDelivery, failure: { error: string; statusCode: number | null; giveUp: boolean }): void => {
    const doneNowMs = nowFn();
    const outcome = store.runInImmediateTx(() => {
      const wh = store.prepareStatement('SELECT consecutive_failures, status FROM relay_v2_webhooks WHERE webhook_id = ?').get(item.webhook_id) as { consecutive_failures: number; status: string } | null;
      const paused = item.probe || wh?.status === 'paused_circuit_open';
      const failures = Number(wh?.consecutive_failures ?? 0) + 1;
      const attempts = paused && !failure.giveUp ? item.attempts : item.attempts + 1;
      const status = failure.giveUp || attempts >= maxAttempts ? 'dlq' : 'pending';
      const waitMs = computeBackoffDelayMs(paused ? failures - circuitThreshold + 1 : attempts, backoffSchedule);
      const upd = store
        .prepareStatement("UPDATE relay_v2_webhook_deliveries SET status = ?, attempts = ?, next_attempt_at = ?, last_status_code = ?, last_error = ? WHERE delivery_id = ? AND status = 'pending' AND next_attempt_at = ?")
        .run(status, attempts, new Date(doneNowMs + waitMs).toISOString(), failure.statusCode, failure.error, item.delivery_id, item.lease_until);
      if (upd.changes !== 1) return null;
      store
        .prepareStatement("UPDATE relay_v2_webhooks SET consecutive_failures = ?, status = CASE WHEN ? >= ? THEN 'paused_circuit_open' ELSE status END WHERE webhook_id = ? AND status != 'disabled'")
        .run(failures, failures, circuitThreshold, item.webhook_id);
      return status;
    });
    if (outcome === 'dlq') summary.dlq++;
    else if (outcome === 'pending') summary.retried++;
    if (outcome !== null && failure.giveUp) summary.ssrf_blocked++;
  };

  /** True when a gate stopped this delivery before anything was sent; a released one is neither dropped nor given up. */
  const stoppedBeforeSend = (err: unknown): boolean => {
    if (!(err instanceof PreSendDroppedError) && !(err instanceof NetGuardV2Error && err.code === 'pre_write_aborted')) return false;
    if (!/delivery_claim_lease_lost|webhook_paused/.test(err.message)) {
      summary.dropped_revoked++;
      summary.dlq++;
    }
    return true;
  };

  for (const item of claimed) {
    const deadlineMs = Date.now() + timeoutMs;
    // Step 2: Synchronous SQLite revocation/RBAC + claim-lease gate: before DNS, right before socket connect AND immediately before socket.write().
    const preSendGate = () => {
      const gateNowMs = nowFn();
      const dRow = store.prepareStatement('SELECT status, next_attempt_at FROM relay_v2_webhook_deliveries WHERE delivery_id = ?').get(item.delivery_id) as { status: string; next_attempt_at: string } | null;
      if (!dRow || dRow.status !== 'pending') throw new PreSendDroppedError('delivery_not_pending');
      if (dRow.next_attempt_at !== item.lease_until || Date.parse(dRow.next_attempt_at) <= gateNowMs) {
        throw new PreSendDroppedError('delivery_claim_lease_lost');
      }
      const whRow = store.prepareStatement('SELECT grant_id, status, expires_at FROM relay_v2_webhooks WHERE webhook_id = ?').get(item.webhook_id) as { grant_id: string; status: string; expires_at: string } | null;
      if (whRow?.status === 'paused_circuit_open' && !item.probe && Date.parse(whRow.expires_at) > gateNowMs) {
        store.prepareStatement("UPDATE relay_v2_webhook_deliveries SET next_attempt_at = ? WHERE delivery_id = ? AND status = 'pending' AND next_attempt_at = ?").run(new Date(gateNowMs).toISOString(), item.delivery_id, item.lease_until);
        throw new PreSendDroppedError('webhook_paused');
      }
      if (!whRow || whRow.status === 'disabled' || !(Date.parse(whRow.expires_at) > gateNowMs)) {
        store.prepareStatement("UPDATE relay_v2_webhook_deliveries SET status = 'dlq', last_error = 'webhook_disabled' WHERE delivery_id = ? AND status = 'pending'").run(item.delivery_id);
        throw new PreSendDroppedError('webhook_disabled');
      }
      const grant = store.getGrantById(whRow.grant_id);
      if (!grant || grant.revoked_at !== null || !(Date.parse(grant.expires_at) > gateNowMs) || grant.role === 'worker') {
        store.runInImmediateTx(() => {
          store.prepareStatement("UPDATE relay_v2_webhook_deliveries SET status = 'dlq', last_error = 'grant_revoked' WHERE delivery_id = ? AND status = 'pending'").run(item.delivery_id);
          store.prepareStatement("UPDATE relay_v2_webhooks SET status = 'disabled' WHERE webhook_id = ? AND status != 'disabled'").run(item.webhook_id);
        });
        throw new PreSendDroppedError('grant_revoked');
      }
      if (item.mailbox_message_id !== null) {
        const mbAuth = checkMailboxWebhookAuthz(store, grant, item.mailbox_message_id, item.payload_json, gateNowMs);
        if (!mbAuth.ok) {
          store.prepareStatement("UPDATE relay_v2_webhook_deliveries SET status = 'dlq', last_error = ? WHERE delivery_id = ? AND status = 'pending'").run(mbAuth.reason, item.delivery_id);
          throw new PreSendDroppedError(mbAuth.reason);
        }
      } else {
        const sess = item.session_id ? store.getSession(item.session_id) : null;
        if (!sess || !authorizeRelayV2Grant(grant, { surface: 'read', session_id: sess.session_id, owner_principal_id: sess.owner_principal_id, target_id: sess.lease_owner_target_id, harness_id: sess.harness_id }, gateNowMs).allowed) {
          store.prepareStatement("UPDATE relay_v2_webhook_deliveries SET status = 'dlq', last_error = 'grant_unauthorized' WHERE delivery_id = ? AND status = 'pending'").run(item.delivery_id);
          throw new PreSendDroppedError('grant_unauthorized');
        }
      }
    };

    // Step 3: Renew the lease for this one request, then resolve & vet URL/DNS via net-guard-v2 OUTSIDE SQLite tx.
    let resolved;
    try {
      preSendGate();
      const renewed = new Date(nowFn() + Math.max(claimLeaseMs, timeoutMs + 5_000)).toISOString();
      const upd = store
        .prepareStatement("UPDATE relay_v2_webhook_deliveries SET next_attempt_at = ? WHERE delivery_id = ? AND status = 'pending' AND next_attempt_at = ?")
        .run(renewed, item.delivery_id, item.lease_until);
      if (upd.changes !== 1) continue;
      item.lease_until = renewed;
      resolved = await resolveAndPinOutboundTarget(item.url, {
        policy: opts.netGuardPolicy,
        lookupAll: opts.lookupAll,
        deadlineMs,
      });
    } catch (err) {
      if (stoppedBeforeSend(err)) continue;
      const isSsrf = err instanceof NetGuardV2Error && (err.code.startsWith('ssrf_blocked:') || err.code === 'insecure_scheme_rejected' || err.code === 'disallowed_hostname' || err.code === 'disallowed_scheme' || err.code === 'ambiguous_numeric_host' || err.code === 'invalid_url');
      const errCode = err instanceof NetGuardV2Error ? err.code : 'dns_error';
      recordFailure(item, { error: stripUrlSecrets(errCode), statusCode: null, giveUp: isSsrf });
      continue;
    }

    // Re-sanitize final payload bytes before signing so no newly added secret needle can leak while preserving original event type.
    const sanOpts = store.getSanitizeOptsForSession(item.session_id ?? undefined);
    const finalSan = relayV2Sanitize(item.payload_json, sanOpts);
    let preservedType = 'notice';
    if (!finalSan.ok) {
      try {
        const parsedEnv = JSON.parse(item.payload_json) as { type?: unknown };
        if (typeof parsedEnv?.type === 'string' && parsedEnv.type.length > 0 && parsedEnv.type.length <= 64) {
          preservedType = parsedEnv.type;
        }
      } catch { /* silent-read-ok */ }
    }
    const safeMailboxMessageId =
      item.mailbox_message_id && relayV2Sanitize(item.mailbox_message_id, sanOpts).ok
        ? item.mailbox_message_id
        : '[redacted]';
    const finalBodyStr = finalSan.ok
      ? String(finalSan.value)
      : JSON.stringify({
          type: preservedType,
          timestamp: new Date(nowFn()).toISOString(),
          data: item.mailbox_message_id
            ? { message_id: safeMailboxMessageId, seq: item.event_seq, redacted: true }
            : { session_id: item.session_id, seq: item.event_seq, redacted: true },
        });
    const finalBodyBuf = Buffer.from(finalBodyStr, 'utf8');
    const sigHeaders = signStandardWebhook({
      secret: item.secret_plain,
      webhookId: item.delivery_id,
      timestampSec: Math.floor(nowFn() / 1000),
      rawBody: finalBodyBuf,
    });

    try {
      const resp = await pinnedOutboundRequest({
        url: item.url,
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'user-agent': 'gbrain-relay-v2-webhooks/1.0',
          ...sigHeaders,
        },
        body: finalBodyBuf,
        policy: opts.netGuardPolicy,
        lookupAll: opts.lookupAll,
        timeoutMs: Math.max(50, deadlineMs - Date.now()),
        maxRedirects: 0,
        preResolvedTarget: resolved,
        ca: opts.ca,
        beforeConnect: () => preSendGate(),
        beforeWrite: () => {
          try {
            preSendGate();
            return { ok: true };
          } catch (gateErr) {
            return { ok: false, reason: gateErr instanceof Error ? gateErr.message : 'pre_write_aborted' };
          }
        },
      });

      if (resp.statusCode >= 200 && resp.statusCode < 300) {
        const committed = store.runInImmediateTx(() => {
          const upd = store
            .prepareStatement("UPDATE relay_v2_webhook_deliveries SET status = 'delivered', attempts = attempts + 1, last_status_code = ?, last_error = NULL WHERE delivery_id = ? AND status = 'pending' AND next_attempt_at = ?")
            .run(resp.statusCode, item.delivery_id, item.lease_until);
          if (upd.changes === 1) {
            store
              .prepareStatement("UPDATE relay_v2_webhooks SET consecutive_failures = 0, status = CASE WHEN status = 'paused_circuit_open' THEN 'active' ELSE status END WHERE webhook_id = ?")
              .run(item.webhook_id);
          }
          return upd.changes === 1;
        });
        if (committed) summary.delivered++;
      } else {
        recordFailure(item, { error: 'http_' + resp.statusCode, statusCode: resp.statusCode, giveUp: false });
      }
    } catch (err) {
      if (stoppedBeforeSend(err)) continue;
      const isRedirectOrSsrf = err instanceof NetGuardV2Error && (err.code.startsWith('ssrf_blocked:') || err.code.startsWith('redirect_') || err.code === 'pinned_ip_mismatch');
      const errMsg = err instanceof NetGuardV2Error ? err.code : err instanceof Error ? err.message : String(err);
      recordFailure(item, { error: stripUrlSecrets(errMsg).slice(0, 256), statusCode: null, giveUp: isRedirectOrSsrf });
    }
  }

  return summary;
}

export interface RelayV2WebhookDispatcherOptions extends DeliverWebhooksOnceOptions {
  store: RelayV2Store;
  intervalMs?: number;
}

export class RelayV2WebhookDispatcher {
  private readonly opts: RelayV2WebhookDispatcherOptions;
  private timer: ReturnType<typeof setInterval> | null = null;
  private inFlight: Promise<DeliverWebhooksSummary> | null = null;
  private stopped = false;

  constructor(opts: RelayV2WebhookDispatcherOptions) {
    this.opts = opts;
  }

  runOnce(): Promise<DeliverWebhooksSummary> {
    if (this.inFlight) return this.inFlight;
    const p = deliverDueWebhooksOnce(this.opts.store, this.opts).finally(() => {
      if (this.inFlight === p) this.inFlight = null;
    });
    this.inFlight = p;
    return p;
  }

  start(): void {
    if (this.timer || this.stopped) return;
    const interval = Math.max(100, this.opts.intervalMs ?? 2_000);
    this.timer = setInterval(() => {
      if (this.stopped) return;
      void this.runOnce().catch(() => { /* silent-read-ok: store may close concurrently on shutdown */ });
    }, interval);
    this.timer.unref?.();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.inFlight) {
      try { await this.inFlight; } catch { /* silent-read-ok */ }
    }
  }
}
