/**
 * Zero-dependency Hermes Gateway WebSocket (hermes-gateway-v1) driver for
 * GBrain Agent Relay v2 (Sections 1.1, 5.3, 9.2).
 *
 * Contract highlights:
 *   - Routes every outbound WebSocket connect through net-guard-v2 with D1
 *     loopback/tailnet posture and connect-time IP pinning.
 *   - Supports idempotent JSON-RPC 2.0 session.create(request_id),
 *     session.attach, session.prompt, session.interrupt, session.status,
 *     session.close, and optional local CLI attach-ticket minting via
 *     `hermes gateway attach --json` (spawned through src/core/spawn.ts with
 *     buildCleanHarnessEnv).
 *   - Supports form-only elicitation (supports_elicitation_form=true,
 *     supports_elicitation_url=false) and automatically declines URL-mode
 *     elicitation requests with an explicit notice.
 *   - Enforces once-only approvals with RFC 8785 JCS canonical_action_sha256
 *     verification and reconnect conflict detection, while advertising
 *     can_enforce_approvals=false (gateway hooks run unsandboxed in-process).
 *   - Routes all streaming deltas through the 16 KiB hold-back sanitizer.
 *
 * Strictly engine-free; zero external npm deps; zero src/relay/ imports.
 */
import { randomUUID } from 'node:crypto';
import { spawnSync } from '../../core/spawn.ts';
import { safeHexEqual } from '../../core/timing-safe.ts';
import { computeCanonicalApprovalEnvelope } from '../approvals.ts';
import { relaySteerModeError } from '../errors.ts';
import { RelayV2StreamSanitizer, relayV2Sanitize, type RelayV2SanitizeOpts } from '../sanitize.ts';
import type { RelayV2ApprovalActionKind } from '../types.ts';
import { buildCleanHarnessEnv } from './acp-stdio.ts';
import { connectPinnedWebSocket, normalizeGatewayApprovalAction, pushBoundedBootFrame, readPrivateGatewaySecretFile, validateGatewayApprovalResolve, redactGatewayUrlForDisplay, resolveAndPinGatewayTarget, type GatewayTransportPolicyOptions, type PinnedWebSocketHandle } from './gateway-transport.ts';
import { RELAY_V2_DEFAULT_APPROVAL_TIMEOUT_MS, appendCappedUtf8Text, clampEventPayload, locateExecutableBinary, type RelayV2ApprovalResolveInput, type RelayV2ApprovalResolveOutcome, type RelayV2DriverApprovalEvent, type RelayV2DriverDescriptor, type RelayV2DriverEmittedEvent, type RelayV2ManagedSession, type RelayV2SessionReconcileReport, type RelayV2SessionSteerResult } from './stream-helpers.ts';
import type { DriverApprovalResolution, DriverCapabilities, DriverCheckpointExport, DriverResumeRequest, DriverSessionHandle, DriverStartRequest, DriverSteerRequest, DriverSteerResult, NormalizedEventSink, ReconcileResult, SessionDriverAdapter } from './types.ts';

export const HERMES_GATEWAY_DRIVER_ID = 'hermes-gateway' as const;
export const HERMES_GATEWAY_HARNESS_ID = 'hermes' as const;
export const HERMES_GATEWAY_PROTOCOL_VERSION = 'hermes-gateway-v1' as const;
export const HERMES_GATEWAY_URL_ENV_VAR = 'GBRAIN_RELAY_V2_HERMES_GATEWAY_URL' as const;
export const HERMES_GATEWAY_TOKEN_ENV_VAR = 'GBRAIN_RELAY_V2_HERMES_GATEWAY_TOKEN' as const;
export const HERMES_GATEWAY_TOKEN_PATH_ENV_VAR = 'GBRAIN_RELAY_V2_HERMES_GATEWAY_TOKEN_PATH' as const;
export const HERMES_ATTACH_BIN_ENV_VAR = 'GBRAIN_RELAY_V2_HERMES_BIN' as const;

export interface HermesAttachTicket {
  url: string;
  ticket: string;
  expiresAt?: string;
}

export interface HermesGatewayProbeOptions {
  url?: string;
  token?: string;
  tokenFile?: string;
  disableEnvCredentialFallback?: boolean;
  useAttachCli?: boolean;
  overrideBin?: string;
  env?: Record<string, string | undefined>;
  policy?: GatewayTransportPolicyOptions;
  live?: boolean;
  timeoutMs?: number;
}

export interface HermesGatewayStartOptions {
  sessionId: string;
  cwd: string;
  targetId?: string;
  workspaceHandle?: string;
  leaseEpoch?: number;
  workerIncarnationId?: string;
  url?: string;
  token?: string;
  tokenFile?: string;
  disableEnvCredentialFallback?: boolean;
  useAttachCli?: boolean;
  overrideBin?: string;
  title?: string;
  initialPrompt?: string;
  nativeSessionIdToLoad?: string;
  idempotencyKey?: string;
  approvalTimeoutMs?: number;
  env?: Record<string, string | undefined>;
  extraAllowedEnvKeys?: readonly string[];
  policy?: GatewayTransportPolicyOptions;
  sanitizeOpts?: RelayV2SanitizeOpts;
  beforeEmitStdout?: () => boolean;
  timeoutMs?: number;
  onEvent: (event: RelayV2DriverEmittedEvent) => void;
  onApprovalRequest?: (req: RelayV2DriverApprovalEvent) => void;
  onApprovalConflict?: (info: { native_request_id: string; reason: string }) => void;
  onExit?: (info: { code: number | null; signal: NodeJS.Signals | null; fenced: boolean; transportOnly?: boolean }) => void;
}

export interface HermesGatewayDriverOptions {
  targetId?: string;
  url?: string;
  token?: string;
  tokenFile?: string;
  disableEnvCredentialFallback?: boolean;
  useAttachCli?: boolean;
  overrideBin?: string;
  approvalTimeoutMs?: number;
  env?: Record<string, string | undefined>;
  policy?: GatewayTransportPolicyOptions;
  timeoutMs?: number;
}

interface PendingRpcCall {
  resolve: (result: Record<string, unknown>) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  method: string;
}

interface PendingHermesApproval {
  nativeRequestId: string;
  rpcRequestId: string | number | null;
  actionKind: RelayV2ApprovalActionKind;
  canonicalActionSha256: string;
  isElicitation: boolean;
  timer: ReturnType<typeof setTimeout>;
}

function parseJsonRecord(raw: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch { // silent-read-ok: malformed JSON frame ignored cleanly
    return null;
  }
}

function resolveHermesGatewayUrl(opts: { url?: string; env?: Record<string, string | undefined> }): {
  url: string | null;
  source: 'override' | 'env' | 'missing';
} {
  if (opts.url && opts.url.trim().length > 0) {
    return { url: opts.url.trim(), source: 'override' };
  }
  const env = opts.env ?? process.env;
  const fromEnv = env[HERMES_GATEWAY_URL_ENV_VAR];
  if (typeof fromEnv === 'string' && fromEnv.trim().length > 0) {
    return { url: fromEnv.trim(), source: 'env' };
  }
  return { url: null, source: 'missing' };
}

export function resolveHermesGatewayToken(opts: { token?: string; tokenFile?: string; disableEnvCredentialFallback?: boolean; env?: Record<string, string | undefined> }): string | null {
  if (typeof opts.token === 'string' && opts.token.trim().length > 0) return opts.token.trim();
  if (opts.tokenFile && opts.tokenFile.trim().length > 0) return readPrivateGatewaySecretFile(opts.tokenFile.trim(), 'Hermes gateway token');
  if (opts.disableEnvCredentialFallback) return null;
  const env = opts.env ?? process.env;
  const tokenPath = env[HERMES_GATEWAY_TOKEN_PATH_ENV_VAR];
  if (typeof tokenPath === 'string' && tokenPath.trim().length > 0) return readPrivateGatewaySecretFile(tokenPath.trim(), 'Hermes gateway token');
  const rawTok = env[HERMES_GATEWAY_TOKEN_ENV_VAR];
  return typeof rawTok === 'string' && rawTok.trim().length > 0 ? rawTok.trim() : null;
}

/**
 * Mint a single-use Hermes Gateway attach ticket via `hermes gateway attach --json`.
 * Spawns through src/core/spawn.ts with buildCleanHarnessEnv (stripping GBRAIN_* secrets).
 */
