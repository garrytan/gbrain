/**
 * Zero-dependency OpenCode V2 HTTP+SSE driver for GBrain Agent Relay v2
 * (Sections 1.1, 5.3, 9.2).
 *
 * Contract highlights:
 *   - Routes every outbound HTTP and SSE connect through net-guard-v2 with D1
 *     loopback/tailnet posture and connect-time IP pinning.
 *   - Strictly probes GET /api/info and refuses OpenCode V1 (404/405/501,
 *     non-JSON SPA fallback, or version < 2.0.0) with
 *     relay_driver_version_incompatible.
 *   - Supports POST /api/session, POST /api/session/{id}/prompt,
 *     POST /api/session/{id}/interrupt?resume=true (interrupt_and_steer) and
 *     ?resume=false (interruptTurn), GET /api/session/{id}/message (reconcile),
 *     GET /api/session/{id}/diff (sanitized diff snapshot), and GET /api/event
 *     SSE streaming with 16 KiB hold-back sanitization.
 *   - Keeps REST permission replies gated off (supports_approvals=false,
 *     can_enforce_approvals=false) until OpenCode 2.4.6 OpenAPI reply verb is
 *     verified, emitting a clear notice directing interactive approvals to
 *     opencode acp.
 *
 * Strictly engine-free; zero external npm deps; zero src/relay/ imports.
 */
import { randomUUID } from 'node:crypto';
import {
  relayDriverVersionIncompatibleError,
  relaySecretBlockedError,
  relaySteerModeError,
} from '../errors.ts';
import {
  RelayV2StreamSanitizer,
  relayV2Sanitize,
  type RelayV2SanitizeOpts,
} from '../sanitize.ts';
import {
  openPinnedSseStream,
  pinnedGatewayHttpRequest,
  readPrivateGatewaySecretFile,
  redactGatewayUrlForDisplay,
  resolveAndPinGatewayTarget,
  type GatewayTransportPolicyOptions,
  type PinnedSseEvent,
  type PinnedSseStreamHandle,
} from './gateway-transport.ts';
import {
  appendCappedUtf8Text,
  clampEventPayload,
  type RelayV2DriverDescriptor,
  type RelayV2DriverEmittedEvent,
  type RelayV2ManagedSession,
  type RelayV2SessionReconcileReport,
  type RelayV2SessionSteerResult,
} from './stream-helpers.ts';
import type {
  DriverApprovalResolution,
  DriverCapabilities,
  DriverCheckpointExport,
  DriverResumeRequest,
  DriverSessionHandle,
  DriverStartRequest,
  DriverSteerRequest,
  DriverSteerResult,
  NormalizedEventSink,
  ReconcileResult,
  SessionDriverAdapter,
} from './types.ts';

export const OPENCODE_V2_DRIVER_ID = 'opencode-v2' as const;
export const OPENCODE_V2_HARNESS_ID = 'opencode' as const;
export const OPENCODE_V2_PROTOCOL_VERSION = 'opencode-v2' as const;
export const OPENCODE_V2_URL_ENV_VAR = 'GBRAIN_RELAY_V2_OPENCODE_URL' as const;
export const OPENCODE_V2_PASSWORD_ENV_VAR = 'GBRAIN_RELAY_V2_OPENCODE_PASSWORD' as const;
export const OPENCODE_V2_PASSWORD_PATH_ENV_VAR = 'GBRAIN_RELAY_V2_OPENCODE_PASSWORD_PATH' as const;

const SEMVER_MAJOR_RE = /^[vV]?(\d+)(?:\.(\d+))?(?:\.(\d+))?/;

export interface OpenCodeV2ProbeOptions {
  baseUrl?: string;
  username?: string;
  password?: string;
  passwordFile?: string;
  disableEnvCredentialFallback?: boolean;
  env?: Record<string, string | undefined>;
  policy?: GatewayTransportPolicyOptions;
  live?: boolean;
  timeoutMs?: number;
}

export interface OpenCodeV2InfoResult {
  ok: boolean;
  isV1: boolean;
  version?: string;
  apiVersion?: number;
  info?: Record<string, unknown>;
  error?: string;
  detail?: string;
}

export interface OpenCodeV2StartOptions {
  sessionId: string;
  cwd: string;
  baseUrl?: string;
  username?: string;
  password?: string;
  passwordFile?: string;
  disableEnvCredentialFallback?: boolean;
  title?: string;
  initialPrompt?: string;
  nativeSessionIdToLoad?: string;
  idempotencyKey?: string;
  env?: Record<string, string | undefined>;
  policy?: GatewayTransportPolicyOptions;
  sanitizeOpts?: RelayV2SanitizeOpts;
  beforeEmitStdout?: () => boolean;
  timeoutMs?: number;
  onEvent: (event: RelayV2DriverEmittedEvent) => void;
  onExit?: (info: { code: number | null; signal: NodeJS.Signals | null; fenced: boolean; transportOnly?: boolean }) => void;
}

export interface OpenCodeV2DriverOptions {
  baseUrl?: string;
  username?: string;
  password?: string;
  passwordFile?: string;
  disableEnvCredentialFallback?: boolean;
  env?: Record<string, string | undefined>;
  policy?: GatewayTransportPolicyOptions;
  timeoutMs?: number;
}

function resolveOpenCodeBaseUrl(opts: { baseUrl?: string; env?: Record<string, string | undefined> }): {
  baseUrl: string | null;
  source: 'override' | 'env' | 'missing';
} {
  if (opts.baseUrl && opts.baseUrl.trim().length > 0) {
    return { baseUrl: opts.baseUrl.trim().replace(/\/+$/, ''), source: 'override' };
  }
  const env = opts.env ?? process.env;
  const fromEnv = env[OPENCODE_V2_URL_ENV_VAR];
  if (typeof fromEnv === 'string' && fromEnv.trim().length > 0) {
    return { baseUrl: fromEnv.trim().replace(/\/+$/, ''), source: 'env' };
  }
  return { baseUrl: null, source: 'missing' };
}

