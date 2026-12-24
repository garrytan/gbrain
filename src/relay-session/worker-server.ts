/**
 * Core Worker Wire RPC HTTP/UDS handler implementing all 8 /relay/v2/worker/*
 * endpoints for GBrain Agent Relay v2 (Section 5.4).
 *
 * Delegates all 4 explicit route-specific transactional fences (A/B/C/D) and
 * ACK transitions to ./worker-fences.ts and non-persistent artifact quarantine
 * to ./quarantine.ts. Strictly engine-free; zero src/relay/** or external deps.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { RateLimiter } from '../mcp/rate-limit.ts';
import { safeHexEqual } from '../core/timing-safe.ts';
import {
  RelayV2JsonPreScanError,
  authenticateRelayV2Request,
  evictDeferredNonces,
  preScanJsonBody,
} from './auth.ts';
import {
  RelayV2Error,
  defaultRelayV2RenderContext,
  relaySecretBlockedError,
  renderRelayV2Error,
} from './errors.ts';
import type { RelayV2HttpServerRef } from './mcp-server.ts';
import { RELAY_V2_DEFAULT_DATA_VERSION_POLL_MS, type RelayV2PubSub } from './operations.ts';
import {
  RelayV2ArtifactQuarantine,
  checkSteerTaintFloor,
  verifyAndSanitizeWorkerEventBatch,
} from './quarantine.ts';
import { relayV2Sanitize } from './sanitize.ts';
import type { RelayV2Store } from './store.ts';
import {
  createSessionApproval,
  getActiveHandoffForSession,
  getPendingApprovalRecords,
  mapCommandRow,
  mapHandoffRow,
  mintBoundSessionObserverGrant,
  readVerifiedArtifactPartFromStore,
} from './store-ops.ts';
import { parseStrictIsoMs, sha256Hex } from './store-rows.ts';
import {
  RELAY_V2_NONCE_FUTURE_PAD_SEC,
  RELAY_V2_NONCE_MIN_RETENTION_SEC,
  RELAY_V2_TERMINAL_SESSION_STATUSES,
  type RelayV2ApprovalActionKind,
  type RelayV2ArtifactKind,
  type RelayV2GrantRecord,
  type RelayV2IsolationLevel,
  type RelayV2ListenerRouteClass,
  type RelayV2SessionStatus,
  type RelayV2TailnetIdentity,
  type RelayV2TargetKind,
  type RelayV2TargetTransport,
  type RelayV2WorkerTrustTier,
} from './types.ts';
import {
  FENCE_B_ACK_KINDS,
  FENCE_C_ACK_KINDS,
  FENCE_D_ACK_KINDS,
  RELAY_V2_COMMAND_ATTEMPT_TTL_MS,
  RELAY_V2_WORKER_LEASE_TTL_MS,
  applyFenceBAckInTx,
  applyFenceCAckInTx,
  applyFenceDAckInTx,
  commandPriorityRank,
  driverSupportsMidTurnOrQueue,
  driverSupportsQueuedPrompt,
  isAllowedWorkerStateTransition,
  verifyFenceAInTx,
  verifyFenceAWithIncarnationInTx,
  verifyFenceBInTx,
  renewFenceCHeartbeatInTx,
  verifyFenceCInTx,
  verifyFenceDInTx,
  type FenceResult,
} from './worker-fences.ts';

export { RELAY_V2_COMMAND_ATTEMPT_TTL_MS, RELAY_V2_WORKER_LEASE_TTL_MS } from './worker-fences.ts';
export const RELAY_V2_WORKER_PREFIX = '/relay/v2/worker/' as const;
export const RELAY_V2_WORKER_MAX_BODY_BYTES = 1024 * 1024;
export const RELAY_V2_WORKER_PULL_MAX_WAIT_MS = 20_000;

const ROUTE_BODY_CAPS: Readonly<Record<string, number>> = {
  '/relay/v2/worker/register': 128 * 1024,
  '/relay/v2/worker/heartbeat': 64 * 1024,
  '/relay/v2/worker/pull': 16 * 1024,
  '/relay/v2/worker/events': 1024 * 1024,
  '/relay/v2/worker/ack': 64 * 1024,
  '/relay/v2/worker/approvals': 64 * 1024,
  '/relay/v2/worker/artifacts': 1024 * 1024,
  '/relay/v2/worker/artifacts/read': 16 * 1024,
};

const BASE_HEADERS = {
  'content-type': 'application/json',
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
};

function jsonResp(status: number, body: unknown, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { ...BASE_HEADERS, ...extra } });
}

function isJsonContentType(ctHeader: string | null): boolean {
  if (!ctHeader) return false;
  return ctHeader.split(';')[0]!.trim().toLowerCase() === 'application/json';
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return Boolean(v && typeof v === 'object' && !Array.isArray(v));
}

function asNonEmptyString(v: unknown, maxLen = 256): string | null {
  if (typeof v !== 'string') return null;
  const t = v.trim();
  return t.length > 0 && t.length <= maxLen ? t : null;
}

function asPositiveInt(v: unknown): number | null {
  return typeof v === 'number' && Number.isInteger(v) && v >= 1 ? v : null;
}

export interface RelayV2WorkerServerOptions {
  store: RelayV2Store;
  listenerRouteClass: RelayV2ListenerRouteClass;
  expectedAudience: () => string;
  pubsub: RelayV2PubSub;
  quarantine?: RelayV2ArtifactQuarantine;
  ephemeralInjectedTokens?: Map<string, string>;
  dataVersionPollMs?: number;
  localInterfaceIps?: ReadonlySet<string>;
  resolveTailnetIdentity?: (
    peerIp: string,
    peerPort?: number,
  ) => Promise<RelayV2TailnetIdentity | null> | RelayV2TailnetIdentity | null;
  rateLimiter?: RateLimiter;
  failedAuthLimiter?: RateLimiter;
  now?: () => number;
}

export class RelayV2WorkerServer {
  readonly quarantine: RelayV2ArtifactQuarantine;
  readonly ephemeralInjectedTokens: Map<string, string>;
  private readonly opts: RelayV2WorkerServerOptions;
  private readonly now: () => number;
  private readonly workerRateLimiter: RateLimiter;
  private readonly heartbeatRateLimiter: RateLimiter;
  private readonly stopping = new AbortController();

  constructor(opts: RelayV2WorkerServerOptions) {
    this.opts = opts;
    this.now = opts.now ?? Date.now;
    this.quarantine = opts.quarantine ?? new RelayV2ArtifactQuarantine();
    this.ephemeralInjectedTokens = opts.ephemeralInjectedTokens ?? new Map<string, string>();
    // Separate heartbeat and data limiters so bursty /events behind a proxy never starve heartbeats past 20s self-fence.
    this.workerRateLimiter = new RateLimiter({ limit: 2_400, windowMs: 60_000, lruCap: 2048 }, this.now);
    this.heartbeatRateLimiter = new RateLimiter({ limit: 1_200, windowMs: 60_000, lruCap: 2048 }, this.now);
  }

  shutdown(): void {
    this.stopping.abort();
  }

  async handle(
    req: Request,
    pathname: string,
    peerIp: string | null,
    peerPort: number | undefined,
    serverRef?: RelayV2HttpServerRef,
  ): Promise<Response> {
    const bodyCap = ROUTE_BODY_CAPS[pathname];
    if (bodyCap === undefined) {
      return jsonResp(404, { error: 'not_found', code: 'not_found' });
    }
    if (req.method !== 'POST') {
      return jsonResp(405, { error: 'method_not_allowed', code: 'method_not_allowed' }, { allow: 'POST' });
    }
    if (!isJsonContentType(req.headers.get('content-type'))) {
      return jsonResp(415, { error: 'unsupported_media_type', code: 'unsupported_media_type' });
    }

    const isArtifactUpload = pathname === '/relay/v2/worker/artifacts';
    const auth = await authenticateRelayV2Request({
      store: this.opts.store,
      request: req,
      listenerRouteClass: this.opts.listenerRouteClass,
      expectedAudience: this.opts.expectedAudience(),
      maxBodyBytes: bodyCap,
      peerIp: peerIp ?? undefined,
      peerPort,
      localInterfaceIps: this.opts.localInterfaceIps,
      resolveTailnetIdentity: this.opts.resolveTailnetIdentity,
      rateLimiter: pathname === '/relay/v2/worker/heartbeat' ? this.heartbeatRateLimiter : this.workerRateLimiter,
      failedAuthLimiter: this.opts.failedAuthLimiter,
      skipLastUsedWrite: isArtifactUpload,
      requiredRole: 'worker',
      now: this.now,
    });
    if (!auth.ok) {
      const extra: Record<string, string> = {};
      if (auth.retryAfter !== undefined) extra['retry-after'] = String(auth.retryAfter);
      return jsonResp(auth.status, auth.body, extra);
    }
    if (auth.grant.role !== 'worker') {
      return jsonResp(403, { error: 'worker_role_required', code: 'worker_role_required' });
    }

    let body: Record<string, unknown>;
    try {
      const rawText = auth.rawBody.toString('utf8');
      preScanJsonBody(rawText, { maxDepth: 32, maxKeys: 8192 });
      const parsed = JSON.parse(rawText);
      if (!isPlainObject(parsed)) {
        return jsonResp(400, { error: 'invalid_body', code: 'invalid_body' });
      }
      body = parsed;
    } catch (err) {
      if (err instanceof RelayV2JsonPreScanError) {
        return jsonResp(400, { error: 'invalid_json', code: 'invalid_json', message: err.message });
      }
      return jsonResp(400, { error: 'invalid_json', code: 'invalid_json' });
    }

    switch (pathname) {
      case '/relay/v2/worker/register':
        return this.handleRegister(auth.grant, body);
      case '/relay/v2/worker/heartbeat':
        return this.handleHeartbeat(auth.grant, body);
      case '/relay/v2/worker/pull':
        return await this.handlePull(req, auth.grant, body, serverRef);
      case '/relay/v2/worker/events':
        return this.handleEvents(auth.grant, body);
      case '/relay/v2/worker/ack':
        return this.handleAck(auth.grant, body);
      case '/relay/v2/worker/approvals':
        return this.handleApprovals(auth.grant, body);
      case '/relay/v2/worker/artifacts':
        return this.handleArtifacts(auth.grant, body, auth.deferredNonce);
      case '/relay/v2/worker/artifacts/read':
        return this.handleArtifactsRead(auth.grant, body);
      default:
        return jsonResp(404, { error: 'not_found', code: 'not_found' });
    }
  }

  private handleRegister(grant: RelayV2GrantRecord, body: Record<string, unknown>): Response {
    const targetId = asNonEmptyString(body.target_id, 128);
    const workerIncarnationId = asNonEmptyString(body.worker_incarnation_id, 128);
    const label = asNonEmptyString(body.label, 256) ?? targetId;
    const kind = body.kind as RelayV2TargetKind | undefined;
    const isolation = body.isolation_level as RelayV2IsolationLevel | undefined;
    const trustTier = body.trust_tier as RelayV2WorkerTrustTier | undefined;
    const transport = body.transport as RelayV2TargetTransport | undefined;
    const canEnforce = body.can_enforce_approvals === true;
    const roots = Array.isArray(body.allowed_workspace_roots)
      ? body.allowed_workspace_roots.filter((r): r is string => typeof r === 'string')
      : [];
    const drivers = Array.isArray(body.drivers) ? body.drivers : [];
    const harnesses = Array.isArray(body.harnesses)
      ? body.harnesses.filter((h): h is string => typeof h === 'string')
      : [];
    const meta = isPlainObject(body.meta) ? body.meta : {};

    if (!targetId || !workerIncarnationId || !label) {
      return jsonResp(400, { error: 'invalid_params', code: 'invalid_params', message: 'target_id and worker_incarnation_id are required' });
    }
    const validKinds = new Set(['local_host', 'remote_sandbox', 'herdr', 'openclaw', 'orchestrator']);
    const validIso = new Set(['os_isolated', 'same_uid_advisory']);
    const validTrust = new Set(['owner_only', 'standard', 'sandboxed']);
    const validTransport = new Set(['uds', 'worker_pull']);
    if (!kind || !validKinds.has(kind) || !isolation || !validIso.has(isolation) || !trustTier || !validTrust.has(trustTier) || !transport || !validTransport.has(transport)) {
      return jsonResp(400, { error: 'invalid_params', code: 'invalid_params', message: 'Invalid kind, isolation_level, trust_tier, or transport' });
    }

    const nowMs = this.now();
    const nowDate = new Date(nowMs);
    const nowIso = nowDate.toISOString();
    const store = this.opts.store;

    try {
      const txOut = store.runInImmediateTx(() => {
        const fenceA = verifyFenceAInTx(store, grant.grant_id, targetId, nowMs);
        if (!fenceA.ok) return fenceA;

        const existing = store.getTarget(targetId);
        if (existing && existing.grant_id !== grant.grant_id) {
          const oldGrant = store.getGrantById(existing.grant_id);
          const oldStillActive =
            oldGrant !== null &&
            oldGrant.revoked_at === null &&
            Date.parse(oldGrant.expires_at) > nowMs;
          if (oldStillActive) {
            return {
              ok: false as const,
              status: 409 as const,
              code: 'target_grant_conflict',
              message: 'Target is currently owned by another active worker grant',
            };
          }
        }

        const effectiveIsolation: RelayV2IsolationLevel =
          fenceA.grant.max_isolation_level === 'same_uid_advisory' || isolation === 'same_uid_advisory'
            ? 'same_uid_advisory'
            : 'os_isolated';
        const effectiveCanEnforce = effectiveIsolation === 'os_isolated' && canEnforce;
        // Pin trust_tier and clamp harnesses/drivers to the operator's worker grant so an owner_only target can never self-downgrade to accept tainted workloads.
        const effectiveTrustTier: RelayV2WorkerTrustTier = fenceA.grant.worker_trust_tier ?? trustTier;
        const allowedH = fenceA.grant.allowed_harnesses;
        const harnessUnrestricted = allowedH.includes('*');
        let effectiveDrivers = harnessUnrestricted
          ? drivers
          : drivers.filter((d) => Boolean(d && typeof d === 'object' && typeof (d as { harness_id?: unknown }).harness_id === 'string' && allowedH.includes((d as { harness_id: string }).harness_id)));
        let effectiveHarnesses = harnessUnrestricted ? harnesses : harnesses.filter((h) => allowedH.includes(h));
        if (fenceA.grant.worker_allowed_drivers !== null) {
          const allowedD = new Set(fenceA.grant.worker_allowed_drivers);
          const filtered = effectiveDrivers.filter((d) => {
            const obj = d && typeof d === 'object' ? (d as { driver_id?: unknown; id?: unknown }) : null;
            const id = typeof d === 'string' ? d : typeof obj?.driver_id === 'string' ? obj.driver_id : typeof obj?.id === 'string' ? obj.id : null;
            return id !== null && allowedD.has(id);
          });
          if (effectiveDrivers.length > 0 && filtered.length === 0) {
            return { ok: false as const, status: 403 as const, code: 'worker_driver_not_allowed', message: 'None of the advertised drivers are permitted by grant worker_allowed_drivers' };
          }
          effectiveDrivers = filtered;
          const descH = [...new Set(effectiveDrivers.map((d) => (d && typeof d === 'object' && typeof (d as { harness_id?: unknown }).harness_id === 'string' ? (d as { harness_id: string }).harness_id : null)).filter((h): h is string => h !== null))];
          if (descH.length > 0) effectiveHarnesses = harnessUnrestricted ? descH : descH.filter((h) => allowedH.includes(h));
        }
        if (roots.length > 64 || roots.some((r) => r.length === 0 || r.length > 1024)) {
          return { ok: false as const, status: 400 as const, code: 'invalid_workspace_roots', message: 'allowed_workspace_roots must have <= 64 non-empty entries each <= 1024 chars' };
        }
        const regSan = relayV2Sanitize({ worker_incarnation_id: workerIncarnationId, roots });
        if (!regSan.ok || String((regSan.value as { worker_incarnation_id?: unknown }).worker_incarnation_id) !== workerIncarnationId) {
          return { ok: false as const, status: 422 as const, code: 'secret_blocked', message: 'Worker registration metadata blocked by secret sanitizer' };
        }
        const cleanRoots = (regSan.value as { roots: string[] }).roots;

        const target = store.upsertTarget({
          target_id: targetId, grant_id: grant.grant_id, label, kind,
          isolation_level: effectiveIsolation, trust_tier: effectiveTrustTier,
          can_enforce_approvals: effectiveCanEnforce, allowed_workspace_roots: cleanRoots,
          worker_incarnation_id: workerIncarnationId, drivers: effectiveDrivers, harnesses: effectiveHarnesses,
          transport, status: 'online', last_seen_at: nowIso, now: nowDate, meta,
        });

        const reconciledSessionIds: string[] = [];
        if (existing && existing.worker_incarnation_id !== workerIncarnationId) {
          store
            .prepareStatement(
              `UPDATE relay_v2_approvals
               SET status = CASE WHEN status = 'pending' THEN 'cancelled' ELSE status END,
                   delivery_status = 'invalidated',
                   resolved_at = CASE WHEN status = 'pending' THEN ? ELSE resolved_at END
               WHERE (status = 'pending' OR delivery_status = 'queued')
                 AND worker_incarnation_id != ?
                 AND session_id IN (SELECT session_id FROM relay_v2_sessions WHERE lease_owner_target_id = ?)`,
            )
            .run(nowIso, workerIncarnationId, targetId);

          const leasedStarts = store
            .prepareStatement("SELECT command_id FROM relay_v2_commands WHERE target_id = ? AND status = 'leased' AND kind = 'start'")
            .all(targetId) as Array<{ command_id: string }>;
          for (const ls of leasedStarts) this.ephemeralInjectedTokens.delete(ls.command_id);
          store
            .prepareStatement(
              "UPDATE relay_v2_commands SET status = 'outcome_unknown', error_code = 'worker_incarnation_replaced', updated_at = ? WHERE target_id = ? AND status = 'leased' AND kind IN ('start', 'steer', 'resume')",
            )
            .run(nowIso, targetId);
          store
            .prepareStatement(
              "UPDATE relay_v2_commands SET status = 'queued', attempt_token = NULL, attempt_expires_at = NULL, updated_at = ? WHERE target_id = ? AND status = 'leased' AND kind IN ('stop', 'handoff_abort')",
            )
            .run(nowIso, targetId);

          const interrupted = store
            .prepareStatement(
              "SELECT session_id, owner_principal_id, grant_id, lease_epoch FROM relay_v2_sessions WHERE lease_owner_target_id = ? AND status IN ('starting', 'running', 'idle')",
            )
            .all(targetId) as Array<{
            session_id: string;
            owner_principal_id: string;
            grant_id: string;
            lease_epoch: number;
          }>;
          const cmdExpIso = new Date(nowMs + 300_000).toISOString();
          for (const s of interrupted) {
            store
              .prepareStatement("UPDATE relay_v2_sessions SET status = 'reconciling', updated_at = ? WHERE session_id = ?")
              .run(nowIso, s.session_id);
            const idem = `reconcile:incarnation:${workerIncarnationId}:${s.session_id}`;
            store
              .prepareStatement(
                "INSERT OR IGNORE INTO relay_v2_commands (command_id, session_id, principal_id, grant_id, target_id, kind, idempotency_key, request_hash, expected_epoch, payload_json, status, created_at, updated_at, expires_at) VALUES (?, ?, ?, ?, ?, 'reconcile', ?, ?, ?, ?, 'queued', ?, ?, ?)",
              )
              .run(
                'cmd_' + randomUUID().replace(/-/g, ''),
                s.session_id,
                s.owner_principal_id,
                s.grant_id,
                targetId,
                idem,
                sha256Hex(idem),
                s.lease_epoch,
                JSON.stringify({ reason: 'worker_incarnation_replaced', worker_incarnation_id: workerIncarnationId }),
                nowIso,
                nowIso,
                cmdExpIso,
              );
            reconciledSessionIds.push(s.session_id);
          }
        }

        return { ok: true as const, target, reconciledSessionIds };
      });

      if (!txOut.ok) {
        return jsonResp(txOut.status, { error: txOut.code, code: txOut.code, message: txOut.message });
      }
      for (const sid of txOut.reconciledSessionIds) this.opts.pubsub.notifySession(sid);
      this.opts.pubsub.notifyTarget(targetId);
      return jsonResp(200, {
        ok: true,
        target: txOut.target,
        reconciled_session_ids: txOut.reconciledSessionIds,
        server_time: nowIso,
      });
    } catch (err) {
      if (err instanceof RelayV2Error) {
        return jsonResp(err.httpStatus, renderRelayV2Error(err, defaultRelayV2RenderContext('http')));
      }
      return jsonResp(400, {
        error: 'register_rejected',
        code: 'register_rejected',
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private handleHeartbeat(grant: RelayV2GrantRecord, body: Record<string, unknown>): Response {
    const targetId = asNonEmptyString(body.target_id, 128);
    const workerIncarnationId = asNonEmptyString(body.worker_incarnation_id, 128);
    if (!targetId || !workerIncarnationId) {
      return jsonResp(400, { error: 'invalid_params', code: 'invalid_params', message: 'target_id and worker_incarnation_id required' });
    }
    const sessions = Array.isArray(body.sessions) ? body.sessions : [];
    const commandLeases = Array.isArray(body.command_leases) ? body.command_leases : [];
    const nowMs = this.now();
    const nowIso = new Date(nowMs).toISOString();
    const nextLeaseIso = new Date(nowMs + RELAY_V2_WORKER_LEASE_TTL_MS).toISOString();
    const nextAttemptIso = new Date(nowMs + RELAY_V2_COMMAND_ATTEMPT_TTL_MS).toISOString();
    const store = this.opts.store;

    const txOut = store.runInImmediateTx(() => {
      const inc = verifyFenceAWithIncarnationInTx(store, grant.grant_id, targetId, workerIncarnationId, nowMs);
      if (!inc.ok) return inc;

      store
        .prepareStatement("UPDATE relay_v2_targets SET last_seen_at = ?, status = 'online' WHERE target_id = ? AND worker_incarnation_id = ?")
        .run(nowIso, targetId, workerIncarnationId);

      const sessionResults: Array<{
        session_id: string;
        accepted: boolean;
        lease_expires_at?: string;
        fenced_reason?: string;
      }> = [];
      const killSessionIds: string[] = [];

      for (const rawItem of sessions) {
        if (!isPlainObject(rawItem)) continue;
        const sid = asNonEmptyString(rawItem.session_id, 128);
        const epoch = asPositiveInt(rawItem.lease_epoch);
        const hbKind = typeof rawItem.kind === 'string' ? rawItem.kind : 'active';
        const cmdId = asNonEmptyString(rawItem.command_id, 128) ?? undefined;
        const attTok = asNonEmptyString(rawItem.attempt_token, 128) ?? undefined;
        if (!sid || epoch === null) continue;

        if (hbKind === 'handoff_stage' || hbKind === 'handoff_activate' || hbKind === 'handoff_abort') {
          const fcHb = renewFenceCHeartbeatInTx(store, {
            grantId: grant.grant_id, targetId, workerIncarnationId, sessionId: sid, leaseEpoch: epoch,
            kind: hbKind, commandId: cmdId, attemptToken: attTok, nextLeaseIso, nextAttemptIso, nowIso, nowMs,
          });
          sessionResults.push({
            session_id: sid,
            accepted: fcHb.accepted,
            ...(fcHb.lease_expires_at ? { lease_expires_at: fcHb.lease_expires_at } : {}),
            ...(fcHb.fenced_reason ? { fenced_reason: fcHb.fenced_reason } : {}),
          });
          if (fcHb.kill) killSessionIds.push(sid);
          continue;
        }

        if (hbKind === 'reconciling') {
          if (!cmdId || !attTok) {
            sessionResults.push({ session_id: sid, accepted: false, fenced_reason: 'missing_command_lease' });
            continue;
          }
          const fd = verifyFenceDInTx(store, {
            grantId: grant.grant_id,
            targetId,
            workerIncarnationId,
            sessionId: sid,
            commandId: cmdId,
            attemptToken: attTok,
            kind: 'reconcile',
            nowMs,
          });
          if (!fd.ok) {
            sessionResults.push({ session_id: sid, accepted: false, fenced_reason: fd.code });
            continue;
          }
          store
            .prepareStatement("UPDATE relay_v2_commands SET attempt_expires_at = ?, updated_at = ? WHERE command_id = ? AND status = 'leased' AND attempt_token = ?")
            .run(nextAttemptIso, nowIso, cmdId, attTok);
          sessionResults.push({ session_id: sid, accepted: true, lease_expires_at: nextAttemptIso });
          continue;
        }

        const fb = verifyFenceBInTx(store, {
          grantId: grant.grant_id,
          targetId,
          workerIncarnationId,
          sessionId: sid,
          leaseEpoch: epoch,
          nowMs,
        });
        if (!fb.ok) {
          sessionResults.push({ session_id: sid, accepted: false, fenced_reason: fb.code });
          if (fb.code !== 'session_reconciling') killSessionIds.push(sid);
          continue;
        }
        store
          .prepareStatement("UPDATE relay_v2_sessions SET lease_expires_at = ?, updated_at = ? WHERE session_id = ? AND lease_owner_target_id = ? AND lease_epoch = ? AND stop_requested_at IS NULL")
          .run(nextLeaseIso, nowIso, sid, targetId, epoch);
        sessionResults.push({ session_id: sid, accepted: true, lease_expires_at: nextLeaseIso });
      }

      const extendedCommandIds: string[] = [];
      for (const rawLease of commandLeases) {
        if (!isPlainObject(rawLease)) continue;
        const cmdId = asNonEmptyString(rawLease.command_id, 128);
        const attTok = asNonEmptyString(rawLease.attempt_token, 128);
        if (!cmdId || !attTok) continue;
        const cmdRow = store
          .prepareStatement('SELECT * FROM relay_v2_commands WHERE command_id = ?')
          .get(cmdId) as Record<string, unknown> | null;
        if (!cmdRow) continue;
        const cmd = mapCommandRow(cmdRow);
        if (
          cmd.target_id !== targetId ||
          cmd.status !== 'leased' ||
          cmd.attempt_token !== attTok ||
          !cmd.attempt_expires_at ||
          !(Date.parse(cmd.attempt_expires_at) >= nowMs)
        ) {
          continue;
        }
        const sess = store.getSession(cmd.session_id);
        if (!sess || RELAY_V2_TERMINAL_SESSION_STATUSES.includes(sess.status)) continue;
        if (FENCE_B_ACK_KINDS.has(cmd.kind)) {
          const fb = verifyFenceBInTx(store, {
            grantId: grant.grant_id,
            targetId,
            workerIncarnationId,
            sessionId: cmd.session_id,
            leaseEpoch: sess.lease_epoch,
            commandId: cmd.command_id,
            attemptToken: attTok,
            nowMs,
          });
          if (!fb.ok) continue;
        } else if (FENCE_C_ACK_KINDS.has(cmd.kind)) {
          const fc = verifyFenceCInTx(store, {
            grantId: grant.grant_id,
            targetId,
            workerIncarnationId,
            sessionId: cmd.session_id,
            leaseEpoch: cmd.expected_epoch ?? sess.lease_epoch,
            commandId: cmd.command_id,
            attemptToken: attTok,
            kind: cmd.kind as 'handoff_stage' | 'handoff_activate' | 'handoff_abort',
            allowLateReceiptClose: false,
            nowMs,
          });
          if (!fc.ok) continue;
        } else if (FENCE_D_ACK_KINDS.has(cmd.kind)) {
          const fd = verifyFenceDInTx(store, {
            grantId: grant.grant_id,
            targetId,
            workerIncarnationId,
            sessionId: cmd.session_id,
            commandId: cmd.command_id,
            attemptToken: attTok,
            kind: cmd.kind as 'stop' | 'reconcile',
            nowMs,
          });
          if (!fd.ok) continue;
        }
        store
          .prepareStatement("UPDATE relay_v2_commands SET attempt_expires_at = ?, updated_at = ? WHERE command_id = ? AND status = 'leased' AND attempt_token = ?")
          .run(nextAttemptIso, nowIso, cmd.command_id, attTok);
        extendedCommandIds.push(cmd.command_id);
      }

      return {
        ok: true as const,
        sessionResults,
        killSessionIds: [...new Set(killSessionIds)],
        extendedCommandIds,
      };
    });

    if (!txOut.ok) {
      return jsonResp(txOut.status, { error: txOut.code, code: txOut.code, message: txOut.message });
    }
    return jsonResp(200, {
      ok: true,
      server_time: nowIso,
      sessions: txOut.sessionResults,
      kill_session_ids: txOut.killSessionIds,
      extended_command_ids: txOut.extendedCommandIds,
    });
  }

  private pullOnceInTx(
    grantId: string,
    targetId: string,
    workerIncarnationId: string,
    maxCommands: number,
  ): FenceResult<{ commands: Array<Record<string, unknown>> }> {
    const nowMs = this.now();
    const nowDate = new Date(nowMs);
    const nowIso = nowDate.toISOString();
    const attemptExpIso = new Date(nowMs + RELAY_V2_COMMAND_ATTEMPT_TTL_MS).toISOString();
    const store = this.opts.store;

    return store.runInImmediateTx(() => {
      const inc = verifyFenceAWithIncarnationInTx(store, grantId, targetId, workerIncarnationId, nowMs);
      if (!inc.ok) return inc;

      store
        .prepareStatement("UPDATE relay_v2_targets SET last_seen_at = ?, status = 'online' WHERE target_id = ? AND worker_incarnation_id = ?")
        .run(nowIso, targetId, workerIncarnationId);

      const targetStreamsAny = inc.target.drivers.some((d) =>
        Boolean(d && typeof d === 'object' && ((d as { supports_proven_mid_turn_steer?: unknown }).supports_proven_mid_turn_steer === true || (d as { supports_queued_prompt?: unknown }).supports_queued_prompt === true)),
      );
      const rows = store
        .prepareStatement(
          `SELECT c.* FROM relay_v2_commands c
           LEFT JOIN relay_v2_sessions s ON s.session_id = c.session_id
           WHERE c.target_id = ? AND c.status = 'queued'
             AND NOT (
               c.kind = 'steer' AND c.expires_at > ? AND s.session_id IS NOT NULL AND (
                 s.status IN ('reconciling', 'handing_off')
                 OR EXISTS (SELECT 1 FROM relay_v2_approvals a WHERE a.session_id = c.session_id AND ((a.status = 'pending' AND a.expires_at > ?) OR a.delivery_status = 'queued'))
                 OR (s.status IN ('running', 'starting') AND COALESCE(json_extract(c.payload_json, '$.mode'), 'auto') != 'interrupt_and_steer' AND (COALESCE(json_extract(c.payload_json, '$.held_until_idle'), 0) = 1 OR ? = 0))
               )
             )
           ORDER BY CASE c.kind
             WHEN 'stop' THEN 0 WHEN 'handoff_abort' THEN 0
             WHEN 'handoff_stage' THEN 1 WHEN 'handoff_activate' THEN 1 WHEN 'handoff_export' THEN 1
             WHEN 'start' THEN 1 WHEN 'resume' THEN 1 WHEN 'reconcile' THEN 1
             WHEN 'approve' THEN 2 ELSE 3
           END ASC, c.created_at ASC, c.rowid ASC
           LIMIT 512`,
        )
        .all(targetId, nowIso, nowIso, targetStreamsAny ? 1 : 0) as Record<string, unknown>[];

      // Preserve SQLite's ORDER BY (priority, created_at ASC, rowid ASC) for same-ms deterministic FIFO.
      const candidates = rows.map(mapCommandRow);
      const invalidateAprIfNeeded = (cmdKind: string, cmdId: string): void => {
        if (cmdKind === 'approve') {
          store.prepareStatement("UPDATE relay_v2_approvals SET delivery_status = 'invalidated' WHERE delivery_command_id = ? AND delivery_status = 'queued'").run(cmdId);
        }
      };

      const leasedOut: Array<Record<string, unknown>> = [];
      const leasedTurnSessions = new Set<string>();
      for (const cmd of candidates) {
        if (leasedOut.length >= maxCommands) break;
        const isInterruptTurn = cmd.kind === 'stop' && cmd.payload.mode === 'interrupt_turn';
        const isDurableControl = (cmd.kind === 'stop' && !isInterruptTurn) || cmd.kind === 'handoff_abort' || cmd.kind === 'reconcile';

        if (!isDurableControl && Date.parse(cmd.expires_at) <= nowMs) {
          this.ephemeralInjectedTokens.delete(cmd.command_id);
          store.prepareStatement("UPDATE relay_v2_commands SET status = 'expired', error_code = 'command_ttl_expired', updated_at = ? WHERE command_id = ? AND status = 'queued'").run(nowIso, cmd.command_id);
          invalidateAprIfNeeded(cmd.kind, cmd.command_id);
          continue;
        }

        const sess = store.getSession(cmd.session_id);
        if (!sess) {
          store.prepareStatement("UPDATE relay_v2_commands SET status = 'cancelled', error_code = 'session_not_found', updated_at = ? WHERE command_id = ? AND status = 'queued'").run(nowIso, cmd.command_id);
          invalidateAprIfNeeded(cmd.kind, cmd.command_id);
          continue;
        }

        const origGrant = store.getGrantById(cmd.grant_id);
        if (!isDurableControl) {
          if (!origGrant || origGrant.revoked_at !== null || !(Date.parse(origGrant.expires_at) > nowMs)) {
            this.ephemeralInjectedTokens.delete(cmd.command_id);
            store.prepareStatement("UPDATE relay_v2_commands SET status = 'cancelled', error_code = 'originating_grant_revoked', updated_at = ? WHERE command_id = ? AND status = 'queued'").run(nowIso, cmd.command_id);
            invalidateAprIfNeeded(cmd.kind, cmd.command_id);
            if (cmd.kind === 'start') {
              const injId = typeof cmd.payload.injected_grant_id === 'string' ? cmd.payload.injected_grant_id : null;
              if (injId) store.prepareStatement('UPDATE relay_v2_grants SET revoked_at = ? WHERE grant_id = ? AND revoked_at IS NULL').run(nowIso, injId);
              store.prepareStatement("UPDATE relay_v2_sessions SET status = 'failed', updated_at = ? WHERE session_id = ? AND status = 'starting'").run(nowIso, sess.session_id);
            }
            continue;
          }
          if (RELAY_V2_TERMINAL_SESSION_STATUSES.includes(sess.status) || sess.status === 'stopping' || (isInterruptTurn && sess.status !== 'running' && sess.status !== 'idle')) {
            this.ephemeralInjectedTokens.delete(cmd.command_id);
            store.prepareStatement("UPDATE relay_v2_commands SET status = 'cancelled', error_code = 'session_stopping_or_terminal', updated_at = ? WHERE command_id = ? AND status = 'queued'").run(nowIso, cmd.command_id);
            invalidateAprIfNeeded(cmd.kind, cmd.command_id);
            continue;
          }
        }

        if (cmd.kind === 'reconcile' && sess.status !== 'reconciling') {
          store.prepareStatement("UPDATE relay_v2_commands SET status = 'cancelled', error_code = 'status_not_reconciling', updated_at = ? WHERE command_id = ? AND status = 'queued'").run(nowIso, cmd.command_id);
          continue;
        }
        const isUnverifiedForkFenceStop =
          cmd.kind === 'stop' && !isInterruptTurn && (cmd.idempotency_key.startsWith('fence_stop:') || cmd.payload.reason === 'forked_while_source_unverified');
        if (cmd.kind === 'stop' && !isInterruptTurn && RELAY_V2_TERMINAL_SESSION_STATUSES.includes(sess.status) && !(sess.status === 'cancelled' && isUnverifiedForkFenceStop)) {
          store.prepareStatement("UPDATE relay_v2_commands SET status = 'cancelled', error_code = 'session_already_terminal', updated_at = ? WHERE command_id = ? AND status = 'queued'").run(nowIso, cmd.command_id);
          continue;
        }

        if (FENCE_C_ACK_KINDS.has(cmd.kind)) {
          const hoId = typeof cmd.payload.handoff_id === 'string' ? cmd.payload.handoff_id : null;
          const hoRow = hoId ? (store.prepareStatement('SELECT * FROM relay_v2_handoffs WHERE handoff_id = ?').get(hoId) as Record<string, unknown> | null) : null;
          const ho = hoRow ? mapHandoffRow(hoRow) : null;
          if (!ho || ho.to_target_id !== targetId || (cmd.kind === 'handoff_abort' && ho.phase === 'completed')) {
            store.prepareStatement("UPDATE relay_v2_commands SET status = 'cancelled', error_code = 'handoff_mismatch', updated_at = ? WHERE command_id = ? AND status = 'queued'").run(nowIso, cmd.command_id);
            continue;
          }
          if (cmd.expected_epoch !== null && cmd.expected_epoch !== ho.to_epoch) {
            store.prepareStatement("UPDATE relay_v2_commands SET status = 'rejected', error_code = 'epoch_mismatch', updated_at = ? WHERE command_id = ? AND status = 'queued'").run(nowIso, cmd.command_id);
            continue;
          }
        } else if ((cmd.kind !== 'stop' || isInterruptTurn) && cmd.expected_epoch !== null && cmd.expected_epoch !== sess.lease_epoch) {
          store.prepareStatement("UPDATE relay_v2_commands SET status = 'rejected', error_code = 'epoch_mismatch', updated_at = ? WHERE command_id = ? AND status = 'queued'").run(nowIso, cmd.command_id);
          invalidateAprIfNeeded(cmd.kind, cmd.command_id);
          continue;
        }

        if (cmd.kind === 'start' || cmd.kind === 'resume' || cmd.kind === 'approve' || cmd.kind === 'steer') {
          if (sess.lease_owner_target_id !== targetId || sess.stop_requested_at !== null) {
            this.ephemeralInjectedTokens.delete(cmd.command_id);
            store.prepareStatement("UPDATE relay_v2_commands SET status = 'cancelled', error_code = 'lease_owner_or_stop_changed', updated_at = ? WHERE command_id = ? AND status = 'queued'").run(nowIso, cmd.command_id);
            invalidateAprIfNeeded(cmd.kind, cmd.command_id);
            continue;
          }
          if (!(Date.parse(sess.lease_expires_at) >= nowMs)) {
            // A rolled-back session has no process to renew its lease, so the message that starts it again does.
            if (cmd.kind !== 'resume' || sess.status !== 'idle' || sess.workspace_meta.quiesced_after_rollback !== true) continue;
            store
              .prepareStatement("UPDATE relay_v2_sessions SET lease_expires_at = ?, updated_at = ? WHERE session_id = ? AND lease_epoch = ? AND lease_owner_target_id = ?")
              .run(new Date(nowMs + RELAY_V2_WORKER_LEASE_TTL_MS).toISOString(), nowIso, sess.session_id, sess.lease_epoch, targetId);
          }
          if (cmd.kind !== 'steer' && (sess.status === 'reconciling' || sess.status === 'handing_off')) continue;
          if (cmd.kind === 'approve') {
            const aprId = typeof cmd.payload.approval_id === 'string' ? cmd.payload.approval_id : '';
            const aprRow = aprId ? (store.prepareStatement('SELECT delivery_status, worker_incarnation_id FROM relay_v2_approvals WHERE approval_id = ? AND session_id = ?').get(aprId, sess.session_id) as { delivery_status: string; worker_incarnation_id: string } | null) : null;
            if (!aprRow || aprRow.delivery_status !== 'queued' || aprRow.worker_incarnation_id !== workerIncarnationId) {
              store.prepareStatement("UPDATE relay_v2_commands SET status = 'cancelled', error_code = 'approval_invalidated', updated_at = ? WHERE command_id = ? AND status = 'queued'").run(nowIso, cmd.command_id);
              invalidateAprIfNeeded(cmd.kind, cmd.command_id);
              continue;
            }
          }
        }
        if ((cmd.kind === 'steer' || cmd.kind === 'start' || cmd.kind === 'resume') && leasedTurnSessions.has(sess.session_id)) {
          continue;
        }
        if (cmd.kind === 'steer') {
          if (origGrant) {
            const taintCheck = checkSteerTaintFloor(sess, origGrant, inc.target);
            if (!taintCheck.allowed) {
              store
                .prepareStatement("UPDATE relay_v2_commands SET status = 'rejected', error_code = 'taint_policy_violation', updated_at = ? WHERE command_id = ? AND status = 'queued'")
                .run(nowIso, cmd.command_id);
              continue;
            }
          }
          const activeHandoff = getActiveHandoffForSession(store, sess.session_id);
          if (activeHandoff) continue;
          if (getPendingApprovalRecords(store, sess.session_id, nowIso).length > 0) continue;
          if (sess.status === 'reconciling' || sess.status === 'handing_off') continue;
          const mode = typeof cmd.payload.mode === 'string' ? cmd.payload.mode : 'auto';
          const canStreamSteer = mode === 'queue' ? driverSupportsQueuedPrompt(inc.target, sess.driver_id) : driverSupportsMidTurnOrQueue(inc.target, sess.driver_id);
          if (
            (sess.status === 'running' || sess.status === 'starting') &&
            mode !== 'interrupt_and_steer' &&
            (Boolean(cmd.payload.held_until_idle) || !canStreamSteer)
          ) {
            continue;
          }
        }

        const attemptToken = 'att_' + randomBytes(16).toString('hex');
        const upd = store
          .prepareStatement(
            "UPDATE relay_v2_commands SET status = 'leased', attempt_token = ?, attempt_expires_at = ?, updated_at = ? WHERE command_id = ? AND status = 'queued'",
          )
          .run(attemptToken, attemptExpIso, nowIso, cmd.command_id);
        if (upd.changes !== 1) continue;

        const wirePayload: Record<string, unknown> = { ...cmd.payload };
        if (cmd.kind === 'start' && typeof cmd.payload.mcp_passthrough_profile === 'string') {
          let ephemeralToken = this.ephemeralInjectedTokens.get(cmd.command_id);
          if (!ephemeralToken) {
            const prevGrantId = typeof cmd.payload.injected_grant_id === 'string' ? cmd.payload.injected_grant_id : null;
            if (prevGrantId) {
              store
                .prepareStatement('UPDATE relay_v2_grants SET revoked_at = ? WHERE grant_id = ? AND revoked_at IS NULL')
                .run(nowIso, prevGrantId);
            }
            const minted = mintBoundSessionObserverGrant(store, {
              session_id: sess.session_id,
              owner_principal_id: sess.owner_principal_id,
              target_id: targetId,
              harness_id: sess.harness_id,
              now: nowDate,
            });
            ephemeralToken = minted.token;
            this.ephemeralInjectedTokens.set(cmd.command_id, ephemeralToken);
            const updatedStoredPayload = {
              ...cmd.payload,
              has_injected_observer_grant: true,
              injected_grant_id: minted.grant.grant_id,
            };
            store
              .prepareStatement('UPDATE relay_v2_commands SET payload_json = ?, updated_at = ? WHERE command_id = ?')
              .run(JSON.stringify(updatedStoredPayload), nowIso, cmd.command_id);
            wirePayload.injected_grant_id = minted.grant.grant_id;
          }
          const injTokField = 'injected_relay_grant_' + 'token';
          wirePayload[injTokField] = ephemeralToken;
        }

        if (cmd.kind === 'steer' || cmd.kind === 'start' || cmd.kind === 'resume') {
          leasedTurnSessions.add(sess.session_id);
        }
        leasedOut.push({
          command_id: cmd.command_id,
          session_id: cmd.session_id,
          kind: cmd.kind,
          idempotency_key: cmd.idempotency_key,
          expected_epoch: cmd.expected_epoch ?? sess.lease_epoch,
          attempt_token: attemptToken,
          attempt_expires_at: attemptExpIso,
          payload: wirePayload,
          session: {
            session_id: sess.session_id,
            harness_id: sess.harness_id,
            driver_id: sess.driver_id,
            lease_epoch: sess.lease_epoch,
            status: sess.status,
            native_session_id: sess.native_session_id,
            workspace_handle: sess.workspace_handle,
            workspace_meta: sess.workspace_meta,
            approval_policy: sess.approval_policy,
            require_enforced_approvals: sess.require_enforced_approvals,
            title: sess.title,
          },
        });
      }

      return { ok: true as const, commands: leasedOut };
    });
  }

  private async handlePull(
    req: Request,
    grant: RelayV2GrantRecord,
    body: Record<string, unknown>,
    serverRef: RelayV2HttpServerRef | undefined,
  ): Promise<Response> {
    const targetId = asNonEmptyString(body.target_id, 128);
    const workerIncarnationId = asNonEmptyString(body.worker_incarnation_id, 128);
    if (!targetId || !workerIncarnationId) {
      return jsonResp(400, { error: 'invalid_params', code: 'invalid_params', message: 'target_id and worker_incarnation_id required' });
    }
    const rawWait = typeof body.wait_ms === 'number' && Number.isFinite(body.wait_ms) ? Math.floor(body.wait_ms) : 0;
    const waitMs = Math.max(0, Math.min(rawWait, RELAY_V2_WORKER_PULL_MAX_WAIT_MS));
    const rawMax = typeof body.max_commands === 'number' && Number.isInteger(body.max_commands) ? body.max_commands : 8;
    const maxCommands = Math.max(1, Math.min(rawMax, 16));

    const first = this.pullOnceInTx(grant.grant_id, targetId, workerIncarnationId, maxCommands);
    if (!first.ok) {
      return jsonResp(first.status, { error: first.code, code: first.code, message: first.message });
    }
    if (first.commands.length > 0 || waitMs === 0) {
      return jsonResp(200, { ok: true, commands: first.commands, server_time: new Date(this.now()).toISOString() });
    }

    if (waitMs > 0) serverRef?.timeout(req, Math.ceil(waitMs / 1000) + 10);
    const signal = AbortSignal.any([req.signal, this.stopping.signal]);
    const deadlineMs = Date.now() + waitMs;
    const pollMs = Math.max(25, Math.min(this.opts.dataVersionPollMs ?? RELAY_V2_DEFAULT_DATA_VERSION_POLL_MS, 2_000));
    let lastDataVersion = this.opts.store.getDataVersion();

    while (!signal.aborted) {
      const remaining = deadlineMs - Date.now();
      if (remaining <= 0) break;

      await new Promise<void>((resolveWait) => {
        let done = false;
        const wake = () => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          clearInterval(dvInterval);
          unsubTarget();
          unsubGrant();
          signal.removeEventListener('abort', wake);
          resolveWait();
        };
        const unsubTarget = this.opts.pubsub.subscribeTarget(targetId, wake);
        const unsubGrant = this.opts.pubsub.subscribeGrant(grant.grant_id, wake);
        const timer = setTimeout(wake, remaining);
        const dvInterval = setInterval(() => {
          try {
            const cur = this.opts.store.getDataVersion();
            if (cur !== lastDataVersion) {
              lastDataVersion = cur;
              wake();
            }
          } catch { // silent-read-ok: store closed during teardown
            wake();
          }
        }, Math.min(pollMs, remaining));
        signal.addEventListener('abort', wake, { once: true });
      });

      if (signal.aborted) break;
      const attempt = this.pullOnceInTx(grant.grant_id, targetId, workerIncarnationId, maxCommands);
      if (!attempt.ok) {
        return jsonResp(attempt.status, { error: attempt.code, code: attempt.code, message: attempt.message });
      }
      if (attempt.commands.length > 0) {
        return jsonResp(200, { ok: true, commands: attempt.commands, server_time: new Date(this.now()).toISOString() });
      }
    }

    return jsonResp(200, { ok: true, commands: [], server_time: new Date(this.now()).toISOString() });
  }

  private handleEvents(grant: RelayV2GrantRecord, body: Record<string, unknown>): Response {
    const targetId = asNonEmptyString(body.target_id, 128);
    const workerIncarnationId = asNonEmptyString(body.worker_incarnation_id, 128);
    const sessionId = asNonEmptyString(body.session_id, 128);
    const leaseEpoch = asPositiveInt(body.lease_epoch);
    if (!targetId || !workerIncarnationId || !sessionId || leaseEpoch === null) {
      return jsonResp(400, { error: 'invalid_params', code: 'invalid_params', message: 'target_id, worker_incarnation_id, session_id, and lease_epoch are required' });
    }

    const store = this.opts.store;
    const verified = verifyAndSanitizeWorkerEventBatch(body.events, store.getSanitizeOptsForSession(sessionId));
    if (!verified.ok) {
      return jsonResp(verified.status, { error: verified.code, code: verified.code, message: verified.message });
    }

    const nowMs = this.now();
    const nowDate = new Date(nowMs);
    const nowIso = nowDate.toISOString();

    try {
      let becameIdle = false;
      const txOut = store.runInImmediateTx(() => {
        const fb = verifyFenceBInTx(store, {
          grantId: grant.grant_id,
          targetId,
          workerIncarnationId,
          sessionId,
          leaseEpoch,
          nowMs,
        });
        if (!fb.ok) return fb;

        // Determine which event_ids are genuinely new (never roll back status on deduplicated replays!).
        const seenEventIdsInBatch = new Set<string>();
        let simulatedStatus: RelayV2SessionStatus = fb.session.status;
        for (const ev of verified.events) {
          if (seenEventIdsInBatch.has(ev.event_id)) continue;
          seenEventIdsInBatch.add(ev.event_id);
          const alreadyStored = store
            .prepareStatement('SELECT 1 FROM relay_v2_event_dedupe WHERE session_id = ? AND event_id = ?')
            .get(sessionId, ev.event_id);
          if (alreadyStored) continue;
          if (ev.kind !== 'session.state') continue;
          if (ev.redacted || ev.payload_json === null) continue;
          const parsed = JSON.parse(ev.payload_json) as { status?: unknown };
          if (typeof parsed.status !== 'string') {
            return { ok: false as const, status: 400 as const, code: 'invalid_state_event', message: 'session.state event requires status string' };
          }
          if (simulatedStatus === 'handing_off' && (parsed.status === 'running' || parsed.status === 'idle' || parsed.status === 'completed' || parsed.status === 'failed')) {
            continue;
          }
          if (!isAllowedWorkerStateTransition(simulatedStatus, parsed.status)) {
            return { ok: false as const, status: 409 as const, code: 'invalid_state_transition', message: `Worker cannot transition session from ${simulatedStatus} to ${parsed.status}` };
          }
          simulatedStatus = parsed.status;
        }

        const appendedRes = store.appendEvents(sessionId, leaseEpoch, verified.events, { now: nowDate });

        if (simulatedStatus !== fb.session.status) {
          store.updateSessionStatus(sessionId, simulatedStatus, nowIso);
          if (simulatedStatus === 'idle') becameIdle = true;
          if (simulatedStatus === 'completed' || simulatedStatus === 'failed') {
            store
              .prepareStatement('UPDATE relay_v2_grants SET revoked_at = ? WHERE bound_session_id = ? AND revoked_at IS NULL')
              .run(nowIso, sessionId);
          }
        }

        return { ok: true as const, appendedRes, status: simulatedStatus };
      });

      if (!txOut.ok) {
        return jsonResp(txOut.status, { error: txOut.code, code: txOut.code, message: txOut.message });
      }
      this.opts.pubsub.notifySession(sessionId);
      if (becameIdle) this.opts.pubsub.notifyTarget(targetId);
      return jsonResp(200, {
        ok: true,
        session_id: sessionId,
        status: txOut.status,
        ...txOut.appendedRes,
      });
    } catch (err) {
      if (err instanceof RelayV2Error) {
        const isConflict = err.code === 'relay_idempotency_conflict';
        return jsonResp(
          isConflict ? 409 : err.httpStatus,
          isConflict
            ? { error: 'event_conflict', code: 'event_conflict', message: err.message }
            : renderRelayV2Error(err, defaultRelayV2RenderContext('http')),
        );
      }
      return jsonResp(400, { error: 'events_rejected', code: 'events_rejected', message: err instanceof Error ? err.message : String(err) });
    }
  }

  private handleApprovals(grant: RelayV2GrantRecord, body: Record<string, unknown>): Response {
    const targetId = asNonEmptyString(body.target_id, 128);
    const workerIncarnationId = asNonEmptyString(body.worker_incarnation_id, 128);
    const sessionId = asNonEmptyString(body.session_id, 128);
    const leaseEpoch = asPositiveInt(body.lease_epoch);
    const nativeRequestId = asNonEmptyString(body.native_request_id, 160);
    const actionKind = asNonEmptyString(body.action_kind, 64) as RelayV2ApprovalActionKind | null;
    if (!targetId || !workerIncarnationId || !sessionId || leaseEpoch === null || !nativeRequestId || !actionKind || !isPlainObject(body.action)) {
      return jsonResp(400, { error: 'invalid_params', code: 'invalid_params', message: 'Missing required approval submission fields' });
    }

    const nowMs = this.now();
    const nowDate = new Date(nowMs);
    let normalizedExpiresAt: string | undefined;
    if (body.expires_at !== undefined && body.expires_at !== null) {
      if (typeof body.expires_at !== 'string') {
        return jsonResp(400, { error: 'invalid_params', code: 'invalid_params', message: 'expires_at must be a valid ISO-8601 timestamp' });
      }
      const parsedExpMs = parseStrictIsoMs(body.expires_at);
      if (parsedExpMs === null || parsedExpMs <= nowMs) {
        return jsonResp(400, { error: 'invalid_params', code: 'invalid_params', message: 'expires_at must be a valid future ISO-8601 timestamp' });
      }
      normalizedExpiresAt = new Date(Math.min(parsedExpMs, nowMs + 24 * 3_600_000)).toISOString();
    }
    const store = this.opts.store;
    try {
      const txOut = store.runInImmediateTx(() => {
        const fb = verifyFenceBInTx(store, { grantId: grant.grant_id, targetId, workerIncarnationId, sessionId, leaseEpoch, nowMs });
        if (!fb.ok) return fb;
        const aprSanOpts = store.getSanitizeOptsForSession(sessionId);
        for (const [fName, fVal] of [['native_request_id', nativeRequestId], ['turn_id', body.turn_id], ['item_id', body.item_id]] as const) {
          if (typeof fVal === 'string' && fVal.length > 0) {
            const s = relayV2Sanitize(fVal, aprSanOpts);
            if (!s.ok || String(s.value) !== fVal) throw relaySecretBlockedError(`approval ${fName} blocked`);
          }
        }
        const created = createSessionApproval(store, {
          session_id: sessionId,
          lease_epoch: leaseEpoch,
          worker_incarnation_id: workerIncarnationId,
          native_request_id: nativeRequestId,
          action_kind: actionKind,
          action: body.action as Record<string, unknown>,
          display_title: typeof body.display_title === 'string' ? body.display_title : undefined,
          display_summary: typeof body.display_summary === 'string' ? body.display_summary : undefined,
          form_schema: isPlainObject(body.form_schema) ? body.form_schema : null,
          expires_at: normalizedExpiresAt,
          turn_id: typeof body.turn_id === 'string' ? body.turn_id : null,
          item_id: typeof body.item_id === 'string' ? body.item_id : null,
          now: nowDate,
        });
        return { ok: true as const, ...created };
      });
      if (!txOut.ok) {
        return jsonResp(txOut.status, { error: txOut.code, code: txOut.code, message: txOut.message });
      }
      this.opts.pubsub.notifySession(sessionId);
      return jsonResp(200, { ok: true, approval: txOut.approval, deduplicated: txOut.deduplicated });
    } catch (err) {
      if (err instanceof RelayV2Error) {
        if (err.reason === 'approval_conflict') {
          return jsonResp(409, { error: 'approval_conflict', code: 'approval_conflict', message: err.message });
        }
        return jsonResp(err.httpStatus, renderRelayV2Error(err, defaultRelayV2RenderContext('http')));
      }
      return jsonResp(400, { error: 'approval_rejected', code: 'approval_rejected', message: err instanceof Error ? err.message : String(err) });
    }
  }

  private handleArtifacts(
    grant: RelayV2GrantRecord,
    body: Record<string, unknown>,
    deferredNonce?: { grantId: string; nonce: string; requestTsSec: number; nowSec: number },
  ): Response {
    const targetId = asNonEmptyString(body.target_id, 128);
    const workerIncarnationId = asNonEmptyString(body.worker_incarnation_id, 128);
    const sessionId = asNonEmptyString(body.session_id, 128);
    const leaseEpoch = asPositiveInt(body.lease_epoch);
    const artifactRef = asNonEmptyString(body.artifact_ref, 256);
    const kind = asNonEmptyString(body.kind, 64) as RelayV2ArtifactKind | null;
    const part = asPositiveInt(body.part);
    const totalParts = asPositiveInt(body.total_parts);
    const partSha = asNonEmptyString(body.part_sha256, 64);
    const wholeSha = asNonEmptyString(body.whole_sha256, 64);
    const content = typeof body.content === 'string' ? body.content : null;

    if (!targetId || !workerIncarnationId || !sessionId || leaseEpoch === null || !artifactRef || !kind || part === null || totalParts === null || !partSha || !wholeSha || content === null) {
      return jsonResp(400, { error: 'invalid_params', code: 'invalid_params', message: 'Missing required artifact upload fields' });
    }

    const nowMs = this.now();
    const store = this.opts.store;

    // Step 1: Strictly READ-ONLY Fence B check BEFORE touching quarantine (ZERO SQLite/WAL writes!).
    const preFence = store.runInReadTx(() =>
      verifyFenceBInTx(store, {
        grantId: grant.grant_id,
        targetId,
        workerIncarnationId,
        sessionId,
        leaseEpoch,
        nowMs,
      }),
    );
    if (!preFence.ok) {
      return jsonResp(preFence.status, { error: preFence.code, code: preFence.code, message: preFence.message });
    }

    // Step 1b: Sanitize artifact_ref metadata before quarantine/commit (zero SQLite/WAL on credential ref!).
    const sanOpts = store.getSanitizeOptsForSession(sessionId);
    const refSan = relayV2Sanitize(artifactRef, sanOpts);
    if (!refSan.ok || String(refSan.value) !== artifactRef) {
      return jsonResp(422, renderRelayV2Error(relaySecretBlockedError('artifact_ref rejected by secret/path policy'), defaultRelayV2RenderContext('http')));
    }

    // Step 2: Non-persistent memory quarantine & whole-object sanitize (ZERO SQLite/WAL writes!).
    const staged = this.quarantine.stagePart({
      grant_id: grant.grant_id,
      target_id: targetId,
      session_id: sessionId,
      lease_epoch: leaseEpoch,
      worker_incarnation_id: workerIncarnationId,
      artifact_ref: artifactRef,
      kind,
      part,
      total_parts: totalParts,
      part_sha256: partSha,
      whole_sha256: wholeSha,
      content,
      sanitizeOpts: sanOpts,
      deferredNonce,
      nowMs,
    });

    if (!staged.ok) {
      if (staged.envelope) {
        return jsonResp(staged.status, staged.envelope);
      }
      return jsonResp(staged.status, { error: staged.code, code: staged.code, message: staged.message });
    }

    if (!staged.complete) {
      return jsonResp(202, {
        ok: true,
        committed: false,
        artifact_ref: artifactRef,
        received_parts: staged.received_parts,
        total_parts: staged.total_parts,
        staged_bytes: staged.staged_bytes,
      });
    }

    // Step 3: Verified clean — atomically re-verify Fence B and commit all parts into SQLite.
    const commitNowMs = this.now();
    const nowIso = new Date(commitNowMs).toISOString();
    const commitOut = store.runInImmediateTx(() => {
      const postFence = verifyFenceBInTx(store, {
        grantId: grant.grant_id,
        targetId,
        workerIncarnationId,
        sessionId,
        leaseEpoch,
        nowMs: commitNowMs,
      });
      if (!postFence.ok) return postFence;

      const existing = store
        .prepareStatement('SELECT whole_sha256, total_parts, total_bytes FROM relay_v2_artifacts WHERE session_id = ? AND artifact_ref = ?')
        .get(sessionId, artifactRef) as { whole_sha256: string; total_parts: number; total_bytes: number } | null;
      const committedNonces = [...staged.deferredNonces, ...(deferredNonce ? [deferredNonce] : [])];
      if (existing) {
        if (!safeHexEqual(existing.whole_sha256, staged.whole_sha256)) {
          return { ok: false as const, status: 409 as const, code: 'artifact_conflict', message: 'Artifact already committed with different hash' };
        }
        for (const dn of committedNonces) {
          const expSec = Math.max(dn.nowSec + RELAY_V2_NONCE_MIN_RETENTION_SEC, dn.requestTsSec + RELAY_V2_NONCE_FUTURE_PAD_SEC);
          store.prepareStatement('INSERT OR IGNORE INTO relay_v2_nonces (nonce_hash, expires_at) VALUES (?, ?)').run(sha256Hex(`${dn.grantId}\0${dn.nonce}`), new Date(expSec * 1000).toISOString());
        }
        store.touchActiveGrantLastUsed(grant.grant_id, nowIso);
        return { ok: true as const, deduplicated: true, total_parts: existing.total_parts, whole_sha256: existing.whole_sha256, total_bytes: existing.total_bytes, committedNonces };
      }

      store.prepareStatement('INSERT INTO relay_v2_artifacts (session_id, artifact_ref, kind, total_parts, whole_sha256, total_bytes, verified_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(sessionId, artifactRef, staged.kind, staged.cleanParts.length, staged.whole_sha256, staged.total_bytes, nowIso);
      for (let i = 0; i < staged.cleanParts.length; i++) {
        const partContent = staged.cleanParts[i]!;
        store.prepareStatement('INSERT INTO relay_v2_artifact_parts (session_id, artifact_ref, part, part_sha256, content) VALUES (?, ?, ?, ?, ?)').run(sessionId, artifactRef, i + 1, sha256Hex(partContent), partContent);
      }
      for (const dn of committedNonces) {
        const expSec = Math.max(dn.nowSec + RELAY_V2_NONCE_MIN_RETENTION_SEC, dn.requestTsSec + RELAY_V2_NONCE_FUTURE_PAD_SEC);
        store.prepareStatement('INSERT OR IGNORE INTO relay_v2_nonces (nonce_hash, expires_at) VALUES (?, ?)').run(sha256Hex(`${dn.grantId}\0${dn.nonce}`), new Date(expSec * 1000).toISOString());
      }
      store.touchActiveGrantLastUsed(grant.grant_id, nowIso);
      return { ok: true as const, deduplicated: false, total_parts: staged.cleanParts.length, whole_sha256: staged.whole_sha256, total_bytes: staged.total_bytes, committedNonces };
    });

    if (!commitOut.ok) {
      return jsonResp(commitOut.status, { error: commitOut.code, code: commitOut.code, message: commitOut.message });
    }
    // Evict in-memory deferred nonces strictly AFTER SQLite COMMIT succeeded so rollback never reopens replay.
    evictDeferredNonces(commitOut.committedNonces);
    this.opts.pubsub.notifySession(sessionId);
    return jsonResp(200, {
      ok: true,
      committed: true,
      artifact_ref: artifactRef,
      kind: staged.kind,
      total_parts: commitOut.total_parts,
      whole_sha256: commitOut.whole_sha256,
      total_bytes: commitOut.total_bytes,
      deduplicated: commitOut.deduplicated,
    });
  }

  private handleArtifactsRead(grant: RelayV2GrantRecord, body: Record<string, unknown>): Response {
    const targetId = asNonEmptyString(body.target_id, 128);
    const workerIncarnationId = asNonEmptyString(body.worker_incarnation_id, 128);
    const sessionId = asNonEmptyString(body.session_id, 128);
    const leaseEpoch = asPositiveInt(body.lease_epoch);
    const commandId = asNonEmptyString(body.command_id, 128);
    const attemptToken = asNonEmptyString(body.attempt_token, 128);
    const artifactRef = asNonEmptyString(body.artifact_ref, 256);
    const part = body.part === undefined ? 1 : asPositiveInt(body.part);

    if (!targetId || !workerIncarnationId || !sessionId || leaseEpoch === null || !commandId || !attemptToken || !artifactRef || part === null) {
      return jsonResp(400, { error: 'invalid_params', code: 'invalid_params', message: 'Missing required artifacts/read fields' });
    }

    const nowMs = this.now();
    const store = this.opts.store;
    const fenceC = store.runInReadTx(() =>
      verifyFenceCInTx(store, {
        grantId: grant.grant_id,
        targetId,
        workerIncarnationId,
        sessionId,
        leaseEpoch,
        commandId,
        attemptToken,
        kind: 'handoff_stage',
        artifactRef,
        nowMs,
      }),
    );
    if (!fenceC.ok) {
      return jsonResp(fenceC.status, { error: fenceC.code, code: fenceC.code, message: fenceC.message });
    }

    try {
      const record = readVerifiedArtifactPartFromStore(store, sessionId, artifactRef, part);
      if (!record) {
        return jsonResp(404, { error: 'artifact_not_found', code: 'artifact_not_found' });
      }
      return jsonResp(200, { ok: true, artifact: record });
    } catch (err) {
      if (err instanceof RelayV2Error) {
        return jsonResp(err.httpStatus, renderRelayV2Error(err, defaultRelayV2RenderContext('http')));
      }
      return jsonResp(500, { error: 'artifact_read_failed', code: 'artifact_read_failed' });
    }
  }

  private handleAck(grant: RelayV2GrantRecord, body: Record<string, unknown>): Response {
    const targetId = asNonEmptyString(body.target_id, 128);
    const workerIncarnationId = asNonEmptyString(body.worker_incarnation_id, 128);
    const sessionId = asNonEmptyString(body.session_id, 128);
    const leaseEpoch = asPositiveInt(body.lease_epoch);
    const commandId = asNonEmptyString(body.command_id, 128);
    const attemptToken = asNonEmptyString(body.attempt_token, 128);
    const outcome = body.outcome;
    if (
      !targetId ||
      !workerIncarnationId ||
      !sessionId ||
      leaseEpoch === null ||
      !commandId ||
      (outcome !== 'applied' && outcome !== 'rejected' && outcome !== 'outcome_unknown')
    ) {
      return jsonResp(400, { error: 'invalid_params', code: 'invalid_params', message: 'Invalid ack parameters' });
    }

    const store = this.opts.store;
    const nowMs = this.now();
    const preAck = store.runInReadTx(() => {
      const fa = verifyFenceAWithIncarnationInTx(store, grant.grant_id, targetId, workerIncarnationId, nowMs);
      if (!fa.ok) return fa;
      const cRow = store.prepareStatement('SELECT session_id, target_id FROM relay_v2_commands WHERE command_id = ?').get(commandId) as { session_id: string; target_id: string } | null;
      if (!cRow) return { ok: false as const, status: 404 as const, code: 'command_not_found', message: 'Command not found' };
      if (cRow.target_id !== targetId || cRow.session_id !== sessionId) return { ok: false as const, status: 409 as const, code: 'command_binding_mismatch', message: 'Command does not match session/target' };
      return { ok: true as const };
    });
    if (!preAck.ok) return jsonResp(preAck.status, { error: preAck.code, code: preAck.code, message: preAck.message });
    const sanOpts = store.getSanitizeOptsForSession(sessionId);
    let cleanReceipt: Record<string, unknown> | null = null;
    if (body.native_receipt !== undefined && body.native_receipt !== null) {
      const san = relayV2Sanitize(body.native_receipt, sanOpts);
      if (!san.ok) {
        return jsonResp(422, renderRelayV2Error(relaySecretBlockedError('ack native_receipt blocked'), defaultRelayV2RenderContext('http')));
      }
      cleanReceipt = isPlainObject(san.value) ? san.value : { value: san.value };
    }
    let cleanResult: Record<string, unknown> | null = null;
    if (body.result !== undefined && body.result !== null) {
      const san = relayV2Sanitize(body.result, sanOpts);
      if (!san.ok) {
        return jsonResp(422, renderRelayV2Error(relaySecretBlockedError('ack result blocked'), defaultRelayV2RenderContext('http')));
      }
      cleanResult = isPlainObject(san.value) ? san.value : { value: san.value };
    }

    let cleanReconcileBody: Record<string, unknown> = body;
    if (body.reconcile_result !== undefined && body.reconcile_result !== null) {
      const recSan = relayV2Sanitize(body.reconcile_result, sanOpts);
      if (!recSan.ok) {
        return jsonResp(422, renderRelayV2Error(relaySecretBlockedError('ack reconcile_result blocked'), defaultRelayV2RenderContext('http')));
      }
      cleanReconcileBody = { ...body, reconcile_result: recSan.value };
    }

    const nowIso = new Date(nowMs).toISOString();
    const rawErrorCode = asNonEmptyString(body.error_code, 128);
    let errorCode: string | null = rawErrorCode;
    if (rawErrorCode !== null) {
      const errSan = relayV2Sanitize(rawErrorCode, sanOpts);
      if (!errSan.ok) {
        return jsonResp(422, renderRelayV2Error(relaySecretBlockedError('ack error_code blocked'), defaultRelayV2RenderContext('http')));
      }
      errorCode = String(errSan.value);
    }
    const rawNativeSessionId = asNonEmptyString(body.native_session_id, 256);
    let nativeSessionId: string | null = rawNativeSessionId;
    if (rawNativeSessionId !== null) {
      const nsidSan = relayV2Sanitize(rawNativeSessionId, sanOpts);
      if (!nsidSan.ok) {
        return jsonResp(422, renderRelayV2Error(relaySecretBlockedError('ack native_session_id blocked'), defaultRelayV2RenderContext('http')));
      }
      nativeSessionId = String(nsidSan.value);
    }
    const activationReceiptId = asNonEmptyString(body.activation_receipt_id, 160);
    for (const fName of ['activation_receipt_id', 'bundle_artifact_ref', 'transcript_artifact_ref', 'remote_ref_name'] as const) {
      const fVal = body[fName];
      if (typeof fVal === 'string' && fVal.length > 0) {
        const s = relayV2Sanitize(fVal, sanOpts);
        if (!s.ok || String(s.value) !== fVal) {
          return jsonResp(422, renderRelayV2Error(relaySecretBlockedError(`ack ${fName} blocked`), defaultRelayV2RenderContext('http')));
        }
      }
    }

    const txOut = store.runInImmediateTx(() => {
      const cmdRow = store
        .prepareStatement('SELECT * FROM relay_v2_commands WHERE command_id = ?')
        .get(commandId) as Record<string, unknown> | null;
      if (!cmdRow) {
        return { ok: false as const, status: 404 as const, code: 'command_not_found', message: 'Command not found' };
      }
      const cmd = mapCommandRow(cmdRow);

      if (FENCE_B_ACK_KINDS.has(cmd.kind)) {
        return applyFenceBAckInTx(store, this.ephemeralInjectedTokens, {
          grant,
          targetId,
          workerIncarnationId,
          sessionId,
          leaseEpoch,
          commandId,
          attemptToken: attemptToken ?? '',
          cmd,
          outcome,
          cleanReceipt,
          cleanResult,
          errorCode,
          nativeSessionId,
          body,
          nowMs,
          nowIso,
        });
      }
      if (FENCE_C_ACK_KINDS.has(cmd.kind)) {
        return applyFenceCAckInTx(store, {
          grant,
          targetId,
          workerIncarnationId,
          sessionId,
          leaseEpoch,
          commandId,
          attemptToken: attemptToken ?? undefined,
          cmd,
          outcome,
          cleanReceipt,
          cleanResult,
          errorCode,
          nativeSessionId,
          activationReceiptId: activationReceiptId ?? undefined,
          body,
          nowMs,
          nowIso,
        });
      }
      if (FENCE_D_ACK_KINDS.has(cmd.kind)) {
        return applyFenceDAckInTx(store, {
          grant,
          targetId,
          workerIncarnationId,
          sessionId,
          commandId,
          attemptToken: attemptToken ?? '',
          cmd,
          outcome,
          cleanReceipt,
          cleanResult,
          errorCode,
          body: cleanReconcileBody,
          nowMs,
          nowIso,
        });
      }
      return { ok: false as const, status: 400 as const, code: 'unsupported_command_kind', message: 'Unsupported command kind' };
    });

    if (!txOut.ok) {
      return jsonResp(txOut.status, { error: txOut.code, code: txOut.code, message: txOut.message });
    }
    this.opts.pubsub.notifySession(sessionId);
    for (const tid of txOut.wakeTargets) this.opts.pubsub.notifyTarget(tid);
    return jsonResp(200, {
      ok: true,
      command_id: commandId,
      outcome,
      session_status: txOut.sessionStatus,
      ...('handoffPhase' in txOut && txOut.handoffPhase ? { handoff_phase: txOut.handoffPhase } : {}),
    });
  }
}
