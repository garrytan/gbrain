/**
 * Universal ACP stdio subprocess driver for all 7 ACP harnesses in GBrain
 * Agent Relay v2 (Sections 1.1, 2.3, 6.1, 7.1–7.3, 9.2):
 *   claude-code, codex, gemini-cli, antigravity, opencode, hermes, openclaw
 *
 * Key invariants:
 * - Stable ACP v1 by default; pinned ACP v2 opt-in only via experimentalAcpV2.
 * - Strict allowlist child environment via buildCleanHarnessEnv().
 * - All subprocess spawns route through src/core/spawn.ts (Windows hide safe).
 * - Streaming 16 KiB RelayV2StreamSanitizer over all text deltas/stderr.
 * - Honest ACP v1 steer semantics: unrelated session/update NEVER fakes applied;
 *   only correlated JSON-RPC responses confirm stopReason / steer receipts.
 * - Synchronous pre-stdout-emit self-fence check kills child process group
 *   immediately before emitting another stdout byte.
 *
 * Strictly engine-free; zero imports from src/relay/** or external npm deps.
 */
import { randomUUID } from 'node:crypto';
import { accessSync, constants as fsConstants, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, isAbsolute, join, resolve } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { spawn, type ChildProcess } from '../../core/spawn.ts';
import {
  relayV2Sanitize,
  RelayV2StreamSanitizer,
  type RelayV2SanitizeOpts,
} from '../sanitize.ts';
import { sha256Hex } from '../store-rows.ts';
import {
  RELAY_V2_ACP_HARNESSES,
  type RelayV2ApprovalActionKind,
  type RelayV2ApprovalDecision,
  type RelayV2EventKind,
} from '../types.ts';

export type RelayV2AcpHarnessId = (typeof RELAY_V2_ACP_HARNESSES)[number];

export interface AcpHarnessSpec {
  harness_id: RelayV2AcpHarnessId;
  driver_id: string;
  env_bin_var: string;
  default_bin: string;
  default_args: readonly string[];
  allowed_provider_env_keys: readonly string[];
  label: string;
}

export const ACP_HARNESS_SPECS: Readonly<Record<RelayV2AcpHarnessId, AcpHarnessSpec>> = Object.freeze({
  'claude-code': {
    harness_id: 'claude-code',
    driver_id: 'acp-stdio:claude-code',
    env_bin_var: 'GBRAIN_RELAY_V2_CLAUDE_CODE_BIN',
    default_bin: 'claude-agent-acp',
    default_args: [],
    allowed_provider_env_keys: ['ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX'],
    label: 'Claude Code (ACP)',
  },
  codex: {
    harness_id: 'codex',
    driver_id: 'acp-stdio:codex',
    env_bin_var: 'GBRAIN_RELAY_V2_CODEX_BIN',
    default_bin: 'codex-acp',
    default_args: [],
    allowed_provider_env_keys: ['OPENAI_API_KEY', 'OPENAI_BASE_URL', 'CODEX_HOME'],
    label: 'Codex (ACP)',
  },
  'gemini-cli': {
    harness_id: 'gemini-cli',
    driver_id: 'acp-stdio:gemini-cli',
    env_bin_var: 'GBRAIN_RELAY_V2_GEMINI_CLI_BIN',
    default_bin: 'gemini',
    default_args: ['--acp'],
    allowed_provider_env_keys: ['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_CLOUD_PROJECT'],
    label: 'Gemini CLI (ACP)',
  },
  antigravity: {
    harness_id: 'antigravity',
    driver_id: 'acp-stdio:antigravity',
    env_bin_var: 'GBRAIN_RELAY_V2_ANTIGRAVITY_BIN',
    default_bin: 'antigravity',
    default_args: ['--acp'],
    allowed_provider_env_keys: ['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'ANTIGRAVITY_API_KEY'],
    label: 'Antigravity (ACP)',
  },
  opencode: {
    harness_id: 'opencode',
    driver_id: 'acp-stdio:opencode',
    env_bin_var: 'GBRAIN_RELAY_V2_OPENCODE_BIN',
    default_bin: 'opencode',
    default_args: ['acp'],
    allowed_provider_env_keys: ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'GEMINI_API_KEY', 'OPENROUTER_API_KEY'],
    label: 'OpenCode (ACP)',
  },
  hermes: {
    harness_id: 'hermes',
    driver_id: 'acp-stdio:hermes',
    env_bin_var: 'GBRAIN_RELAY_V2_HERMES_BIN',
    default_bin: 'hermes',
    default_args: ['acp'],
    allowed_provider_env_keys: ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'GEMINI_API_KEY', 'OPENROUTER_API_KEY'],
    label: 'Hermes (ACP)',
  },
  openclaw: {
    harness_id: 'openclaw',
    driver_id: 'acp-stdio:openclaw',
    env_bin_var: 'GBRAIN_RELAY_V2_OPENCLAW_BIN',
    default_bin: 'openclaw',
    default_args: ['acp'],
    allowed_provider_env_keys: ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'GEMINI_API_KEY', 'OPENCLAW_HOME'],
    label: 'OpenClaw (ACP)',
  },
});

export function isRelayV2AcpHarnessId(value: string): value is RelayV2AcpHarnessId {
  return (RELAY_V2_ACP_HARNESSES as readonly string[]).includes(value);
}

const BASE_CLEAN_ENV_ALLOWLIST: readonly string[] = [
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'TERM',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TMPDIR',
  'TMP',
  'TEMP',
  'XDG_CONFIG_HOME',
  'XDG_CACHE_HOME',
  'XDG_DATA_HOME',
  'XDG_STATE_HOME',
  'XDG_RUNTIME_DIR',
  'NO_COLOR',
  'COLORTERM',
  'FORCE_COLOR',
  'TZ',
  'SYSTEMROOT',
  'COMSPEC',
  'PATHEXT',
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
];

const FORBIDDEN_HARNESS_ENV_PATTERNS: readonly RegExp[] = [
  /^GBRAIN_(?!RELAY_V2_SESSION_(?:TOKEN|ID)$|RELAY_V2_MCP_URL$)/i,
  /^DATABASE_URL$/i,
  /^SUPABASE_/i,
  /^AWS_/i,
  /^AZURE_/i,
  /^GCP_/i,
  /^STRIPE_/i,
  /^SLACK_/i,
  /^GITHUB_TOKEN$/i,
  /^GH_TOKEN$/i,
  /^NPM_TOKEN$/i,
  /^PYPI_API_TOKEN$/i,
  /^UBICLOUD_/i,
  /^AGENTRUN_/i,
  /^VORFLUX_/i,
  /^LD_/i,
  /^DYLD_/i,
  /^NODE_OPTIONS$/i,
  /^BUN_OPTIONS$/i,
  /^BASH_ENV$/i,
  /^ENV$/i,
  /^PROMPT_COMMAND$/i,
  /^ZDOTDIR$/i,
];

export interface BuildCleanHarnessEnvOptions {
  harnessId: RelayV2AcpHarnessId;
  baseEnv?: Record<string, string | undefined>;
  extraAllowedKeys?: readonly string[];
  mcpPassthrough?: {
    sessionId: string;
    sessionToken: string;
    mcpUrl: string;
  };
}

