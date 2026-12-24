/**
 * Zero-dep native Claude CLI driver (`claude -p --output-format stream-json
 * --input-format stream-json`) for GBrain Agent Relay v2
 * (Sections 1.1, 5.1, 5.3, 7.2, 9.2 PR 4).
 *
 * Security & isolation guarantees:
 * - Default mode passes `--setting-sources user --strict-mcp-config --settings`
 *   (omitting BOTH `project` and `local` so planted `.claude/settings.local.json`
 *   and `.claude/settings.json` allow-rules/hooks cannot load) with
 *   `CLAUDE_CONFIG_DIR` locked to a supervisor-owned read-only (mode 0500) dir.
 * - Mediates every tool call and elicitation over the supervisor-owned AF_UNIX
 *   `ClaudeHookUdsBridge` (`PreToolUse` + `Elicitation`) with strictly once-only
 *   approvals and constant-time `canonical_action_sha256` verification.
 * - Advertises `can_enforce_approvals: false` until a permitted real-runtime
 *   conformance test passes on an OS-isolated target.
 * - Optional `--bare` profile (API-key headless only) explicitly advertises
 *   `supports_approvals: false, can_enforce_approvals: false, supports_native_resume: false`.
 * - Scrubs child environment via `buildCleanHarnessEnv()`, spawns strictly via
 *   `src/core/spawn.ts`, streams stdout/stderr through 16 KiB hold-back
 *   `RelayV2StreamSanitizer`, and enforces synchronous pre-stdout self-fencing.
 *
 * Strictly engine-free; zero imports from src/relay/** or external npm deps.
 */
