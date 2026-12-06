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
import { claudeUserMcpConfigPath, opencodeConfigDir } from './bootstrap/host-specs.ts';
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

function isRemoteGbrainEntry(name: string, entry: unknown): boolean {
  if (!isRecord(entry)) return false;
  if (entry.disabled === true || entry.enabled === false) return false;
  if (typeof entry.type === 'string') {
    const type = entry.type.trim().toLowerCase();
    if (type === 'stdio' || type === 'local') return false;
  }
  const url = parseHttpUrl(entry.url);
  if (!url) return false;
  return name === 'gbrain' || isHostedGbrainHost(url.hostname);
}

function remoteGbrainServerNames(servers: unknown): string[] {
  if (!isRecord(servers)) return [];
  const names: string[] = [];
  for (const [name, entry] of Object.entries(servers)) {
    if (isRemoteGbrainEntry(name, entry)) names.push(name);
  }
  return names;
}

function hasRemoteGbrainServer(servers: unknown): boolean {
  return remoteGbrainServerNames(servers).length > 0;
}

function readBoundedText(path: string, maxBytes = MAX_HARNESS_CONFIG_BYTES): string | null {
  if (!existsSync(path)) return null;
  try {
    const st = statSync(path);
    if (!st.isFile() || st.size > maxBytes) return null;
    return readFileSync(path, 'utf8');
  } catch { // silent-read-ok: unreadable harness config falls back to normal no_brain guidance
    return null;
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

function isClaudeMcpjsonApproved(
  serverNames: string[],
  projectRecord: Record<string, unknown> | null,
  localSettings: Record<string, unknown> | null,
): boolean {
  const disabled = new Set<string>();
  const enabled = new Set<string>();
  collectStringSet(projectRecord?.disabledMcpjsonServers, disabled);
  collectStringSet(localSettings?.disabledMcpjsonServers, disabled);
  collectStringSet(projectRecord?.enabledMcpjsonServers, enabled);
  collectStringSet(localSettings?.enabledMcpjsonServers, enabled);
  const enableAll = projectRecord?.enableAllProjectMcpServers === true || localSettings?.enableAllProjectMcpServers === true;
  return serverNames.some((name) => !disabled.has(name) && (enableAll || enabled.has(name)));
}

function codexUserConfigPath(env: NodeJS.ProcessEnv): string {
  const codexHome = env.CODEX_HOME?.trim();
  if (codexHome) return join(codexHome, 'config.toml');
  const home = env.HOME?.trim();
  return join(home || homedir(), '.codex', 'config.toml');
}

function detectClaudeRemoteMcp(cwd: string | null): DetectedRemoteMcpHarness | null {
  const userText = readBoundedText(claudeUserMcpConfigPath(), MAX_CLAUDE_USER_CONFIG_BYTES);
  const userCfg = userText ? parseJsonObject(userText) : null;
  if (userCfg && hasRemoteGbrainServer(userCfg.mcpServers)) return { harness: 'claude-code', scope: 'user' };
  const userProjects = userCfg && isRecord(userCfg.projects) ? userCfg.projects : null;
  if (userProjects) {
    for (const dir of ancestorDirs(cwd)) {
      const project = lookupProjectRecord(userProjects, dir);
      if (project && hasRemoteGbrainServer(project.mcpServers)) return { harness: 'claude-code', scope: 'project' };
    }
  }
  for (const dir of repoProjectDirs(cwd)) {
    const projectText = readBoundedText(join(dir, '.mcp.json'));
    const projectCfg = projectText ? parseJsonObject(projectText) : null;
    const matched = projectCfg ? remoteGbrainServerNames(projectCfg.mcpServers) : [];
    if (matched.length === 0) continue;
    const projectRecord = userProjects ? lookupProjectRecord(userProjects, dir) : null;
    const localSettingsText = readBoundedText(join(dir, '.claude', 'settings.local.json'));
    const localSettings = localSettingsText ? parseJsonObject(localSettingsText) : null;
    if (isClaudeMcpjsonApproved(matched, projectRecord, localSettings)) {
      return { harness: 'claude-code', scope: 'project' };
    }
  }
  return null;
}

function detectCodexRemoteMcp(cwd: string | null, env: NodeJS.ProcessEnv): DetectedRemoteMcpHarness | null {
  const userText = readBoundedText(codexUserConfigPath(env));
  const userCfg = userText ? parseTomlObject(userText) : null;
  if (userCfg && hasRemoteGbrainServer(userCfg.mcp_servers)) return { harness: 'codex', scope: 'user' };
  const userProjects = userCfg && isRecord(userCfg.projects) ? userCfg.projects : null;
  for (const dir of repoProjectDirs(cwd)) {
    const projectRecord = userProjects ? lookupProjectRecord(userProjects, dir) : null;
    if (projectRecord?.trust_level === 'untrusted') continue;
    const projectText = readBoundedText(join(dir, '.codex', 'config.toml'));
    const projectCfg = projectText ? parseTomlObject(projectText) : null;
    if (projectCfg && hasRemoteGbrainServer(projectCfg.mcp_servers)) return { harness: 'codex', scope: 'project' };
  }
  return null;
}

function detectOpencodeRemoteMcp(cwd: string | null): DetectedRemoteMcpHarness | null {
  const ocDir = opencodeConfigDir();
  for (const file of [join(ocDir, 'opencode.jsonc'), join(ocDir, 'opencode.json')]) {
    const text = readBoundedText(file);
    const cfg = text ? parseJsoncObject(text) : null;
    if (cfg && hasRemoteGbrainServer(cfg.mcp)) return { harness: 'opencode', scope: 'user' };
  }
  for (const dir of repoProjectDirs(cwd)) {
    for (const file of [join(dir, 'opencode.jsonc'), join(dir, 'opencode.json')]) {
      const text = readBoundedText(file);
      const cfg = text ? parseJsoncObject(text) : null;
      if (cfg && hasRemoteGbrainServer(cfg.mcp)) return { harness: 'opencode', scope: 'project' };
    }
  }
  return null;
}

/** Detect an enabled remote HTTP gbrain MCP registration across supported harnesses. */
export function detectRemoteGbrainMcp(cwd: string | null = safeCwd(), env: NodeJS.ProcessEnv = process.env): DetectedRemoteMcpHarness | null {
  return detectClaudeRemoteMcp(cwd) ?? detectCodexRemoteMcp(cwd, env) ?? detectOpencodeRemoteMcp(cwd);
}

/** No config on this machine: the classified error with the keyless-init fix (omitted when remote MCP is configured). */
export function noBrainError(cwd: string | null = safeCwd()) {
  const remoteMcp = detectRemoteGbrainMcp(cwd);
  if (remoteMcp) {
    const harnessLabel = REMOTE_MCP_HARNESS_LABEL[remoteMcp.harness];
    return opError(
      'no_brain',
      `No local brain is configured; ${harnessLabel} is configured to reach gbrain over remote MCP.`,
      'Use the gbrain MCP tools instead of local CLI brain commands, or configure a hosted/remote connection (`gbrain init --help`). Do not run `gbrain init`: it would create an empty local brain beside the remote one.',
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
