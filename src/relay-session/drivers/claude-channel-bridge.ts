/**
 * Zero-dep Unix-domain socket (AF_UNIX) PreToolUse / Elicitation hook bridge,
 * read-only supervisor CLAUDE_CONFIG_DIR manager, and optional claude/channel
 * stdio notification helpers for GBrain Agent Relay v2 ClaudeCliDriver
 * (Sections 1.1, 5.3, 7.2, 9.2 PR 4).
 *
 * Security invariants:
 * - Binds a mode-0600 AF_UNIX socket inside a verified mode-0700 directory
 *   with <= 96-byte UTF-8 sun_path (matching worker-uds.ts fallback rules).
 * - Authenticates every hook request with constant-time per-session hook_token
 *   (safeHexEqual), session_id match, single-use nonce anti-replay, optional
 *   peer-credential verification, and a strict 64 KiB frame cap.
 * - Computes canonical_action_sha256 using computeCanonicalApprovalEnvelope()
 *   (bit-for-bit identical to Core's createSessionApproval RFC 8785 JCS hash).
 * - Strictly once-only approvals: rejects allow_session / allow_always, rejects
 *   any second resolution, rejects semantic mutations via canonical_action_sha256
 *   mismatch, and rejects duplicate native_request_id conflicts (approval_conflict).
 * - Locks supervisor CLAUDE_CONFIG_DIR to mode 0500 (files 0400) so the child
 *   process cannot plant settings.json allow-rules or hooks.
 *
 * Strictly engine-free; zero imports from src/relay/** or external npm deps.
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import {
  connect as netConnect,
  createServer as netCreateServer,
  type Server as NetServer,
  type Socket as NetSocket,
} from 'node:net';
import { tmpdir } from 'node:os';
import { basename, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { safeHexEqual } from '../../core/timing-safe.ts';
import {
  canonicalizeJcs,
  computeCanonicalApprovalEnvelope,
} from '../approvals.ts';
import { clearStaleSocket } from '../paths.ts';
import { relayV2Sanitize, type RelayV2SanitizeOpts } from '../sanitize.ts';
import { sha256Hex } from '../store-rows.ts';
import type { RelayV2ApprovalActionKind, RelayV2ApprovalDecision } from '../types.ts';
import {
  RELAY_V2_MAX_UDS_PATH_BYTES,
  assertPrivateWorkerSocket,
  ensureVerifiedUdsDir,
} from '../worker-uds.ts';
import {
  RELAY_V2_DEFAULT_APPROVAL_TIMEOUT_MS,
  type RelayV2ApprovalResolveInput,
  type RelayV2ApprovalResolveOutcome,
  type RelayV2DriverApprovalEvent,
} from './stream-helpers.ts';

export const CLAUDE_HOOK_BRIDGE_MAX_FRAME_BYTES = 64 * 1024;
export const CLAUDE_HOOK_BRIDGE_DEFAULT_TIMEOUT_MS = RELAY_V2_DEFAULT_APPROVAL_TIMEOUT_MS;
const MAX_SEEN_NONCES = 4_096;
const SAFE_REQ_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;

export interface ClaudeHookRequestWire {
  hook_token: string;
  session_id: string;
  nonce: string;
  hook_event_name: 'PreToolUse' | 'Elicitation';
  native_request_id?: string;
  tool_use_id?: string;
  request_id?: string;
  tool_name?: string;
  tool_input?: Record<string, unknown>;
  cwd?: string;
  /** Elicitation mode: 'form' or 'url'. */
  elicitation_mode?: 'form' | 'url';
  mode?: 'form' | 'url';
  requested_schema?: Record<string, unknown>;
  form_schema?: Record<string, unknown>;
  url?: string;
  url_https?: string;
  registrable_domain?: string;
  message?: string;
  turn_id?: string;
  item_id?: string;
}

export interface ClaudeHookResponseWire {
  continue: boolean;
  decision?: 'allow' | 'deny';
  reason?: string;
  error_code?: string;
  hookSpecificOutput:
    | {
        hookEventName: 'PreToolUse';
        permissionDecision: 'allow' | 'deny';
        permissionDecisionReason: string;
      }
    | {
        hookEventName: 'Elicitation';
        action: 'accept' | 'decline';
        content?: Record<string, unknown>;
        reason?: string;
      };
}

export interface ClaudeHookApprovalEvent extends RelayV2DriverApprovalEvent {
  hook_event_name: 'PreToolUse' | 'Elicitation';
  canonical_action_sha256: string;
}

export interface ClaudeHookBridgeOptions {
  sessionId: string;
  targetId?: string;
  workspaceHandle?: string;
  workspaceRoot: string;
  leaseEpoch?: number;
  workerIncarnationId?: string;
  env?: Record<string, string | undefined>;
  socketDir?: string;
  hookTimeoutMs?: number;
  sanitizeOpts?: RelayV2SanitizeOpts;
  verifyPeerCred?: (socket: NetSocket) => boolean;
  onApprovalRequest: (event: ClaudeHookApprovalEvent) => void;
  onConflict?: (info: { native_request_id: string; reason: string }) => void;
  onApprovalExpired?: (info: { native_request_id: string; reason: string }) => void;
}

interface PendingHookEntry {
  nativeRequestId: string;
  hookEventName: 'PreToolUse' | 'Elicitation';
  actionKind: RelayV2ApprovalActionKind;
  canonicalActionSha256: string;
  sockets: Set<NetSocket>;
  timer: ReturnType<typeof setTimeout>;
}

function buildPreToolUseResponse(
  decision: 'allow' | 'deny',
  reason: string,
  errorCode?: string,
): ClaudeHookResponseWire {
  return {
    continue: true,
    decision,
    reason,
    ...(errorCode ? { error_code: errorCode } : {}),
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: decision,
      permissionDecisionReason: reason,
    },
  };
}