export function resolveOpenCodeAuth(opts: {
  username?: string;
  password?: string;
  passwordFile?: string;
  disableEnvCredentialFallback?: boolean;
  env?: Record<string, string | undefined>;
}): { headers: Record<string, string>; secretNeedles: string[] } {
  const env = opts.env ?? process.env;
  const username = (opts.username ?? 'opencode').trim() || 'opencode';
  const resolvedValue: string | null = (() => {
    if (typeof opts.password === 'string' && opts.password.length > 0) return opts.password;
    if (opts.passwordFile && opts.passwordFile.trim().length > 0) {
      return readPrivateGatewaySecretFile(opts.passwordFile.trim(), 'OpenCode V2 password');
    }
    if (opts.disableEnvCredentialFallback) return null;
    const pathFromEnv = env[OPENCODE_V2_PASSWORD_PATH_ENV_VAR];
    if (typeof pathFromEnv === 'string' && pathFromEnv.trim().length > 0) {
      return readPrivateGatewaySecretFile(pathFromEnv.trim(), 'OpenCode V2 password');
    }
    const directFromEnv = env[OPENCODE_V2_PASSWORD_ENV_VAR];
    if (typeof directFromEnv === 'string' && directFromEnv.length > 0) return directFromEnv;
    return null;
  })();

  if (!resolvedValue) return { headers: {}, secretNeedles: [] };
  const encoded = Buffer.from(username + ':' + resolvedValue, 'utf8').toString('base64');
  const needles: string[] = [];
  if (resolvedValue.length >= 8) needles.push(resolvedValue);
  if (encoded.length >= 8) needles.push(encoded);
  return {
    headers: { Authorization: 'Basic ' + encoded },
    secretNeedles: needles,
  };
}

function parseMajorVersion(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw)) return Math.floor(raw);
  if (typeof raw !== 'string') return null;
  const m = raw.trim().match(SEMVER_MAJOR_RE);
  if (!m) return null;
  const major = Number.parseInt(m[1]!, 10);
  return Number.isInteger(major) ? major : null;
}

function parseJsonObject(raw: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch { // silent-read-ok: malformed JSON body returns null for explicit V1/error handling
    return null;
  }
}

/**
 * Probe GET /api/info on an OpenCode endpoint and strictly refuse V1 servers.
 * OpenCode V1 (1.x) lacks /api/info (404/405/501 or HTML SPA fallback) or
 * advertises major version < 2.
 */
export async function probeOpenCodeV2Server(opts: {
  baseUrl: string;
  headers?: Record<string, string>;
  policy?: GatewayTransportPolicyOptions;
  timeoutMs?: number;
}): Promise<OpenCodeV2InfoResult> {
  const cleanBase = opts.baseUrl.replace(/\/+$/, '');
  const res = await pinnedGatewayHttpRequest({
    url: cleanBase + '/api/info',
    method: 'GET',
    headers: { Accept: 'application/json', ...(opts.headers ?? {}) },
    ...(opts.policy ?? {}),
    timeoutMs: opts.timeoutMs ?? 8_000,
    maxResponseBytes: 128 * 1024,
  });

  if (res.statusCode === 404 || res.statusCode === 405 || res.statusCode === 501) {
    return {
      ok: false,
      isV1: true,
      error: 'opencode_v1_rejected_api_info_absent',
      detail: 'GET /api/info returned HTTP ' + res.statusCode + '; OpenCode V1 is unsupported (requires V2 >= 2.0.0)',
    };
  }
  if (res.statusCode === 401 || res.statusCode === 403) {
    return {
      ok: false,
      isV1: false,
      error: 'opencode_auth_failed',
      detail: 'GET /api/info returned HTTP ' + res.statusCode + '; check OpenCode V2 Basic Auth credentials',
    };
  }
  if (res.statusCode < 200 || res.statusCode >= 300) {
    return {
      ok: false,
      isV1: false,
      error: 'opencode_info_http_' + res.statusCode,
      detail: 'GET /api/info returned unexpected HTTP ' + res.statusCode,
    };
  }

  const parsed = parseJsonObject(res.body);
  if (!parsed) {
    return {
      ok: false,
      isV1: true,
      error: 'opencode_v1_rejected_non_json_info',
      detail: 'GET /api/info did not return a JSON object (OpenCode V1 SPA fallback rejected)',
    };
  }

  const rawVersion =
    typeof parsed.version === 'string'
      ? parsed.version
      : typeof parsed.serverVersion === 'string'
        ? parsed.serverVersion
        : typeof parsed.opencode_version === 'string'
          ? parsed.opencode_version
          : '';
  const versionMajor = parseMajorVersion(rawVersion);
  const rawApiVer = parsed.apiVersion ?? parsed.api_version;
  const apiMajor = rawApiVer !== undefined ? parseMajorVersion(rawApiVer) : null;

  if (versionMajor === null && apiMajor === null) {
    return {
      ok: false,
      isV1: true,
      error: 'opencode_v1_rejected_missing_version',
      detail: 'GET /api/info JSON did not declare a V2 version field',
    };
  }
  if ((versionMajor !== null && versionMajor < 2) || (apiMajor !== null && apiMajor < 2)) {
    return {
      ok: false,
      isV1: true,
      error: 'opencode_v1_rejected_version_below_2',
      detail: 'OpenCode server reported V1 version (' + (rawVersion || String(rawApiVer)) + '); V2 (>= 2.0.0) is required',
    };
  }

  return {
    ok: true,
    isV1: false,
    version: rawVersion || '2.0.0',
    apiVersion: apiMajor ?? versionMajor ?? 2,
    info: parsed,
  };
}

