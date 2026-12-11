/**
 * Zero-dependency OpenClaw Gateway WebSocket v4 (openclaw-gateway-v4) driver
 * for GBrain Agent Relay v2 (Sections 1.1, 5.3, 9.2).
 *
 * Contract highlights:
 *   - Routes every outbound WebSocket connect through net-guard-v2 with D1
 *     loopback/tailnet posture and connect-time IP pinning.
 *   - Executes Gateway WS v4 connect.challenge + Ed25519 device signature +
 *     role/scopes handshake, strictly refusing non-v4 protocol responses with
 *     relay_driver_version_incompatible.
 *   - Hydrates truncated chat.history entries (>= 8 KiB or truncated=true)
 *     and truncated live message completions via chat.message.get up to a hard
 *     64 KiB UTF-8 codepoint-safe cap (65,536 bytes).
 *   - Strips internal OpenClaw context envelopes before sanitizing/emitting.
 *   - Supports proven mid-turn chat.steerNow, chat.send, chat.abort,
 *     ambiguous-disconnect outcome_unknown -> reconciling signaling, once-only
 *     approval.resolve with RFC 8785 JCS canonical_action_sha256 verification,
 *     and 16 KiB hold-back stream sanitization.
 *
 * Strictly engine-free; zero external npm deps; zero src/relay/ imports.
 */
import { createPrivateKey, createPublicKey, generateKeyPairSync, randomUUID, sign as cryptoSign, type KeyObject } from 'node:crypto';
import { safeHexEqual } from '../../core/timing-safe.ts';
import { computeCanonicalApprovalEnvelope } from '../approvals.ts';
import { relayDriverVersionIncompatibleError, relaySteerModeError } from '../errors.ts';
import { RelayV2StreamSanitizer, relayV2Sanitize, type RelayV2SanitizeOpts } from '../sanitize.ts';
import { sha256Hex } from '../store-rows.ts';
import type { RelayV2ApprovalActionKind } from '../types.ts';
import { StatefulEnvelopeStripper, connectPinnedWebSocket, normalizeGatewayApprovalAction, pushBoundedBootFrame, readPrivateGatewaySecretFile, validateGatewayApprovalResolve, redactGatewayUrlForDisplay, resolveAndPinGatewayTarget, type GatewayTransportPolicyOptions, type PinnedWebSocketHandle } from './gateway-transport.ts';
import { RELAY_V2_DEFAULT_APPROVAL_TIMEOUT_MS, appendCappedUtf8Text, clampEventPayload, sliceUtf8OnCodepointBoundary, type RelayV2ApprovalResolveInput, type RelayV2ApprovalResolveOutcome, type RelayV2DriverApprovalEvent, type RelayV2DriverDescriptor, type RelayV2DriverEmittedEvent, type RelayV2ManagedSession, type RelayV2SessionReconcileReport, type RelayV2SessionSteerResult } from './stream-helpers.ts';
import type { DriverApprovalResolution, DriverCapabilities, DriverCheckpointExport, DriverResumeRequest, DriverSessionHandle, DriverStartRequest, DriverSteerRequest, DriverSteerResult, NormalizedEventSink, ReconcileResult, SessionDriverAdapter } from './types.ts';

export const OPENCLAW_GATEWAY_DRIVER_ID = 'openclaw-gateway' as const;
export const OPENCLAW_GATEWAY_HARNESS_ID = 'openclaw' as const;
export const OPENCLAW_GATEWAY_PROTOCOL_VERSION = '4' as const;
export const OPENCLAW_CHAT_HISTORY_TRUNCATION_BYTES = 8 * 1024;
export const OPENCLAW_CHAT_MESSAGE_GET_MAX_BYTES = 64 * 1024;
export const OPENCLAW_GATEWAY_URL_ENV_VAR = 'GBRAIN_RELAY_V2_OPENCLAW_GATEWAY_URL' as const;
export const OPENCLAW_GATEWAY_TOKEN_ENV_VAR = 'GBRAIN_RELAY_V2_OPENCLAW_GATEWAY_TOKEN' as const;
export const OPENCLAW_GATEWAY_TOKEN_PATH_ENV_VAR = 'GBRAIN_RELAY_V2_OPENCLAW_GATEWAY_TOKEN_PATH' as const;
export const OPENCLAW_DEVICE_KEY_PATH_ENV_VAR = 'GBRAIN_RELAY_V2_OPENCLAW_DEVICE_KEY_PATH' as const;

const OPENCLAW_MAX_MESSAGE_GET_PAGES = 16;
const DEFAULT_OPERATOR_SCOPES: readonly string[] = ['operator.read', 'operator.write', 'operator.approvals'];
const OPENCLAW_MAX_RAW_HYDRATION_BYTES = 256 * 1024;

export interface OpenClawGatewayBaseOptions {
  url?: string; token?: string; tokenFile?: string; disableEnvCredentialFallback?: boolean; deviceId?: string; privateKeyPem?: string; privateKeyFile?: string;
  role?: string; scopes?: readonly string[]; env?: Record<string, string | undefined>; policy?: GatewayTransportPolicyOptions; timeoutMs?: number;
}

export interface OpenClawGatewayProbeOptions extends OpenClawGatewayBaseOptions { live?: boolean; }
export interface OpenClawGatewayDriverOptions extends OpenClawGatewayBaseOptions { targetId?: string; approvalTimeoutMs?: number; }
export interface OpenClawGatewayStartOptions extends OpenClawGatewayDriverOptions {
  sessionId: string; cwd: string; targetId?: string; workspaceHandle?: string; leaseEpoch?: number; workerIncarnationId?: string;
  title?: string; initialPrompt?: string; nativeSessionIdToLoad?: string; idempotencyKey?: string;
  sanitizeOpts?: RelayV2SanitizeOpts; beforeEmitStdout?: () => boolean;
  onEvent: (event: RelayV2DriverEmittedEvent) => void;
  onApprovalRequest?: (req: RelayV2DriverApprovalEvent) => void;
  onApprovalConflict?: (info: { native_request_id: string; reason: string }) => void;
  onExit?: (info: { code: number | null; signal: NodeJS.Signals | null; fenced: boolean; transportOnly?: boolean }) => void;
}

export interface OpenClawHydratedMessage { messageId: string; role: string; text: string; bytes: number; truncated: boolean; hydratedViaMessageGet: boolean; redacted: boolean; }
interface PendingOpenClawRpc { resolve: (payload: Record<string, unknown>) => void; reject: (err: Error) => void; timer: ReturnType<typeof setTimeout>; method: string; idempotencyKey?: string; }
interface PendingOpenClawApproval { nativeRequestId: string; actionKind: RelayV2ApprovalActionKind; canonicalActionSha256: string; timer: ReturnType<typeof setTimeout>; }
interface ResolvedDeviceIdentity { deviceId: string; publicKeyB64Url: string; privateKey: KeyObject; ephemeral: boolean; }

export function stripOpenClawInternalContextEnvelopes(text: string): string {
  if (!text) return '';
  const s = new StatefulEnvelopeStripper();
  return s.push(text) + s.flush();
}

function parseJsonRecord(raw: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch { return null; } // silent-read-ok: malformed JSON frame ignored cleanly
}

function resolveOpenClawGatewayUrl(opts: { url?: string; env?: Record<string, string | undefined> }): { url: string | null; source: 'override' | 'env' | 'missing' } {
  if (opts.url && opts.url.trim().length > 0) return { url: opts.url.trim(), source: 'override' };
  const fromEnv = (opts.env ?? process.env)[OPENCLAW_GATEWAY_URL_ENV_VAR];
  return typeof fromEnv === 'string' && fromEnv.trim().length > 0 ? { url: fromEnv.trim(), source: 'env' } : { url: null, source: 'missing' };
}

function resolveOpenClawToken(opts: { token?: string; tokenFile?: string; disableEnvCredentialFallback?: boolean; env?: Record<string, string | undefined> }): string | null {
  if (typeof opts.token === 'string' && opts.token.trim().length > 0) return opts.token.trim();
  if (opts.tokenFile && opts.tokenFile.trim().length > 0) return readPrivateGatewaySecretFile(opts.tokenFile.trim(), 'OpenClaw gateway token');
  if (opts.disableEnvCredentialFallback) return null;
  const env = opts.env ?? process.env;
  const tokenPath = env[OPENCLAW_GATEWAY_TOKEN_PATH_ENV_VAR];
  if (typeof tokenPath === 'string' && tokenPath.trim().length > 0) return readPrivateGatewaySecretFile(tokenPath.trim(), 'OpenClaw gateway token');
  const rawTok = env[OPENCLAW_GATEWAY_TOKEN_ENV_VAR];
  return typeof rawTok === 'string' && rawTok.trim().length > 0 ? rawTok.trim() : null;
}