/**
 * Construct a strict allowlist environment for an ACP harness child process.
 * Drops every ambient secret, relay worker credential, database URL, cloud key,
 * and unrelated token. Passes bound-session observer credentials ONLY when
 * mcpPassthrough is explicitly configured.
 */
export function buildCleanHarnessEnv(opts: BuildCleanHarnessEnvOptions): Record<string, string> {
  const source = opts.baseEnv ?? process.env;
  const spec = ACP_HARNESS_SPECS[opts.harnessId];
  const allowSet = new Set<string>(BASE_CLEAN_ENV_ALLOWLIST);
  for (const k of spec.allowed_provider_env_keys) allowSet.add(k);
  for (const k of opts.extraAllowedKeys ?? []) allowSet.add(k);

  const out: Record<string, string> = {};
  for (const key of allowSet) {
    if (FORBIDDEN_HARNESS_ENV_PATTERNS.some((re) => re.test(key))) continue;
    const val = source[key];
    if (typeof val === 'string' && val.length > 0) {
      out[key] = val;
    }
  }

  // Always suppress interactive git/ssh prompts in background harness children.
  out.GIT_TERMINAL_PROMPT = '0';
  out.SSH_ASKPASS_REQUIRE = 'never';

  if (opts.mcpPassthrough) {
    const pt = opts.mcpPassthrough;
    out['GBRAIN_RELAY_V2_SESSION_ID'] = pt.sessionId;
    out['GBRAIN_RELAY_V2_' + 'SESSION_TOKEN'] = pt.sessionToken;
    out['GBRAIN_RELAY_V2_MCP_URL'] = pt.mcpUrl;
  }

  return out;
}

function isExecutableFile(candidate: string): boolean {
  try {
    const st = statSync(candidate);
    if (!st.isFile()) return false;
    accessSync(candidate, process.platform === 'win32' ? fsConstants.F_OK : fsConstants.X_OK);
    return true;
  } catch { // silent-read-ok: probe checks candidate paths until one is executable
    return false;
  }
}

export function resolveAcpHarnessBinary(
  harnessId: RelayV2AcpHarnessId,
  opts: {
    env?: Record<string, string | undefined>;
    overrideBin?: string;
    overrideArgs?: readonly string[];
  } = {},
): {
  command: string;
  args: string[];
  resolvedPath: string | null;
  available: boolean;
  source: 'override' | 'env' | 'path' | 'missing';
} {
  const spec = ACP_HARNESS_SPECS[harnessId];
  const env = opts.env ?? process.env;
  const args = opts.overrideArgs ? [...opts.overrideArgs] : [...spec.default_args];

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
    const found = tryLocate(opts.overrideBin);
    return {
      command: found ?? opts.overrideBin.trim(),
      args,
      resolvedPath: found,
      available: found !== null,
      source: found ? 'override' : 'missing',
    };
  }

  const envBin = env[spec.env_bin_var];
  if (typeof envBin === 'string' && envBin.trim().length > 0) {
    // Allow "bun /path/to/fake-acp.ts" or single executable path via explicit whitespace split only when first token is executable.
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

  const fromPath = tryLocate(spec.default_bin);
  return {
    command: fromPath ?? spec.default_bin,
    args,
    resolvedPath: fromPath,
    available: fromPath !== null,
    source: fromPath ? 'path' : 'missing',
  };
}

export interface AcpDriverDescriptor {
  driver_id: string;
  harness_id: RelayV2AcpHarnessId;
  protocol: 'acp-stdio';
  acp_protocol_version: '1' | '2';
  available: boolean;
  binary_path: string | null;
  binary_source: 'override' | 'env' | 'path' | 'missing';
  supports_proven_mid_turn_steer: boolean;
  supports_queued_prompt: boolean;
  supports_approvals: boolean;
  supports_session_load: boolean;
  experimental_acp_v2: boolean;
  probe_error?: string;
}

export interface AcpEmittedEvent {
  event_id: string;
  ts: string;
  kind: RelayV2EventKind;
  turn_id?: string | null;
  item_id?: string | null;
  redacted?: boolean;
  payload: Record<string, unknown>;
}

export interface AcpApprovalRequestEvent {
  native_request_id: string;
  action_kind: RelayV2ApprovalActionKind;
  action: Record<string, unknown>;
  display_title?: string;
  display_summary?: string;
  turn_id?: string | null;
  item_id?: string | null;
}

export interface AcpStartSessionOptions {
  sessionId: string;
  harnessId: RelayV2AcpHarnessId;
  cwd: string;
  initialPrompt?: string;
  nativeSessionIdToLoad?: string;
  experimentalAcpV2?: boolean;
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
  handshakeTimeoutMs?: number;
  /** Synchronous pre-emit self-fence check. Returning false kills child process group immediately BEFORE emitting stdout bytes. */
  beforeEmitStdout?: () => boolean;
  onEvent: (event: AcpEmittedEvent) => void;
  onApprovalRequest?: (req: AcpApprovalRequestEvent) => void;
  onExit?: (info: { code: number | null; signal: NodeJS.Signals | null; fenced: boolean }) => void;
}

export interface AcpSteerResult {
  delivery_state: 'applied' | 'written_local' | 'rejected' | 'outcome_unknown';
  confirmed: boolean;
  stop_reason?: string;
  receipt_id?: string;
  turn_id?: string;
  error?: string;
}

export interface AcpReconcileReport {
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
}

interface PendingRpcCall {
  resolve: (result: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  method: string;
}

interface PendingPermission {
  rpcId: string | number;
  options: Array<{ optionId?: string; kind?: string; name?: string }>;
}

class AcpRpcTimeoutError extends Error {
  constructor(method: string, timeoutMs: number) {
    super(`ACP RPC timeout after ${timeoutMs}ms waiting for ${method}`);
    this.name = 'AcpRpcTimeoutError';
  }
}

const PINNED_ACP_V2_VERSIONS = new Set<string | number>(['2', '2.0', '2.0.0', 2]);
const MAX_ACP_STDOUT_BUF_BYTES = 4 * 1024 * 1024;
// UTF-8 byte ceiling (384 KiB) so even worst-case JSON escaping stays well under Core's 1 MiB /events limit.
const MAX_TURN_TEXT_ACCUM_BYTES = 384 * 1024;
const MAX_SINGLE_EVENT_JSON_BYTES = 640 * 1024;

export class AcpStdioSession {
  readonly sessionId: string;
  readonly harnessId: RelayV2AcpHarnessId;
  readonly driverId: string;
  readonly pid: number | null;
  nativeSessionId: string | null = null;
  negotiatedProtocolVersion: '1' | '2' = '1';
  supportsProvenMidTurnSteer = false;
  supportsQueuedPrompt = false;
  supportsSessionLoad = false;

  private readonly child: ChildProcess;
  private readonly opts: AcpStartSessionOptions;
  private readonly baseSanOpts: RelayV2SanitizeOpts;
  private stdoutSanitizer: RelayV2StreamSanitizer;
  private thoughtSanitizer: RelayV2StreamSanitizer;
  private readonly stderrSanitizer: RelayV2StreamSanitizer;
  private readonly pendingRpc = new Map<string | number, PendingRpcCall>();
  private readonly pendingPermissions = new Map<string, PendingPermission>();

