/**
 * Worker daemon client, mode-0600 worker-v2.config.json repo/profile manager,
 * local UDS + remote HTTPS/Tailnet RPC transport, wall-clock self-fence monitor
 * (5s heartbeat / 20s self-fence < 30s lease TTL), and ACP command executor for
 * GBrain Agent Relay v2 (Sections 5.1, 5.4, 7.1–7.3, 9.2).
 *
 * Strictly engine-free; zero imports from src/relay/** or external npm deps.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { signRelayV2Ed25519Request } from './auth.ts';
import { RelayV2DriverRegistry, type EcosystemDriversConfig } from './drivers/registry.ts';
import type {
  RelayV2DriverApprovalEvent,
  RelayV2DriverDescriptor,
  RelayV2DriverEmittedEvent,
  RelayV2ManagedSession,
} from './drivers/stream-helpers.ts';
import {
  assertWorktreeRootOutsideRelayDir,
  resolveDefaultRelayV2ConfigPath,
  resolveDefaultRelayV2Dir,
  resolveDefaultRelayV2SecretPath,
} from './paths.ts';
import {
  execWorkerReconcile,
  handleManagedSessionExit,
  reattachDetachedGatewaySession,
  type DetachedSessionMeta,
} from './worker-recovery.ts';
import {
  execWorkerHandoffAbort,
  execWorkerHandoffActivate,
  execWorkerHandoffExport,
  execWorkerHandoffStage,
  type ActivatedHandoffEntry,
  type ActiveFenceCHandoffEntry,
  type HandoffWorkerContext,
  type StagedHandoffEntry,
} from './handoff-worker.ts';
import { resolveSessionWorktree, validatePinnedGitRemoteUrl, validateRemoteName } from './handoff-git.ts';
import { relayV2Sanitize, type RelayV2SanitizeOpts } from './sanitize.ts';
import { sha256Hex } from './store-rows.ts';
import type {
  RelayV2ApprovalDecision,
  RelayV2ArtifactKind,
  RelayV2IsolationLevel,
  RelayV2TargetKind,
  RelayV2WorkerTrustTier,
} from './types.ts';
import {
  RELAY_V2_LOCAL_UDS_TARGET_ID,
  readPrivateWorkerSecretFile,
  resolveWorkerUdsPath,
  sendWorkerUdsRequest,
} from './worker-uds.ts';

import {
  RELAY_V2_WORKER_HEARTBEAT_INTERVAL_MS,
  RELAY_V2_WORKER_SELF_FENCE_MS,
  WorkerSelfFenceMonitor,
  type SelfFenceMonitorOptions,
} from './worker-self-fence.ts';
export {
  RELAY_V2_WORKER_HEARTBEAT_INTERVAL_MS,
  RELAY_V2_WORKER_SELF_FENCE_MS,
  WorkerSelfFenceMonitor,
  type SelfFenceMonitorOptions,
};
export const RELAY_V2_WORKER_PULL_WAIT_MS = 15_000;
export const RELAY_V2_ARTIFACT_CHUNK_BYTES = 200 * 1024;

const REPO_HANDLE_RE = /^[A-Za-z0-9._-]{1,64}$/;

// ── Mode-0600 worker-v2.config.json Repo/Profile Store ───────────────────────

export interface WorkerRepoEntry {
  handle: string;
  root: string;
  description?: string;
  pinned_push_remotes?: Record<string, string>;
  added_at: string;
}

export interface WorkerMcpPassthroughProfile {
  mcp_url: string;
  extra_allowed_env_keys?: string[];
}

export interface WorkerV2Config {
  version: 1;
  target_id?: string;
  label?: string;
  isolation_level?: RelayV2IsolationLevel;
  trust_tier?: RelayV2WorkerTrustTier;
  can_enforce_approvals?: boolean;
  experimental_acp_v2?: boolean;
  enabled_drivers?: string[];
  enable_codex_app_server?: boolean;
  codex_app_server_schema_hashes?: string[];
  claude_bare?: boolean;
  ecosystem_drivers?: EcosystemDriversConfig;
  repos: Record<string, WorkerRepoEntry>;
  mcp_passthrough_profiles?: Record<string, WorkerMcpPassthroughProfile>;
}

export function resolveWorkerConfigPath(env: Record<string, string | undefined> = process.env): string {
  return resolveDefaultRelayV2ConfigPath(env);
}

function ensurePrivateConfigDir(dir: string): void {
  const existed = existsSync(dir);
  if (!existed) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const lst = lstatSync(dir);
  if (lst.isSymbolicLink() || !lst.isDirectory()) {
    throw new Error(`Refusing non-directory or symlink config directory: ${dir}`);
  }
  if (process.platform !== 'win32') {
    if (typeof process.getuid === 'function' && lst.uid !== process.getuid()) {
      throw new Error(`Refusing config directory owned by uid ${lst.uid}: ${dir}`);
    }
    const mode = lst.mode & 0o777;
    if ((mode & 0o077) !== 0) {
      if (existed) {
        throw new Error(`Refusing existing loose-mode (${mode.toString(8)}) config directory ${dir}; expected 0700`);
      }
      chmodSync(dir, 0o700);
    }
  }
}

export function loadWorkerConfig(
  opts: { configPath?: string; env?: Record<string, string | undefined> } = {},
): WorkerV2Config {
  const configPath = opts.configPath ?? resolveWorkerConfigPath(opts.env);
  if (!existsSync(configPath)) {
    return { version: 1, repos: {} };
  }
  const noFollow = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;
  let rawJson: string;
  const fd = openSync(configPath, fsConstants.O_RDONLY | noFollow);
  try {
    const lst = fstatSync(fd);
    if (!lst.isFile()) throw new Error(`Refusing non-regular worker config file: ${configPath}`);
    if (process.platform !== 'win32') {
      if (lst.nlink > 1) throw new Error(`Refusing hardlinked worker config file (nlink=${lst.nlink}): ${configPath}`);
      if ((lst.mode & 0o077) !== 0) throw new Error(`Refusing loose permissions (${(lst.mode & 0o777).toString(8)}) on ${configPath}; expected 0600`);
      if (typeof process.getuid === 'function' && lst.uid !== process.getuid()) throw new Error(`Refusing worker config owned by uid ${lst.uid}: ${configPath}`);
    }
    rawJson = readFileSync(fd, 'utf8');
  } finally {
    closeSync(fd);
  }
  const parsed = JSON.parse(rawJson) as Partial<WorkerV2Config>;
  return {
    version: 1,
    target_id: typeof parsed.target_id === 'string' ? parsed.target_id : undefined,
    label: typeof parsed.label === 'string' ? parsed.label : undefined,
    isolation_level: parsed.isolation_level,
    trust_tier: parsed.trust_tier,
    can_enforce_approvals: parsed.can_enforce_approvals,
    experimental_acp_v2: parsed.experimental_acp_v2,
    enabled_drivers: Array.isArray(parsed.enabled_drivers)
      ? parsed.enabled_drivers
          .filter((d): d is string => typeof d === 'string' && d.trim().length > 0)
          .map((d) => d.trim())
      : undefined,
    enable_codex_app_server: typeof parsed.enable_codex_app_server === 'boolean' ? parsed.enable_codex_app_server : undefined,
    codex_app_server_schema_hashes: Array.isArray(parsed.codex_app_server_schema_hashes)
      ? parsed.codex_app_server_schema_hashes.filter((h): h is string => typeof h === 'string')
      : undefined,
    claude_bare: typeof parsed.claude_bare === 'boolean' ? parsed.claude_bare : undefined,
    ecosystem_drivers: parsed.ecosystem_drivers && typeof parsed.ecosystem_drivers === 'object' ? { ...parsed.ecosystem_drivers } : undefined,
    repos: parsed.repos && typeof parsed.repos === 'object' ? { ...parsed.repos } : {},
    mcp_passthrough_profiles:
      parsed.mcp_passthrough_profiles && typeof parsed.mcp_passthrough_profiles === 'object'
        ? { ...parsed.mcp_passthrough_profiles }
        : undefined,
  };
}

export function saveWorkerConfig(
  config: WorkerV2Config,
  opts: { configPath?: string; env?: Record<string, string | undefined> } = {},
): string {
  const configPath = opts.configPath ?? resolveWorkerConfigPath(opts.env);
  ensurePrivateConfigDir(dirname(configPath));
  const tmpPath = `${configPath}.tmp.${process.pid}.${randomBytes(6).toString('hex')}`;
  const payload = JSON.stringify(config, null, 2) + '\n';
  const flags =
    fsConstants.O_WRONLY |
    fsConstants.O_CREAT |
    fsConstants.O_EXCL |
    (typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0);
  const fd = openSync(tmpPath, flags, 0o600);
  try {
    writeFileSync(fd, payload, 'utf8');
  } finally {
    closeSync(fd);
  }
  if (process.platform !== 'win32') {
    chmodSync(tmpPath, 0o600);
  }
  try {
    renameSync(tmpPath, configPath);
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch { // silent-read-ok: best-effort cleanup of temp config
    }
    throw err;
  }
  return configPath;
}

export function addWorkerRepo(
  handle: string,
  rawRoot: string,
  opts: { description?: string; pinnedPushRemotes?: Record<string, string>; allowLoopbackHttpForTest?: boolean; configPath?: string; env?: Record<string, string | undefined> } = {},
): WorkerRepoEntry {
  const cleanHandle = handle.trim();
  if (!REPO_HANDLE_RE.test(cleanHandle)) throw new Error(`Invalid repo handle '${handle}': must match [A-Za-z0-9._-]{1,64}`);
  const absRoot = realpathSync(resolve(rawRoot));
  if (!statSync(absRoot).isDirectory()) throw new Error(`Repo path is not a directory: ${absRoot}`);
  assertWorktreeRootOutsideRelayDir(absRoot, resolveDefaultRelayV2Dir(opts.env));
  let pinned: Record<string, string> | undefined;
  if (opts.pinnedPushRemotes) {
    pinned = {};
    for (const [rName, rUrl] of Object.entries(opts.pinnedPushRemotes)) {
      if (!validateRemoteName(rName)) throw new Error(`Invalid git remote name '${rName}'`);
      const v = validatePinnedGitRemoteUrl(rUrl);
      if (!v.ok) throw new Error(`Invalid pinned push remote '${rName}': ${v.reason}`);
      if (v.allowLoopbackHttp && !opts.allowLoopbackHttpForTest) {
        throw new Error(`Refusing plaintext loopback HTTP git remote '${rName}' outside tests; use https:// or SSH`);
      }
      pinned[rName] = rUrl.trim();
    }
  }
  const cfg = loadWorkerConfig(opts);
  const entry: WorkerRepoEntry = {
    handle: cleanHandle,
    root: absRoot,
    ...(opts.description ? { description: opts.description } : {}),
    ...(pinned && Object.keys(pinned).length > 0 ? { pinned_push_remotes: pinned } : {}),
    added_at: new Date().toISOString(),
  };
  cfg.repos[cleanHandle] = entry;
  saveWorkerConfig(cfg, opts);
  return entry;
}

export function removeWorkerRepo(
  handle: string,
  opts: { configPath?: string; env?: Record<string, string | undefined> } = {},
): boolean {
  const cfg = loadWorkerConfig(opts);
  if (!Object.prototype.hasOwnProperty.call(cfg.repos, handle)) {
    return false;
  }
  delete cfg.repos[handle];
  saveWorkerConfig(cfg, opts);
  return true;
}

export function listWorkerRepos(
  opts: { configPath?: string; env?: Record<string, string | undefined> } = {},
): WorkerRepoEntry[] {
  const cfg = loadWorkerConfig(opts);
  return Object.values(cfg.repos).sort((a, b) => a.handle.localeCompare(b.handle));
}

// ── Worker RPC Client (Local UDS + Remote HTTPS/Tailnet) ─────────────────────

export type WorkerRpcTransportConfig =
  | {
      mode: 'uds';
      socketPath: string;
      bearerToken: string;
      audience?: string;
    }
  | {
      mode: 'http';
      baseUrl: string;
      audience?: string;
      bearerToken?: string;
      ed25519?: {
        grantId: string;
        privateKeyPem: string;
      };
    };

export interface WorkerRpcCallResult<T = Record<string, unknown>> {
  ok: boolean;
  status: number;
  data: T;
}

const LOOPBACK_URL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

function assertSafeWorkerCoreUrl(rawUrl: string): void {
  const parsed = new URL(rawUrl);
  if (parsed.protocol === 'https:') return;
  if (parsed.protocol === 'http:' && LOOPBACK_URL_HOSTS.has(parsed.hostname.toLowerCase())) return;
  throw new Error(`Refusing insecure non-loopback worker core URL '${parsed.origin}'; HTTPS is required`);
}

export class RelayV2WorkerRpcClient {
  private readonly cfg: WorkerRpcTransportConfig;

  constructor(cfg: WorkerRpcTransportConfig) {
    if (cfg.mode === 'http') {
      assertSafeWorkerCoreUrl(cfg.baseUrl);
    }
    this.cfg = cfg;
  }

  async post<T = Record<string, unknown>>(
    routeSuffix: string,
    payload: Record<string, unknown>,
    opts: { timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<WorkerRpcCallResult<T>> {
    const cleanSuffix = routeSuffix.startsWith('/') ? routeSuffix : '/' + routeSuffix;
    const pathname = '/relay/v2/worker' + cleanSuffix;
    const rawBody = JSON.stringify(payload);
    const timeoutMs = opts.timeoutMs ?? 25_000;

    if (this.cfg.mode === 'uds') {
      const resp = await sendWorkerUdsRequest(this.cfg.socketPath, {
        method: 'POST',
        path: pathname,
        body: rawBody,
        headers: {
          authorization: `Bearer ${this.cfg.bearerToken}`,
          'content-type': 'application/json',
        },
        timeoutMs,
        signal: opts.signal,
      });
      let data: unknown = {};
      try {
        data = JSON.parse(resp.body);
      } catch { // silent-read-ok: non-JSON error body wrapped below
        data = { raw: resp.body };
      }
      return {
        ok: resp.status >= 200 && resp.status < 300,
        status: resp.status,
        data: data as T,
      };
    }

    const base = this.cfg.baseUrl.replace(/\/+$/, '');
    const fullUrl = base.endsWith('/relay/v2/worker')
      ? base + cleanSuffix
      : base + pathname;
    const parsedUrl = new URL(fullUrl);
    const audience = this.cfg.audience ?? parsedUrl.origin;

    const headers: Record<string, string> = {
      'content-type': 'application/json',
    };
    if (this.cfg.ed25519) {
      const signed = signRelayV2Ed25519Request({
        grantId: this.cfg.ed25519.grantId,
        privateKeyPem: this.cfg.ed25519.privateKeyPem,
        audience,
        method: 'POST',
        rawPathWithQuery: parsedUrl.pathname + parsedUrl.search,
        body: rawBody,
        nonce: randomBytes(16).toString('hex'),
      });
      Object.assign(headers, signed);
    } else if (this.cfg.bearerToken) {
      headers.authorization = `Bearer ${this.cfg.bearerToken}`;
    }

    const controller = new AbortController();
    const onExtAbort = (): void => controller.abort();
    if (opts.signal) {
      if (opts.signal.aborted) controller.abort();
      else opts.signal.addEventListener('abort', onExtAbort, { once: true });
    }
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(fullUrl, {
        method: 'POST',
        headers,
        body: rawBody,
        redirect: 'error',
        signal: controller.signal,
      });
      const text = await res.text();
      let data: unknown = {};
      try {
        data = JSON.parse(text);
      } catch { // silent-read-ok: non-JSON HTTP error response wrapped below
        data = { raw: text };
      }
      return { ok: res.ok, status: res.status, data: data as T };
    } finally {
      clearTimeout(timer);
      if (opts.signal) opts.signal.removeEventListener('abort', onExtAbort);
    }
  }

  register(payload: Record<string, unknown>) {
    return this.post('/register', payload);
  }

  heartbeat(payload: Record<string, unknown>, timeoutMs = 10_000) {
    return this.post('/heartbeat', payload, { timeoutMs });
  }

  pull(payload: Record<string, unknown>, timeoutMs = 28_000, signal?: AbortSignal) {
    return this.post<{ ok: boolean; commands?: PulledWorkerCommand[] }>('/pull', payload, { timeoutMs, signal });
  }

  pushEvents(payload: Record<string, unknown>) {
    return this.post('/events', payload);
  }

  ack(payload: Record<string, unknown>) {
    return this.post('/ack', payload);
  }

  submitApproval(payload: Record<string, unknown>) {
    return this.post('/approvals', payload);
  }

  uploadArtifactPart(payload: Record<string, unknown>) {
    return this.post('/artifacts', payload);
  }

  readArtifactPart(payload: Record<string, unknown>) {
    return this.post('/artifacts/read', payload);
  }

  async uploadArtifact(params: {
    target_id: string;
    worker_incarnation_id: string;
    session_id: string;
    lease_epoch: number;
    artifact_ref: string;
    kind: RelayV2ArtifactKind;
    content: string;
    chunkBytes?: number;
    /** The worker's own logins to look for; the server can't know them. */
    sanitizeOpts?: RelayV2SanitizeOpts;
  }): Promise<WorkerRpcCallResult> {
    if (!relayV2Sanitize(params.content, { ...params.sanitizeOpts, detectOnly: true }).ok) return { ok: false, status: 422, data: { code: 'relay_secret_blocked' } };
    const chunkLimit = Math.max(1024, Math.min(params.chunkBytes ?? RELAY_V2_ARTIFACT_CHUNK_BYTES, 256 * 1024));
    const wholeSha = sha256Hex(params.content);
    const parts: string[] = [];
    if (params.content.length === 0) {
      parts.push('');
    } else {
      // Slice on UTF-8 codepoint boundaries so multi-byte characters are never split into U+FFFD.
      let cur = '';
      let curBytes = 0;
      for (const ch of params.content) {
        const chBytes = Buffer.byteLength(ch, 'utf8');
        if (curBytes + chBytes > chunkLimit && cur.length > 0) {
          parts.push(cur);
          cur = ch;
          curBytes = chBytes;
        } else {
          cur += ch;
          curBytes += chBytes;
        }
      }
      if (cur.length > 0) parts.push(cur);
    }
    let lastRes: WorkerRpcCallResult = { ok: false, status: 500, data: {} };
    for (let i = 0; i < parts.length; i++) {
      const partText = parts[i]!;
      lastRes = await this.uploadArtifactPart({
        target_id: params.target_id,
        worker_incarnation_id: params.worker_incarnation_id,
        session_id: params.session_id,
        lease_epoch: params.lease_epoch,
        artifact_ref: params.artifact_ref,
        kind: params.kind,
        part: i + 1,
        total_parts: parts.length,
        part_sha256: sha256Hex(partText),
        whole_sha256: wholeSha,
        content: partText,
      });
      if (!lastRes.ok) return lastRes;
    }
    return lastRes;
  }
}