function buildElicitationResponse(
  action: 'accept' | 'decline',
  opts: { content?: Record<string, unknown>; reason?: string; errorCode?: string } = {},
): ClaudeHookResponseWire {
  return {
    continue: true,
    decision: action === 'accept' ? 'allow' : 'deny',
    ...(opts.reason ? { reason: opts.reason } : {}),
    ...(opts.errorCode ? { error_code: opts.errorCode } : {}),
    hookSpecificOutput: {
      hookEventName: 'Elicitation',
      action,
      ...(action === 'accept' ? { content: opts.content ?? {} } : {}),
      ...(opts.reason ? { reason: opts.reason } : {}),
    },
  };
}

/**
 * Translate an internal UDS bridge response into Claude Code's documented
 * event-specific hook stdout JSON (omitting top-level decision and never
 * setting continue:false for a single tool/elicitation denial).
 */
export function formatClaudeHookStdoutOutput(
  resp: ClaudeHookResponseWire,
): { hookSpecificOutput: ClaudeHookResponseWire['hookSpecificOutput'] } {
  return { hookSpecificOutput: resp.hookSpecificOutput };
}

function writeHookResponseAndEnd(socket: NetSocket, resp: ClaudeHookResponseWire): boolean {
  if (socket.destroyed || !socket.writable) return false;
  try {
    socket.end(JSON.stringify(resp) + '\n');
    return true;
  } catch { // silent-read-ok: peer may have disconnected before response
    return false;
  }
}

function pickShortUdsBaseDir(
  env: Record<string, string | undefined>,
  explicitDir?: string,
): string {
  const uid = typeof process.getuid === 'function' ? process.getuid() : 0;
  const candidates: string[] = [];
  if (explicitDir && explicitDir.trim()) candidates.push(resolve(explicitDir.trim()));
  if (process.platform === 'darwin') {
    if (env.TMPDIR && env.TMPDIR.trim()) candidates.push(join(env.TMPDIR.trim(), `gbrain-${uid}`));
    candidates.push(join(tmpdir(), `gbrain-${uid}`), `/tmp/gbrain-${uid}`);
  } else {
    if (env.XDG_RUNTIME_DIR && env.XDG_RUNTIME_DIR.trim()) {
      candidates.push(join(env.XDG_RUNTIME_DIR.trim(), `gbrain-${uid}`));
    }
    if (env.TMPDIR && env.TMPDIR.trim()) candidates.push(join(env.TMPDIR.trim(), `gbrain-${uid}`));
    candidates.push(join(tmpdir(), `gbrain-${uid}`), `/tmp/gbrain-${uid}`);
  }
  for (const dir of [...new Set(candidates)]) {
    const sampleSock = join(dir, 'ch-1234567890ab.sock');
    if (Buffer.byteLength(sampleSock, 'utf8') <= RELAY_V2_MAX_UDS_PATH_BYTES) {
      return ensureVerifiedUdsDir(dir, 'relay v2 claude hook UDS directory');
    }
  }
  return ensureVerifiedUdsDir(`/tmp/gbrain-${uid}`, 'relay v2 claude hook UDS directory');
}

function normalizeRelativePath(rawPath: string, workspaceRoot: string): string {
  const trimmed = rawPath.trim();
  if (!trimmed) return '.';
  if (!isAbsolute(trimmed)) return trimmed.replace(/\\/g, '/');
  const rel = relative(resolve(workspaceRoot), resolve(trimmed));
  if (!rel) return '.';
  return rel.replace(/\\/g, '/');
}