export function mintHermesAttachTicket(opts: {
  env?: Record<string, string | undefined>;
  overrideBin?: string;
  cwd?: string;
  extraAllowedEnvKeys?: readonly string[];
  timeoutMs?: number;
} = {}): HermesAttachTicket {
  const located = locateExecutableBinary({
    defaultBin: 'hermes',
    defaultArgs: [],
    envBinVar: HERMES_ATTACH_BIN_ENV_VAR,
    env: opts.env,
    overrideBin: opts.overrideBin,
  });
  if (!located.available) {
    throw new Error('Hermes CLI not found for gateway attach ticket minting (checked ' + HERMES_ATTACH_BIN_ENV_VAR + ' and PATH)');
  }
  const cleanEnv = buildCleanHarnessEnv({
    harnessId: 'hermes',
    baseEnv: opts.env,
    extraAllowedKeys: opts.extraAllowedEnvKeys,
  });
  const res = spawnSync(located.command, [...located.args, 'gateway', 'attach', '--json'], {
    cwd: opts.cwd ?? process.cwd(),
    env: cleanEnv,
    encoding: 'utf8',
    timeout: opts.timeoutMs ?? 8_000,
    maxBuffer: 256 * 1024,
  });
  if (res.error) {
    throw new Error('Failed to spawn hermes gateway attach: ' + res.error.message);
  }
  if (res.status !== 0) {
    throw new Error('hermes gateway attach exited with code ' + String(res.status));
  }
  const parsed = parseJsonRecord((res.stdout ?? '').trim());
  const url = typeof parsed?.url === 'string' ? parsed.url.trim() : typeof parsed?.gateway_url === 'string' ? parsed.gateway_url.trim() : '';
  const ticket = typeof parsed?.ticket === 'string' ? parsed.ticket.trim() : typeof parsed?.token === 'string' ? parsed.token.trim() : '';
  if (!url || !ticket) {
    throw new Error('hermes gateway attach --json response missing url or ticket');
  }
  return {
    url,
    ticket,
    ...(typeof parsed?.expires_at === 'string' ? { expiresAt: parsed.expires_at } : {}),
  };
}

export async function probeHermesGatewayDriver(
  opts: HermesGatewayProbeOptions = {},
): Promise<RelayV2DriverDescriptor> {
  const { url, source } = resolveHermesGatewayUrl(opts);
  const baseDescriptor: RelayV2DriverDescriptor = {
    driver_id: HERMES_GATEWAY_DRIVER_ID,
    harness_id: HERMES_GATEWAY_HARNESS_ID,
    protocol: 'hermes-gateway-v1',
    protocol_version: HERMES_GATEWAY_PROTOCOL_VERSION,
    available: false,
    binary_path: url ? redactGatewayUrlForDisplay(url) : null,
    binary_source: source,
    supports_proven_mid_turn_steer: false,
    supports_queued_prompt: true,
    supports_interrupt_turn: true,
    supports_approvals: true,
    can_enforce_approvals: false,
    supports_elicitation_form: true,
    supports_elicitation_url: false,
    supports_native_resume: true,
    supports_session_load: true,
  };

  if (!url && !opts.useAttachCli) {
    return { ...baseDescriptor, probe_error: 'endpoint_not_configured' };
  }

  let effectiveUrl = url;
  let effectiveToken: string | null = null;
  try {
    effectiveToken = resolveHermesGatewayToken(opts);
  } catch (err) {
    return { ...baseDescriptor, probe_error: err instanceof Error ? err.message : String(err) };
  }

  if ((!effectiveUrl || !effectiveToken) && opts.useAttachCli) {
    if (effectiveToken && !effectiveUrl) {
      return { ...baseDescriptor, probe_error: 'hermes_attach_credential_mix_forbidden: cannot pair a preconfigured token with a dynamically minted attach URL' };
    }
    if (!opts.live) {
      const bin = locateExecutableBinary({ defaultBin: 'hermes', envBinVar: HERMES_ATTACH_BIN_ENV_VAR, env: opts.env, overrideBin: opts.overrideBin });
      if (!effectiveUrl) {
        return { ...baseDescriptor, available: bin.available, binary_path: bin.resolvedPath, binary_source: bin.source, ...(bin.available ? {} : { probe_error: 'hermes_binary_missing' }) };
      }
      if (!bin.available) return { ...baseDescriptor, probe_error: 'hermes_binary_missing' };
    } else {
      try {
        const resolved = resolveHermesEndpointAndCredential(effectiveUrl, effectiveToken, opts);
        effectiveUrl = resolved.url;
        effectiveToken = resolved.bearer;
      } catch (err) {
        return { ...baseDescriptor, probe_error: err instanceof Error ? err.message : String(err) };
      }
    }
  }

  if (!effectiveUrl) {
    return { ...baseDescriptor, probe_error: 'endpoint_not_configured' };
  }

  try {
    await resolveAndPinGatewayTarget(effectiveUrl, 'ws', {
      ...(opts.policy ?? {}),
      deadlineMs: Date.now() + (opts.timeoutMs ?? 5_000),
    });
  } catch (err) {
    return { ...baseDescriptor, probe_error: err instanceof Error ? err.message : String(err) };
  }

  if (!opts.live) {
    return { ...baseDescriptor, available: true, binary_path: redactGatewayUrlForDisplay(effectiveUrl) };
  }

  let ws: PinnedWebSocketHandle | null = null;
  try {
    ws = await connectPinnedWebSocket({
      url: effectiveUrl,
      protocols: [HERMES_GATEWAY_PROTOCOL_VERSION],
      headers: effectiveToken ? { Authorization: 'Bearer ' + effectiveToken } : {},
      ...(opts.policy ?? {}),
      timeoutMs: opts.timeoutMs ?? 6_000,
    });
    ws.close(1000, 'probe_complete');
    return { ...baseDescriptor, available: true, binary_path: redactGatewayUrlForDisplay(effectiveUrl) };
  } catch (err) {
    ws?.terminateSync();
    return { ...baseDescriptor, available: false, probe_error: err instanceof Error ? err.message : String(err) };
  }
}

function mapHermesActionKind(raw: unknown): RelayV2ApprovalActionKind {
  const s = typeof raw === 'string' ? raw.toLowerCase() : '';
  if (s === 'command' || s === 'shell' || s === 'exec') return 'command';
  if (s === 'file_change' || s === 'file' || s === 'edit') return 'file_change';
  if (s === 'mcp_tool' || s === 'tool') return 'mcp_tool';
  if (s === 'elicitation_form' || s === 'form') return 'elicitation_form';
  if (s === 'elicitation_url' || s === 'url') return 'elicitation_url';
  return 'permission';
}

export class HermesGatewaySession implements RelayV2ManagedSession {
  readonly sessionId: string;
  readonly harnessId = HERMES_GATEWAY_HARNESS_ID;
  readonly driverId = HERMES_GATEWAY_DRIVER_ID;
  readonly pid: number | null = null;
  readonly negotiatedProtocolVersion = HERMES_GATEWAY_PROTOCOL_VERSION;
  readonly pinnedIp: string;
  readonly createRequestId: string;
  readonly sessionDeduplicated: boolean;
  readonly cursorSupported: boolean;
  readonly supportsMidTurnSteer: boolean;

  private readonly targetId: string;
  private readonly workspaceHandle: string;
  private readonly leaseEpoch: number;
  private readonly workerIncarnationId: string;
  private readonly ws: PinnedWebSocketHandle;
  private readonly sanitizeOpts: RelayV2SanitizeOpts;
  private readonly beforeEmitStdout?: () => boolean;
  private readonly onEventCb: (ev: RelayV2DriverEmittedEvent) => void;
  private readonly onApprovalRequestCb?: (req: RelayV2DriverApprovalEvent) => void;
  private readonly onApprovalConflictCb?: (info: { native_request_id: string; reason: string }) => void;
  private readonly onExitCb?: (info: { code: number | null; signal: NodeJS.Signals | null; fenced: boolean; transportOnly?: boolean }) => void;
  private streamSanitizer: RelayV2StreamSanitizer;
  private readonly approvalTimeoutMs: number;
  private readonly timeoutMs: number;

  private _nativeSessionId: string;
  private _alive = true;
  private _runningTurn = false;
  private _turnStateUncertain = false;
  private _gracefullyStopped = false;
  private _fenced = false;
  private _transportDisconnected = false;
  private _exitNotified = false;
  private _ambiguousDisconnect = false;
  private _lastCompletedTurnId: string | null = null;
  private _pendingClientTurnId: string | null = null;
  private readonly _conflictedApprovalIds = new Set<string>();
  private _activeTurnId: string | null = null;
  private _activeItemId: string | null = null;
  private _lastStopReason: string | null = null;
  private _lastCursor: string | null = null;
  private _rpcSeq = 10;
  private _eventSeq = 0;
  private _turnText = { text: '', bytes: 0 };
  private readonly _pendingRpc = new Map<string, PendingRpcCall>();
  private readonly _pendingApprovals = new Map<string, PendingHermesApproval>();
  private _turnWaiters: Array<{ resolve: (v: { stopReason: string; turnId: string }) => void; reject: (e: Error) => void }> = [];