function resolveOpenClawDeviceIdentity(opts: {
  deviceId?: string;
  privateKeyPem?: string;
  privateKeyFile?: string;
  env?: Record<string, string | undefined>;
}): ResolvedDeviceIdentity {
  const env = opts.env ?? process.env;
  let pem: string | null = null;
  if (typeof opts.privateKeyPem === 'string' && opts.privateKeyPem.trim().length > 0) {
    pem = opts.privateKeyPem.trim();
  } else if (opts.privateKeyFile && opts.privateKeyFile.trim().length > 0) {
    pem = readPrivateGatewaySecretFile(opts.privateKeyFile.trim(), 'OpenClaw device Ed25519 key');
  } else if (typeof env[OPENCLAW_DEVICE_KEY_PATH_ENV_VAR] === 'string' && env[OPENCLAW_DEVICE_KEY_PATH_ENV_VAR]!.trim().length > 0) {
    pem = readPrivateGatewaySecretFile(env[OPENCLAW_DEVICE_KEY_PATH_ENV_VAR]!.trim(), 'OpenClaw device Ed25519 key');
  }

  const ephemeral = !pem;
  const resolvedPair: { priv: KeyObject; pub: KeyObject } = pem
    ? (() => {
        const priv = createPrivateKey(pem);
        return { priv, pub: createPublicKey(priv) };
      })()
    : (() => {
        const generated = generateKeyPairSync('ed25519');
        return { priv: generated.privateKey, pub: generated.publicKey };
      })();
  const spkiDer = resolvedPair.pub.export({ type: 'spki', format: 'der' }) as Buffer;
  // Raw 32-byte Ed25519 public key sits at the tail of the 44-byte SPKI DER header.
  const rawPub = spkiDer.length >= 32 ? spkiDer.subarray(spkiDer.length - 32) : spkiDer;
  const publicKeyB64Url = rawPub.toString('base64url');
  const deviceId = opts.deviceId?.trim() || 'dev_' + sha256Hex(publicKeyB64Url).slice(0, 24);
  return { deviceId, publicKeyB64Url, privateKey: resolvedPair.priv, ephemeral };
}

export function buildOpenClawV4ChallengeSigningInput(params: {
  deviceId: string;
  clientId: string;
  role: string;
  scopes: readonly string[];
  signedAt: number;
  token?: string | null;
  nonce: string;
}): string {
  return [
    'v4',
    params.deviceId,
    params.clientId,
    params.role,
    params.scopes.join(','),
    String(params.signedAt),
    params.token ?? '',
    params.nonce,
  ].join('|');
}

function mapOpenClawActionKind(raw: unknown): RelayV2ApprovalActionKind {
  const s = typeof raw === 'string' ? raw.toLowerCase() : '';
  if (s === 'command' || s === 'exec' || s === 'shell') return 'command';
  if (s === 'file_change' || s === 'edit' || s === 'write') return 'file_change';
  if (s === 'mcp_tool' || s === 'tool') return 'mcp_tool';
  if (s === 'elicitation_form') return 'elicitation_form';
  if (s === 'elicitation_url') return 'elicitation_url';
  return 'permission';
}

async function performOpenClawV4Handshake(params: {
  ws: PinnedWebSocketHandle;
  token: string | null;
  device: ResolvedDeviceIdentity;
  role: string;
  scopes: readonly string[];
  timeoutMs: number;
}): Promise<{ protocol: number; serverInfo: Record<string, unknown>; buffered: string[] }> {
  const connectId = 'oc_connect_' + randomUUID().slice(0, 8);
  return await new Promise((resolve, reject) => {
    let settled = false;
    let challengeReceived = false;
    const buffered: string[] = [];
    const bufState = { bytes: 0 };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error('OpenClaw Gateway WS v4 handshake timed out waiting for connect.challenge / connect response'));
    }, params.timeoutMs);
    timer.unref?.();

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    };

    params.ws.setHandlers({
      onMessage: (raw) => {
        if (settled) { buffered.push(raw); return; }
        const frame = parseJsonRecord(raw);
        if (!frame) return;

        if (!challengeReceived && frame.type === 'event' && frame.event === 'connect.challenge') {
          challengeReceived = true;
          const payload = frame.payload && typeof frame.payload === 'object' && !Array.isArray(frame.payload)
            ? (frame.payload as Record<string, unknown>)
            : {};
          const nonce = typeof payload.nonce === 'string' ? payload.nonce : '';
          if (!nonce) {
            fail(new Error('OpenClaw Gateway connect.challenge missing nonce'));
            return;
          }
          const maxProto = typeof payload.maxProtocol === 'number' ? payload.maxProtocol : null;
          const advertisedProto = typeof payload.protocol === 'number' ? payload.protocol : null;
          if ((maxProto !== null && maxProto < 4) || (advertisedProto !== null && advertisedProto !== 4)) {
            fail(
              relayDriverVersionIncompatibleError(
                OPENCLAW_GATEWAY_DRIVER_ID,
                'OpenClaw Gateway advertised incompatible protocol version (' + String(advertisedProto ?? maxProto) + '); requires WS v4',
              ),
            );
            return;
          }
          const signedAt = Date.now();
          const signingInput = buildOpenClawV4ChallengeSigningInput({
            deviceId: params.device.deviceId,
            clientId: 'gbrain-relay-v2',
            role: params.role,
            scopes: params.scopes,
            signedAt,
            token: params.token,
            nonce,
          });
          const sig = cryptoSign(null, Buffer.from(signingInput, 'utf8'), params.device.privateKey).toString('base64url');
          try {
            params.ws.sendText(JSON.stringify({
              type: 'req',
              id: connectId,
              method: 'connect',
              params: {
                minProtocol: 4,
                maxProtocol: 4,
                client: { id: 'gbrain-relay-v2', mode: 'backend', platform: process.platform },
                role: params.role,
                scopes: [...params.scopes],
                ...(params.token ? { auth: { token: params.token } } : {}),
                device: {
                  id: params.device.deviceId,
                  publicKey: params.device.publicKeyB64Url,
                  signature: sig,
                  signedAt,
                  nonce,
                },
              },
            }));
          } catch (err) {
            fail(err instanceof Error ? err : new Error(String(err)));
          }
          return;
        }

        if (frame.type === 'res' && String(frame.id ?? '') === connectId) {
          if (frame.ok !== true) {
            const errObj = frame.error && typeof frame.error === 'object' ? (frame.error as Record<string, unknown>) : {};
            const code = typeof errObj.code === 'string' ? errObj.code : 'connect_rejected';
            if (code === 'protocol_mismatch' || code === 'unsupported_protocol') {
              fail(relayDriverVersionIncompatibleError(OPENCLAW_GATEWAY_DRIVER_ID, String(errObj.message ?? code)));
              return;
            }
            fail(new Error('OpenClaw Gateway connect failed (' + code + '): ' + String(errObj.message ?? 'rejected')));
            return;
          }
          const resPayload = frame.payload && typeof frame.payload === 'object' && !Array.isArray(frame.payload)
            ? (frame.payload as Record<string, unknown>)
            : {};
          const negotiated = typeof resPayload.protocol === 'number' ? resPayload.protocol : 0;
          if (negotiated !== 4) {
            fail(
              relayDriverVersionIncompatibleError(
                OPENCLAW_GATEWAY_DRIVER_ID,
                'OpenClaw Gateway negotiated protocol ' + String(negotiated) + '; requires v4',
              ),
            );
            return;
          }
          settled = true;
          clearTimeout(timer);
          resolve({ protocol: 4, serverInfo: resPayload, buffered });
          return;
        }

        try { pushBoundedBootFrame(buffered, bufState, raw); } catch (err) { fail(err instanceof Error ? err : new Error(String(err))); }
      },
      onClose: (info) => fail(new Error('OpenClaw Gateway closed during v4 handshake (' + info.code + ': ' + info.reason + ')')),
      onError: (err) => fail(err),
    });
  });
}