function mapClaudeHookToApprovalAction(
  req: ClaudeHookRequestWire,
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
  if (req.hook_event_name === 'Elicitation') {
    const mode = req.elicitation_mode ?? req.mode ?? (req.url || req.url_https ? 'url' : 'form');
    if (mode === 'url') {
      const urlHttps = typeof req.url_https === 'string' && req.url_https.trim()
        ? req.url_https.trim()
        : typeof req.url === 'string'
          ? req.url.trim()
          : '';
      let domain = typeof req.registrable_domain === 'string' ? req.registrable_domain.trim() : '';
      if (!domain && urlHttps) {
        try {
          domain = new URL(urlHttps).hostname.toLowerCase();
        } catch { // silent-read-ok: invalid URL fails validation downstream
        }
      }
      return {
        actionKind: 'elicitation_url',
        action: { url_https: urlHttps, registrable_domain: domain },
        displayTitle: `Elicitation URL: ${domain || 'external'}`,
        displaySummary: typeof req.message === 'string' && req.message.trim()
          ? req.message.trim().slice(0, 240)
          : `Open external HTTPS URL on ${domain || 'unknown'}`,
        urlTarget: urlHttps,
      };
    }

    const rawSchema =
      req.requested_schema && typeof req.requested_schema === 'object' && !Array.isArray(req.requested_schema)
        ? req.requested_schema
        : req.form_schema && typeof req.form_schema === 'object' && !Array.isArray(req.form_schema)
          ? req.form_schema
          : { type: 'object', properties: {} };
    const sanSchema = relayV2Sanitize(rawSchema, sanitizeOpts);
    if (!sanSchema.ok) {
      throw new Error('elicitation_form_schema_secret_blocked');
    }
    const cleanSchema = sanSchema.value as Record<string, unknown>;
    const schemaSha = sha256Hex(canonicalizeJcs(cleanSchema));
    return {
      actionKind: 'elicitation_form',
      action: { schema_sha256: schemaSha },
      displayTitle: 'Elicitation form input',
      displaySummary: typeof req.message === 'string' && req.message.trim()
        ? req.message.trim().slice(0, 240)
        : `Structured form input (schema ${schemaSha.slice(0, 12)})`,
      formSchema: cleanSchema,
    };
  }

  // PreToolUse mapping: every semantic change to tool name or input alters canonical_action_sha256.
  const toolName = typeof req.tool_name === 'string' && req.tool_name.trim() ? req.tool_name.trim() : 'unknown_tool';
  const toolInput =
    req.tool_input && typeof req.tool_input === 'object' && !Array.isArray(req.tool_input)
      ? req.tool_input
      : {};
  const lowerTool = toolName.toLowerCase();

  if (lowerTool === 'bash' || lowerTool === 'command' || lowerTool === 'execute') {
    const argv =
      Array.isArray(toolInput.argv) &&
      toolInput.argv.length > 0 &&
      toolInput.argv.every((x) => typeof x === 'string' && x.length > 0)
        ? (toolInput.argv as string[])
        : typeof toolInput.command === 'string' && toolInput.command.trim().length > 0
          ? ['sh', '-c', toolInput.command]
          : null;
    if (argv) {
      const cwdRel = normalizeRelativePath(
        typeof toolInput.cwd === 'string' ? toolInput.cwd : typeof req.cwd === 'string' ? req.cwd : '.',
        workspaceRoot,
      );
      const envKeys = Array.isArray(toolInput.env_keys)
        ? toolInput.env_keys.filter((k): k is string => typeof k === 'string')
        : [];
      return {
        actionKind: 'command',
        action: { argv, cwd_rel: cwdRel, env_keys: envKeys },
        displayTitle: `Run ${toolName}: ${argv[0]}`,
        displaySummary: `Execute ${argv.join(' ').slice(0, 200)} in ${cwdRel}`,
      };
    }
  }

  if (
    lowerTool === 'edit' ||
    lowerTool === 'write' ||
    lowerTool === 'multiedit' ||
    lowerTool === 'notebookedit' ||
    lowerTool === 'delete'
  ) {
    const rawPath =
      typeof toolInput.file_path === 'string'
        ? toolInput.file_path
        : typeof toolInput.path === 'string'
          ? toolInput.path
          : typeof toolInput.notebook_path === 'string'
            ? toolInput.notebook_path
            : 'workspace';
    const pathRel = normalizeRelativePath(rawPath, workspaceRoot);
    const op =
      lowerTool === 'delete'
        ? 'delete'
        : lowerTool === 'write'
          ? 'create'
          : 'modify';
    const diffSha = sha256Hex(canonicalizeJcs({ tool: toolName, path_rel: pathRel, input: toolInput }));
    return {
      actionKind: 'file_change',
      action: { path_rel: pathRel, op, diff_sha256: diffSha },
      displayTitle: `${toolName} file: ${pathRel}`,
      displaySummary: `${toolName} on ${pathRel} (sha256:${diffSha.slice(0, 12)})`,
    };
  }

  if (toolName.startsWith('mcp__')) {
    const parts = toolName.slice('mcp__'.length).split('__');
    const server = parts[0] || 'mcp';
    const tool = parts.slice(1).join('__') || toolName;
    const argsSha = sha256Hex(canonicalizeJcs(toolInput));
    return {
      actionKind: 'mcp_tool',
      action: { server, tool, args_sha256: argsSha },
      displayTitle: `MCP tool: ${server}/${tool}`,
      displaySummary: `Invoke ${server}/${tool} (args sha256:${argsSha.slice(0, 12)})`,
    };
  }

  const inputSha = sha256Hex(canonicalizeJcs({ tool: toolName, input: toolInput }));
  return {
    actionKind: 'permission',
    action: { capability: toolName, scope: `input_sha256:${inputSha}` },
    displayTitle: `Use tool: ${toolName}`,
    displaySummary: `Tool ${toolName} (input sha256:${inputSha.slice(0, 12)})`,
  };
}

/**
 * Supervisor-owned AF_UNIX hook & elicitation bridge for ClaudeCliDriver.
 */
export class ClaudeHookUdsBridge {
  readonly socketPath: string;
  readonly hookToken: string;
  readonly sessionId: string;

  private readonly opts: ClaudeHookBridgeOptions;
  private readonly targetId: string;
  private readonly workspaceHandle: string;
  private readonly leaseEpoch: number;
  private readonly workerIncarnationId: string;
  private readonly sanitizeOpts: RelayV2SanitizeOpts;
  private readonly hookTimeoutMs: number;
  private readonly server: NetServer;
  private readonly pendingHooks = new Map<string, PendingHookEntry>();
  private readonly resolvedRequestIds = new Set<string>();
  private readonly seenNonces = new Set<string>();
  private closed = false;

  private constructor(socketPath: string, hookToken: string, server: NetServer, opts: ClaudeHookBridgeOptions) {
    this.socketPath = socketPath;
    this.hookToken = hookToken;
    this.sessionId = opts.sessionId;
    this.opts = opts;
    this.targetId = opts.targetId ?? 'local-uds';
    this.workspaceHandle = opts.workspaceHandle ?? 'default';
    this.leaseEpoch = opts.leaseEpoch ?? 1;
    this.workerIncarnationId = opts.workerIncarnationId ?? 'winc_local';
    this.sanitizeOpts = {
      ...(opts.sanitizeOpts ?? {}),
      allowedWorkspaceRoots: opts.sanitizeOpts?.allowedWorkspaceRoots ?? [opts.workspaceRoot],
    };
    this.hookTimeoutMs = Math.max(50, opts.hookTimeoutMs ?? CLAUDE_HOOK_BRIDGE_DEFAULT_TIMEOUT_MS);
    this.server = server;
  }