  constructor(params: {
    sessionId: string;
    targetId: string;
    workspaceHandle: string;
    leaseEpoch: number;
    workerIncarnationId: string;
    nativeSessionId: string;
    createRequestId: string;
    sessionDeduplicated: boolean;
    cursorSupported: boolean;
    supportsMidTurnSteer: boolean;
    ws: PinnedWebSocketHandle;
    sanitizeOpts: RelayV2SanitizeOpts;
    beforeEmitStdout?: () => boolean;
    approvalTimeoutMs: number;
    timeoutMs: number;
    initialRunningTurn?: boolean;
    initialActiveTurnId?: string | null;
    onEvent: (ev: RelayV2DriverEmittedEvent) => void;
    onApprovalRequest?: (req: RelayV2DriverApprovalEvent) => void;
    onApprovalConflict?: (info: { native_request_id: string; reason: string }) => void;
    onExit?: (info: { code: number | null; signal: NodeJS.Signals | null; fenced: boolean; transportOnly?: boolean }) => void;
  }) {
    this.sessionId = params.sessionId;
    this._runningTurn = Boolean(params.initialRunningTurn);
    if (params.initialActiveTurnId) this._activeTurnId = params.initialActiveTurnId;
    this.targetId = params.targetId;
    this.workspaceHandle = params.workspaceHandle;
    this.leaseEpoch = params.leaseEpoch;
    this.workerIncarnationId = params.workerIncarnationId;
    this._nativeSessionId = params.nativeSessionId;
    this.createRequestId = params.createRequestId;
    this.sessionDeduplicated = params.sessionDeduplicated;
    this.cursorSupported = params.cursorSupported;
    this.supportsMidTurnSteer = params.supportsMidTurnSteer;
    this.ws = params.ws;
    this.pinnedIp = params.ws.pinnedIp;
    this.sanitizeOpts = params.sanitizeOpts;
    this.beforeEmitStdout = params.beforeEmitStdout;
    this.approvalTimeoutMs = params.approvalTimeoutMs;
    this.timeoutMs = params.timeoutMs;
    this.onEventCb = params.onEvent;
    this.onApprovalRequestCb = params.onApprovalRequest;
    this.onApprovalConflictCb = params.onApprovalConflict;
    this.onExitCb = params.onExit;
    this.streamSanitizer = new RelayV2StreamSanitizer(params.sanitizeOpts);

    this.ws.setHandlers({
      onMessage: (text) => this.handleWireMessage(text),
      onClose: () => this.handleSocketClosed(),
      onError: () => this.handleSocketClosed(),
    });
  }

  get nativeSessionId(): string | null { return this._nativeSessionId; }
  get isAlive(): boolean { return this._alive; }
  get isRunningTurn(): boolean { return this._runningTurn; }
  get lastCursor(): string | null { return this._lastCursor; }

  replayBufferedMessages(messages: readonly string[]): void {
    for (const m of messages) this.handleWireMessage(m);
  }

  private nextEventId(prefix: string): string {
    this._eventSeq += 1;
    return prefix + '_' + randomUUID().replace(/-/g, '');
  }

  private emitNormalized(ev: Omit<RelayV2DriverEmittedEvent, 'event_id' | 'ts'> & { event_id?: string }): void {
    if (this._fenced) return;
    if (this.beforeEmitStdout && !this.beforeEmitStdout()) {
      this.killImmediateSync('self_fence_before_emit');
      return;
    }
    const sanitized = relayV2Sanitize(ev.payload, this.sanitizeOpts);
    const isRedacted = !sanitized.ok || Boolean(ev.redacted);
    const payload = sanitized.ok
      ? clampEventPayload(ev.kind, sanitized.value as Record<string, unknown>, isRedacted)
      : {};
    this.onEventCb({
      event_id: ev.event_id ?? this.nextEventId('hgw'),
      ts: new Date().toISOString(),
      kind: ev.kind,
      turn_id: ev.turn_id ?? this._activeTurnId,
      item_id: ev.item_id ?? this._activeItemId,
      ...(isRedacted ? { redacted: true } : {}),
      payload,
    });
  }

