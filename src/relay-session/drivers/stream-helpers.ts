/**
 * Shared zero-dep subprocess stream, UTF-8 boundary, payload-depth clamping,
 * binary resolution, process-tree termination, and unified driver session types
 * for GBrain Agent Relay v2 southbound drivers (ACP stdio, Claude CLI, Codex
 * app-server).
 *
 * Strictly engine-free; zero imports from src/relay/** or external npm deps.
 */
import { accessSync, constants as fsConstants, statSync } from 'node:fs';
import { delimiter, isAbsolute, resolve } from 'node:path';
import type { ChildProcess } from '../../core/spawn.ts';
import type {
  RelayV2ApprovalActionKind,
  RelayV2ApprovalDecision,
  RelayV2EventKind,
} from '../types.ts';

export const RELAY_V2_MAX_DRIVER_STDOUT_BUF_BYTES = 4 * 1024 * 1024;
export const RELAY_V2_MAX_TURN_TEXT_ACCUM_BYTES = 384 * 1024;
export const RELAY_V2_MAX_SINGLE_EVENT_JSON_BYTES = 640 * 1024;
export const RELAY_V2_DEFAULT_PAYLOAD_MAX_DEPTH = 16;
export const RELAY_V2_DEFAULT_APPROVAL_TIMEOUT_MS = 300_000;
/** How long a running turn may stay silent before it counts as hung. Every line the harness writes starts it again. */
export const RELAY_V2_TURN_SILENCE_LIMIT_MS = 1_800_000;

export interface RelayV2DriverEmittedEvent {
  event_id: string;
  ts: string;
  kind: RelayV2EventKind;
  turn_id?: string | null;
  item_id?: string | null;
  redacted?: boolean;
  payload: Record<string, unknown>;
}

export interface RelayV2DriverApprovalEvent {
  native_request_id: string;
  action_kind: RelayV2ApprovalActionKind;
  action: Record<string, unknown>;
  canonical_action_sha256?: string;
  display_title?: string;
  display_summary?: string;
  form_schema?: Record<string, unknown>;
  url_target?: string;
  expires_at?: string;
  turn_id?: string | null;
  item_id?: string | null;
}

export interface RelayV2DriverDescriptor {
  driver_id: string;
  harness_id: string;
  protocol: 'acp-stdio' | 'claude-cli' | 'codex-app-server' | 'opencode-v2' | 'hermes-gateway-v1' | 'openclaw-gateway-v4';
  acp_protocol_version?: '1' | '2';
  protocol_version?: string;
  schema_hash?: string;
  available: boolean;
  binary_path: string | null;
  binary_source: 'override' | 'env' | 'path' | 'missing';
  supports_proven_mid_turn_steer: boolean;
  supports_queued_prompt: boolean;
  supports_interrupt_turn: boolean;
  supports_approvals: boolean;
  can_enforce_approvals: boolean;
  supports_elicitation_form: boolean;
  supports_elicitation_url: boolean;
  supports_native_resume: boolean;
  supports_session_load: boolean;
  experimental_acp_v2?: boolean;
  bare_profile?: boolean;
  probe_error?: string;
}

export interface RelayV2SessionSteerResult {
  delivery_state: 'applied' | 'written_local' | 'rejected' | 'outcome_unknown';
  confirmed: boolean;
  outcome?: 'steered_mid_turn' | 'accepted_queued' | 'started_new_turn';
  stop_reason?: string;
  receipt_id?: string;
  turn_id?: string;
  error?: string;
}

export interface RelayV2SessionReconcileReport {
  outcome:
    | 'native_running'
    | 'native_idle_applied'
    | 'native_idle_not_applied'
    | 'native_not_found'
    | 'native_unconfirmable';
  native_session_id: string | null;
  pid: number | null;
  active_turn_id: string | null;
  last_stop_reason: string | null;
  confirmed_command_id?: string;
}