// Wall-clock self-fence monitor lives in ./worker-self-fence.ts (re-exported above).

// ── Worker Daemon Runtime ────────────────────────────────────────────────────

export interface PulledWorkerCommand {
  command_id: string;
  session_id: string;
  kind: string;
  idempotency_key: string;
  expected_epoch: number;
  attempt_token: string;
  attempt_expires_at: string;
  payload: Record<string, unknown>;
  session: {
    session_id: string;
    harness_id: string;
    driver_id: string;
    lease_epoch: number;
    status: string;
    native_session_id: string | null;
    workspace_handle: string | null;
    workspace_meta: Record<string, unknown>;
    approval_policy: string;
    require_enforced_approvals: boolean;
    title: string | null;
  };
}

interface ManagedSession {
  sessionId: string;
  leaseEpoch: number;
  harnessId: string;
  driverId: string;
  cwd: string;
  session: RelayV2ManagedSession;
  pendingEvents: RelayV2DriverEmittedEvent[];
  flushPromise: Promise<void> | null;
  flushRetryTimer?: ReturnType<typeof setTimeout> | null;
  pendingHandoffContext?: string | null;
}

export interface RelayV2WorkerDaemonOptions {
  targetId?: string;
  label?: string;
  kind?: RelayV2TargetKind;
  isolationLevel?: RelayV2IsolationLevel;
  trustTier?: RelayV2WorkerTrustTier;
  canEnforceApprovals?: boolean;
  experimentalAcpV2?: boolean;
  allowedDrivers?: readonly string[];
  enableClaudeCli?: boolean;
  enableCodexAppServer?: boolean;
  codexPinnedSchemaHashes?: readonly string[];
  codexListenUrl?: string;
  ecosystemDrivers?: EcosystemDriversConfig;
  claudeBare?: boolean;
  claudeAllowedTools?: readonly string[];
  claudeDisallowedTools?: readonly string[];
  claudeHookCommand?: string;
  approvalTimeoutMs?: number;
  rpc: RelayV2WorkerRpcClient;
  configPath?: string;
  repos?: Record<string, WorkerRepoEntry>;
  mcpPassthroughProfiles?: Record<string, WorkerMcpPassthroughProfile>;
  env?: Record<string, string | undefined>;
  heartbeatIntervalMs?: number;
  selfFenceMs?: number;
  pullWaitMs?: number;
  liveProbe?: boolean;
  allowLoopbackHttpGitRemote?: boolean;
  now?: () => number;
  onLog?: (msg: string) => void;
}