  private sendRpc(method: string, params: Record<string, unknown>, timeoutMs?: number): Promise<Record<string, unknown>> {
    if (!this._alive || !this.ws.isOpen) {
      return Promise.reject(new Error('HermesGatewaySession WebSocket is not open'));
    }
    const id = 'hgw_' + (++this._rpcSeq);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this._pendingRpc.delete(id);
        const err = new Error('Hermes Gateway RPC timed out: ' + method) as Error & { deliveryUncertain?: boolean };
        err.deliveryUncertain = true;
        reject(err);
      }, timeoutMs ?? this.timeoutMs);
      timer.unref?.();
      this._pendingRpc.set(id, { resolve, reject, timer, method });
      try {
        this.ws.sendText(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
      } catch (err) {
        clearTimeout(timer);
        this._pendingRpc.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private finishActiveTurn(stopReason: string, finalText?: string): void {
    if (!this._runningTurn && this._turnText.bytes === 0 && finalText === undefined) return;
    const turnId = this._activeTurnId ?? 'turn_' + (this._eventSeq + 1);
    const itemId = this._activeItemId ?? 'msg_' + turnId;
    const tail = this.streamSanitizer.finish();
    if (tail.emit.length > 0) {
      appendCappedUtf8Text(this._turnText, tail.emit);
      this.emitNormalized({
        kind: 'message.delta',
        turn_id: turnId,
        item_id: itemId,
        redacted: tail.redacted || undefined,
        payload: { text: tail.emit },
      });
    } else if (tail.redacted) {
      this.emitNormalized({
        kind: 'message.delta',
        turn_id: turnId,
        item_id: itemId,
        redacted: true,
        payload: { redacted: true },
      });
    }
    const completeText = finalText !== undefined && this._turnText.bytes === 0 ? finalText : this._turnText.text;
    const fullyRedacted = tail.redacted && completeText.length === 0;
    this.emitNormalized({
      kind: 'message.complete',
      turn_id: turnId,
      item_id: itemId,
      redacted: fullyRedacted || undefined,
      payload: { text: completeText, stop_reason: stopReason },
    });
    this._turnText = { text: '', bytes: 0 };
    this.streamSanitizer = new RelayV2StreamSanitizer(this.sanitizeOpts);
    this._runningTurn = false;
    this._turnStateUncertain = false;
    this._lastCompletedTurnId = turnId;
    this._activeTurnId = null;
    this._activeItemId = null;
    this._lastStopReason = stopReason;
    this.emitNormalized({
      kind: 'session.state',
      turn_id: turnId,
      item_id: null,
      payload: { status: 'idle', stop_reason: stopReason },
    });
    const waiters = this._turnWaiters.splice(0, this._turnWaiters.length);
    for (const w of waiters) w.resolve({ stopReason, turnId });
  }

  private beginTurn(turnId: string | null, itemId?: string | null, clientPending = false): void {
    this._turnText = { text: '', bytes: 0 };
    this.streamSanitizer = new RelayV2StreamSanitizer(this.sanitizeOpts);
    this._activeTurnId = turnId;
    this._activeItemId = itemId ?? null;
    this._pendingClientTurnId = clientPending ? turnId : null;
    this._runningTurn = true;
    this._turnStateUncertain = false;
  }

  private handleApprovalOrElicitation(rpcId: string | number | null, params: Record<string, unknown>, isElicitation: boolean): void {
    const nativeRequestId =
      typeof params.request_id === 'string'
        ? params.request_id
        : typeof params.id === 'string'
          ? params.id
          : rpcId !== null
            ? String(rpcId)
            : 'req_' + randomUUID().slice(0, 12);
    const rawMode = typeof params.mode === 'string' ? params.mode.toLowerCase() : '';
    const actionKind = isElicitation
      ? (rawMode === 'url' ? 'elicitation_url' : 'elicitation_form')
      : mapHermesActionKind(params.action_kind ?? params.kind);

    // Spec 1.1: Hermes Gateway supports form-only elicitation; URL-mode elicitation is declined.
    if (actionKind === 'elicitation_url') {
      try {
        if (rpcId !== null) {
          this.ws.sendText(JSON.stringify({ jsonrpc: '2.0', id: rpcId, result: { action: 'decline', reason: 'url_elicitation_unsupported' } }));
        } else {
          this.ws.sendText(JSON.stringify({
            jsonrpc: '2.0',
            method: 'elicitation.respond',
            params: { session_id: this._nativeSessionId, request_id: nativeRequestId, action: 'decline', reason: 'url_elicitation_unsupported' },
          }));
        }
      } catch { /* silent-read-ok: socket may have closed before decline flush */ }
      this.emitNormalized({
        kind: 'notice',
        payload: {
          code: 'hermes_url_elicitation_declined',
          request_id: nativeRequestId,
          message: 'Declined URL-mode elicitation request; Hermes Gateway driver supports form-only elicitation.',
        },
      });
      return;
    }

    const sendBestEffortDeny = (targetRpcId: string | number | null, reason: string) => {
      try {
        if (targetRpcId !== null) {
          this.ws.sendText(JSON.stringify({ jsonrpc: '2.0', id: targetRpcId, result: isElicitation ? { action: 'decline', reason } : { decision: 'deny', reason } }));
        } else {
          this.ws.sendText(JSON.stringify({
            jsonrpc: '2.0',
            method: isElicitation ? 'elicitation.respond' : 'session.approval_resolve',
            params: { session_id: this._nativeSessionId, request_id: nativeRequestId, decision: 'deny', reason },
          }));
        }
      } catch { /* silent-read-ok: socket may already be closed */ }
    };

    if (this._conflictedApprovalIds.has(nativeRequestId)) {
      sendBestEffortDeny(rpcId, 'approval_conflict');
      this.emitNormalized({ kind: 'error', payload: { code: 'approval_conflict', native_request_id: nativeRequestId } });
      return;
    }

    const rawFormSchema = params.form_schema && typeof params.form_schema === 'object' && !Array.isArray(params.form_schema)
      ? (params.form_schema as Record<string, unknown>)
      : params.schema && typeof params.schema === 'object' && !Array.isArray(params.schema)
        ? (params.schema as Record<string, unknown>)
        : undefined;

    let rawAction: Record<string, unknown>;
    let canonicalSha: string;
    let cleanTitle: string;
    let cleanSummary: string | undefined;
    let cleanFormSchema: Record<string, unknown> | undefined;
    try {
      if (rawFormSchema) {
        const fsSan = relayV2Sanitize(rawFormSchema, this.sanitizeOpts);
        if (!fsSan.ok) throw new Error('approval_form_schema_secret_blocked');
        cleanFormSchema = fsSan.value as Record<string, unknown>;
      }
      const normalizedAction = normalizeGatewayApprovalAction(actionKind, params, cleanFormSchema);
      const envelope = computeCanonicalApprovalEnvelope({
        session_id: this.sessionId,
        target_id: this.targetId,
        workspace_handle: this.workspaceHandle,
        lease_epoch: this.leaseEpoch,
        worker_incarnation_id: this.workerIncarnationId,
        native_request_id: nativeRequestId,
        action_kind: actionKind,
        action: normalizedAction,
        sanitizeOpts: this.sanitizeOpts,
      });
      rawAction = envelope.action;
      canonicalSha = envelope.canonical_action_sha256;
      const rawTitle = typeof params.title === 'string' ? params.title : isElicitation ? 'Hermes form elicitation' : 'Hermes approval request';
      const rawSummary = typeof params.summary === 'string' ? params.summary : typeof params.message === 'string' ? params.message : undefined;
      const tSan = relayV2Sanitize({ title: rawTitle, ...(rawSummary !== undefined ? { summary: rawSummary } : {}) }, this.sanitizeOpts);
      if (!tSan.ok) throw new Error('approval_display_secret_blocked');
      const tv = tSan.value as { title: string; summary?: string };
      cleanTitle = tv.title;
      cleanSummary = tv.summary;
    } catch (err) {
      sendBestEffortDeny(rpcId, 'approval_canonicalization_failed');
      this.emitNormalized({
        kind: 'error',
        payload: { code: 'approval_canonicalization_failed', native_request_id: nativeRequestId, detail: err instanceof Error ? err.message : String(err) },
      });
      return;
    }

    const existing = this._pendingApprovals.get(nativeRequestId);
    if (existing) {
      if (safeHexEqual(existing.canonicalActionSha256, canonicalSha)) {
        return;
      }
      clearTimeout(existing.timer);
      this._pendingApprovals.delete(nativeRequestId);
      this._conflictedApprovalIds.add(nativeRequestId);
      sendBestEffortDeny(existing.rpcRequestId, 'approval_conflict');
      if (rpcId !== existing.rpcRequestId) sendBestEffortDeny(rpcId, 'approval_conflict');
      this.onApprovalConflictCb?.({ native_request_id: nativeRequestId, reason: 'canonical_action_sha256_conflict' });
      this.emitNormalized({
        kind: 'error',
        payload: { code: 'approval_conflict', native_request_id: nativeRequestId },
      });
      return;
    }

    const expiresAt = typeof params.expires_at === 'string'
      ? params.expires_at
      : new Date(Date.now() + this.approvalTimeoutMs).toISOString();
    const timer = setTimeout(() => {
      const live = this._pendingApprovals.get(nativeRequestId);
      if (!live) return;
      this._pendingApprovals.delete(nativeRequestId);
      sendBestEffortDeny(live.rpcRequestId, 'approval_timeout');
    }, this.approvalTimeoutMs);
    timer.unref?.();

    this._pendingApprovals.set(nativeRequestId, {
      nativeRequestId,
      rpcRequestId: rpcId,
      actionKind,
      canonicalActionSha256: canonicalSha,
      isElicitation,
      timer,
    });

    this.onApprovalRequestCb?.({
      native_request_id: nativeRequestId,
      action_kind: actionKind,
      action: rawAction,
      canonical_action_sha256: canonicalSha,
      display_title: cleanTitle,
      ...(cleanSummary !== undefined ? { display_summary: cleanSummary } : {}),
      ...(cleanFormSchema ? { form_schema: cleanFormSchema } : {}),
      expires_at: expiresAt,
      turn_id: this._activeTurnId,
      item_id: this._activeItemId,
    });
  }

  private handleWireMessage(rawText: string): void {
    if (!this._alive || this._fenced) return;
    if (this.beforeEmitStdout && !this.beforeEmitStdout()) {
      this.killImmediateSync('self_fence_ws');
      return;
    }
    const msg = parseJsonRecord(rawText);
    if (!msg) return;

    // JSON-RPC response to one of our pending outbound calls
    if (msg.id !== undefined && msg.method === undefined) {
      const key = String(msg.id);
      const pending = this._pendingRpc.get(key);
      if (!pending) return;
      this._pendingRpc.delete(key);
      clearTimeout(pending.timer);
      if (msg.error && typeof msg.error === 'object') {
        const errObj = msg.error as Record<string, unknown>;
        const code = errObj.code !== undefined ? '[' + String(errObj.code) + '] ' : '';
        pending.reject(new Error(code + String(errObj.message ?? 'hermes_rpc_error')));
      } else {
        const res = msg.result && typeof msg.result === 'object' && !Array.isArray(msg.result)
          ? (msg.result as Record<string, unknown>)
          : {};
        pending.resolve(res);
      }
      return;
    }

    const method = typeof msg.method === 'string' ? msg.method : '';
    const params = msg.params && typeof msg.params === 'object' && !Array.isArray(msg.params)
      ? (msg.params as Record<string, unknown>)
      : {};
    const foundSids = new Set<string>();
    const addSid = (o: unknown) => {
      if (!o || typeof o !== 'object' || Array.isArray(o)) return;
      const r = o as Record<string, unknown>;
      for (const k of ['session_id', 'sessionId', 'sessionID']) {
        if (typeof r[k] === 'string' && (r[k] as string).length > 0) foundSids.add(r[k] as string);
      }
    };
    addSid(params); addSid(params.request); addSid(params.approval);
    if (foundSids.size !== 1 || !foundSids.has(this._nativeSessionId)) return;
    if (typeof params.cursor === 'string') this._lastCursor = params.cursor;

    if (method === 'session.approval_request') {
      const rpcId = typeof msg.id === 'string' || typeof msg.id === 'number' ? msg.id : null;
      this.handleApprovalOrElicitation(rpcId, params, false);
      return;
    }
    if (method === 'elicitation.request' || method === 'elicitation/create') {
      const rpcId = typeof msg.id === 'string' || typeof msg.id === 'number' ? msg.id : null;
      this.handleApprovalOrElicitation(rpcId, params, true);
      return;
    }

    const evKind = method === 'session.event' && typeof params.kind === 'string' ? params.kind : method;
    if (evKind === 'message.delta' || evKind === 'session.delta') {
      const delta = typeof params.text === 'string' ? params.text : typeof params.delta === 'string' ? params.delta : '';
      const inTurn = typeof params.turn_id === 'string' ? params.turn_id : null;
      const inItem = typeof params.item_id === 'string' ? params.item_id : null;
      const adoptingClientTurn = Boolean(inTurn && this._pendingClientTurnId && this._activeTurnId === this._pendingClientTurnId);
      if (!this._runningTurn || (inTurn && this._activeTurnId && inTurn !== this._activeTurnId && !adoptingClientTurn)) {
        this.beginTurn(inTurn ?? this._activeTurnId, inItem);
      } else {
        if (inTurn) { this._activeTurnId = inTurn; this._pendingClientTurnId = null; }
        if (inItem) this._activeItemId = inItem;
      }
      if (delta.length > 0) {
        const pushed = this.streamSanitizer.push(delta);
        if (pushed.emit.length > 0) {
          appendCappedUtf8Text(this._turnText, pushed.emit);
          this.emitNormalized({
            kind: 'message.delta',
            redacted: pushed.redacted || undefined,
            payload: { text: pushed.emit },
          });
        } else if (pushed.redacted) {
          this.emitNormalized({
            kind: 'message.delta',
            redacted: true,
            payload: { redacted: true },
          });
        }
      }
      return;
    }

    if (evKind === 'tool.start' || evKind === 'tool.update' || evKind === 'tool.result') {
      this.emitNormalized({
        kind: evKind,
        payload: {
          tool_name: typeof params.tool_name === 'string' ? params.tool_name : typeof params.tool === 'string' ? params.tool : 'tool',
          ...(typeof params.call_id === 'string' ? { call_id: params.call_id } : {}),
          ...(typeof params.output === 'string' ? { output: params.output } : {}),
          ...(typeof params.text === 'string' ? { text: params.text } : {}),
        },
      });
      return;
    }

    if (evKind === 'message.complete' || evKind === 'turn.completed' || evKind === 'session.idle') {
      const stopReason = typeof params.stop_reason === 'string' ? params.stop_reason : 'end_turn';
      const finalText = typeof params.text === 'string' ? params.text : undefined;
      this.finishActiveTurn(stopReason, finalText);
      return;
    }

    if (evKind === 'session.error' || evKind === 'error') {
      const errMsg = typeof params.message === 'string' ? params.message : 'hermes_gateway_error';
      this.emitNormalized({ kind: 'error', payload: { message: errMsg } });
      this._turnText = { text: '', bytes: 0 };
      this.streamSanitizer = new RelayV2StreamSanitizer(this.sanitizeOpts);
      this._runningTurn = false;
      this._lastStopReason = 'error';
      const waiters = this._turnWaiters.splice(0, this._turnWaiters.length);
      for (const w of waiters) w.reject(new Error(errMsg));
    }
  }

  private handleSocketClosed(): void {
    if (this._gracefullyStopped || this._fenced || this._exitNotified) return;
    if (this._pendingRpc.size > 0) {
      for (const call of this._pendingRpc.values()) {
        if (call.method === 'session.prompt' || call.method === 'session.steer') {
          this._ambiguousDisconnect = true;
        }
        clearTimeout(call.timer);
        const err = new Error('Hermes Gateway WebSocket closed while awaiting ' + call.method) as Error & { deliveryUncertain?: boolean };
        err.deliveryUncertain = true;
        call.reject(err);
      }
      this._pendingRpc.clear();
    }
    for (const apr of this._pendingApprovals.values()) clearTimeout(apr.timer);
    this._pendingApprovals.clear();
    this._transportDisconnected = !this._fenced;
    this._alive = false;
    this._runningTurn = false;
    this.notifyExit(null, this._fenced, !this._fenced);
  }

  private notifyExit(signal: NodeJS.Signals | null, fenced: boolean, transportOnly = false): void {
    if (this._exitNotified) return;
    this._exitNotified = true;
    const waiters = this._turnWaiters.splice(0, this._turnWaiters.length);
    for (const w of waiters) w.reject(new Error('HermesGatewaySession closed'));
    this.onExitCb?.({ code: fenced ? null : 0, signal, fenced, ...(transportOnly ? { transportOnly: true } : {}) });
  }

  async startInitialPrompt(text: string, opts: { turnId?: string; timeoutMs?: number } = {}): Promise<void> {
    if (!this._alive) throw new Error('HermesGatewaySession is closed');
    const reqId = opts.turnId ?? 'req_' + randomUUID().slice(0, 12);
    this._turnText = { text: '', bytes: 0 };
    this.streamSanitizer = new RelayV2StreamSanitizer(this.sanitizeOpts);
    this._activeTurnId = reqId;
    this._activeItemId = 'msg_' + reqId;
    this._runningTurn = true;
    this.emitNormalized({
      kind: 'session.state',
      turn_id: reqId,
      item_id: null,
      payload: { status: 'running', native_session_id: this._nativeSessionId },
    });
    try {
      const res = await this.sendRpc(
        'session.prompt',
        { session_id: this._nativeSessionId, text, request_id: reqId, mode: 'auto' },
        opts.timeoutMs,
      );
      if (typeof res.turn_id === 'string' && this._runningTurn) this._activeTurnId = res.turn_id;
    } catch (err) {
      this._runningTurn = false;
      if (this._ambiguousDisconnect || (err as { deliveryUncertain?: boolean } | null)?.deliveryUncertain) {
        this._turnStateUncertain = true;
      }
      throw err;
    }
  }

  async sendPromptTurn(
    text: string,
    opts: { turnId?: string; timeoutMs?: number } = {},
  ): Promise<{ stopReason: string; turnId: string }> {
    const waitMs = opts.timeoutMs ?? 60_000;
    const cancelRef: { fn?: () => void } = {};
    const turnDone = new Promise<{ stopReason: string; turnId: string }>((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this._turnWaiters.findIndex((w) => w.resolve === wrappedResolve);
        if (idx >= 0) this._turnWaiters.splice(idx, 1);
        reject(new Error('Hermes Gateway prompt turn timed out'));
      }, waitMs);
      timer.unref?.();
      const wrappedResolve = (v: { stopReason: string; turnId: string }) => { clearTimeout(timer); resolve(v); };
      const wrappedReject = (e: Error) => { clearTimeout(timer); reject(e); };
      this._turnWaiters.push({ resolve: wrappedResolve, reject: wrappedReject });
      cancelRef.fn = () => {
        clearTimeout(timer);
        const idx = this._turnWaiters.findIndex((w) => w.resolve === wrappedResolve);
        if (idx >= 0) this._turnWaiters.splice(idx, 1);
      };
    });
    turnDone.catch(() => { /* silent-read-ok: prevents unhandledRejection when startInitialPrompt throws before awaiting turnDone */ });
    try {
      await this.startInitialPrompt(text, opts);
    } catch (err) {
      cancelRef.fn?.();
      throw err;
    }
    return await turnDone;
  }

  async steer(
    message: string,
    mode: 'auto' | 'immediate' | 'steer_now' | 'queue' | 'interrupt_and_steer' = 'auto',
    opts: { waitForTurnCompletion?: boolean; turnId?: string; expectedTurnId?: string; timeoutMs?: number } = {},
  ): Promise<RelayV2SessionSteerResult> {
    if (!this._alive) {
      return { delivery_state: 'rejected', confirmed: false, error: 'session_closed' };
    }
    const reqId = opts.turnId ?? 'req_' + randomUUID().slice(0, 12);
    if (mode === 'steer_now' || mode === 'immediate') {
      if (!this.supportsMidTurnSteer) {
        return { delivery_state: 'rejected', confirmed: false, error: 'steer_now_unsupported' };
      }
      try {
        const res = await this.sendRpc(
          'session.steer',
          {
            session_id: this._nativeSessionId,
            text: message,
            request_id: reqId,
            ...(opts.expectedTurnId ? { expected_turn_id: opts.expectedTurnId } : {}),
          },
          opts.timeoutMs,
        );
        const turnId = typeof res.turn_id === 'string' ? res.turn_id : this._activeTurnId ?? reqId;
        return { delivery_state: 'applied', confirmed: true, outcome: 'steered_mid_turn', turn_id: turnId, receipt_id: reqId };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const uncertain = this._ambiguousDisconnect || Boolean((err as { deliveryUncertain?: boolean } | null)?.deliveryUncertain);
        if (uncertain) {
          return { delivery_state: 'outcome_unknown', confirmed: false, error: this._ambiguousDisconnect ? 'ambiguous_disconnect_reconciling' : msg };
        }
        return { delivery_state: 'rejected', confirmed: false, error: msg };
      }
    }

    if (mode === 'interrupt_and_steer') {
      if (this._runningTurn) {
        const ok = await this.interruptTurn(opts.timeoutMs);
        if (!ok) {
          return { delivery_state: 'rejected', confirmed: false, error: 'interrupt_failed' };
        }
      }
      this.beginTurn(reqId, null, true);
      try {
        const res = await this.sendRpc(
          'session.prompt',
          { session_id: this._nativeSessionId, text: message, request_id: reqId, mode: 'interrupt_and_steer' },
          opts.timeoutMs,
        );
        const turnId = typeof res.turn_id === 'string' ? res.turn_id : reqId;
        if (this._runningTurn && this._activeTurnId === reqId) {
          this._activeTurnId = turnId;
          this._activeItemId = 'msg_' + turnId;
        }
        return { delivery_state: 'applied', confirmed: true, outcome: 'steered_mid_turn', turn_id: turnId, receipt_id: reqId };
      } catch (err) {
        this._runningTurn = false;
        const uncertain = this._ambiguousDisconnect || Boolean((err as { deliveryUncertain?: boolean } | null)?.deliveryUncertain);
        if (uncertain) this._turnStateUncertain = true;
        return { delivery_state: uncertain ? 'outcome_unknown' : 'rejected', confirmed: false, error: err instanceof Error ? err.message : String(err) };
      }
    }

    const startedIdle = !this._runningTurn;
    if (startedIdle) this.beginTurn(reqId, null, true);
    try {
      const res = await this.sendRpc(
        'session.prompt',
        { session_id: this._nativeSessionId, text: message, request_id: reqId, mode },
        opts.timeoutMs,
      );
      const status = typeof res.status === 'string' ? res.status : 'running';
      const turnId = typeof res.turn_id === 'string' ? res.turn_id : reqId;
      if (status === 'queued') {
        if (startedIdle && this._activeTurnId === reqId && this._turnText.bytes === 0) this._runningTurn = false;
        return { delivery_state: 'applied', confirmed: true, outcome: 'accepted_queued', turn_id: turnId, receipt_id: reqId };
      }
      if (!this._runningTurn && this._lastCompletedTurnId !== turnId) {
        this.beginTurn(turnId);
      } else if (this._runningTurn && this._activeTurnId === reqId) {
        this._activeTurnId = turnId;
        this._activeItemId = 'msg_' + turnId;
      }
      return { delivery_state: 'applied', confirmed: true, outcome: 'started_new_turn', turn_id: turnId, receipt_id: reqId };
    } catch (err) {
      if (startedIdle && this._activeTurnId === reqId && this._turnText.bytes === 0) this._runningTurn = false;
      const uncertain = this._ambiguousDisconnect || Boolean((err as { deliveryUncertain?: boolean } | null)?.deliveryUncertain);
      if (uncertain) this._turnStateUncertain = true;
      return { delivery_state: uncertain ? 'outcome_unknown' : 'rejected', confirmed: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async interruptTurn(timeoutMs?: number): Promise<boolean> {
    if (!this._alive || !this.ws.isOpen) return false;
    try {
      await this.sendRpc(
        'session.interrupt',
        { session_id: this._nativeSessionId, ...(this._activeTurnId ? { turn_id: this._activeTurnId } : {}) },
        timeoutMs ?? 5_000,
      );
      this._runningTurn = false;
      this._turnStateUncertain = false;
      return true;
    } catch { // silent-read-ok: interrupt failure reported cleanly as false
      return false;
    }
  }

  async resolveApprovalDetailed(input: RelayV2ApprovalResolveInput): Promise<RelayV2ApprovalResolveOutcome> {
    if (this._conflictedApprovalIds.has(input.nativeRequestId)) return { ok: false, error: 'approval_conflict' };
    const pending = this._pendingApprovals.get(input.nativeRequestId);
    if (!pending) return { ok: false, error: 'approval_not_found_or_already_resolved' };
    const verdict = validateGatewayApprovalResolve(input.decision, pending.canonicalActionSha256, input.canonicalActionSha256);
    if (!verdict.ok) return verdict;
    if (!this._alive || !this.ws.isOpen) return { ok: false, error: 'approval_transport_gone' };
    clearTimeout(pending.timer);
    this._pendingApprovals.delete(input.nativeRequestId);
    const approved = verdict.approved;
    try {
      if (pending.rpcRequestId !== null) {
        this.ws.sendText(JSON.stringify({
          jsonrpc: '2.0', id: pending.rpcRequestId,
          result: pending.isElicitation
            ? { action: approved ? 'accept' : 'decline', ...(input.formValues ? { content: input.formValues } : {}) }
            : { decision: approved ? 'approve' : 'deny', ...(input.note ? { note: input.note } : {}) },
        }));
        if (!this.ws.isOpen) return { ok: false, outcomeUnknown: true, error: 'approval_delivery_unconfirmed' };
        return { ok: true };
      }
      await this.sendRpc(pending.isElicitation ? 'elicitation.respond' : 'session.approval_resolve', {
        session_id: this._nativeSessionId, request_id: input.nativeRequestId, decision: approved ? 'approve' : 'deny',
        ...(input.formValues ? { form_values: input.formValues } : {}), ...(input.note ? { note: input.note } : {}),
      });
      return { ok: true };
    } catch (err) {
      const e = err as Error & { deliveryUncertain?: boolean };
      if (e.deliveryUncertain || !this.ws.isOpen) return { ok: false, outcomeUnknown: true, error: 'approval_delivery_unconfirmed' };
      return { ok: false, error: e.message || 'approval_resolve_rejected' };
    }
  }

  async reconcileWithServer(commandIdempotencyKey: string | null = null): Promise<ReconcileResult> {
    if (!this._alive || !this.ws.isOpen) return { outcome: 'native_unconfirmable', native_session_id: this._nativeSessionId, detail: 'socket_closed' };
    try {
      const res = await this.sendRpc('session.status', { session_id: this._nativeSessionId, ...(commandIdempotencyKey ? { request_id: commandIdempotencyKey } : {}) });
      const st = typeof res.status === 'string' ? res.status : '';
      if (st === 'not_found') { this._turnStateUncertain = false; this._ambiguousDisconnect = false; this._runningTurn = false; return { outcome: 'native_not_found', native_session_id: this._nativeSessionId }; }
      if (st === 'running') {
        this._turnStateUncertain = false; this._ambiguousDisconnect = false; this._runningTurn = true;
        const matched = Boolean(commandIdempotencyKey && (res.request_applied === true || res.active_request_id === commandIdempotencyKey));
        return { outcome: 'native_running', native_session_id: this._nativeSessionId, ...(matched ? { command_confirmed: true } : {}) };
      }
      if (st === 'idle') {
        this._turnStateUncertain = false; this._ambiguousDisconnect = false; this._runningTurn = false;
        if (commandIdempotencyKey) {
          if (typeof res.request_applied === 'boolean') return { outcome: res.request_applied ? 'native_idle_applied' : 'native_idle_not_applied', native_session_id: this._nativeSessionId, command_confirmed: true };
          return { outcome: 'native_unconfirmable', native_session_id: this._nativeSessionId, detail: 'missing_request_applied' };
        }
        return { outcome: 'native_idle_applied', native_session_id: this._nativeSessionId };
      }
      return { outcome: 'native_unconfirmable', native_session_id: this._nativeSessionId };
    } catch (err) {
      return {
        outcome: 'native_unconfirmable',
        native_session_id: this._nativeSessionId,
        detail: err instanceof Error ? err.message : String(err),
      };
    }
  }

  reconcile(): RelayV2SessionReconcileReport {
    return {
      outcome: this._ambiguousDisconnect || this._transportDisconnected || this._turnStateUncertain
        ? 'native_unconfirmable'
        : !this._alive
          ? 'native_not_found'
          : this._runningTurn
            ? 'native_running'
            : this._lastStopReason
              ? 'native_idle_applied'
              : 'native_unconfirmable',
      native_session_id: this._nativeSessionId,
      pid: null,
      active_turn_id: this._activeTurnId,
      last_stop_reason: this._lastStopReason,
    };
  }

  private rejectPendingRpcs(reason: string): void {
    for (const call of this._pendingRpc.values()) {
      clearTimeout(call.timer);
      const err = new Error(reason) as Error & { deliveryUncertain?: boolean };
      err.deliveryUncertain = true;
      call.reject(err);
    }
    this._pendingRpc.clear();
    for (const apr of this._pendingApprovals.values()) clearTimeout(apr.timer);
    this._pendingApprovals.clear();
  }

  async stopGraceful(graceMs = 3_000): Promise<{ stopped: boolean; exitCode: number | null; signal: NodeJS.Signals | null }> {
    if (!this._alive) {
      return { stopped: !this._transportDisconnected, exitCode: this._transportDisconnected ? null : 0, signal: null };
    }
    if (!this.ws.isOpen) return { stopped: false, exitCode: null, signal: null };
    try {
      const closeRes = await this.sendRpc('session.close', { session_id: this._nativeSessionId }, Math.min(graceMs, 2_000));
      if (closeRes.closed === false) return { stopped: false, exitCode: null, signal: null };
    } catch { // silent-read-ok: rejected/timed-out close reported explicitly as unconfirmed stop
      return { stopped: false, exitCode: null, signal: null };
    }
    this._gracefullyStopped = true;
    this._alive = false;
    this._runningTurn = false;
    this._turnStateUncertain = false;
    this.rejectPendingRpcs('HermesGatewaySession stopped');
    this.notifyExit(null, false, false);
    this.ws.close(1000, 'session_stopped');
    return { stopped: true, exitCode: 0, signal: null };
  }

  disposeLocalTransport(): void {
    this._transportDisconnected = true;
    this._alive = false;
    this._runningTurn = false;
    this.rejectPendingRpcs('HermesGatewaySession transport disposed');
    this.notifyExit(null, false, true);
    this.ws.terminateSync();
  }

  killImmediateSync(_reason?: string): void {
    this._fenced = true;
    this._transportDisconnected = true;
    this._alive = false;
    this._runningTurn = false;
    try { if (this.ws.isOpen) this.ws.sendText(JSON.stringify({ jsonrpc: '2.0', id: 'hgw_fence_' + (++this._rpcSeq), method: 'session.interrupt', params: { session_id: this._nativeSessionId } })); } catch { /* silent-read-ok: best-effort interrupt before fence */ }
    this.rejectPendingRpcs('HermesGatewaySession fenced');
    this.notifyExit('SIGKILL', true, true);
    this.ws.terminateSync();
  }
}

function sendHandshakeRpc(
  ws: PinnedWebSocketHandle,
  id: string,
  method: string,
  params: Record<string, unknown>,
  timeoutMs: number,
): Promise<{ result: Record<string, unknown>; buffered: string[] }> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const bufferedNotifications: string[] = [];
    const bufState = { bytes: 0 };
    const pushBuf = (raw: string): boolean => {
      try { pushBoundedBootFrame(bufferedNotifications, bufState, raw); return true; } catch (err) {
        if (!settled) { settled = true; clearTimeout(timer); reject(err instanceof Error ? err : new Error(String(err))); }
        ws.terminateSync();
        return false;
      }
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error('Hermes Gateway handshake RPC timed out: ' + method));
    }, timeoutMs);
    timer.unref?.();
    ws.setHandlers({
      onMessage: (raw) => {
        if (settled) { pushBuf(raw); return; }
        const msg = parseJsonRecord(raw);
        if (!msg || String(msg.id ?? '') !== id) { pushBuf(raw); return; }
        settled = true;
        clearTimeout(timer);
        if (msg.error && typeof msg.error === 'object') {
          const errObj = msg.error as Record<string, unknown>;
          const errMsg = String(errObj.message ?? errObj.code ?? 'unknown');
          const err = new Error('Hermes Gateway ' + method + ' error: ' + errMsg) as Error & { code?: string };
          if (errObj.code === 'not_found' || errObj.code === 'session_not_found' || errObj.code === -32004 || /not[_\s-]?found/i.test(errMsg)) err.code = 'native_not_found';
          reject(err);
          return;
        }
        const res = msg.result && typeof msg.result === 'object' && !Array.isArray(msg.result)
          ? (msg.result as Record<string, unknown>)
          : {};
        resolve({ result: res, buffered: bufferedNotifications });
      },
      onClose: (info) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(new Error('Hermes Gateway closed during ' + method + ' (' + info.code + ': ' + info.reason + ')'));
      },
      onError: (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      },
    });
    try {
      ws.sendText(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
    } catch (err) {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    }
  });
}