export async function probeOpenClawGatewayDriver(
  opts: OpenClawGatewayProbeOptions = {},
): Promise<RelayV2DriverDescriptor> {
  const { url, source } = resolveOpenClawGatewayUrl(opts);
  const baseDescriptor: RelayV2DriverDescriptor = {
    driver_id: OPENCLAW_GATEWAY_DRIVER_ID,
    harness_id: OPENCLAW_GATEWAY_HARNESS_ID,
    protocol: 'openclaw-gateway-v4',
    protocol_version: OPENCLAW_GATEWAY_PROTOCOL_VERSION,
    available: false,
    binary_path: url ? redactGatewayUrlForDisplay(url) : null,
    binary_source: source,
    supports_proven_mid_turn_steer: true,
    supports_queued_prompt: true,
    supports_interrupt_turn: true,
    supports_approvals: true,
    can_enforce_approvals: false,
    supports_elicitation_form: false,
    supports_elicitation_url: false,
    supports_native_resume: true,
    supports_session_load: true,
  };

  if (!url) {
    return { ...baseDescriptor, probe_error: 'endpoint_not_configured' };
  }

  try {
    await resolveAndPinGatewayTarget(url, 'ws', {
      ...(opts.policy ?? {}),
      deadlineMs: Date.now() + (opts.timeoutMs ?? 5_000),
    });
  } catch (err) {
    return { ...baseDescriptor, probe_error: err instanceof Error ? err.message : String(err) };
  }

  if (!opts.live) {
    return { ...baseDescriptor, available: true };
  }

  let ws: PinnedWebSocketHandle | null = null;
  try {
    const token = resolveOpenClawToken(opts);
    const device = resolveOpenClawDeviceIdentity(opts);
    ws = await connectPinnedWebSocket({
      url,
      ...(opts.policy ?? {}),
      timeoutMs: opts.timeoutMs ?? 6_000,
    });
    await performOpenClawV4Handshake({
      ws,
      token,
      device,
      role: opts.role ?? 'operator',
      scopes: opts.scopes ?? DEFAULT_OPERATOR_SCOPES,
      timeoutMs: opts.timeoutMs ?? 6_000,
    });
    ws.close(1000, 'probe_complete');
    return { ...baseDescriptor, available: true };
  } catch (err) {
    ws?.terminateSync();
    return { ...baseDescriptor, available: false, probe_error: err instanceof Error ? err.message : String(err) };
  }
}

export class OpenClawGatewaySession implements RelayV2ManagedSession {
  readonly sessionId: string;
  readonly harnessId = OPENCLAW_GATEWAY_HARNESS_ID;
  readonly driverId = OPENCLAW_GATEWAY_DRIVER_ID;
  readonly pid: number | null = null;
  readonly negotiatedProtocolVersion = OPENCLAW_GATEWAY_PROTOCOL_VERSION;
  readonly pinnedIp: string;
  readonly deviceId: string;

  private readonly targetId: string; private readonly workspaceHandle: string; private readonly leaseEpoch: number; private readonly workerIncarnationId: string;
  private readonly ws: PinnedWebSocketHandle;
  private readonly sanitizeOpts: RelayV2SanitizeOpts;
  private readonly beforeEmitStdout?: () => boolean;
  private readonly onEventCb: (ev: RelayV2DriverEmittedEvent) => void;
  private readonly onApprovalRequestCb?: (req: RelayV2DriverApprovalEvent) => void;
  private readonly onApprovalConflictCb?: (info: { native_request_id: string; reason: string }) => void;
  private readonly onExitCb?: (info: { code: number | null; signal: NodeJS.Signals | null; fenced: boolean; transportOnly?: boolean }) => void;
  private streamSanitizer: RelayV2StreamSanitizer;
  private envelopeStripper = new StatefulEnvelopeStripper();
  private readonly approvalTimeoutMs: number;
  private readonly timeoutMs: number;

  private _nativeSessionId: string;
  private _alive = true;
  private _runningTurn = false;
  private _turnStateUncertain = false;
  private _gracefullyStopped = false;
  private _hydratingCompletion = false;
  private _fenced = false;
  private _transportDisconnected = false;
  private _exitNotified = false;
  private _ambiguousSendInFlight = false;
  private _lastAmbiguousIdempotencyKey: string | null = null;
  private _activeTurnId: string | null = null;
  private _activeItemId: string | null = null;
  private _lastCompletedTurnId: string | null = null;
  private _pendingClientTurnId: string | null = null;
  private _lastStopReason: string | null = null;
  private _turnGen = 0;
  private _rpcSeq = 10;
  private _eventSeq = 0;
  private _turnText = { text: '', bytes: 0 };
  private readonly _pendingRpc = new Map<string, PendingOpenClawRpc>();
  private readonly _pendingApprovals = new Map<string, PendingOpenClawApproval>();
  private readonly _resolvingApprovals = new Set<string>();
  private readonly _conflictedApprovalIds = new Set<string>();
  private _turnWaiters: Array<{ resolve: (v: { stopReason: string; turnId: string }) => void; reject: (e: Error) => void }> = [];

