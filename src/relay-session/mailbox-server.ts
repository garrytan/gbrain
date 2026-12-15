/**
 * HTTP & real-time SSE handler for GBrain Agent Relay v2 Peer Mailbox:
 *   - POST /relay/v2/mailbox/send
 *   - POST /relay/v2/mailbox/reply
 *   - POST /relay/v2/mailbox/poll
 *   - POST /relay/v2/mailbox/ack
 *   - GET  /relay/v2/mailbox/status
 *   - GET  /relay/v2/mailbox/events
 *
 * Strictly enforces disjoint role='peer', least-privilege mailbox:* scopes,
 * Ed25519/Bearer auth via auth.ts, atomic lease/ack, and instant <=2s grant/route
 * revocation across poll & SSE. Zero BrainEngine or src/relay/ coupling.
 */
import { RateLimiter } from '../mcp/rate-limit.ts';
import {
  RELAY_V2_DEFAULT_MAX_BODY_BYTES,
  RelayV2JsonPreScanError,
  authenticateRelayV2Request,
  preScanJsonBody,
} from './auth.ts';
import {
  RelayV2Error,
  defaultRelayV2RenderContext,
  renderRelayV2Error,
} from './errors.ts';
import { authorizeRelayV2Grant } from './grants.ts';
import {
  MailboxBadRequestError,
  MailboxExpiredError,
  MailboxNotFoundError,
  MailboxUnauthorizedError,
  ackMailboxMessage,
  formatMailboxMessageStatus,
  getMailboxHighestAckedSeq,
  getMailboxMessageStatus,
  getMailboxSummary,
  getMailboxThreadStatus,
  listActiveInboundRouteIds,
  peekMailboxPollState,
  pollMailboxMessages,
  readMailboxEventsForSse,
  sendMailboxMessage,
} from './mailbox-store.ts';
import type { RelayV2HttpServerRef } from './mcp-server.ts';
import { RELAY_V2_DEFAULT_DATA_VERSION_POLL_MS, type RelayV2PubSub } from './operations.ts';
import {
  DEFAULT_RELAY_V2_SSE_LIMITS,
  RELAY_V2_POLL_WAIT_CAP_MS,
  type RelayV2SseLimits,
  type RelayV2SseTracker,
} from './sse.ts';
import type { RelayV2Store } from './store.ts';
import {
  RELAY_V2_MAILBOX_DEFAULT_RETENTION_SECONDS,
  type RelayV2GrantRecord,
  type RelayV2ListenerRouteClass,
  type RelayV2MailboxContentMode,
  type RelayV2MailboxScope,
  type RelayV2TailnetIdentity,
} from './types.ts';

export const RELAY_V2_MAILBOX_PREFIX = '/relay/v2/mailbox/' as const;
const DEFAULT_POLL_LIMIT = 20;
const MAX_POLL_LIMIT = 100;
const DEFAULT_LEASE_MS = 30_000;
const MIN_LEASE_MS = 1_000;
const MAX_LEASE_MS = 300_000;

const JSON_HEADERS = {
  'content-type': 'application/json',
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
};

function jsonResp(status: number, body: unknown, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { ...JSON_HEADERS, ...extra } });
}

function isJsonContentType(ctHeader: string | null): boolean {
  if (!ctHeader) return false;
  return ctHeader.split(';')[0]!.trim().toLowerCase() === 'application/json';
}

function parseNonNegInt(raw: string | null): number | null {
  if (raw === null) return null;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const n = Number.parseInt(trimmed, 10);
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

function formatSseFrame(opts: { id?: number | string; event?: string; data: unknown }): string {
  let out = '';
  if (opts.id !== undefined) out += 'id: ' + String(opts.id) + '\n';
  if (opts.event !== undefined) out += 'event: ' + opts.event + '\n';
  const serialized = typeof opts.data === 'string' ? opts.data : JSON.stringify(opts.data);
  for (const line of serialized.split('\n')) {
    out += 'data: ' + line + '\n';
  }
  return out + '\n';
}

function isGrantActive(store: RelayV2Store, grantId: string, nowMs: number): boolean {
  const fresh = store.getGrantById(grantId);
  return Boolean(fresh && fresh.revoked_at === null && Date.parse(fresh.expires_at) > nowMs);
}

function parseJsonBody(rawBody: Buffer): { ok: true; value: Record<string, unknown> } | { ok: false; response: Response } {
  const text = rawBody.toString('utf8');
  if (text.trim().length === 0) return { ok: true, value: {} };
  try {
    preScanJsonBody(text);
    const parsed: unknown = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, response: jsonResp(400, { error: 'invalid_request', code: 'invalid_request' }) };
    }
    return { ok: true, value: parsed as Record<string, unknown> };
  } catch (err) {
    if (err instanceof RelayV2JsonPreScanError) {
      return { ok: false, response: jsonResp(400, { error: 'bad_request', code: 'bad_request', message: err.message }) };
    }
    return { ok: false, response: jsonResp(400, { error: 'bad_request', code: 'bad_request' }) };
  }
}