export interface RelayV2ApprovalResolveInput {
  nativeRequestId: string;
  decision: RelayV2ApprovalDecision;
  canonicalActionSha256?: string;
  optionId?: string;
  formValues?: Record<string, unknown>;
  note?: string;
}

export interface RelayV2ApprovalResolveOutcome {
  ok: boolean;
  outcomeUnknown?: boolean;
  error?: string;
}

/**
 * Unified runtime session interface managed by RelayV2WorkerDaemon across all
 * southbound drivers (AcpStdioSession, ClaudeCliSession, CodexAppServerSession).
 */
export interface RelayV2ManagedSession {
  readonly sessionId: string;
  readonly harnessId: string;
  readonly driverId: string;
  readonly pid: number | null;
  readonly nativeSessionId: string | null;
  readonly isAlive: boolean;
  readonly isRunningTurn: boolean;
  readonly negotiatedProtocolVersion?: string;
  sendPromptTurn(text: string, opts?: { turnId?: string; timeoutMs?: number }): Promise<{ stopReason: string; turnId: string }>;
  startInitialPrompt?(text: string, opts?: { turnId?: string; timeoutMs?: number }): Promise<void>;
  steer(
    message: string,
    mode?: 'auto' | 'immediate' | 'steer_now' | 'queue' | 'interrupt_and_steer',
    opts?: { waitForTurnCompletion?: boolean; turnId?: string; expectedTurnId?: string; timeoutMs?: number },
  ): Promise<RelayV2SessionSteerResult>;
  interruptTurn(timeoutMs?: number): Promise<boolean>;
  resolveApprovalDetailed(input: RelayV2ApprovalResolveInput): RelayV2ApprovalResolveOutcome | Promise<RelayV2ApprovalResolveOutcome>;
  reconcile(): RelayV2SessionReconcileReport;
  reconcileWithServer?(commandIdempotencyKey?: string | null): Promise<{ outcome: RelayV2SessionReconcileReport['outcome']; native_session_id?: string | null; command_confirmed?: boolean; detail?: string }>;
  stopGraceful(graceMs?: number): Promise<{ stopped: boolean; exitCode: number | null; signal: NodeJS.Signals | null }>;
  disposeLocalTransport?(): void;
  killImmediateSync(reason?: string): void;
}

/**
 * Slice a UTF-8 string so its byte length is <= maxBytes without splitting
 * multi-byte UTF-8 codepoints or UTF-16 surrogate pairs into U+FFFD.
 */
export function sliceUtf8OnCodepointBoundary(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || text.length === 0) return '';
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  let out = '';
  let used = 0;
  for (const cp of text) {
    const b = Buffer.byteLength(cp, 'utf8');
    if (used + b > maxBytes) break;
    out += cp;
    used += b;
  }
  return out;
}

/**
 * Clamp arbitrary JSON-compatible payloads to a maximum nesting depth and
 * array/key budget so hostile harness output cannot stack-overflow or blow up
 * Core's JSON pre-scanner.
 */
export function clampObjectDepth(
  value: unknown,
  maxDepth: number = RELAY_V2_DEFAULT_PAYLOAD_MAX_DEPTH,
  depth = 0,
): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (depth >= maxDepth) {
    return Array.isArray(value) ? '[depth_clamped_array]' : '[depth_clamped_object]';
  }
  if (Array.isArray(value)) {
    const limit = Math.min(value.length, 256);
    const out: unknown[] = new Array(limit);
    for (let i = 0; i < limit; i++) {
      out[i] = clampObjectDepth(value[i], maxDepth, depth + 1);
    }
    if (value.length > limit) out.push(`[${value.length - limit}_items_truncated]`);
    return out;
  }
  const src = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  let count = 0;
  for (const [k, v] of Object.entries(src)) {
    if (count >= 256) {
      out._truncated_keys = true;
      break;
    }
    out[k] = clampObjectDepth(v, maxDepth, depth + 1);
    count++;
  }
  return out;
}

/**
 * Clamp and UTF-8-safely truncate a driver event payload so it always fits
 * within Core's single-event JSON size budget without introducing stray U+FFFD.
 */
