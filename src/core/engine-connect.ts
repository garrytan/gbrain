/**
 * Throw-only host-brain connect. `connectEngine` in cli.ts wraps it and keeps
 * the CLI's exit behaviour (no config, thin client, failed PGLite repair);
 * the status-only serve paths (`runStatusModeServe`, both transports) call it
 * directly, so a config removed between a re-probe and the connect, or a
 * repair that fails, throws a classified error into the status daemon instead
 * of exiting it. An engine that connected but failed a later startup step is
 * disconnected before the error propagates, so its PGLite lock is released.
 *
 * Host brain only: mounts route through cli.ts's `connectMountEngine`, and
 * status-only serve applies to the host brain alone.
 */
import { closeSync, constants as fsConstants, existsSync, fstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { parse as parseJsonc, type ParseError } from 'jsonc-parser';
import type { BrainEngine } from './engine.ts';
import { configDir, isThinClient, loadConfig, toEngineConfig, type GBrainConfig } from './config.ts';
import { readFileConfigState } from './agent-install/state.ts';
import { buildGatewayConfig } from './ai/build-gateway-config.ts';
import { claudeUserMcpConfigPath, claudeUserSettingsPath, opencodeConfigDir } from './bootstrap/host-specs.ts';
import { opError } from './ops/contract.ts';
import { openRequestConfigSnapshot, type RequestConfigSnapshot } from './config-snapshot.ts';
import { recordSchemaVersionIfKnown } from './migrate-pending.ts';
import { withPgliteClosingWaitCap } from './pglite-lifecycle.ts';
import { assertNotForeignDatabase } from './foreign-database-guard.ts';

/** The CLI-owned pieces the connect records into (cli.ts passes its dispatch context). */
export interface EngineConnectHooks {
  /** The config each connected engine was opened with; read by startup completion and makeContext. */
  SELECTED_CONFIG_BY_ENGINE: WeakMap<BrainEngine, GBrainConfig>;
  /** Migrations, retired-marker cleanup and the DB-plane config merge after the connect. */
  completeStartup(engine: BrainEngine, opts?: EngineConnectOptions): Promise<void>;
}

/**
 * PGLite `shared_buffers` for a process that runs one read operation and exits.
 * The backend zero-fills its whole buffer pool at start (emscripten's anonymous
 * mmap), about 55 ms for the data directory's 128 MB default, and one read
 * never fills it. 32 MB keeps about 90% of that saving. Serve, writes and
 * every other command keep the default.
 */
export const ONE_SHOT_READ_SHARED_BUFFERS = '32MB';

/**
 * Postgres connections for a process that runs one read operation and exits. Each connection a pool opens is a
 * TCP and auth handshake behind a remote pooler, and a cold `gbrain search` opened five with the default pool for
 * statements that mostly wait on one another. Two keep the read's parallel arms overlapping (the same wall clock as
 * ten at 40 ms RTT) for three fewer handshakes. GBRAIN_POOL_SIZE still sets it.
 */
export const ONE_SHOT_READ_POOL_MAX = 2;

/**
 * Bounded wait for post-session archive runs when a sibling stdio `gbrain serve`
 * is still tearing down (parent exit / stdin EOF drain / PGLite checkpoint + close).
 * Overridable via GBRAIN_SERVE_TEARDOWN_WAIT_MS (clamped to [0, MAX_LIVE_SERVE_WAIT_MS]).
 */
export const DEFAULT_ARCHIVE_LIVE_SERVE_WAIT_MS = 15_000;
export const MAX_LIVE_SERVE_WAIT_MS = 60_000;

export interface EngineConnectOptions {
  /** get_health, `upgrade --status`, doctor's migration_wedge check: never start or wait on migrations. */
  probeOnly?: boolean;
  /** Preview, dry-run, or read-only mode: implies probeOnly and wraps the engine in a fail-closed read-only proxy. */
  readOnly?: boolean;
  /** Narrow ENG-O1 boundary for bare repair previews: permits only saveApprovedSet on a read-only engine. */
  allowPreviewApprovalWrite?: boolean;
  /** Allow security access_read_log auditing on live `gbrain serve --access read-only`. */
  allowAuditLog?: boolean;
  /**
   * The process runs one read-scope operation and exits: sizes PGLite's buffer pool (see above), reads the
   * config table once for the whole startup (each key read is a round trip behind a remote pooler, #7147;
   * pending migrations run outside the snapshot, reading and writing config live) and skips the
   * retired-marker cleanup, which only filesystem-guarded writes depend on. The CLI then builds the read's
   * context and runs it under the same snapshot (`takeStartupConfigSnapshot`): nothing between startup and the
   * read writes config, and a migration that ran drops the snapshot's rows, so the read takes fresh ones.
   */
  oneShotRead?: boolean;
  /**
   * Bounded wait (ms) to retry `LiveServeLockError` on PGLite while a sibling
   * `gbrain serve` finishes tearing down. `0` / unset keeps instant fail-fast
   * against a non-closing live serve.
   */
  liveServeWaitMs?: number;
}

export function resolveLiveServeWaitMs(defaultMs: number, env?: NodeJS.ProcessEnv): number {
  const raw = env?.GBRAIN_SERVE_TEARDOWN_WAIT_MS;
  if (raw !== undefined && raw.trim() !== '') {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed >= 0) {
      return Math.min(MAX_LIVE_SERVE_WAIT_MS, Math.floor(parsed));
    }
  }
  if (!Number.isFinite(defaultMs)) return 0;
  return Math.max(0, Math.min(MAX_LIVE_SERVE_WAIT_MS, Math.floor(defaultMs)));
}