export class RelayV2WorkerDaemon {
  readonly targetId: string;
  readonly workerIncarnationId: string;
  readonly selfFence: WorkerSelfFenceMonitor;
  private readonly opts: RelayV2WorkerDaemonOptions;
  private readonly registry: RelayV2DriverRegistry;
  private readonly now: () => number;
  private readonly sessions = new Map<string, ManagedSession>();
  private readonly detachedSessions = new Map<string, DetachedSessionMeta>();
  private readonly startingSessions = new Map<string, number>();
  private readonly locallyTerminatedSessions = new Map<string, number>();
  private readonly activeHandoffExports = new Map<string, { leaseEpoch: number; handoffId: string }>();
  private readonly activeFenceCHandoffs = new Map<string, ActiveFenceCHandoffEntry>();
  private readonly stagedHandoffs = new Map<string, StagedHandoffEntry>();
  private readonly activatedHandoffs = new Map<string, ActivatedHandoffEntry>();
  private readonly stopping = new AbortController();
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private fenceSweepTimer: ReturnType<typeof setInterval> | null = null;
  private pullLoopPromise: Promise<void> | null = null;
  private probedDrivers: RelayV2DriverDescriptor[] = [];
  private registeredRepos = new Map<string, WorkerRepoEntry>();
  private started = false;

  constructor(opts: RelayV2WorkerDaemonOptions) {
    this.opts = opts;
    this.now = opts.now ?? Date.now;
    this.targetId = opts.targetId ?? RELAY_V2_LOCAL_UDS_TARGET_ID;
    this.workerIncarnationId = 'winc_' + randomUUID().replace(/-/g, '');
    this.registry = new RelayV2DriverRegistry({
      env: opts.env,
      experimentalAcpV2: opts.experimentalAcpV2,
      allowedDrivers: opts.allowedDrivers,
      enableClaudeCli: opts.enableClaudeCli,
      claudeBare: opts.claudeBare,
      claudeAllowedTools: opts.claudeAllowedTools,
      claudeDisallowedTools: opts.claudeDisallowedTools,
      claudeHookCommand: opts.claudeHookCommand,
      approvalTimeoutMs: opts.approvalTimeoutMs,
      enableCodexAppServer: opts.enableCodexAppServer,
      codexListenUrl: opts.codexListenUrl,
      codexPinnedSchemaHashes: opts.codexPinnedSchemaHashes,
      ecosystemDrivers: opts.ecosystemDrivers,
    });
    this.selfFence = new WorkerSelfFenceMonitor({
      selfFenceMs: opts.selfFenceMs ?? RELAY_V2_WORKER_SELF_FENCE_MS,
      now: this.now,
      onFenceSession: (sessionId, reason) => {
        const managed = this.sessions.get(sessionId);
        if (managed) {
          if (managed.flushRetryTimer) { clearTimeout(managed.flushRetryTimer); managed.flushRetryTimer = null; }
          managed.pendingEvents.length = 0;
          managed.session.killImmediateSync(reason);
          if (managed.session.pid !== null) this.recordLocallyTerminated(sessionId, managed.leaseEpoch);
          this.sessions.delete(sessionId);
        }
        this.detachedSessions.delete(sessionId);
        this.opts.onLog?.(`[worker] self-fenced session ${sessionId}: ${reason}`);
      },
    });
  }

  getDrivers(): readonly RelayV2DriverDescriptor[] { return this.probedDrivers; }
  getActiveSessionCount(): number { return this.sessions.size; }
  getActiveSessionPid(sessionId: string): number | null { return this.sessions.get(sessionId)?.session.pid ?? null; }

  private getRepoMap(): Record<string, WorkerRepoEntry> {
    if (this.opts.repos) return this.opts.repos;
    return loadWorkerConfig({ configPath: this.opts.configPath, env: this.opts.env }).repos;
  }

  private getPassthroughProfiles(): Record<string, WorkerMcpPassthroughProfile> {
    if (this.opts.mcpPassthroughProfiles) return this.opts.mcpPassthroughProfiles;
    return loadWorkerConfig({ configPath: this.opts.configPath, env: this.opts.env }).mcp_passthrough_profiles ?? {};
  }