  constructor(params: {
    sessionId: string; targetId: string; workspaceHandle: string; leaseEpoch: number; workerIncarnationId: string;
    nativeSessionId: string;
    deviceId: string;
    ws: PinnedWebSocketHandle;
    sanitizeOpts: RelayV2SanitizeOpts;
    beforeEmitStdout?: () => boolean;
    approvalTimeoutMs: number;
    timeoutMs: number;
    initialRunningTurn?: boolean;
    initialTurnStateUncertain?: boolean;
    initialActiveTurnId?: string | null;
    onEvent: (ev: RelayV2DriverEmittedEvent) => void;
    onApprovalRequest?: (req: RelayV2DriverApprovalEvent) => void;
    onApprovalConflict?: (info: { native_request_id: string; reason: string }) => void;
    onExit?: (info: { code: number | null; signal: NodeJS.Signals | null; fenced: boolean; transportOnly?: boolean }) => void;
  }) {
    this.sessionId = params.sessionId;
    this._runningTurn = Boolean(params.initialRunningTurn);
    this._turnStateUncertain = Boolean(params.initialTurnStateUncertain);
    if (params.initialActiveTurnId) this._activeTurnId = params.initialActiveTurnId; this.targetId = params.targetId; this.workspaceHandle = params.workspaceHandle; this.leaseEpoch = params.leaseEpoch; this.workerIncarnationId = params.workerIncarnationId;
    this._nativeSessionId = params.nativeSessionId;
    this.deviceId = params.deviceId;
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
  get needsReconcile(): boolean { return this._ambiguousSendInFlight; }
  get lastAmbiguousIdempotencyKey(): string | null { return this._lastAmbiguousIdempotencyKey; }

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
      event_id: ev.event_id ?? this.nextEventId('ocgw'),
      ts: new Date().toISOString(),
      kind: ev.kind,
      turn_id: ev.turn_id ?? this._activeTurnId,
      item_id: ev.item_id ?? this._activeItemId,
      ...(isRedacted ? { redacted: true } : {}),
      payload,
    });
  }

  sendRequest(
    method: string,
    params: Record<string, unknown>,
    opts: { timeoutMs?: number; idempotencyKey?: string } = {},
  ): Promise<Record<string, unknown>> {
    if (!this._alive || !this.ws.isOpen) {
      return Promise.reject(new Error('OpenClawGatewaySession WebSocket is not open'));
    }
    const id = 'oc_' + (++this._rpcSeq);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this._pendingRpc.delete(id);
        if (method === 'chat.send' || method === 'chat.steerNow') {
          this._ambiguousSendInFlight = true;
          this._lastAmbiguousIdempotencyKey = opts.idempotencyKey ?? null;
        }
        const err = new Error('OpenClaw Gateway RPC timed out: ' + method) as Error & { code?: string; deliveryUncertain?: boolean };
        err.code = 'rpc_timeout';
        err.deliveryUncertain = true;
        reject(err);
      }, opts.timeoutMs ?? this.timeoutMs);
      timer.unref?.();
      this._pendingRpc.set(id, { resolve, reject, timer, method, idempotencyKey: opts.idempotencyKey });
      try {
        this.ws.sendText(JSON.stringify({ type: 'req', id, method, params }));
      } catch (err) {
        clearTimeout(timer);
        this._pendingRpc.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  /**
   * Fetch a single message body via OpenClaw WS v4 `chat.message.get` up to
   * the hard 64 KiB UTF-8 codepoint-safe cap (65,536 bytes), supporting
   * paginated offset continuation while stripping internal context envelopes.
   */
  async fetchMessageFull(
    messageId: string,
    opts: { maxBytes?: number; timeoutMs?: number } = {},
  ): Promise<OpenClawHydratedMessage> {
    const cap = Math.max(1024, Math.min(opts.maxBytes ?? OPENCLAW_CHAT_MESSAGE_GET_MAX_BYTES, OPENCLAW_CHAT_MESSAGE_GET_MAX_BYTES));
    let offset = 0;
    let rawBytesRead = 0;
    let assembled = '';
    let assembledBytes = 0;
    let truncated = false;
    let role = 'assistant';
    const stripper = new StatefulEnvelopeStripper();

    for (let page = 0; page < OPENCLAW_MAX_MESSAGE_GET_PAGES; page++) {
      const remaining = cap - assembledBytes;
      if (remaining <= 0 || rawBytesRead >= OPENCLAW_MAX_RAW_HYDRATION_BYTES) {
        truncated = true;
        break;
      }
      const payload = await this.sendRequest(
        'chat.message.get',
        { sessionKey: this._nativeSessionId, messageId, offset, maxBytes: remaining },
        { timeoutMs: opts.timeoutMs },
      );
      if (typeof payload.role === 'string') role = payload.role;
      const rawChunk = typeof payload.text === 'string' ? payload.text : typeof payload.content === 'string' ? payload.content : '';
      const rawChunkBytes = Buffer.byteLength(rawChunk, 'utf8');
      rawBytesRead += rawChunkBytes;
      const cleanedChunk = stripper.push(rawChunk);
      const chunkBytes = Buffer.byteLength(cleanedChunk, 'utf8');
      if (chunkBytes > remaining) {
        const clipped = sliceUtf8OnCodepointBoundary(cleanedChunk, remaining);
        assembled += clipped;
        assembledBytes += Buffer.byteLength(clipped, 'utf8');
        truncated = true;
        break;
      }
      assembled += cleanedChunk;
      assembledBytes += chunkBytes;
      if (payload.truncated === true) truncated = true;
      const hasMore = payload.hasMore === true || payload.has_more === true;
      const nextOffset =
        typeof payload.nextOffset === 'number'
          ? payload.nextOffset
          : typeof payload.next_offset === 'number'
            ? payload.next_offset
            : offset + rawChunkBytes;
      if (!hasMore) break;
      if (assembledBytes >= cap || page === OPENCLAW_MAX_MESSAGE_GET_PAGES - 1 || nextOffset <= offset) {
        truncated = true;
        break;
      }
      offset = nextOffset;
    }
    const tailClean = stripper.flush();
    if (tailClean.length > 0 && assembledBytes < cap) {
      const clipped = sliceUtf8OnCodepointBoundary(tailClean, cap - assembledBytes);
      if (clipped.length < tailClean.length) truncated = true;
      assembled += clipped;
      assembledBytes += Buffer.byteLength(clipped, 'utf8');
    }
    if (Buffer.byteLength(assembled, 'utf8') > cap) {
      assembled = sliceUtf8OnCodepointBoundary(assembled, cap);
      truncated = true;
    }
    const sanitized = relayV2Sanitize(assembled, this.sanitizeOpts);
    if (!sanitized.ok) {
      return {
        messageId,
        role,
        text: '',
        bytes: 0,
        truncated,
        hydratedViaMessageGet: true,
        redacted: true,
      };
    }
    const finalText = sanitized.value;
    return {
      messageId,
      role,
      text: finalText,
      bytes: Buffer.byteLength(finalText, 'utf8'),
      truncated,
      hydratedViaMessageGet: true,
      redacted: false,
    };
  }

  /**
   * Read `chat.history` and automatically hydrate every entry truncated at the
   * 8 KiB boundary via `chat.message.get` up to 64 KiB.
   */
  async fetchHydratedHistory(opts: { limit?: number; timeoutMs?: number } = {}): Promise<OpenClawHydratedMessage[]> {
    const res = await this.sendRequest(
      'chat.history',
      { sessionKey: this._nativeSessionId, ...(opts.limit ? { limit: opts.limit } : {}) },
      { timeoutMs: opts.timeoutMs },
    );
    const rawMessages = Array.isArray(res.messages) ? res.messages : [];
    const out: OpenClawHydratedMessage[] = [];
    for (const item of rawMessages) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      const messageId = typeof rec.id === 'string' ? rec.id : typeof rec.messageId === 'string' ? rec.messageId : '';
      const role = typeof rec.role === 'string' ? rec.role : 'assistant';
      const rawText = typeof rec.text === 'string' ? rec.text : typeof rec.content === 'string' ? rec.content : '';
      const rawBytes = Buffer.byteLength(rawText, 'utf8');
      const needsHydration = Boolean(messageId) && (rec.truncated === true || rawBytes >= OPENCLAW_CHAT_HISTORY_TRUNCATION_BYTES);
      if (needsHydration) {
        out.push(await this.fetchMessageFull(messageId, { timeoutMs: opts.timeoutMs }));
        continue;
      }
      const stripped = stripOpenClawInternalContextEnvelopes(rawText);
      const sanitized = relayV2Sanitize(stripped, this.sanitizeOpts);
      if (!sanitized.ok) {
        out.push({ messageId, role, text: '', bytes: 0, truncated: false, hydratedViaMessageGet: false, redacted: true });
      } else {
        out.push({
          messageId,
          role,
          text: sanitized.value,
          bytes: Buffer.byteLength(sanitized.value, 'utf8'),
          truncated: false,
          hydratedViaMessageGet: false,
          redacted: false,
        });
      }
    }
    return out;
  }

  private finishActiveTurn(
    stopReason: string,
    finalText?: string,
    extraPayload: Record<string, unknown> = {},
    forceRedacted = false,
  ): void {
    if (!this._runningTurn && this._turnText.bytes === 0 && finalText === undefined) return;
    const turnId = this._activeTurnId ?? 'turn_' + (this._eventSeq + 1);
    const itemId = this._activeItemId ?? 'msg_' + turnId;
    const envTail = this.envelopeStripper.flush();
    if (envTail.length > 0) {
      const pushed = this.streamSanitizer.push(envTail);
      if (pushed.emit.length > 0) {
        appendCappedUtf8Text(this._turnText, pushed.emit);
        this.emitNormalized({ kind: 'message.delta', turn_id: turnId, item_id: itemId, redacted: pushed.redacted || undefined, payload: { text: pushed.emit } });
      }
    }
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
    const completeText = finalText !== undefined ? finalText : this._turnText.text;
    this.emitNormalized({
      kind: 'message.complete',
      turn_id: turnId,
      item_id: itemId,
      redacted: forceRedacted || undefined,
      payload: { text: completeText, stop_reason: stopReason, ...extraPayload },
    });
    this._turnGen += 1;
    this._turnText = { text: '', bytes: 0 };
    this.streamSanitizer = new RelayV2StreamSanitizer(this.sanitizeOpts);
    this.envelopeStripper = new StatefulEnvelopeStripper();
    this._runningTurn = false;
    this._hydratingCompletion = false;
    this._turnStateUncertain = false;
    this._lastCompletedTurnId = turnId;
    this._activeTurnId = null;
    this._activeItemId = null;
    this._lastStopReason = stopReason;
    this.emitNormalized({ kind: 'session.state', turn_id: turnId, item_id: null, payload: { status: 'idle', stop_reason: stopReason } });
    const waiters = this._turnWaiters.splice(0, this._turnWaiters.length);
    for (const w of waiters) w.resolve({ stopReason, turnId });
  }

  private beginTurn(turnId: string | null, itemId?: string | null, clientPending = false): void {
    this._turnGen += 1;
    this._turnText = { text: '', bytes: 0 };
    this.streamSanitizer = new RelayV2StreamSanitizer(this.sanitizeOpts);
    this.envelopeStripper = new StatefulEnvelopeStripper();
    this._activeTurnId = turnId;
    this._activeItemId = itemId ?? null;
    this._pendingClientTurnId = clientPending ? turnId : null;
    this._runningTurn = true;
    this._hydratingCompletion = false;
    this._turnStateUncertain = false;
  }

  private handleApprovalRequested(payload: Record<string, unknown>): void {
    const nativeRequestId =
      typeof payload.approvalId === 'string'
        ? payload.approvalId
        : typeof payload.id === 'string'
          ? payload.id
          : 'apr_' + randomUUID().slice(0, 12);
    const denyBestEffort = (note: string) => {
      if (this._alive && this.ws.isOpen) {
        void this.sendRequest('approval.resolve', { approvalId: nativeRequestId, decision: 'deny', note }).catch(() => { /* silent-read-ok: best-effort deny on closing socket */ });
      }
    };
    const actionKind = mapOpenClawActionKind(payload.actionKind ?? payload.kind);
    if (actionKind === 'elicitation_url' || actionKind === 'elicitation_form') {
      denyBestEffort('elicitation_unsupported');
      this.emitNormalized({ kind: 'notice', payload: { code: 'openclaw_elicitation_declined', request_id: nativeRequestId, action_kind: actionKind } });
      return;
    }
    if (this._conflictedApprovalIds.has(nativeRequestId)) {
      denyBestEffort('approval_conflict');
      this.emitNormalized({ kind: 'error', payload: { code: 'approval_conflict', native_request_id: nativeRequestId } });
      return;
    }

    let rawAction: Record<string, unknown>;
    let canonicalSha: string;
    let cleanTitle: string;
    let cleanSummary: string | undefined;
    try {
      const normalizedAction = normalizeGatewayApprovalAction(actionKind, payload);
      const envelope = computeCanonicalApprovalEnvelope({
        session_id: this.sessionId, target_id: this.targetId, workspace_handle: this.workspaceHandle,
        lease_epoch: this.leaseEpoch, worker_incarnation_id: this.workerIncarnationId,
        native_request_id: nativeRequestId, action_kind: actionKind, action: normalizedAction, sanitizeOpts: this.sanitizeOpts,
      });
      rawAction = envelope.action;
      canonicalSha = envelope.canonical_action_sha256;
      const rawTitle = typeof payload.title === 'string' ? payload.title : 'OpenClaw approval request';
      const rawSummary = typeof payload.summary === 'string' ? payload.summary : undefined;
      const tSan = relayV2Sanitize({ title: rawTitle, ...(rawSummary !== undefined ? { summary: rawSummary } : {}) }, this.sanitizeOpts);
      if (!tSan.ok) throw new Error('approval_display_secret_blocked');
      const tv = tSan.value as { title: string; summary?: string };
      cleanTitle = tv.title;
      cleanSummary = tv.summary;
    } catch (err) {
      denyBestEffort('approval_canonicalization_failed');
      this.emitNormalized({ kind: 'error', payload: { code: 'approval_canonicalization_failed', native_request_id: nativeRequestId, detail: err instanceof Error ? err.message : String(err) } });
      return;
    }

    const existing = this._pendingApprovals.get(nativeRequestId);
    if (existing) {
      if (safeHexEqual(existing.canonicalActionSha256, canonicalSha)) return;
      clearTimeout(existing.timer);
      this._pendingApprovals.delete(nativeRequestId);
      this._conflictedApprovalIds.add(nativeRequestId);
      denyBestEffort('approval_conflict');
      this.onApprovalConflictCb?.({ native_request_id: nativeRequestId, reason: 'canonical_action_sha256_conflict' });
      this.emitNormalized({ kind: 'error', payload: { code: 'approval_conflict', native_request_id: nativeRequestId } });
      return;
    }

    const expiresAt = typeof payload.expiresAt === 'string' ? payload.expiresAt : new Date(Date.now() + this.approvalTimeoutMs).toISOString();
    const timer = setTimeout(() => {
      if (!this._pendingApprovals.delete(nativeRequestId)) return;
      denyBestEffort('approval_timeout');
    }, this.approvalTimeoutMs);
    timer.unref?.();

    this._pendingApprovals.set(nativeRequestId, { nativeRequestId, actionKind, canonicalActionSha256: canonicalSha, timer });
    this.onApprovalRequestCb?.({
      native_request_id: nativeRequestId, action_kind: actionKind, action: rawAction, canonical_action_sha256: canonicalSha,
      display_title: cleanTitle, ...(cleanSummary !== undefined ? { display_summary: cleanSummary } : {}),
      expires_at: expiresAt, turn_id: this._activeTurnId, item_id: this._activeItemId,
    });
  }

  private handleWireMessage(rawText: string): void {
    if (!this._alive || this._fenced) return;
    if (this.beforeEmitStdout && !this.beforeEmitStdout()) {
      this.killImmediateSync('self_fence_ws');
      return;
    }
    const frame = parseJsonRecord(rawText);
    if (!frame) return;

    if (frame.type === 'res' && frame.id !== undefined) {
      const key = String(frame.id);
      const pending = this._pendingRpc.get(key);
      if (!pending) return;
      this._pendingRpc.delete(key);
      clearTimeout(pending.timer);
      if (frame.ok !== true) {
        const errObj = frame.error && typeof frame.error === 'object' ? (frame.error as Record<string, unknown>) : {};
        const code = typeof errObj.code === 'string' ? errObj.code : 'openclaw_rpc_error';
        const msg = typeof errObj.message === 'string' ? errObj.message : code;
        const err = new Error(msg) as Error & { code?: string };
        err.code = code;
        pending.reject(err);
      } else {
        const payload = frame.payload && typeof frame.payload === 'object' && !Array.isArray(frame.payload)
          ? (frame.payload as Record<string, unknown>)
          : {};
        pending.resolve(payload);
      }
      return;
    }

    if (frame.type !== 'event' || typeof frame.event !== 'string') return;
    const evName = frame.event;
    const payload = frame.payload && typeof frame.payload === 'object' && !Array.isArray(frame.payload)
      ? (frame.payload as Record<string, unknown>)
      : {};
    const foundKeys = new Set<string>();
    const addKey = (o: unknown) => {
      if (!o || typeof o !== 'object' || Array.isArray(o)) return;
      const r = o as Record<string, unknown>;
      for (const k of ['sessionKey', 'sessionId', 'session_id']) {
        if (typeof r[k] === 'string' && (r[k] as string).length > 0) foundKeys.add(r[k] as string);
      }
    };
    addKey(payload); addKey(payload.request); addKey(payload.approval); addKey(payload.message);
    if (foundKeys.size !== 1 || !foundKeys.has(this._nativeSessionId)) return;

    if (evName === 'approval.requested') {
      this.handleApprovalRequested(payload);
      return;
    }

    if (evName === 'chat.delta' || evName === 'assistant.delta') {
      const rawDelta = typeof payload.delta === 'string' ? payload.delta : typeof payload.text === 'string' ? payload.text : '';
      const inRun = typeof payload.runId === 'string' ? payload.runId : null;
      const inMsg = typeof payload.messageId === 'string' ? payload.messageId : null;
      const adoptingClientTurn = Boolean(inRun && this._pendingClientTurnId && this._activeTurnId === this._pendingClientTurnId);
      if (!this._runningTurn || this._hydratingCompletion || (inRun && this._activeTurnId && inRun !== this._activeTurnId && !adoptingClientTurn) || (inMsg && this._activeItemId && inMsg !== this._activeItemId)) {
        this.beginTurn(inRun ?? this._activeTurnId, inMsg);
      } else {
        if (inRun) { this._activeTurnId = inRun; this._pendingClientTurnId = null; }
        if (inMsg) this._activeItemId = inMsg;
      }
      const cleaned = this.envelopeStripper.push(rawDelta);
      if (cleaned.length > 0) {
        const pushed = this.streamSanitizer.push(cleaned);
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

    if (evName === 'tool.start' || evName === 'tool.update' || evName === 'tool.result') {
      this.emitNormalized({
        kind: evName,
        payload: {
          tool_name: typeof payload.toolName === 'string' ? payload.toolName : typeof payload.tool === 'string' ? payload.tool : 'tool',
          ...(typeof payload.callId === 'string' ? { call_id: payload.callId } : {}),
          ...(typeof payload.output === 'string' ? { output: stripOpenClawInternalContextEnvelopes(payload.output) } : {}),
        },
      });
      return;
    }

    if (evName === 'chat.complete' || evName === 'chat.final' || evName === 'session.idle') {
      const stopReason = typeof payload.stopReason === 'string' ? payload.stopReason : 'end_turn';
      const messageId = typeof payload.messageId === 'string' ? payload.messageId : typeof payload.id === 'string' ? payload.id : '';
      if (typeof payload.runId === 'string') this._activeTurnId = payload.runId;
      if (messageId) this._activeItemId = messageId;
      if (payload.truncated === true && messageId) {
        const capturedGen = this._turnGen;
        const capturedTurnId = this._activeTurnId ?? 'turn_' + (this._eventSeq + 1);
        const capturedItemId = messageId;
        this._hydratingCompletion = true;
        const isStale = () => this._turnGen !== capturedGen || this._activeTurnId !== capturedTurnId || (this._activeItemId !== null && this._activeItemId !== capturedItemId);
        void this.fetchMessageFull(messageId)
          .then((full) => {
            if (!this._alive || this._fenced) return;
            const extra = { hydrated_via_message_get: true, truncated: full.truncated, bytes: full.bytes };
            if (isStale()) {
              this.emitNormalized({ kind: 'message.complete', turn_id: capturedTurnId, item_id: capturedItemId, redacted: full.redacted || undefined, payload: { text: full.text, stop_reason: stopReason, ...extra } });
              return;
            }
            this.finishActiveTurn(stopReason, full.text, extra, full.redacted);
          })
          .catch(() => {
            if (!this._alive || this._fenced) return;
            const fallback = typeof payload.text === 'string' ? stripOpenClawInternalContextEnvelopes(payload.text) : '';
            const extra = { truncated: true, hydrated_via_message_get: false };
            if (isStale()) {
              this.emitNormalized({ kind: 'message.complete', turn_id: capturedTurnId, item_id: capturedItemId, payload: { text: fallback, stop_reason: stopReason, ...extra } });
              return;
            }
            this.finishActiveTurn(stopReason, fallback || undefined, extra);
          });
        return;
      }
      const finalText = typeof payload.text === 'string' ? stripOpenClawInternalContextEnvelopes(payload.text) : undefined;
      this.finishActiveTurn(stopReason, finalText);
      return;
    }

    if (evName === 'chat.error' || evName === 'session.error') {
      const errMsg = typeof payload.message === 'string' ? payload.message : 'openclaw_gateway_error';
      this.emitNormalized({ kind: 'error', payload: { message: errMsg } });
      this._turnText = { text: '', bytes: 0 };
      this.streamSanitizer = new RelayV2StreamSanitizer(this.sanitizeOpts);
      this.envelopeStripper = new StatefulEnvelopeStripper();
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
        if (call.method === 'chat.send' || call.method === 'chat.steerNow') {
          this._ambiguousSendInFlight = true;
          this._lastAmbiguousIdempotencyKey = call.idempotencyKey ?? null;
        }
        clearTimeout(call.timer);
        const err = new Error('OpenClaw Gateway disconnected during ' + call.method) as Error & { code?: string };
        err.code = 'ambiguous_disconnect';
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
    for (const w of waiters) w.reject(new Error('OpenClawGatewaySession closed'));
    this.onExitCb?.({ code: fenced ? null : 0, signal, fenced, ...(transportOnly ? { transportOnly: true } : {}) });
  }

  async startInitialPrompt(text: string, opts: { turnId?: string; timeoutMs?: number } = {}): Promise<void> {
    if (!this._alive) throw new Error('OpenClawGatewaySession is closed');
    const idempotencyKey = opts.turnId ?? 'oc_turn_' + randomUUID().slice(0, 12);
    this.beginTurn(idempotencyKey, null, true);
    this.emitNormalized({ kind: 'session.state', turn_id: idempotencyKey, item_id: null, payload: { status: 'running', native_session_id: this._nativeSessionId } });
    try {
      const res = await this.sendRequest('chat.send', { sessionKey: this._nativeSessionId, message: text, idempotencyKey }, { timeoutMs: opts.timeoutMs, idempotencyKey });
      if (typeof res.runId === 'string' && this._runningTurn && this._activeTurnId === idempotencyKey) this._activeTurnId = res.runId;
    } catch (err) {
      this._runningTurn = false;
      const e = (err instanceof Error ? err : new Error(String(err))) as Error & { code?: string; deliveryUncertain?: boolean };
      if (this._ambiguousSendInFlight || e.code === 'ambiguous_disconnect' || e.code === 'rpc_timeout' || !this.ws.isOpen) {
        e.deliveryUncertain = true;
        this._turnStateUncertain = true;
      }
      throw e;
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
        reject(new Error('OpenClaw Gateway prompt turn timed out'));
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
    try { await this.startInitialPrompt(text, opts); } catch (err) { cancelRef.fn?.(); throw err; }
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
    const idempotencyKey = opts.turnId ?? 'oc_steer_' + randomUUID().slice(0, 12);

    if (mode === 'steer_now' || mode === 'immediate') {
      try {
        const res = await this.sendRequest(
          'chat.steerNow',
          {
            sessionKey: this._nativeSessionId,
            message,
            idempotencyKey,
            ...(opts.expectedTurnId ? { expectedRunId: opts.expectedTurnId } : {}),
          },
          { timeoutMs: opts.timeoutMs, idempotencyKey },
        );
        const runId = typeof res.runId === 'string' ? res.runId : this._activeTurnId ?? idempotencyKey;
        return {
          delivery_state: 'applied',
          confirmed: true,
          outcome: 'steered_mid_turn',
          turn_id: runId,
          receipt_id: idempotencyKey,
        };
      } catch (err) {
        const e = err as Error & { code?: string; deliveryUncertain?: boolean };
        if (this._ambiguousSendInFlight || e.code === 'ambiguous_disconnect' || e.code === 'rpc_timeout' || e.deliveryUncertain) {
          return { delivery_state: 'outcome_unknown', confirmed: false, error: 'ambiguous_disconnect_reconciling' };
        }
        if (e.code === 'turn_already_ended' || e.code === 'no_active_run') {
          return { delivery_state: 'rejected', confirmed: false, error: 'turn_already_ended' };
        }
        return { delivery_state: 'rejected', confirmed: false, error: e.message || 'openclaw_steer_failed' };
      }
    }

    if (mode === 'interrupt_and_steer') {
      if (this._runningTurn || this._turnStateUncertain) {
        const aborted = await this.interruptTurn(opts.timeoutMs);
        if (!aborted) return { delivery_state: 'rejected', confirmed: false, error: 'abort_failed' };
      }
    }

    const startedIdle = !this._runningTurn || mode === 'interrupt_and_steer';
    if (startedIdle) this.beginTurn(idempotencyKey, null, true);
    try {
      const res = await this.sendRequest(
        'chat.send',
        { sessionKey: this._nativeSessionId, message, idempotencyKey, mode },
        { timeoutMs: opts.timeoutMs, idempotencyKey },
      );
      const status = typeof res.status === 'string' ? res.status : 'running';
      const runId = typeof res.runId === 'string' ? res.runId : idempotencyKey;
      if (status === 'queued') {
        if (startedIdle && this._activeTurnId === idempotencyKey && this._turnText.bytes === 0) this._runningTurn = false;
        return { delivery_state: 'applied', confirmed: true, outcome: 'accepted_queued', turn_id: runId, receipt_id: idempotencyKey };
      }
      if (!this._runningTurn && this._lastCompletedTurnId !== runId) {
        this.beginTurn(runId);
      } else if (this._runningTurn && this._activeTurnId === idempotencyKey) {
        this._activeTurnId = runId;
        this._activeItemId = 'msg_' + runId;
      }
      return {
        delivery_state: 'applied',
        confirmed: true,
        outcome: mode === 'interrupt_and_steer' ? 'steered_mid_turn' : 'started_new_turn',
        turn_id: runId,
        receipt_id: idempotencyKey,
      };
    } catch (err) {
      if (startedIdle && this._activeTurnId === idempotencyKey && this._turnText.bytes === 0) this._runningTurn = false;
      const e = err as Error & { code?: string; deliveryUncertain?: boolean };
      if (this._ambiguousSendInFlight || e.code === 'ambiguous_disconnect' || e.code === 'rpc_timeout' || e.deliveryUncertain) {
        this._turnStateUncertain = true;
        return { delivery_state: 'outcome_unknown', confirmed: false, error: 'ambiguous_disconnect_reconciling' };
      }
      return { delivery_state: 'rejected', confirmed: false, error: e.message || 'openclaw_send_failed' };
    }
  }

  async interruptTurn(timeoutMs?: number): Promise<boolean> {
    if (!this._alive || !this.ws.isOpen) return false;
    try {
      await this.sendRequest('chat.abort', { sessionKey: this._nativeSessionId }, { timeoutMs: timeoutMs ?? 5_000 });
      this._runningTurn = false;
      this._turnStateUncertain = false;
      return true;
    } catch { // silent-read-ok: abort failure reported cleanly as false
      return false;
    }
  }

  async resolveApprovalDetailed(input: RelayV2ApprovalResolveInput): Promise<RelayV2ApprovalResolveOutcome> {
    if (this._conflictedApprovalIds.has(input.nativeRequestId)) return { ok: false, error: 'approval_conflict' };
    if (this._resolvingApprovals.has(input.nativeRequestId)) return { ok: false, error: 'approval_resolution_in_flight' };
    const pending = this._pendingApprovals.get(input.nativeRequestId);
    if (!pending) return { ok: false, error: 'approval_not_found_or_already_resolved' };
    const verdict = validateGatewayApprovalResolve(input.decision, pending.canonicalActionSha256, input.canonicalActionSha256);
    if (!verdict.ok) return verdict;
    if (!this._alive || !this.ws.isOpen) return { ok: false, error: 'approval_transport_gone' };
    clearTimeout(pending.timer);
    this._pendingApprovals.delete(input.nativeRequestId);
    this._resolvingApprovals.add(input.nativeRequestId);
    try {
      await this.sendRequest('approval.resolve', {
        approvalId: input.nativeRequestId,
        decision: verdict.approved ? 'approve' : 'deny',
        ...(input.note ? { note: input.note } : {}),
      });
      return { ok: true };
    } catch (err) {
      const e = err as Error & { code?: string; deliveryUncertain?: boolean };
      if (e.code === 'ambiguous_disconnect' || e.code === 'rpc_timeout' || e.deliveryUncertain || !this.ws.isOpen) {
        return { ok: false, outcomeUnknown: true, error: 'approval_delivery_unconfirmed' };
      }
      return { ok: false, error: e.code || e.message || 'approval_resolve_rejected' };
    } finally {
      this._resolvingApprovals.delete(input.nativeRequestId);
    }
  }

  async reconcileWithServer(commandIdempotencyKey: string | null = null): Promise<ReconcileResult> {
    if (!this._alive || !this.ws.isOpen) {
      return { outcome: 'native_unconfirmable', native_session_id: this._nativeSessionId, detail: 'socket_closed' };
    }
    try {
      const desc = await this.sendRequest('sessions.describe', { sessionKey: this._nativeSessionId });
      const st = typeof desc.status === 'string' ? desc.status : '';
      if (st === 'not_found') { this._turnStateUncertain = false; this._ambiguousSendInFlight = false; this._runningTurn = false; return { outcome: 'native_not_found', native_session_id: this._nativeSessionId }; }
      if (st === 'running' || desc.activeRunId) {
        this._ambiguousSendInFlight = false; this._turnStateUncertain = false; this._runningTurn = true;
        const matched = Boolean(commandIdempotencyKey && (desc.activeRunId === commandIdempotencyKey || desc.activeIdempotencyKey === commandIdempotencyKey));
        return { outcome: 'native_running', native_session_id: this._nativeSessionId, ...(matched ? { command_confirmed: true } : {}) };
      }
      if (st !== 'idle') {
        return { outcome: 'native_unconfirmable', native_session_id: this._nativeSessionId, detail: st ? 'unknown_status_' + st : 'missing_status' };
      }
      if (commandIdempotencyKey) {
        const histLimit = 25;
        const hist = await this.sendRequest('chat.history', { sessionKey: this._nativeSessionId, limit: histLimit });
        const msgs = Array.isArray(hist.messages) ? hist.messages : [];
        const found = msgs.some((m) => {
          if (!m || typeof m !== 'object') return false;
          const rec = m as Record<string, unknown>;
          return rec.idempotencyKey === commandIdempotencyKey || rec.runId === commandIdempotencyKey;
        });
        const windowIncomplete = hist.hasMore === true || hist.has_more === true || msgs.length >= histLimit;
        this._ambiguousSendInFlight = false; this._turnStateUncertain = false; this._runningTurn = false;
        return {
          outcome: found ? 'native_idle_applied' : windowIncomplete ? 'native_unconfirmable' : 'native_idle_not_applied',
          native_session_id: this._nativeSessionId,
          ...(found || !windowIncomplete ? { command_confirmed: true } : {}),
        };
      }
      this._ambiguousSendInFlight = false; this._turnStateUncertain = false; this._runningTurn = false;
      return { outcome: 'native_idle_applied', native_session_id: this._nativeSessionId };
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
      outcome: this._ambiguousSendInFlight || this._transportDisconnected || this._turnStateUncertain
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
      const err = new Error(reason) as Error & { code?: string; deliveryUncertain?: boolean };
      err.code = 'ambiguous_disconnect';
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
    if (this._runningTurn || this._turnStateUncertain) {
      if (!this.ws.isOpen) return { stopped: false, exitCode: null, signal: null };
      const aborted = await this.interruptTurn(Math.min(graceMs, 2_000));
      if (!aborted) return { stopped: false, exitCode: null, signal: null };
    }
    this._gracefullyStopped = true;
    this._alive = false;
    this._runningTurn = false;
    this._turnStateUncertain = false;
    this.rejectPendingRpcs('OpenClawGatewaySession stopped');
    this.notifyExit(null, false, false);
    this.ws.close(1000, 'session_stopped');
    return { stopped: true, exitCode: 0, signal: null };
  }

  disposeLocalTransport(): void {
    this._transportDisconnected = true;
    this._alive = false;
    this._runningTurn = false;
    this.rejectPendingRpcs('OpenClawGatewaySession transport disposed');
    this.notifyExit(null, false, true);
    this.ws.terminateSync();
  }

  killImmediateSync(_reason?: string): void {
    this._fenced = true;
    this._transportDisconnected = true;
    this._alive = false;
    this._runningTurn = false;
    try { if (this.ws.isOpen) this.ws.sendText(JSON.stringify({ type: 'req', id: 'oc_fence_' + (++this._rpcSeq), method: 'chat.abort', params: { sessionKey: this._nativeSessionId } })); } catch { /* silent-read-ok: best-effort abort before fence */ }
    this.rejectPendingRpcs('OpenClawGatewaySession fenced');
    this.notifyExit('SIGKILL', true, true);
    this.ws.terminateSync();
  }
}

function sendBootRequest(
  ws: PinnedWebSocketHandle,
  id: string,
  method: string,
  params: Record<string, unknown>,
  timeoutMs: number,
  bufferedOut: string[],
  bufState: { bytes: number },
): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const pushBuf = (raw: string) => {
      try { pushBoundedBootFrame(bufferedOut, bufState, raw); } catch (err) {
        if (!settled) { settled = true; clearTimeout(timer); reject(err instanceof Error ? err : new Error(String(err))); }
        ws.terminateSync();
      }
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error('OpenClaw Gateway boot RPC timed out: ' + method));
    }, timeoutMs);
    timer.unref?.();
    ws.setHandlers({
      onMessage: (raw) => {
        if (settled) { pushBuf(raw); return; }
        const frame = parseJsonRecord(raw);
        if (!frame || frame.type !== 'res' || String(frame.id ?? '') !== id) { pushBuf(raw); return; }
        settled = true;
        clearTimeout(timer);
        if (frame.ok !== true) {
          const errObj = frame.error && typeof frame.error === 'object' ? (frame.error as Record<string, unknown>) : {};
          const errMsg = String(errObj.message ?? errObj.code ?? 'failed');
          const err = new Error('OpenClaw Gateway ' + method + ' error: ' + errMsg) as Error & { code?: string };
          if (errObj.code === 'not_found' || errObj.code === 'session_not_found' || /not[_\s-]?found/i.test(errMsg)) err.code = 'native_not_found';
          reject(err);
          return;
        }
        const payload = frame.payload && typeof frame.payload === 'object' && !Array.isArray(frame.payload)
          ? (frame.payload as Record<string, unknown>)
          : {};
        resolve(payload);
      },
      onClose: (info) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(new Error('OpenClaw Gateway closed during ' + method + ' (' + info.code + ': ' + info.reason + ')'));
      },
      onError: (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      },
    });
    try {
      ws.sendText(JSON.stringify({ type: 'req', id, method, params }));
    } catch (err) {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    }
  });
}