function mapMailboxErrorResponse(err: unknown): Response {
  if (err instanceof RelayV2Error) {
    return jsonResp(err.httpStatus, renderRelayV2Error(err, defaultRelayV2RenderContext('http')));
  }
  if (err instanceof MailboxUnauthorizedError) {
    return jsonResp(401, { error: 'unauthorized', code: 'unauthorized' });
  }
  if (err instanceof MailboxNotFoundError) {
    return jsonResp(404, { error: err.code, code: err.code });
  }
  if (err instanceof MailboxExpiredError) {
    return jsonResp(410, { error: err.code, code: err.code });
  }
  if (err instanceof MailboxBadRequestError) {
    return jsonResp(400, { error: err.code, code: err.code, message: err.message });
  }
  return jsonResp(500, { error: 'internal_error', code: 'internal_error' });
}

export interface RelayV2MailboxServerOptions {
  store: RelayV2Store;
  listenerRouteClass: RelayV2ListenerRouteClass;
  expectedAudience: () => string;
  pubsub: RelayV2PubSub;
  sseTracker: RelayV2SseTracker;
  sseLimits?: Partial<RelayV2SseLimits>;
  maxBodyBytes?: number;
  dataVersionPollMs?: number;
  requireE2ee?: boolean;
  defaultRetentionSeconds?: number;
  localInterfaceIps?: ReadonlySet<string>;
  resolveTailnetIdentity?: (
    peerIp: string,
    peerPort?: number,
  ) => Promise<RelayV2TailnetIdentity | null> | RelayV2TailnetIdentity | null;
  rateLimiter?: RateLimiter;
  failedAuthLimiter?: RateLimiter;
  now?: () => number;
}

export class RelayV2MailboxServer {
  private readonly opts: RelayV2MailboxServerOptions;
  private readonly now: () => number;
  private readonly mailboxRateLimiter: RateLimiter;
  private readonly stopping = new AbortController();

  constructor(opts: RelayV2MailboxServerOptions) {
    this.opts = opts;
    this.now = opts.now ?? Date.now;
    this.mailboxRateLimiter = opts.rateLimiter ?? new RateLimiter({ limit: 1_200, windowMs: 60_000, lruCap: 2048 }, this.now);
  }

  shutdown(): void {
    this.stopping.abort();
  }

  private async authenticatePeer(
    req: Request,
    scope: RelayV2MailboxScope,
    maxBodyBytes: number,
    peerIp: string | null,
    peerPort: number | undefined,
  ): Promise<{ ok: true; grant: RelayV2GrantRecord; rawBody: Buffer } | { ok: false; response: Response }> {
    const auth = await authenticateRelayV2Request({
      store: this.opts.store,
      request: req,
      listenerRouteClass: this.opts.listenerRouteClass,
      expectedAudience: this.opts.expectedAudience(),
      maxBodyBytes,
      peerIp: peerIp ?? undefined,
      peerPort,
      localInterfaceIps: this.opts.localInterfaceIps,
      resolveTailnetIdentity: this.opts.resolveTailnetIdentity,
      rateLimiter: this.mailboxRateLimiter,
      failedAuthLimiter: this.opts.failedAuthLimiter,
      requiredRole: 'peer',
      now: this.now,
    });
    if (!auth.ok) {
      const extra: Record<string, string> = {};
      if (auth.retryAfter !== undefined) extra['retry-after'] = String(auth.retryAfter);
      return { ok: false, response: jsonResp(auth.status, auth.body, extra) };
    }
    const authz = authorizeRelayV2Grant(auth.grant, { surface: 'mailbox', scope }, this.now());
    if (!authz.allowed) {
      return { ok: false, response: jsonResp(authz.status, { error: authz.reason, code: authz.reason }) };
    }
    return { ok: true, grant: auth.grant, rawBody: auth.rawBody };
  }