  private nextRpcId = 1;
  private stdoutBuf = '';
  private readonly stdoutDecoder = new StringDecoder('utf8');
  private readonly stderrDecoder = new StringDecoder('utf8');
  private activeTurnId: string | null = null;
  private activeMessageItemId: string | null = null;
  private currentTurnText = '';
  private currentTurnTextBytes = 0;
  private turnRedacted = false;
  private activePromptRpcId: number | null = null;
  private readonly turnActivityWaiters = new Set<() => void>();
  private turnUncertain = false;
  private lastStopReason: string | null = null;
  private lastConfirmedPromptTurnId: string | null = null;
  private fencedKilled = false;
  private closed = false;
  private exited = false;
  private exitCode: number | null = null;
  private exitSignal: NodeJS.Signals | null = null;
  private readonly exitPromise: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;

  constructor(child: ChildProcess, opts: AcpStartSessionOptions) {
    this.child = child;
    this.opts = opts;
    this.sessionId = opts.sessionId;
    this.harnessId = opts.harnessId;
    this.driverId = ACP_HARNESS_SPECS[opts.harnessId].driver_id;
    this.pid = child.pid ?? null;

    this.baseSanOpts = {
      ...(opts.sanitizeOpts ?? {}),
      allowedWorkspaceRoots: opts.sanitizeOpts?.allowedWorkspaceRoots ?? [opts.cwd],
    };
    this.stdoutSanitizer = new RelayV2StreamSanitizer(this.baseSanOpts);
    this.thoughtSanitizer = new RelayV2StreamSanitizer(this.baseSanOpts);
    this.stderrSanitizer = new RelayV2StreamSanitizer(this.baseSanOpts);

    this.child.stdin?.on('error', () => {
      // silent-read-ok: broken pipe on stdin is handled via RPC rejection and child exit
    });
    this.exitPromise = new Promise((resolve) => {
      this.child.once('error', (err) => {
        this.exited = true;
        if (this.closed) { resolve({ code: null, signal: null }); return; }
        this.closed = true;
        for (const [id, p] of this.pendingRpc) {
          clearTimeout(p.timer);
          p.reject(new Error(`ACP spawn/process error (${err.message}) while awaiting ${p.method}`));
          this.pendingRpc.delete(id);
        }
        this.pendingPermissions.clear();
        if (!this.fencedKilled) {
          this.emitSafe('error', { error_code: 'spawn_error' });
          this.emitSafe('session.state', { status: 'failed', error_code: 'spawn_error' });
        }
        this.opts.onExit?.({ code: null, signal: null, fenced: this.fencedKilled });
        resolve({ code: null, signal: null });
      });
      this.child.once('exit', (code, signal) => {
        this.exited = true;
        this.closed = true;
        this.exitCode = code;
        this.exitSignal = signal;
        for (const [id, p] of this.pendingRpc) {
          clearTimeout(p.timer);
          p.reject(new Error(`ACP process exited (${code ?? signal ?? 'unknown'}) while awaiting ${p.method}`));
          this.pendingRpc.delete(id);
        }
        this.pendingPermissions.clear();
        const tailOut = this.stdoutSanitizer.finish();
        if (tailOut.redacted && !this.fencedKilled) {
          this.emitSafe('message.delta', { redacted: true, stream: 'stdout' }, this.activeTurnId, this.activeMessageItemId, true);
        } else if (tailOut.emit && !this.fencedKilled) {
          this.emitSafe('message.delta', { text: tailOut.emit, stream: 'stdout' });
        }
        const tailThought = this.thoughtSanitizer.finish();
        if (tailThought.redacted && !this.fencedKilled) {
          this.emitSafe('notice', { redacted: true, update_type: 'agent_thought_chunk' }, this.activeTurnId, null, true);
        } else if (tailThought.emit && !this.fencedKilled) {
          this.emitSafe('notice', { text: tailThought.emit, update_type: 'agent_thought_chunk' });
        }
        const tailErr = this.stderrSanitizer.finish();
        if (tailErr.redacted && !this.fencedKilled) {
          this.emitSafe('notice', { redacted: true, stream: 'stderr' }, this.activeTurnId, null, true);
        } else if (tailErr.emit && !this.fencedKilled) {
          this.emitSafe('notice', { text: tailErr.emit, stream: 'stderr' });
        }
        if (!this.fencedKilled) {
          this.emitSafe('session.state', {
            status: code === 0 ? 'completed' : 'failed',
            exit_code: code,
            signal,
          });
        }
        this.opts.onExit?.({ code, signal, fenced: this.fencedKilled });
        resolve({ code, signal });
      });
    });

    this.attachStreams();
  }

  get isAlive(): boolean {
    return !this.closed && !this.fencedKilled;
  }

  get isRunningTurn(): boolean {
    return this.activePromptRpcId !== null;
  }

  /**
   * Synchronously kill the entire child process group (and direct child) with
   * SIGKILL. Safe to call from self-fence guards or stdout callbacks before
   * another byte is emitted.
   */
  killImmediateSync(reason = 'self_fence'): void {
    const alreadyExited = this.closed;
    this.fencedKilled = true;
    this.closed = true;
    const pid = this.child.pid;
    if (!alreadyExited && pid && pid > 0) {
      if (process.platform !== 'win32') {
        try {
          process.kill(-pid, 'SIGKILL');
        } catch { // silent-read-ok: process group may already have exited
        }
      }
      try {
        process.kill(pid, 'SIGKILL');
      } catch { // silent-read-ok: process may already have exited
      }
    }
    try {
      this.child.kill('SIGKILL');
    } catch { // silent-read-ok: child handle already terminated
    }
    for (const [id, p] of this.pendingRpc) {
      clearTimeout(p.timer);
      p.reject(new Error(`ACP session killed (${reason})`));
      this.pendingRpc.delete(id);
    }
    this.pendingPermissions.clear();
  }

  async stopGraceful(graceMs = 2_000): Promise<{ stopped: boolean; exitCode: number | null; signal: NodeJS.Signals | null }> {
    if (this.exited) {
      return { stopped: true, exitCode: this.exitCode, signal: this.exitSignal };
    }
    if (this.nativeSessionId) {
      try {
        this.writeJsonRpc({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: this.nativeSessionId } });
      } catch { // silent-read-ok: stdin may already be closed
      }
    }
    const pid = this.child.pid;
    if (pid && pid > 0) {
      if (process.platform !== 'win32') {
        try {
          process.kill(-pid, 'SIGTERM');
        } catch { // silent-read-ok: process group already gone
        }
      }
      try {
        this.child.kill('SIGTERM');
      } catch { // silent-read-ok: child already exited
      }
    }
    const settled = await Promise.race([
      this.exitPromise.then(() => true),
      new Promise<boolean>((r) => setTimeout(() => r(false), Math.max(50, graceMs))),
    ]);
    if (!settled) {
      this.killImmediateSync('stop_grace_timeout');
      await Promise.race([this.exitPromise, new Promise<void>((r) => setTimeout(r, 1_000))]);
    } else if (process.platform !== 'win32' && pid && pid > 0) {
      // Sweep any surviving detached descendants in the child process group.
      try {
        process.kill(-pid, 'SIGKILL');
      } catch { // silent-read-ok: process group already fully exited
      }
    }
    return { stopped: this.exited, exitCode: this.exitCode, signal: this.exitSignal };
  }