  static async start(opts: ClaudeHookBridgeOptions): Promise<ClaudeHookUdsBridge> {
    const dir = pickShortUdsBaseDir(opts.env ?? process.env, opts.socketDir);
    const tag = createHash('sha256')
      .update(`${opts.sessionId}:${randomUUID()}`, 'utf8')
      .digest('hex')
      .slice(0, 12);
    const socketPath = join(dir, `ch-${tag}.sock`);
    if (Buffer.byteLength(socketPath, 'utf8') > RELAY_V2_MAX_UDS_PATH_BYTES) {
      throw new Error(`Claude hook UDS path exceeds ${RELAY_V2_MAX_UDS_PATH_BYTES} bytes: ${socketPath}`);
    }
    clearStaleSocket(socketPath);

    const hookToken = randomBytes(32).toString('hex');
    const server = netCreateServer();
    const bridge = new ClaudeHookUdsBridge(socketPath, hookToken, server, opts);

    server.on('connection', (socket) => bridge.handleConnection(socket));

    await new Promise<void>((resolveListen, rejectListen) => {
      const onError = (err: Error) => {
        server.off('listening', onListening);
        rejectListen(err);
      };
      const onListening = () => {
        server.off('error', onError);
        try {
          if (process.platform !== 'win32') chmodSync(socketPath, 0o600);
          assertPrivateWorkerSocket(socketPath, 'relay v2 claude hook socket');
          resolveListen();
        } catch (err) {
          server.close();
          rejectListen(err);
        }
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(socketPath);
    });

    return bridge;
  }

  getPendingCount(): number {
    return this.pendingHooks.size;
  }

  getPendingCanonicalHash(nativeRequestId: string): string | null {
    return this.pendingHooks.get(nativeRequestId)?.canonicalActionSha256 ?? null;
  }

  private recordNonce(nonce: string): boolean {
    if (this.seenNonces.has(nonce)) return false;
    if (this.seenNonces.size >= MAX_SEEN_NONCES) {
      const oldest = this.seenNonces.values().next().value;
      if (oldest !== undefined) this.seenNonces.delete(oldest);
    }
    this.seenNonces.add(nonce);
    return true;
  }

  private handleConnection(socket: NetSocket): void {
    if (this.closed) {
      socket.destroy();
      return;
    }
    if (this.opts.verifyPeerCred && !this.opts.verifyPeerCred(socket)) {
      writeHookResponseAndEnd(socket, buildPreToolUseResponse('deny', 'Peer credential rejected', 'peer_cred_rejected'));
      return;
    }

    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    const readTimer = setTimeout(() => {
      if (settled) return;
      settled = true;
      writeHookResponseAndEnd(socket, buildPreToolUseResponse('deny', 'Hook request read timeout', 'hook_read_timeout'));
    }, 10_000);
    readTimer.unref?.();

    const processFrame = (raw: string): void => {
      if (settled) return;
      settled = true;
      clearTimeout(readTimer);
      this.handleRawHookFrame(socket, raw);
    };

    socket.on('data', (chunk: Buffer) => {
      if (settled) return;
      totalBytes += chunk.length;
      if (totalBytes > CLAUDE_HOOK_BRIDGE_MAX_FRAME_BYTES) {
        settled = true;
        clearTimeout(readTimer);
        writeHookResponseAndEnd(socket, buildPreToolUseResponse('deny', 'Hook frame exceeded 64 KiB cap', 'frame_too_large'));
        return;
      }
      chunks.push(chunk);
      const nlIdx = chunk.indexOf(0x0a);
      if (nlIdx !== -1) {
        const joined = Buffer.concat(chunks).toString('utf8');
        const firstLine = joined.slice(0, joined.indexOf('\n')).trim();
        processFrame(firstLine);
      }
    });

    socket.on('end', () => {
      if (!settled && totalBytes > 0) {
        processFrame(Buffer.concat(chunks).toString('utf8').trim());
      }
    });

    socket.on('error', () => {
      clearTimeout(readTimer);
    });
  }

  private handleRawHookFrame(socket: NetSocket, raw: string): void {
    let req: ClaudeHookRequestWire;
    try {
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        writeHookResponseAndEnd(socket, buildPreToolUseResponse('deny', 'Invalid hook JSON payload', 'invalid_payload'));
        return;
      }
      req = parsed as ClaudeHookRequestWire;
    } catch { // silent-read-ok: invalid JSON fails closed immediately
      writeHookResponseAndEnd(socket, buildPreToolUseResponse('deny', 'Malformed hook JSON', 'invalid_json'));
      return;
    }

    const eventName: 'PreToolUse' | 'Elicitation' =
      req.hook_event_name === 'Elicitation' ? 'Elicitation' : 'PreToolUse';
    const failClosed = (reason: string, errorCode: string): void => {
      const resp =
        eventName === 'Elicitation'
          ? buildElicitationResponse('decline', { reason, errorCode })
          : buildPreToolUseResponse('deny', reason, errorCode);
      writeHookResponseAndEnd(socket, resp);
    };

    if (
      typeof req.hook_token !== 'string' ||
      !/^[0-9a-f]{64}$/.test(req.hook_token) ||
      !safeHexEqual(req.hook_token, this.hookToken)
    ) {
      failClosed('Hook token rejected', 'invalid_hook_token');
      return;
    }
    if (req.session_id !== this.sessionId) {
      failClosed('Hook session_id mismatch', 'session_id_mismatch');
      return;
    }
    if (typeof req.nonce !== 'string' || req.nonce.length < 8 || req.nonce.length > 128) {
      failClosed('Missing or invalid hook nonce', 'invalid_nonce');
      return;
    }
    if (!this.recordNonce(req.nonce)) {
      failClosed('Replayed hook nonce rejected', 'nonce_replayed');
      return;
    }
    if (req.hook_event_name !== 'PreToolUse' && req.hook_event_name !== 'Elicitation') {
      failClosed('Unsupported hook_event_name', 'unsupported_hook_event');
      return;
    }

    const candidateId =
      typeof req.native_request_id === 'string' && SAFE_REQ_ID_RE.test(req.native_request_id)
        ? req.native_request_id
        : typeof req.tool_use_id === 'string' && SAFE_REQ_ID_RE.test(req.tool_use_id)
          ? req.tool_use_id
          : typeof req.request_id === 'string' && SAFE_REQ_ID_RE.test(req.request_id)
            ? req.request_id
            : `hook_${sha256Hex(req.nonce).slice(0, 16)}`;

    if (this.resolvedRequestIds.has(candidateId)) {
      failClosed('Approval already resolved (once-only)', 'approval_already_resolved');
      return;
    }

    let mapped: ReturnType<typeof mapClaudeHookToApprovalAction>;
    let envelope: ReturnType<typeof computeCanonicalApprovalEnvelope>;
    try {
      mapped = mapClaudeHookToApprovalAction(req, this.opts.workspaceRoot, this.sanitizeOpts);
      envelope = computeCanonicalApprovalEnvelope({
        session_id: this.sessionId,
        target_id: this.targetId,
        workspace_handle: this.workspaceHandle,
        lease_epoch: this.leaseEpoch,
        worker_incarnation_id: this.workerIncarnationId,
        native_request_id: candidateId,
        action_kind: mapped.actionKind,
        action: mapped.action,
        sanitizeOpts: this.sanitizeOpts,
      });
    } catch (err) {
      failClosed(
        `Approval canonicalization failed: ${err instanceof Error ? err.message : String(err)}`,
        'canonicalization_failed',
      );
      return;
    }

    const existing = this.pendingHooks.get(candidateId);
    if (existing) {
      if (!safeHexEqual(existing.canonicalActionSha256, envelope.canonical_action_sha256)) {
        this.opts.onConflict?.({ native_request_id: candidateId, reason: 'approval_conflict' });
        failClosed('Conflicting canonical action hash for native_request_id', 'approval_conflict');
        return;
      }
      // Identical replay on reconnect: attach socket to existing pending approval (deduplicated).
      existing.sockets.add(socket);
      socket.once('close', () => existing.sockets.delete(socket));
      return;
    }

    const expiresAt = new Date(Date.now() + this.hookTimeoutMs).toISOString();
    const sockets = new Set<NetSocket>([socket]);
    const timer = setTimeout(() => {
      const cur = this.pendingHooks.get(candidateId);
      if (!cur) return;
      this.pendingHooks.delete(candidateId);
      this.resolvedRequestIds.add(candidateId);
      const timeoutResp =
        eventName === 'Elicitation'
          ? buildElicitationResponse('decline', { reason: 'Approval timed out', errorCode: 'approval_timeout' })
          : buildPreToolUseResponse('deny', 'Approval timed out', 'approval_timeout');
      for (const s of cur.sockets) writeHookResponseAndEnd(s, timeoutResp);
      cur.sockets.clear();
      this.opts.onApprovalExpired?.({ native_request_id: candidateId, reason: 'approval_timeout' });
    }, this.hookTimeoutMs);
    timer.unref?.();

    const entry: PendingHookEntry = {
      nativeRequestId: candidateId,
      hookEventName: eventName,
      actionKind: mapped.actionKind,
      canonicalActionSha256: envelope.canonical_action_sha256,
      sockets,
      timer,
    };
    this.pendingHooks.set(candidateId, entry);
    socket.once('close', () => entry.sockets.delete(socket));

    this.opts.onApprovalRequest({
      hook_event_name: eventName,
      native_request_id: candidateId,
      action_kind: mapped.actionKind,
      action: envelope.action,
      canonical_action_sha256: envelope.canonical_action_sha256,
      display_title: mapped.displayTitle,
      display_summary: mapped.displaySummary,
      expires_at: expiresAt,
      ...(mapped.formSchema ? { form_schema: mapped.formSchema } : {}),
      ...(mapped.urlTarget ? { url_target: mapped.urlTarget } : {}),
      ...(typeof req.turn_id === 'string' ? { turn_id: req.turn_id } : {}),
      ...(typeof req.item_id === 'string' ? { item_id: req.item_id } : {}),
    });
  }

