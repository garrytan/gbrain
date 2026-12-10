/**
 * Flag-gated native Codex App-Server driver (`codex app-server --listen stdio://`
 * or verified local `unix://`) for GBrain Agent Relay v2 (Sections 1.1, 5.1, 5.3,
 * 7.2, 9.2 PR 4).
 *
 * Security & correctness invariants:
 * - Opt-in only via `enabled: true` (`--enable-codex-app-server`).
 * - Transport strictly `stdio://` or verified mode-0600 local `unix://` (<=96B);
 *   refuses `ws://`, `wss://`, and removed `codex mcp-server`.
 * - Verifies `codex app-server generate-json-schema` SHA-256 hash against pinned
 *   hash(es) at probe & startup (`relay_driver_version_incompatible` on mismatch).
 * - Advertises `supports_proven_mid_turn_steer: true` via `turn/steer(expectedTurnId)`:
 *   strict `steer_now` returns `turn_already_ended` without starting a new turn;
 *   `auto` falls back to `turn/start` and reports `started_new_turn`.
 * - Deterministic `native_request_id` reconnect approval dedupe & `approval_conflict`
 *   refusal, strictly once-only `canonical_action_sha256` resolution, and
 *   `can_enforce_approvals: false` until OS-isolated runtime proof passes.
 * - Clean `buildCleanHarnessEnv()`, `src/core/spawn.ts`, 16 KiB hold-back
 *   `RelayV2StreamSanitizer`, synchronous pre-stdout self-fencing, clean teardown.
 *
 * Strictly engine-free; zero imports from src/relay/** or external npm deps.
 */
import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { connect as netConnect, type Socket as NetSocket } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { spawn, spawnSync, type ChildProcess } from '../../core/spawn.ts';
import { safeHexEqual } from '../../core/timing-safe.ts';
import { VERSION } from '../../version.ts';
import { canonicalizeJcs, computeCanonicalApprovalEnvelope } from '../approvals.ts';
import { relayDriverVersionIncompatibleError, relaySteerModeError } from '../errors.ts';
import { relayV2Sanitize, RelayV2StreamSanitizer, type RelayV2SanitizeOpts } from '../sanitize.ts';
import { sha256Hex } from '../store-rows.ts';
import type { RelayV2ApprovalActionKind, RelayV2ApprovalDecision, RelayV2EventKind } from '../types.ts';
import { RELAY_V2_MAX_UDS_PATH_BYTES, assertPrivateWorkerSocket, ensureVerifiedUdsDir } from '../worker-uds.ts';
import { buildCleanHarnessEnv } from './acp-stdio.ts';
import {
  RELAY_V2_MAX_DRIVER_STDOUT_BUF_BYTES,
  RELAY_V2_MAX_TURN_TEXT_ACCUM_BYTES,
  appendCappedUtf8Text,
  bindStdioCloseDrain,
  clampEventPayload,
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

export const CODEX_APP_SERVER_BIN_ENV_VAR = 'GBRAIN_RELAY_V2_CODEX_APP_SERVER_BIN' as const;
export const CODEX_APP_SERVER_SCHEMA_HASH_ENV_VAR = 'GBRAIN_RELAY_V2_CODEX_SCHEMA_HASH' as const;
export const CODEX_APP_SERVER_DRIVER_ID = 'codex-app-server' as const;

const REQUIRED_CODEX_SCHEMA_METHODS = ['thread/start', 'turn/start', 'turn/steer', 'turn/interrupt'] as const;
const SAFE_REQ_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;

export function resolveCodexAppServerBinary(opts: {
  env?: Record<string, string | undefined>;
  overrideBin?: string;
  overrideArgs?: readonly string[];
} = {}): LocatedBinary {
  return locateExecutableBinary({
    defaultBin: 'codex',
    defaultArgs: [],
    envBinVar: CODEX_APP_SERVER_BIN_ENV_VAR,
    env: opts.env,
    overrideBin: opts.overrideBin,
    overrideArgs: opts.overrideArgs,
  });
}

export function resolvePinnedCodexSchemaHashes(opts: {
  pinnedSchemaHashes?: readonly string[];
  env?: Record<string, string | undefined>;
} = {}): string[] {
  const out: string[] = [];
  for (const h of opts.pinnedSchemaHashes ?? []) {
    const trimmed = h.trim().toLowerCase();
    if (/^[0-9a-f]{64}$/.test(trimmed)) out.push(trimmed);
  }
  const envRaw = (opts.env ?? process.env)[CODEX_APP_SERVER_SCHEMA_HASH_ENV_VAR];
  if (typeof envRaw === 'string' && envRaw.trim().length > 0) {
    for (const part of envRaw.split(',')) {
      const trimmed = part.trim().toLowerCase();
      if (/^[0-9a-f]{64}$/.test(trimmed)) out.push(trimmed);
    }
  }
  return [...new Set(out)];
}

export function validateCodexListenTransport(
  listenUrl: string = 'stdio://',
): { kind: 'stdio'; listenArg: 'stdio://' } | { kind: 'unix'; listenArg: string; socketPath: string } {
  const trimmed = listenUrl.trim();
  if (trimmed === 'stdio://') return { kind: 'stdio', listenArg: 'stdio://' };
  if (trimmed.startsWith('unix://')) {
    const rawPath = trimmed.slice('unix://'.length);
    if (!rawPath || !isAbsolute(rawPath)) {
      throw new Error(`Codex app-server unix:// transport requires an absolute socket path: ${trimmed}`);
    }
    const socketPath = resolve(rawPath);
    if (Buffer.byteLength(socketPath, 'utf8') > RELAY_V2_MAX_UDS_PATH_BYTES) {
      throw new Error(`Codex app-server unix:// socket path exceeds ${RELAY_V2_MAX_UDS_PATH_BYTES} bytes`);
    }
    ensureVerifiedUdsDir(dirname(socketPath), 'codex app-server unix socket directory');
    return { kind: 'unix', listenArg: `unix://${socketPath}`, socketPath };
  }
  throw new Error(`Refusing unsupported Codex app-server transport '${trimmed}'; only stdio:// and local unix:// are permitted`);
}

function collectFilesSorted(rootDir: string, curDir = rootDir): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(curDir, { withFileTypes: true })) {
    const full = join(curDir, entry.name);
    if (entry.isDirectory()) out.push(...collectFilesSorted(rootDir, full));
    else if (entry.isFile()) out.push(full);
  }
  return out.sort((a, b) => relative(rootDir, a).localeCompare(relative(rootDir, b)));
}

export interface CodexSchemaProbeResult {
  ok: boolean;
  schemaHash: string | null;
  error?: string;
  detail?: string;
}

export function probeCodexAppServerSchema(opts: {
  binary: LocatedBinary;
  env?: Record<string, string | undefined>;
  pinnedSchemaHashes?: readonly string[];
  timeoutMs?: number;
}): CodexSchemaProbeResult {
  if (!opts.binary.available) return { ok: false, schemaHash: null, error: 'binary_missing' };
  const tmpDir = mkdtempSync(join(tmpdir(), 'gbrain-codex-schema-'));
  try {
    if (process.platform !== 'win32') chmodSync(tmpDir, 0o700);
    const cleanEnv = buildCleanHarnessEnv({ harnessId: 'codex', baseEnv: opts.env });
    const res = spawnSync(
      opts.binary.command,
      [...opts.binary.args, 'app-server', 'generate-json-schema', '--out', tmpDir],
      { cwd: tmpDir, env: cleanEnv, encoding: 'utf8', timeout: Math.max(1_000, opts.timeoutMs ?? 10_000), maxBuffer: 8 * 1024 * 1024 },
    );
    if (res.error || res.status !== 0) {
      return {
        ok: false,
        schemaHash: null,
        error: 'schema_generation_failed',
        detail: res.error?.message ?? (typeof res.stderr === 'string' ? res.stderr.trim().slice(0, 200) : `exit_${res.status}`),
      };
    }

    const files = collectFilesSorted(tmpDir);
    const hash = createHash('sha256');
    const corpusParts: string[] = [];
    if (files.length > 0) {
      for (const f of files) {
        const rel = relative(tmpDir, f).replace(/\\/g, '/');
        const text = readFileSync(f, 'utf8').replace(/\r\n/g, '\n');
        hash.update(rel + '\0' + text + '\0', 'utf8');
        corpusParts.push(text);
      }
    } else {
      const stdout = typeof res.stdout === 'string' ? res.stdout.replace(/\r\n/g, '\n').trim() : '';
      if (!stdout) return { ok: false, schemaHash: null, error: 'schema_empty' };
      hash.update(stdout, 'utf8');
      corpusParts.push(stdout);
    }

    const schemaHash = hash.digest('hex');
    const corpus = corpusParts.join('\n');
    for (const reqMethod of REQUIRED_CODEX_SCHEMA_METHODS) {
      if (!corpus.includes(reqMethod)) {
        return { ok: false, schemaHash, error: 'schema_missing_required_methods', detail: `Generated schema missing '${reqMethod}'` };
      }
    }
    const pinned = resolvePinnedCodexSchemaHashes({ pinnedSchemaHashes: opts.pinnedSchemaHashes, env: opts.env });
    if (pinned.length > 0 && !pinned.some((p) => safeHexEqual(p, schemaHash))) {
      return { ok: false, schemaHash, error: 'schema_hash_mismatch', detail: `Expected pinned schema hash, got ${schemaHash}` };
    }
    return { ok: true, schemaHash };
  } finally {
    try { rmSync(tmpDir, { recursive: true, force: true }); } catch { // silent-read-ok: best-effort cleanup
    }
  }
}