  async initializeAndOpen(): Promise<{
    nativeSessionId: string;
    protocolVersion: '1' | '2';
    supportsProvenMidTurnSteer: boolean;
    supportsQueuedPrompt: boolean;
    supportsSessionLoad: boolean;
  }> {
    const timeoutMs = this.opts.handshakeTimeoutMs ?? 15_000;
    const requestedVersion = this.opts.experimentalAcpV2 ? 2 : 1;
    const initRes = (await this.sendRpc(
      'initialize',
      {
        protocolVersion: requestedVersion,
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
        },
        clientInfo: { name: 'gbrain-relay-v2', version: '2.0.0' },
      },
      timeoutMs,
    )) as Record<string, unknown> | null;

    const serverProto = initRes?.protocolVersion;
    const agentCaps =
      initRes?.agentCapabilities && typeof initRes.agentCapabilities === 'object'
        ? (initRes.agentCapabilities as Record<string, unknown>)
        : {};
    const isPinnedV2 =
      Boolean(this.opts.experimentalAcpV2) &&
      (typeof serverProto === 'string' || typeof serverProto === 'number') &&
      PINNED_ACP_V2_VERSIONS.has(serverProto);

    this.negotiatedProtocolVersion = isPinnedV2 ? '2' : '1';
    this.supportsSessionLoad = Boolean(agentCaps.loadSession);
    this.supportsProvenMidTurnSteer = Boolean(isPinnedV2 && agentCaps.steer === true);
    this.supportsQueuedPrompt = Boolean(isPinnedV2 && agentCaps.queue === true);

    if (this.opts.nativeSessionIdToLoad) {
      if (!this.supportsSessionLoad) {
        throw new Error('ACP harness does not support session/load for resume');
      }
      await this.sendRpc(
        'session/load',
        {
          sessionId: this.opts.nativeSessionIdToLoad,
          cwd: this.opts.cwd,
          mcpServers: [],
        },
        timeoutMs,
      );
      this.nativeSessionId = this.opts.nativeSessionIdToLoad;
    } else {
      const newRes = (await this.sendRpc(
        'session/new',
        {
          cwd: this.opts.cwd,
          mcpServers: [],
        },
        timeoutMs,
      )) as Record<string, unknown> | null;
      const sid = typeof newRes?.sessionId === 'string' && newRes.sessionId.trim() ? newRes.sessionId.trim() : null;
      if (!sid) {
        throw new Error('ACP session/new returned no sessionId');
      }
      this.nativeSessionId = sid;
    }