export function clampEventPayload(
  kind: RelayV2EventKind,
  payload: Record<string, unknown>,
  redacted: boolean,
  maxJsonBytes: number = RELAY_V2_MAX_SINGLE_EVENT_JSON_BYTES,
): Record<string, unknown> {
  const depthSafe = clampObjectDepth(payload, RELAY_V2_DEFAULT_PAYLOAD_MAX_DEPTH) as Record<string, unknown>;
  if (redacted) return depthSafe;
  if (Buffer.byteLength(JSON.stringify(depthSafe), 'utf8') <= maxJsonBytes) {
    return depthSafe;
  }
  if (typeof depthSafe.text === 'string') {
    const clipped = sliceUtf8OnCodepointBoundary(depthSafe.text, 256 * 1024);
    const shrunk: Record<string, unknown> = { ...depthSafe, text: clipped, truncated: true };
    if (Buffer.byteLength(JSON.stringify(shrunk), 'utf8') <= maxJsonBytes) {
      return shrunk;
    }
  }
  return { truncated: true, original_kind: kind };
}

export function appendCappedUtf8Text(
  current: { text: string; bytes: number },
  delta: string,
  maxBytes: number = RELAY_V2_MAX_TURN_TEXT_ACCUM_BYTES,
): void {
  if (current.bytes >= maxBytes || delta.length === 0) return;
  const room = maxBytes - current.bytes;
  const sliced = sliceUtf8OnCodepointBoundary(delta, room);
  if (sliced.length > 0) {
    current.text += sliced;
    current.bytes += Buffer.byteLength(sliced, 'utf8');
  }
}

export function isExecutableFile(candidate: string): boolean {
  try {
    const st = statSync(candidate);
    if (!st.isFile()) return false;
    accessSync(candidate, process.platform === 'win32' ? fsConstants.F_OK : fsConstants.X_OK);
    return true;
  } catch { // silent-read-ok: probe checks candidate paths until one is executable
    return false;
  }
}

export interface LocatedBinary {
  command: string;
  args: string[];
  resolvedPath: string | null;
  available: boolean;
  source: 'override' | 'env' | 'path' | 'missing';
}

export function locateExecutableBinary(opts: {
  defaultBin: string;
  defaultArgs?: readonly string[];
  envBinVar: string;
  env?: Record<string, string | undefined>;
  overrideBin?: string;
  overrideArgs?: readonly string[];
}): LocatedBinary {
  const env = opts.env ?? process.env;
  const args = opts.overrideArgs ? [...opts.overrideArgs] : [...(opts.defaultArgs ?? [])];

  const tryLocate = (rawCmd: string): string | null => {
    const trimmed = rawCmd.trim();
    if (!trimmed) return null;
    if (isAbsolute(trimmed) || trimmed.includes('/') || trimmed.includes('\\')) {
      const abs = resolve(trimmed);
      return isExecutableFile(abs) ? abs : null;
    }
    const pathVar = env.PATH ?? '';
    for (const dir of pathVar.split(delimiter)) {
      if (!dir) continue;
      const full = resolve(dir, trimmed);
      if (isExecutableFile(full)) return full;
    }
    return null;
  };

  if (opts.overrideBin && opts.overrideBin.trim().length > 0) {
    const trimmed = opts.overrideBin.trim();
    const direct = tryLocate(trimmed);
    if (direct) {
      return { command: direct, args, resolvedPath: direct, available: true, source: 'override' };
    }
    const parts = trimmed.split(/\s+/);
    if (parts.length > 1) {
      const head = tryLocate(parts[0]!);
      if (head) {
        return {
          command: head,
          args: [...parts.slice(1), ...args],
          resolvedPath: head,
          available: true,
          source: 'override',
        };
      }
    }
    return { command: trimmed, args, resolvedPath: null, available: false, source: 'missing' };
  }

  const envBin = env[opts.envBinVar];
  if (typeof envBin === 'string' && envBin.trim().length > 0) {
    const trimmed = envBin.trim();
    const direct = tryLocate(trimmed);
    if (direct) {
      return { command: direct, args, resolvedPath: direct, available: true, source: 'env' };
    }
    const parts = trimmed.split(/\s+/);
    if (parts.length > 1) {
      const head = tryLocate(parts[0]!);
      if (head) {
        return {
          command: head,
          args: [...parts.slice(1), ...args],
          resolvedPath: head,
          available: true,
          source: 'env',
        };
      }
    }
    return { command: trimmed, args, resolvedPath: null, available: false, source: 'missing' };
  }

  const fromPath = tryLocate(opts.defaultBin);
  return {
    command: fromPath ?? opts.defaultBin,
    args,
    resolvedPath: fromPath,
    available: fromPath !== null,
    source: fromPath ? 'path' : 'missing',
  };
}