class CodexRpcError extends Error {
  readonly code: number | string;
  readonly data?: Record<string, unknown>;
  constructor(code: number | string, message: string, data?: Record<string, unknown>) {
    super(`Codex app-server RPC error (${String(code)}): ${message}`);
    this.name = 'CodexRpcError';
    this.code = code;
    this.data = data;
  }
}

class CodexRpcTimeoutError extends Error {
  constructor(method: string, timeoutMs: number) {
    super(`Codex app-server RPC timeout after ${timeoutMs}ms waiting for ${method}`);
    this.name = 'CodexRpcTimeoutError';
  }
}

function isTurnAlreadyEndedRpcError(err: unknown): boolean {
  if (!(err instanceof CodexRpcError)) return false;
  const reason = typeof err.data?.reason === 'string' ? err.data.reason.toLowerCase() : '';
  const errCode = typeof err.data?.code === 'string' ? err.data.code.toLowerCase() : '';
  const msg = err.message.toLowerCase();
  const endedTags = ['turn_already_ended', 'expected_turn_id_mismatch', 'no_active_turn'];
  if (endedTags.includes(reason) || endedTags.includes(errCode)) return true;
  return (
    msg.includes('turn_already_ended') ||
    msg.includes('turn already ended') ||
    msg.includes('expectedturnid') ||
    msg.includes('expected_turn_id') ||
    msg.includes('no active turn')
  );
}

interface PendingRpcCall {
  resolve: (result: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  method: string;
}

interface TrackedCodexApproval {
  nativeRequestId: string;
  method: string;
  actionKind: RelayV2ApprovalActionKind;
  canonicalActionSha256: string;
  rpcIds: Set<string | number>;
  resolved: boolean;
  dedupeCount: number;
}

interface ActiveTurnCompletionWaiter {
  turnId: string;
  resolve: (res: { stopReason: string; turnId: string }) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export interface CodexAppServerStartOptions {
  sessionId: string;
  cwd: string;
  enabled: boolean;
  targetId?: string;
  workspaceHandle?: string;
  leaseEpoch?: number;
  workerIncarnationId?: string;
  initialPrompt?: string;
  nativeSessionIdToLoad?: string;
  approvalPolicy?: string;
  listenUrl?: string;
  pinnedSchemaHashes?: readonly string[];
  env?: Record<string, string | undefined>;
  overrideBin?: string;
  overrideArgs?: readonly string[];
  extraAllowedEnvKeys?: readonly string[];
  mcpPassthrough?: { sessionId: string; sessionToken: string; mcpUrl: string };
  sanitizeOpts?: RelayV2SanitizeOpts;
  handshakeTimeoutMs?: number;
  beforeEmitStdout?: () => boolean;
  onEvent: (event: RelayV2DriverEmittedEvent) => void;
  onApprovalRequest?: (req: RelayV2DriverApprovalEvent) => void;
  onApprovalConflict?: (info: { native_request_id: string; reason: string }) => void;
  onExit?: (info: { code: number | null; signal: NodeJS.Signals | null; fenced: boolean }) => void;
}

function normalizeRelPath(rawPath: string, workspaceRoot: string): string {
  const trimmed = rawPath.trim();
  if (!trimmed) return '.';
  if (!isAbsolute(trimmed)) return trimmed.replace(/\\/g, '/');
  return (relative(resolve(workspaceRoot), resolve(trimmed)) || '.').replace(/\\/g, '/');
}

function mapCodexApprovalRequest(
  method: string,
  params: Record<string, unknown>,
  workspaceRoot: string,
  sanitizeOpts: RelayV2SanitizeOpts,
): {
  actionKind: RelayV2ApprovalActionKind;
  action: Record<string, unknown>;
  displayTitle: string;
  displaySummary: string;
  formSchema?: Record<string, unknown>;
  urlTarget?: string;
} {
  if (method === 'item/commandExecution/requestApproval') {
    const argv =
      Array.isArray(params.argv) && params.argv.length > 0 && params.argv.every((x) => typeof x === 'string' && x.length > 0)
        ? (params.argv as string[])
        : Array.isArray(params.command) && params.command.length > 0 && params.command.every((x) => typeof x === 'string' && x.length > 0)
          ? (params.command as string[])
          : typeof params.command === 'string' && params.command.trim().length > 0
            ? ['sh', '-c', params.command]
            : null;
    if (argv) {
      const cwdRel = normalizeRelPath(typeof params.cwd === 'string' ? params.cwd : '.', workspaceRoot);
      const envKeys = Array.isArray(params.env_keys) ? params.env_keys.filter((k): k is string => typeof k === 'string') : [];
      return {
        actionKind: 'command',
        action: { argv, cwd_rel: cwdRel, env_keys: envKeys },
        displayTitle: `Run command: ${argv[0]}`,
        displaySummary: `Execute ${argv.join(' ').slice(0, 200)} in ${cwdRel}`,
      };
    }
    return {
      actionKind: 'permission',
      action: { capability: 'command_execution', scope: sha256Hex(canonicalizeJcs(params)) },
      displayTitle: 'Run command execution',
      displaySummary: 'Codex command execution approval',
    };
  }

  if (method === 'item/fileChange/requestApproval') {
    const rawPath = typeof params.path_rel === 'string' ? params.path_rel : typeof params.path === 'string' ? params.path : typeof params.filePath === 'string' ? params.filePath : 'workspace';
    const pathRel = normalizeRelPath(rawPath, workspaceRoot);
    const rawOp = typeof params.op === 'string' ? params.op : 'modify';
    const op = ['create', 'modify', 'delete', 'chmod'].includes(rawOp) ? rawOp : 'modify';
    const diffSha =
      typeof params.diff_sha256 === 'string' && /^[0-9a-f]{64}$/.test(params.diff_sha256)
        ? params.diff_sha256
        : sha256Hex(canonicalizeJcs({ path_rel: pathRel, op, diff: params.diff ?? params.changes ?? params }));
    return {
      actionKind: 'file_change',
      action: { path_rel: pathRel, op, diff_sha256: diffSha },
      displayTitle: `${op} file: ${pathRel}`,
      displaySummary: `Codex file ${op} on ${pathRel} (sha256:${diffSha.slice(0, 12)})`,
    };
  }

  if (method === 'mcpServer/elicitation/request') {
    const mode = params.mode === 'url' || typeof params.url === 'string' || typeof params.url_https === 'string' ? 'url' : 'form';
    if (mode === 'url') {
      const urlHttps = typeof params.url_https === 'string' && params.url_https.trim() ? params.url_https.trim() : typeof params.url === 'string' ? params.url.trim() : '';
      let domain = typeof params.registrable_domain === 'string' ? params.registrable_domain.trim() : '';
      if (!domain && urlHttps) {
        try { domain = new URL(urlHttps).hostname.toLowerCase(); } catch { // silent-read-ok: invalid URL fails validation
        }
      }
      return {
        actionKind: 'elicitation_url',
        action: { url_https: urlHttps, registrable_domain: domain },
        displayTitle: `MCP elicitation URL: ${domain || 'external'}`,
        displaySummary: typeof params.message === 'string' ? params.message.slice(0, 240) : `Open ${domain}`,
        urlTarget: urlHttps,
      };
    }
    const rawSchema =
      params.requestedSchema && typeof params.requestedSchema === 'object' && !Array.isArray(params.requestedSchema)
        ? (params.requestedSchema as Record<string, unknown>)
        : params.form_schema && typeof params.form_schema === 'object' && !Array.isArray(params.form_schema)
          ? (params.form_schema as Record<string, unknown>)
          : { type: 'object', properties: {} };
    const sanSchema = relayV2Sanitize(rawSchema, sanitizeOpts);
    if (!sanSchema.ok) throw new Error('elicitation_form_schema_secret_blocked');
    const cleanSchema = sanSchema.value as Record<string, unknown>;
    const schemaSha = sha256Hex(canonicalizeJcs(cleanSchema));
    return {
      actionKind: 'elicitation_form',
      action: { schema_sha256: schemaSha },
      displayTitle: 'MCP elicitation form',
      displaySummary: typeof params.message === 'string' ? params.message.slice(0, 240) : `Form schema ${schemaSha.slice(0, 12)}`,
      formSchema: cleanSchema,
    };
  }

  const capability =
    typeof params.capability === 'string' && params.capability.trim()
      ? params.capability.trim()
      : typeof params.permission === 'string' && params.permission.trim()
        ? params.permission.trim()
        : method;
  const scope =
    typeof params.scope === 'string' && params.scope.trim()
      ? params.scope.trim()
      : `params_sha256:${sha256Hex(canonicalizeJcs(params))}`;
  return {
    actionKind: 'permission',
    action: { capability, scope },
    displayTitle: `Grant permission: ${capability}`,
    displaySummary: `Permission ${capability} on ${scope}`,
  };
}

export class CodexAppServerSession implements RelayV2ManagedSession {
  readonly sessionId: string;
  readonly harnessId = 'codex' as const;
  readonly driverId = CODEX_APP_SERVER_DRIVER_ID;
  readonly pid: number | null;
  readonly schemaHash: string;
  readonly negotiatedProtocolVersion = 'codex-app-server-v1';
  nativeSessionId: string | null = null;