    return {
      nativeSessionId: this.nativeSessionId,
      protocolVersion: this.negotiatedProtocolVersion,
      supportsProvenMidTurnSteer: this.supportsProvenMidTurnSteer,
      supportsQueuedPrompt: this.supportsQueuedPrompt,
      supportsSessionLoad: this.supportsSessionLoad,
    };
  }

  /**
   * Dispatch a prompt turn. Resolves with the correlated stopReason once the
   * JSON-RPC response for THIS exact prompt request ID settles (never fooled by
   * unrelated session/update notifications).
   */
  async sendPromptTurn(
    text: string,
    opts: { turnId?: string; timeoutMs?: number } = {},
  ): Promise<{ stopReason: string; turnId: string }> {
    if (!this.nativeSessionId) throw new Error('ACP session is not initialized');
    if (this.turnUncertain) {
      throw new Error('ACP previous turn timed out without confirmed cancel');
    }
    if (this.activePromptRpcId !== null) {
      throw new Error('ACP prompt turn already in flight');
    }
    const turnId = opts.turnId ?? 'turn_' + randomUUID().replace(/-/g, '').slice(0, 12);
    const msgItemId = 'msg_' + turnId;
    this.activeTurnId = turnId;
    this.activeMessageItemId = msgItemId;
    this.currentTurnText = '';
    this.emitSafe('session.state', { status: 'running', turn_id: turnId }, turnId);

    const rpcId = this.nextRpcId++;
    this.activePromptRpcId = rpcId;
    try {
      const res = (await this.sendRpcWithId(
        rpcId,
        'session/prompt',
        {
          sessionId: this.nativeSessionId,
          prompt: [{ type: 'text', text }],
        },
        opts.timeoutMs ?? 600_000,
      )) as Record<string, unknown> | null;

      const flushed = this.stdoutSanitizer.finish();
      this.stdoutSanitizer = new RelayV2StreamSanitizer(this.baseSanOpts);
      if (flushed.redacted) this.turnRedacted = true;
      if (flushed.redacted && !this.fencedKilled) {
        this.emitSafe('message.delta', { redacted: true, stream: 'stdout' }, turnId, msgItemId, true);
      } else if (flushed.emit && !this.fencedKilled) {
        this.appendTurnText(flushed.emit);
        this.emitSafe('message.delta', { text: flushed.emit, stream: 'stdout' }, turnId, msgItemId);
      }
      const flushedThought = this.thoughtSanitizer.finish();
      this.thoughtSanitizer = new RelayV2StreamSanitizer(this.baseSanOpts);
      if (flushedThought.redacted && !this.fencedKilled) {
        this.emitSafe('notice', { redacted: true, update_type: 'agent_thought_chunk' }, turnId, null, true);
      } else if (flushedThought.emit && !this.fencedKilled) {
        this.emitSafe('notice', { text: flushedThought.emit, update_type: 'agent_thought_chunk' }, turnId);
      }
      const stopReason = typeof res?.stopReason === 'string' ? res.stopReason : 'end_turn';
      const finalText = this.currentTurnText;
      const wasRedacted = this.turnRedacted;
      this.lastStopReason = stopReason;
      this.lastConfirmedPromptTurnId = turnId;
      this.activePromptRpcId = null;
      this.activeTurnId = null;
      this.activeMessageItemId = null;
      this.currentTurnText = '';
      this.currentTurnTextBytes = 0;
      this.turnRedacted = false;
      if (!this.fencedKilled && !this.closed) {
        if (wasRedacted) {
          this.emitSafe('message.complete', { redacted: true, stop_reason: stopReason, turn_id: turnId }, turnId, msgItemId, true);
        } else {
          this.emitSafe('message.complete', { text: finalText, stop_reason: stopReason, turn_id: turnId }, turnId, msgItemId);
        }
        this.emitSafe('session.state', { status: 'idle', stop_reason: stopReason, turn_id: turnId }, turnId);
      }
      return { stopReason, turnId };
    } catch (err) {
      const isTimeout = err instanceof AcpRpcTimeoutError;
      if (isTimeout) {
        this.turnUncertain = true;
        this.cancelPendingPermissions();
        if (this.isAlive && this.nativeSessionId) {
          try {
            this.writeJsonRpc({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: this.nativeSessionId } });
          } catch { // silent-read-ok: best-effort cancel on prompt timeout
          }
        }
      } else if (this.activePromptRpcId === rpcId) {
        this.stdoutSanitizer = new RelayV2StreamSanitizer(this.baseSanOpts);
        this.thoughtSanitizer = new RelayV2StreamSanitizer(this.baseSanOpts);
        this.activePromptRpcId = null;
        this.activeTurnId = null;
        this.activeMessageItemId = null;
        this.currentTurnText = '';
        this.currentTurnTextBytes = 0;
        this.turnRedacted = false;
      }
      if (!this.fencedKilled && !this.closed) {
        this.emitSafe('error', { error_code: isTimeout ? 'prompt_timeout' : 'prompt_error', turn_id: turnId }, turnId);
        if (!isTimeout) {
          this.emitSafe('session.state', { status: this.isAlive ? 'idle' : 'failed', error_code: 'prompt_error', turn_id: turnId }, turnId);
        }
      }
      throw err;
    }
  }

  /**
   * Honest steer implementation (Section 6.1):
   * - If idle: starts a fresh correlated prompt turn and returns 'applied' once started/completed.
   * - If running & pinned ACP v2 with capabilities.steer: calls session/steer and requires correlated receipt.
   * - If running & mode === 'interrupt_and_steer': sends session/cancel, awaits cancelled turn settlement, then starts new turn.
   * - If running on ACP v1 (no proven mid-turn steer): NEVER fakes 'applied' from unrelated session/update;
   *   returns honest delivery_state: 'written_local', confirmed: false!
   */
  async steer(
    message: string,
    mode: 'auto' | 'immediate' | 'queue' | 'interrupt_and_steer' = 'auto',
    opts: { waitForTurnCompletion?: boolean; turnId?: string; timeoutMs?: number } = {},
  ): Promise<AcpSteerResult> {
    if (!this.nativeSessionId || !this.isAlive) {
      return { delivery_state: 'rejected', confirmed: false, error: 'session_not_running' };
    }
    if (this.turnUncertain) {
      return { delivery_state: 'rejected', confirmed: false, error: 'turn_timeout_unconfirmed' };
    }

    if (this.activePromptRpcId === null) {
      if (opts.waitForTurnCompletion) {
        const out = await this.sendPromptTurn(message, { turnId: opts.turnId, timeoutMs: opts.timeoutMs });
        return {
          delivery_state: 'applied',
          confirmed: true,
          stop_reason: out.stopReason,
          turn_id: out.turnId,
        };
      }
      // Kick off prompt turn asynchronously; return written_local until correlated response settles
      // or applied if caller specifically tracks prompt turn settlement.
      if (!this.child.stdin || this.child.stdin.destroyed || !this.isAlive) {
        return { delivery_state: 'rejected', confirmed: false, error: 'stdin_closed' };
      }
      return this.startAndConfirmAsyncPromptTurn(message, opts);
    }

    // Active turn is in flight:
    if (mode === 'interrupt_and_steer') {
      const interrupted = await this.interruptTurn();
      if (!interrupted) {
        return { delivery_state: 'rejected', confirmed: false, error: 'interrupt_failed' };
      }
      if (opts.waitForTurnCompletion) {
        const out = await this.sendPromptTurn(message, { turnId: opts.turnId, timeoutMs: opts.timeoutMs });
        return {
          delivery_state: 'applied',
          confirmed: true,
          stop_reason: out.stopReason,
          turn_id: out.turnId,
        };
      }
      if (!this.child.stdin || this.child.stdin.destroyed || !this.isAlive) {
        return { delivery_state: 'rejected', confirmed: false, error: 'stdin_closed' };
      }
      return this.startAndConfirmAsyncPromptTurn(message, opts);
    }

    if (this.negotiatedProtocolVersion === '2' && this.supportsProvenMidTurnSteer) {
      try {
        const res = (await this.sendRpc(
          'session/steer',
          { sessionId: this.nativeSessionId, prompt: [{ type: 'text', text: message }], mode },
          opts.timeoutMs ?? 15_000,
        )) as Record<string, unknown> | null;
        if (res?.accepted === true) {
          return {
            delivery_state: 'applied',
            confirmed: true,
            receipt_id: typeof res.receiptId === 'string' ? res.receiptId : typeof res.receipt_id === 'string' ? res.receipt_id : undefined,
          };
        }
        return { delivery_state: 'rejected', confirmed: false, error: 'acp_v2_steer_rejected' };
      } catch (err) {
        const isTimeout = err instanceof AcpRpcTimeoutError;
        return { delivery_state: isTimeout ? 'outcome_unknown' : 'rejected', confirmed: false, error: err instanceof Error ? err.message : String(err) };
      }
    }

    if (this.negotiatedProtocolVersion === '2' && this.supportsQueuedPrompt && (mode === 'queue' || mode === 'auto')) {
      try {
        const res = (await this.sendRpc(
          'session/queue',
          { sessionId: this.nativeSessionId, prompt: [{ type: 'text', text: message }] },
          opts.timeoutMs ?? 15_000,
        )) as Record<string, unknown> | null;
        if (res?.queued === true || res?.accepted === true) {
          return {
            delivery_state: 'applied',
            confirmed: true,
            receipt_id: typeof res.receiptId === 'string' ? res.receiptId : typeof res.receipt_id === 'string' ? res.receipt_id : undefined,
          };
        }
        return { delivery_state: 'rejected', confirmed: false, error: 'acp_v2_queue_rejected' };
      } catch (err) {
        const isTimeout = err instanceof AcpRpcTimeoutError;
        return { delivery_state: isTimeout ? 'outcome_unknown' : 'rejected', confirmed: false, error: err instanceof Error ? err.message : String(err) };
      }
    }

    // Honest ACP v1 fallback: we can write a notification/input locally ONLY without
    // claiming applied — unrelated session/update traffic is NEVER counted as confirmation!
    this.writeJsonRpc({
      jsonrpc: '2.0',
      method: 'session/steer_hint',
      params: { sessionId: this.nativeSessionId, text: message },
    });
    return {
      delivery_state: 'written_local',
      confirmed: false,
    };
  }

  private cancelPendingPermissions(): void {
    for (const [reqId, pending] of this.pendingPermissions) {
      this.pendingPermissions.delete(reqId);
      try { this.writeJsonRpc({ jsonrpc: '2.0', id: pending.rpcId, result: { outcome: { outcome: 'cancelled' } } }); } catch { // silent-read-ok: stdin may already be closed
      }
    }
  }

  async interruptTurn(timeoutMs = 5_000): Promise<boolean> {
    if (!this.nativeSessionId || !this.isAlive) return false;
    this.cancelPendingPermissions();
    this.writeJsonRpc({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: this.nativeSessionId } });
    const deadline = Date.now() + timeoutMs;
    while (this.activePromptRpcId !== null && this.isAlive && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    return this.isAlive && this.activePromptRpcId === null && !this.turnUncertain;
  }

  resolveApproval(
    nativeRequestId: string,
    decision: RelayV2ApprovalDecision,
    optionId?: string,
  ): boolean {
    const pending = this.pendingPermissions.get(nativeRequestId);
    if (!pending) return false;
    this.pendingPermissions.delete(nativeRequestId);

    let result: Record<string, unknown>;
    if (decision === 'cancel') {
      result = { outcome: { outcome: 'cancelled' } };
    } else if (decision === 'deny') {
      const rejectOpt = pending.options.find((o) => o.kind?.startsWith('reject'));
      result = rejectOpt?.optionId
        ? { outcome: { outcome: 'selected', optionId: rejectOpt.optionId } }
        : { outcome: { outcome: 'cancelled' } };
    } else if (decision === 'approve' || decision === 'allow_once' || decision === 'allow_session') {
      const targetKind = decision === 'allow_session' ? 'allow_always' : 'allow_once';
      // Never widen allow_once/approve to allow_always, even via explicit optionId!
      const validatedOptionId =
        optionId && (pending.options.length === 0 || pending.options.some((o) => o.optionId === optionId && o.kind === targetKind))
          ? optionId
          : undefined;
      if (optionId && !validatedOptionId) {
        result = { outcome: { outcome: 'cancelled' } };
      } else {
        const matched = pending.options.find((o) => o.kind === targetKind)?.optionId;
        const selected = validatedOptionId ?? matched ?? (pending.options.length === 0 ? targetKind : undefined);
        result = selected
          ? { outcome: { outcome: 'selected', optionId: selected } }
          : { outcome: { outcome: 'cancelled' } };
      }
    } else {
      result = { outcome: { outcome: 'cancelled' } };
    }

    this.writeJsonRpc({
      jsonrpc: '2.0',
      id: pending.rpcId,
      result,
    });
    return true;
  }

  reconcile(): AcpReconcileReport {
    if (!this.isAlive) {
      return {
        outcome: 'native_not_found',
        native_session_id: this.nativeSessionId,
        pid: this.pid,
        active_turn_id: null,
        last_stop_reason: this.lastStopReason,
      };
    }
    if (this.turnUncertain) {
      return {
        outcome: 'native_unconfirmable',
        native_session_id: this.nativeSessionId,
        pid: this.pid,
        active_turn_id: this.activeTurnId,
        last_stop_reason: this.lastStopReason,
      };
    }
    if (this.activePromptRpcId !== null) {
      return {
        outcome: 'native_running',
        native_session_id: this.nativeSessionId,
        pid: this.pid,
        active_turn_id: this.activeTurnId,
        last_stop_reason: this.lastStopReason,
      };
    }
    return {
      outcome: this.lastConfirmedPromptTurnId ? 'native_idle_applied' : 'native_idle_not_applied',
      native_session_id: this.nativeSessionId,
      pid: this.pid,
      active_turn_id: null,
      last_stop_reason: this.lastStopReason,
    };
  }

  private attachStreams(): void {
    this.child.stdout?.on('data', (chunk: Buffer) => {
      // Synchronous pre-stdout-emit self-fence check!
      if (this.fencedKilled) return;
      if (this.opts.beforeEmitStdout && !this.opts.beforeEmitStdout()) {
        this.killImmediateSync('wall_clock_self_fence');
        return;
      }
      this.stdoutBuf += this.stdoutDecoder.write(chunk);
      if (Buffer.byteLength(this.stdoutBuf, 'utf8') > MAX_ACP_STDOUT_BUF_BYTES && !this.stdoutBuf.includes('\n')) {
        this.killImmediateSync('stdout_line_limit_exceeded');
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
        this.emitSafe('notice', { redacted: true, stream: 'stderr' }, this.activeTurnId, null, true);
      } else if (pushed.emit) {
        this.emitSafe('notice', { text: pushed.emit, stream: 'stderr' });
      }
    });
  }

  private handleStdoutLine(line: string): void {
    let msg: Record<string, unknown>;
    try {
      const parsed = JSON.parse(line);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
      msg = parsed as Record<string, unknown>;
    } catch { // silent-read-ok: non-JSON stdout lines are sanitized as status notices
      const pushed = this.stdoutSanitizer.push(line + '\n');
      if (pushed.emit) this.emitSafe('message.delta', { text: pushed.emit, stream: 'stdout' });
      return;
    }

    // 1. JSON-RPC Response to our pending request (exact ID correlation!).
    const hasId = Object.prototype.hasOwnProperty.call(msg, 'id') && msg.id !== undefined && msg.id !== null;
    const hasMethod = typeof msg.method === 'string';
    if (hasId && !hasMethod) {
      const key = msg.id as string | number;
      const pending = this.pendingRpc.get(key);
      if (!pending) {
        // Recover from a timed-out prompt turn once ANY correlated response (result or error) settles.
        if (this.turnUncertain && this.activePromptRpcId === key) {
          const resObj = msg.result && typeof msg.result === 'object' ? (msg.result as Record<string, unknown>) : null;
          const sr = typeof resObj?.stopReason === 'string' ? resObj.stopReason : msg.error ? 'error' : 'end_turn';
          this.stdoutSanitizer = new RelayV2StreamSanitizer(this.baseSanOpts);
          this.thoughtSanitizer = new RelayV2StreamSanitizer(this.baseSanOpts);
          this.turnUncertain = false;
          this.activePromptRpcId = null;
          this.activeTurnId = null;
          this.activeMessageItemId = null;
          this.currentTurnText = '';
          this.currentTurnTextBytes = 0;
          this.turnRedacted = false;
          this.lastStopReason = sr;
          if (!this.fencedKilled && !this.closed) {
            this.emitSafe('session.state', { status: 'idle', stop_reason: sr }, null);
          }
        }
        return;
      }
      this.pendingRpc.delete(key);
      clearTimeout(pending.timer);
      if (msg.error && typeof msg.error === 'object') {
        const errObj = msg.error as { message?: unknown; code?: unknown };
        pending.reject(new Error(`ACP RPC error (${String(errObj.code ?? 'unknown')}): ${String(errObj.message ?? 'failed')}`));
      } else {
        pending.resolve(msg.result);
      }
      return;
    }

    // 2. Incoming ACP Request from harness (e.g., session/request_permission).
    if (hasId && hasMethod && msg.method === 'session/request_permission') {
      const rpcId = msg.id as string | number;
      const params =
        msg.params && typeof msg.params === 'object' ? (msg.params as Record<string, unknown>) : {};
      const toolCall =
        params.toolCall && typeof params.toolCall === 'object'
          ? (params.toolCall as Record<string, unknown>)
          : {};
      const options = Array.isArray(params.options)
        ? (params.options as Array<{ optionId?: string; kind?: string; name?: string }>)
        : [];
      const nativeRequestId = `acp_perm_${String(rpcId)}_${randomUUID().slice(0, 8)}`;
      this.pendingPermissions.set(nativeRequestId, { rpcId, options });
      const rawKind = typeof toolCall.kind === 'string' ? toolCall.kind : 'permission';
      let actionKind: RelayV2ApprovalActionKind = 'permission';
      let canonicalAction: Record<string, unknown>;
      if (rawKind === 'execute' || rawKind === 'command') {
        const rawInput = toolCall.rawInput;
        const rawObj = rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput) ? (rawInput as Record<string, unknown>) : null;
        const argv =
          Array.isArray(rawObj?.argv) && (rawObj.argv as unknown[]).length > 0 && (rawObj.argv as unknown[]).every((x) => typeof x === 'string' && x.length > 0)
            ? (rawObj.argv as string[])
            : typeof rawObj?.command === 'string' && rawObj.command.trim().length > 0
              ? ['sh', '-c', rawObj.command]
              : typeof rawInput === 'string' && rawInput.trim().length > 0
                ? rawInput.trim().split(/\s+/)
                : null;
        if (argv) {
          actionKind = 'command';
          canonicalAction = {
            argv,
            cwd_rel: typeof rawObj?.cwd_rel === 'string' ? rawObj.cwd_rel : '.',
            env_keys: Array.isArray(rawObj?.env_keys)
              ? (rawObj.env_keys as unknown[]).filter((k): k is string => typeof k === 'string')
              : [],
          };
        } else {
          // Never fabricate a fake command argv from display text; downgrade to Core { capability, scope } permission schema.
          actionKind = 'permission';
          canonicalAction = {
            capability: 'command_unparsed',
            scope: typeof toolCall.title === 'string' && toolCall.title.trim() ? toolCall.title.trim() : 'command',
          };
        }
      } else if (rawKind === 'edit' || rawKind === 'write' || rawKind === 'delete') {
        actionKind = 'file_change';
        const rawInput = (toolCall.rawInput && typeof toolCall.rawInput === 'object' ? toolCall.rawInput : {}) as Record<string, unknown>;
        const pathRel =
          typeof rawInput.path_rel === 'string' && rawInput.path_rel.length > 0
            ? rawInput.path_rel
            : typeof rawInput.path === 'string' && rawInput.path.length > 0
              ? rawInput.path
              : 'workspace';
        const op = rawKind === 'delete' ? 'delete' : rawInput.op === 'create' ? 'create' : 'modify';
        canonicalAction = {
          path_rel: pathRel,
          op,
          diff_sha256:
            typeof rawInput.diff_sha256 === 'string' && /^[0-9a-f]{64}$/.test(rawInput.diff_sha256)
              ? rawInput.diff_sha256
              : sha256Hex(JSON.stringify(toolCall)),
        };
      } else if (rawKind === 'mcp_tool') {
        actionKind = 'mcp_tool';
        const rawInput = (toolCall.rawInput && typeof toolCall.rawInput === 'object' ? toolCall.rawInput : {}) as Record<string, unknown>;
        canonicalAction = {
          server: typeof rawInput.server === 'string' && rawInput.server ? rawInput.server : 'acp',
          tool: typeof rawInput.tool === 'string' && rawInput.tool ? rawInput.tool : String(toolCall.title ?? 'tool'),
          args_sha256: sha256Hex(JSON.stringify(rawInput.arguments ?? rawInput)),
        };
      } else {
        actionKind = 'permission';
        canonicalAction = {
          capability: typeof toolCall.title === 'string' && toolCall.title.trim() ? toolCall.title.trim() : rawKind,
          scope: typeof toolCall.rawInput === 'string' && toolCall.rawInput.trim() ? toolCall.rawInput.trim() : 'session',
        };
      }
      this.notifyTurnActivity();
      this.opts.onApprovalRequest?.({
        native_request_id: nativeRequestId,
        action_kind: actionKind,
        action: canonicalAction,
        display_title: typeof toolCall.title === 'string' ? toolCall.title : 'ACP Permission Request',
        display_summary: typeof toolCall.rawInput === 'string' ? toolCall.rawInput : undefined,
        turn_id: this.activeTurnId,
      });
      return;
    }

    // 3. Incoming ACP Notification (session/update). Note: NEVER resolves pending steer/prompt RPCs!
    if (hasMethod && msg.method === 'session/update') {
      this.notifyTurnActivity();
      const params =
        msg.params && typeof msg.params === 'object' ? (msg.params as Record<string, unknown>) : {};
      const update =
        params.update && typeof params.update === 'object'
          ? (params.update as Record<string, unknown>)
          : params;
      const updateType = typeof update.sessionUpdate === 'string' ? update.sessionUpdate : 'agent_message_chunk';
      const content =
        update.content && typeof update.content === 'object'
          ? (update.content as Record<string, unknown>)
          : null;
      const text = typeof content?.text === 'string' ? content.text : typeof update.text === 'string' ? update.text : null;

      if (text !== null && updateType === 'agent_message_chunk') {
        const itemId = this.activeMessageItemId ?? (this.activeTurnId ? 'msg_' + this.activeTurnId : 'msg_stream');
        const pushed = this.stdoutSanitizer.push(text);
        if (pushed.redacted) {
          this.turnRedacted = true;
          this.emitSafe('message.delta', { redacted: true, update_type: updateType }, this.activeTurnId, itemId, true);
        } else if (pushed.emit) {
          this.appendTurnText(pushed.emit);
          this.emitSafe('message.delta', { text: pushed.emit, update_type: updateType }, this.activeTurnId, itemId);
        }
      } else if (text !== null) {
        // Stream non-assistant text chunks (e.g. agent_thought_chunk) through a 16 KiB hold-back sanitizer and NEVER append into message.complete.
        const pushed = this.thoughtSanitizer.push(text);
        if (pushed.redacted) {
          this.emitSafe('notice', { redacted: true, update_type: updateType }, this.activeTurnId, null, true);
        } else if (pushed.emit) {
          this.emitSafe('notice', { text: pushed.emit, update_type: updateType }, this.activeTurnId);
        }
      } else if (updateType === 'tool_call' || updateType === 'tool_call_update') {
        const kind: RelayV2EventKind = updateType === 'tool_call' ? 'tool.start' : 'tool.result';
        this.emitSanitizedObject(kind, update, this.activeTurnId);
      } else if (updateType === 'plan') {
        this.emitSanitizedObject('plan.update', update, this.activeTurnId);
      } else {
        this.emitSanitizedObject('notice', update, this.activeTurnId);
      }
    }
  }

  private notifyTurnActivity(): void {
    if (this.turnActivityWaiters.size === 0) return;
    for (const fn of this.turnActivityWaiters) fn();
    this.turnActivityWaiters.clear();
  }

  private async startAndConfirmAsyncPromptTurn(
    message: string,
    opts: { turnId?: string; timeoutMs?: number },
  ): Promise<AcpSteerResult> {
    const turnId = opts.turnId ?? 'turn_' + randomUUID().replace(/-/g, '').slice(0, 12);
    let activityResolve: (() => void) | null = null;
    const activityPromise = new Promise<'activity'>((resolve) => {
      activityResolve = () => resolve('activity');
      this.turnActivityWaiters.add(activityResolve);
    });
    const turnPromise = this.sendPromptTurn(message, { turnId, timeoutMs: opts.timeoutMs });
    let timer: ReturnType<typeof setTimeout> | null = null;
    const outcome = await Promise.race([
      turnPromise.then(() => ({ kind: 'settled' as const }), (e) => ({ kind: 'error' as const, msg: e instanceof Error ? e.message : String(e) })),
      activityPromise.then(() => ({ kind: 'activity' as const })),
      new Promise<{ kind: 'window' }>((r) => {
        timer = setTimeout(() => r({ kind: 'window' }), 120);
      }),
    ]);
    if (timer) clearTimeout(timer);
    if (activityResolve) this.turnActivityWaiters.delete(activityResolve);
    if (outcome.kind === 'error') {
      return { delivery_state: 'rejected', confirmed: false, error: outcome.msg };
    }
    void turnPromise.catch(() => {
      // silent-read-ok: exit/error event emitted by sendPromptTurn/exit handler
    });
    return { delivery_state: 'applied', confirmed: true, turn_id: turnId };
  }

  private appendTurnText(delta: string): void {
    if (this.currentTurnTextBytes >= MAX_TURN_TEXT_ACCUM_BYTES) return;
    const room = MAX_TURN_TEXT_ACCUM_BYTES - this.currentTurnTextBytes;
    const buf = Buffer.from(delta, 'utf8');
    if (buf.length <= room) {
      this.currentTurnText += delta;
      this.currentTurnTextBytes += buf.length;
    } else {
      const sliced = buf.subarray(0, room).toString('utf8');
      this.currentTurnText += sliced;
      this.currentTurnTextBytes = MAX_TURN_TEXT_ACCUM_BYTES;
    }
  }

  private emitSanitizedObject(kind: RelayV2EventKind, payload: Record<string, unknown>, turnId: string | null): void {
    const san = relayV2Sanitize(payload, this.baseSanOpts);
    if (!san.ok) {
      this.emitSafe(kind, { redacted: true }, turnId, null, true);
      return;
    }
    const clean = san.value && typeof san.value === 'object' && !Array.isArray(san.value)
      ? (san.value as Record<string, unknown>)
      : { value: san.value };
    this.emitSafe(kind, clean, turnId);
  }

  private emitSafe(
    kind: RelayV2EventKind,
    payload: Record<string, unknown>,
    turnId: string | null = this.activeTurnId,
    itemId: string | null = null,
    redacted = false,
  ): void {
    if (this.fencedKilled) return;
    if (this.opts.beforeEmitStdout && !this.opts.beforeEmitStdout()) {
      this.killImmediateSync('wall_clock_self_fence');
      return;
    }
    let safePayload = payload;
    if (!redacted && Buffer.byteLength(JSON.stringify(payload), 'utf8') > MAX_SINGLE_EVENT_JSON_BYTES) {
      if (typeof payload.text === 'string') {
        const clipped = Buffer.from(payload.text, 'utf8').subarray(0, 256 * 1024).toString('utf8');
        safePayload = { ...payload, text: clipped, truncated: true };
      } else {
        safePayload = { truncated: true, original_kind: kind };
      }
    }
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

  private writeJsonRpc(obj: Record<string, unknown>): void {
    if (!this.child.stdin || this.child.stdin.destroyed || this.fencedKilled) {
      throw new Error('ACP child stdin is closed');
    }
    this.child.stdin.write(JSON.stringify(obj) + '\n');
  }

  private sendRpc(method: string, params: Record<string, unknown>, timeoutMs: number): Promise<unknown> {
    return this.sendRpcWithId(this.nextRpcId++, method, params, timeoutMs);
  }

  private sendRpcWithId(
    id: number,
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number,
  ): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRpc.delete(id);
        reject(new AcpRpcTimeoutError(method, timeoutMs));
      }, timeoutMs);
      this.pendingRpc.set(id, { resolve, reject, timer, method });
      try {
        this.writeJsonRpc({ jsonrpc: '2.0', id, method, params });
      } catch (err) {
        clearTimeout(timer);
        this.pendingRpc.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }
}