/**
 * Synchronously signal a detached child process group (POSIX `-pid`) and
 * direct child PID. Swallows ESRCH when the target has already exited.
 */
export function killProcessTreeSync(child: ChildProcess, signal: NodeJS.Signals = 'SIGKILL'): void {
  const pid = child.pid;
  if (pid && pid > 0) {
    if (process.platform !== 'win32') {
      try {
        process.kill(-pid, signal);
      } catch { // silent-read-ok: process group may already have exited
      }
    }
    try {
      process.kill(pid, signal);
    } catch { // silent-read-ok: process may already have exited
    }
  }
  try {
    child.kill(signal);
  } catch { // silent-read-ok: child handle already terminated
  }
}

/** ACP ends a finished turn with `end_turn`, Claude with `success`, Codex with `completed`. Any other reason means it was cut off. */
export function isUnfinishedTurn(stopReason: string): boolean {
  return !['end_turn', 'success', 'completed'].includes(stopReason);
}

/**
 * Final session state after the agent process ended. Agents exit with code 0 also when their
 * last turn was cancelled, so an unfinished turn makes the session a failure with a non-zero code.
 */
export function exitedSessionState(
  code: number | null,
  signal: NodeJS.Signals | null,
  turnUnfinished: boolean,
): Record<string, unknown> {
  if (!turnUnfinished) return { status: code === 0 ? 'completed' : 'failed', exit_code: code, signal };
  return {
    status: 'failed',
    error_code: 'turn_unfinished',
    exit_code: code || 1,
    agent_exit_code: code,
    signal,
  };
}

/**
 * Bind final stdio drain/sanitizer finish strictly to child `close` (so
 * buffered stdout/stderr chunks arriving between `exit` and `close` are not
 * truncated), with a bounded fallback timer after `exit` in case an orphan
 * grandchild inherited stdio file descriptors.
 */
export function bindStdioCloseDrain(
  child: ChildProcess,
  onExited: (code: number | null, signal: NodeJS.Signals | null) => void,
  onDrained: (code: number | null, signal: NodeJS.Signals | null) => void,
  fallbackMs = 250,
): { forceDrainNow: () => void } {
  let exitCode: number | null = null;
  let exitSignal: NodeJS.Signals | null = null;
  let exited = false;
  let drained = false;
  let fallbackTimer: ReturnType<typeof setTimeout> | null = null;

  const fireDrain = (): void => {
    if (drained) return;
    drained = true;
    if (fallbackTimer) {
      clearTimeout(fallbackTimer);
      fallbackTimer = null;
    }
    onDrained(exitCode, exitSignal);
  };

  child.once('exit', (code, signal) => {
    exited = true;
    exitCode = code;
    exitSignal = signal;
    onExited(code, signal);
    if (!drained) {
      fallbackTimer = setTimeout(fireDrain, Math.max(25, fallbackMs));
      fallbackTimer.unref?.();
    }
  });

  child.once('close', (code, signal) => {
    if (!exited) {
      exited = true;
      exitCode = code;
      exitSignal = signal;
      onExited(code, signal);
    }
    fireDrain();
  });

  return { forceDrainNow: fireDrain };
}