  /**
   * Resolve a live pending hook request strictly once-only, re-verifying
   * canonical_action_sha256 via constant-time safeHexEqual before approving.
   */
  resolveApproval(input: RelayV2ApprovalResolveInput): RelayV2ApprovalResolveOutcome {
    const decision: RelayV2ApprovalDecision = input.decision;
    if (decision === 'allow_session') {
      return { ok: false, error: 'once_only_approvals_required' };
    }

    const pending = this.pendingHooks.get(input.nativeRequestId);
    if (!pending) {
      return {
        ok: false,
        error: this.resolvedRequestIds.has(input.nativeRequestId)
          ? 'approval_already_resolved'
          : 'approval_request_not_pending',
      };
    }

    const isApprove = decision === 'approve' || decision === 'allow_once';
    if (isApprove) {
      if (
        typeof input.canonicalActionSha256 !== 'string' ||
        !/^[0-9a-f]{64}$/.test(input.canonicalActionSha256) ||
        !safeHexEqual(input.canonicalActionSha256, pending.canonicalActionSha256)
      ) {
        return { ok: false, error: 'canonical_action_sha256_mismatch' };
      }
    } else if (input.canonicalActionSha256 !== undefined) {
      if (
        typeof input.canonicalActionSha256 !== 'string' ||
        !/^[0-9a-f]{64}$/.test(input.canonicalActionSha256) ||
        !safeHexEqual(input.canonicalActionSha256, pending.canonicalActionSha256)
      ) {
        return { ok: false, error: 'canonical_action_sha256_mismatch' };
      }
    }

    clearTimeout(pending.timer);
    this.pendingHooks.delete(input.nativeRequestId);
    this.resolvedRequestIds.add(input.nativeRequestId);

    let resp: ClaudeHookResponseWire;
    if (pending.hookEventName === 'Elicitation') {
      resp = isApprove
        ? buildElicitationResponse('accept', {
            content: input.formValues ?? {},
            reason: input.note ?? 'Approved once via GBrain Agent Relay v2',
          })
        : buildElicitationResponse('decline', {
            reason: input.note ?? 'Denied via GBrain Agent Relay v2',
          });
    } else {
      resp = isApprove
        ? buildPreToolUseResponse('allow', input.note ?? 'Approved once via GBrain Agent Relay v2')
        : buildPreToolUseResponse('deny', input.note ?? 'Denied via GBrain Agent Relay v2');
    }

    let delivered = 0;
    for (const s of pending.sockets) {
      if (writeHookResponseAndEnd(s, resp)) delivered++;
    }
    pending.sockets.clear();
    if (delivered === 0) {
      return { ok: false, error: 'approval_transport_gone' };
    }
    return { ok: true };
  }