  async handle(
    req: Request,
    pathname: string,
    peerIp: string | null,
    peerPort: number | undefined,
    serverRef?: RelayV2HttpServerRef,
  ): Promise<Response> {
    switch (pathname) {
      case '/relay/v2/mailbox/send':
        return await this.handleSendOrReply('send', req, peerIp, peerPort);
      case '/relay/v2/mailbox/reply':
        return await this.handleSendOrReply('reply', req, peerIp, peerPort);
      case '/relay/v2/mailbox/poll':
        return await this.handlePoll(req, peerIp, peerPort, serverRef);
      case '/relay/v2/mailbox/ack':
        return await this.handleAck(req, peerIp, peerPort);
      case '/relay/v2/mailbox/status':
        return await this.handleStatus(req, peerIp, peerPort);
      case '/relay/v2/mailbox/events':
        return await this.handleEvents(req, peerIp, peerPort, serverRef);
      default:
        return jsonResp(404, { error: 'not_found', code: 'not_found' });
    }
  }

  private async handleSendOrReply(
    op: 'send' | 'reply',
    req: Request,
    peerIp: string | null,
    peerPort: number | undefined,
  ): Promise<Response> {
    if (req.method !== 'POST') {
      return jsonResp(405, { error: 'method_not_allowed', code: 'method_not_allowed' }, { allow: 'POST' });
    }
    if (!isJsonContentType(req.headers.get('content-type'))) {
      return jsonResp(415, { error: 'unsupported_media_type', code: 'unsupported_media_type' });
    }
    const scope: RelayV2MailboxScope = op === 'send' ? 'mailbox:send' : 'mailbox:reply';
    const maxBody = this.opts.maxBodyBytes ?? RELAY_V2_DEFAULT_MAX_BODY_BYTES;
    const auth = await this.authenticatePeer(req, scope, maxBody, peerIp, peerPort);
    if (!auth.ok) return auth.response;

    const parsed = parseJsonBody(auth.rawBody);
    if (!parsed.ok) return parsed.response;
    const b = parsed.value;

    const inReplyRaw = typeof b.in_reply_to === 'string' ? b.in_reply_to : undefined;
    const replyToAlias = typeof b.reply_to_message_id === 'string' ? b.reply_to_message_id : undefined;
    if (inReplyRaw !== undefined && replyToAlias !== undefined && inReplyRaw !== replyToAlias) {
      return jsonResp(400, {
        error: 'invalid_request',
        code: 'invalid_request',
        message: 'in_reply_to and reply_to_message_id must match when both are provided',
      });
    }
    const inReplyTo = inReplyRaw ?? replyToAlias ?? null;
    if (op === 'send' && inReplyTo !== null) {
      const replyAuthz = authorizeRelayV2Grant(auth.grant, { surface: 'mailbox', scope: 'mailbox:reply' }, this.now());
      if (!replyAuthz.allowed) {
        return jsonResp(replyAuthz.status, { error: replyAuthz.reason, code: replyAuthz.reason });
      }
    }

    try {
      const result = sendMailboxMessage(this.opts.store, {
        op,
        grant: auth.grant,
        to_principal_id: typeof b.to_principal_id === 'string' ? b.to_principal_id : undefined,
        idempotency_key: typeof b.idempotency_key === 'string' ? b.idempotency_key : '',
        thread_id: typeof b.thread_id === 'string' ? b.thread_id : undefined,
        message_id: typeof b.message_id === 'string' ? b.message_id : undefined,
        in_reply_to: inReplyTo,
        content_mode: b.content_mode as RelayV2MailboxContentMode,
        body: b.body,
        metadata: b.metadata,
        ttl_seconds: typeof b.ttl_seconds === 'number' ? b.ttl_seconds : undefined,
        serverRequireE2ee: this.opts.requireE2ee,
        defaultRetentionSeconds: this.opts.defaultRetentionSeconds ?? RELAY_V2_MAILBOX_DEFAULT_RETENTION_SECONDS,
        now: new Date(this.now()),
      });
      if (!result.deduplicated) {
        this.opts.pubsub.notifyMailboxPrincipal(result.message.to_principal_id);
      }
      const m = result.message;
      return jsonResp(result.deduplicated ? 200 : 201, {
        ok: true,
        deduplicated: result.deduplicated,
        message: {
          message_id: m.message_id,
          seq: m.seq,
          thread_id: m.thread_id,
          in_reply_to: m.in_reply_to,
          from_principal_id: m.from_principal_id,
          to_principal_id: m.to_principal_id,
          from_grant_id: m.from_grant_id,
          content_mode: m.content_mode,
          status: m.status,
          created_at: m.created_at,
          expires_at: m.expires_at,
        },
      });
    } catch (err) {
      return mapMailboxErrorResponse(err);
    }
  }