  async start(): Promise<{ registered: boolean; drivers: RelayV2DriverDescriptor[] }> {
    if (this.started) return { registered: true, drivers: this.probedDrivers };
    this.started = true;

    this.probedDrivers = await this.registry.probeAll({ liveHandshake: this.opts.liveProbe });

    const repos = this.getRepoMap();
    this.registeredRepos.clear();
    for (const [h, r] of Object.entries(repos)) {
      if (r && typeof r.root === 'string') {
        try {
          const canon = realpathSync(r.root);
          if (canon === r.root) this.registeredRepos.set(h, { ...r, root: canon });
        } catch { /* silent-read-ok */ }
      }
    }
    const allowedRoots = [...new Set([...this.registeredRepos.values()].map((e) => e.root))];
    const availableDrivers = this.probedDrivers.filter((d) => d.available);
    const harnesses = [...new Set(availableDrivers.map((d) => d.harness_id))];

    const regRes = await this.opts.rpc.register({
      target_id: this.targetId,
      worker_incarnation_id: this.workerIncarnationId,
      label: this.opts.label ?? this.targetId,
      kind: this.opts.kind ?? 'local_host',
      isolation_level: this.opts.isolationLevel ?? 'same_uid_advisory',
      trust_tier: this.opts.trustTier ?? 'owner_only',
      // Never advertise false approval enforcement capability until permitted real-runtime proof passes.
      can_enforce_approvals: false,
      allowed_workspace_roots: allowedRoots,
      drivers: availableDrivers.map((d) => ({
        driver_id: d.driver_id,
        harness_id: d.harness_id,
        protocol: d.protocol,
        ...(d.acp_protocol_version ? { acp_protocol_version: d.acp_protocol_version } : {}),
        ...(d.protocol_version ? { protocol_version: d.protocol_version } : {}),
        ...(d.schema_hash ? { schema_hash: d.schema_hash } : {}),
        supports_proven_mid_turn_steer: d.supports_proven_mid_turn_steer,
        supports_queued_prompt: d.supports_queued_prompt,
        supports_interrupt_turn: d.supports_interrupt_turn,
        supports_approvals: d.supports_approvals,
        can_enforce_approvals: false,
        supports_elicitation_form: d.supports_elicitation_form,
        supports_elicitation_url: d.supports_elicitation_url,
        supports_native_resume: d.supports_native_resume,
        supports_session_load: d.supports_session_load,
        ...(d.bare_profile ? { bare_profile: true } : {}),
      })),
      harnesses,
      transport: this.opts.kind === 'remote_sandbox' ? 'worker_pull' : 'uds',
      meta: {
        repos: Object.values(repos).map((r) => ({ handle: r.handle, description: r.description ?? null })),
      },
    });
    if (!regRes.ok) {
      this.started = false;
      throw new Error(`Worker registration failed (${regRes.status}): ${JSON.stringify(regRes.data)}`);
    }
    const serverDrivers = (regRes.data as { target?: { drivers?: Array<{ driver_id?: string }> } } | null)?.target?.drivers;
    if (Array.isArray(serverDrivers)) {
      const serverAllowed = new Set(serverDrivers.map((d) => d?.driver_id).filter((id): id is string => typeof id === 'string'));
      this.probedDrivers = this.probedDrivers.map((d) => (d.available && !serverAllowed.has(d.driver_id) ? { ...d, available: false, probe_error: 'not_permitted_by_grant' } : d));
    }

    const hbMs = this.opts.heartbeatIntervalMs ?? RELAY_V2_WORKER_HEARTBEAT_INTERVAL_MS;
    this.heartbeatTimer = setInterval(() => {
      void this.sendHeartbeatOnce().catch(() => {
        // silent-read-ok: self-fence monitor enforces 20s wall-clock deadline on missed heartbeats
      });
    }, hbMs);
    this.heartbeatTimer.unref?.();

    const sweepMs = Math.max(50, Math.min(1_000, Math.floor(hbMs / 2)));
    this.fenceSweepTimer = setInterval(() => {
      this.selfFence.sweepAll();
    }, sweepMs);
    this.fenceSweepTimer.unref?.();

    this.pullLoopPromise = this.runPullLoop();
    return { registered: true, drivers: this.probedDrivers };
  }

  async sendHeartbeatOnce(): Promise<boolean> {
    if (this.stopping.signal.aborted) return false;
    this.selfFence.sweepAll();
    const sessionEntries: Array<Record<string, unknown>> = [
      ...[...this.sessions.values()].filter((m) => !this.activeFenceCHandoffs.has(m.sessionId)).map((m) => ({ session_id: m.sessionId, lease_epoch: m.leaseEpoch, kind: 'active' })),
      ...[...this.startingSessions.entries()].filter(([sid]) => !this.sessions.has(sid)).map(([sid, epoch]) => ({ session_id: sid, lease_epoch: epoch, kind: 'active' })),
      ...[...this.activeHandoffExports.entries()].filter(([sid]) => !this.sessions.has(sid)).map(([sid, h]) => ({ session_id: sid, lease_epoch: h.leaseEpoch, kind: 'active' })),
      ...[...this.activeFenceCHandoffs.entries()].map(([sid, h]) => ({ session_id: sid, lease_epoch: h.leaseEpoch, kind: h.kind, command_id: h.commandId, attempt_token: h.attemptToken })),
    ];
    const sentWallMs = this.now();
    const res = await this.opts.rpc.heartbeat({
      target_id: this.targetId,
      worker_incarnation_id: this.workerIncarnationId,
      sessions: sessionEntries,
    });
    if (!res.ok) {
      if (res.status === 401 || res.status === 403 || res.status === 409) {
        for (const sid of [...this.sessions.keys()]) {
          this.selfFence.markFenced(sid, `heartbeat_rejected_${res.status}`);
        }
      }
      return false;
    }
    // Reject heartbeat responses that took >= selfFenceMs (e.g. SIGSTOP / laptop sleep during flight).
    const recvWallMs = this.now();
    const selfFenceBudget = this.opts.selfFenceMs ?? RELAY_V2_WORKER_SELF_FENCE_MS;
    if (recvWallMs - sentWallMs >= selfFenceBudget) {
      this.selfFence.sweepAll();
      return false;
    }
    const data = res.data as {
      sessions?: Array<{ session_id: string; accepted: boolean; fenced_reason?: string }>;
      kill_session_ids?: string[];
    };
    const sentKindBySid = new Map<string, { kind: string; commandId?: string }>();
    for (const entry of sessionEntries) {
      if (typeof entry.session_id === 'string' && typeof entry.kind === 'string') {
        sentKindBySid.set(entry.session_id, {
          kind: entry.kind,
          commandId: typeof entry.command_id === 'string' ? entry.command_id : undefined,
        });
      }
    }
    const acceptedIds: string[] = [];
    for (const s of data.sessions ?? []) {
      if (s.accepted) {
        acceptedIds.push(s.session_id);
        continue;
      }
      if (s.fenced_reason === 'session_reconciling') continue;
      const sent = sentKindBySid.get(s.session_id);
      if (sent && (sent.kind === 'handoff_stage' || sent.kind === 'handoff_abort')) {
        // Staging/abort heartbeats never own a live child; ignore stale responses after handoff_activate has started.
        continue;
      }
      if (sent && sent.kind === 'handoff_activate') {
        const currentFenceC = this.activeFenceCHandoffs.get(s.session_id);
        if (currentFenceC && sent.commandId && currentFenceC.commandId !== sent.commandId) continue;
        if (!currentFenceC && this.sessions.has(s.session_id)) continue;
      }
      this.selfFence.markFenced(s.session_id, s.fenced_reason ?? 'core_fenced');
    }
    for (const killSid of data.kill_session_ids ?? []) {
      const sent = sentKindBySid.get(killSid);
      if (sent && (sent.kind === 'handoff_stage' || sent.kind === 'handoff_abort')) continue;
      this.selfFence.markFenced(killSid, 'core_kill_instruction');
    }
    // Anchor wall-clock renewal at sentWallMs (conservative lower bound before Core minted its TTL).
    this.selfFence.recordHeartbeatSuccess(acceptedIds, sentWallMs);
    this.selfFence.sweepAll();
    return true;
  }