export async function startOpenClawGatewaySession(opts: OpenClawGatewayStartOptions): Promise<OpenClawGatewaySession> {
  const { url } = resolveOpenClawGatewayUrl({ url: opts.url, env: opts.env });
  if (!url) throw new Error('OpenClaw Gateway URL not configured (set ' + OPENCLAW_GATEWAY_URL_ENV_VAR + ' or worker config)');
  const token = resolveOpenClawToken({ token: opts.token, tokenFile: opts.tokenFile, disableEnvCredentialFallback: opts.disableEnvCredentialFallback, env: opts.env });
  const device = resolveOpenClawDeviceIdentity({ deviceId: opts.deviceId, privateKeyPem: opts.privateKeyPem, privateKeyFile: opts.privateKeyFile, env: opts.env });
  const timeoutMs = opts.timeoutMs ?? 10_000;
  const ws = await connectPinnedWebSocket({ url, ...(opts.policy ?? {}), timeoutMs });

  let nativeSessionId: string;
  let initialRunningTurn = false;
  let initialTurnStateUncertain = false;
  let initialActiveTurnId: string | null = null;
  let buffered: string[] = [];
  try {
    const hs = await performOpenClawV4Handshake({ ws, token, device, role: opts.role ?? 'operator', scopes: opts.scopes ?? DEFAULT_OPERATOR_SCOPES, timeoutMs });
    buffered = hs.buffered;
    const bufState = { bytes: buffered.reduce((acc, s) => acc + Buffer.byteLength(s, 'utf8'), 0) };
    if (opts.nativeSessionIdToLoad) {
      const desc = await sendBootRequest(ws, 'oc_desc_1', 'sessions.describe', { sessionKey: opts.nativeSessionIdToLoad }, timeoutMs, buffered, bufState);
      if (typeof desc.sessionKey === 'string' && desc.sessionKey.length > 0 && desc.sessionKey !== opts.nativeSessionIdToLoad) {
        throw new Error('openclaw_describe_session_key_mismatch');
      }
      nativeSessionId = opts.nativeSessionIdToLoad;
      const st = typeof desc.status === 'string' ? desc.status : '';
      if (st === 'not_found') {
        const err = new Error('OpenClaw Gateway session not found: ' + opts.nativeSessionIdToLoad) as Error & { code?: string };
        err.code = 'native_not_found';
        throw err;
      }
      if (st === 'running' || Boolean(desc.activeRunId)) {
        initialRunningTurn = true;
        initialActiveTurnId = typeof desc.activeRunId === 'string' ? desc.activeRunId : null;
      } else if (st !== 'idle') {
        initialTurnStateUncertain = true;
      }
    } else {
      const created = await sendBootRequest(ws, 'oc_create_1', 'sessions.create', {
        cwd: opts.cwd, ...(opts.title ? { title: opts.title } : {}), ...(opts.idempotencyKey ? { idempotencyKey: opts.idempotencyKey } : {}),
      }, timeoutMs, buffered, bufState);
      const key = typeof created.sessionKey === 'string' ? created.sessionKey : typeof created.sessionId === 'string' ? created.sessionId : '';
      if (!key) throw new Error('OpenClaw Gateway sessions.create response missing sessionKey');
      nativeSessionId = key;
    }
    await sendBootRequest(ws, 'oc_sub_1', 'sessions.subscribe', { sessionKey: nativeSessionId }, timeoutMs, buffered, bufState);
  } catch (err) {
    ws.terminateSync();
    throw err;
  }

  const secretNeedles = token && token.length >= 8 ? [token] : [];
  const sanitizeOpts: RelayV2SanitizeOpts = {
    ...(opts.sanitizeOpts ?? {}),
    allowedWorkspaceRoots: opts.sanitizeOpts?.allowedWorkspaceRoots ?? [opts.cwd],
    extraNeedles: [...(opts.sanitizeOpts?.extraNeedles ?? []), ...secretNeedles],
  };
  const session = new OpenClawGatewaySession({
    sessionId: opts.sessionId, targetId: opts.targetId ?? 'local-uds', workspaceHandle: opts.workspaceHandle ?? 'default',
    leaseEpoch: opts.leaseEpoch ?? 1, workerIncarnationId: opts.workerIncarnationId ?? 'winc_local',
    nativeSessionId, deviceId: device.deviceId, ws, sanitizeOpts,
    beforeEmitStdout: opts.beforeEmitStdout, approvalTimeoutMs: opts.approvalTimeoutMs ?? RELAY_V2_DEFAULT_APPROVAL_TIMEOUT_MS,
    timeoutMs, initialRunningTurn, initialTurnStateUncertain, initialActiveTurnId,
    onEvent: opts.onEvent, onApprovalRequest: opts.onApprovalRequest, onApprovalConflict: opts.onApprovalConflict, onExit: opts.onExit,
  });
  if (buffered.length > 0) session.replayBufferedMessages(buffered);
  if (opts.initialPrompt && opts.initialPrompt.trim().length > 0) { try { await session.startInitialPrompt(opts.initialPrompt, { turnId: opts.idempotencyKey, timeoutMs }); } catch (err) { session.disposeLocalTransport(); throw err; } }
  return session;
}