  private readonly child: ChildProcess;
  private readonly opts: CodexAppServerStartOptions;
  private readonly targetId: string;
  private readonly workspaceHandle: string;
  private readonly leaseEpoch: number;
  private readonly workerIncarnationId: string;
  private readonly baseSanOpts: RelayV2SanitizeOpts;
  private stdoutSanitizer: RelayV2StreamSanitizer;
  private thoughtSanitizer: RelayV2StreamSanitizer;
  private readonly stderrSanitizer: RelayV2StreamSanitizer;
  private readonly rpcDecoder = new StringDecoder('utf8');
  private readonly stderrDecoder = new StringDecoder('utf8');
  private rpcBuf = '';
  private nextRpcId = 1;
  private readonly pendingRpc = new Map<string | number, PendingRpcCall>();
  private readonly approvals = new Map<string, TrackedCodexApproval>();
  private readonly queuedPrompts: string[] = [];
  private readonly completedTurnIds = new Set<string>();
  private activeTurnId: string | null = null;
  private activeMessageItemId: string | null = null;
  private activeTurnWaiter: ActiveTurnCompletionWaiter | null = null;
  private currentTurnAccum = { text: '', bytes: 0 };
  private turnRedacted = false;
  private lastStopReason: string | null = null;
  private unixSocket: NetSocket | null = null;
  private fencedKilled = false;
  private closed = false;
  private exited = false;
  private exitCode: number | null = null;
  private exitSignal: NodeJS.Signals | null = null;
  private readonly exitPromise: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;

  constructor(child: ChildProcess, schemaHash: string, opts: CodexAppServerStartOptions, unixSocket: NetSocket | null = null) {
    this.child = child;
    this.schemaHash = schemaHash;
    this.opts = opts;
    this.unixSocket = unixSocket;
    this.sessionId = opts.sessionId;
    this.pid = child.pid ?? null;
    this.targetId = opts.targetId ?? 'local-uds';
    this.workspaceHandle = opts.workspaceHandle ?? 'default';
    this.leaseEpoch = opts.leaseEpoch ?? 1;
    this.workerIncarnationId = opts.workerIncarnationId ?? 'winc_local';
    this.baseSanOpts = { ...(opts.sanitizeOpts ?? {}), allowedWorkspaceRoots: opts.sanitizeOpts?.allowedWorkspaceRoots ?? [opts.cwd] };
    this.stdoutSanitizer = new RelayV2StreamSanitizer(this.baseSanOpts);
    this.thoughtSanitizer = new RelayV2StreamSanitizer(this.baseSanOpts);
    this.stderrSanitizer = new RelayV2StreamSanitizer(this.baseSanOpts);
    this.child.stdin?.on('error', () => { /* broken pipe handled via RPC rejection */ });

    this.exitPromise = new Promise((resolveExit) => {
      let resolved = false;
      const done = (code: number | null, signal: NodeJS.Signals | null): void => {
        if (resolved) return;
        resolved = true;
        resolveExit({ code, signal });
      };
      this.child.once('error', (err) => {
        this.exited = true;
        this.closed = true;
        this.failAllPending(`Codex app-server spawn/process error: ${err.message}`);
        if (!this.fencedKilled) {
          this.emitSafe('error', { error_code: 'spawn_error' });
          this.emitSafe('session.state', { status: 'failed', error_code: 'spawn_error' });
        }
        this.opts.onExit?.({ code: null, signal: null, fenced: this.fencedKilled });
        done(null, null);
      });
      bindStdioCloseDrain(
        this.child,
        (code, signal) => {
          this.exited = true;
          this.closed = true;
          this.exitCode = code;
          this.exitSignal = signal;
          this.failAllPending(`Codex app-server exited (${code ?? signal ?? 'unknown'})`);
        },
        (code, signal) => {
          this.drainSanitizersOnClose();
          this.unixSocket?.destroy();
          this.unixSocket = null;
          if (!this.fencedKilled) this.emitSafe('session.state', { status: code === 0 ? 'completed' : 'failed', exit_code: code, signal });
          this.opts.onExit?.({ code, signal, fenced: this.fencedKilled });
          done(code, signal);
        },
        250,
      );
    });
    this.attachStreams();
  }

  get isAlive(): boolean { return !this.closed && !this.fencedKilled; }
  get isRunningTurn(): boolean { return this.activeTurnId !== null; }
  getActiveTurnId(): string | null { return this.activeTurnId; }

  getApprovalRecord(nativeRequestId: string): { canonical_action_sha256: string; resolved: boolean; dedupe_count: number; pending_rpc_count: number } | null {
    const entry = this.approvals.get(nativeRequestId);
    if (!entry) return null;
    return {
      canonical_action_sha256: entry.canonicalActionSha256,
      resolved: entry.resolved,
      dedupe_count: entry.dedupeCount,
      pending_rpc_count: entry.rpcIds.size,
    };
  }

  private failAllPending(reason: string): void {
    for (const [id, p] of this.pendingRpc) {
      clearTimeout(p.timer);
      p.reject(new Error(`${reason} while awaiting ${p.method}`));
      this.pendingRpc.delete(id);
    }
    if (this.activeTurnWaiter) {
      clearTimeout(this.activeTurnWaiter.timer);
      this.activeTurnWaiter.reject(new Error(reason));
      this.activeTurnWaiter = null;
    }
    this.activeTurnId = null;
    this.queuedPrompts.length = 0;
  }

  private drainSanitizersOnClose(): void {
    const rem = this.rpcDecoder.end();
    if (rem) this.rpcBuf += rem;
    if (this.rpcBuf.trim().length > 0 && !this.fencedKilled) this.handleRpcLine(this.rpcBuf.trim());
    this.rpcBuf = '';

    const remErr = this.stderrDecoder.end();
    if (remErr && !this.fencedKilled) {
      const p = this.stderrSanitizer.push(remErr);
      if (p.redacted) this.emitSafe('notice', { redacted: true, stream: 'stderr' }, this.activeTurnId, null, true);
      else if (p.emit) this.emitSafe('notice', { text: p.emit, stream: 'stderr' });
    }
    const tailOut = this.stdoutSanitizer.finish();
    if (tailOut.redacted && !this.fencedKilled) this.emitSafe('message.delta', { redacted: true, stream: 'stdout' }, this.activeTurnId, this.activeMessageItemId, true);
    else if (tailOut.emit && !this.fencedKilled) this.emitSafe('message.delta', { text: tailOut.emit, stream: 'stdout' });
    const tailThought = this.thoughtSanitizer.finish();
    if (tailThought.redacted && !this.fencedKilled) this.emitSafe('notice', { redacted: true, update_type: 'reasoning_delta' }, this.activeTurnId, null, true);
    else if (tailThought.emit && !this.fencedKilled) this.emitSafe('notice', { text: tailThought.emit, update_type: 'reasoning_delta' });
    const tailErr = this.stderrSanitizer.finish();
    if (tailErr.redacted && !this.fencedKilled) this.emitSafe('notice', { redacted: true, stream: 'stderr' }, this.activeTurnId, null, true);
    else if (tailErr.emit && !this.fencedKilled) this.emitSafe('notice', { text: tailErr.emit, stream: 'stderr' });
  }