  async stop(): Promise<void> {
    if (this.stopping.signal.aborted) return;
    this.stopping.abort();
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.fenceSweepTimer) {
      clearInterval(this.fenceSweepTimer);
      this.fenceSweepTimer = null;
    }
    const stopPromises: Promise<unknown>[] = [];
    for (const [sid, managed] of this.sessions) {
      if (managed.flushRetryTimer) { clearTimeout(managed.flushRetryTimer); managed.flushRetryTimer = null; }
      this.selfFence.untrackSession(sid);
      stopPromises.push(managed.session.stopGraceful(1_000));
    }
    this.sessions.clear();
    this.detachedSessions.clear();
    await Promise.allSettled(stopPromises);
    if (this.pullLoopPromise) {
      await Promise.race([this.pullLoopPromise, new Promise<void>((r) => setTimeout(r, 1_000))]);
      this.pullLoopPromise = null;
    }
  }

  private async runPullLoop(): Promise<void> {
    const waitMs = this.opts.pullWaitMs ?? RELAY_V2_WORKER_PULL_WAIT_MS;
    while (!this.stopping.signal.aborted) {
      try {
        const res = await this.opts.rpc.pull(
          {
            target_id: this.targetId,
            worker_incarnation_id: this.workerIncarnationId,
            wait_ms: waitMs,
            max_commands: 4,
          },
          waitMs + 10_000,
          this.stopping.signal,
        );
        if (this.stopping.signal.aborted) break;
        if (!res.ok) {
          if (res.status === 401 || res.status === 403 || res.status === 409) {
            for (const sid of [...this.sessions.keys()]) this.selfFence.markFenced(sid, `pull_rejected_${res.status}`);
          }
          await new Promise((r) => setTimeout(r, 500));
          continue;
        }
        const commands = Array.isArray(res.data?.commands) ? res.data.commands : [];
        for (const cmd of commands) {
          if (this.stopping.signal.aborted) break;
          try {
            await this.executePulledCommand(cmd);
          } catch (cmdErr) {
            this.opts.onLog?.(`[worker] command ${cmd.command_id} (${cmd.kind}) failed: ${cmdErr instanceof Error ? cmdErr.message : String(cmdErr)}`);
          }
        }
      } catch { // silent-read-ok: transient transport failure retries after short backoff
        if (!this.stopping.signal.aborted) {
          await new Promise((r) => setTimeout(r, 500));
        }
      }
    }
  }

  private async executePulledCommand(cmd: PulledWorkerCommand): Promise<void> {
    switch (cmd.kind) {
      case 'start':
        await this.execStartCommand(cmd);
        return;
      case 'steer':
        await this.execSteerCommand(cmd);
        return;
      case 'approve':
        await this.execApproveCommand(cmd);
        return;
      case 'stop':
        await this.execStopCommand(cmd);
        return;
      case 'reconcile':
        await this.execReconcileCommand(cmd);
        return;
      case 'resume': await this.execResumeCommand(cmd); return;
      case 'handoff_export': await execWorkerHandoffExport(this.buildHandoffCtx(), cmd); return;
      case 'handoff_stage': await execWorkerHandoffStage(this.buildHandoffCtx(), cmd); return;
      case 'handoff_activate': await execWorkerHandoffActivate(this.buildHandoffCtx(), cmd); return;
      case 'handoff_abort': await execWorkerHandoffAbort(this.buildHandoffCtx(), cmd); return;
      default:
        await this.ackCmd(cmd, { outcome: 'rejected', error_code: `unsupported_command_${cmd.kind}` });
    }
  }

  private ackCmd(cmd: PulledWorkerCommand, extra: Record<string, unknown>): Promise<WorkerRpcCallResult> {
    return this.opts.rpc.ack({
      target_id: this.targetId,
      worker_incarnation_id: this.workerIncarnationId,
      session_id: cmd.session_id,
      lease_epoch: cmd.expected_epoch,
      command_id: cmd.command_id,
      attempt_token: cmd.attempt_token,
      ...extra,
    });
  }

  private resolveWorkspaceEntry(handle: string | null): { root: string; entry?: WorkerRepoEntry } | null {
    const entry = (handle && this.registeredRepos.get(handle)) || ((!handle || handle === 'default') && this.registeredRepos.size === 1 ? [...this.registeredRepos.values()][0] : undefined);
    if (!entry) return null;
    try { const real = realpathSync(entry.root); return real === entry.root ? { root: real, entry } : null; } catch { return null; }
  }

  private resolveWorkspaceRoot(handle: string | null): string | null {
    return this.resolveWorkspaceEntry(handle)?.root ?? null;
  }

  private buildHandoffCtx(): HandoffWorkerContext {
    return {
      targetId: this.targetId, workerIncarnationId: this.workerIncarnationId, isolationLevel: this.opts.isolationLevel ?? 'same_uid_advisory',
      allowLoopbackHttpGitRemote: this.opts.allowLoopbackHttpGitRemote === true, env: this.opts.env, rpc: this.opts.rpc, registry: this.registry,
      selfFence: this.selfFence, stopping: this.stopping, now: this.now, probedDrivers: () => this.probedDrivers,
      sessions: this.sessions, detachedSessions: this.detachedSessions, locallyTerminatedSessions: this.locallyTerminatedSessions, activeHandoffExports: this.activeHandoffExports,
      activeFenceCHandoffs: this.activeFenceCHandoffs, stagedHandoffs: this.stagedHandoffs, activatedHandoffs: this.activatedHandoffs,
      resolveWorkspaceEntry: (h) => this.resolveWorkspaceEntry(h), ackCmd: (c, x) => this.ackCmd(c, x),
      recordLocallyTerminated: (s, e) => this.recordLocallyTerminated(s, e), enqueuePendingEvent: (m, ev) => this.enqueuePendingEvent(m, ev),
      flushSessionEvents: (m) => this.flushSessionEvents(m), forwardApprovalRequest: (s, e, r) => this.forwardApprovalRequest(s, e, r), onLog: this.opts.onLog,
    };
  }

  private async execStartCommand(cmd: PulledWorkerCommand): Promise<void> {
    const harnessId = cmd.session.harness_id;
    const driverSel = this.registry.resolveDriverId(harnessId, cmd.session.driver_id, this.probedDrivers);
    if (!driverSel.ok) { await this.ackCmd(cmd, { outcome: 'rejected', error_code: driverSel.error_code }); return; }
    const selectedDriverId = driverSel.driverId;
    const selectedDesc = this.probedDrivers.find((d) => d.driver_id === selectedDriverId && d.harness_id === harnessId);
    if (
      cmd.session.require_enforced_approvals ||
      cmd.session.approval_policy === 'read_only' ||
      (selectedDesc && !selectedDesc.supports_approvals && cmd.session.approval_policy !== 'harness_default')
    ) {
      await this.ackCmd(cmd, { outcome: 'rejected', error_code: 'approval_policy_unenforceable' });
      return;
    }
    const ownWorktree = resolveSessionWorktree(cmd.session_id, cmd.expected_epoch, this.opts.env);
    if (ownWorktree.state === 'missing') { await this.ackCmd(cmd, { outcome: 'rejected', error_code: 'session_worktree_missing' }); return; }
    const cwd = ownWorktree.state === 'found' ? ownWorktree.dir : this.resolveWorkspaceRoot(cmd.session.workspace_handle);
    if (!cwd) { await this.ackCmd(cmd, { outcome: 'rejected', error_code: 'unknown_workspace_handle' }); return; }

    let mcpPassthrough: { sessionId: string; sessionToken: string; mcpUrl: string } | undefined;
    let extraAllowedEnvKeys: string[] | undefined;
    const profileName =
      typeof cmd.payload.mcp_passthrough_profile === 'string' ? cmd.payload.mcp_passthrough_profile : null;
    const injectedToken =
      typeof cmd.payload.injected_relay_grant_token === 'string' ? cmd.payload.injected_relay_grant_token : null;
    if (profileName && injectedToken) {
      const profiles = this.getPassthroughProfiles();
      const profile = Object.hasOwn(profiles, profileName) ? profiles[profileName] : undefined;
      if (!profile) { await this.ackCmd(cmd, { outcome: 'rejected', error_code: 'unknown_mcp_passthrough_profile' }); return; }
      mcpPassthrough = {
        sessionId: cmd.session_id,
        sessionToken: injectedToken,
        mcpUrl: profile.mcp_url,
      };
      extraAllowedEnvKeys = profile.extra_allowed_env_keys;
    }

    this.selfFence.trackSession(cmd.session_id, this.now());
    this.startingSessions.set(cmd.session_id, cmd.expected_epoch);
    const managedRef: { current: ManagedSession | null } = { current: null };

    const earlyEvents: RelayV2DriverEmittedEvent[] = [];
    const rawPrompt = typeof cmd.payload.prompt === 'string' ? cmd.payload.prompt : typeof cmd.payload.text === 'string' ? cmd.payload.text : '';
    const initialPrompt = rawPrompt.trim().length > 0 ? rawPrompt : undefined;
    const nativeSessionIdToLoad = cmd.kind === 'resume' ? (cmd.session.native_session_id ?? undefined) : undefined;

    let startedSession: RelayV2ManagedSession | null = null;
    try {
      const session = await this.registry.startManagedSession(
        {
          sessionId: cmd.session_id,
          harnessId,
          driverId: selectedDriverId,
          cwd,
          targetId: this.targetId,
          workspaceHandle: cmd.session.workspace_handle ?? 'default',
          leaseEpoch: cmd.expected_epoch,
          workerIncarnationId: this.workerIncarnationId,
          nativeSessionIdToLoad,
          idempotencyKey: cmd.idempotency_key,
          approvalPolicy: cmd.session.approval_policy,
          extraAllowedEnvKeys,
          mcpPassthrough,
          sanitizeOpts: { allowedWorkspaceRoots: [cwd] },
          beforeEmitStdout: () => this.selfFence.checkSessionSync(cmd.session_id),
          onEvent: (ev) => {
            if (this.activeHandoffExports.has(cmd.session_id) && ev.kind === 'session.state' && (ev.payload?.status === 'failed' || ev.payload?.status === 'completed')) return;
            if (!managedRef.current) {
              if (earlyEvents.length < 512 || ev.kind === 'session.state' || ev.kind === 'message.complete') earlyEvents.push(ev);
              return;
            }
            this.enqueuePendingEvent(managedRef.current, ev);
            void this.flushSessionEvents(managedRef.current);
          },
          onApprovalRequest: (req) => { void this.forwardApprovalRequest(cmd.session_id, cmd.expected_epoch, req); },
          onExit: (info) => handleManagedSessionExit({
            sessionId: cmd.session_id, leaseEpoch: cmd.expected_epoch, harnessId, driverId: selectedDriverId, cwd,
            workspaceHandle: cmd.session.workspace_handle ?? 'default', approvalPolicy: cmd.session.approval_policy,
            extraAllowedEnvKeys, mcpPassthrough, managedRef, fallbackNativeSessionId: () => startedSession?.nativeSessionId ?? null,
            sessions: this.sessions, detachedSessions: this.detachedSessions, selfFence: this.selfFence,
            recordLocallyTerminated: (s, e) => this.recordLocallyTerminated(s, e), flushSessionEvents: (m) => this.flushSessionEvents(m),
          }, info),
        },
        this.probedDrivers,
      );
      startedSession = session;

      if (this.stopping.signal.aborted || !this.selfFence.checkSessionSync(cmd.session_id) || !session.isAlive) {
        session.killImmediateSync('fenced_or_exited_during_start');
        this.selfFence.untrackSession(cmd.session_id);
        return;
      }

      const managed: ManagedSession = {
        sessionId: cmd.session_id, leaseEpoch: cmd.expected_epoch, harnessId, driverId: session.driverId, cwd, session,
        pendingEvents: earlyEvents, flushPromise: null,
      };
      managedRef.current = managed;
      this.detachedSessions.delete(cmd.session_id);
      this.sessions.set(cmd.session_id, managed);

      let initialPromptSubmitted = false;
      if (initialPrompt && session.isAlive && typeof session.startInitialPrompt === 'function') {
        await session.startInitialPrompt(initialPrompt, { turnId: cmd.idempotency_key });
        initialPromptSubmitted = true;
      }

      const ackRes = await this.opts.rpc.ack({
        target_id: this.targetId,
        worker_incarnation_id: this.workerIncarnationId,
        session_id: cmd.session_id,
        lease_epoch: cmd.expected_epoch,
        command_id: cmd.command_id,
        attempt_token: cmd.attempt_token,
        outcome: 'applied',
        native_session_id: session.nativeSessionId,
        native_receipt: {
          driver_id: session.driverId,
          ...(session.negotiatedProtocolVersion ? { protocol_version: session.negotiatedProtocolVersion, acp_protocol_version: session.negotiatedProtocolVersion } : {}),
          native_session_id: session.nativeSessionId,
          pid: session.pid,
        },
      });
      if (!ackRes.ok) {
        session.killImmediateSync(`start_ack_rejected_${ackRes.status}`);
        this.selfFence.untrackSession(cmd.session_id);
        this.sessions.delete(cmd.session_id);
        this.detachedSessions.delete(cmd.session_id);
        return;
      }

      if (initialPrompt && !initialPromptSubmitted && session.isAlive) {
        void session.sendPromptTurn(initialPrompt, { turnId: cmd.idempotency_key }).catch((err) => {
          const msg = err instanceof Error ? err.message : String(err);
          const nowIso = new Date().toISOString();
          this.enqueuePendingEvent(managed, { event_id: 'ev_init_err_' + randomUUID().replace(/-/g, ''), ts: nowIso, kind: 'error', payload: { code: 'initial_prompt_failed', message: msg.slice(0, 512) } });
          if (session.isAlive && !session.isRunningTurn) {
            this.enqueuePendingEvent(managed, { event_id: 'ev_init_idle_' + randomUUID().replace(/-/g, ''), ts: nowIso, kind: 'session.state', payload: { status: 'idle', error_code: 'initial_prompt_failed' } });
          }
          void this.flushSessionEvents(managed);
        });
      } else if (!session.isRunningTurn && session.isAlive) {
        managed.pendingEvents.push({ event_id: 'ev_start_idle_' + randomUUID().replace(/-/g, ''), ts: new Date().toISOString(), kind: 'session.state', payload: { status: 'idle', native_session_id: session.nativeSessionId } });
      }
      await this.flushSessionEvents(managed);
    } catch (err) {
      const e = err as { deliveryUncertain?: boolean; code?: string } | null;
      const uncertain = Boolean(startedSession && (e?.deliveryUncertain || e?.code === 'ambiguous_disconnect' || e?.code === 'rpc_timeout'));
      if (uncertain && startedSession) {
        if (!startedSession.isAlive) { this.sessions.delete(cmd.session_id); this.selfFence.untrackSession(cmd.session_id); }
        try {
          await this.ackCmd(cmd, { outcome: 'outcome_unknown', error_code: 'initial_prompt_delivery_uncertain', native_session_id: startedSession.nativeSessionId });
        } catch { /* silent-read-ok: best-effort uncertain start ack */ }
      } else {
        if (startedSession) { startedSession.killImmediateSync('start_exception'); this.sessions.delete(cmd.session_id); }
        this.selfFence.untrackSession(cmd.session_id);
        try {
          await this.ackCmd(cmd, { outcome: 'rejected', error_code: 'start_failed', result: { error_code: 'start_failed' } });
        } catch { /* silent-read-ok: best-effort failure ack */ }
      }
    } finally {
      this.startingSessions.delete(cmd.session_id);
    }
  }

  private async resolveOrReattachSession(sessionId: string, expectedEpoch: number | null): Promise<ManagedSession | undefined> {
    const active = this.sessions.get(sessionId);
    if (active && active.session.isAlive) return active;
    const detached = this.detachedSessions.get(sessionId);
    if (!detached) return active;
    if (expectedEpoch !== null && detached.leaseEpoch !== expectedEpoch) { this.detachedSessions.delete(sessionId); return undefined; }
    const r = await reattachDetachedGatewaySession(this.buildRecoveryCtx(), detached);
    if (!r.ok) return undefined;
    this.selfFence.trackSession(sessionId, this.now());
    return r.managed;
  }

  private async execSteerCommand(cmd: PulledWorkerCommand): Promise<void> {
    if (Date.parse(cmd.attempt_expires_at) <= this.now() || !this.selfFence.checkSessionSync(cmd.session_id)) {
      return;
    }
    const managed = await this.resolveOrReattachSession(cmd.session_id, cmd.expected_epoch);
    if (Date.parse(cmd.attempt_expires_at) <= this.now() || !this.selfFence.checkSessionSync(cmd.session_id)) {
      return;
    }
    if (!managed || !managed.session.isAlive) {
      await this.opts.rpc.ack({
        target_id: this.targetId, worker_incarnation_id: this.workerIncarnationId,
        session_id: cmd.session_id, lease_epoch: cmd.expected_epoch,
        command_id: cmd.command_id, attempt_token: cmd.attempt_token,
        outcome: 'rejected', error_code: 'session_not_running',
      });
      return;
    }

    const message = typeof cmd.payload.text === 'string' ? cmd.payload.text : typeof cmd.payload.message === 'string' ? cmd.payload.message : '';
    const rawMode = cmd.payload.mode;
    const mode =
      rawMode === 'steer_now' || rawMode === 'immediate'
        ? 'steer_now'
        : rawMode === 'queue' || rawMode === 'interrupt_and_steer'
          ? rawMode
          : 'auto';
    const expectedTurnId = typeof cmd.payload.expected_turn_id === 'string' ? cmd.payload.expected_turn_id : undefined;

    const effectiveMessage = managed.pendingHandoffContext ? '[Handoff Context]\n' + managed.pendingHandoffContext + '\n\n[Instruction]\n' + message : message;
    const steerRes = await managed.session.steer(effectiveMessage, mode, { turnId: cmd.idempotency_key, expectedTurnId });
    if (managed.pendingHandoffContext && steerRes.delivery_state === 'applied' && steerRes.confirmed) managed.pendingHandoffContext = null;
    const ackOutcome =
      steerRes.delivery_state === 'applied' && steerRes.confirmed
        ? 'applied'
        : steerRes.delivery_state === 'outcome_unknown'
          ? 'outcome_unknown'
          : 'rejected';
    const steerErrCode =
      steerRes.error ??
      (steerRes.delivery_state === 'written_local' ? 'steer_unconfirmed_v1' : undefined);

    await this.opts.rpc.ack({
      target_id: this.targetId,
      worker_incarnation_id: this.workerIncarnationId,
      session_id: cmd.session_id,
      lease_epoch: cmd.expected_epoch,
      command_id: cmd.command_id,
      attempt_token: cmd.attempt_token,
      outcome: ackOutcome,
      native_receipt: {
        delivery_state: steerRes.delivery_state,
        confirmed: steerRes.confirmed,
        ...(steerRes.outcome ? { outcome: steerRes.outcome } : {}),
        ...(steerRes.receipt_id ? { receipt_id: steerRes.receipt_id } : {}),
        ...(steerRes.turn_id ? { turn_id: steerRes.turn_id } : {}),
      },
      result: {
        delivery_state: steerRes.delivery_state,
        confirmed: steerRes.confirmed,
        ...(steerRes.outcome ? { outcome: steerRes.outcome } : {}),
      },
      ...(steerErrCode ? { error_code: steerErrCode } : {}),
    });
    // Drain queued session.state { status: 'running' } before returning to runPullLoop so Core holds subsequent ACP v1 steers.
    await this.flushSessionEvents(managed);
  }

  private async execApproveCommand(cmd: PulledWorkerCommand): Promise<void> {
    if (Date.parse(cmd.attempt_expires_at) <= this.now() || !this.selfFence.checkSessionSync(cmd.session_id)) {
      return;
    }
    const managed = await this.resolveOrReattachSession(cmd.session_id, cmd.expected_epoch);
    if (Date.parse(cmd.attempt_expires_at) <= this.now() || !this.selfFence.checkSessionSync(cmd.session_id)) {
      return;
    }
    const nativeRequestId = typeof cmd.payload.native_request_id === 'string' ? cmd.payload.native_request_id : '';
    const decision = (cmd.payload.decision as RelayV2ApprovalDecision) ?? 'deny';
    const optionId = typeof cmd.payload.option_id === 'string' ? cmd.payload.option_id : undefined;
    const canonicalActionSha256 =
      typeof cmd.payload.canonical_action_sha256 === 'string' ? cmd.payload.canonical_action_sha256 : undefined;
    const formValues =
      cmd.payload.form_values && typeof cmd.payload.form_values === 'object' && !Array.isArray(cmd.payload.form_values)
        ? (cmd.payload.form_values as Record<string, unknown>)
        : undefined;
    const note = typeof cmd.payload.note === 'string' ? cmd.payload.note : undefined;

    const res =
      managed && nativeRequestId
        ? await managed.session.resolveApprovalDetailed({
            nativeRequestId,
            decision,
            canonicalActionSha256,
            optionId,
            formValues,
            note,
          })
        : { ok: false, error: 'approval_request_not_pending' };
    await this.opts.rpc.ack({
      target_id: this.targetId, worker_incarnation_id: this.workerIncarnationId,
      session_id: cmd.session_id, lease_epoch: cmd.expected_epoch,
      command_id: cmd.command_id, attempt_token: cmd.attempt_token,
      outcome: res.ok ? 'applied' : res.outcomeUnknown ? 'outcome_unknown' : 'rejected',
      ...(res.ok ? {} : { error_code: res.error ?? 'approval_request_not_pending' }),
    });
  }

  private buildRecoveryCtx() {
    return {
      targetId: this.targetId, workerIncarnationId: this.workerIncarnationId, registry: this.registry, probedDrivers: this.probedDrivers,
      selfFence: this.selfFence, stopping: this.stopping, now: this.now, liveProbe: this.opts.liveProbe,
      sessions: this.sessions, detachedSessions: this.detachedSessions, locallyTerminatedSessions: this.locallyTerminatedSessions,
      activeHandoffExports: this.activeHandoffExports, activatedHandoffs: this.activatedHandoffs,
      ackCmd: (c: PulledWorkerCommand, x: Record<string, unknown>) => this.ackCmd(c, x),
      recordLocallyTerminated: (s: string, e: number) => this.recordLocallyTerminated(s, e),
      enqueuePendingEvent: (m: ManagedSession, ev: RelayV2DriverEmittedEvent) => this.enqueuePendingEvent(m, ev),
      flushSessionEvents: (m: ManagedSession) => this.flushSessionEvents(m),
      forwardApprovalRequest: (s: string, e: number, r: RelayV2DriverApprovalEvent) => this.forwardApprovalRequest(s, e, r),
    };
  }

  private async execStopCommand(cmd: PulledWorkerCommand): Promise<void> {
    let managed = this.sessions.get(cmd.session_id);
    const expectedEpoch = cmd.expected_epoch ?? cmd.session.lease_epoch;
    if (!managed) {
      const detached = this.detachedSessions.get(cmd.session_id);
      if (detached && cmd.expected_epoch !== null && detached.leaseEpoch !== expectedEpoch) this.detachedSessions.delete(cmd.session_id);
      else if (detached) { const r = await reattachDetachedGatewaySession(this.buildRecoveryCtx(), detached); if (r.ok) managed = r.managed; }
    }
    const mode = cmd.payload.mode === 'interrupt_turn' ? 'interrupt_turn' : 'stop_session';
    if (mode === 'interrupt_turn') {
      const ok = managed && (cmd.expected_epoch === null || managed.leaseEpoch === cmd.expected_epoch) ? await managed.session.interruptTurn() : false;
      await this.ackCmd(cmd, { outcome: ok ? 'applied' : 'rejected', ...(ok ? {} : { error_code: 'interrupt_failed' }) });
      return;
    }
    if (managed) {
      const stopRes = await managed.session.stopGraceful(1_500);
      if (!stopRes.stopped) { await this.ackCmd(cmd, { outcome: 'outcome_unknown', stop_confirmed: false, error_code: 'stop_exit_unobserved' }); return; }
      this.selfFence.untrackSession(cmd.session_id);
      this.recordLocallyTerminated(cmd.session_id, managed.leaseEpoch);
      if (this.sessions.get(cmd.session_id) === managed) this.sessions.delete(cmd.session_id);
      this.detachedSessions.delete(cmd.session_id);
    } else if (this.locallyTerminatedSessions.get(cmd.session_id) !== expectedEpoch && cmd.session.status !== 'starting' && cmd.session.native_session_id) {
      await this.ackCmd(cmd, { outcome: 'outcome_unknown', stop_confirmed: false, error_code: 'process_handle_lost' });
      return;
    }
    await this.ackCmd(cmd, { outcome: 'applied', stop_confirmed: true, native_receipt: { stopped: true } });
  }

  private async execReconcileCommand(cmd: PulledWorkerCommand): Promise<void> {
    await execWorkerReconcile(this.buildRecoveryCtx(), cmd);
  }

  private async execResumeCommand(cmd: PulledWorkerCommand): Promise<void> {
    const managed = this.sessions.get(cmd.session_id);
    if (managed && managed.session.isAlive) {
      const resumeText = typeof cmd.payload.text === 'string' ? cmd.payload.text : typeof cmd.payload.prompt === 'string' ? cmd.payload.prompt : '';
      if (resumeText.trim().length > 0) {
        const res = await managed.session.steer(resumeText, 'auto', { turnId: cmd.idempotency_key });
        if (res.delivery_state !== 'applied' || !res.confirmed) {
          const outcome = res.delivery_state === 'outcome_unknown' ? 'outcome_unknown' : 'rejected';
          await this.opts.rpc.ack({
            target_id: this.targetId, worker_incarnation_id: this.workerIncarnationId,
            session_id: cmd.session_id, lease_epoch: cmd.expected_epoch,
            command_id: cmd.command_id, attempt_token: cmd.attempt_token,
            outcome, error_code: res.error ?? 'resume_steer_unconfirmed',
          });
          return;
        }
      }
      await this.opts.rpc.ack({
        target_id: this.targetId, worker_incarnation_id: this.workerIncarnationId,
        session_id: cmd.session_id, lease_epoch: cmd.expected_epoch,
        command_id: cmd.command_id, attempt_token: cmd.attempt_token,
        outcome: 'applied', native_session_id: managed.session.nativeSessionId,
      });
      if (resumeText.trim().length > 0) await this.flushSessionEvents(managed);
      return;
    }
    await this.execStartCommand(cmd);
  }

  private scheduleEventFlushRetry(managed: ManagedSession, delayMs = 500): void {
    if (this.stopping.signal.aborted || managed.flushRetryTimer || managed.pendingEvents.length === 0) return;
    managed.flushRetryTimer = setTimeout(() => {
      managed.flushRetryTimer = null;
      void this.flushSessionEvents(managed, true);
    }, delayMs);
    managed.flushRetryTimer.unref?.();
  }

  private recordLocallyTerminated(sessionId: string, leaseEpoch: number): void {
    this.locallyTerminatedSessions.delete(sessionId);
    this.locallyTerminatedSessions.set(sessionId, leaseEpoch);
    if (this.locallyTerminatedSessions.size > 512) {
      const oldest = this.locallyTerminatedSessions.keys().next().value;
      if (oldest !== undefined) this.locallyTerminatedSessions.delete(oldest);
    }
  }

  private enqueuePendingEvent(managed: ManagedSession, ev: RelayV2DriverEmittedEvent): void {
    const droppable = ev.kind === 'message.delta' || ev.kind === 'notice' || ev.kind === 'tool.start' || ev.kind === 'tool.result' || ev.kind === 'plan.update';
    if (managed.pendingEvents.length >= 2_048 && droppable) {
      const last = managed.pendingEvents[managed.pendingEvents.length - 1];
      if (!last || last.kind !== 'notice' || last.payload?.overflow !== true) {
        managed.pendingEvents.push({ event_id: 'ev_ovf_' + randomUUID().replace(/-/g, ''), ts: new Date().toISOString(), kind: 'notice', payload: { overflow: true, dropped_kind: ev.kind } });
      }
      return;
    }
    managed.pendingEvents.push(ev);
  }

  private async sendEventChunkWithBisect(
    managed: ManagedSession,
    batch: RelayV2DriverEmittedEvent[],
    fenceCodes: ReadonlySet<string>,
  ): Promise<{ verdict: 'ok' | 'fenced' | 'retry'; unsent: RelayV2DriverEmittedEvent[] }> {
    let res: WorkerRpcCallResult;
    try {
      res = await this.opts.rpc.pushEvents({ target_id: this.targetId, worker_incarnation_id: this.workerIncarnationId, session_id: managed.sessionId, lease_epoch: managed.leaseEpoch, events: batch });
    } catch { // silent-read-ok: preserve failed batch order on retry
      return { verdict: 'retry', unsent: batch };
    }
    if (res.ok) return { verdict: 'ok', unsent: [] };
    const code = typeof res.data?.code === 'string' ? res.data.code : '';
    if (res.status === 401 || res.status === 403 || (res.status === 409 && fenceCodes.has(code))) {
      this.selfFence.markFenced(managed.sessionId, `events_rejected_${res.status}_${code || 'fenced'}`);
      managed.pendingEvents.length = 0;
      return { verdict: 'fenced', unsent: [] };
    }
    if (res.status === 429 || res.status >= 500 || (res.status === 409 && code === 'session_reconciling')) {
      return { verdict: 'retry', unsent: batch };
    }
    // Non-fence 4xx poison-pill batch bisection: isolate bad event(s) without reordering siblings.
    if (batch.length > 1) {
      const mid = Math.floor(batch.length / 2);
      const left = await this.sendEventChunkWithBisect(managed, batch.slice(0, mid), fenceCodes);
      if (left.verdict !== 'ok') {
        return {
          verdict: left.verdict,
          unsent: left.verdict === 'retry' ? [...left.unsent, ...batch.slice(mid)] : [],
        };
      }
      return await this.sendEventChunkWithBisect(managed, batch.slice(mid), fenceCodes);
    }
    this.opts.onLog?.(`[worker] dropped poison-pill event ${batch[0]?.event_id ?? 'unknown'} (${res.status} ${code})`);
    return { verdict: 'ok', unsent: [] };
  }

  private async flushSessionEvents(managed: ManagedSession, fromRetryTimer = false): Promise<void> {
    while (managed.flushPromise) await managed.flushPromise;
    if (managed.pendingEvents.length === 0) return;
    if (managed.flushRetryTimer && !fromRetryTimer) return;
    const FENCE_CODES = new Set(['incarnation_superseded', 'lease_expired', 'epoch_mismatch', 'not_lease_owner', 'status_forbidden', 'stop_requested', 'grant_revoked']);
    const run = (async () => {
      while (managed.pendingEvents.length > 0) {
        if (!this.selfFence.checkSessionSync(managed.sessionId)) { managed.pendingEvents.length = 0; break; }
        const batch: RelayV2DriverEmittedEvent[] = [];
        let batchBytes = 512;
        while (managed.pendingEvents.length > 0 && batch.length < 64) {
          const evBytes = Buffer.byteLength(JSON.stringify(managed.pendingEvents[0]), 'utf8') + 2;
          if (batch.length > 0 && batchBytes + evBytes > 768 * 1024) break;
          batch.push(managed.pendingEvents.shift()!);
          batchBytes += evBytes;
        }
        const out = await this.sendEventChunkWithBisect(managed, batch, FENCE_CODES);
        if (out.verdict === 'retry') {
          if (out.unsent.length > 0) managed.pendingEvents.unshift(...out.unsent);
          this.scheduleEventFlushRetry(managed, 500);
          break;
        }
        if (out.verdict !== 'ok') break;
      }
    })();
    managed.flushPromise = run;
    try { await run; } finally { if (managed.flushPromise === run) managed.flushPromise = null; }
  }

  private async forwardApprovalRequest(sessionId: string, leaseEpoch: number, req: RelayV2DriverApprovalEvent): Promise<void> {
    const shown = [req.action, req.display_title, req.display_summary, req.form_schema, req.url_target];
    const blocked = !relayV2Sanitize(shown, { ...this.registry.hostSanitizeOpts(), detectOnly: true }).ok;
    if (blocked) this.opts.onLog?.(`approval_blocked session=${sessionId} req=${req.native_request_id}: relay_secret_blocked`);
    for (let attempt = 0; attempt < 3 && !blocked; attempt++) {
      if (this.stopping.signal.aborted || !this.selfFence.checkSessionSync(sessionId)) return;
      try {
        const res = await this.opts.rpc.submitApproval({
          target_id: this.targetId,
          worker_incarnation_id: this.workerIncarnationId,
          session_id: sessionId,
          lease_epoch: leaseEpoch,
          native_request_id: req.native_request_id,
          action_kind: req.action_kind,
          action: req.action,
          display_title: req.display_title,
          display_summary: req.display_summary,
          ...(req.expires_at ? { expires_at: req.expires_at } : {}),
          ...(req.form_schema ? { form_schema: req.form_schema } : {}),
          ...(req.url_target ? { url_target: req.url_target } : {}),
          turn_id: req.turn_id,
          item_id: req.item_id,
        });
        if (res.ok) return;
        if (res.status !== 429 && res.status < 500) break;
      } catch (err) {
        this.opts.onLog?.(`approval_submit_retry_error session=${sessionId} req=${req.native_request_id} attempt=${attempt + 1}: ${err instanceof Error ? err.message : String(err)}`);
      }
      if (attempt < 2) await new Promise((r) => setTimeout(r, 250 * (attempt + 1)));
    }
    const managed = this.sessions.get(sessionId);
    if (managed?.session.isAlive) {
      const cancelled = await managed.session.resolveApprovalDetailed({ nativeRequestId: req.native_request_id, decision: 'cancel' });
      if (!cancelled.ok) {
        this.opts.onLog?.(`approval_cancel_failed session=${sessionId} req=${req.native_request_id}: ${cancelled.error}`);
      }
    }
  }
}