  private async handlePoll(
    req: Request,
    peerIp: string | null,
    peerPort: number | undefined,
    serverRef: RelayV2HttpServerRef | undefined,
  ): Promise<Response> {
    if (req.method !== 'POST') {
      return jsonResp(405, { error: 'method_not_allowed', code: 'method_not_allowed' }, { allow: 'POST' });
    }
    if (!isJsonContentType(req.headers.get('content-type'))) {
      return jsonResp(415, { error: 'unsupported_media_type', code: 'unsupported_media_type' });
    }
    const auth = await this.authenticatePeer(req, 'mailbox:poll', 16_384, peerIp, peerPort);
    if (!auth.ok) return auth.response;

    const parsed = parseJsonBody(auth.rawBody);
    if (!parsed.ok) return parsed.response;
    const b = parsed.value;

    const afterSeq = typeof b.after_seq === 'number' && Number.isSafeInteger(b.after_seq) && b.after_seq >= 0 ? b.after_seq : 0;
    const limit =
      typeof b.limit === 'number' && Number.isInteger(b.limit)
        ? Math.max(1, Math.min(b.limit, MAX_POLL_LIMIT))
        : DEFAULT_POLL_LIMIT;
    const leaseMs =
      typeof b.lease_ms === 'number' && Number.isInteger(b.lease_ms)
        ? Math.max(MIN_LEASE_MS, Math.min(b.lease_ms, MAX_LEASE_MS))
        : DEFAULT_LEASE_MS;
    const waitMs =
      typeof b.wait_ms === 'number' && Number.isInteger(b.wait_ms)
        ? Math.max(0, Math.min(b.wait_ms, RELAY_V2_POLL_WAIT_CAP_MS))
        : 0;
    const threadId = typeof b.thread_id === 'string' && b.thread_id.trim().length > 0 ? b.thread_id.trim() : undefined;
    const fromPrincipalId =
      typeof b.from_principal_id === 'string' && b.from_principal_id.trim().length > 0
        ? b.from_principal_id.trim()
        : undefined;

    if (waitMs > 0) serverRef?.timeout(req, 0);

    const deadlineMs = this.now() + waitMs;
    const dataVersionPollMs = Math.max(50, Math.min(this.opts.dataVersionPollMs ?? RELAY_V2_DEFAULT_DATA_VERSION_POLL_MS, 250));
    const combinedSignal = AbortSignal.any([req.signal, this.stopping.signal]);

    try {
      while (true) {
        const nowMs = this.now();
        const nowDate = new Date(nowMs);
        if (combinedSignal.aborted) {
          return jsonResp(200, {
            ok: true,
            server_time: nowDate.toISOString(),
            messages: [],
            next_after_seq: afterSeq,
            highest_acked_seq: getMailboxHighestAckedSeq(this.opts.store, auth.grant.principal_id, nowDate),
            has_more: false,
          });
        }
        if (!isGrantActive(this.opts.store, auth.grant.grant_id, nowMs)) {
          return jsonResp(401, { error: 'unauthorized', code: 'unauthorized' });
        }

        // Read-only pre-check avoids BEGIN IMMEDIATE write-lock churn on idle long-poll ticks.
        const peek = peekMailboxPollState(this.opts.store, {
          grant: auth.grant,
          after_seq: afterSeq,
          thread_id: threadId,
          from_principal_id: fromPrincipalId,
          now: nowDate,
        });
        let earliestLeaseExpiresMs = peek.earliest_lease_expires_ms;
        if (peek.has_claimable) {
          const pollRes = pollMailboxMessages(this.opts.store, {
            grant: auth.grant,
            after_seq: afterSeq,
            limit,
            lease_ms: leaseMs,
            thread_id: threadId,
            from_principal_id: fromPrincipalId,
            now: nowDate,
          });
          if (pollRes.messages.length > 0 || waitMs === 0 || nowMs >= deadlineMs || combinedSignal.aborted) {
            return jsonResp(200, {
              ok: true,
              server_time: nowDate.toISOString(),
              messages: pollRes.messages.map((m) => ({
                message_id: m.message_id,
                seq: m.seq,
                thread_id: m.thread_id,
                in_reply_to: m.in_reply_to,
                from_principal_id: m.from_principal_id,
                to_principal_id: m.to_principal_id,
                from_grant_id: m.from_grant_id,
                content_mode: m.content_mode,
                body: m.body,
                ...(m.metadata ? { metadata: m.metadata } : {}),
                status: m.status,
                lease_id: m.lease_id,
                lease_expires_at: m.lease_expires_at,
                delivery_count: m.delivery_count,
                created_at: m.created_at,
                expires_at: m.expires_at,
              })),
              next_after_seq: pollRes.next_after_seq,
              highest_acked_seq: pollRes.highest_acked_seq,
              has_more: pollRes.has_more,
            });
          }
          earliestLeaseExpiresMs = pollRes.earliest_lease_expires_ms;
        } else if (waitMs === 0 || nowMs >= deadlineMs || combinedSignal.aborted) {
          return jsonResp(200, {
            ok: true,
            server_time: nowDate.toISOString(),
            messages: [],
            next_after_seq: afterSeq,
            highest_acked_seq: peek.highest_acked_seq,
            has_more: false,
          });
        }

        const remaining = Math.max(10, deadlineMs - nowMs);
        let sleepMs = Math.min(remaining, dataVersionPollMs);
        if (earliestLeaseExpiresMs !== null) {
          const untilLease = Math.max(10, earliestLeaseExpiresMs - nowMs + 10);
          sleepMs = Math.min(sleepMs, untilLease);
        }
        await this.waitForMailboxSignal(auth.grant.principal_id, auth.grant.grant_id, sleepMs, combinedSignal);
      }
    } catch (err) {
      return mapMailboxErrorResponse(err);
    }
  }