  private attachStreams(): void {
    const rpcInput = this.unixSocket ?? this.child.stdout;
    rpcInput?.on('data', (chunk: Buffer) => {
      if (this.fencedKilled) return;
      if (this.opts.beforeEmitStdout && !this.opts.beforeEmitStdout()) { this.killImmediateSync('wall_clock_self_fence'); return; }
      this.rpcBuf += this.rpcDecoder.write(chunk);
      if (Buffer.byteLength(this.rpcBuf, 'utf8') > RELAY_V2_MAX_DRIVER_STDOUT_BUF_BYTES) {
        this.rpcBuf = '';
        this.emitSafe('error', { error_code: 'stdout_frame_overflow' });
        this.killImmediateSync('stdout_frame_overflow');
        return;
      }
      let nl = this.rpcBuf.indexOf('\n');
      while (nl !== -1) {
        if (this.fencedKilled) return;
        if (this.opts.beforeEmitStdout && !this.opts.beforeEmitStdout()) { this.killImmediateSync('wall_clock_self_fence'); return; }
        const line = this.rpcBuf.slice(0, nl).trim();
        this.rpcBuf = this.rpcBuf.slice(nl + 1);
        if (line.length > 0) this.handleRpcLine(line);
        nl = this.rpcBuf.indexOf('\n');
      }
    });

    this.child.stderr?.on('data', (chunk: Buffer) => {
      if (this.fencedKilled) return;
      if (this.opts.beforeEmitStdout && !this.opts.beforeEmitStdout()) { this.killImmediateSync('wall_clock_self_fence'); return; }
      const pushed = this.stderrSanitizer.push(this.stderrDecoder.write(chunk));
      if (pushed.redacted) this.emitSafe('notice', { redacted: true, stream: 'stderr' }, this.activeTurnId, null, true);
      else if (pushed.emit) this.emitSafe('notice', { text: pushed.emit, stream: 'stderr' });
    });
  }

  private writeJsonRpc(obj: Record<string, unknown>): void {
    if (this.fencedKilled || this.closed) throw new Error('Codex app-server transport is closed');
    const line = JSON.stringify(obj) + '\n';
    if (this.unixSocket) {
      if (this.unixSocket.destroyed || !this.unixSocket.writable) throw new Error('Codex app-server unix socket is closed');
      this.unixSocket.write(line);
      return;
    }
    if (!this.child.stdin || this.child.stdin.destroyed) throw new Error('Codex app-server child stdin is closed');
    this.child.stdin.write(line);
  }