export function createLocalUdsWorkerDaemon(opts: {
  env?: Record<string, string | undefined>;
  socketPath?: string;
  secretPath?: string;
  configPath?: string;
  targetId?: string;
  label?: string;
  experimentalAcpV2?: boolean;
  allowedDrivers?: readonly string[];
  enableClaudeCli?: boolean;
  enableCodexAppServer?: boolean;
  codexPinnedSchemaHashes?: readonly string[];
  ecosystemDrivers?: EcosystemDriversConfig;
  claudeBare?: boolean;
  approvalTimeoutMs?: number;
  heartbeatIntervalMs?: number;
  selfFenceMs?: number;
  pullWaitMs?: number;
  liveProbe?: boolean;
  now?: () => number;
  onLog?: (msg: string) => void;
}): RelayV2WorkerDaemon {
  const resolvedSock = resolveWorkerUdsPath({ env: opts.env, socketPath: opts.socketPath, ensureDir: false });
  const secretPath = opts.secretPath ?? resolveDefaultRelayV2SecretPath(opts.env);
  const bearerToken = readPrivateWorkerSecretFile(secretPath);
  const cfg = loadWorkerConfig({ configPath: opts.configPath, env: opts.env });
  const rpc = new RelayV2WorkerRpcClient({ mode: 'uds', socketPath: resolvedSock.socketPath, bearerToken });

  return new RelayV2WorkerDaemon({
    targetId: opts.targetId ?? cfg.target_id ?? RELAY_V2_LOCAL_UDS_TARGET_ID,
    label: opts.label ?? cfg.label ?? 'Local UDS Worker',
    kind: 'local_host',
    isolationLevel: cfg.isolation_level ?? 'same_uid_advisory',
    trustTier: cfg.trust_tier ?? 'owner_only',
    canEnforceApprovals: cfg.can_enforce_approvals ?? false,
    experimentalAcpV2: opts.experimentalAcpV2 ?? cfg.experimental_acp_v2 ?? false,
    allowedDrivers: opts.allowedDrivers ?? cfg.enabled_drivers,
    enableClaudeCli: opts.enableClaudeCli,
    enableCodexAppServer: opts.enableCodexAppServer ?? cfg.enable_codex_app_server ?? false,
    codexPinnedSchemaHashes: opts.codexPinnedSchemaHashes ?? cfg.codex_app_server_schema_hashes,
    ecosystemDrivers: opts.ecosystemDrivers ?? cfg.ecosystem_drivers,
    claudeBare: opts.claudeBare ?? cfg.claude_bare ?? false,
    approvalTimeoutMs: opts.approvalTimeoutMs,
    rpc,
    configPath: opts.configPath,
    env: opts.env,
    heartbeatIntervalMs: opts.heartbeatIntervalMs,
    selfFenceMs: opts.selfFenceMs,
    pullWaitMs: opts.pullWaitMs,
    liveProbe: opts.liveProbe,
    now: opts.now,
    onLog: opts.onLog,
  });
}