function resolveHermesEndpointAndCredential(
  initUrl: string | null,
  initBearer: string | null,
  opts: { useAttachCli?: boolean; env?: Record<string, string | undefined>; overrideBin?: string; cwd?: string; extraAllowedEnvKeys?: readonly string[]; timeoutMs?: number },
): { url: string | null; bearer: string | null } {
  let resolvedUrl = initUrl;
  let resolvedBearer = initBearer;
  if ((!resolvedUrl || !resolvedBearer) && opts.useAttachCli) {
    if (resolvedBearer && !resolvedUrl) {
      throw new Error('hermes_attach_credential_mix_forbidden: cannot pair a preconfigured token with a dynamically minted attach URL');
    }
    const minted = mintHermesAttachTicket({
      env: opts.env, overrideBin: opts.overrideBin, cwd: opts.cwd, extraAllowedEnvKeys: opts.extraAllowedEnvKeys, timeoutMs: opts.timeoutMs,
    });
    if (resolvedUrl) {
      const a = new URL(resolvedUrl);
      const b = new URL(minted.url);
      if (a.protocol !== b.protocol || a.host !== b.host || a.pathname !== b.pathname) {
        throw new Error('hermes_attach_url_mismatch: attach ticket destination does not match configured Hermes Gateway URL');
      }
    }
    resolvedUrl = minted.url;
    resolvedBearer = minted.ticket;
  }
  return { url: resolvedUrl, bearer: resolvedBearer };
}