export class OpenClawGatewayDriver implements SessionDriverAdapter {
  readonly driver_id = OPENCLAW_GATEWAY_DRIVER_ID;
  readonly harness_id = OPENCLAW_GATEWAY_HARNESS_ID;
  private readonly opts: OpenClawGatewayDriverOptions;
  private readonly sessions = new Map<string, OpenClawGatewaySession>();
  constructor(opts: OpenClawGatewayDriverOptions = {}) { this.opts = opts; }

  async probe(): Promise<DriverCapabilities> {
    const desc = await probeOpenClawGatewayDriver({ ...this.opts, live: true });
    if (!desc.available) throw new Error(desc.probe_error ?? 'openclaw_gateway_unavailable');
    return {
      driver_id: this.driver_id, harness_id: this.harness_id, harness_version: '4', protocol_version: OPENCLAW_GATEWAY_PROTOCOL_VERSION,
      supports_proven_mid_turn_steer: true, supports_queued_prompt: true, supports_interrupt_turn: true,
      supports_approvals: true, can_enforce_approvals: false, supports_elicitation_form: false, supports_elicitation_url: false,
      supports_native_resume: true, supports_native_reconcile: true, supports_diff_snapshot: false,
    };
  }

  getActiveSession(sessionId: string): OpenClawGatewaySession | undefined { return this.sessions.get(sessionId); }

