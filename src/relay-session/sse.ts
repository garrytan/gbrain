/**
 * Dedicated live-tail SSE + long-poll endpoint for GBrain Agent Relay v2:
 *   GET /relay/v2/sessions/:session_id/events
 *
 * Implements Section 4.3:
 *   - Mandatory Bearer gbrain_rs_ or Ed25519 auth (empty-body GET signs SHA-256 of "")
 *   - Enforces bound_session_id & principal ownership (indistinguishable 404)
 *   - Last-Event-ID takes precedence over ?after_seq=; every frame carries id: <seq>
 *   - Calls server.timeout(req, 0); enforces maxSsePerGrant (8) & maxSseGlobal (256)
 *   - Live revocation via pubsub + 2s PRAGMA data_version + 20s : keepalive -> event: revoked
 *   - Bounded backpressure disconnects stalled consumers (> 1 MiB or > 30s)
 *   - Outbound secret re-scan via relayV2Sanitize() on every emitted frame
 *   - Optional ?mode=poll long-poll JSON mode for environments without SSE
 */
import {
  buildSseCompactInterruptedFlushes,
  projectEventsForTail,
  sanitizeEventForWire,
  type RelayV2WireEvent,
} from './compact.ts';
import { authorizeRelayV2Grant } from './grants.ts';
import { RELAY_V2_DEFAULT_DATA_VERSION_POLL_MS, type RelayV2PubSub } from './operations.ts';
import { relayV2Sanitize } from './sanitize.ts';
import type { RelayV2Store } from './store.ts';
import { getPendingApprovalRecords, getSessionEffectiveStatus } from './store-ops.ts';
import type { RelayV2GrantRecord, RelayV2SessionRecord } from './types.ts';

export const RELAY_V2_DEFAULT_MAX_SSE_PER_GRANT = 8;
export const RELAY_V2_DEFAULT_MAX_SSE_GLOBAL = 256;
export const RELAY_V2_DEFAULT_SSE_KEEPALIVE_MS = 20_000;
export const RELAY_V2_DEFAULT_SSE_MAX_BUFFERED_BYTES = 1024 * 1024;
export const RELAY_V2_DEFAULT_SSE_STALL_TIMEOUT_MS = 30_000;
export const RELAY_V2_POLL_WAIT_CAP_MS = 25_000;

export interface RelayV2SseLimits {
  maxSsePerGrant: number;
  maxSseGlobal: number;
  keepaliveMs: number;
  dataVersionPollMs: number;
  maxBufferedBytes: number;
  stallTimeoutMs: number;
}

export const DEFAULT_RELAY_V2_SSE_LIMITS: Readonly<RelayV2SseLimits> = Object.freeze({
  maxSsePerGrant: RELAY_V2_DEFAULT_MAX_SSE_PER_GRANT,
  maxSseGlobal: RELAY_V2_DEFAULT_MAX_SSE_GLOBAL,
  keepaliveMs: RELAY_V2_DEFAULT_SSE_KEEPALIVE_MS,
  dataVersionPollMs: RELAY_V2_DEFAULT_DATA_VERSION_POLL_MS,
  maxBufferedBytes: RELAY_V2_DEFAULT_SSE_MAX_BUFFERED_BYTES,
  stallTimeoutMs: RELAY_V2_DEFAULT_SSE_STALL_TIMEOUT_MS,
});

export class RelayV2SseTracker {
  private readonly perGrant = new Map<string, number>();
  private total = 0;
  private readonly activeAbortControllers = new Set<AbortController>();

  acquire(grantId: string, maxPerGrant: number, maxGlobal: number): AbortController | null {
    const cur = this.perGrant.get(grantId) ?? 0;
    if (cur >= maxPerGrant || this.total >= maxGlobal) return null;
    this.perGrant.set(grantId, cur + 1);
    this.total += 1;
    const ac = new AbortController();
    this.activeAbortControllers.add(ac);
    return ac;
  }

  release(grantId: string, ac: AbortController): void {
    if (!this.activeAbortControllers.delete(ac)) return;
    this.total = Math.max(0, this.total - 1);
    const cur = (this.perGrant.get(grantId) ?? 1) - 1;
    if (cur <= 0) this.perGrant.delete(grantId);
    else this.perGrant.set(grantId, cur);
  }

  activeCountForGrant(grantId: string): number {
    return this.perGrant.get(grantId) ?? 0;
  }