export async function probeOpenCodeV2Driver(
  opts: OpenCodeV2ProbeOptions = {},
): Promise<RelayV2DriverDescriptor> {
  const { baseUrl, source } = resolveOpenCodeBaseUrl(opts);
  const baseDescriptor: RelayV2DriverDescriptor = {
    driver_id: OPENCODE_V2_DRIVER_ID,
    harness_id: OPENCODE_V2_HARNESS_ID,
    protocol: 'opencode-v2',
    protocol_version: OPENCODE_V2_PROTOCOL_VERSION,
    available: false,
    binary_path: baseUrl ? redactGatewayUrlForDisplay(baseUrl) : null,
    binary_source: source,
    supports_proven_mid_turn_steer: false,
    supports_queued_prompt: false,
    supports_interrupt_turn: true,
    supports_approvals: false,
    can_enforce_approvals: false,
    supports_elicitation_form: false,
    supports_elicitation_url: false,
    supports_native_resume: true,
    supports_session_load: true,
  };

  if (!baseUrl) {
    return { ...baseDescriptor, probe_error: 'endpoint_not_configured' };
  }

  try {
    await resolveAndPinGatewayTarget(baseUrl, 'http', {
      ...(opts.policy ?? {}),
      deadlineMs: Date.now() + (opts.timeoutMs ?? 5_000),
    });
  } catch (err) {
    return {
      ...baseDescriptor,
      probe_error: err instanceof Error ? err.message : String(err),
    };
  }

  if (!opts.live) {
    return { ...baseDescriptor, available: true };
  }

  let authHeaders: Record<string, string>;
  try {
    authHeaders = resolveOpenCodeAuth(opts).headers;
  } catch (err) {
    return {
      ...baseDescriptor,
      probe_error: err instanceof Error ? err.message : String(err),
    };
  }

  try {
    const info = await probeOpenCodeV2Server({
      baseUrl,
      headers: authHeaders,
      policy: opts.policy,
      timeoutMs: opts.timeoutMs,
    });
    if (!info.ok) {
      return {
        ...baseDescriptor,
        available: false,
        probe_error: info.error ?? 'probe_failed',
      };
    }
    return {
      ...baseDescriptor,
      available: true,
      protocol_version: 'opencode-v2/' + (info.version ?? '2'),
    };
  } catch (err) {
    return {
      ...baseDescriptor,
      available: false,
      probe_error: err instanceof Error ? err.message : String(err),
    };
  }
}

export class OpenCodeV2Session implements RelayV2ManagedSession {
  readonly sessionId: string;
  readonly harnessId = OPENCODE_V2_HARNESS_ID;
  readonly driverId = OPENCODE_V2_DRIVER_ID;
  readonly pid: number | null = null;
  readonly negotiatedProtocolVersion: string;
  readonly serverVersion: string;
  readonly pinnedIp: string;

  private readonly baseUrl: string;
  private readonly authHeaders: Record<string, string>;
  private readonly policy: GatewayTransportPolicyOptions;
  private readonly sanitizeOpts: RelayV2SanitizeOpts;
  private readonly beforeEmitStdout?: () => boolean;
  private readonly onEventCb: (ev: RelayV2DriverEmittedEvent) => void;
  private readonly onExitCb?: (info: { code: number | null; signal: NodeJS.Signals | null; fenced: boolean; transportOnly?: boolean }) => void;
  private streamSanitizer: RelayV2StreamSanitizer;
  private readonly timeoutMs: number;

  private _nativeSessionId: string;
  private _alive = true;
  private _runningTurn = false;
  private _turnStateUncertain = false;
  private _fenced = false;
  private _transportDisconnected = false;
  private _exitNotified = false;
  private _activeTurnId: string | null = null;
  private _activeItemId: string | null = null;
  private _lastCompletedTurnId: string | null = null;
  private _pendingClientTurnId: string | null = null;
  private _lastStopReason: string | null = null;
  private _eventSeq = 0;
  private _turnText = { text: '', bytes: 0 };
  private _sseStream: PinnedSseStreamHandle | null = null;
  private _turnWaiters: Array<{ resolve: (v: { stopReason: string; turnId: string }) => void; reject: (e: Error) => void }> = [];

  constructor(params: {
    sessionId: string;
    nativeSessionId: string;
    serverVersion: string;
    pinnedIp: string;
    baseUrl: string;
    authHeaders: Record<string, string>;
    policy: GatewayTransportPolicyOptions;
    sanitizeOpts: RelayV2SanitizeOpts;
    beforeEmitStdout?: () => boolean;
    timeoutMs: number;
    initialRunningTurn?: boolean;
    initialTurnStateUncertain?: boolean;
    onEvent: (ev: RelayV2DriverEmittedEvent) => void;
    onExit?: (info: { code: number | null; signal: NodeJS.Signals | null; fenced: boolean; transportOnly?: boolean }) => void;
  }) {
    this.sessionId = params.sessionId;
    this._runningTurn = Boolean(params.initialRunningTurn);
    this._turnStateUncertain = Boolean(params.initialTurnStateUncertain);
    this._nativeSessionId = params.nativeSessionId;
    this.serverVersion = params.serverVersion;
    this.negotiatedProtocolVersion = 'opencode-v2/' + params.serverVersion;
    this.pinnedIp = params.pinnedIp;
    this.baseUrl = params.baseUrl;
    this.authHeaders = params.authHeaders;
    this.policy = params.policy;
    this.sanitizeOpts = params.sanitizeOpts;
    this.beforeEmitStdout = params.beforeEmitStdout;
    this.timeoutMs = params.timeoutMs;
    this.onEventCb = params.onEvent;
    this.onExitCb = params.onExit;
    this.streamSanitizer = new RelayV2StreamSanitizer(params.sanitizeOpts);
  }