export async function startHermesGatewaySession(opts: HermesGatewayStartOptions): Promise<HermesGatewaySession> {
  const initUrl = resolveHermesGatewayUrl({ url: opts.url, env: opts.env }).url;
  const initBearer = resolveHermesGatewayToken({ token: opts.token, tokenFile: opts.tokenFile, disableEnvCredentialFallback: opts.disableEnvCredentialFallback, env: opts.env });
  const timeoutMs = opts.timeoutMs ?? 10_000;
  const { url: resolvedUrl, bearer: resolvedBearer } = resolveHermesEndpointAndCredential(initUrl, initBearer, { ...opts, timeoutMs });

  if (!resolvedUrl) {
    throw new Error('Hermes Gateway URL not configured (set ' + HERMES_GATEWAY_URL_ENV_VAR + ' or worker config)');
  }
  const url = resolvedUrl;
  const bearerVal = resolvedBearer;

  const ws = await connectPinnedWebSocket({
    url,
    protocols: [HERMES_GATEWAY_PROTOCOL_VERSION],
    headers: bearerVal ? { Authorization: 'Bearer ' + bearerVal } : {},
    ...(opts.policy ?? {}),
    timeoutMs,
  });

  const createRequestId = opts.idempotencyKey ?? 'hgw_create_' + opts.sessionId;
  let nativeSessionId: string;
  let sessionDeduplicated = false;
  let cursorSupported = false;
  let supportsMidTurnSteer = false;
  let initialRunningTurn = false;
  let initialActiveTurnId: string | null = null;
  let buffered: string[] = [];

  try {
    if (opts.nativeSessionIdToLoad) {
      const hs = await sendHandshakeRpc(ws, 'hgw_attach_1', 'session.attach', { session_id: opts.nativeSessionIdToLoad, protocol: HERMES_GATEWAY_PROTOCOL_VERSION }, timeoutMs);
      const attached = hs.result;
      buffered = hs.buffered;
      if (typeof attached.session_id === 'string' && attached.session_id.length > 0 && attached.session_id !== opts.nativeSessionIdToLoad) {
        throw new Error('hermes_attach_session_id_mismatch');
      }
      nativeSessionId = opts.nativeSessionIdToLoad;
      cursorSupported = attached.cursor_supported === true;
      supportsMidTurnSteer = (attached.capabilities as Record<string, unknown> | undefined)?.mid_turn_steer === true;
      initialRunningTurn = attached.status === 'running' || attached.status === 'in_progress';
      initialActiveTurnId = typeof attached.active_turn_id === 'string' ? attached.active_turn_id : null;
    } else {
      const hs = await sendHandshakeRpc(
        ws,
        'hgw_create_1',
        'session.create',
        {
          request_id: createRequestId,
          cwd: opts.cwd,
          ...(opts.title ? { title: opts.title } : {}),
          protocol: HERMES_GATEWAY_PROTOCOL_VERSION,
        },
        timeoutMs,
      );
      const created = hs.result;
      buffered = hs.buffered;
      if (typeof created.session_id !== 'string' || created.session_id.length === 0) {
        throw new Error('Hermes Gateway session.create response missing session_id');
      }
      nativeSessionId = created.session_id;
      sessionDeduplicated = created.deduplicated === true;
      cursorSupported = created.cursor_supported === true;
      supportsMidTurnSteer = (created.capabilities as Record<string, unknown> | undefined)?.mid_turn_steer === true;
    }
  } catch (err) {
    ws.terminateSync();
    throw err;
  }

  const secretNeedles: string[] = [];
  if (bearerVal && bearerVal.length >= 8) secretNeedles.push(bearerVal);
  const sanitizeOpts: RelayV2SanitizeOpts = {
    ...(opts.sanitizeOpts ?? {}),
    allowedWorkspaceRoots: opts.sanitizeOpts?.allowedWorkspaceRoots ?? [opts.cwd],
    extraNeedles: [...(opts.sanitizeOpts?.extraNeedles ?? []), ...secretNeedles],
  };

  const session = new HermesGatewaySession({
    sessionId: opts.sessionId,
    targetId: opts.targetId ?? 'local-uds',
    workspaceHandle: opts.workspaceHandle ?? 'default',
    leaseEpoch: opts.leaseEpoch ?? 1,
    workerIncarnationId: opts.workerIncarnationId ?? 'winc_local',
    nativeSessionId,
    createRequestId,
    sessionDeduplicated,
    cursorSupported,
    supportsMidTurnSteer,
    ws,
    sanitizeOpts,
    beforeEmitStdout: opts.beforeEmitStdout,
    approvalTimeoutMs: opts.approvalTimeoutMs ?? RELAY_V2_DEFAULT_APPROVAL_TIMEOUT_MS,
    timeoutMs,
    initialRunningTurn,
    initialActiveTurnId,
    onEvent: opts.onEvent,
    onApprovalRequest: opts.onApprovalRequest,
    onApprovalConflict: opts.onApprovalConflict,
    onExit: opts.onExit,
  });

  if (buffered.length > 0) session.replayBufferedMessages(buffered);

  if (opts.initialPrompt && opts.initialPrompt.trim().length > 0) {
    try {
      await session.startInitialPrompt(opts.initialPrompt, { turnId: opts.idempotencyKey, timeoutMs });
    } catch (err) {
      session.disposeLocalTransport();
      throw err;
    }
  }

  return session;
}