  activeTotal(): number {
    return this.total;
  }

  shutdownAll(): void {
    for (const ac of [...this.activeAbortControllers]) {
      ac.abort();
    }
  }
}

const JSON_HEADERS = {
  'content-type': 'application/json',
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
};

function jsonResponse(status: number, body: unknown, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { ...JSON_HEADERS, ...extra } });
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

type ResolveSseSessionResult =
  | { ok: true; session: RelayV2SessionRecord }
  | { ok: false; status: 403 | 404; code: string };

function resolveAuthorizedSession(
  store: RelayV2Store,
  grant: RelayV2GrantRecord,
  sessionId: string,
  nowMs: number,
): ResolveSseSessionResult {
  if (grant.bound_session_id !== null && grant.bound_session_id !== sessionId) {
    return { ok: false, status: 404, code: 'session_not_found' };
  }
  const sess = store.getSession(sessionId);
  if (!sess) return { ok: false, status: 404, code: 'session_not_found' };
  const decision = authorizeRelayV2Grant(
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
  if (!decision.allowed) {
    return { ok: false, status: decision.status, code: decision.status === 404 ? 'session_not_found' : decision.reason };
  }
  return { ok: true, session: sess };
}

export interface HandleSessionEventsOpts {
  req: Request;
  sessionId: string;
  store: RelayV2Store;
  grant: RelayV2GrantRecord;
  pubsub?: RelayV2PubSub;
  tracker: RelayV2SseTracker;
  limits?: Partial<RelayV2SseLimits>;
  onDisableIdleTimeout?: () => void;
  now?: () => number;
}

export async function handleSessionEventsRequest(opts: HandleSessionEventsOpts): Promise<Response> {
  if (opts.grant.role === 'worker' || opts.grant.role === 'peer') {
    return jsonResponse(403, { error: 'forbidden', code: 'forbidden' });
  }
  const nowMs = (opts.now ?? Date.now)();
  const resolved = resolveAuthorizedSession(opts.store, opts.grant, opts.sessionId, nowMs);
  if (!resolved.ok) {
    return jsonResponse(resolved.status, { error: resolved.code, code: resolved.code });
  }

  const url = new URL(opts.req.url);
  const lastEventIdHeader = opts.req.headers.get('last-event-id');
  const lastEventIdSeq = parseNonNegInt(lastEventIdHeader);
  const queryAfterSeq = parseNonNegInt(url.searchParams.get('after_seq'));
  if (lastEventIdHeader !== null && lastEventIdSeq === null) {
    return jsonResponse(400, { error: 'invalid_last_event_id', code: 'invalid_last_event_id' });
  }
  if (url.searchParams.has('after_seq') && queryAfterSeq === null) {
    return jsonResponse(400, { error: 'invalid_after_seq', code: 'invalid_after_seq' });
  }
  // Section 3: Last-Event-ID takes strict precedence over ?after_seq=.
  const initialAfterSeq = lastEventIdSeq ?? queryAfterSeq ?? 0;
  const view: 'events' | 'compact' = url.searchParams.get('view') === 'compact' ? 'compact' : 'events';
  const from: 'latest' | 'min_retained' = url.searchParams.get('from') === 'min_retained' ? 'min_retained' : 'latest';
  const kindsParam = url.searchParams.get('kinds');
  const kinds = kindsParam ? kindsParam.split(',').map((s) => s.trim()).filter(Boolean) : undefined;
  const mode = url.searchParams.get('mode');
  const accept = (opts.req.headers.get('accept') ?? '').toLowerCase();
  const isPollMode = mode === 'poll' || (accept.includes('application/json') && !accept.includes('text/event-stream'));

  const limits: RelayV2SseLimits = { ...DEFAULT_RELAY_V2_SSE_LIMITS, ...(opts.limits ?? {}) };
  const nowFn = opts.now ?? Date.now;

  if (isPollMode) {
    return await handleLongPollEvents({
      ...opts,
      initialAfterSeq,
      view,
      from,
      kinds,
      waitMs: Math.min(parseNonNegInt(url.searchParams.get('wait_ms')) ?? 0, RELAY_V2_POLL_WAIT_CAP_MS),
      limit: Math.max(1, Math.min(parseNonNegInt(url.searchParams.get('limit')) ?? 200, 200)),
      limits,
      nowFn,
    });
  }

  const streamAbort = opts.tracker.acquire(opts.grant.grant_id, limits.maxSsePerGrant, limits.maxSseGlobal);
  if (!streamAbort) {
    return jsonResponse(429, { error: 'sse_limit_exceeded', code: 'sse_limit_exceeded' }, { 'retry-after': '5' });
  }

  opts.onDisableIdleTimeout?.();

  const stream = createSseEventStream({
    opts,
    streamAbort,
    initialAfterSeq,
    view,
    from,
    kindsFilter: kinds && kinds.length > 0 ? new Set(kinds) : null,
    limits,
    nowFn,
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

function createSseEventStream(params: {
  opts: HandleSessionEventsOpts;
  streamAbort: AbortController;
  initialAfterSeq: number;
  view: 'events' | 'compact';
  from: 'latest' | 'min_retained';
  kindsFilter: Set<string> | null;
  limits: RelayV2SseLimits;
  nowFn: () => number;
}): ReadableStream<Uint8Array> {
  const { opts, streamAbort, initialAfterSeq, view, from, kindsFilter, limits, nowFn } = params;
  const encoder = new TextEncoder();
  const combinedSignal = AbortSignal.any([opts.req.signal, streamAbort.signal]);
  let pullWake: (() => void) | null = null;
  return new ReadableStream<Uint8Array>(
    {
      start(controller) {
        let closed = false;
        let cursorSeq = initialAfterSeq;
        let lastDataVersion = opts.store.getDataVersion();
        let lastKeepaliveAt = nowFn();
        let backpressureSince: number | null = null;
        const openCompactItems = new Set<string>();
        let unsubSess = () => {};
        let unsubGrant = () => {};
        let wakeResolve: (() => void) | null = null;

        const triggerWake = () => {
          const r = wakeResolve;
          wakeResolve = null;
          r?.();
        };
        pullWake = () => {
          backpressureSince = null;
          triggerWake();
        };

        const closeClean = () => {
          if (closed) return;
          closed = true;
          pullWake = null;
          unsubSess();
          unsubGrant();
          combinedSignal.removeEventListener('abort', onAbort);
          opts.tracker.release(opts.grant.grant_id, streamAbort);
          try {
            controller.close();
          } catch { // silent-read-ok: stream already closed by consumer
          }
        };

        const waitForRoom = async (neededBytes: number): Promise<boolean> => {
          while (!closed && !combinedSignal.aborted) {
            const desired = controller.desiredSize;
            if (desired === null) return false;
            const bufferedBytes = Math.max(0, limits.maxBufferedBytes - desired);
            if (bufferedBytes + neededBytes <= limits.maxBufferedBytes || (bufferedBytes === 0 && neededBytes <= limits.maxBufferedBytes)) {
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
            const remainingStall = Math.max(10, Math.min(250, limits.stallTimeoutMs - stalledFor));
            await new Promise<void>((resolve) => {
              let settled = false;
              const done = () => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                if (wakeResolve === done) wakeResolve = null;
                resolve();
              };
              wakeResolve = done;
              const timer = setTimeout(done, remainingStall);
            });
            if (!isGrantActive(opts.store, opts.grant.grant_id, nowFn())) {
              closeClean();
              return false;
            }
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
          } catch { // silent-read-ok: consumer disconnected while enqueuing frame
            closeClean();
            return false;
          }
        };

        const onAbort = () => {
          triggerWake();
          closeClean();
        };
        combinedSignal.addEventListener('abort', onAbort, { once: true });
        if (opts.pubsub) {
          unsubSess = opts.pubsub.subscribeSession(opts.sessionId, triggerWake);
          unsubGrant = opts.pubsub.subscribeGrant(opts.grant.grant_id, triggerWake);
        }

        const emitWireEvent = (ev: RelayV2WireEvent): Promise<boolean> => {
          return enqueueFrame(formatSseFrame({ id: ev.seq, event: ev.kind, data: ev }));
        };

        const pump = async () => {
          try {
            let firstRead = true;
            while (!closed && !combinedSignal.aborted) {
              const nowTick = nowFn();
              if (!isGrantActive(opts.store, opts.grant.grant_id, nowTick)) {
                await enqueueFrame(formatSseFrame({ event: 'revoked', data: { reason: 'grant_revoked' } }));
                closeClean();
                return;
              }

              const authSess = resolveAuthorizedSession(opts.store, opts.grant, opts.sessionId, nowTick);
              if (!authSess.ok) {
                closeClean();
                return;
              }
              const currentSess = authSess.session;

              const sanitizeOpts = opts.store.getSanitizeOptsForSession(currentSess.session_id);
              const page = opts.store.readSessionEvents(currentSess.session_id, {
                afterSeq: cursorSeq,
                limit: 200,
                from: firstRead ? from : 'min_retained',
              });
              firstRead = false;

              if (page.truncated && page.snapshot) {
                const snapSan = relayV2Sanitize(page.snapshot, sanitizeOpts);
                const safeSnap = snapSan.ok ? snapSan.value : { as_of_seq: page.snapshot_seq, redacted: true };
                if (!(await enqueueFrame(formatSseFrame({ id: page.snapshot_seq, event: 'snapshot', data: { snapshot_seq: page.snapshot_seq, snapshot: safeSnap, min_retained_seq: page.min_retained_seq } })))) {
                  return;
                }
                cursorSeq = Math.max(cursorSeq, page.next_after_seq);
              }

              for (const rawEv of page.events) {
                if (view === 'compact') {
                  if (rawEv.kind === 'message.delta') {
                    if (rawEv.item_id) openCompactItems.add(rawEv.item_id);
                    cursorSeq = rawEv.seq;
                    continue;
                  }
                  if (rawEv.kind === 'message.complete' && rawEv.item_id) {
                    openCompactItems.delete(rawEv.item_id);
                  }
                  const isTerminalTurnEvent =
                    rawEv.kind === 'error' ||
                    (rawEv.kind === 'session.state' &&
                      rawEv.payload_json !== null &&
                      (rawEv.payload_json.includes('"interrupted":true') ||
                        rawEv.payload_json.includes('"cancelled"') ||
                        rawEv.payload_json.includes('"failed"')));
                  if (isTerminalTurnEvent && openCompactItems.size > 0) {
                    const flushes = buildSseCompactInterruptedFlushes(
                      opts.store,
                      currentSess,
                      openCompactItems,
                      rawEv.seq,
                      sanitizeOpts,
                    );
                    for (const flushEv of flushes) {
                      if (!kindsFilter || kindsFilter.has('message.in_progress') || kindsFilter.has('message.complete')) {
                        if (!(await emitWireEvent(flushEv))) return;
                      }
                    }
                    openCompactItems.clear();
                  }
                }
                cursorSeq = rawEv.seq;
                if (kindsFilter && !kindsFilter.has(rawEv.kind)) continue;
                if (!(await emitWireEvent(sanitizeEventForWire(rawEv, sanitizeOpts)))) return;
              }

              if (page.events.length >= 200) {
                // Yield between backlog pages so the event loop stays responsive and backpressure can drain.
                await new Promise<void>((resolve) => setTimeout(resolve, 0));
                continue;
              }

              const now = nowFn();
              if (now - lastKeepaliveAt >= limits.keepaliveMs) {
                if (!isGrantActive(opts.store, opts.grant.grant_id, now)) {
                  await enqueueFrame(formatSseFrame({ event: 'revoked', data: { reason: 'grant_revoked' } }));
                  closeClean();
                  return;
                }
                if (!(await enqueueFrame(': keepalive\n\n'))) return;
                lastKeepaliveAt = now;
              }

              const nextKeepaliveIn = Math.max(50, limits.keepaliveMs - (nowFn() - lastKeepaliveAt));
              const sleepMs = Math.min(limits.dataVersionPollMs, nextKeepaliveIn);
              await new Promise<void>((resolve) => {
                let settled = false;
                const done = () => {
                  if (settled) return;
                  settled = true;
                  clearTimeout(timer);
                  if (wakeResolve === done) wakeResolve = null;
                  resolve();
                };
                wakeResolve = done;
                const timer = setTimeout(done, sleepMs);
              });

              const dv = opts.store.getDataVersion();
              if (dv !== lastDataVersion) lastDataVersion = dv;
            }
          } catch { // silent-read-ok: terminate SSE cleanly on store close or disconnect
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
        opts.tracker.release(opts.grant.grant_id, streamAbort);
      },
    },
    new ByteLengthQueuingStrategy({ highWaterMark: limits.maxBufferedBytes }),
  );
}

async function handleLongPollEvents(opts: HandleSessionEventsOpts & {
  initialAfterSeq: number;
  view: 'events' | 'compact';
  from: 'latest' | 'min_retained';
  kinds?: string[];
  waitMs: number;
  limit: number;
  limits: RelayV2SseLimits;
  nowFn: () => number;
}): Promise<Response> {
  const readPage = () => {
    const nowMs = opts.nowFn();
    const nowIso = new Date(nowMs).toISOString();
    const authSess = resolveAuthorizedSession(opts.store, opts.grant, opts.sessionId, nowMs);
    if (!authSess.ok) return authSess;
    const sess = authSess.session;
    const raw = opts.store.readSessionEvents(sess.session_id, {
      afterSeq: opts.initialAfterSeq,
      limit: opts.limit,
      from: opts.from,
    });
    const events = projectEventsForTail(opts.store, sess, raw.events, {
      view: opts.view,
      kinds: opts.kinds,
      upToSeq: raw.next_after_seq,
      snapshot: raw.snapshot,
    });
    return {
      ok: true as const,
      sess,
      raw,
      events,
      hasMore: raw.next_after_seq < raw.last_seq,
      effective_status: getSessionEffectiveStatus(opts.store, sess, nowIso),
      pending_approvals: getPendingApprovalRecords(opts.store, sess.session_id, nowIso),
    };
  };

  let page = readPage();
  if (!page.ok) return jsonResponse(page.status, { error: page.code, code: page.code });

  if (opts.waitMs > 0 && page.events.length === 0 && !page.raw.truncated && !page.hasMore) {
    const deadline = opts.nowFn() + opts.waitMs;
    let lastDv = opts.store.getDataVersion();
    while (opts.nowFn() < deadline && !opts.req.signal.aborted) {
      if (!isGrantActive(opts.store, opts.grant.grant_id, opts.nowFn())) {
        return jsonResponse(401, { error: 'unauthorized', code: 'unauthorized' });
      }
      const slice = Math.max(1, Math.min(opts.limits.dataVersionPollMs, deadline - opts.nowFn()));
      await new Promise<void>((resolve) => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          unsubSess();
          unsubGrant();
          opts.req.signal.removeEventListener('abort', finish);
          resolve();
        };
        const timer = setTimeout(finish, slice);
        const unsubSess = opts.pubsub ? opts.pubsub.subscribeSession(opts.sessionId, finish) : () => {};
        const unsubGrant = opts.pubsub ? opts.pubsub.subscribeGrant(opts.grant.grant_id, finish) : () => {};
        opts.req.signal.addEventListener('abort', finish, { once: true });
      });
      if (!isGrantActive(opts.store, opts.grant.grant_id, opts.nowFn())) {
        return jsonResponse(401, { error: 'unauthorized', code: 'unauthorized' });
      }
      const dv = opts.store.getDataVersion();
      if (dv !== lastDv || opts.pubsub) {
        lastDv = dv;
        page = readPage();
        if (!page.ok) return jsonResponse(page.status, { error: page.code, code: page.code });
        if (page.events.length > 0 || page.raw.truncated || page.hasMore) break;
      }
    }
  }

  const sanitizeOpts = opts.store.getSanitizeOptsForSession(page.sess.session_id);
  let safeSnapshot: unknown = undefined;
  if (page.raw.truncated && page.raw.snapshot) {
    const snapSan = relayV2Sanitize(page.raw.snapshot, sanitizeOpts);
    safeSnapshot = snapSan.ok ? snapSan.value : { as_of_seq: page.raw.snapshot_seq, redacted: true };
  }
  // Events are already individually sanitized by projectEventsForTail; sanitize metadata separately so 200-event pages never trip MAX_WALK_NODES.
  const metaBody = {
    session_id: page.sess.session_id,
    effective_status: page.effective_status,
    lease_epoch: page.sess.lease_epoch,
    next_after_seq: page.raw.next_after_seq,
    ...(page.raw.truncated ? { snapshot_seq: page.raw.snapshot_seq, snapshot: safeSnapshot } : {}),
    min_retained_seq: page.raw.min_retained_seq,
    truncated: page.raw.truncated,
    has_more: page.hasMore,
  };
  const san = relayV2Sanitize(metaBody, sanitizeOpts);
  if (!san.ok) {
    return jsonResponse(422, { error: 'relay_secret_blocked', code: 'relay_secret_blocked' });
  }
  return jsonResponse(200, { ...(san.value as Record<string, unknown>), events: page.events });
}