  private async openSession(
    req: { session_id: string; workspace_handle: string; lease_epoch: number; worker_incarnation_id: string; workspace_root?: string; prompt?: string; title?: string; idempotency_key: string; require_enforced_approvals: boolean },
    sink: NormalizedEventSink,
    nativeSessionIdToLoad?: string,
  ): Promise<DriverSessionHandle> {
    if (req.require_enforced_approvals) throw new Error('OpenClawGatewayDriver advertises can_enforce_approvals=false until OS-isolated proof passes');
    const cwd = req.workspace_root ?? process.cwd();
    const session = await startOpenClawGatewaySession({
      ...this.opts, sessionId: req.session_id, cwd, targetId: this.opts.targetId ?? 'local-uds', workspaceHandle: req.workspace_handle, leaseEpoch: req.lease_epoch, workerIncarnationId: req.worker_incarnation_id, title: req.title, initialPrompt: req.prompt, nativeSessionIdToLoad, idempotencyKey: req.idempotency_key,
      onEvent: (ev) => { void sink.emit(ev); },
      onApprovalRequest: (apr) => { void sink.requestApproval({ native_request_id: apr.native_request_id, action_kind: apr.action_kind, action: apr.action, display_title: apr.display_title, display_summary: apr.display_summary, expires_at: apr.expires_at, turn_id: apr.turn_id ?? undefined, item_id: apr.item_id ?? undefined }); },
    });
    this.sessions.set(req.session_id, session);
    return { session_id: req.session_id, driver_id: this.driver_id, harness_id: this.harness_id, native_session_id: session.nativeSessionId ?? nativeSessionIdToLoad ?? 'oc_' + req.session_id, lease_epoch: req.lease_epoch, worker_incarnation_id: req.worker_incarnation_id, workspace_root: cwd };
  }