export class HermesGatewayDriver implements SessionDriverAdapter {
  readonly driver_id = HERMES_GATEWAY_DRIVER_ID;
  readonly harness_id = HERMES_GATEWAY_HARNESS_ID;
  private readonly opts: HermesGatewayDriverOptions;
  private readonly sessions = new Map<string, HermesGatewaySession>();

  constructor(opts: HermesGatewayDriverOptions = {}) {
    this.opts = opts;
  }

  async probe(): Promise<DriverCapabilities> {
    const desc = await probeHermesGatewayDriver({ ...this.opts, live: true });
    if (!desc.available) throw new Error(desc.probe_error ?? 'hermes_gateway_unavailable');
    return {
      driver_id: this.driver_id, harness_id: this.harness_id, harness_version: '1.0.0', protocol_version: HERMES_GATEWAY_PROTOCOL_VERSION,
      supports_proven_mid_turn_steer: false, supports_queued_prompt: true, supports_interrupt_turn: true,
      supports_approvals: true, can_enforce_approvals: false, supports_elicitation_form: true, supports_elicitation_url: false,
      supports_native_resume: true, supports_native_reconcile: true, supports_diff_snapshot: false,
    };
  }

  getActiveSession(sessionId: string): HermesGatewaySession | undefined { return this.sessions.get(sessionId); }