  cancelAllPending(reason = 'session_interrupted'): void {
    for (const [reqId, pending] of this.pendingHooks) {
      clearTimeout(pending.timer);
      this.pendingHooks.delete(reqId);
      this.resolvedRequestIds.add(reqId);
      const resp =
        pending.hookEventName === 'Elicitation'
          ? buildElicitationResponse('decline', { reason, errorCode: reason })
          : buildPreToolUseResponse('deny', reason, reason);
      for (const s of pending.sockets) writeHookResponseAndEnd(s, resp);
      pending.sockets.clear();
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.cancelAllPending('bridge_closed');
    await new Promise<void>((resolveClose) => {
      try {
        this.server.close(() => resolveClose());
      } catch { // silent-read-ok: server already closed
        resolveClose();
      }
    });
    clearStaleSocket(this.socketPath);
  }
}

/**
 * Zero-dep AF_UNIX client helper used by supervisor hook shims and tests to
 * perform a single PreToolUse / Elicitation round-trip over ClaudeHookUdsBridge.
 */
export async function sendClaudeHookUdsRequest(
  socketPath: string,
  payload: ClaudeHookRequestWire,
  opts: { timeoutMs?: number } = {},
): Promise<ClaudeHookResponseWire> {
  assertPrivateWorkerSocket(socketPath, 'relay v2 claude hook socket');
  const timeoutMs = Math.max(200, opts.timeoutMs ?? 30_000);
  return await new Promise<ClaudeHookResponseWire>((resolveReq, rejectReq) => {
    const socket = netConnect(socketPath);
    const chunks: Buffer[] = [];
    let total = 0;
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      socket.destroy();
      rejectReq(new Error(`Claude hook UDS request timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    timer.unref?.();

    const finish = (err: Error | null, resp?: ClaudeHookResponseWire): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket.destroy();
      if (err) rejectReq(err);
      else resolveReq(resp!);
    };

    socket.once('connect', () => {
      socket.write(JSON.stringify(payload) + '\n');
    });

    socket.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > CLAUDE_HOOK_BRIDGE_MAX_FRAME_BYTES) {
        finish(new Error('Claude hook UDS response exceeded 64 KiB'));
        return;
      }
      chunks.push(chunk);
      const joined = Buffer.concat(chunks).toString('utf8');
      const nl = joined.indexOf('\n');
      if (nl !== -1) {
        try {
          finish(null, JSON.parse(joined.slice(0, nl)) as ClaudeHookResponseWire);
        } catch (err) {
          finish(err instanceof Error ? err : new Error(String(err)));
        }
      }
    });

    socket.once('end', () => {
      if (done) return;
      try {
        const raw = Buffer.concat(chunks).toString('utf8').trim();
        finish(null, JSON.parse(raw) as ClaudeHookResponseWire);
      } catch (err) {
        finish(err instanceof Error ? err : new Error(String(err)));
      }
    });

    socket.once('error', (err) => finish(err));
  });
}

// ── Read-Only Supervisor CLAUDE_CONFIG_DIR Manager ───────────────────────────

export interface SupervisorClaudeConfigHandle {
  configDir: string;
  settingsPath: string;
  hooksSettingsPath: string;
  mcpConfigPath: string;
  bridgeClientConfigPath: string | null;
  cleanup: () => void;
}

export interface PrepareSupervisorClaudeConfigOptions {
  sessionId: string;
  baseDir?: string;
  /** Optional durable workspace-scoped projects directory symlinked at CLAUDE_CONFIG_DIR/projects so --resume finds transcripts across read-only session dirs. */
  projectsDir?: string;
  env?: Record<string, string | undefined>;
  bare?: boolean;
  apiKeyHelper?: string;
  hookBridge?: {
    socketPath: string;
    hookToken: string;
    hookCommand?: string;
    hookTimeoutMs?: number;
  };
  mcpServers?: Record<string, Record<string, unknown>>;
}

function shellSingleQuote(value: string): string {
  return "'" + value.replace(/'/g, "'\\''") + "'";
}

/**
 * Resolve an executable absolute command line for Claude Code's PreToolUse and
 * Elicitation hook commands using the current gbrain CLI or compiled binary.
 */
export function resolveDefaultClaudeHookCommand(bridgeClientConfigPath: string): string {
  const execBase = basename(process.execPath).toLowerCase();
  const isScriptRuntime =
    execBase === 'bun' || execBase === 'bun.exe' || execBase === 'node' || execBase === 'node.exe';
  if (isScriptRuntime) {
    try {
      const cliEntry = fileURLToPath(new URL('../../cli.ts', import.meta.url));
      if (existsSync(cliEntry)) {
        return `${shellSingleQuote(process.execPath)} ${shellSingleQuote(cliEntry)} relay hook-bridge --config ${shellSingleQuote(bridgeClientConfigPath)}`;
      }
    } catch { // silent-read-ok: fallback to compiled execPath launcher
    }
  }
  const execPath = process.execPath;
  const norm = execPath.replace(/\\/g, '/');
  const suffix = '/install/global/node_modules/gbrain/.gbrain-bytecode/gbrain';
  let stableExec = execPath;
  if (norm.endsWith(suffix)) {
    const candidate = join(norm.slice(0, -suffix.length), 'bin', 'gbrain');
    try {
      if (lstatSync(candidate).isSymbolicLink() && existsSync(candidate)) stableExec = candidate;
    } catch { // silent-read-ok: fall back to process.execPath when bin/gbrain symlink is absent
    }
  }
  return `${shellSingleQuote(stableExec)} relay hook-bridge --config ${shellSingleQuote(bridgeClientConfigPath)}`;
}

/**
 * Create a supervisor-owned read-only CLAUDE_CONFIG_DIR (mode 0500, files 0400)
 * containing strict empty allow-rules, supervisor PreToolUse + Elicitation hooks,
 * and an explicit --strict-mcp-config file so planted repo-local
 * .claude/settings.local.json, .claude/settings.json, or .mcp.json can never
 * bypass approval mediation or inject unauthorized MCP servers.
 */
export function prepareSupervisorClaudeConfig(
  opts: PrepareSupervisorClaudeConfigOptions,
): SupervisorClaudeConfigHandle {
  const parent = pickShortUdsBaseDir(opts.env ?? process.env, opts.baseDir);
  const tag = createHash('sha256')
    .update(`${opts.sessionId}:${randomUUID()}`, 'utf8')
    .digest('hex')
    .slice(0, 12);
  const configDir = join(parent, `cc-${tag}`);
  mkdirSync(configDir, { recursive: true, mode: 0o700 });

  const settingsPath = join(configDir, 'settings.json');
  const hooksSettingsPath = join(configDir, 'hooks-settings.json');
  const mcpConfigPath = join(configDir, 'mcp-config.json');
  let bridgeClientConfigPath: string | null = null;

  const apiKeyHelperVal =
    !opts.bare && typeof opts.apiKeyHelper === 'string' && opts.apiKeyHelper.trim().length > 0
      ? opts.apiKeyHelper.trim()
      : undefined;
  const baseSettings = {
    permissions: {
      allow: [] as string[],
      deny: [] as string[],
    },
    enableAllProjectMcpServers: false,
    ...(apiKeyHelperVal ? { apiKeyHelper: apiKeyHelperVal } : {}),
  };
  writeFileSync(settingsPath, JSON.stringify(baseSettings, null, 2) + '\n', { mode: 0o600 });

  const mcpDoc = {
    mcpServers: opts.mcpServers ?? {},
  };
  writeFileSync(mcpConfigPath, JSON.stringify(mcpDoc, null, 2) + '\n', { mode: 0o600 });

  if (!opts.bare && opts.hookBridge) {
    const effectiveHookTimeoutMs =
      typeof opts.hookBridge.hookTimeoutMs === 'number' && Number.isFinite(opts.hookBridge.hookTimeoutMs)
        ? Math.max(100, Math.floor(opts.hookBridge.hookTimeoutMs))
        : CLAUDE_HOOK_BRIDGE_DEFAULT_TIMEOUT_MS;
    const hookEntryTimeoutSec = Math.ceil((effectiveHookTimeoutMs + 10_000) / 1000);
    bridgeClientConfigPath = join(configDir, 'bridge-client.json');
    writeFileSync(
      bridgeClientConfigPath,
      JSON.stringify(
        {
          socket_path: opts.hookBridge.socketPath,
          session_id: opts.sessionId,
          hook_token: opts.hookBridge.hookToken,
          hook_timeout_ms: effectiveHookTimeoutMs,
        },
        null,
        2,
      ) + '\n',
      { mode: 0o600 },
    );

    const hookCommand =
      opts.hookBridge.hookCommand ?? resolveDefaultClaudeHookCommand(bridgeClientConfigPath);

    const hooksSettings = {
      permissions: {
        allow: [] as string[],
        deny: [] as string[],
      },
      enableAllProjectMcpServers: false,
      ...(apiKeyHelperVal ? { apiKeyHelper: apiKeyHelperVal } : {}),
      hooks: {
        PreToolUse: [
          {
            matcher: '.*',
            hooks: [{ type: 'command', command: hookCommand, timeout: hookEntryTimeoutSec }],
          },
        ],
        Elicitation: [
          {
            matcher: '.*',
            hooks: [{ type: 'command', command: hookCommand, timeout: hookEntryTimeoutSec }],
          },
        ],
      },
    };
    writeFileSync(hooksSettingsPath, JSON.stringify(hooksSettings, null, 2) + '\n', { mode: 0o600 });
  } else {
    writeFileSync(hooksSettingsPath, JSON.stringify(baseSettings, null, 2) + '\n', { mode: 0o600 });
  }

  if (opts.projectsDir) {
    mkdirSync(opts.projectsDir, { recursive: true, mode: 0o700 });
    if (process.platform !== 'win32') chmodSync(opts.projectsDir, 0o700);
    symlinkSync(opts.projectsDir, join(configDir, 'projects'), process.platform === 'win32' ? 'junction' : 'dir');
  }

  if (process.platform !== 'win32') {
    for (const f of [settingsPath, hooksSettingsPath, mcpConfigPath, bridgeClientConfigPath]) {
      if (f && existsSync(f)) chmodSync(f, 0o400);
    }
    chmodSync(configDir, 0o500);
  }

  let cleaned = false;
  const cleanup = (): void => {
    if (cleaned) return;
    cleaned = true;
    try {
      if (!existsSync(configDir)) return;
      if (process.platform !== 'win32') {
        chmodSync(configDir, 0o700);
        for (const entry of readdirSync(configDir)) {
          const entryPath = join(configDir, entry);
          try {
            const st = lstatSync(entryPath);
            if (!st.isSymbolicLink()) chmodSync(entryPath, 0o600);
          } catch { // silent-read-ok: best-effort restore before rmSync
          }
        }
      }
      rmSync(configDir, { recursive: true, force: true });
    } catch { // silent-read-ok: best-effort cleanup of temp supervisor config dir
    }
  };

  return {
    configDir,
    settingsPath,
    hooksSettingsPath,
    mcpConfigPath,
    bridgeClientConfigPath,
    cleanup,
  };
}

// ── Optional Zero-Dep claude/channel Stdio Notification Helpers ──────────────

export interface ClaudeChannelNotification {
  jsonrpc: '2.0';
  method: 'notifications/claude/channel';
  params: {
    content: string;
    meta: Record<string, string>;
  };
}

/**
 * Build a sanitized opt-in `notifications/claude/channel` JSON-RPC message
 * for bridging inbound relay messages into Claude Code's channel protocol.
 */
export function buildClaudeChannelNotification(
  content: string,
  meta: Record<string, string> = {},
  sanitizeOpts: RelayV2SanitizeOpts = {},
): { ok: true; notification: ClaudeChannelNotification } | { ok: false; reason: string } {
  const san = relayV2Sanitize({ content, meta }, sanitizeOpts);
  if (!san.ok) {
    return { ok: false, reason: san.reason };
  }
  const clean = san.value as { content: string; meta: Record<string, string> };
  const safeMeta: Record<string, string> = {};
  for (const [k, v] of Object.entries(clean.meta ?? {})) {
    if (typeof v === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(k)) {
      safeMeta[k] = v.slice(0, 512);
    }
  }
  return {
    ok: true,
    notification: {
      jsonrpc: '2.0',
      method: 'notifications/claude/channel',
      params: {
        content: String(clean.content ?? ''),
        meta: safeMeta,
      },
    },
  };
}

export function parseClaudeChannelNotification(
  line: string,
): ClaudeChannelNotification | null {
  try {
    const parsed = JSON.parse(line) as Record<string, unknown>;
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      parsed.jsonrpc !== '2.0' ||
      parsed.method !== 'notifications/claude/channel'
    ) {
      return null;
    }
    const params = parsed.params as Record<string, unknown> | undefined;
    if (!params || typeof params.content !== 'string') return null;
    const rawMeta =
      params.meta && typeof params.meta === 'object' && !Array.isArray(params.meta)
        ? (params.meta as Record<string, unknown>)
        : {};
    const meta: Record<string, string> = {};
    for (const [k, v] of Object.entries(rawMeta)) {
      if (typeof v === 'string') meta[k] = v;
    }
    return {
      jsonrpc: '2.0',
      method: 'notifications/claude/channel',
      params: { content: params.content, meta },
    };
  } catch { // silent-read-ok: malformed channel notification returns null
    return null;
  }
}

/**
 * Executable hook-bridge client invoked by Claude Code's PreToolUse and
 * Elicitation hooks (`gbrain relay hook-bridge --config <bridge-client.json>`).
 * Always returns a valid Claude hook JSON payload and fails closed on any error.
 */
export async function runClaudeHookBridgeCli(opts: {
  configPath?: string;
  stdinText: string;
  env?: Record<string, string | undefined>;
  timeoutMs?: number;
}): Promise<ClaudeHookResponseWire> {
  const env = opts.env ?? process.env;
  let parsed: Record<string, unknown>;
  try {
    const raw = JSON.parse(opts.stdinText);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return buildPreToolUseResponse('deny', 'Hook stdin must be a JSON object', 'invalid_hook_stdin');
    }
    parsed = raw as Record<string, unknown>;
  } catch { // silent-read-ok: malformed hook stdin fails closed
    return buildPreToolUseResponse('deny', 'Malformed hook stdin JSON', 'invalid_hook_stdin');
  }

  const eventName: 'PreToolUse' | 'Elicitation' =
    parsed.hook_event_name === 'Elicitation' ? 'Elicitation' : 'PreToolUse';
  const failClosed = (reason: string, errorCode: string): ClaudeHookResponseWire =>
    eventName === 'Elicitation'
      ? buildElicitationResponse('decline', { reason, errorCode })
      : buildPreToolUseResponse('deny', reason, errorCode);

  const cfgPath =
    opts.configPath?.trim() ||
    (env.CLAUDE_CONFIG_DIR ? join(env.CLAUDE_CONFIG_DIR, 'bridge-client.json') : '');
  if (!cfgPath || !existsSync(cfgPath)) {
    return failClosed('Missing bridge-client.json config', 'missing_bridge_config');
  }

  let cfg: { socket_path?: unknown; session_id?: unknown; hook_token?: unknown; hook_timeout_ms?: unknown };
  try {
    cfg = JSON.parse(readFileSync(cfgPath, 'utf8')) as {
      socket_path?: unknown;
      session_id?: unknown;
      hook_token?: unknown;
      hook_timeout_ms?: unknown;
    };
  } catch { // silent-read-ok: unreadable bridge config fails closed
    return failClosed('Unreadable bridge-client.json config', 'invalid_bridge_config');
  }
  if (
    typeof cfg.socket_path !== 'string' ||
    typeof cfg.session_id !== 'string' ||
    typeof cfg.hook_token !== 'string'
  ) {
    return failClosed('Incomplete bridge-client.json config', 'invalid_bridge_config');
  }
  const configuredTimeoutMs =
    typeof cfg.hook_timeout_ms === 'number' && Number.isFinite(cfg.hook_timeout_ms) && cfg.hook_timeout_ms > 0
      ? Math.min(3_600_000, Math.max(100, Math.floor(cfg.hook_timeout_ms)))
      : CLAUDE_HOOK_BRIDGE_DEFAULT_TIMEOUT_MS;

  const wireReq: ClaudeHookRequestWire = {
    hook_token: cfg.hook_token,
    session_id: cfg.session_id,
    nonce: randomBytes(16).toString('hex'),
    hook_event_name: eventName,
    ...(typeof parsed.native_request_id === 'string' ? { native_request_id: parsed.native_request_id } : {}),
    ...(typeof parsed.tool_use_id === 'string' ? { tool_use_id: parsed.tool_use_id } : {}),
    ...(typeof parsed.request_id === 'string' ? { request_id: parsed.request_id } : {}),
    ...(typeof parsed.tool_name === 'string' ? { tool_name: parsed.tool_name } : {}),
    ...(parsed.tool_input && typeof parsed.tool_input === 'object' && !Array.isArray(parsed.tool_input)
      ? { tool_input: parsed.tool_input as Record<string, unknown> }
      : {}),
    ...(typeof parsed.cwd === 'string' ? { cwd: parsed.cwd } : {}),
    ...(parsed.elicitation_mode === 'form' || parsed.elicitation_mode === 'url'
      ? { elicitation_mode: parsed.elicitation_mode }
      : {}),
    ...(parsed.mode === 'form' || parsed.mode === 'url' ? { mode: parsed.mode } : {}),
    ...(parsed.requested_schema && typeof parsed.requested_schema === 'object' && !Array.isArray(parsed.requested_schema)
      ? { requested_schema: parsed.requested_schema as Record<string, unknown> }
      : {}),
    ...(parsed.form_schema && typeof parsed.form_schema === 'object' && !Array.isArray(parsed.form_schema)
      ? { form_schema: parsed.form_schema as Record<string, unknown> }
      : {}),
    ...(typeof parsed.url === 'string' ? { url: parsed.url } : {}),
    ...(typeof parsed.url_https === 'string' ? { url_https: parsed.url_https } : {}),
    ...(typeof parsed.registrable_domain === 'string' ? { registrable_domain: parsed.registrable_domain } : {}),
    ...(typeof parsed.message === 'string' ? { message: parsed.message } : {}),
    ...(typeof parsed.turn_id === 'string' ? { turn_id: parsed.turn_id } : {}),
    ...(typeof parsed.item_id === 'string' ? { item_id: parsed.item_id } : {}),
  };

  try {
    return await sendClaudeHookUdsRequest(
      cfg.socket_path,
      wireReq,
      { timeoutMs: opts.timeoutMs ?? configuredTimeoutMs + 5_000 },
    );
  } catch (err) {
    return failClosed(
      `Hook bridge transport failed: ${err instanceof Error ? err.message : String(err)}`,
      'bridge_transport_failed',
    );
  }
}