  startSession(req: DriverStartRequest, sink: NormalizedEventSink): Promise<DriverSessionHandle> { return this.openSession(req, sink); }
  resumeSession(req: DriverResumeRequest, sink: NormalizedEventSink): Promise<DriverSessionHandle> { return this.openSession(req, sink, req.native_session_id); }

  async reconcileSession(nativeSessionId: string | null, commandIdempotencyKey: string | null): Promise<ReconcileResult> {
    for (const s of this.sessions.values()) {
      if (nativeSessionId && s.nativeSessionId === nativeSessionId) return await s.reconcileWithServer(commandIdempotencyKey);
    }
    return { outcome: 'native_not_found', native_session_id: nativeSessionId };
  }

  async steer(handle: DriverSessionHandle, req: DriverSteerRequest): Promise<DriverSteerResult> {
    const session = this.sessions.get(handle.session_id);
    if (!session) throw new Error('OpenClawGatewayDriver session not found: ' + handle.session_id);
    const res = await session.steer(req.text, req.mode, { turnId: req.idempotency_key, expectedTurnId: req.expected_turn_id });
    if (res.delivery_state === 'rejected') {
      if (res.error === 'turn_already_ended') throw relaySteerModeError('relay_turn_already_ended', handle.session_id);
      throw new Error(res.error ?? 'openclaw_gateway_steer_rejected');
    }
    return { ack_state: res.confirmed ? 'accepted_proven' : 'written_local', outcome: res.outcome ?? 'started_new_turn', ...(res.turn_id ? { native_turn_id: res.turn_id } : {}) };
  }

  async resolveApproval(handle: DriverSessionHandle, req: DriverApprovalResolution): Promise<void> {
    const session = this.sessions.get(handle.session_id);
    if (!session) throw new Error('OpenClawGatewayDriver session not found: ' + handle.session_id);
    const out = await session.resolveApprovalDetailed({ nativeRequestId: req.native_request_id, decision: req.decision, canonicalActionSha256: req.canonical_action_sha256, note: req.note });
    if (!out.ok) throw new Error(out.error ?? 'openclaw_gateway_approval_resolution_failed');
  }

  async interruptTurn(handle: DriverSessionHandle): Promise<void> { await this.sessions.get(handle.session_id)?.interruptTurn(); }

  async quiesceAndStop(handle: DriverSessionHandle): Promise<{ quiesced: boolean; native_receipt?: string }> {
    const session = this.sessions.get(handle.session_id);
    if (!session) return { quiesced: true };
    const res = await session.stopGraceful();
    if (res.stopped) this.sessions.delete(handle.session_id);
    return { quiesced: res.stopped, native_receipt: JSON.stringify({ stopped: res.stopped }) };
  }

  async exportCheckpoint(handle: DriverSessionHandle): Promise<DriverCheckpointExport> {
    const session = this.sessions.get(handle.session_id);
    return { native_session_id: session?.nativeSessionId ?? handle.native_session_id, exported_at: new Date().toISOString(), metadata: { driver_id: this.driver_id, protocol: OPENCLAW_GATEWAY_PROTOCOL_VERSION, ...(session ? { device_id: session.deviceId } : {}) } };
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