  private waitForMailboxSignal(
    principalId: string,
    grantId: string,
    sleepMs: number,
    signal: AbortSignal,
  ): Promise<void> {
    if (signal.aborted) return Promise.resolve();
    return new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        unsubPrincipal();
        unsubGrant();
        signal.removeEventListener('abort', done);
        resolve();
      };
      const unsubPrincipal = this.opts.pubsub.subscribeMailboxPrincipal(principalId, done);
      const unsubGrant = this.opts.pubsub.subscribeGrant(grantId, done);
      signal.addEventListener('abort', done, { once: true });
      const timer = setTimeout(done, sleepMs);
    });
  }

  private async handleAck(
    req: Request,
    peerIp: string | null,
    peerPort: number | undefined,
  ): Promise<Response> {
    if (req.method !== 'POST') {
      return jsonResp(405, { error: 'method_not_allowed', code: 'method_not_allowed' }, { allow: 'POST' });
    }
    if (!isJsonContentType(req.headers.get('content-type'))) {
      return jsonResp(415, { error: 'unsupported_media_type', code: 'unsupported_media_type' });
    }
    const auth = await this.authenticatePeer(req, 'mailbox:ack', 16_384, peerIp, peerPort);
    if (!auth.ok) return auth.response;

    const parsed = parseJsonBody(auth.rawBody);
    if (!parsed.ok) return parsed.response;
    const b = parsed.value;

    try {
      const acked = ackMailboxMessage(this.opts.store, {
        grant: auth.grant,
        message_id: typeof b.message_id === 'string' ? b.message_id : '',
        lease_id: typeof b.lease_id === 'string' ? b.lease_id : '',
        now: new Date(this.now()),
      });
      if (!acked.already_acked) {
        this.opts.pubsub.notifyMailboxPrincipal(acked.from_principal_id);
      }
      return jsonResp(200, {
        ok: true,
        message_id: acked.message_id,
        thread_id: acked.thread_id,
        lease_id: acked.lease_id,
        status: acked.status,
        already_acked: acked.already_acked,
        acked_at: acked.acked_at,
      });
    } catch (err) {
      return mapMailboxErrorResponse(err);
    }
  }

  private async handleStatus(
    req: Request,
    peerIp: string | null,
    peerPort: number | undefined,
  ): Promise<Response> {
    if (req.method !== 'GET') {
      return jsonResp(405, { error: 'method_not_allowed', code: 'method_not_allowed' }, { allow: 'GET' });
    }
    const auth = await this.authenticatePeer(req, 'mailbox:status', 0, peerIp, peerPort);
    if (!auth.ok) return auth.response;

    const url = new URL(req.url);
    const messageId = url.searchParams.get('message_id');
    const threadId = url.searchParams.get('thread_id');
    if (messageId && threadId) {
      return jsonResp(400, { error: 'invalid_request', code: 'invalid_request', message: 'Provide message_id or thread_id, not both' });
    }

    try {
      if (messageId) {
        const message = getMailboxMessageStatus(this.opts.store, auth.grant.principal_id, messageId);
        return jsonResp(200, { ok: true, message });
      }
      if (threadId) {
        const limit = parseNonNegInt(url.searchParams.get('limit')) ?? 50;
        const threadStatus = getMailboxThreadStatus(this.opts.store, auth.grant.principal_id, threadId, limit);
        return jsonResp(200, { ok: true, ...threadStatus });
      }
      const summary = getMailboxSummary(this.opts.store, auth.grant.principal_id, new Date(this.now()));
      return jsonResp(200, { ok: true, ...summary });
    } catch (err) {
      return mapMailboxErrorResponse(err);
    }
  }

  private async handleEvents(
    req: Request,
    peerIp: string | null,
    peerPort: number | undefined,
    serverRef: RelayV2HttpServerRef | undefined,
  ): Promise<Response> {
    if (req.method !== 'GET') {
      return jsonResp(405, { error: 'method_not_allowed', code: 'method_not_allowed' }, { allow: 'GET' });
    }
    const auth = await this.authenticatePeer(req, 'mailbox:poll', 0, peerIp, peerPort);
    if (!auth.ok) return auth.response;

    const url = new URL(req.url);
    const lastEventIdHdr = req.headers.get('last-event-id');
    const lastEventIdSeq = parseNonNegInt(lastEventIdHdr);
    const queryAfterSeq = parseNonNegInt(url.searchParams.get('after_seq'));
    if (lastEventIdHdr !== null && lastEventIdSeq === null) {
      return jsonResp(400, { error: 'invalid_last_event_id', code: 'invalid_last_event_id' });
    }
    if (url.searchParams.has('after_seq') && queryAfterSeq === null) {
      return jsonResp(400, { error: 'invalid_after_seq', code: 'invalid_after_seq' });
    }
    const initialAfterSeq = lastEventIdSeq ?? queryAfterSeq ?? 0;
    const fromPrincipalFilter = url.searchParams.get('from_principal_id')?.trim() || undefined;
    const threadFilter = url.searchParams.get('thread_id')?.trim() || undefined;

    const initialRoutes = listActiveInboundRouteIds(this.opts.store, auth.grant.principal_id, fromPrincipalFilter);
    if (initialRoutes.length === 0) {
      return jsonResp(403, { error: 'relay_mailbox_route_forbidden', code: 'relay_mailbox_route_forbidden' });
    }
    const initialRouteMap = new Map<string, string>();
    for (const r of initialRoutes) initialRouteMap.set(r.route_id, r.from_principal_id);

    const limits: RelayV2SseLimits = {
      ...DEFAULT_RELAY_V2_SSE_LIMITS,
      ...(this.opts.sseLimits ?? {}),
      ...(this.opts.dataVersionPollMs !== undefined ? { dataVersionPollMs: this.opts.dataVersionPollMs } : {}),
    };

    const streamAbort = this.opts.sseTracker.acquire(auth.grant.grant_id, limits.maxSsePerGrant, limits.maxSseGlobal);
    if (!streamAbort) {
      return jsonResp(429, { error: 'sse_limit_exceeded', code: 'sse_limit_exceeded' }, { 'retry-after': '5' });
    }
    serverRef?.timeout(req, 0);

    const stream = this.createMailboxSseStream({
      req,
      grant: auth.grant,
      streamAbort,
      initialAfterSeq,
      initialRouteMap,
      fromPrincipalFilter,
      threadFilter,
      limits,
    });

    return new Response(stream, {
      status: 200,
      headers: {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-store, no-transform',
        'x-content-type-options': 'nosniff',
        connection: 'keep-alive',
      },
    });
  }

  private createMailboxSseStream(params: {
    req: Request;
    grant: RelayV2GrantRecord;
    streamAbort: AbortController;
    initialAfterSeq: number;
    initialRouteMap: Map<string, string>;
    fromPrincipalFilter?: string;
    threadFilter?: string;
    limits: RelayV2SseLimits;
  }): ReadableStream<Uint8Array> {
    const { req, grant, streamAbort, initialAfterSeq, initialRouteMap, fromPrincipalFilter, threadFilter, limits } = params;
    const encoder = new TextEncoder();
    const combinedSignal = AbortSignal.any([req.signal, streamAbort.signal, this.stopping.signal]);
    const store = this.opts.store;
    const pubsub = this.opts.pubsub;
    const tracker = this.opts.sseTracker;
    const nowFn = this.now;
    const mailboxPollMs = Math.max(25, Math.min(limits.dataVersionPollMs, 250));
    let pullWake: (() => void) | null = null;

    return new ReadableStream<Uint8Array>(
      {
        start(controller) {
          let closed = false;
          let cursorSeq = initialAfterSeq;
          let lastKeepaliveAt = nowFn();
          let backpressureSince: number | null = null;
          let wakeResolve: (() => void) | null = null;
          let unsubPrincipal = () => {};
          let unsubGrant = () => {};

          const triggerWake = () => {
            const r = wakeResolve;
            wakeResolve = null;
            r?.();
          };
          pullWake = triggerWake;

          const sleepOrWake = (ms: number): Promise<void> =>
            new Promise<void>((resolve) => {
              let settled = false;
              const done = () => {
                if (settled) return;
                settled = true;
                clearTimeout(t);
                if (wakeResolve === done) wakeResolve = null;
                resolve();
              };
              wakeResolve = done;
              const t = setTimeout(done, ms);
            });

          const closeClean = () => {
            if (closed) return;
            closed = true;
            pullWake = null;
            unsubPrincipal();
            unsubGrant();
            combinedSignal.removeEventListener('abort', onAbort);
            tracker.release(grant.grant_id, streamAbort);
            try { controller.close(); } catch { /* silent-read-ok */ }
          };

          const findRevokedInitialRoute = (): { route_id: string; from_principal_id: string } | null => {
            const currentRoutes = listActiveInboundRouteIds(store, grant.principal_id, fromPrincipalFilter);
            const currentSet = new Set(currentRoutes.map((r) => r.route_id));
            for (const [origRouteId, origFrom] of initialRouteMap.entries()) {
              if (!currentSet.has(origRouteId)) {
                return { route_id: origRouteId, from_principal_id: origFrom };
              }
            }
            return null;
          };

          const closeWithRevokedFrame = (data: Record<string, unknown>): void => {
            if (!closed) {
              const bytes = encoder.encode(formatSseFrame({ event: 'revoked', data }));
              const desired = controller.desiredSize;
              if (desired !== null && desired >= bytes.byteLength) {
                try { controller.enqueue(bytes); } catch { /* silent-read-ok: consumer disconnected */ }
              }
            }
            closeClean();
          };

          const checkRevocation = (nowTick: number): boolean => {
            if (!isGrantActive(store, grant.grant_id, nowTick)) {
              closeWithRevokedFrame({ reason: 'grant_revoked' });
              return true;
            }
            const revokedRoute = findRevokedInitialRoute();
            if (revokedRoute) {
              closeWithRevokedFrame({
                reason: 'route_revoked',
                route_id: revokedRoute.route_id,
                from_principal_id: revokedRoute.from_principal_id,
              });
              return true;
            }
            return false;
          };

          const waitForRoom = async (neededBytes: number): Promise<boolean> => {
            while (!closed && !combinedSignal.aborted) {
              if (checkRevocation(nowFn())) return false;
              const desired = controller.desiredSize;
              if (desired === null) return false;
              const bufferedBytes = Math.max(0, limits.maxBufferedBytes - desired);
              if (
                bufferedBytes + neededBytes <= limits.maxBufferedBytes ||
                (bufferedBytes === 0 && neededBytes <= limits.maxBufferedBytes)
              ) {
                backpressureSince = null;
                return true;
              }
              if (neededBytes > limits.maxBufferedBytes) {
                closeClean();
                return false;
              }
              const now = nowFn();
              if (backpressureSince === null) backpressureSince = now;
              const stalledFor = now - backpressureSince;
              if (stalledFor >= limits.stallTimeoutMs) {
                closeClean();
                return false;
              }
              await sleepOrWake(Math.max(10, Math.min(mailboxPollMs, limits.stallTimeoutMs - stalledFor)));
            }
            return false;
          };

          const enqueueFrame = async (chunk: string): Promise<boolean> => {
            if (closed) return false;
            const bytes = encoder.encode(chunk);
            if (!(await waitForRoom(bytes.byteLength))) return false;
            if (closed) return false;
            try {
              controller.enqueue(bytes);
              return true;
            } catch { // silent-read-ok: consumer disconnected
              closeClean();
              return false;
            }
          };

          const onAbort = () => {
            triggerWake();
            closeClean();
          };
          combinedSignal.addEventListener('abort', onAbort, { once: true });
          unsubPrincipal = pubsub.subscribeMailboxPrincipal(grant.principal_id, triggerWake);
          unsubGrant = pubsub.subscribeGrant(grant.grant_id, triggerWake);

          const pump = async () => {
            try {
              let sentInitialFlush = false;
              while (!closed && !combinedSignal.aborted) {
                const nowTick = nowFn();
                if (checkRevocation(nowTick)) return;

                if (!sentInitialFlush) {
                  sentInitialFlush = true;
                  if (!(await enqueueFrame(':connected\n\n'))) return;
                }

                const items = readMailboxEventsForSse(store, {
                  to_principal_id: grant.principal_id,
                  after_seq: cursorSeq,
                  from_principal_id: fromPrincipalFilter,
                  thread_id: threadFilter,
                  limit: 100,
                  now: new Date(nowTick),
                });
                for (const m of items) {
                  if (checkRevocation(nowFn())) return;
                  const frameData = {
                    ...formatMailboxMessageStatus(m),
                  };
                  if (!(await enqueueFrame(formatSseFrame({ id: m.seq, event: 'mailbox.message', data: frameData })))) {
                    return;
                  }
                  cursorSeq = m.seq;
                }
                if (items.length === 100) {
                  // Yield between backlog pages so Response returns and TCP backpressure can drain cleanly.
                  await new Promise<void>((resolve) => setTimeout(resolve, 0));
                  continue;
                }

                const afterEmit = nowFn();
                if (afterEmit - lastKeepaliveAt >= limits.keepaliveMs) {
                  if (!(await enqueueFrame(':heartbeat\n\n'))) return;
                  lastKeepaliveAt = afterEmit;
                }

                const waitStep = Math.max(
                  25,
                  Math.min(mailboxPollMs, Math.max(25, limits.keepaliveMs - (nowFn() - lastKeepaliveAt))),
                );
                await sleepOrWake(waitStep);
              }
            } catch { // silent-read-ok: terminate mailbox SSE cleanly on store close or transient read error
            } finally {
              closeClean();
            }
          };
          void pump();
        },
        pull() {
          pullWake?.();
        },
        cancel() {
          pullWake = null;
          streamAbort.abort();
          tracker.release(grant.grant_id, streamAbort);
        },
      },
      new ByteLengthQueuingStrategy({ highWaterMark: limits.maxBufferedBytes }),
    );
  }
}