  get nativeSessionId(): string | null { return this._nativeSessionId; }
  get isAlive(): boolean { return this._alive; }
  get isRunningTurn(): boolean { return this._runningTurn; }

  attachSseStream(stream: PinnedSseStreamHandle): void {
    this._sseStream = stream;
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
      event_id: ev.event_id ?? this.nextEventId('ocv2'),
      ts: new Date().toISOString(),
      kind: ev.kind,
      turn_id: ev.turn_id ?? this._activeTurnId,
      item_id: ev.item_id ?? this._activeItemId,
      ...(sanitized.ok ? (ev.redacted ? { redacted: true } : {}) : { redacted: true }),
      payload,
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
    this._pendingClientTurnId = null;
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

  handleSseEvent(ev: PinnedSseEvent): void {
    if (!this._alive || this._fenced) return;
    if (this.beforeEmitStdout && !this.beforeEmitStdout()) {
      this.killImmediateSync('self_fence_sse');
      return;
    }

    const parsed = parseJsonObject(ev.data);
    if (!parsed) return;

    const props = (parsed.properties && typeof parsed.properties === 'object' && !Array.isArray(parsed.properties))
      ? (parsed.properties as Record<string, unknown>)
      : parsed;
    const nestedPart = (props.part && typeof props.part === 'object' && !Array.isArray(props.part))
      ? (props.part as Record<string, unknown>)
      : null;
    const nestedInfo = (props.info && typeof props.info === 'object' && !Array.isArray(props.info))
      ? (props.info as Record<string, unknown>)
      : null;
    const kind = typeof parsed.type === 'string' ? parsed.type : ev.event;
    // Fail-closed session isolation on shared server-wide /api/event feed:
    // collect EVERY session identifier present in the frame and reject missing or contradictory IDs.
    const foundSids = new Set<string>();
    const addSids = (o: Record<string, unknown> | null) => {
      if (!o) return;
      if (typeof o.sessionID === 'string' && o.sessionID) foundSids.add(o.sessionID);
      if (typeof o.sessionId === 'string' && o.sessionId) foundSids.add(o.sessionId);
      if (typeof o.session_id === 'string' && o.session_id) foundSids.add(o.session_id);
    };
    addSids(nestedPart);
    addSids(nestedInfo);
    addSids(props);
    addSids(parsed);
    if (kind.startsWith('session.') && nestedInfo && typeof nestedInfo.id === 'string' && nestedInfo.id) {
      foundSids.add(nestedInfo.id);
    }
    if (foundSids.size !== 1 || !foundSids.has(this._nativeSessionId)) return;

    if (kind === 'message.part.updated' || kind === 'message.delta') {
      const part = (props.part && typeof props.part === 'object' && !Array.isArray(props.part))
        ? (props.part as Record<string, unknown>)
        : props;
      const delta =
        typeof props.delta === 'string'
          ? props.delta
          : typeof part.delta === 'string'
            ? part.delta
            : typeof part.text === 'string'
              ? part.text
              : '';
      const inTurn = typeof props.turn_id === 'string' ? props.turn_id : null;
      const inItem = typeof props.message_id === 'string' ? props.message_id : typeof part.id === 'string' ? part.id : null;
      const adopting = Boolean(inTurn && this._pendingClientTurnId && this._activeTurnId === this._pendingClientTurnId);
      if (!this._runningTurn || (inTurn && this._activeTurnId && inTurn !== this._activeTurnId && !adopting)) {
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

    if (kind === 'tool.call' || kind === 'tool.start') {
      this.emitNormalized({
        kind: 'tool.start',
        payload: {
          tool_name: typeof props.tool === 'string' ? props.tool : typeof props.name === 'string' ? props.name : 'tool',
          call_id: typeof props.callID === 'string' ? props.callID : typeof props.call_id === 'string' ? props.call_id : undefined,
        },
      });
      return;
    }

    if (kind === 'tool.result' || kind === 'tool.completed') {
      this.emitNormalized({
        kind: 'tool.result',
        payload: {
          tool_name: typeof props.tool === 'string' ? props.tool : typeof props.name === 'string' ? props.name : 'tool',
          call_id: typeof props.callID === 'string' ? props.callID : typeof props.call_id === 'string' ? props.call_id : undefined,
          output: typeof props.output === 'string' ? props.output : undefined,
        },
      });
      return;
    }

    if (kind === 'permission.requested' || kind === 'permission.asked') {
      // Spec 1.1 & 5.3: REST permission reply verb stays gated until verified; direct caller to opencode acp.
      this.emitNormalized({
        kind: 'notice',
        payload: {
          code: 'opencode_v2_rest_approval_fallback_to_acp',
          permission_id: typeof props.id === 'string' ? props.id : undefined,
          message:
            'OpenCode V2 REST permission replies are gated until verified; use opencode acp (acp-stdio:opencode) for interactive approvals.',
        },
      });
      return;
    }

    if (kind === 'message.completed' || kind === 'session.idle' || kind === 'turn.completed') {
      const stopReason =
        typeof props.stopReason === 'string'
          ? props.stopReason
          : typeof props.stop_reason === 'string'
            ? props.stop_reason
            : 'end_turn';
      const finalText = typeof props.text === 'string' ? props.text : undefined;
      this.finishActiveTurn(stopReason, finalText);
      return;
    }

    if (kind === 'session.error' || kind === 'error') {
      const errMsg = typeof props.message === 'string' ? props.message : typeof props.error === 'string' ? props.error : 'opencode_v2_error';
      this.emitNormalized({
        kind: 'error',
        payload: { message: errMsg },
      });
      this._turnText = { text: '', bytes: 0 };
      this.streamSanitizer = new RelayV2StreamSanitizer(this.sanitizeOpts);
      this._runningTurn = false;
      this._turnStateUncertain = false;
      this._lastStopReason = 'error';
      const waiters = this._turnWaiters.splice(0, this._turnWaiters.length);
      for (const w of waiters) w.reject(new Error(errMsg));
    }
  }

  private async postJson(
    path: string,
    body: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<{ statusCode: number; json: Record<string, unknown> | null; raw: string }> {
    const res = await pinnedGatewayHttpRequest({
      url: this.baseUrl + path,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        ...this.authHeaders,
      },
      body: JSON.stringify(body),
      ...this.policy,
      timeoutMs: timeoutMs ?? this.timeoutMs,
      maxResponseBytes: 512 * 1024,
    });
    return { statusCode: res.statusCode, json: parseJsonObject(res.body), raw: res.body };
  }

  private async getJson(
    path: string,
    timeoutMs?: number,
  ): Promise<{ statusCode: number; json: unknown; raw: string }> {
    const res = await pinnedGatewayHttpRequest({
      url: this.baseUrl + path,
      method: 'GET',
      headers: { Accept: 'application/json', ...this.authHeaders },
      ...this.policy,
      timeoutMs: timeoutMs ?? this.timeoutMs,
      maxResponseBytes: 512 * 1024,
    });
    let parsed: unknown = null;
    try {
      parsed = JSON.parse(res.body);
    } catch { // silent-read-ok: non-JSON response handled via raw body
      parsed = null;
    }
    return { statusCode: res.statusCode, json: parsed, raw: res.body };
  }

  async startInitialPrompt(text: string, opts: { turnId?: string; timeoutMs?: number } = {}): Promise<void> {
    if (!this._alive) throw new Error('OpenCodeV2Session is closed');
    const turnId = opts.turnId ?? 'turn_' + randomUUID().slice(0, 12);
    this.beginTurn(turnId, null, true);
    this.emitNormalized({
      kind: 'session.state',
      turn_id: turnId,
      item_id: null,
      payload: { status: 'running', native_session_id: this._nativeSessionId },
    });
    const path = '/api/session/' + encodeURIComponent(this._nativeSessionId) + '/prompt';
    let res: { statusCode: number; json: Record<string, unknown> | null; raw: string };
    try {
      res = await this.postJson(
        path,
        { parts: [{ type: 'text', text }], turn_id: turnId, idempotency_key: turnId },
        opts.timeoutMs,
      );
    } catch (err) {
      this._runningTurn = false;
      this._turnStateUncertain = true;
      const wrapped = (err instanceof Error ? err : new Error(String(err))) as Error & { deliveryUncertain?: boolean };
      wrapped.deliveryUncertain = true;
      throw wrapped;
    }
    if (res.statusCode < 200 || res.statusCode >= 300) {
      this._runningTurn = false;
      const err = new Error('OpenCode V2 prompt failed with HTTP ' + res.statusCode) as Error & { httpStatus?: number; deliveryUncertain?: boolean };
      err.httpStatus = res.statusCode;
      if (res.statusCode >= 500) {
        this._turnStateUncertain = true;
        err.deliveryUncertain = true;
      }
      throw err;
    }
    this._turnStateUncertain = false;
    const serverTurnId =
      typeof res.json?.turnId === 'string'
        ? res.json.turnId
        : typeof res.json?.turn_id === 'string'
          ? res.json.turn_id
          : null;
    if (serverTurnId && this._runningTurn && this._activeTurnId === turnId) {
      this._activeTurnId = serverTurnId;
      this._pendingClientTurnId = null;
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
        reject(new Error('OpenCode V2 prompt turn timed out'));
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
    if (mode === 'steer_now' || mode === 'immediate') {
      return { delivery_state: 'rejected', confirmed: false, error: 'steer_now_unsupported' };
    }
    if (mode === 'interrupt_and_steer') {
      const turnId = opts.turnId ?? 'turn_' + randomUUID().slice(0, 12);
      const path = '/api/session/' + encodeURIComponent(this._nativeSessionId) + '/interrupt?resume=true';
      this.beginTurn(turnId, null, true);
      this.emitNormalized({
        kind: 'session.state',
        turn_id: turnId,
        item_id: null,
        payload: { status: 'running', interrupt_resumed: true },
      });
      try {
        const res = await this.postJson(
          path,
          {
            prompt: message,
            parts: [{ type: 'text', text: message }],
            turn_id: turnId,
            idempotency_key: turnId,
            ...(opts.expectedTurnId ? { expected_turn_id: opts.expectedTurnId } : {}),
          },
          opts.timeoutMs,
        );
        if (res.statusCode < 200 || res.statusCode >= 300) {
          if (this._activeTurnId === turnId && this._turnText.bytes === 0) this._runningTurn = false;
          if (res.statusCode >= 500) this._turnStateUncertain = true;
          return {
            delivery_state: res.statusCode >= 500 ? 'outcome_unknown' : 'rejected',
            confirmed: false,
            error: typeof res.json?.error === 'string' ? res.json.error : 'opencode_interrupt_resume_http_' + res.statusCode,
          };
        }
        this._turnStateUncertain = false;
        const resTurnId =
          typeof res.json?.turnId === 'string'
            ? res.json.turnId
            : typeof res.json?.turn_id === 'string'
              ? res.json.turn_id
              : turnId;
        if (this._runningTurn && this._activeTurnId === turnId) {
          this._activeTurnId = resTurnId;
          this._pendingClientTurnId = null;
        }
        return {
          delivery_state: 'applied',
          confirmed: true,
          outcome: 'steered_mid_turn',
          turn_id: resTurnId,
          receipt_id: typeof res.json?.receipt_id === 'string' ? res.json.receipt_id : resTurnId,
        };
      } catch (err) {
        this._turnStateUncertain = true;
        return {
          delivery_state: 'outcome_unknown',
          confirmed: false,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    }

    if (this._runningTurn) {
      return {
        delivery_state: 'rejected',
        confirmed: false,
        error: mode === 'queue' ? 'turn_in_progress_use_core_queue' : 'turn_in_progress_use_interrupt_and_steer',
      };
    }

    try {
      const turnId = opts.turnId ?? 'turn_' + randomUUID().slice(0, 12);
      if (opts.waitForTurnCompletion) {
        const done = await this.sendPromptTurn(message, { turnId, timeoutMs: opts.timeoutMs });
        return {
          delivery_state: 'applied',
          confirmed: true,
          outcome: 'started_new_turn',
          turn_id: done.turnId,
          stop_reason: done.stopReason,
        };
      }
      await this.startInitialPrompt(message, { turnId, timeoutMs: opts.timeoutMs });
      return {
        delivery_state: 'applied',
        confirmed: true,
        outcome: 'started_new_turn',
        turn_id: this._activeTurnId ?? turnId,
      };
    } catch (err) {
      const uncertain = Boolean((err as { deliveryUncertain?: boolean } | null)?.deliveryUncertain);
      return {
        delivery_state: uncertain ? 'outcome_unknown' : 'rejected',
        confirmed: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async interruptTurn(timeoutMs?: number): Promise<boolean> {
    if (!this._alive) return false;
    const path = '/api/session/' + encodeURIComponent(this._nativeSessionId) + '/interrupt?resume=false';
    try {
      const res = await this.postJson(path, {}, timeoutMs ?? 5_000);
      if (res.statusCode >= 200 && res.statusCode < 300) {
        this._runningTurn = false;
        this._turnStateUncertain = false;
        return true;
      }
      return false;
    } catch { // silent-read-ok: interrupt failure reported cleanly as false
      return false;
    }
  }

  resolveApprovalDetailed(): { ok: boolean; error?: string } {
    return { ok: false, error: 'opencode_v2_rest_approvals_unsupported_use_acp' };
  }

  async fetchDiffSnapshot(timeoutMs?: number): Promise<string> {
    if (!this._alive) throw new Error('OpenCodeV2Session is closed');
    const path = '/api/session/' + encodeURIComponent(this._nativeSessionId) + '/diff';
    const res = await this.getJson(path, timeoutMs);
    if (res.statusCode < 200 || res.statusCode >= 300) {
      throw new Error('OpenCode V2 diff request failed with HTTP ' + res.statusCode);
    }
    let diffText: string;
    if (res.json && typeof res.json === 'object' && !Array.isArray(res.json) && typeof (res.json as { diff?: unknown }).diff === 'string') {
      diffText = (res.json as { diff: string }).diff;
    } else {
      diffText = res.raw;
    }
    const sanitized = relayV2Sanitize(diffText, this.sanitizeOpts);
    if (!sanitized.ok) {
      throw relaySecretBlockedError('opencode_v2_diff_secret_blocked');
    }
    return sanitized.value;
  }

  async reconcileWithServer(commandIdempotencyKey: string | null = null): Promise<ReconcileResult> {
    const path = '/api/session/' + encodeURIComponent(this._nativeSessionId) + '/message';
    const res = await this.getJson(path, 8_000);
    if (res.statusCode === 404) {
      this._turnStateUncertain = false;
      this._runningTurn = false;
      return { outcome: 'native_not_found', native_session_id: this._nativeSessionId };
    }
    if (res.statusCode < 200 || res.statusCode >= 300) {
      return { outcome: 'native_unconfirmable', native_session_id: this._nativeSessionId, detail: 'http_' + res.statusCode };
    }
    const obj = res.json && typeof res.json === 'object' && !Array.isArray(res.json)
      ? (res.json as Record<string, unknown>)
      : null;
    const messages = Array.isArray(res.json)
      ? res.json
      : obj && Array.isArray(obj.messages)
        ? obj.messages
        : [];
    const status = typeof obj?.status === 'string' ? obj.status : null;
    const matchesCmd = (key: string): boolean => messages.some((m) => {
      if (!m || typeof m !== 'object') return false;
      const rec = m as Record<string, unknown>;
      return rec.idempotency_key === key || rec.turn_id === key;
    });
    if (status === 'running' || status === 'in_progress' || (status === null && this._runningTurn)) {
      const matched = Boolean(commandIdempotencyKey && matchesCmd(commandIdempotencyKey));
      return { outcome: 'native_running', native_session_id: this._nativeSessionId, ...(matched ? { command_confirmed: true } : {}) };
    }
    if (status !== null && status !== 'idle') {
      return {
        outcome: 'native_unconfirmable',
        native_session_id: this._nativeSessionId,
        detail: 'unknown_status_' + status,
      };
    }
    if (status === 'idle') {
      this._runningTurn = false;
      this._turnStateUncertain = false;
    } else if (this._turnStateUncertain && !commandIdempotencyKey) {
      return { outcome: 'native_unconfirmable', native_session_id: this._nativeSessionId, detail: 'missing_status' };
    }
    if (commandIdempotencyKey) {
      const found = matchesCmd(commandIdempotencyKey);
      if (status === null && !found && this._turnStateUncertain) {
        return { outcome: 'native_unconfirmable', native_session_id: this._nativeSessionId, detail: 'missing_status' };
      }
      if (found) this._turnStateUncertain = false;
      return {
        outcome: found ? 'native_idle_applied' : 'native_idle_not_applied',
        native_session_id: this._nativeSessionId,
        command_confirmed: true,
      };
    }
    return {
      outcome: messages.length > 0 ? 'native_idle_applied' : 'native_idle_not_applied',
      native_session_id: this._nativeSessionId,
    };
  }

  reconcile(): RelayV2SessionReconcileReport {
    return {
      outcome: this._transportDisconnected || this._turnStateUncertain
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

  handleStreamDisconnected(): void {
    if (!this._alive) return;
    this._transportDisconnected = true;
    this._alive = false;
    this._runningTurn = false;
    this._sseStream = null;
    this.notifyExit(null, false, true);
  }

  private notifyExit(signal: NodeJS.Signals | null, fenced: boolean, transportOnly = false): void {
    if (this._exitNotified) return;
    this._exitNotified = true;
    const waiters = this._turnWaiters.splice(0, this._turnWaiters.length);
    for (const w of waiters) w.reject(new Error('OpenCodeV2Session closed'));
    this.onExitCb?.({ code: fenced ? null : 0, signal, fenced, ...(transportOnly ? { transportOnly: true } : {}) });
  }

  async stopGraceful(graceMs = 3_000): Promise<{ stopped: boolean; exitCode: number | null; signal: NodeJS.Signals | null }> {
    if (!this._alive) {
      return { stopped: !this._transportDisconnected, exitCode: this._transportDisconnected ? null : 0, signal: null };
    }
    if (this._runningTurn || this._turnStateUncertain) {
      const interrupted = await this.interruptTurn(Math.min(graceMs, 2_000));
      if (!interrupted) {
        return { stopped: false, exitCode: null, signal: null };
      }
    }
    this._alive = false;
    this._runningTurn = false;
    this._turnStateUncertain = false;
    this._sseStream?.close();
    this._sseStream = null;
    this.notifyExit(null, false, false);
    return { stopped: true, exitCode: 0, signal: null };
  }

  disposeLocalTransport(): void {
    this._transportDisconnected = true;
    this._alive = false;
    this._runningTurn = false;
    this.notifyExit(null, false, true);
    this._sseStream?.destroySync();
    this._sseStream = null;
  }

  killImmediateSync(_reason?: string): void {
    this._fenced = true;
    this._transportDisconnected = true;
    this._alive = false;
    this._runningTurn = false;
    this.notifyExit('SIGKILL', true, true);
    this._sseStream?.destroySync();
    this._sseStream = null;
  }
}

export async function startOpenCodeV2Session(opts: OpenCodeV2StartOptions): Promise<OpenCodeV2Session> {
  const { baseUrl } = resolveOpenCodeBaseUrl({ baseUrl: opts.baseUrl, env: opts.env });
  if (!baseUrl) {
    throw new Error('OpenCode V2 endpoint not configured (set ' + OPENCODE_V2_URL_ENV_VAR + ' or worker config)');
  }
  const auth = resolveOpenCodeAuth({
    username: opts.username,
    password: opts.password,
    passwordFile: opts.passwordFile,
    disableEnvCredentialFallback: opts.disableEnvCredentialFallback,
    env: opts.env,
  });
  const policy = opts.policy ?? {};
  const timeoutMs = opts.timeoutMs ?? 10_000;

  // 1. Mandatory GET /api/info V2 verification — strictly refuses OpenCode V1!
  const infoProbe = await probeOpenCodeV2Server({
    baseUrl,
    headers: auth.headers,
    policy,
    timeoutMs,
  });
  if (!infoProbe.ok) {
    if (infoProbe.isV1) {
      throw relayDriverVersionIncompatibleError(OPENCODE_V2_DRIVER_ID, infoProbe.detail ?? infoProbe.error);
    }
    throw new Error(infoProbe.detail ?? infoProbe.error ?? 'opencode_v2_probe_failed');
  }

  // 2. Create or verify existing OpenCode V2 session
  let nativeSessionId: string;
  let pinnedIp: string;
  let initialRunningTurn = false;
  let initialTurnStateUncertain = false;
  if (opts.nativeSessionIdToLoad) {
    const checkRes = await pinnedGatewayHttpRequest({
      url: baseUrl + '/api/session/' + encodeURIComponent(opts.nativeSessionIdToLoad) + '/message',
      method: 'GET',
      headers: { Accept: 'application/json', ...auth.headers },
      ...policy,
      timeoutMs,
      maxResponseBytes: 512 * 1024,
    });
    if (checkRes.statusCode < 200 || checkRes.statusCode >= 300) {
      const err = new Error('OpenCode V2 session resume failed with HTTP ' + checkRes.statusCode) as Error & { code?: string };
      if (checkRes.statusCode === 404) err.code = 'native_not_found';
      throw err;
    }
    const resumeObj = parseJsonObject(checkRes.body);
    const resumeStatus = typeof resumeObj?.status === 'string' ? resumeObj.status : null;
    if (resumeStatus === 'running' || resumeStatus === 'in_progress') initialRunningTurn = true;
    else if (resumeStatus !== 'idle') initialTurnStateUncertain = true;
    nativeSessionId = opts.nativeSessionIdToLoad;
    pinnedIp = checkRes.pinnedIp;
  } else {
    const createRes = await pinnedGatewayHttpRequest({
      url: baseUrl + '/api/session',
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', ...auth.headers },
      body: JSON.stringify({
        directory: opts.cwd,
        ...(opts.title ? { title: opts.title } : {}),
        ...(opts.idempotencyKey ? { idempotency_key: opts.idempotencyKey } : {}),
      }),
      ...policy,
      timeoutMs,
      maxResponseBytes: 256 * 1024,
    });
    if (createRes.statusCode < 200 || createRes.statusCode >= 300) {
      throw new Error('OpenCode V2 POST /api/session failed with HTTP ' + createRes.statusCode);
    }
    const created = parseJsonObject(createRes.body);
    const id =
      typeof created?.id === 'string'
        ? created.id
        : typeof created?.sessionID === 'string'
          ? created.sessionID
          : typeof created?.session_id === 'string'
            ? created.session_id
            : null;
    if (!id) {
      throw new Error('OpenCode V2 POST /api/session response missing session id');
    }
    nativeSessionId = id;
    pinnedIp = createRes.pinnedIp;
  }

  const sanitizeOpts: RelayV2SanitizeOpts = {
    ...(opts.sanitizeOpts ?? {}),
    allowedWorkspaceRoots: opts.sanitizeOpts?.allowedWorkspaceRoots ?? [opts.cwd],
    extraNeedles: [...(opts.sanitizeOpts?.extraNeedles ?? []), ...auth.secretNeedles],
  };

  const session = new OpenCodeV2Session({
    sessionId: opts.sessionId,
    nativeSessionId,
    serverVersion: infoProbe.version ?? '2.0.0',
    pinnedIp,
    baseUrl,
    authHeaders: auth.headers,
    policy,
    sanitizeOpts,
    beforeEmitStdout: opts.beforeEmitStdout,
    timeoutMs,
    initialRunningTurn,
    initialTurnStateUncertain,
    onEvent: opts.onEvent,
    onExit: opts.onExit,
  });

  // 3. Connect pinned GET /api/event SSE stream before submitting any prompt
  const sseStream = await openPinnedSseStream({
    url: baseUrl + '/api/event',
    headers: auth.headers,
    ...policy,
    timeoutMs,
    onEvent: (ev) => session.handleSseEvent(ev),
    onClose: () => {
      if (session.isAlive) {
        session.handleStreamDisconnected();
      }
    },
  });
  session.attachSseStream(sseStream);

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

export class OpenCodeV2Driver implements SessionDriverAdapter {
  readonly driver_id = OPENCODE_V2_DRIVER_ID;
  readonly harness_id = OPENCODE_V2_HARNESS_ID;
  private readonly opts: OpenCodeV2DriverOptions;
  private readonly sessions = new Map<string, OpenCodeV2Session>();

  constructor(opts: OpenCodeV2DriverOptions = {}) {
    this.opts = opts;
  }

  async probe(): Promise<DriverCapabilities> {
    const desc = await probeOpenCodeV2Driver({ ...this.opts, live: true });
    if (!desc.available) {
      throw new Error(desc.probe_error ?? 'opencode_v2_unavailable');
    }
    return {
      driver_id: this.driver_id,
      harness_id: this.harness_id,
      harness_version: desc.protocol_version?.replace(/^opencode-v2\//, '') ?? '2.0.0',
      protocol_version: OPENCODE_V2_PROTOCOL_VERSION,
      supports_proven_mid_turn_steer: false,
      supports_queued_prompt: false,
      supports_interrupt_turn: true,
      supports_approvals: false,
      can_enforce_approvals: false,
      supports_elicitation_form: false,
      supports_elicitation_url: false,
      supports_native_resume: true,
      supports_native_reconcile: true,
      supports_diff_snapshot: true,
    };
  }

  getActiveSession(sessionId: string): OpenCodeV2Session | undefined {
    return this.sessions.get(sessionId);
  }

  private async openSession(
    req: {
      session_id: string;
      lease_epoch: number;
      worker_incarnation_id: string;
      workspace_root?: string;
      prompt?: string;
      title?: string;
      idempotency_key: string;
      require_enforced_approvals: boolean;
    },
    sink: NormalizedEventSink,
    nativeSessionIdToLoad?: string,
  ): Promise<DriverSessionHandle> {
    if (req.require_enforced_approvals) {
      throw new Error('OpenCodeV2Driver advertises can_enforce_approvals=false and supports_approvals=false (use opencode acp)');
    }
    const cwd = req.workspace_root ?? process.cwd();
    const session = await startOpenCodeV2Session({
      sessionId: req.session_id,
      cwd,
      baseUrl: this.opts.baseUrl,
      username: this.opts.username,
      password: this.opts.password,
      passwordFile: this.opts.passwordFile,
      disableEnvCredentialFallback: this.opts.disableEnvCredentialFallback,
      title: req.title,
      initialPrompt: req.prompt,
      nativeSessionIdToLoad,
      idempotencyKey: req.idempotency_key,
      env: this.opts.env,
      policy: this.opts.policy,
      timeoutMs: this.opts.timeoutMs,
      onEvent: (ev) => { void sink.emit(ev); },
    });
    this.sessions.set(req.session_id, session);
    return {
      session_id: req.session_id,
      driver_id: this.driver_id,
      harness_id: this.harness_id,
      native_session_id: session.nativeSessionId ?? nativeSessionIdToLoad ?? 'oc_' + req.session_id,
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
    if (!session) throw new Error('OpenCodeV2Driver session not found: ' + handle.session_id);
    const res = await session.steer(req.text, req.mode, { turnId: req.idempotency_key, expectedTurnId: req.expected_turn_id });
    if (res.delivery_state === 'rejected') {
      if (res.error === 'steer_now_unsupported') {
        throw relaySteerModeError('relay_steer_now_unsupported', handle.session_id);
      }
      throw new Error(res.error ?? 'opencode_v2_steer_rejected');
    }
    return {
      ack_state: res.confirmed ? 'accepted_proven' : 'written_local',
      outcome: res.outcome ?? 'started_new_turn',
      ...(res.turn_id ? { native_turn_id: res.turn_id } : {}),
    };
  }

  async resolveApproval(_handle: DriverSessionHandle, _req: DriverApprovalResolution): Promise<void> {
    throw new Error('opencode_v2_rest_approvals_unsupported_use_acp');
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
    let diffSummary: string | undefined;
    if (session && session.isAlive) {
      try {
        diffSummary = await session.fetchDiffSnapshot(5_000);
      } catch { // silent-read-ok: optional diff metadata omitted if endpoint unavailable
        diffSummary = undefined;
      }
    }
    return {
      native_session_id: session?.nativeSessionId ?? handle.native_session_id,
      exported_at: new Date().toISOString(),
      metadata: {
        driver_id: this.driver_id,
        ...(session ? { server_version: session.serverVersion } : {}),
        ...(diffSummary !== undefined ? { diff_bytes: Buffer.byteLength(diffSummary, 'utf8') } : {}),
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