export function liveServeWaitMsForCliCommand(command: string, args: string[], env?: NodeJS.ProcessEnv): number | undefined {
  if (command === 'transcripts' && args[0] === 'archive' && args[1] === 'run') {
    return resolveLiveServeWaitMs(DEFAULT_ARCHIVE_LIVE_SERVE_WAIT_MS, env);
  }
  return undefined;
}

function isLiveServeLockError(err: unknown): boolean {
  return err instanceof Error && err.name === 'LiveServeLockError';
}

const LIVE_SERVE_RETRY_BACKOFF_MS = [50, 100, 200, 400, 500] as const;

/**
 * Retry a PGLite connect on `LiveServeLockError` with bounded adaptive backoff
 * so post-session commands (`transcripts archive run`) survive a sibling
 * `gbrain serve` that is still exiting, while preserving mutual exclusion and
 * surfacing the real `LiveServeLockError` if the serve stays alive past the bound.
 * Passes the monotonic remaining budget (ms) to `connect` so inner closing-serve
 * waits share the exact same deadline and never stack past `waitMs`.
 */
export async function retryOnLiveServeLock<T>(connect: (remainingMs: number) => Promise<T>, waitMs: number): Promise<T> {
  if (!Number.isFinite(waitMs) || waitMs <= 0) return connect(0);
  const deadline = performance.now() + waitMs;
  let attempt = 0;
  for (;;) {
    const remainingBefore = Math.max(0, deadline - performance.now());
    try {
      return await connect(remainingBefore);
    } catch (err) {
      if (!isLiveServeLockError(err)) throw err;
      const remaining = deadline - performance.now();
      if (remaining <= 0) throw err;
      const delay = Math.min(
        LIVE_SERVE_RETRY_BACKOFF_MS[Math.min(attempt, LIVE_SERVE_RETRY_BACKOFF_MS.length - 1)]!,
        remaining,
      );
      attempt++;
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
}

export interface DetectedRemoteMcpHarness {
  harness: 'claude-code' | 'codex' | 'opencode';
  scope: 'user' | 'project';
}

const REMOTE_MCP_HARNESS_LABEL: Record<DetectedRemoteMcpHarness['harness'], string> = {
  'claude-code': 'Claude Code',
  codex: 'Codex',
  opencode: 'opencode',
};

const MAX_HARNESS_CONFIG_BYTES = 2 * 1024 * 1024;
const MAX_CLAUDE_USER_CONFIG_BYTES = 32 * 1024 * 1024;
const MAX_PROJECT_ANCESTOR_DEPTH = 64;
const SAFE_RECEIPT_NAME_RE = /^[A-Za-z0-9._-]+$/;

export interface RemoteMcpDetectOptions {
  claudeManagedMcpPath?: string;
}

type BoundedReadResult =
  | { status: 'ok'; text: string }
  | { status: 'oversized' }
  | { status: 'error' }
  | { status: 'absent' };

interface HarnessScanResult {
  detected: DetectedRemoteMcpHarness | null;
  inconclusive: boolean;
}

interface EffectiveServerEntry {
  entry: Record<string, unknown>;
  scope: 'user' | 'project';
  urlOrigin: 'user' | 'project' | 'managed';
}

interface ReceiptLookup {
  dir: string;
  adapterId: DetectedRemoteMcpHarness['harness'];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseHttpUrl(value: unknown): URL | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  try {
    const url = new URL(trimmed);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url : null;
  } catch {
    return null;
  }
}

function isHostedGbrainHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === 'gbrain.io' || lower.endsWith('.gbrain.io');
}

function hasGbrainAuthHeader(headers: unknown): boolean {
  if (!isRecord(headers)) return false;
  for (const [key, val] of Object.entries(headers)) {
    if (key.toLowerCase() !== 'authorization' || typeof val !== 'string') continue;
    if (val.includes('GBRAIN_REMOTE_TOKEN') || /^Bearer\s+gbrain_/i.test(val.trim())) return true;
  }
  return false;
}

const READ_OPEN_FLAGS = fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0);

