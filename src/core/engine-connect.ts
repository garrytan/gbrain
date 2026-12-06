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
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { parse as parseJsonc, type ParseError } from 'jsonc-parser';
import type { BrainEngine } from './engine.ts';
import { isThinClient, loadConfig, toEngineConfig, type GBrainConfig } from './config.ts';
import { buildGatewayConfig } from './ai/build-gateway-config.ts';
import { claudeUserMcpConfigPath, claudeUserSettingsPath, opencodeConfigDir } from './bootstrap/host-specs.ts';
import { opError } from './ops/contract.ts';
import { openRequestConfigSnapshot, type RequestConfigSnapshot } from './config-snapshot.ts';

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

export interface EngineConnectOptions {
  /** get_health, `upgrade --status`, doctor's migration_wedge check: never start or wait on migrations. */
  probeOnly?: boolean;
  /**
   * The process runs one read-scope operation and exits: sizes PGLite's buffer pool (see above), reads the
   * config table once for the whole startup (each key read is a round trip behind a remote pooler, #7147;
   * pending migrations run outside the snapshot, reading and writing config live) and skips the
   * retired-marker cleanup, which only filesystem-guarded writes depend on. The CLI then builds the read's
   * context and runs it under the same snapshot (`takeStartupConfigSnapshot`): nothing between startup and the
   * read writes config, and a migration that ran drops the snapshot's rows, so the read takes fresh ones.
   */
  oneShotRead?: boolean;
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

type BoundedReadResult =
  | { status: 'ok'; text: string }
  | { status: 'oversized' }
  | { status: 'absent' };

interface HarnessScanResult {
  detected: DetectedRemoteMcpHarness | null;
  inconclusive: boolean;
}

interface EffectiveServerEntry {
  entry: Record<string, unknown>;
  scope: 'user' | 'project';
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

function readBoundedText(path: string, maxBytes = MAX_HARNESS_CONFIG_BYTES): BoundedReadResult {
  if (!existsSync(path)) return { status: 'absent' };
  try {
    const st = statSync(path);
    if (!st.isFile()) return { status: 'absent' };
    if (st.size > maxBytes) return { status: 'oversized' };
    return { status: 'ok', text: readFileSync(path, 'utf8') };
  } catch { // silent-read-ok: unreadable harness config falls back to normal no_brain guidance
    return { status: 'absent' };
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
  const errors: ParseError[] = [];
  const parsed: unknown = parseJsonc(text, errors, { allowTrailingComma: true });
  return errors.length === 0 && isRecord(parsed) ? parsed : null;
}

function parseTomlObject(text: string): Record<string, unknown> | null {
  try {
    const parsed = (Bun as unknown as { TOML: { parse(t: string): unknown } }).TOML.parse(text);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function hasInstalledConnectionReceipt(receipt: ReceiptLookup | undefined, name: string, url: URL): boolean {
  if (!receipt || name === '.' || name === '..' || !SAFE_RECEIPT_NAME_RE.test(name)) return false;
  const read = readBoundedText(join(receipt.dir, `.gbrain-connection-${receipt.adapterId}-${name}.json`));
  if (read.status !== 'ok') return false;
  const parsed = parseJsonObject(read.text);
  if (!parsed || parsed.status !== 'installed') return false;
  const receiptUrl = parseHttpUrl(parsed.mcp_url);
  return receiptUrl !== null && receiptUrl.href === url.href;
}

function isRemoteGbrainEntry(name: string, entry: unknown, receipt?: ReceiptLookup): boolean {
  if (!isRecord(entry)) return false;
  if (entry.disabled === true || entry.enabled === false) return false;
  if (entry.command !== undefined) return false;
  if (typeof entry.type === 'string') {
    const type = entry.type.trim().toLowerCase();
    if (type === 'stdio' || type === 'local') return false;
  }
  const url = parseHttpUrl(entry.url);
  if (!url) return false;
  if (name === 'gbrain' || isHostedGbrainHost(url.hostname)) return true;
  if (entry.bearer_token_env_var === 'GBRAIN_REMOTE_TOKEN') return true;
  if (hasGbrainAuthHeader(entry.headers) || hasGbrainAuthHeader(entry.http_headers)) return true;
  return hasInstalledConnectionReceipt(receipt, name, url);
}

function remoteGbrainServerNames(servers: unknown, receipt?: ReceiptLookup): string[] {
  if (!isRecord(servers)) return [];
  const names: string[] = [];
  for (const [name, entry] of Object.entries(servers)) {
    if (isRemoteGbrainEntry(name, entry, receipt)) names.push(name);
  }
  return names;
}

function mergeServerEntry(base: Record<string, unknown> | undefined, override: Record<string, unknown>): Record<string, unknown> {
  if (!base || override.command !== undefined) return { ...override };
  const merged = { ...base, ...override };
  if (override.url !== undefined && override.enabled === undefined) delete merged.enabled;
  if (override.url !== undefined && override.disabled === undefined) delete merged.disabled;
  return merged;
}

function applyServerLayer(
  target: Map<string, EffectiveServerEntry>,
  servers: unknown,
  scope: 'user' | 'project',
): void {
  if (!isRecord(servers)) return;
  for (const [name, entry] of Object.entries(servers)) {
    if (!isRecord(entry)) continue;
    const prev = target.get(name);
    target.set(name, { entry: mergeServerEntry(prev?.entry, entry), scope });
  }
}

function findEffectiveRemoteGbrain(
  effective: Map<string, EffectiveServerEntry>,
  harness: DetectedRemoteMcpHarness['harness'],
  userReceipt?: ReceiptLookup,
): DetectedRemoteMcpHarness | null {
  for (const [name, { entry, scope }] of effective) {
    if (isRemoteGbrainEntry(name, entry, scope === 'user' ? userReceipt : undefined)) {
      return { harness, scope };
    }
  }
  return null;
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

function detectClaudeRemoteMcp(cwd: string | null): HarnessScanResult {
  let inconclusive = false;
  const userConfigPath = claudeUserMcpConfigPath();
  const userRead = readBoundedText(userConfigPath, MAX_CLAUDE_USER_CONFIG_BYTES);
  if (userRead.status === 'oversized') inconclusive = true;
  const userCfg = userRead.status === 'ok' ? parseJsonObject(userRead.text) : null;

  const userSettingsRead = readBoundedText(claudeUserSettingsPath());
  if (userSettingsRead.status === 'oversized') inconclusive = true;
  const userSettings = userSettingsRead.status === 'ok' ? parseJsonObject(userSettingsRead.text) : null;

  const userProjects = userCfg && isRecord(userCfg.projects) ? userCfg.projects : null;
  const repoDirs = repoProjectDirs(cwd);
  const rootToLeaf = [...repoDirs].reverse();

  const effective = new Map<string, EffectiveServerEntry>();
  if (userCfg) applyServerLayer(effective, userCfg.mcpServers, 'user');

  const disabledMcpServers = new Set<string>();
  if (userProjects) {
    for (const dir of rootToLeaf) {
      const project = lookupProjectRecord(userProjects, dir);
      if (!project) continue;
      applyServerLayer(effective, project.mcpServers, 'project');
      collectStringSet(project.disabledMcpServers, disabledMcpServers);
    }
  }
  for (const name of disabledMcpServers) effective.delete(name);

  const receipt: ReceiptLookup = { dir: dirname(userConfigPath), adapterId: 'claude-code' };
  const direct = findEffectiveRemoteGbrain(effective, 'claude-code', receipt);
  if (direct) return { detected: direct, inconclusive: false };

  for (const dir of repoDirs) {
    const projectRecord = userProjects ? lookupProjectRecord(userProjects, dir) : null;
    const localSettingsRead = readBoundedText(join(dir, '.claude', 'settings.local.json'));
    if (localSettingsRead.status === 'oversized') inconclusive = true;
    const localSettings = localSettingsRead.status === 'ok' ? parseJsonObject(localSettingsRead.text) : null;
    const approval = collectClaudeApprovalState([userSettings, projectRecord, localSettings]);

    const projectRead = readBoundedText(join(dir, '.mcp.json'));
    if (projectRead.status === 'oversized') {
      if (approval.enableAll || approval.enabled.size > 0) inconclusive = true;
      continue;
    }
    const projectCfg = projectRead.status === 'ok' ? parseJsonObject(projectRead.text) : null;
    const matched = projectCfg ? remoteGbrainServerNames(projectCfg.mcpServers) : [];
    if (matched.length === 0) continue;
    const approved = matched.some(
      (name) => !disabledMcpServers.has(name) && !approval.disabled.has(name) && (approval.enableAll || approval.enabled.has(name)),
    );
    if (approved) return { detected: { harness: 'claude-code', scope: 'project' }, inconclusive: false };
  }
  return { detected: null, inconclusive };
}

function detectCodexRemoteMcp(cwd: string | null, env: NodeJS.ProcessEnv): HarnessScanResult {
  let inconclusive = false;
  const userConfigPath = codexUserConfigPath(env);
  const userRead = readBoundedText(userConfigPath);
  if (userRead.status === 'oversized') inconclusive = true;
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
      if (projectRead.status === 'oversized') {
        inconclusive = true;
        continue;
      }
      const projectCfg = projectRead.status === 'ok' ? parseTomlObject(projectRead.text) : null;
      if (projectCfg) applyServerLayer(effective, projectCfg.mcp_servers, 'project');
    }
  }

  const receipt: ReceiptLookup = { dir: dirname(userConfigPath), adapterId: 'codex' };
  const detected = findEffectiveRemoteGbrain(effective, 'codex', receipt);
  return detected ? { detected, inconclusive: false } : { detected: null, inconclusive };
}

function detectOpencodeRemoteMcp(cwd: string | null): HarnessScanResult {
  let inconclusive = false;
  const ocDir = opencodeConfigDir();
  const effective = new Map<string, EffectiveServerEntry>();

  for (const file of [join(ocDir, 'opencode.json'), join(ocDir, 'opencode.jsonc')]) {
    const read = readBoundedText(file);
    if (read.status === 'oversized') {
      inconclusive = true;
      continue;
    }
    const cfg = read.status === 'ok' ? parseJsoncObject(read.text) : null;
    if (cfg) applyServerLayer(effective, cfg.mcp, 'user');
  }
  for (const dir of [...repoProjectDirs(cwd)].reverse()) {
    for (const file of [join(dir, 'opencode.json'), join(dir, 'opencode.jsonc')]) {
      const read = readBoundedText(file);
      if (read.status === 'oversized') {
        inconclusive = true;
        continue;
      }
      const cfg = read.status === 'ok' ? parseJsoncObject(read.text) : null;
      if (cfg) applyServerLayer(effective, cfg.mcp, 'project');
    }
  }

  const receipt: ReceiptLookup = { dir: ocDir, adapterId: 'opencode' };
  const detected = findEffectiveRemoteGbrain(effective, 'opencode', receipt);
  return detected ? { detected, inconclusive: false } : { detected: null, inconclusive };
}

function scanRemoteGbrainMcp(
  cwd: string | null = safeCwd(),
  env: NodeJS.ProcessEnv = process.env,
): { detected: DetectedRemoteMcpHarness | null; inconclusiveHarness: DetectedRemoteMcpHarness['harness'] | null } {
  const scans: Array<{ harness: DetectedRemoteMcpHarness['harness']; res: HarnessScanResult }> = [
    { harness: 'claude-code', res: detectClaudeRemoteMcp(cwd) },
    { harness: 'codex', res: detectCodexRemoteMcp(cwd, env) },
    { harness: 'opencode', res: detectOpencodeRemoteMcp(cwd) },
  ];
  let inconclusiveHarness: DetectedRemoteMcpHarness['harness'] | null = null;
  for (const { harness, res } of scans) {
    if (res.detected) return { detected: res.detected, inconclusiveHarness: null };
    if (res.inconclusive && !inconclusiveHarness) inconclusiveHarness = harness;
  }
  return { detected: null, inconclusiveHarness };
}

/** Detect an enabled remote HTTP gbrain MCP registration across supported harnesses. */
export function detectRemoteGbrainMcp(cwd: string | null = safeCwd(), env?: NodeJS.ProcessEnv): DetectedRemoteMcpHarness | null {
  return scanRemoteGbrainMcp(cwd, env).detected;
}

/** No config on this machine: the classified error with the keyless-init fix (omitted when remote MCP is configured). */
export function noBrainError(cwd: string | null = safeCwd()) {
  const scan = scanRemoteGbrainMcp(cwd);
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
      `No local brain is configured, and the ${harnessLabel} MCP config exceeded the inspection size limit.`,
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
  const { createEngine } = await import('./engine-factory.ts');
  const engineConfig = !opts.oneShotRead ? toEngineConfig(config)
    : config.engine === 'pglite' ? { ...toEngineConfig(config), pglite_shared_buffers: ONE_SHOT_READ_SHARED_BUFFERS }
    : { ...toEngineConfig(config), ...(process.env.GBRAIN_POOL_SIZE ? {} : { pool_max: ONE_SHOT_READ_POOL_MAX }) };
  const engine = await createEngine(engineConfig);
  hooks.SELECTED_CONFIG_BY_ENGINE.set(engine, config);
  const noRetry = process.argv.includes('--no-retry-connect') || process.env.GBRAIN_NO_RETRY_CONNECT === '1';
  const { connectWithRetry } = await import('./db.ts');
  await connectWithRetry(engine, engineConfig, { noRetry });
  try {
    // Engine graduation: a fenced target or a cut-over source refuses every connect but the run's own.
    await (await import('./persistence/graduation-custody.ts')).gateGraduationConnect(engine);
    if (opts.probeOnly !== true && opts.oneShotRead) {
      const snapshot = openRequestConfigSnapshot(engine);
      startupSnapshots.set(engine, snapshot);
      await snapshot.run(() => hooks.completeStartup(engine, opts));
    } else if (opts.probeOnly !== true) {
      await hooks.completeStartup(engine, opts);
    }
  } catch (e) {
    takeStartupConfigSnapshot(engine)?.close();
    await engine.disconnect().catch(() => {});
    throw e;
  }
  return engine;
}