  private sendRpc(method: string, params: Record<string, unknown>, timeoutMs: number): Promise<unknown> {
    const id = this.nextRpcId++;
    return new Promise((resolveRpc, rejectRpc) => {
      const timer = setTimeout(() => {
        this.pendingRpc.delete(id);
        rejectRpc(new CodexRpcTimeoutError(method, timeoutMs));
      }, timeoutMs);
      timer.unref?.();
      this.pendingRpc.set(id, { resolve: resolveRpc, reject: rejectRpc, timer, method });
      try {
        this.writeJsonRpc({ jsonrpc: '2.0', id, method, params });
      } catch (err) {
        clearTimeout(timer);
        this.pendingRpc.delete(id);
        rejectRpc(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private handleRpcLine(line: string): void {
    let msg: Record<string, unknown>;
    try {
      const parsed = JSON.parse(line);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
      msg = parsed as Record<string, unknown>;
    } catch { // silent-read-ok: non-JSON lines stream through sanitizer as notice
      const pushed = this.stderrSanitizer.push(line + '\n');
      if (pushed.emit) this.emitSafe('notice', { text: pushed.emit, stream: 'stdout_raw' });
      return;
    }

    const hasId = Object.prototype.hasOwnProperty.call(msg, 'id') && msg.id !== undefined && msg.id !== null;
    const hasMethod = typeof msg.method === 'string';
    if (hasId && !hasMethod) {
      const pending = this.pendingRpc.get(msg.id as string | number);
      if (!pending) return;
      this.pendingRpc.delete(msg.id as string | number);
      clearTimeout(pending.timer);
      if (msg.error && typeof msg.error === 'object') {
        const errObj = msg.error as { code?: unknown; message?: unknown; data?: unknown };
        const errCode = typeof errObj.code === 'number' || typeof errObj.code === 'string' ? errObj.code : 'unknown';
        const errData = errObj.data && typeof errObj.data === 'object' && !Array.isArray(errObj.data) ? (errObj.data as Record<string, unknown>) : undefined;
        pending.reject(new CodexRpcError(errCode, String(errObj.message ?? 'failed'), errData));
      } else {
        pending.resolve(msg.result);
      }
      return;
    }
    if (hasId && hasMethod) {
      this.handleIncomingServerRequest(msg.id as string | number, msg.method as string, msg.params);
      return;
    }
    if (hasMethod) this.handleNotification(msg.method as string, msg.params);
  }

  private handleIncomingServerRequest(rpcId: string | number, method: string, rawParams: unknown): void {
    const params = rawParams && typeof rawParams === 'object' && !Array.isArray(rawParams) ? (rawParams as Record<string, unknown>) : {};
    const isApprovalMethod =
      method === 'item/commandExecution/requestApproval' ||
      method === 'item/fileChange/requestApproval' ||
      method === 'item/permissions/requestApproval' ||
      method === 'mcpServer/elicitation/request';

    if (!isApprovalMethod) {
      try { this.writeJsonRpc({ jsonrpc: '2.0', id: rpcId, error: { code: -32601, message: `Unsupported method: ${method}` } }); } catch { /* closed */ }
      return;
    }

    const rawId =
      typeof params.approvalId === 'string' && SAFE_REQ_ID_RE.test(params.approvalId)
        ? params.approvalId
        : typeof params.requestId === 'string' && SAFE_REQ_ID_RE.test(params.requestId)
          ? params.requestId
          : typeof params.itemId === 'string' && SAFE_REQ_ID_RE.test(params.itemId)
            ? params.itemId
            : `codex_rpc_${String(rpcId)}`;

    let mapped: ReturnType<typeof mapCodexApprovalRequest>;
    let envelope: ReturnType<typeof computeCanonicalApprovalEnvelope>;
    try {
      mapped = mapCodexApprovalRequest(method, params, this.opts.cwd, this.baseSanOpts);
      envelope = computeCanonicalApprovalEnvelope({
        session_id: this.sessionId,
        target_id: this.targetId,
        workspace_handle: this.workspaceHandle,
        lease_epoch: this.leaseEpoch,
        worker_incarnation_id: this.workerIncarnationId,
        native_request_id: rawId,
        action_kind: mapped.actionKind,
        action: mapped.action,
        sanitizeOpts: this.baseSanOpts,
      });
    } catch (err) {
      try {
        this.writeJsonRpc({
          jsonrpc: '2.0',
          id: rpcId,
          result: method === 'mcpServer/elicitation/request' ? { action: 'decline', reason: 'canonicalization_failed' } : { decision: 'decline', reason: 'canonicalization_failed' },
        });
      } catch { /* closed */ }
      this.emitSafe('error', { error_code: 'approval_canonicalization_failed', detail: err instanceof Error ? err.message : String(err) });
      return;
    }

    const existing = this.approvals.get(rawId);
    if (existing) {
      if (!safeHexEqual(existing.canonicalActionSha256, envelope.canonical_action_sha256)) {
        try {
          this.writeJsonRpc({
            jsonrpc: '2.0',
            id: rpcId,
            error: { code: -32009, message: 'approval_conflict: canonical_action_sha256 changed on replay', data: { reason: 'approval_conflict', native_request_id: rawId } },
          });
        } catch { /* closed */ }
        this.emitSafe('error', { error_code: 'approval_conflict', native_request_id: rawId });
        this.opts.onApprovalConflict?.({ native_request_id: rawId, reason: 'approval_conflict' });
        return;
      }
      if (existing.resolved) {
        try {
          this.writeJsonRpc({
            jsonrpc: '2.0',
            id: rpcId,
            result: method === 'mcpServer/elicitation/request' ? { action: 'decline', reason: 'approval_already_resolved' } : { decision: 'decline', reason: 'approval_already_resolved' },
          });
        } catch { /* closed */ }
        return;
      }
      existing.dedupeCount++;
      existing.rpcIds.add(rpcId);
      return;
    }

    this.approvals.set(rawId, {
      nativeRequestId: rawId,
      method,
      actionKind: mapped.actionKind,
      canonicalActionSha256: envelope.canonical_action_sha256,
      rpcIds: new Set([rpcId]),
      resolved: false,
      dedupeCount: 0,
    });

    this.opts.onApprovalRequest?.({
      native_request_id: rawId,
      action_kind: mapped.actionKind,
      action: envelope.action,
      canonical_action_sha256: envelope.canonical_action_sha256,
      display_title: mapped.displayTitle,
      display_summary: mapped.displaySummary,
      ...(mapped.formSchema ? { form_schema: mapped.formSchema } : {}),
      ...(mapped.urlTarget ? { url_target: mapped.urlTarget } : {}),
      turn_id: this.activeTurnId,
      item_id: typeof params.itemId === 'string' ? params.itemId : null,
    });
  }

  private handleNotification(method: string, rawParams: unknown): void {
    const params = rawParams && typeof rawParams === 'object' && !Array.isArray(rawParams) ? (rawParams as Record<string, unknown>) : {};

    if (method === 'turn/started') {
      const turnObj = params.turn && typeof params.turn === 'object' ? (params.turn as Record<string, unknown>) : null;
      const turnId = typeof turnObj?.id === 'string' ? turnObj.id : typeof params.turnId === 'string' ? params.turnId : this.activeTurnId ?? 'turn_' + randomUUID().replace(/-/g, '').slice(0, 12);
      this.activeTurnId = turnId;
      this.activeMessageItemId = 'msg_' + turnId;
      this.emitSafe('session.state', { status: 'running', turn_id: turnId }, turnId);
      return;
    }
    if (method === 'item/agentMessage/delta') {
      const delta = typeof params.delta === 'string' ? params.delta : typeof params.text === 'string' ? params.text : '';
      if (!delta) return;
      const itemId = typeof params.itemId === 'string' ? params.itemId : this.activeMessageItemId ?? (this.activeTurnId ? 'msg_' + this.activeTurnId : 'msg_stream');
      this.activeMessageItemId = itemId;
      const pushed = this.stdoutSanitizer.push(delta);
      if (pushed.redacted) {
        this.turnRedacted = true;
        this.emitSafe('message.delta', { redacted: true, stream: 'stdout' }, this.activeTurnId, itemId, true);
      } else if (pushed.emit) {
        appendCappedUtf8Text(this.currentTurnAccum, pushed.emit, RELAY_V2_MAX_TURN_TEXT_ACCUM_BYTES);
        this.emitSafe('message.delta', { text: pushed.emit, stream: 'stdout' }, this.activeTurnId, itemId);
      }
      return;
    }
    if (method === 'item/reasoning/summaryTextDelta') {
      const delta = typeof params.delta === 'string' ? params.delta : typeof params.text === 'string' ? params.text : '';
      if (!delta) return;
      const pushed = this.thoughtSanitizer.push(delta);
      if (pushed.redacted) this.emitSafe('notice', { redacted: true, update_type: 'reasoning_delta' }, this.activeTurnId, null, true);
      else if (pushed.emit) this.emitSafe('notice', { text: pushed.emit, update_type: 'reasoning_delta' }, this.activeTurnId);
      return;
    }
    if (method === 'item/started' || method === 'item/completed') {
      const item = params.item && typeof params.item === 'object' ? (params.item as Record<string, unknown>) : params;
      const itemType = typeof item.type === 'string' ? item.type : '';
      if (itemType === 'plan') this.emitSanitizedObject('plan.update', item, this.activeTurnId);
      else if (itemType !== 'agentMessage') this.emitSanitizedObject(method === 'item/started' ? 'tool.start' : 'tool.result', item, this.activeTurnId);
      return;
    }
    if (method === 'turn/completed') {
      const turnObj = params.turn && typeof params.turn === 'object' ? (params.turn as Record<string, unknown>) : null;
      const turnId = typeof turnObj?.id === 'string' ? turnObj.id : typeof params.turnId === 'string' ? params.turnId : this.activeTurnId;
      const stopReason = typeof turnObj?.status === 'string' ? turnObj.status : typeof params.stopReason === 'string' ? params.stopReason : 'completed';
      this.finishActiveTurn(turnId, stopReason);
    }
  }

  private finishActiveTurn(turnId: string | null, stopReason: string): void {
    const itemId = this.activeMessageItemId ?? (turnId ? 'msg_' + turnId : 'msg_stream');
    const flushed = this.stdoutSanitizer.finish();
    this.stdoutSanitizer = new RelayV2StreamSanitizer(this.baseSanOpts);
    if (flushed.redacted) this.turnRedacted = true;
    if (flushed.redacted && !this.fencedKilled) this.emitSafe('message.delta', { redacted: true, stream: 'stdout' }, turnId, itemId, true);
    else if (flushed.emit && !this.fencedKilled) {
      appendCappedUtf8Text(this.currentTurnAccum, flushed.emit, RELAY_V2_MAX_TURN_TEXT_ACCUM_BYTES);
      this.emitSafe('message.delta', { text: flushed.emit, stream: 'stdout' }, turnId, itemId);
    }
    const flushedThought = this.thoughtSanitizer.finish();
    this.thoughtSanitizer = new RelayV2StreamSanitizer(this.baseSanOpts);
    if (flushedThought.redacted && !this.fencedKilled) this.emitSafe('notice', { redacted: true, update_type: 'reasoning_delta' }, turnId, null, true);
    else if (flushedThought.emit && !this.fencedKilled) this.emitSafe('notice', { text: flushedThought.emit, update_type: 'reasoning_delta' }, turnId);

    if (turnId) {
      if (this.completedTurnIds.size >= 256) {
        const oldest = this.completedTurnIds.values().next().value;
        if (oldest !== undefined) this.completedTurnIds.delete(oldest);
      }
      this.completedTurnIds.add(turnId);
    }
    const finalText = this.currentTurnAccum.text;
    const wasRedacted = this.turnRedacted;
    this.lastStopReason = stopReason;
    this.activeTurnId = null;
    this.activeMessageItemId = null;
    this.currentTurnAccum = { text: '', bytes: 0 };
    this.turnRedacted = false;

    if (!this.fencedKilled && !this.closed) {
      if (wasRedacted) this.emitSafe('message.complete', { redacted: true, stop_reason: stopReason, turn_id: turnId }, turnId, itemId, true);
      else this.emitSafe('message.complete', { text: finalText, stop_reason: stopReason, turn_id: turnId }, turnId, itemId);
      this.emitSafe('session.state', { status: 'idle', stop_reason: stopReason, turn_id: turnId }, turnId);
    }
    const waiter = this.activeTurnWaiter;
    if (waiter) {
      clearTimeout(waiter.timer);
      this.activeTurnWaiter = null;
      waiter.resolve({ stopReason, turnId: turnId ?? waiter.turnId });
    }
    if (this.queuedPrompts.length > 0 && this.isAlive) {
      const nextText = this.queuedPrompts.shift()!;
      void this.sendPromptTurn(nextText).catch(() => { /* error/exit emitted by session */ });
    }
  }

  private emitSanitizedObject(kind: RelayV2EventKind, payload: Record<string, unknown>, turnId: string | null): void {
    const san = relayV2Sanitize(payload, this.baseSanOpts);
    if (!san.ok) { this.emitSafe(kind, { redacted: true }, turnId, null, true); return; }
    const clean = san.value && typeof san.value === 'object' && !Array.isArray(san.value) ? (san.value as Record<string, unknown>) : { value: san.value };
    this.emitSafe(kind, clean, turnId);
  }

  private emitSafe(kind: RelayV2EventKind, payload: Record<string, unknown>, turnId: string | null = this.activeTurnId, itemId: string | null = null, redacted = false): void {
    if (this.fencedKilled) return;
    if (this.opts.beforeEmitStdout && !this.opts.beforeEmitStdout()) { this.killImmediateSync('wall_clock_self_fence'); return; }
    this.opts.onEvent({
      event_id: 'ev_' + randomUUID().replace(/-/g, ''),
      ts: new Date().toISOString(),
      kind,
      turn_id: turnId,
      ...(itemId ? { item_id: itemId } : {}),
      ...(redacted ? { redacted: true } : {}),
      payload: clampEventPayload(kind, payload, redacted),
    });
  }

  async initializeAndOpen(): Promise<{ nativeSessionId: string }> {
    const timeoutMs = this.opts.handshakeTimeoutMs ?? 10_000;
    await this.sendRpc('initialize', { clientInfo: { name: 'gbrain-relay-v2', version: VERSION }, capabilities: { experimentalApi: true } }, timeoutMs);
    this.writeJsonRpc({ jsonrpc: '2.0', method: 'initialized', params: {} });

    const res = (this.opts.nativeSessionIdToLoad
      ? await this.sendRpc('thread/resume', { threadId: this.opts.nativeSessionIdToLoad, cwd: this.opts.cwd }, timeoutMs)
      : await this.sendRpc('thread/start', { cwd: this.opts.cwd, ...(this.opts.approvalPolicy ? { approvalPolicy: this.opts.approvalPolicy } : {}) }, timeoutMs)) as Record<string, unknown> | null;
    const threadObj = res?.thread && typeof res.thread === 'object' ? (res.thread as Record<string, unknown>) : null;
    this.nativeSessionId =
      typeof threadObj?.id === 'string'
        ? threadObj.id
        : typeof res?.threadId === 'string'
          ? res.threadId
          : this.opts.nativeSessionIdToLoad ?? 'thread_' + randomUUID().replace(/-/g, '').slice(0, 12);
    return { nativeSessionId: this.nativeSessionId };
  }

  private async startTurnRpc(text: string, timeoutMs = 15_000): Promise<string> {
    if (!this.nativeSessionId) throw new Error('Codex app-server thread not initialized');
    this.stdoutSanitizer = new RelayV2StreamSanitizer(this.baseSanOpts);
    this.thoughtSanitizer = new RelayV2StreamSanitizer(this.baseSanOpts);
    this.currentTurnAccum = { text: '', bytes: 0 };
    this.turnRedacted = false;
    const res = (await this.sendRpc('turn/start', { threadId: this.nativeSessionId, input: [{ type: 'text', text }] }, timeoutMs)) as Record<string, unknown> | null;
    const turnObj = res?.turn && typeof res.turn === 'object' ? (res.turn as Record<string, unknown>) : null;
    const turnId = typeof turnObj?.id === 'string' ? turnObj.id : typeof res?.turnId === 'string' ? res.turnId : 'turn_' + randomUUID().replace(/-/g, '').slice(0, 12);
    if (!this.completedTurnIds.has(turnId) && this.activeTurnId !== turnId) {
      this.activeTurnId = turnId;
      this.activeMessageItemId = 'msg_' + turnId;
      this.emitSafe('session.state', { status: 'running', turn_id: turnId }, turnId);
    }
    return turnId;
  }

  async sendPromptTurn(text: string, opts: { turnId?: string; timeoutMs?: number } = {}): Promise<{ stopReason: string; turnId: string }> {
    if (!this.isAlive || !this.nativeSessionId) throw new Error('Codex app-server session is not running');
    if (this.activeTurnId !== null) throw new Error('Codex app-server turn already in flight');
    const turnTimeout = opts.timeoutMs ?? 600_000;
    const waitPromise = new Promise<{ stopReason: string; turnId: string }>((resolveWait, rejectWait) => {
      const timer = setTimeout(() => {
        if (this.activeTurnWaiter) { this.activeTurnWaiter = null; rejectWait(new Error(`Codex app-server turn timeout after ${turnTimeout}ms`)); }
      }, turnTimeout);
      timer.unref?.();
      this.activeTurnWaiter = { turnId: opts.turnId ?? 'pending', resolve: resolveWait, reject: rejectWait, timer };
    });
    try {
      const startedTurnId = await this.startTurnRpc(text, Math.min(turnTimeout, 30_000));
      if (this.activeTurnWaiter) this.activeTurnWaiter.turnId = startedTurnId;
      return await waitPromise;
    } catch (err) {
      if (this.activeTurnWaiter) { clearTimeout(this.activeTurnWaiter.timer); this.activeTurnWaiter = null; }
      this.activeTurnId = null;
      throw err;
    }
  }

  async steer(
    message: string,
    mode: 'auto' | 'immediate' | 'steer_now' | 'queue' | 'interrupt_and_steer' = 'auto',
    opts: { waitForTurnCompletion?: boolean; turnId?: string; expectedTurnId?: string; timeoutMs?: number } = {},
  ): Promise<RelayV2SessionSteerResult> {
    if (!this.isAlive || !this.nativeSessionId) return { delivery_state: 'rejected', confirmed: false, error: 'session_not_running' };
    const rpcTimeout = opts.timeoutMs ?? 15_000;
    const isStrictSteerNow = mode === 'steer_now' || mode === 'immediate';

    if (mode === 'interrupt_and_steer' && this.activeTurnId !== null) {
      if (!(await this.interruptTurn(rpcTimeout))) return { delivery_state: 'outcome_unknown', confirmed: false, error: 'interrupt_timeout' };
    }
    if (mode === 'queue' && this.activeTurnId !== null) {
      this.queuedPrompts.push(message);
      return { delivery_state: 'applied', confirmed: true, outcome: 'accepted_queued' };
    }

    const expectedTurnId = opts.expectedTurnId ?? this.activeTurnId;
    if (isStrictSteerNow) {
      if (!expectedTurnId) return { delivery_state: 'rejected', confirmed: false, error: 'turn_already_ended' };
      try {
        const res = (await this.sendRpc('turn/steer', { threadId: this.nativeSessionId, expectedTurnId, input: [{ type: 'text', text: message }] }, rpcTimeout)) as Record<string, unknown> | null;
        return {
          delivery_state: 'applied',
          confirmed: true,
          outcome: 'steered_mid_turn',
          turn_id: typeof res?.turnId === 'string' ? res.turnId : expectedTurnId,
          receipt_id: typeof res?.receiptId === 'string' ? res.receiptId : undefined,
        };
      } catch (err) {
        if (isTurnAlreadyEndedRpcError(err)) {
          if (this.activeTurnId === expectedTurnId) {
            this.activeTurnId = null;
            if (this.activeTurnWaiter && this.activeTurnWaiter.turnId === expectedTurnId) {
              clearTimeout(this.activeTurnWaiter.timer);
              const w = this.activeTurnWaiter;
              this.activeTurnWaiter = null;
              w.resolve({ stopReason: 'turn_already_ended', turnId: expectedTurnId });
            }
          }
          return { delivery_state: 'rejected', confirmed: false, error: 'turn_already_ended' };
        }
        return { delivery_state: err instanceof CodexRpcTimeoutError ? 'outcome_unknown' : 'rejected', confirmed: false, error: err instanceof Error ? err.message : String(err) };
      }
    }

    if (expectedTurnId && mode === 'auto') {
      try {
        const res = (await this.sendRpc('turn/steer', { threadId: this.nativeSessionId, expectedTurnId, input: [{ type: 'text', text: message }] }, rpcTimeout)) as Record<string, unknown> | null;
        return {
          delivery_state: 'applied',
          confirmed: true,
          outcome: 'steered_mid_turn',
          turn_id: typeof res?.turnId === 'string' ? res.turnId : expectedTurnId,
          receipt_id: typeof res?.receiptId === 'string' ? res.receiptId : undefined,
        };
      } catch (err) {
        if (!isTurnAlreadyEndedRpcError(err)) {
          return { delivery_state: err instanceof CodexRpcTimeoutError ? 'outcome_unknown' : 'rejected', confirmed: false, error: err instanceof Error ? err.message : String(err) };
        }
        if (this.activeTurnId === expectedTurnId) {
          this.activeTurnId = null;
          if (this.activeTurnWaiter && this.activeTurnWaiter.turnId === expectedTurnId) {
            clearTimeout(this.activeTurnWaiter.timer);
            const w = this.activeTurnWaiter;
            this.activeTurnWaiter = null;
            w.resolve({ stopReason: 'turn_already_ended', turnId: expectedTurnId });
          }
        }
      }
    }

    try {
      if (opts.waitForTurnCompletion) {
        const res = await this.sendPromptTurn(message, { turnId: opts.turnId, timeoutMs: opts.timeoutMs });
        return { delivery_state: 'applied', confirmed: true, outcome: 'started_new_turn', stop_reason: res.stopReason, turn_id: res.turnId };
      }
      const startedTurnId = await this.startTurnRpc(message, rpcTimeout);
      return { delivery_state: 'applied', confirmed: true, outcome: 'started_new_turn', turn_id: startedTurnId };
    } catch (err) {
      return { delivery_state: err instanceof CodexRpcTimeoutError ? 'outcome_unknown' : 'rejected', confirmed: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async interruptTurn(timeoutMs = 5_000): Promise<boolean> {
    if (!this.isAlive || !this.nativeSessionId) return false;
    const turnId = this.activeTurnId;
    if (!turnId) return true;
    try { await this.sendRpc('turn/interrupt', { threadId: this.nativeSessionId, turnId }, Math.min(timeoutMs, 5_000)); } catch { /* race */ }
    const deadline = Date.now() + Math.max(50, timeoutMs);
    while (this.activeTurnId !== null && this.isAlive && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
    return this.isAlive && this.activeTurnId === null;
  }

  resolveApprovalDetailed(input: RelayV2ApprovalResolveInput): RelayV2ApprovalResolveOutcome {
    const decision: RelayV2ApprovalDecision = input.decision;
    if (decision === 'allow_session') return { ok: false, error: 'once_only_approvals_required' };
    const tracked = this.approvals.get(input.nativeRequestId);
    if (!tracked) return { ok: false, error: 'approval_request_not_pending' };
    if (tracked.resolved) return { ok: false, error: 'approval_already_resolved' };

    const isApprove = decision === 'approve' || decision === 'allow_once';
    if (isApprove || input.canonicalActionSha256 !== undefined) {
      if (
        typeof input.canonicalActionSha256 !== 'string' ||
        !/^[0-9a-f]{64}$/.test(input.canonicalActionSha256) ||
        !safeHexEqual(input.canonicalActionSha256, tracked.canonicalActionSha256)
      ) {
        return { ok: false, error: 'canonical_action_sha256_mismatch' };
      }
    }

    tracked.resolved = true;
    const rpcIds = [...tracked.rpcIds];
    tracked.rpcIds.clear();
    const result =
      tracked.method === 'mcpServer/elicitation/request'
        ? isApprove
          ? { action: 'accept', content: input.formValues ?? {} }
          : { action: decision === 'cancel' ? 'cancel' : 'decline' }
        : { decision: isApprove ? 'accept' : decision === 'cancel' ? 'cancel' : 'decline' };
    for (const id of rpcIds) {
      try { this.writeJsonRpc({ jsonrpc: '2.0', id, result }); } catch { /* closed */ }
    }
    return { ok: true };
  }

  reconcile(): RelayV2SessionReconcileReport {
    if (!this.isAlive) return { outcome: 'native_not_found', native_session_id: this.nativeSessionId, pid: this.pid, active_turn_id: null, last_stop_reason: this.lastStopReason };
    if (this.activeTurnId) return { outcome: 'native_running', native_session_id: this.nativeSessionId, pid: this.pid, active_turn_id: this.activeTurnId, last_stop_reason: this.lastStopReason };
    return { outcome: this.lastStopReason ? 'native_idle_applied' : 'native_idle_not_applied', native_session_id: this.nativeSessionId, pid: this.pid, active_turn_id: null, last_stop_reason: this.lastStopReason };
  }

  killImmediateSync(reason = 'self_fence'): void {
    const alreadyClosed = this.closed;
    this.fencedKilled = true;
    this.closed = true;
    this.unixSocket?.destroy();
    this.unixSocket = null;
    if (!alreadyClosed) killProcessTreeSync(this.child, 'SIGKILL');
    this.failAllPending(`Codex app-server killed (${reason})`);
  }

  async stopGraceful(graceMs = 2_000): Promise<{ stopped: boolean; exitCode: number | null; signal: NodeJS.Signals | null }> {
    if (this.exited) return { stopped: true, exitCode: this.exitCode, signal: this.exitSignal };
    if (this.activeTurnId && this.nativeSessionId) {
      try { this.writeJsonRpc({ jsonrpc: '2.0', method: 'turn/interrupt', params: { threadId: this.nativeSessionId, turnId: this.activeTurnId } }); } catch { /* closed */ }
    }
    try { this.unixSocket?.end(); this.child.stdin?.end(); } catch { /* closed */ }
    killProcessTreeSync(this.child, 'SIGTERM');
    const settled = await Promise.race([this.exitPromise.then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), Math.max(50, graceMs)))]);
    if (!settled) {
      this.killImmediateSync('stop_grace_timeout');
      await Promise.race([this.exitPromise, new Promise<void>((r) => setTimeout(r, 1_000))]);
    } else {
      killProcessTreeSync(this.child, 'SIGKILL');
    }
    return { stopped: this.exited, exitCode: this.exitCode, signal: this.exitSignal };
  }
}

async function waitForUnixSocketConnect(socketPath: string, timeoutMs = 5_000): Promise<NetSocket> {
  const deadline = Date.now() + Math.max(200, timeoutMs);
  while (Date.now() < deadline) {
    if (existsSync(socketPath)) {
      try {
        assertPrivateWorkerSocket(socketPath, 'codex app-server unix socket');
        return await new Promise<NetSocket>((resolveSock, rejectSock) => {
          const sock = netConnect(socketPath);
          sock.once('connect', () => resolveSock(sock));
          sock.once('error', (err) => rejectSock(err));
        });
      } catch { // silent-read-ok: retry until server binds socket
      }
    }
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error(`Timed out waiting for Codex app-server unix socket: ${socketPath}`);
}

export async function startCodexAppServerSession(opts: CodexAppServerStartOptions): Promise<CodexAppServerSession> {
  if (!opts.enabled) throw new Error('CodexAppServerDriver is disabled by default; opt in with --enable-codex-app-server');
  const transport = validateCodexListenTransport(opts.listenUrl ?? 'stdio://');
  const resolved = resolveCodexAppServerBinary({ env: opts.env, overrideBin: opts.overrideBin, overrideArgs: opts.overrideArgs });
  if (!resolved.available) throw new Error(`Codex binary not found (checked ${CODEX_APP_SERVER_BIN_ENV_VAR} and PATH for 'codex')`);

  const schemaProbe = probeCodexAppServerSchema({ binary: resolved, env: opts.env, pinnedSchemaHashes: opts.pinnedSchemaHashes });
  if (!schemaProbe.ok || !schemaProbe.schemaHash) {
    throw relayDriverVersionIncompatibleError(CODEX_APP_SERVER_DRIVER_ID, schemaProbe.detail ?? schemaProbe.error ?? 'schema_hash_mismatch');
  }

  const cleanEnv = buildCleanHarnessEnv({ harnessId: 'codex', baseEnv: opts.env, extraAllowedKeys: opts.extraAllowedEnvKeys, mcpPassthrough: opts.mcpPassthrough });
  const child = spawn(resolved.command, [...resolved.args, 'app-server', '--listen', transport.listenArg], {
    cwd: opts.cwd,
    env: cleanEnv,
    stdio: ['pipe', 'pipe', 'pipe'],
    detached: process.platform !== 'win32',
  });

  let unixSocket: NetSocket | null = null;
  if (transport.kind === 'unix') {
    try { unixSocket = await waitForUnixSocketConnect(transport.socketPath, opts.handshakeTimeoutMs ?? 5_000); }
    catch (err) { killProcessTreeSync(child, 'SIGKILL'); throw err; }
  }

  const session = new CodexAppServerSession(child, schemaProbe.schemaHash, opts, unixSocket);
  try {
    await session.initializeAndOpen();
    if (opts.initialPrompt && opts.initialPrompt.trim().length > 0) {
      void session.sendPromptTurn(opts.initialPrompt).catch(() => { /* emitted by session */ });
    }
    return session;
  } catch (err) {
    session.killImmediateSync('init_failed');
    throw err;
  }
}

export function probeCodexAppServerDriver(opts: {
  enabled: boolean;
  env?: Record<string, string | undefined>;
  overrideBin?: string;
  pinnedSchemaHashes?: readonly string[];
  verifySchema?: boolean;
}): RelayV2DriverDescriptor {
  const base: RelayV2DriverDescriptor = {
    driver_id: CODEX_APP_SERVER_DRIVER_ID,
    harness_id: 'codex',
    protocol: 'codex-app-server',
    protocol_version: 'codex-app-server-v1',
    available: false,
    binary_path: null,
    binary_source: 'missing',
    supports_proven_mid_turn_steer: true,
    supports_queued_prompt: false,
    supports_interrupt_turn: true,
    supports_approvals: true,
    can_enforce_approvals: false,
    supports_elicitation_form: true,
    supports_elicitation_url: true,
    supports_native_resume: true,
    supports_session_load: true,
  };
  if (!opts.enabled) return { ...base, probe_error: 'codex_app_server_disabled' };

  const resolved = resolveCodexAppServerBinary({ env: opts.env, overrideBin: opts.overrideBin });
  if (!resolved.available) return { ...base, binary_source: resolved.source, probe_error: 'binary_missing' };
  if (opts.verifySchema === false) return { ...base, available: true, binary_path: resolved.resolvedPath, binary_source: resolved.source };

  const schemaProbe = probeCodexAppServerSchema({ binary: resolved, env: opts.env, pinnedSchemaHashes: opts.pinnedSchemaHashes });
  if (!schemaProbe.ok || !schemaProbe.schemaHash) {
    return {
      ...base,
      available: false,
      binary_path: resolved.resolvedPath,
      binary_source: resolved.source,
      ...(schemaProbe.schemaHash ? { schema_hash: schemaProbe.schemaHash } : {}),
      probe_error: schemaProbe.error ?? 'schema_hash_mismatch',
    };
  }
  return { ...base, available: true, binary_path: resolved.resolvedPath, binary_source: resolved.source, schema_hash: schemaProbe.schemaHash };
}

export interface CodexAppServerDriverOptions {
  enabled: boolean;
  listenUrl?: string;
  pinnedSchemaHashes?: readonly string[];
  env?: Record<string, string | undefined>;
  overrideBin?: string;
  overrideArgs?: readonly string[];
  extraAllowedEnvKeys?: readonly string[];
  targetId?: string;
}

export class CodexAppServerDriver implements SessionDriverAdapter {
  readonly driver_id = CODEX_APP_SERVER_DRIVER_ID;
  readonly harness_id = 'codex' as const;
  private readonly opts: CodexAppServerDriverOptions;
  private readonly sessions = new Map<string, CodexAppServerSession>();

  constructor(opts: CodexAppServerDriverOptions) {
    this.opts = opts;
  }

  async probe(): Promise<DriverCapabilities> {
    const desc = probeCodexAppServerDriver({
      enabled: this.opts.enabled,
      env: this.opts.env,
      overrideBin: this.opts.overrideBin,
      pinnedSchemaHashes: this.opts.pinnedSchemaHashes,
      verifySchema: true,
    });
    if (!desc.available && desc.probe_error === 'schema_hash_mismatch') {
      throw relayDriverVersionIncompatibleError(this.driver_id, `Codex app-server schema hash mismatch (${desc.schema_hash ?? 'unknown'})`);
    }
    return {
      driver_id: desc.driver_id,
      harness_id: desc.harness_id,
      harness_version: 'app-server',
      protocol_version: desc.protocol_version ?? 'codex-app-server-v1',
      ...(desc.schema_hash ? { schema_hash: desc.schema_hash } : {}),
      supports_proven_mid_turn_steer: true,
      supports_queued_prompt: false,
      supports_interrupt_turn: true,
      supports_approvals: true,
      can_enforce_approvals: false,
      supports_elicitation_form: true,
      supports_elicitation_url: true,
      supports_native_resume: true,
      supports_native_reconcile: false,
      supports_diff_snapshot: false,
    };
  }

  getActiveSession(sessionId: string): CodexAppServerSession | undefined {
    return this.sessions.get(sessionId);
  }

  private async openSession(
    req: { session_id: string; lease_epoch: number; worker_incarnation_id: string; workspace_handle: string; workspace_root?: string; prompt?: string; approval_policy: string; require_enforced_approvals: boolean },
    sink: NormalizedEventSink,
    nativeSessionIdToLoad?: string,
  ): Promise<DriverSessionHandle> {
    if (req.require_enforced_approvals) {
      throw new Error('CodexAppServerDriver advertises can_enforce_approvals=false until OS-isolated proof passes');
    }
    const cwd = req.workspace_root ?? process.cwd();
    const session = await startCodexAppServerSession({
      sessionId: req.session_id,
      cwd,
      enabled: this.opts.enabled,
      targetId: this.opts.targetId ?? 'local-uds',
      workspaceHandle: req.workspace_handle,
      leaseEpoch: req.lease_epoch,
      workerIncarnationId: req.worker_incarnation_id,
      initialPrompt: req.prompt,
      nativeSessionIdToLoad,
      approvalPolicy: req.approval_policy,
      listenUrl: this.opts.listenUrl,
      pinnedSchemaHashes: this.opts.pinnedSchemaHashes,
      env: this.opts.env,
      overrideBin: this.opts.overrideBin,
      overrideArgs: this.opts.overrideArgs,
      extraAllowedEnvKeys: this.opts.extraAllowedEnvKeys,
      onEvent: (ev) => { void sink.emit(ev); },
      onApprovalRequest: (apr) => {
        void sink.requestApproval({
          native_request_id: apr.native_request_id,
          action_kind: apr.action_kind,
          action: apr.action,
          display_title: apr.display_title,
          display_summary: apr.display_summary,
          form_schema: apr.form_schema,
          url_target: apr.url_target,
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
      native_session_id: session.nativeSessionId ?? nativeSessionIdToLoad ?? `codex_${req.session_id}`,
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
    if (!session) throw new Error(`CodexAppServerDriver session not found: ${handle.session_id}`);
    const res = await session.steer(req.text, req.mode, { expectedTurnId: req.expected_turn_id });
    if (res.delivery_state === 'rejected') {
      if (res.error === 'turn_already_ended') throw relaySteerModeError('relay_turn_already_ended', handle.session_id);
      throw new Error(res.error ?? 'codex_app_server_steer_rejected');
    }
    return {
      ack_state: res.confirmed ? 'accepted_proven' : 'written_local',
      outcome: res.outcome ?? 'started_new_turn',
      ...(res.turn_id ? { native_turn_id: res.turn_id } : {}),
    };
  }

  async resolveApproval(handle: DriverSessionHandle, req: DriverApprovalResolution): Promise<void> {
    const session = this.sessions.get(handle.session_id);
    if (!session) throw new Error(`CodexAppServerDriver session not found: ${handle.session_id}`);
    const out = session.resolveApprovalDetailed({
      nativeRequestId: req.native_request_id,
      decision: req.decision,
      canonicalActionSha256: req.canonical_action_sha256,
      formValues: req.form_values,
      note: req.note,
    });
    if (!out.ok) throw new Error(out.error ?? 'codex_app_server_approval_resolution_failed');
  }

  async interruptTurn(handle: DriverSessionHandle): Promise<void> {
    await this.sessions.get(handle.session_id)?.interruptTurn();
  }

  async quiesceAndStop(handle: DriverSessionHandle): Promise<{ quiesced: boolean; exited_pids?: number[]; native_receipt?: string }> {
    const session = this.sessions.get(handle.session_id);
    if (!session) return { quiesced: true };
    const pid = session.pid;
    const res = await session.stopGraceful();
    this.sessions.delete(handle.session_id);
    return { quiesced: res.stopped, ...(pid ? { exited_pids: [pid] } : {}), native_receipt: JSON.stringify({ exitCode: res.exitCode, signal: res.signal }) };
  }

  async exportCheckpoint(handle: DriverSessionHandle): Promise<DriverCheckpointExport> {
    const session = this.sessions.get(handle.session_id);
    return {
      native_session_id: session?.nativeSessionId ?? handle.native_session_id,
      exported_at: new Date().toISOString(),
      metadata: { driver_id: this.driver_id, ...(session ? { schema_hash: session.schemaHash } : {}) },
    };
  }

  async close(): Promise<void> {
    const stops = [...this.sessions.values()].map((s) => s.stopGraceful(1_000));
    this.sessions.clear();
    await Promise.allSettled(stops);
  }
}