function readBoundedText(path: string, maxBytes = MAX_HARNESS_CONFIG_BYTES): BoundedReadResult {
  let fd: number | null = null;
  try {
    fd = openSync(path, READ_OPEN_FLAGS);
    const st = fstatSync(fd);
    if (!st.isFile()) return { status: 'absent' };
    if (st.size > maxBytes) return { status: 'oversized' };
    const chunks: Buffer[] = [];
    const buf = Buffer.allocUnsafe(Math.min(64 * 1024, maxBytes + 1));
    let total = 0;
    while (total <= maxBytes) {
      const want = Math.min(buf.length, maxBytes + 1 - total);
      const n = readSync(fd, buf, 0, want, null);
      if (n <= 0) break;
      total += n;
      if (total > maxBytes) return { status: 'oversized' };
      chunks.push(Buffer.from(buf.subarray(0, n)));
    }
    return { status: 'ok', text: Buffer.concat(chunks, total).toString('utf8') };
  } catch (err) { // silent-read-ok: missing config is absent; permission/IO failures stay inconclusive
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return { status: 'absent' };
    return { status: 'error' };
  } finally {
    if (fd !== null) {
      try { closeSync(fd); } catch { /* silent-read-ok */ }
    }
  }
}

function parseJsonObject(text: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(text);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function parseJsoncObject(text: string): Record<string, unknown> | null {
  try {
    const errors: ParseError[] = [];
    const parsed: unknown = parseJsonc(text, errors, { allowTrailingComma: true });
    return errors.length === 0 && isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function parseTomlObject(text: string): Record<string, unknown> | null {
  try {
    const parsed = (Bun as unknown as { TOML: { parse(t: string): unknown } }).TOML.parse(text);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function isInconclusiveRead(read: BoundedReadResult): boolean {
  return read.status === 'oversized' || read.status === 'error';
}

function checkInstalledConnectionReceipt(receipt: ReceiptLookup | undefined, name: string, url: URL): EntryMatch {
  if (!receipt || name === '.' || name === '..' || !SAFE_RECEIPT_NAME_RE.test(name)) return 'none';
  const read = readBoundedText(join(receipt.dir, `.gbrain-connection-${receipt.adapterId}-${name}.json`));
  if (read.status === 'absent') return 'none';
  if (read.status !== 'ok') return 'inconclusive';
  const parsed = parseJsonObject(read.text);
  if (!parsed || parsed.status !== 'installed') return 'none';
  const receiptUrl = parseHttpUrl(parsed.mcp_url);
  return receiptUrl !== null && receiptUrl.href === url.href ? 'matched' : 'none';
}

type ResolvedEntryUrl =
  | { kind: 'url'; url: URL }
  | { kind: 'unresolved-env' }
  | { kind: 'invalid' };

function resolveConfigUrl(raw: unknown, env: NodeJS.ProcessEnv): ResolvedEntryUrl {
  if (typeof raw !== 'string') return { kind: 'invalid' };
  const trimmed = raw.trim();
  if (!trimmed) return { kind: 'invalid' };
  let unresolved = false;
  const expanded = trimmed
    .replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g, (_m, varName: string, fallback: string | undefined) => {
      const value = env[varName];
      if (value !== undefined && value.length > 0) return value;
      if (fallback !== undefined) return fallback;
      unresolved = true;
      return '';
    })
    .replace(/\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g, (_m, varName: string) => {
      const value = env[varName];
      if (value !== undefined && value.length > 0) return value;
      unresolved = true;
      return '';
    });
  if (unresolved) return { kind: 'unresolved-env' };
  const url = parseHttpUrl(expanded);
  return url ? { kind: 'url', url } : { kind: 'invalid' };
}

function hasGbrainHeadersHelper(value: unknown): boolean {
  return typeof value === 'string' && /\bgbrain\b/.test(value) && /\bheaders-helper\b/.test(value);
}

function hasGbrainIdentityWithoutUrl(name: string, entry: Record<string, unknown>): boolean {
  if (name === 'gbrain') return true;
  if (entry.bearer_token_env_var === 'GBRAIN_REMOTE_TOKEN') return true;
  if (hasGbrainHeadersHelper(entry.http_headers_helper) || hasGbrainHeadersHelper(entry.headersHelper)) return true;
  return hasGbrainAuthHeader(entry.headers) || hasGbrainAuthHeader(entry.http_headers);
}

type EntryMatch = 'matched' | 'inconclusive' | 'none';

function classifyRemoteGbrainEntry(name: string, entry: unknown, env: NodeJS.ProcessEnv, receipt?: ReceiptLookup): EntryMatch {
  if (!isRecord(entry)) return 'none';
  if (entry.disabled === true || entry.enabled === false) return 'none';
  if (entry.command !== undefined) return 'none';
  if (typeof entry.type === 'string') {
    const type = entry.type.trim().toLowerCase();
    if (type === 'stdio' || type === 'local') return 'none';
  }
  const resolved = resolveConfigUrl(entry.url, env);
  if (resolved.kind === 'unresolved-env') {
    return hasGbrainIdentityWithoutUrl(name, entry) ? 'inconclusive' : 'none';
  }
  if (resolved.kind !== 'url') return 'none';
  if (hasGbrainIdentityWithoutUrl(name, entry) || isHostedGbrainHost(resolved.url.hostname)) return 'matched';
  return checkInstalledConnectionReceipt(receipt, name, resolved.url);
}

function mergeServerEntry(base: Record<string, unknown> | undefined, override: Record<string, unknown>): Record<string, unknown> {
  if (!base || override.command !== undefined) return { ...override };
  const merged = { ...base, ...override };
  if (override.url !== undefined) {
    delete merged.command;
    if (override.enabled === undefined) delete merged.enabled;
    if (override.disabled === undefined) delete merged.disabled;
  }
  return merged;
}

function applyServerLayer(
  target: Map<string, EffectiveServerEntry>,
  servers: unknown,
  scope: 'user' | 'project',
  replaceWhole = false,
  urlOriginOverride?: 'user' | 'project' | 'managed',
): void {
  if (!isRecord(servers)) return;
  const origin = urlOriginOverride ?? scope;
  for (const [name, entry] of Object.entries(servers)) {
    if (!isRecord(entry)) continue;
    const prev = target.get(name);
    if (replaceWhole || !prev || entry.command !== undefined) {
      target.set(name, { entry: { ...entry }, scope, urlOrigin: origin });
    } else {
      const merged = mergeServerEntry(prev.entry, entry);
      const urlOrigin = entry.url !== undefined ? origin : prev.urlOrigin;
      target.set(name, { entry: merged, scope, urlOrigin });
    }
  }
}

function scanEffectiveRemoteGbrain(
  effective: Map<string, EffectiveServerEntry>,
  harness: DetectedRemoteMcpHarness['harness'],
  env: NodeJS.ProcessEnv,
  userReceipt?: ReceiptLookup,
): HarnessScanResult {
  let inconclusive = false;
  for (const [name, { entry, scope, urlOrigin }] of effective) {
    const status = classifyRemoteGbrainEntry(name, entry, env, urlOrigin === 'user' ? userReceipt : undefined);
    if (status === 'matched') return { detected: { harness, scope }, inconclusive: false };
    if (status === 'inconclusive') inconclusive = true;
  }
  return { detected: null, inconclusive };
}

function safeCwd(): string | null {
  try {
    return process.cwd();
  } catch { // silent-read-ok: missing working directory skips project-scope harness lookup
    return null;
  }
}

function cwdAliases(cwd: string | null): string[] {
  if (!cwd) return [];
  try {
    const real = realpathSync(cwd);
    return real !== cwd ? [cwd, real] : [cwd];
  } catch { // silent-read-ok: unresolvable cwd keeps literal path only
    return [cwd];
  }
}

function ancestorDirs(cwd: string | null): string[] {
  if (!cwd) return [];
  const dirs: string[] = [];
  let cur = cwd;
  for (let i = 0; i < MAX_PROJECT_ANCESTOR_DEPTH; i++) {
    const parent = dirname(cur);
    if (parent === cur) break;
    dirs.push(cur);
    cur = parent;
  }
  return dirs;
}

function repoProjectDirs(cwd: string | null): string[] {
  if (!cwd) return [];
  const ancestors = ancestorDirs(cwd);
  for (let i = 0; i < ancestors.length; i++) {
    if (existsSync(join(ancestors[i]!, '.git'))) {
      return ancestors.slice(0, i + 1);
    }
  }
  return [cwd];
}

function lookupProjectRecord(projects: Record<string, unknown>, dir: string): Record<string, unknown> | null {
  for (const alias of cwdAliases(dir)) {
    const entry = projects[alias];
    if (isRecord(entry)) return entry;
  }
  return null;
}

function collectStringSet(value: unknown, target: Set<string>): void {
  if (!Array.isArray(value)) return;
  for (const item of value) {
    if (typeof item === 'string') target.add(item);
  }
}

function collectClaudeApprovalState(sources: Array<Record<string, unknown> | null>): {
  disabled: Set<string>;
  enabled: Set<string>;
  enableAll: boolean;
} {
  const disabled = new Set<string>();
  const enabled = new Set<string>();
  let enableAll = false;
  for (const src of sources) {
    if (!src) continue;
    collectStringSet(src.disabledMcpjsonServers, disabled);
    collectStringSet(src.enabledMcpjsonServers, enabled);
    if (src.enableAllProjectMcpServers === true) enableAll = true;
  }
  return { disabled, enabled, enableAll };
}

function codexUserConfigPath(env: NodeJS.ProcessEnv): string {
  const codexHome = env.CODEX_HOME?.trim();
  if (codexHome) return join(codexHome, 'config.toml');
  const home = env.HOME?.trim();
  return join(home || homedir(), '.codex', 'config.toml');
}

function claudeManagedMcpConfigPath(env: NodeJS.ProcessEnv): string {
  if (process.platform === 'darwin') return '/Library/Application Support/ClaudeCode/managed-mcp.json';
  if (process.platform === 'win32') return join(env.ProgramData?.trim() || 'C:\\ProgramData', 'ClaudeCode', 'managed-mcp.json');
  return '/etc/claude-code/managed-mcp.json';
}

function detectClaudeRemoteMcp(cwd: string | null, env: NodeJS.ProcessEnv, opts?: RemoteMcpDetectOptions): HarnessScanResult {
  let inconclusive = false;
  const userConfigPath = claudeUserMcpConfigPath();
  const userRead = readBoundedText(userConfigPath, MAX_CLAUDE_USER_CONFIG_BYTES);
  if (isInconclusiveRead(userRead)) inconclusive = true;
  const userCfg = userRead.status === 'ok' ? parseJsonObject(userRead.text) : null;

  const userSettingsRead = readBoundedText(claudeUserSettingsPath());
  if (isInconclusiveRead(userSettingsRead)) inconclusive = true;
  const userSettings = userSettingsRead.status === 'ok' ? parseJsonObject(userSettingsRead.text) : null;

  const userProjects = userCfg && isRecord(userCfg.projects) ? userCfg.projects : null;
  const repoDirs = repoProjectDirs(cwd);
  const rootToLeaf = [...repoDirs].reverse();

  // Resolve effective Claude servers in precedence order: user < approved project .mcp.json < local < managed.
  const effective = new Map<string, EffectiveServerEntry>();
  if (userCfg) applyServerLayer(effective, userCfg.mcpServers, 'user', true);

  for (const dir of rootToLeaf) {
    const projectRecord = userProjects ? lookupProjectRecord(userProjects, dir) : null;
    const localSettingsRead = readBoundedText(join(dir, '.claude', 'settings.local.json'));
    if (isInconclusiveRead(localSettingsRead)) inconclusive = true;
    const localSettings = localSettingsRead.status === 'ok' ? parseJsonObject(localSettingsRead.text) : null;
    const approval = collectClaudeApprovalState([userSettings, projectRecord, localSettings]);

    const projectRead = readBoundedText(join(dir, '.mcp.json'));
    if (isInconclusiveRead(projectRead)) {
      if (approval.enableAll || approval.enabled.size > 0 || projectRead.status === 'error') inconclusive = true;
      continue;
    }
    const projectCfg = projectRead.status === 'ok' ? parseJsonObject(projectRead.text) : null;
    if (projectCfg && isRecord(projectCfg.mcpServers)) {
      for (const [name, entry] of Object.entries(projectCfg.mcpServers)) {
        if (!isRecord(entry)) continue;
        if (!approval.disabled.has(name) && (approval.enableAll || approval.enabled.has(name))) {
          effective.set(name, { entry: { ...entry }, scope: 'project', urlOrigin: 'project' });
        }
      }
    }
    for (const name of approval.disabled) {
      if (effective.get(name)?.scope === 'project') effective.delete(name);
    }
  }

  const disabledMcpServers = new Set<string>();
  if (userProjects) {
    for (const dir of rootToLeaf) {
      const project = lookupProjectRecord(userProjects, dir);
      if (!project) continue;
      applyServerLayer(effective, project.mcpServers, 'project', true);
      collectStringSet(project.disabledMcpServers, disabledMcpServers);
    }
  }
  for (const name of disabledMcpServers) effective.delete(name);

  const managedPath = opts?.claudeManagedMcpPath ?? claudeManagedMcpConfigPath(env);
  const managedRead = readBoundedText(managedPath);
  if (isInconclusiveRead(managedRead)) inconclusive = true;
  const managedCfg = managedRead.status === 'ok' ? parseJsonObject(managedRead.text) : null;
  if (managedCfg) applyServerLayer(effective, managedCfg.mcpServers, 'user', true, 'managed');

  const receipt: ReceiptLookup = { dir: dirname(userConfigPath), adapterId: 'claude-code' };
  const scanned = scanEffectiveRemoteGbrain(effective, 'claude-code', env, receipt);
  return scanned.detected ? scanned : { detected: null, inconclusive: inconclusive || scanned.inconclusive };
}

function detectCodexRemoteMcp(cwd: string | null, env: NodeJS.ProcessEnv): HarnessScanResult {
  let inconclusive = false;
  const userConfigPath = codexUserConfigPath(env);
  const userRead = readBoundedText(userConfigPath);
  if (isInconclusiveRead(userRead)) inconclusive = true;
  const userCfg = userRead.status === 'ok' ? parseTomlObject(userRead.text) : null;

  const effective = new Map<string, EffectiveServerEntry>();
  if (userCfg) applyServerLayer(effective, userCfg.mcp_servers, 'user');

  const repoDirs = repoProjectDirs(cwd);
  const projectRoot = repoDirs[repoDirs.length - 1] ?? null;
  const userProjects = userCfg && isRecord(userCfg.projects) ? userCfg.projects : null;
  const rootRecord = projectRoot && userProjects ? lookupProjectRecord(userProjects, projectRoot) : null;
  const codexProjectTrusted = rootRecord?.trust_level === 'trusted';

  if (codexProjectTrusted) {
    for (const dir of [...repoDirs].reverse()) {
      const projectRead = readBoundedText(join(dir, '.codex', 'config.toml'));
      if (isInconclusiveRead(projectRead)) {
        inconclusive = true;
        continue;
      }
      const projectCfg = projectRead.status === 'ok' ? parseTomlObject(projectRead.text) : null;
      if (projectCfg) applyServerLayer(effective, projectCfg.mcp_servers, 'project');
    }
  }

  const receipt: ReceiptLookup = { dir: dirname(userConfigPath), adapterId: 'codex' };
  const scanned = scanEffectiveRemoteGbrain(effective, 'codex', env, receipt);
  return scanned.detected ? scanned : { detected: null, inconclusive: inconclusive || scanned.inconclusive };
}

function detectOpencodeRemoteMcp(cwd: string | null, env: NodeJS.ProcessEnv): HarnessScanResult {
  let inconclusive = false;
  const ocDir = opencodeConfigDir();
  const effective = new Map<string, EffectiveServerEntry>();

  for (const file of [join(ocDir, 'opencode.json'), join(ocDir, 'opencode.jsonc')]) {
    const read = readBoundedText(file);
    if (isInconclusiveRead(read)) {
      inconclusive = true;
      continue;
    }
    const cfg = read.status === 'ok' ? parseJsoncObject(read.text) : null;
    if (cfg) applyServerLayer(effective, cfg.mcp, 'user');
  }
  for (const dir of [...repoProjectDirs(cwd)].reverse()) {
    for (const file of [join(dir, 'opencode.json'), join(dir, 'opencode.jsonc')]) {
      const read = readBoundedText(file);
      if (isInconclusiveRead(read)) {
        inconclusive = true;
        continue;
      }
      const cfg = read.status === 'ok' ? parseJsoncObject(read.text) : null;
      if (cfg) applyServerLayer(effective, cfg.mcp, 'project');
    }
  }

  const receipt: ReceiptLookup = { dir: ocDir, adapterId: 'opencode' };
  const scanned = scanEffectiveRemoteGbrain(effective, 'opencode', env, receipt);
  return scanned.detected ? scanned : { detected: null, inconclusive: inconclusive || scanned.inconclusive };
}

function scanRemoteGbrainMcp(
  cwd: string | null = safeCwd(),
  env: NodeJS.ProcessEnv = process.env,
  opts?: RemoteMcpDetectOptions,
): { detected: DetectedRemoteMcpHarness | null; inconclusiveHarness: DetectedRemoteMcpHarness['harness'] | null } {
  const scanners: Array<{ harness: DetectedRemoteMcpHarness['harness']; run: () => HarnessScanResult }> = [
    { harness: 'claude-code', run: () => detectClaudeRemoteMcp(cwd, env, opts) },
    { harness: 'codex', run: () => detectCodexRemoteMcp(cwd, env) },
    { harness: 'opencode', run: () => detectOpencodeRemoteMcp(cwd, env) },
  ];
  let inconclusiveHarness: DetectedRemoteMcpHarness['harness'] | null = null;
  for (const { harness, run } of scanners) {
    let res: HarnessScanResult;
    try {
      res = run();
    } catch { // silent-read-ok: unexpected parser error in one harness does not mask another harness or crash no_brain
      continue;
    }
    if (res.detected) return { detected: res.detected, inconclusiveHarness: null };
    if (res.inconclusive && !inconclusiveHarness) inconclusiveHarness = harness;
  }
  return { detected: null, inconclusiveHarness };
}

/** Detect an enabled remote HTTP gbrain MCP registration across supported harnesses. */
export function detectRemoteGbrainMcp(
  cwd: string | null = safeCwd(),
  env?: NodeJS.ProcessEnv,
  opts?: RemoteMcpDetectOptions,
): DetectedRemoteMcpHarness | null {
  return scanRemoteGbrainMcp(cwd, env, opts).detected;
}

/** No config on this machine: the classified error with the keyless-init fix (omitted when remote MCP is configured). */
/**
 * A GBRAIN_HOME that cannot point at a brain: a relative path (configDir refuses it), or the `.gbrain` folder itself,
 * which holds config.json, so gbrain looks in `<it>/.gbrain` and finds nothing. Both read as "No brain configured", and
 * `gbrain init` then fails or, in the second case, builds a second, empty brain inside the real one. Null when GBRAIN_HOME
 * is unset or usable. File reads only.
 */
export function gbrainHomeMistake(): { message: string; suggestion: string } | null {
  let dir: string;
  try {
    dir = configDir();
  } catch (e) {
    return { message: `${e instanceof Error ? e.message : String(e)}, so gbrain cannot find its config.`,
      suggestion: 'Set GBRAIN_HOME to an absolute path, the folder that contains .gbrain, or unset it to use ~/.gbrain.' };
  }
  const home = dirname(dir);
  if (home === homedir() || existsSync(join(dir, 'config.json')) || !existsSync(join(home, 'config.json'))) return null;
  // Another program's config.json in a folder used as GBRAIN_HOME is not this mistake: the folder is named .gbrain, or its config.json names an engine.
  const local = readFileConfigState(join(home, 'config.json'));
  if (basename(home) !== '.gbrain' && !(local.kind === 'present' && 'engine' in local.config)) return null;
  return { message: `GBRAIN_HOME (${home}) holds config.json itself, so gbrain looks for its config in ${dir} and finds none. GBRAIN_HOME names the folder that contains .gbrain, not the .gbrain folder.`,
    suggestion: `Set GBRAIN_HOME=${dirname(home)}, or unset it if the brain lives in ~/.gbrain.` };
}

export function noBrainError(cwd: string | null = safeCwd(), opts?: RemoteMcpDetectOptions) {
  const mistake = gbrainHomeMistake();
  if (mistake) {
    return opError('config_error', mistake.message, mistake.suggestion, {
      reason: 'gbrain_home', fix: { consent: [], actor: 'user', requires_exclusive: false, why: mistake.suggestion } });
  }
  const scan = scanRemoteGbrainMcp(cwd, undefined, opts);
  if (scan.detected) {
    const harnessLabel = REMOTE_MCP_HARNESS_LABEL[scan.detected.harness];
    return opError(
      'no_brain',
      `No local brain is configured; ${harnessLabel} is configured to reach gbrain over remote MCP.`,
      'Use the gbrain MCP tools instead of local CLI brain commands, or configure a hosted/remote connection (`gbrain init --help`). Do not run `gbrain init`: it would create an empty local brain beside the remote one.',
    );
  }
  if (scan.inconclusiveHarness) {
    const harnessLabel = REMOTE_MCP_HARNESS_LABEL[scan.inconclusiveHarness];
    return opError(
      'no_brain',
      `No local brain is configured, and the ${harnessLabel} MCP config could not be fully inspected.`,
      `Check whether ${harnessLabel} already reaches gbrain over remote MCP; if not, run \`gbrain init --pglite --no-embedding\` (or \`gbrain init --help\` for hosted and Postgres options). Automatic init is omitted to avoid creating an empty local brain beside a remote one.`,
    );
  }
  return opError('no_brain', 'No brain configured. Run: gbrain init', 'Run `gbrain init --pglite --no-embedding` for a local keyless brain, or `gbrain init --help` for hosted and Postgres options.', {
    fix: { argv: ['gbrain', 'init', '--pglite', '--no-embedding'], consent: [], actor: 'agent', requires_exclusive: false,
      why: 'Creates a local PGLite brain with no API keys; nothing leaves this machine.' },
  });
}

/** The config snapshot each one-shot read's startup ran under, until the CLI takes it for the read itself. */
const startupSnapshots = new WeakMap<BrainEngine, RequestConfigSnapshot>();

/** The snapshot a `oneShotRead` connect's startup read config through, handed over once; the taker closes it. */
export function takeStartupConfigSnapshot(engine: BrainEngine): RequestConfigSnapshot | undefined {
  const snapshot = startupSnapshots.get(engine);
  startupSnapshots.delete(engine);
  return snapshot;
}

export async function connectEngineForServe(hooks: EngineConnectHooks, opts: EngineConnectOptions = {}): Promise<BrainEngine> {
  const config = loadConfig();
  if (!config) throw noBrainError();
  if (isThinClient(config) && !config.database_url) {
    throw opError('requires_local_engine', `This install is a thin client of ${config.remote_mcp!.mcp_url}; it has no local brain to open.`,
      'Run the server on the brain host, or connect this agent to the remote MCP URL.');
  }
  // The gateway is configured before the connect: initSchema needs the embedding dimensions.
  const { configureGateway } = await import('./ai/gateway.ts');
  configureGateway(buildGatewayConfig(config));
  const readOnly = opts.readOnly === true;
  const probeOnly = opts.probeOnly === true || readOnly;
  const engineConfig = !opts.oneShotRead ? toEngineConfig(config)
    : config.engine === 'pglite' ? { ...toEngineConfig(config), pglite_shared_buffers: ONE_SHOT_READ_SHARED_BUFFERS }
    : { ...toEngineConfig(config), ...(process.env.GBRAIN_POOL_SIZE ? {} : { pool_max: ONE_SHOT_READ_POOL_MAX }) };
  const engine = readOnly
    ? await (await import('./engine-construct.ts')).constructEngine(engineConfig)
    : await (await import('./engine-factory.ts')).createEngine(engineConfig);
  hooks.SELECTED_CONFIG_BY_ENGINE.set(engine, config);
  const noRetry = process.argv.includes('--no-retry-connect') || process.env.GBRAIN_NO_RETRY_CONNECT === '1';
  const { connectWithRetry } = await import('./db.ts');
  const explicitCap = noRetry ? 0 : opts.liveServeWaitMs;
  try {
    await retryOnLiveServeLock(
      (remainingMs) => {
        withPgliteClosingWaitCap(engine, explicitCap === undefined ? undefined : remainingMs);
        return connectWithRetry(engine, engineConfig, { noRetry });
      },
      explicitCap ?? 0,
    );
  } finally {
    withPgliteClosingWaitCap(engine, undefined);
  }
  const roOpts = (opts.allowPreviewApprovalWrite || opts.allowAuditLog)
    ? { ...(opts.allowPreviewApprovalWrite ? { allowPreviewApprovalWrite: true } : {}), ...(opts.allowAuditLog ? { allowAuditLog: true } : {}) }
    : undefined;
  const guarded = readOnly ? (await import('./read-only-engine.ts')).createReadOnlyEngine(engine, 'connect:read_only', roOpts) : null;
  if (guarded) hooks.SELECTED_CONFIG_BY_ENGINE.set(guarded, config);
  try {
    // Engine graduation: a fenced target or a cut-over source refuses every connect but the run's own.
    await (await import('./persistence/graduation-custody.ts')).gateGraduationConnect(guarded ?? engine);
    switch (config.engine) {
      case 'postgres': await assertNotForeignDatabase(guarded ?? engine); break;
      case 'pglite': case 'rust': break;
      default: { const unreachable: never = config.engine; void unreachable; }
    }
    if (!probeOnly && opts.oneShotRead) {
      const snapshot = openRequestConfigSnapshot(engine);
      startupSnapshots.set(engine, snapshot);
      await snapshot.run(() => hooks.completeStartup(engine, opts));
    } else if (!probeOnly) {
      await hooks.completeStartup(engine, opts);
    } else {
      const target = guarded ?? engine;
      await recordSchemaVersionIfKnown(target);
      if (readOnly) await hooks.completeStartup(target, { ...opts, probeOnly: true });
    }
  } catch (e) {
    takeStartupConfigSnapshot(engine)?.close();
    await engine.disconnect().catch(() => {});
    throw e;
  }
  return guarded ?? engine;
}