import { createHash, randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { spawn, type ChildProcess } from '../../core/spawn.ts';
import { relaySteerModeError } from '../errors.ts';
import {
  relayV2Sanitize,
  RelayV2StreamSanitizer,
  type RelayV2SanitizeOpts,
} from '../sanitize.ts';
import type { RelayV2EventKind } from '../types.ts';
import { buildCleanHarnessEnv } from './acp-stdio.ts';
import {
  CLAUDE_HOOK_BRIDGE_DEFAULT_TIMEOUT_MS,
  ClaudeHookUdsBridge,
  prepareSupervisorClaudeConfig,
  type ClaudeHookApprovalEvent,
  type SupervisorClaudeConfigHandle,
} from './claude-channel-bridge.ts';
import {
  RELAY_V2_MAX_DRIVER_STDOUT_BUF_BYTES,
  RELAY_V2_MAX_TURN_TEXT_ACCUM_BYTES,
  RELAY_V2_TURN_SILENCE_LIMIT_MS,
  appendCappedUtf8Text,
  bindStdioCloseDrain,
  clampEventPayload,
  exitedSessionState,
  isUnfinishedTurn,
  killProcessTreeSync,
  locateExecutableBinary,
  type LocatedBinary,
  type RelayV2ApprovalResolveInput,
  type RelayV2ApprovalResolveOutcome,
  type RelayV2DriverApprovalEvent,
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

export const CLAUDE_CLI_BIN_ENV_VAR = 'GBRAIN_RELAY_V2_CLAUDE_CLI_BIN' as const;
export const CLAUDE_CLI_DRIVER_ID = 'claude-cli' as const;
export const CLAUDE_CLI_BARE_DRIVER_ID = 'claude-cli:bare' as const;

const TIMED_OUT_TURN_GRACE_MS = 5_000;

export function resolveClaudeCliBinary(opts: {
  env?: Record<string, string | undefined>;
  overrideBin?: string;
  overrideArgs?: readonly string[];
} = {}): LocatedBinary {
  return locateExecutableBinary({
    defaultBin: 'claude',
    defaultArgs: [],
    envBinVar: CLAUDE_CLI_BIN_ENV_VAR,
    env: opts.env,
    overrideBin: opts.overrideBin,
    overrideArgs: opts.overrideArgs,
  });
}

export function hasClaudeBareApiKey(
  env: Record<string, string | undefined> = process.env,
): boolean {
  const key = env.ANTHROPIC_API_KEY;
  return typeof key === 'string' && key.trim().length > 0;
}

export function hasClaudeCliAuth(
  env: Record<string, string | undefined> = process.env,
  apiKeyHelper?: string,
): boolean {
  if (hasClaudeBareApiKey(env)) return true;
  const oauth = env.CLAUDE_CODE_OAUTH_TOKEN;
  if (typeof oauth === 'string' && oauth.trim().length > 0) return true;
  return typeof apiKeyHelper === 'string' && apiKeyHelper.trim().length > 0;
}

function resolveDurableClaudeProjectsDir(
  cwd: string,
  configBaseDir?: string,
  env: Record<string, string | undefined> = process.env,
): string {
  let canonicalCwd = resolve(cwd);
  try {
    canonicalCwd = realpathSync(canonicalCwd);
  } catch { // silent-read-ok: fallback to resolved cwd when not yet created
  }
  const wsHash = createHash('sha256').update(canonicalCwd, 'utf8').digest('hex').slice(0, 16);
  const root =
    configBaseDir && configBaseDir.trim().length > 0
      ? join(configBaseDir, 'claude-projects')
      : join(env.GBRAIN_HOME?.trim() || join(env.HOME?.trim() || homedir(), '.gbrain'), 'relay', 'claude-projects');
  return join(root, wsHash);
}

export interface ClaudeCliStartSessionOptions {
  sessionId: string;
  cwd: string;
  targetId?: string;
  workspaceHandle?: string;
  leaseEpoch?: number;
  workerIncarnationId?: string;
  initialPrompt?: string;
  nativeSessionIdToLoad?: string;
  bare?: boolean;
  apiKeyHelper?: string;
  allowedTools?: readonly string[];
  disallowedTools?: readonly string[];
  hookCommand?: string;
  hookTimeoutMs?: number;
  configBaseDir?: string;
  env?: Record<string, string | undefined>;
  overrideBin?: string;
  overrideArgs?: readonly string[];
  extraAllowedEnvKeys?: readonly string[];
  mcpPassthrough?: {
    sessionId: string;
    sessionToken: string;
    mcpUrl: string;
  };
  sanitizeOpts?: RelayV2SanitizeOpts;
  initTimeoutMs?: number;
  beforeEmitStdout?: () => boolean;
  onEvent: (event: RelayV2DriverEmittedEvent) => void;
  onApprovalRequest?: (req: RelayV2DriverApprovalEvent) => void;
  onExit?: (info: { code: number | null; signal: NodeJS.Signals | null; fenced: boolean }) => void;
}

interface ActiveTurnState {
  turnId: string;
  itemId: string;
  sawStreamDelta: boolean;
  sawAssistantText: boolean;
  timedOut: boolean;
  onObserved?: () => void;
  resolve: (res: { stopReason: string; turnId: string }) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * Live subprocess session speaking Claude Code's NDJSON `stream-json` protocol
 * with supervisor-owned read-only `CLAUDE_CONFIG_DIR` and UDS hook bridge.
 */
export class ClaudeCliSession implements RelayV2ManagedSession {
  readonly sessionId: string;
  readonly harnessId = 'claude-code' as const;
  readonly driverId: string;
  readonly pid: number | null;
  readonly bare: boolean;
  readonly supervisorConfig: SupervisorClaudeConfigHandle;
  readonly hookBridge: ClaudeHookUdsBridge | null;
  readonly spawnArgs: readonly string[];
  nativeSessionId: string | null = null;
  readonly negotiatedProtocolVersion = 'stream-json-v1';

  private readonly child: ChildProcess;
  private readonly opts: ClaudeCliStartSessionOptions;
  private readonly baseSanOpts: RelayV2SanitizeOpts;
  private stdoutSanitizer: RelayV2StreamSanitizer;
  private thoughtSanitizer: RelayV2StreamSanitizer;
  private readonly stderrSanitizer: RelayV2StreamSanitizer;
  private readonly stdoutDecoder = new StringDecoder('utf8');
  private readonly stderrDecoder = new StringDecoder('utf8');
  private stdoutBuf = '';
  private activeTurn: ActiveTurnState | null = null;
  private turnUnfinished = false;
  private turnCancelRequested = false;
  private currentTurnAccum = { text: '', bytes: 0 };
  private turnRedacted = false;
  private lastStopReason: string | null = null;
  private fencedKilled = false;
  private closed = false;
  private exited = false;
  private exitCode: number | null = null;
  private exitSignal: NodeJS.Signals | null = null;
  private readonly exitPromise: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  private initResolve: (() => void) | null = null;
  private initSettled = false;

  constructor(
    child: ChildProcess,
    supervisorConfig: SupervisorClaudeConfigHandle,
    hookBridge: ClaudeHookUdsBridge | null,
    spawnArgs: readonly string[],
    opts: ClaudeCliStartSessionOptions,
    assignedNativeSessionId: string | null = null,
  ) {
    this.child = child;
    this.supervisorConfig = supervisorConfig;
    this.hookBridge = hookBridge;
    this.spawnArgs = spawnArgs;
    this.opts = opts;
    this.bare = Boolean(opts.bare);
    this.sessionId = opts.sessionId;
    this.driverId = this.bare ? CLAUDE_CLI_BARE_DRIVER_ID : CLAUDE_CLI_DRIVER_ID;
    this.pid = child.pid ?? null;
    this.nativeSessionId = assignedNativeSessionId;

    this.baseSanOpts = {
      ...(opts.sanitizeOpts ?? {}),
      allowedWorkspaceRoots: opts.sanitizeOpts?.allowedWorkspaceRoots ?? [opts.cwd],
      extraNeedles: [...(opts.sanitizeOpts?.extraNeedles ?? []), ...(hookBridge ? [hookBridge.hookToken] : [])],
    };
    this.stdoutSanitizer = new RelayV2StreamSanitizer(this.baseSanOpts);
    this.thoughtSanitizer = new RelayV2StreamSanitizer(this.baseSanOpts);
    this.stderrSanitizer = new RelayV2StreamSanitizer(this.baseSanOpts);

    this.child.stdin?.on('error', () => {
      // silent-read-ok: broken pipe handled via turn rejection and exit event
    });

    this.exitPromise = new Promise((resolveExit) => {
      let resolved = false;
      const finishOnce = (code: number | null, signal: NodeJS.Signals | null): void => {
        if (resolved) return;
        resolved = true;
        resolveExit({ code, signal });
      };

      this.child.once('error', (err) => {
        this.exited = true;
        this.closed = true;
        this.rejectActiveTurn(new Error(`Claude CLI spawn/process error: ${err.message}`));
        this.hookBridge?.cancelAllPending('spawn_error');
        void this.cleanupResources();
        if (!this.fencedKilled) {
          this.emitSafe('error', { error_code: 'spawn_error' });
          this.emitSafe('session.state', { status: 'failed', error_code: 'spawn_error' });
        }
        this.opts.onExit?.({ code: null, signal: null, fenced: this.fencedKilled });
        finishOnce(null, null);
      });

      bindStdioCloseDrain(
        this.child,
        (code, signal) => {
          this.exited = true;
          this.closed = true;
          this.exitCode = code;
          this.exitSignal = signal;
          this.rejectActiveTurn(new Error(`Claude CLI process exited (${code ?? signal ?? 'unknown'})`));
          this.hookBridge?.cancelAllPending('process_exited');
        },
        (code, signal) => {
          this.drainSanitizersOnClose();
          void this.cleanupResources();
          if (!this.fencedKilled) {
            this.emitSafe('session.state', exitedSessionState(code, signal, this.turnUnfinished));
          }
          this.opts.onExit?.({ code, signal, fenced: this.fencedKilled });
          finishOnce(code, signal);
        },
        250,
      );
    });

    this.attachStreams();
  }

  get isAlive(): boolean {
    return !this.closed && !this.fencedKilled;
  }

  get isRunningTurn(): boolean {
    return this.activeTurn !== null;
  }

  private async cleanupResources(): Promise<void> {
    if (this.hookBridge) {
      await this.hookBridge.close().catch(() => {
        // silent-read-ok: best-effort UDS cleanup on exit
      });
    }
    this.supervisorConfig.cleanup();
  }

  private rejectActiveTurn(err: Error): void {
    const turn = this.activeTurn;
    if (!turn) return;
    clearTimeout(turn.timer);
    this.activeTurn = null;
    turn.reject(err);
  }

  private drainSanitizersOnClose(): void {
    const trailingStdout = this.stdoutDecoder.end();
    if (trailingStdout) {
      this.stdoutBuf += trailingStdout;
    }
    if (this.stdoutBuf.trim().length > 0 && !this.fencedKilled) {
      this.handleStdoutLine(this.stdoutBuf.trim());
    }
    this.stdoutBuf = '';

    const trailingStderr = this.stderrDecoder.end();
    if (trailingStderr && !this.fencedKilled) {
      const pushed = this.stderrSanitizer.push(trailingStderr);
      if (pushed.redacted) {
        this.emitSafe('notice', { redacted: true, stream: 'stderr' }, this.activeTurn?.turnId ?? null, null, true);
      } else if (pushed.emit) {
        this.emitSafe('notice', { text: pushed.emit, stream: 'stderr' });
      }
    }

    const tailOut = this.stdoutSanitizer.finish();
    if (tailOut.redacted && !this.fencedKilled) {
      this.emitSafe('message.delta', { redacted: true, stream: 'stdout' }, this.activeTurn?.turnId ?? null, this.activeTurn?.itemId ?? null, true);
    } else if (tailOut.emit && !this.fencedKilled) {
      this.emitSafe('message.delta', { text: tailOut.emit, stream: 'stdout' });
    }
    const tailThought = this.thoughtSanitizer.finish();
    if (tailThought.redacted && !this.fencedKilled) {
      this.emitSafe('notice', { redacted: true, update_type: 'thinking_delta' }, this.activeTurn?.turnId ?? null, null, true);
    } else if (tailThought.emit && !this.fencedKilled) {
      this.emitSafe('notice', { text: tailThought.emit, update_type: 'thinking_delta' });
    }
    const tailErr = this.stderrSanitizer.finish();
    if (tailErr.redacted && !this.fencedKilled) {
      this.emitSafe('notice', { redacted: true, stream: 'stderr' }, this.activeTurn?.turnId ?? null, null, true);
    } else if (tailErr.emit && !this.fencedKilled) {
      this.emitSafe('notice', { text: tailErr.emit, stream: 'stderr' });
    }
  }

  private attachStreams(): void {
    this.child.stdout?.on('data', (chunk: Buffer) => {
      if (this.fencedKilled) return;
      if (this.opts.beforeEmitStdout && !this.opts.beforeEmitStdout()) {
        this.killImmediateSync('wall_clock_self_fence');
        return;
      }
      this.stdoutBuf += this.stdoutDecoder.write(chunk);
      if (Buffer.byteLength(this.stdoutBuf, 'utf8') > RELAY_V2_MAX_DRIVER_STDOUT_BUF_BYTES) {
        this.stdoutBuf = '';
        this.emitSafe('error', { error_code: 'stdout_frame_overflow' });
        this.killImmediateSync('stdout_frame_overflow');
        return;
      }
      let nl = this.stdoutBuf.indexOf('\n');
      while (nl !== -1) {
        if (this.fencedKilled) return;
        if (this.opts.beforeEmitStdout && !this.opts.beforeEmitStdout()) {
          this.killImmediateSync('wall_clock_self_fence');
          return;
        }
        const line = this.stdoutBuf.slice(0, nl).trim();
        this.stdoutBuf = this.stdoutBuf.slice(nl + 1);
        if (line.length > 0) this.handleStdoutLine(line);
        nl = this.stdoutBuf.indexOf('\n');
      }
    });

    this.child.stderr?.on('data', (chunk: Buffer) => {
      if (this.fencedKilled) return;
      if (this.opts.beforeEmitStdout && !this.opts.beforeEmitStdout()) {
        this.killImmediateSync('wall_clock_self_fence');
        return;
      }
      const pushed = this.stderrSanitizer.push(this.stderrDecoder.write(chunk));
      if (pushed.redacted) {
        this.emitSafe('notice', { redacted: true, stream: 'stderr' }, this.activeTurn?.turnId ?? null, null, true);
      } else if (pushed.emit) {
        this.emitSafe('notice', { text: pushed.emit, stream: 'stderr' });
      }
    });
  }

  private pushAssistantText(text: string): void {
    if (!text) return;
    const turnId = this.activeTurn?.turnId ?? null;
    const itemId = this.activeTurn?.itemId ?? (turnId ? 'msg_' + turnId : 'msg_stream');
    const pushed = this.stdoutSanitizer.push(text);
    if (pushed.redacted) {
      this.turnRedacted = true;
      this.emitSafe('message.delta', { redacted: true, stream: 'stdout' }, turnId, itemId, true);
    } else if (pushed.emit) {
      appendCappedUtf8Text(this.currentTurnAccum, pushed.emit, RELAY_V2_MAX_TURN_TEXT_ACCUM_BYTES);
      this.emitSafe('message.delta', { text: pushed.emit, stream: 'stdout' }, turnId, itemId);
    }
  }

  private handleStdoutLine(line: string): void {
    if (this.activeTurn && !this.activeTurn.timedOut) this.activeTurn.timer.refresh();
    let msg: Record<string, unknown>;
    try {
      const parsed = JSON.parse(line);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
      msg = parsed as Record<string, unknown>;
    } catch { // silent-read-ok: non-JSON stdout lines stream through sanitizer as text
      this.pushAssistantText(line + '\n');
      return;
    }

    if (typeof msg.session_id === 'string' && msg.session_id.trim().length > 0) {
      this.nativeSessionId = msg.session_id.trim();
      if (!this.initSettled) {
        this.initSettled = true;
        this.initResolve?.();
        this.initResolve = null;
      }
    }

    const msgType = typeof msg.type === 'string' ? msg.type : '';
    const turnId = this.activeTurn?.turnId ?? null;
    if (
      this.activeTurn &&
      !this.activeTurn.timedOut &&
      (msgType === 'stream_event' || msgType === 'assistant' || msgType === 'user' || msgType === 'result')
    ) {
      this.activeTurn.onObserved?.();
    }

    if (msgType === 'system') {
      this.emitSanitizedObject('notice', { subtype: msg.subtype ?? 'system', session_id: this.nativeSessionId }, turnId);
      return;
    }

    if (msgType === 'stream_event') {
      const ev = msg.event && typeof msg.event === 'object' ? (msg.event as Record<string, unknown>) : null;
      const evType = typeof ev?.type === 'string' ? ev.type : '';
      if (evType === 'content_block_delta') {
        const delta = ev?.delta && typeof ev.delta === 'object' ? (ev.delta as Record<string, unknown>) : null;
        if (delta?.type === 'text_delta' && typeof delta.text === 'string') {
          if (this.activeTurn) {
            this.activeTurn.sawStreamDelta = true;
            this.activeTurn.sawAssistantText = true;
          }
          this.pushAssistantText(delta.text);
        } else if (delta?.type === 'thinking_delta' && typeof delta.thinking === 'string') {
          const pushed = this.thoughtSanitizer.push(delta.thinking);
          if (pushed.redacted) {
            this.emitSafe('notice', { redacted: true, update_type: 'thinking_delta' }, turnId, null, true);
          } else if (pushed.emit) {
            this.emitSafe('notice', { text: pushed.emit, update_type: 'thinking_delta' }, turnId);
          }
        }
      } else if (evType === 'content_block_start') {
        const block = ev?.content_block && typeof ev.content_block === 'object'
          ? (ev.content_block as Record<string, unknown>)
          : null;
        if (block?.type === 'tool_use') {
          this.emitSanitizedObject(
            'tool.start',
            { tool_use_id: block.id ?? null, tool_name: block.name ?? 'tool' },
            turnId,
          );
        }
      }
      return;
    }

    if (msgType === 'assistant') {
      const message = msg.message && typeof msg.message === 'object' ? (msg.message as Record<string, unknown>) : null;
      const content = Array.isArray(message?.content) ? (message.content as unknown[]) : [];
      for (const block of content) {
        if (!block || typeof block !== 'object') continue;
        const b = block as Record<string, unknown>;
        if (b.type === 'text' && typeof b.text === 'string' && !this.activeTurn?.sawStreamDelta) {
          if (this.activeTurn) this.activeTurn.sawAssistantText = true;
          this.pushAssistantText(b.text);
        } else if (b.type === 'tool_use') {
          this.emitSanitizedObject(
            'tool.start',
            { tool_use_id: b.id ?? null, tool_name: b.name ?? 'tool', input: b.input ?? {} },
            turnId,
          );
        }
      }
      return;
    }

    if (msgType === 'user') {
      const message = msg.message && typeof msg.message === 'object' ? (msg.message as Record<string, unknown>) : null;
      const content = Array.isArray(message?.content) ? (message.content as unknown[]) : [];
      for (const block of content) {
        if (!block || typeof block !== 'object') continue;
        const b = block as Record<string, unknown>;
        if (b.type === 'tool_result') {
          this.emitSanitizedObject(
            'tool.result',
            { tool_use_id: b.tool_use_id ?? null, is_error: Boolean(b.is_error), content: b.content ?? null },
            turnId,
          );
        }
      }
      return;
    }

    if (msgType === 'result') {
      const stopReason =
        typeof msg.subtype === 'string' && msg.subtype.trim()
          ? msg.subtype.trim()
          : msg.is_error
            ? 'error'
            : 'end_turn';
      if (
        typeof msg.result === 'string' &&
        msg.result.length > 0 &&
        !this.activeTurn?.sawStreamDelta &&
        !this.activeTurn?.sawAssistantText
      ) {
        if (this.activeTurn) this.activeTurn.sawAssistantText = true;
        this.pushAssistantText(msg.result);
      }
      this.turnUnfinished = Boolean(msg.is_error) || isUnfinishedTurn(stopReason) || this.turnCancelRequested;
      this.settleActiveTurn(stopReason);
    }
  }

  private settleActiveTurn(stopReason: string): void {
    const turn = this.activeTurn;
    const turnId = turn?.turnId ?? null;
    const itemId = turn?.itemId ?? (turnId ? 'msg_' + turnId : 'msg_stream');

    const flushed = this.stdoutSanitizer.finish();
    this.stdoutSanitizer = new RelayV2StreamSanitizer(this.baseSanOpts);
    if (flushed.redacted) this.turnRedacted = true;
    if (flushed.redacted && !this.fencedKilled) {
      this.emitSafe('message.delta', { redacted: true, stream: 'stdout' }, turnId, itemId, true);
    } else if (flushed.emit && !this.fencedKilled) {
      appendCappedUtf8Text(this.currentTurnAccum, flushed.emit, RELAY_V2_MAX_TURN_TEXT_ACCUM_BYTES);
      this.emitSafe('message.delta', { text: flushed.emit, stream: 'stdout' }, turnId, itemId);
    }

    const flushedThought = this.thoughtSanitizer.finish();
    this.thoughtSanitizer = new RelayV2StreamSanitizer(this.baseSanOpts);
    if (flushedThought.redacted && !this.fencedKilled) {
      this.emitSafe('notice', { redacted: true, update_type: 'thinking_delta' }, turnId, null, true);
    } else if (flushedThought.emit && !this.fencedKilled) {
      this.emitSafe('notice', { text: flushedThought.emit, update_type: 'thinking_delta' }, turnId);
    }

    const finalText = this.currentTurnAccum.text;
    const wasRedacted = this.turnRedacted;
    this.lastStopReason = stopReason;
    this.currentTurnAccum = { text: '', bytes: 0 };
    this.turnRedacted = false;

    if (turn) {
      clearTimeout(turn.timer);
      this.activeTurn = null;
    }

    if (!this.fencedKilled && !this.closed) {
      if (wasRedacted) {
        this.emitSafe('message.complete', { redacted: true, stop_reason: stopReason, turn_id: turnId }, turnId, itemId, true);
      } else {
        this.emitSafe('message.complete', { text: finalText, stop_reason: stopReason, turn_id: turnId }, turnId, itemId);
      }
      this.emitSafe('session.state', { status: 'idle', stop_reason: stopReason, turn_id: turnId }, turnId);
    }

    if (turn && !turn.timedOut) {
      turn.resolve({ stopReason, turnId: turn.turnId });
    }
  }

  private emitSanitizedObject(kind: RelayV2EventKind, payload: Record<string, unknown>, turnId: string | null): void {
    const san = relayV2Sanitize(payload, this.baseSanOpts);
    if (!san.ok) {
      this.emitSafe(kind, { redacted: true }, turnId, null, true);
      return;
    }
    const clean =
      san.value && typeof san.value === 'object' && !Array.isArray(san.value)
        ? (san.value as Record<string, unknown>)
        : { value: san.value };
    this.emitSafe(kind, clean, turnId);
  }

  private emitSafe(
    kind: RelayV2EventKind,
    payload: Record<string, unknown>,
    turnId: string | null = this.activeTurn?.turnId ?? null,
    itemId: string | null = null,
    redacted = false,
  ): void {
    if (this.fencedKilled) return;
    if (this.opts.beforeEmitStdout && !this.opts.beforeEmitStdout()) {
      this.killImmediateSync('wall_clock_self_fence');
      return;
    }
    const safePayload = clampEventPayload(kind, payload, redacted);
    this.opts.onEvent({
      event_id: 'ev_' + randomUUID().replace(/-/g, ''),
      ts: new Date().toISOString(),
      kind,
      turn_id: turnId,
      ...(itemId ? { item_id: itemId } : {}),
      ...(redacted ? { redacted: true } : {}),
      payload: safePayload,
    });
  }

  private writeNdjsonAsync(obj: Record<string, unknown>): Promise<void> {
    const stdin = this.child.stdin;
    if (!stdin || stdin.destroyed || !stdin.writable || this.fencedKilled || this.closed) {
      return Promise.reject(new Error('Claude CLI child stdin is closed'));
    }
    const line = JSON.stringify(obj) + '\n';
    return new Promise<void>((resolveWrite, rejectWrite) => {
      try {
        stdin.write(line, 'utf8', (err?: Error | null) => {
          if (err) rejectWrite(err);
          else resolveWrite();
        });
      } catch (err) {
        rejectWrite(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private writeNdjson(obj: Record<string, unknown>): void {
    const stdin = this.child.stdin;
    if (!stdin || stdin.destroyed || !stdin.writable || this.fencedKilled || this.closed) {
      throw new Error('Claude CLI child stdin is closed');
    }
    stdin.write(JSON.stringify(obj) + '\n');
  }

  async waitForInit(timeoutMs = 5_000): Promise<void> {
    if (this.initSettled || this.closed) return;
    await Promise.race([
      new Promise<void>((resolveInit) => {
        this.initResolve = resolveInit;
      }),
      this.exitPromise.then(() => undefined),
      new Promise<void>((r) => {
        const t = setTimeout(r, Math.max(50, timeoutMs));
        t.unref?.();
      }),
    ]);
    this.initResolve = null;
  }

  private beginPromptTurn(
    text: string,
    opts: { turnId?: string; timeoutMs?: number } = {},
  ): {
    turnId: string;
    writePromise: Promise<void>;
    observedPromise: Promise<'observed'>;
    completionPromise: Promise<{ stopReason: string; turnId: string }>;
  } {
    if (!this.isAlive) {
      const err = new Error('Claude CLI session is not running');
      const rej = Promise.reject(err);
      rej.catch(() => { // silent-read-ok: pre-attach rejection observer on returned promise
      });
      return {
        turnId: opts.turnId ?? 'turn_rejected',
        writePromise: rej,
        observedPromise: rej as Promise<'observed'>,
        completionPromise: rej as Promise<{ stopReason: string; turnId: string }>,
      };
    }
    if (this.activeTurn !== null) {
      const err = new Error('Claude CLI prompt turn already in flight');
      const rej = Promise.reject(err);
      rej.catch(() => { // silent-read-ok: pre-attach rejection observer on returned promise
      });
      return {
        turnId: opts.turnId ?? 'turn_busy',
        writePromise: rej,
        observedPromise: rej as Promise<'observed'>,
        completionPromise: rej as Promise<{ stopReason: string; turnId: string }>,
      };
    }

    const turnId = opts.turnId ?? 'turn_' + randomUUID().replace(/-/g, '').slice(0, 12);
    const itemId = 'msg_' + turnId;
    this.stdoutSanitizer = new RelayV2StreamSanitizer(this.baseSanOpts);
    this.thoughtSanitizer = new RelayV2StreamSanitizer(this.baseSanOpts);
    this.currentTurnAccum = { text: '', bytes: 0 };
    this.turnRedacted = false;

    let resolveObserved!: (v: 'observed') => void;
    let observedDone = false;
    const observedPromise = new Promise<'observed'>((r) => {
      resolveObserved = r;
    });
    const markObserved = (): void => {
      if (observedDone) return;
      observedDone = true;
      resolveObserved('observed');
    };

    let resolveTurn!: (res: { stopReason: string; turnId: string }) => void;
    let rejectTurn!: (err: Error) => void;
    const completionPromise = new Promise<{ stopReason: string; turnId: string }>((res, rej) => {
      resolveTurn = res;
      rejectTurn = rej;
    });
    completionPromise.catch(() => { // silent-read-ok: pre-attach rejection observer on returned promise
    });

    const timeoutMs = opts.timeoutMs ?? RELAY_V2_TURN_SILENCE_LIMIT_MS;
    const timer = setTimeout(() => {
      if (this.activeTurn?.turnId !== turnId) return;
      this.activeTurn.timedOut = true;
      this.hookBridge?.cancelAllPending('turn_timeout');
      void this.interruptTurn(TIMED_OUT_TURN_GRACE_MS).then((settled) => {
        if (settled || !this.isAlive || this.activeTurn?.turnId !== turnId) return;
        // Claude Code exits on SIGINT. Only a turn that ignored the interrupt request gets it.
        try { this.child.kill('SIGINT'); } catch { // silent-read-ok: child may have already exited
        }
      });
      this.emitSafe('error', { code: 'turn_timeout', message: `Claude CLI turn timeout after ${timeoutMs}ms without output` }, turnId);
      rejectTurn(new Error(`Claude CLI turn timeout after ${timeoutMs}ms without output`));
    }, timeoutMs);
    timer.unref?.();

    this.activeTurn = {
      turnId,
      itemId,
      sawStreamDelta: false,
      sawAssistantText: false,
      timedOut: false,
      onObserved: markObserved,
      resolve: (res) => {
        markObserved();
        resolveTurn(res);
      },
      reject: rejectTurn,
      timer,
    };
    this.turnUnfinished = true;
    this.turnCancelRequested = false;
    this.emitSafe('session.state', { status: 'running', turn_id: turnId }, turnId);

    const writePromise = this.writeNdjsonAsync({
      type: 'user',
      message: {
        role: 'user',
        content: [{ type: 'text', text }],
      },
    }).catch((err) => {
      if (this.activeTurn?.turnId === turnId) {
        clearTimeout(timer);
        this.activeTurn = null;
      }
      const wrapped = err instanceof Error ? err : new Error(String(err));
      rejectTurn(wrapped);
      throw wrapped;
    });
    writePromise.catch(() => { // silent-read-ok: pre-attach rejection observer on returned promise
    });

    return { turnId, writePromise, observedPromise, completionPromise };
  }

  async startInitialPrompt(
    text: string,
    opts: { turnId?: string; timeoutMs?: number } = {},
  ): Promise<void> {
    const started = this.beginPromptTurn(text, opts);
    await started.writePromise;
    started.completionPromise.catch((err) => {
      if (!this.fencedKilled && !this.closed) {
        const msg = err instanceof Error ? err.message : String(err);
        this.emitSafe('error', { code: 'turn_failed', message: msg.slice(0, 512) }, started.turnId);
      }
    });
  }

  sendPromptTurn(
    text: string,
    opts: { turnId?: string; timeoutMs?: number } = {},
  ): Promise<{ stopReason: string; turnId: string }> {
    const started = this.beginPromptTurn(text, opts);
    return started.completionPromise;
  }

  async steer(
    message: string,
    mode: 'auto' | 'immediate' | 'steer_now' | 'queue' | 'interrupt_and_steer' = 'auto',
    opts: { waitForTurnCompletion?: boolean; turnId?: string; timeoutMs?: number; observeMs?: number } = {},
  ): Promise<RelayV2SessionSteerResult> {
    if (!this.isAlive) {
      return { delivery_state: 'rejected', confirmed: false, error: 'session_not_running' };
    }
    const isStrictSteerNow = mode === 'steer_now' || mode === 'immediate';
    if (isStrictSteerNow) {
      return {
        delivery_state: 'rejected',
        confirmed: false,
        error: this.activeTurn ? 'steer_now_unsupported' : 'turn_already_ended',
      };
    }

    if (this.activeTurn !== null) {
      if (mode === 'interrupt_and_steer') {
        const interrupted = await this.interruptTurn(opts.timeoutMs ?? 5_000);
        if (!interrupted) {
          return { delivery_state: 'outcome_unknown', confirmed: false, error: 'interrupt_timeout' };
        }
      } else {
        // Honest contract: Claude CLI does not support proven mid-turn steer while running.
        return { delivery_state: 'written_local', confirmed: false, error: 'turn_in_progress' };
      }
    }

    const turnId = opts.turnId ?? 'turn_' + randomUUID().replace(/-/g, '').slice(0, 12);
    const started = this.beginPromptTurn(message, { turnId, timeoutMs: opts.timeoutMs });

    try {
      await started.writePromise;
    } catch (err) {
      return {
        delivery_state: 'rejected',
        confirmed: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }

    if (opts.waitForTurnCompletion) {
      try {
        const res = await started.completionPromise;
        return {
          delivery_state: 'applied',
          confirmed: true,
          outcome: 'started_new_turn',
          stop_reason: res.stopReason,
          turn_id: res.turnId,
        };
      } catch (err) {
        return {
          delivery_state: 'outcome_unknown',
          confirmed: false,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    }

    // Separate local stdin write from native acceptance: observe a native stdout frame
    // within a short window before confirming, otherwise report outcome_unknown honestly.
    const observeMs = Math.max(50, opts.observeMs ?? 3_000);
    const observed = await Promise.race<'observed' | 'exited' | 'timeout'>([
      started.observedPromise,
      this.exitPromise.then(() => 'exited' as const),
      new Promise<'timeout'>((r) => {
        const t = setTimeout(() => r('timeout'), observeMs);
        t.unref?.();
      }),
    ]);

    if (observed === 'observed') {
      return {
        delivery_state: 'applied',
        confirmed: true,
        outcome: 'started_new_turn',
        turn_id: turnId,
      };
    }
    return {
      delivery_state: 'outcome_unknown',
      confirmed: false,
      outcome: 'started_new_turn',
      turn_id: turnId,
      error: observed === 'exited' ? 'process_exited_before_observation' : 'written_local_unconfirmed',
    };
  }

  /**
   * Interrupt the active turn with a stream-json control request, which keeps the
   * process and its session. A SIGINT would end both.
   */
  async interruptTurn(timeoutMs = 5_000): Promise<boolean> {
    if (!this.isAlive) return false;
    this.hookBridge?.cancelAllPending('turn_interrupted');
    if (!this.activeTurn) return true;
    this.turnCancelRequested = true;
    try {
      this.writeNdjson({
        type: 'control_request',
        request_id: 'interrupt_' + randomUUID(),
        request: { subtype: 'interrupt' },
      });
    } catch { // silent-read-ok: child may have already exited
      return false;
    }
    const deadline = Date.now() + Math.max(50, timeoutMs);
    while (this.activeTurn !== null && this.isAlive && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    return this.isAlive && this.activeTurn === null;
  }

  emitApprovalExpiredNotice(nativeRequestId: string, reason: string): void {
    this.emitSafe('notice', { event: 'approval_expired', native_request_id: nativeRequestId, reason });
  }

  resolveApprovalDetailed(input: RelayV2ApprovalResolveInput): RelayV2ApprovalResolveOutcome {
    if (this.bare || !this.hookBridge) {
      return { ok: false, error: 'approvals_unsupported_in_bare_profile' };
    }
    return this.hookBridge.resolveApproval(input);
  }

  reconcile(): RelayV2SessionReconcileReport {
    if (!this.isAlive) {
      return {
        outcome: 'native_not_found',
        native_session_id: this.nativeSessionId,
        pid: this.pid,
        active_turn_id: null,
        last_stop_reason: this.lastStopReason,
      };
    }
    if (this.activeTurn) {
      return {
        outcome: 'native_running',
        native_session_id: this.nativeSessionId,
        pid: this.pid,
        active_turn_id: this.activeTurn.turnId,
        last_stop_reason: this.lastStopReason,
      };
    }
    return {
      outcome: this.lastStopReason ? 'native_idle_applied' : 'native_idle_not_applied',
      native_session_id: this.nativeSessionId,
      pid: this.pid,
      active_turn_id: null,
      last_stop_reason: this.lastStopReason,
    };
  }

  killImmediateSync(reason = 'self_fence'): void {
    const alreadyClosed = this.closed;
    this.fencedKilled = true;
    this.closed = true;
    this.hookBridge?.cancelAllPending(reason);
    if (!alreadyClosed) {
      killProcessTreeSync(this.child, 'SIGKILL');
    }
    this.rejectActiveTurn(new Error(`Claude CLI session killed (${reason})`));
    void this.cleanupResources();
  }

  async stopGraceful(
    graceMs = 2_000,
  ): Promise<{ stopped: boolean; exitCode: number | null; signal: NodeJS.Signals | null }> {
    if (this.exited) {
      await this.cleanupResources();
      return { stopped: true, exitCode: this.exitCode, signal: this.exitSignal };
    }
    this.turnCancelRequested = this.turnCancelRequested || this.activeTurn !== null;
    this.hookBridge?.cancelAllPending('session_stopping');
    try {
      this.child.stdin?.end();
    } catch { // silent-read-ok: stdin already closed
    }
    killProcessTreeSync(this.child, 'SIGTERM');
    const settled = await Promise.race([
      this.exitPromise.then(() => true),
      new Promise<boolean>((r) => setTimeout(() => r(false), Math.max(50, graceMs))),
    ]);
    if (!settled) {
      this.killImmediateSync('stop_grace_timeout');
      await Promise.race([this.exitPromise, new Promise<void>((r) => setTimeout(r, 1_000))]);
    } else {
      killProcessTreeSync(this.child, 'SIGKILL');
    }
    await this.cleanupResources();
    return { stopped: this.exited, exitCode: this.exitCode, signal: this.exitSignal };
  }
}

/**
 * Spawn a zero-dep ClaudeCliSession with read-only supervisor CLAUDE_CONFIG_DIR,
 * `--setting-sources user --strict-mcp-config --settings` (or opt-in `--bare`),
 * UDS `PreToolUse`/`Elicitation` bridge, and scrubbed `buildCleanHarnessEnv()`.
 */
export async function startClaudeCliSession(
  opts: ClaudeCliStartSessionOptions,
): Promise<ClaudeCliSession> {
  const bare = Boolean(opts.bare);
  if (bare) {
    if (!hasClaudeBareApiKey(opts.env)) {
      throw new Error('ClaudeCliDriver --bare profile requires ANTHROPIC_API_KEY');
    }
    if (opts.nativeSessionIdToLoad) {
      throw new Error('ClaudeCliDriver --bare profile does not support --resume');
    }
  }

  const resolved = resolveClaudeCliBinary({
    env: opts.env,
    overrideBin: opts.overrideBin,
    overrideArgs: opts.overrideArgs,
  });
  if (!resolved.available) {
    throw new Error(
      `Claude CLI binary not found (checked ${CLAUDE_CLI_BIN_ENV_VAR} and PATH for 'claude')`,
    );
  }

  let hookBridge: ClaudeHookUdsBridge | null = null;
  let supervisorConfig: SupervisorClaudeConfigHandle | null = null;
  try {
    let sessionRef: ClaudeCliSession | null = null;
    if (!bare) {
      hookBridge = await ClaudeHookUdsBridge.start({
        sessionId: opts.sessionId,
        targetId: opts.targetId,
        workspaceHandle: opts.workspaceHandle,
        workspaceRoot: opts.cwd,
        leaseEpoch: opts.leaseEpoch,
        workerIncarnationId: opts.workerIncarnationId,
        env: opts.env,
        socketDir: opts.configBaseDir,
        hookTimeoutMs: opts.hookTimeoutMs,
        sanitizeOpts: opts.sanitizeOpts,
        onApprovalRequest: (ev: ClaudeHookApprovalEvent) => opts.onApprovalRequest?.(ev),
        onApprovalExpired: (info) => {
          sessionRef?.emitApprovalExpiredNotice(info.native_request_id, info.reason);
        },
      });
    }

    const mcpServers: Record<string, Record<string, unknown>> = {};
    if (opts.mcpPassthrough) {
      mcpServers['gbrain-relay-v2'] = {
        type: 'http',
        url: opts.mcpPassthrough.mcpUrl,
        headers: {
          Authorization: 'Bearer ${GBRAIN_RELAY_V2_SESSION_TOKEN}',
        },
      };
    }

    const projectsDir = bare ? undefined : resolveDurableClaudeProjectsDir(opts.cwd, opts.configBaseDir, opts.env);
    supervisorConfig = prepareSupervisorClaudeConfig({
      sessionId: opts.sessionId,
      baseDir: opts.configBaseDir,
      projectsDir,
      env: opts.env,
      bare,
      apiKeyHelper: opts.apiKeyHelper,
      ...(hookBridge
        ? {
            hookBridge: {
              socketPath: hookBridge.socketPath,
              hookToken: hookBridge.hookToken,
              hookCommand: opts.hookCommand,
              hookTimeoutMs: opts.hookTimeoutMs ?? CLAUDE_HOOK_BRIDGE_DEFAULT_TIMEOUT_MS,
            },
          }
        : {}),
      mcpServers,
    });

    const assignedNativeSessionId = opts.nativeSessionIdToLoad ?? randomUUID();
    const cliArgs: string[] = [...resolved.args, '-p'];
    if (bare) {
      cliArgs.push(
        '--bare',
        '--output-format',
        'stream-json',
        '--input-format',
        'stream-json',
        '--verbose',
        '--include-partial-messages',
        '--strict-mcp-config',
        '--mcp-config',
        supervisorConfig.mcpConfigPath,
      );
      if (opts.allowedTools && opts.allowedTools.length > 0) {
        cliArgs.push('--allowedTools', opts.allowedTools.join(','));
      }
      if (opts.disallowedTools && opts.disallowedTools.length > 0) {
        cliArgs.push('--disallowedTools', opts.disallowedTools.join(','));
      }
    } else {
      cliArgs.push(
        '--output-format',
        'stream-json',
        '--input-format',
        'stream-json',
        '--verbose',
        '--include-partial-messages',
        '--setting-sources',
        'user',
        '--strict-mcp-config',
        '--mcp-config',
        supervisorConfig.mcpConfigPath,
        '--settings',
        supervisorConfig.hooksSettingsPath,
      );
      if (opts.nativeSessionIdToLoad) {
        cliArgs.push('--resume', opts.nativeSessionIdToLoad);
      } else {
        cliArgs.push('--session-id', assignedNativeSessionId);
      }
    }

    const extraAllowed = new Set<string>(opts.extraAllowedEnvKeys ?? []);
    if (!bare) extraAllowed.add('CLAUDE_CODE_OAUTH_TOKEN');
    const cleanEnv = buildCleanHarnessEnv({
      harnessId: 'claude-code',
      baseEnv: opts.env,
      extraAllowedKeys: [...extraAllowed],
      mcpPassthrough: opts.mcpPassthrough,
    });
    cleanEnv.CLAUDE_CONFIG_DIR = supervisorConfig.configDir;
    if (bare) {
      cleanEnv.CLAUDE_CODE_SIMPLE = '1';
    }

    const child = spawn(resolved.command, cliArgs, {
      cwd: opts.cwd,
      env: cleanEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    });

    const session = new ClaudeCliSession(
      child,
      supervisorConfig,
      hookBridge,
      cliArgs,
      opts,
      bare ? null : assignedNativeSessionId,
    );
    sessionRef = session;
    if (opts.initialPrompt && opts.initialPrompt.trim().length > 0) {
      await session.startInitialPrompt(opts.initialPrompt);
    } else {
      await session.waitForInit(opts.initTimeoutMs ?? 300);
    }
    return session;
  } catch (err) {
    if (hookBridge) await hookBridge.close().catch(() => {});
    supervisorConfig?.cleanup();
    throw err;
  }
}

export function probeClaudeCliDriver(opts: {
  env?: Record<string, string | undefined>;
  bare?: boolean;
  apiKeyHelper?: string;
  overrideBin?: string;
} = {}): RelayV2DriverDescriptor {
  const bare = Boolean(opts.bare);
  const resolved = resolveClaudeCliBinary({
    env: opts.env,
    overrideBin: opts.overrideBin,
  });
  const authMissing = bare
    ? !hasClaudeBareApiKey(opts.env)
    : !hasClaudeCliAuth(opts.env, opts.apiKeyHelper);

  return {
    driver_id: bare ? CLAUDE_CLI_BARE_DRIVER_ID : CLAUDE_CLI_DRIVER_ID,
    harness_id: 'claude-code',
    protocol: 'claude-cli',
    protocol_version: 'stream-json-v1',
    available: resolved.available && !authMissing,
    binary_path: resolved.resolvedPath,
    binary_source: resolved.source,
    supports_proven_mid_turn_steer: false,
    supports_queued_prompt: false,
    supports_interrupt_turn: true,
    supports_approvals: !bare,
    // Always false until a permitted real-runtime conformance proof passes on an OS-isolated target.
    can_enforce_approvals: false,
    supports_elicitation_form: !bare,
    supports_elicitation_url: !bare,
    supports_native_resume: !bare,
    supports_session_load: !bare,
    bare_profile: bare,
    ...(authMissing
      ? { probe_error: bare ? 'bare_requires_api_key' : 'claude_cli_requires_api_key_or_oauth_token' }
      : {}),
  };
}

export interface ClaudeCliDriverOptions {
  bare?: boolean;
  apiKeyHelper?: string;
  allowedTools?: readonly string[];
  disallowedTools?: readonly string[];
  hookCommand?: string;
  hookTimeoutMs?: number;
  configBaseDir?: string;
  env?: Record<string, string | undefined>;
  overrideBin?: string;
  overrideArgs?: readonly string[];
  extraAllowedEnvKeys?: readonly string[];
  targetId?: string;
}

/**
 * SessionDriverAdapter implementation backed by zero-dep ClaudeCliSession.
 */
export class ClaudeCliDriver implements SessionDriverAdapter {
  readonly driver_id: string;
  readonly harness_id = 'claude-code' as const;
  private readonly opts: ClaudeCliDriverOptions;
  private readonly sessions = new Map<string, ClaudeCliSession>();

  constructor(opts: ClaudeCliDriverOptions = {}) {
    this.opts = opts;
    this.driver_id = opts.bare ? CLAUDE_CLI_BARE_DRIVER_ID : CLAUDE_CLI_DRIVER_ID;
  }

  async probe(): Promise<DriverCapabilities> {
    const desc = probeClaudeCliDriver({
      env: this.opts.env,
      bare: this.opts.bare,
      apiKeyHelper: this.opts.apiKeyHelper,
      overrideBin: this.opts.overrideBin,
    });
    return {
      driver_id: desc.driver_id,
      harness_id: desc.harness_id,
      harness_version: 'cli',
      protocol_version: desc.protocol_version ?? 'stream-json-v1',
      supports_proven_mid_turn_steer: false,
      supports_queued_prompt: false,
      supports_interrupt_turn: true,
      supports_approvals: desc.supports_approvals,
      can_enforce_approvals: false,
      supports_elicitation_form: desc.supports_elicitation_form,
      supports_elicitation_url: desc.supports_elicitation_url,
      supports_native_resume: desc.supports_native_resume,
      supports_native_reconcile: false,
      supports_diff_snapshot: false,
    };
  }

  getActiveSession(sessionId: string): ClaudeCliSession | undefined {
    return this.sessions.get(sessionId);
  }

  async startSession(req: DriverStartRequest, sink: NormalizedEventSink): Promise<DriverSessionHandle> {
    if (req.require_enforced_approvals) {
      throw new Error('ClaudeCliDriver advertises can_enforce_approvals=false until real-runtime proof passes');
    }
    const cwd = req.workspace_root ?? process.cwd();
    const session = await startClaudeCliSession({
      sessionId: req.session_id,
      cwd,
      targetId: this.opts.targetId ?? 'local-uds',
      workspaceHandle: req.workspace_handle,
      leaseEpoch: req.lease_epoch,
      workerIncarnationId: req.worker_incarnation_id,
      initialPrompt: req.prompt,
      bare: this.opts.bare,
      apiKeyHelper: this.opts.apiKeyHelper,
      allowedTools: this.opts.allowedTools,
      disallowedTools: this.opts.disallowedTools,
      hookCommand: this.opts.hookCommand,
      hookTimeoutMs: this.opts.hookTimeoutMs,
      configBaseDir: this.opts.configBaseDir,
      env: this.opts.env,
      overrideBin: this.opts.overrideBin,
      overrideArgs: this.opts.overrideArgs,
      extraAllowedEnvKeys: this.opts.extraAllowedEnvKeys,
      onEvent: (ev) => {
        void sink.emit(ev);
      },
      onApprovalRequest: (apr) => {
        void sink.requestApproval({
          native_request_id: apr.native_request_id,
          action_kind: apr.action_kind,
          action: apr.action,
          display_title: apr.display_title,
          display_summary: apr.display_summary,
          form_schema: apr.form_schema,
          url_target: apr.url_target,
          expires_at: apr.expires_at,
          turn_id: apr.turn_id ?? undefined,
          item_id: apr.item_id ?? undefined,
        });
      },
    });
    this.sessions.set(req.session_id, session);
    return {
      session_id: req.session_id,
      driver_id: this.driver_id,
      harness_id: this.harness_id,
      native_session_id: session.nativeSessionId ?? '',
      lease_epoch: req.lease_epoch,
      worker_incarnation_id: req.worker_incarnation_id,
      workspace_root: cwd,
    };
  }

  async resumeSession(req: DriverResumeRequest, sink: NormalizedEventSink): Promise<DriverSessionHandle> {
    if (this.opts.bare) {
      throw new Error('ClaudeCliDriver --bare profile does not support resumeSession');
    }
    if (req.require_enforced_approvals) {
      throw new Error('ClaudeCliDriver advertises can_enforce_approvals=false until real-runtime proof passes');
    }
    const cwd = req.workspace_root ?? process.cwd();
    const session = await startClaudeCliSession({
      sessionId: req.session_id,
      cwd,
      targetId: this.opts.targetId ?? 'local-uds',
      workspaceHandle: req.workspace_handle,
      leaseEpoch: req.lease_epoch,
      workerIncarnationId: req.worker_incarnation_id,
      initialPrompt: req.prompt,
      nativeSessionIdToLoad: req.native_session_id,
      bare: false,
      hookCommand: this.opts.hookCommand,
      hookTimeoutMs: this.opts.hookTimeoutMs,
      configBaseDir: this.opts.configBaseDir,
      env: this.opts.env,
      overrideBin: this.opts.overrideBin,
      overrideArgs: this.opts.overrideArgs,
      extraAllowedEnvKeys: this.opts.extraAllowedEnvKeys,
      onEvent: (ev) => {
        void sink.emit(ev);
      },
      onApprovalRequest: (apr) => {
        void sink.requestApproval({
          native_request_id: apr.native_request_id,
          action_kind: apr.action_kind,
          action: apr.action,
          display_title: apr.display_title,
          display_summary: apr.display_summary,
          form_schema: apr.form_schema,
          url_target: apr.url_target,
          expires_at: apr.expires_at,
          turn_id: apr.turn_id ?? undefined,
          item_id: apr.item_id ?? undefined,
        });
      },
    });
    this.sessions.set(req.session_id, session);
    return {
      session_id: req.session_id,
      driver_id: this.driver_id,
      harness_id: this.harness_id,
      native_session_id: session.nativeSessionId ?? req.native_session_id,
      lease_epoch: req.lease_epoch,
      worker_incarnation_id: req.worker_incarnation_id,
      workspace_root: cwd,
    };
  }

  async reconcileSession(nativeSessionId: string | null): Promise<ReconcileResult> {
    for (const s of this.sessions.values()) {
      if (nativeSessionId && s.nativeSessionId === nativeSessionId) {
        const rep = s.reconcile();
        return { outcome: rep.outcome, native_session_id: rep.native_session_id };
      }
    }
    return { outcome: 'native_not_found', native_session_id: nativeSessionId };
  }

  async steer(handle: DriverSessionHandle, req: DriverSteerRequest): Promise<DriverSteerResult> {
    const session = this.sessions.get(handle.session_id);
    if (!session) throw new Error(`ClaudeCliDriver session not found: ${handle.session_id}`);
    if (req.mode === 'steer_now') {
      throw relaySteerModeError(
        session.isRunningTurn ? 'relay_steer_now_unsupported' : 'relay_turn_already_ended',
        handle.session_id,
      );
    }
    const res = await session.steer(req.text, req.mode);
    if (res.delivery_state === 'rejected') {
      throw new Error(res.error ?? 'claude_cli_steer_rejected');
    }
    return {
      ack_state: res.confirmed ? 'accepted_proven' : 'written_local',
      outcome: res.outcome ?? 'started_new_turn',
      ...(res.turn_id ? { native_turn_id: res.turn_id } : {}),
    };
  }

  async resolveApproval(handle: DriverSessionHandle, req: DriverApprovalResolution): Promise<void> {
    const session = this.sessions.get(handle.session_id);
    if (!session) throw new Error(`ClaudeCliDriver session not found: ${handle.session_id}`);
    const out = session.resolveApprovalDetailed({
      nativeRequestId: req.native_request_id,
      decision: req.decision,
      canonicalActionSha256: req.canonical_action_sha256,
      formValues: req.form_values,
      note: req.note,
    });
    if (!out.ok) {
      throw new Error(out.error ?? 'claude_cli_approval_resolution_failed');
    }
  }

  async interruptTurn(handle: DriverSessionHandle): Promise<void> {
    const session = this.sessions.get(handle.session_id);
    if (!session) return;
    await session.interruptTurn();
  }

  async quiesceAndStop(
    handle: DriverSessionHandle,
  ): Promise<{ quiesced: boolean; exited_pids?: number[]; native_receipt?: string }> {
    const session = this.sessions.get(handle.session_id);
    if (!session) return { quiesced: true };
    const pid = session.pid;
    const res = await session.stopGraceful();
    this.sessions.delete(handle.session_id);
    return {
      quiesced: res.stopped,
      ...(pid ? { exited_pids: [pid] } : {}),
      native_receipt: JSON.stringify({ exitCode: res.exitCode, signal: res.signal }),
    };
  }

  async exportCheckpoint(handle: DriverSessionHandle): Promise<DriverCheckpointExport> {
    const session = this.sessions.get(handle.session_id);
    return {
      native_session_id: session?.nativeSessionId ?? handle.native_session_id,
      exported_at: new Date().toISOString(),
      metadata: { driver_id: this.driver_id, bare: Boolean(this.opts.bare) },
    };
  }

  async close(): Promise<void> {
    const stops = [...this.sessions.values()].map((s) => s.stopGraceful(1_000));
    this.sessions.clear();
    await Promise.allSettled(stops);
  }
}