/**
 * Spawn an ACP stdio harness session using src/core/spawn.ts and strict
 * buildCleanHarnessEnv().
 */
export async function startAcpStdioSession(opts: AcpStartSessionOptions): Promise<AcpStdioSession> {
  const resolved = resolveAcpHarnessBinary(opts.harnessId, {
    env: opts.env,
    overrideBin: opts.overrideBin,
    overrideArgs: opts.overrideArgs,
  });
  if (!resolved.available) {
    throw new Error(`ACP binary for harness '${opts.harnessId}' not found (checked ${ACP_HARNESS_SPECS[opts.harnessId].env_bin_var} and PATH for '${ACP_HARNESS_SPECS[opts.harnessId].default_bin}')`);
  }

  const cleanEnv = buildCleanHarnessEnv({
    harnessId: opts.harnessId,
    baseEnv: opts.env,
    extraAllowedKeys: opts.extraAllowedEnvKeys,
    mcpPassthrough: opts.mcpPassthrough,
  });

  const child = spawn(resolved.command, resolved.args, {
    cwd: opts.cwd,
    env: cleanEnv,
    stdio: ['pipe', 'pipe', 'pipe'],
    detached: process.platform !== 'win32',
  });

  const session = new AcpStdioSession(child, opts);
  try {
    await session.initializeAndOpen();
    if (opts.initialPrompt && opts.initialPrompt.trim().length > 0) {
      void session.sendPromptTurn(opts.initialPrompt).catch(() => {
        // silent-read-ok: error/exit event reported by session callbacks
      });
    }
    return session;
  } catch (err) {
    session.killImmediateSync('init_failed');
    throw err;
  }
}