  private async openSession(
    req: { session_id: string; lease_epoch: number; worker_incarnation_id: string; workspace_handle: string; workspace_root?: string; prompt?: string; title?: string; idempotency_key: string; require_enforced_approvals: boolean },
    sink: NormalizedEventSink,
    nativeSessionIdToLoad?: string,
  ): Promise<DriverSessionHandle> {
    if (req.require_enforced_approvals) {
      throw new Error('HermesGatewayDriver advertises can_enforce_approvals=false (gateway hooks run unsandboxed in-process)');
    }
    const cwd = req.workspace_root ?? process.cwd();
    const session = await startHermesGatewaySession({
      ...this.opts, sessionId: req.session_id, cwd, targetId: this.opts.targetId ?? 'local-uds', workspaceHandle: req.workspace_handle,
      leaseEpoch: req.lease_epoch, workerIncarnationId: req.worker_incarnation_id, title: req.title, initialPrompt: req.prompt,
      nativeSessionIdToLoad, idempotencyKey: req.idempotency_key,
      onEvent: (ev) => { void sink.emit(ev); },
      onApprovalRequest: (apr) => {
        void sink.requestApproval({ native_request_id: apr.native_request_id, action_kind: apr.action_kind, action: apr.action, display_title: apr.display_title, display_summary: apr.display_summary, form_schema: apr.form_schema, expires_at: apr.expires_at, turn_id: apr.turn_id ?? undefined, item_id: apr.item_id ?? undefined });
      },
    });
    this.sessions.set(req.session_id, session);
    return {
      session_id: req.session_id,
      driver_id: this.driver_id,
      harness_id: this.harness_id,
      native_session_id: session.nativeSessionId ?? nativeSessionIdToLoad ?? 'hermes_' + req.session_id,
      lease_epoch: req.lease_epoch,
      worker_incarnation_id: req.worker_incarnation_id,
      workspace_root: cwd,
    };
  }

  startSession(req: DriverStartRequest, sink: NormalizedEventSink): Promise<DriverSessionHandle> {
    return this.openSession(req, sink);
  }

  resumeSession(req: DriverResumeRequest, sink: NormalizedEventSink): Promise<DriverSessionHandle> {
    return this.openSession(req, sink, req.native_session_id);
  }

  async reconcileSession(
    nativeSessionId: string | null,
    commandIdempotencyKey: string | null,
  ): Promise<ReconcileResult> {
    for (const s of this.sessions.values()) {
      if (nativeSessionId && s.nativeSessionId === nativeSessionId) {
        return await s.reconcileWithServer(commandIdempotencyKey);
      }
    }
    return { outcome: 'native_not_found', native_session_id: nativeSessionId };
  }

  async steer(handle: DriverSessionHandle, req: DriverSteerRequest): Promise<DriverSteerResult> {
    const session = this.sessions.get(handle.session_id);
    if (!session) throw new Error('HermesGatewayDriver session not found: ' + handle.session_id);
    const res = await session.steer(req.text, req.mode, { turnId: req.idempotency_key, expectedTurnId: req.expected_turn_id });
    if (res.delivery_state === 'rejected') {
      if (res.error === 'steer_now_unsupported') {
        throw relaySteerModeError('relay_steer_now_unsupported', handle.session_id);
      }
      throw new Error(res.error ?? 'hermes_gateway_steer_rejected');
    }
    return {
      ack_state: res.confirmed ? 'accepted_proven' : 'written_local',
      outcome: res.outcome ?? 'started_new_turn',
      ...(res.turn_id ? { native_turn_id: res.turn_id } : {}),
    };
  }

  async resolveApproval(handle: DriverSessionHandle, req: DriverApprovalResolution): Promise<void> {
    const session = this.sessions.get(handle.session_id);
    if (!session) throw new Error('HermesGatewayDriver session not found: ' + handle.session_id);
    const out = await session.resolveApprovalDetailed({
      nativeRequestId: req.native_request_id,
      decision: req.decision,
      canonicalActionSha256: req.canonical_action_sha256,
      formValues: req.form_values,
      note: req.note,
    });
    if (!out.ok) throw new Error(out.error ?? 'hermes_gateway_approval_resolution_failed');
  }

  async interruptTurn(handle: DriverSessionHandle): Promise<void> {
    await this.sessions.get(handle.session_id)?.interruptTurn();
  }

  async quiesceAndStop(handle: DriverSessionHandle): Promise<{ quiesced: boolean; native_receipt?: string }> {
    const session = this.sessions.get(handle.session_id);
    if (!session) return { quiesced: true };
    const res = await session.stopGraceful();
    if (res.stopped) this.sessions.delete(handle.session_id);
    return { quiesced: res.stopped, native_receipt: JSON.stringify({ stopped: res.stopped }) };
  }

  async exportCheckpoint(handle: DriverSessionHandle): Promise<DriverCheckpointExport> {
    const session = this.sessions.get(handle.session_id);
    return {
      native_session_id: session?.nativeSessionId ?? handle.native_session_id,
      exported_at: new Date().toISOString(),
      metadata: {
        driver_id: this.driver_id,
        ...(session ? { cursor_supported: session.cursorSupported, last_cursor: session.lastCursor } : {}),
      },
    };
  }

  async close(): Promise<void> {
    const sessions = [...this.sessions.values()];
    this.sessions.clear();
    await Promise.allSettled(sessions.map(async (s) => {
      const res = await s.stopGraceful(1_000).catch(() => ({ stopped: false }));
      if (!res.stopped) s.disposeLocalTransport();
    }));
  }
}