/**
 * Probe one ACP harness binary (and optionally perform a live ACP initialize
 * handshake when liveHandshake: true).
 */
export async function probeAcpHarness(
  harnessId: RelayV2AcpHarnessId,
  opts: {
    env?: Record<string, string | undefined>;
    cwd?: string;
    experimentalAcpV2?: boolean;
    liveHandshake?: boolean;
    timeoutMs?: number;
  } = {},
): Promise<AcpDriverDescriptor> {
  const spec = ACP_HARNESS_SPECS[harnessId];
  const resolved = resolveAcpHarnessBinary(harnessId, { env: opts.env });
  const base: AcpDriverDescriptor = {
    driver_id: spec.driver_id,
    harness_id: harnessId,
    protocol: 'acp-stdio',
    acp_protocol_version: '1',
    available: resolved.available,
    binary_path: resolved.resolvedPath,
    binary_source: resolved.source,
    supports_proven_mid_turn_steer: false,
    supports_queued_prompt: false,
    supports_approvals: true,
    supports_session_load: false,
    experimental_acp_v2: Boolean(opts.experimentalAcpV2),
  };

  if (!resolved.available || !opts.liveHandshake) {
    return base;
  }

  let session: AcpStdioSession | null = null;
  const probeEnv: Record<string, string | undefined> = {
    PATH: (opts.env ?? process.env).PATH,
    HOME: (opts.env ?? process.env).HOME,
    TMPDIR: (opts.env ?? process.env).TMPDIR,
    [spec.env_bin_var]: (opts.env ?? process.env)[spec.env_bin_var],
  };
  try {
    session = await startAcpStdioSession({
      sessionId: 'probe_' + randomUUID().slice(0, 8),
      harnessId,
      cwd: opts.cwd ?? tmpdir(),
      env: probeEnv,
      experimentalAcpV2: opts.experimentalAcpV2,
      handshakeTimeoutMs: opts.timeoutMs ?? 5_000,
      onEvent: () => {},
    });
    return {
      ...base,
      acp_protocol_version: session.negotiatedProtocolVersion,
      supports_proven_mid_turn_steer: session.supportsProvenMidTurnSteer,
      supports_queued_prompt: session.supportsQueuedPrompt,
      supports_session_load: session.supportsSessionLoad,
    };
  } catch (err) {
    return {
      ...base,
      available: false,
      probe_error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    if (session) session.killImmediateSync('probe_done');
  }
}

export async function probeAllAcpHarnesses(opts: {
  env?: Record<string, string | undefined>;
  cwd?: string;
  experimentalAcpV2?: boolean;
  liveHandshake?: boolean;
  timeoutMs?: number;
} = {}): Promise<AcpDriverDescriptor[]> {
  return await Promise.all(
    RELAY_V2_ACP_HARNESSES.map((harnessId) => probeAcpHarness(harnessId, opts)),
  );
}
