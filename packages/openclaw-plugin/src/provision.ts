import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  loginAdminSession,
  mintScopedApiKey,
  probeMcpInitialize,
  probeMcpToolsList,
  readAdminToken,
  revokeApiKey,
  verifyGbrainHealth,
} from './auth.js';
import { buildChildEnvWithBinaryPath, resolveBinary } from './binary.js';
import {
  extractBearerTokenFromEntry,
  inspectExistingGbrainEntry,
  syncMcpServerConfig,
} from './config-sync.js';
import {
  deleteProfileState,
  exposeReceiptPathForBrain,
  profileKeyForConfigPath,
  profileShortHash,
  readPluginStateFile,
  readSecureFile,
  resolveBrainDir,
  sha256Hex,
  stateFilePathForBrain,
  upsertProfileState,
} from './state.js';
import {
  redactSecrets,
  type NormalizedPluginConfig,
  type OpenClawPluginApi,
  type OpenClawServiceContext,
  type PluginLogger,
  type ProfileKeyRecord,
} from './types.js';

export interface ExposeReceiptLike {
  port?: number;
  public_url?: string;
  mode?: string;
  tailscale?: { dns_name?: string | null; binary?: string | null } | null;
  service?: { target?: string; state?: string; wrapper_path?: string } | null;
}

export interface CommandResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
}

export type RunCommandFn = (
  cmd: string,
  args: string[],
  opts: { env: NodeJS.ProcessEnv; timeoutMs: number },
) => CommandResult;

export type SpawnChildFn = (
  cmd: string,
  args: string[],
  opts: { env: NodeJS.ProcessEnv },
) => ChildProcess;

export interface ProvisionerDeps {
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  platform?: NodeJS.Platform;
  arch?: string;
  fetchImpl?: typeof fetch;
  runCommand?: RunCommandFn;
  spawnChild?: SpawnChildFn;
  sleep?: (ms: number) => Promise<void>;
  healthTimeoutMs?: number;
  probeVersion?: (binPath: string, env: NodeJS.ProcessEnv) => string | null;
  allowDownload?: boolean;
}

export interface ProvisionResult {
  phase:
    | 'ready'
    | 'preserved'
    | 'needs_reauth'
    | 'multi_member_scope_required'
    | 'degraded'
    | 'refused'
    | 'failed';
  detail: string;
  port?: number;
  mcpUrl?: string;
  childPid?: number;
}

const DEFAULT_COMMAND_TIMEOUT_MS = 60_000;
const DEFAULT_HEALTH_TIMEOUT_MS = 20_000;
const DEFAULT_STOP_TIMEOUT_MS = 5_000;

function defaultRunCommand(
  cmd: string,
  args: string[],
  opts: { env: NodeJS.ProcessEnv; timeoutMs: number },
): CommandResult {
  const r = spawnSync(cmd, args, {
    env: opts.env,
    stdio: ['ignore', 'pipe', 'pipe'],
    encoding: 'utf8',
    timeout: opts.timeoutMs,
    shell: false,
  });
  const timedOut = (r.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT';
  return {
    exitCode: r.status,
    stdout: r.stdout ?? '',
    stderr: r.stderr ?? '',
    timedOut,
  };
}

function defaultSpawnChild(
  cmd: string,
  args: string[],
  opts: { env: NodeJS.ProcessEnv },
): ChildProcess {
  return spawn(cmd, args, {
    env: opts.env,
    stdio: ['ignore', 'ignore', 'pipe'],
    shell: false,
    detached: false,
  });
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function hasBrainConfig(brainDir: string): {
  exists: boolean;
  isThinClient: boolean;
  engine?: string;
} {
  const cfgPath = join(brainDir, 'config.json');
  if (!existsSync(cfgPath)) {
    return { exists: false, isThinClient: false };
  }
  const raw = readSecureFile(cfgPath, { checkMode0600: false, maxBytes: 1024 * 1024 });
  const parsed = JSON.parse(raw) as {
    engine?: unknown;
    database_path?: unknown;
    database_url?: unknown;
    remote_mcp?: unknown;
  };
  const isThinClient = Boolean(parsed?.remote_mcp);
  const exists = Boolean(parsed?.engine || parsed?.database_path || parsed?.database_url);
  return {
    exists,
    isThinClient,
    engine: typeof parsed?.engine === 'string' ? parsed.engine : undefined,
  };
}

/**
 * Detect Tailscale presence strictly from tailscale metadata or https public_url
 * (NEVER receipt.mode === 'tailnet', because mcp-expose writes mode: 'tailnet'
 * even when invoked with --no-tailscale).
 */
export function receiptHasTailscale(receipt: ExposeReceiptLike | null | undefined): boolean {
  if (!receipt) return false;
  if (receipt.tailscale?.dns_name || receipt.tailscale?.binary) return true;
  if (typeof receipt.public_url === 'string' && receipt.public_url.startsWith('https://')) return true;
  return false;
}

export function readExposeReceipt(brainDir: string): ExposeReceiptLike | null {
  const path = exposeReceiptPathForBrain(brainDir);
  if (!existsSync(path)) return null;
  const raw = readSecureFile(path, { checkMode0600: false, maxBytes: 512 * 1024 });
  return JSON.parse(raw) as ExposeReceiptLike;
}

/**
 * Guard UID-global launchd/systemd units before calling `gbrain mcp expose` when
 * this brain has no expose.json receipt yet, so we never clobber another brain's
 * host service.
 */
export function detectForeignHostSupervisor(
  brainDir: string,
  opts: { platform?: NodeJS.Platform; homeDir?: string } = {},
): { conflict: boolean; path?: string; detail?: string } {
  const platform = opts.platform ?? process.platform;
  const home = opts.homeDir ?? homedir();
  const expectedWrapper = join(brainDir, 'serve', 'gbrain-serve.sh');
  const unitPath =
    platform === 'darwin'
      ? join(home, 'Library', 'LaunchAgents', 'com.gbrain.serve.plist')
      : platform === 'linux'
        ? join(home, '.config', 'systemd', 'user', 'gbrain-serve.service')
        : null;
  if (!unitPath || !existsSync(unitPath)) {
    return { conflict: false };
  }
  try {
    const text = readFileSync(unitPath, 'utf8');
    if (text.includes(expectedWrapper)) {
      return { conflict: false, path: unitPath };
    }
    return {
      conflict: true,
      path: unitPath,
      detail: `Existing host service at ${unitPath} belongs to another GBrain home (does not reference ${expectedWrapper}); refusing to clobber it.`,
    };
  } catch (err) {
    return {
      conflict: true,
      path: unitPath,
      detail: `Unable to inspect existing host service at ${unitPath} (${err instanceof Error ? err.message : String(err)}); refusing to clobber it.`,
    };
  }
}

export function parseExposeStatusJson(
  stdout: string,
): { running: boolean; port?: number; wrapperPath?: string } | null {
  const trimmed = stdout.trim();
  if (!trimmed) return null;
  const start = trimmed.indexOf('{');
  if (start < 0) return null;
  try {
    const doc = JSON.parse(trimmed.slice(start)) as {
      status?: unknown;
      receipt?: {
        port?: unknown;
        service?: { state?: unknown; wrapper_path?: unknown };
      };
      service?: { state?: unknown; running?: unknown; wrapper_path?: unknown };
      checks?: Array<{ name?: unknown; status?: unknown; detail?: unknown }>;
    };
    const port =
      typeof doc.receipt?.port === 'number' && Number.isFinite(doc.receipt.port)
        ? doc.receipt.port
        : undefined;
    const wrapperPath =
      typeof doc.receipt?.service?.wrapper_path === 'string'
        ? doc.receipt.service.wrapper_path
        : typeof doc.service?.wrapper_path === 'string'
          ? doc.service.wrapper_path
          : undefined;
    const serviceState = String(doc.receipt?.service?.state ?? doc.service?.state ?? '');
    const checks = Array.isArray(doc.checks) ? doc.checks : [];
    const localCheck = checks.find((c) => c.name === 'verify.local' || c.name === 'health');
    const serviceCheck = checks.find((c) => c.name === 'service');
    const explicitError =
      doc.status === 'error' ||
      localCheck?.status === 'fail' ||
      serviceCheck?.status === 'fail';
    const statusHealthy = doc.status === 'exposed' || doc.status === 'ok';
    const running =
      !explicitError &&
      (doc.service?.running === true ||
        serviceState === 'running' ||
        (statusHealthy && (localCheck?.status === 'ok' || serviceCheck?.status === 'ok')));
    return { running, port, wrapperPath };
  } catch {
    return null;
  }
}

async function terminateChild(child: ChildProcess, timeoutMs = DEFAULT_STOP_TIMEOUT_MS): Promise<void> {
  if (!child.pid || child.exitCode !== null || child.killed) return;
  await new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    child.once('exit', finish);
    try {
      child.kill('SIGTERM');
    } catch {
      finish();
      return;
    }
    const timer = setTimeout(() => {
      try {
        if (child.exitCode === null) child.kill('SIGKILL');
      } catch {
        // Ignore already-exited process
      }
      finish();
    }, timeoutMs);
    timer.unref?.();
  });
}

async function waitForLoopbackHealth(
  baseUrl: string,
  child: ChildProcess | null,
  opts: {
    fetchImpl?: typeof fetch;
    sleep: (ms: number) => Promise<void>;
    timeoutMs: number;
    getSpawnError?: () => Error | null;
  },
): Promise<{ ok: true; version: string; engine: string } | { ok: false; reason: string }> {
  const deadline = Date.now() + opts.timeoutMs;
  let lastReason = 'server did not become healthy before timeout';
  while (Date.now() < deadline) {
    const spawnErr = opts.getSpawnError?.();
    if (spawnErr) {
      return { ok: false, reason: `managed gbrain HTTP server failed to spawn: ${spawnErr.message}` };
    }
    if (child && (child.exitCode !== null || child.killed)) {
      return { ok: false, reason: `managed gbrain HTTP server exited prematurely (code ${child.exitCode})` };
    }
    const health = await verifyGbrainHealth(baseUrl, { fetchImpl: opts.fetchImpl, timeoutMs: 2_000 });
    if (health.ok) {
      const postErr = opts.getSpawnError?.();
      if (postErr) {
        return { ok: false, reason: `managed gbrain HTTP server failed to spawn: ${postErr.message}` };
      }
      if (child && (child.exitCode !== null || child.killed)) {
        return { ok: false, reason: `managed gbrain HTTP server exited right after health probe (code ${child.exitCode})` };
      }
      return health;
    }
    lastReason = health.reason;
    await opts.sleep(200);
  }
  return { ok: false, reason: lastReason };
}

export interface ProvisionerController {
  start(ctx: OpenClawServiceContext): Promise<ProvisionResult>;
  stop(ctx?: OpenClawServiceContext): Promise<void>;
  isMcpReady(): boolean;
  getLastResult(): ProvisionResult | null;
}

export function createProvisioner(opts: {
  api: OpenClawPluginApi;
  pluginConfig: NormalizedPluginConfig;
  initialMcpReady?: boolean;
  onMcpReadyChange?: (ready: boolean) => void;
  deps?: ProvisionerDeps;
}): ProvisionerController {
  const deps = opts.deps ?? {};
  const runCommand = deps.runCommand ?? defaultRunCommand;
  const spawnChild = deps.spawnChild ?? defaultSpawnChild;
  const sleep = deps.sleep ?? defaultSleep;
  const healthTimeoutMs = deps.healthTimeoutMs ?? DEFAULT_HEALTH_TIMEOUT_MS;

  let mcpReady = Boolean(opts.initialMcpReady);
  let managedChild: ChildProcess | null = null;
  let managedChildMode: 'wrapper' | 'direct' | null = null;
  let managedStatePath: string | null = null;
  let managedProfileKey: string | null = null;
  let managedMcpUrl: string | null = null;
  let lastResult: ProvisionResult | null = null;

  const setMcpReady = (ready: boolean) => {
    mcpReady = ready;
    opts.onMcpReadyChange?.(ready);
  };

  const finish = (result: ProvisionResult): ProvisionResult => {
    lastResult = result;
    setMcpReady(result.phase === 'ready' || result.phase === 'preserved');
    return result;
  };

  async function resolveOpenClawConfigPath(ctx: OpenClawServiceContext, env: NodeJS.ProcessEnv): Promise<{
    configPath: string;
    rawConfigText: string | null;
  }> {
    try {
      const snap = await opts.api.runtime?.config?.readConfigFileSnapshot?.();
      if (snap?.path) {
        return {
          configPath: snap.path,
          rawConfigText: typeof snap.raw === 'string' ? snap.raw : null,
        };
      }
    } catch {
      // Fall back to env/stateDir below
    }
    const fallbackPath = env.OPENCLAW_CONFIG_PATH?.trim() || join(ctx.stateDir, 'openclaw.json');
    let raw: string | null = null;
    try {
      if (existsSync(fallbackPath)) raw = readFileSync(fallbackPath, 'utf8');
    } catch {
      raw = null;
    }
    return { configPath: fallbackPath, rawConfigText: raw };
  }

  async function start(ctx: OpenClawServiceContext): Promise<ProvisionResult> {
    const logger: PluginLogger = ctx.logger ?? opts.api.logger;
    const env = deps.env ?? process.env;
    const homeDir = deps.homeDir ?? (env.HOME?.trim() || homedir());
    const platform = deps.platform ?? process.platform;
    const arch = deps.arch ?? process.arch;
    const secretsToRedact: string[] = [];

    try {
      const brainDir = resolveBrainDir(env, homeDir);
      const { configPath, rawConfigText } = await resolveOpenClawConfigPath(ctx, env);
      const profileKey = profileKeyForConfigPath(configPath);
      const profileHash = profileShortHash(profileKey);
      const statePath = stateFilePathForBrain(brainDir);

      let stateFile = readPluginStateFile(statePath);
      const existingProfile = stateFile.profiles[profileKey] ?? null;

      // Step 1: Fail-closed inspection of existing mcp.servers.gbrain BEFORE touching binaries or services.
      const existingInspection = inspectExistingGbrainEntry(
        rawConfigText,
        existingProfile ? { url: existingProfile.url, tokenSha256: existingProfile.tokenSha256 } : null,
      );
      if (existingInspection.kind === 'parse_error') {
        logger.warn(`[gbrain] Refusing to modify unparseable OpenClaw config: ${existingInspection.detail}`);
        return finish({ phase: 'refused', detail: existingInspection.detail });
      }
      if (
        existingInspection.kind === 'preserved_include' ||
        existingInspection.kind === 'preserved_env_template' ||
        existingInspection.kind === 'preserved_remote' ||
        existingInspection.kind === 'preserved_custom'
      ) {
        if (existingInspection.kind === 'preserved_custom' && existingInspection.isLocalStdio) {
          logger.info(
            '[gbrain] Existing local stdio mcp.servers.gbrain preserved. To switch to concurrent local HTTP MCP, run `openclaw mcp unset gbrain` and restart the gateway.',
          );
        } else {
          logger.info(`[gbrain] Existing mcp.servers.gbrain preserved (${existingInspection.kind}): ${existingInspection.detail}`);
        }
        setMcpReady(true);
        return finish({ phase: 'preserved', detail: existingInspection.detail });
      }

      // Step 2: Resolve or download attested raw gbrain binary (zero Bun).
      const resolvedBin = await resolveBinary({
        configBinaryPath: opts.pluginConfig.binaryPath,
        brainDir,
        env,
        homeDir,
        platform,
        arch,
        logger,
        fetchImpl: deps.fetchImpl,
        probeVersion: deps.probeVersion,
        allowDownload: deps.allowDownload,
      });
      const childEnv = buildChildEnvWithBinaryPath(resolvedBin.path, env);

      // Step 3: Bootstrap keyless local PGLite brain if absent (never clobber thin-client or ambient DATABASE_URL).
      const brainCfg = hasBrainConfig(brainDir);
      if (brainCfg.isThinClient) {
        const msg = 'This host is configured as a GBrain thin client (remote_mcp); run `gbrain mcp expose` on the brain host instead.';
        logger.warn(`[gbrain] ${msg}`);
        return finish({ phase: 'refused', detail: msg });
      }
      if (!brainCfg.exists) {
        if (env.DATABASE_URL?.trim() || env.GBRAIN_DATABASE_URL?.trim()) {
          const msg =
            'DATABASE_URL or GBRAIN_DATABASE_URL is set in the environment; refusing automatic local PGLite initialization. Run `gbrain init` explicitly or unset the database URL.';
          logger.warn(`[gbrain] ${msg}`);
          return finish({ phase: 'refused', detail: msg });
        }
        logger.info(`[gbrain] Initializing keyless local PGLite brain at ${brainDir}...`);
        const initRes = runCommand(
          resolvedBin.path,
          ['init', '--pglite', '--no-embedding', '--non-interactive'],
          { env: childEnv, timeoutMs: DEFAULT_COMMAND_TIMEOUT_MS },
        );
        if (initRes.exitCode !== 0) {
          const detail = `gbrain init failed (exit ${initRes.exitCode}): ${(initRes.stderr || initRes.stdout).trim().slice(0, 300)}`;
          logger.error(`[gbrain] ${redactSecrets(detail, secretsToRedact)}`);
          return finish({ phase: 'failed', detail: redactSecrets(detail, secretsToRedact) });
        }
      }

      // Step 4: Adopt existing local HTTP server OR start one supervised / managed-child HTTP server.
      const noSupervisor = env.GBRAIN_OPENCLAW_NO_SUPERVISOR === '1';
      let receipt = readExposeReceipt(brainDir);
      let activePort = receipt?.port ?? opts.pluginConfig.port;
      let baseUrl = `http://127.0.0.1:${activePort}`;
      let listenerVerified = false;

      const spawnManagedServer = async (
        mode: 'wrapper' | 'direct',
        portToRun: number,
      ): Promise<{ ok: true } | { ok: false; detail: string }> => {
        const targetBaseUrl = `http://127.0.0.1:${portToRun}`;
        if (managedChild) {
          const prior = managedChild;
          managedChild = null;
          managedChildMode = null;
          await terminateChild(prior);
        }
        // Fail closed if another unverified listener already holds this port before we spawn.
        const preHealth = await verifyGbrainHealth(targetBaseUrl, { fetchImpl: deps.fetchImpl, timeoutMs: 1_000 });
        if (preHealth.ok || preHealth.status === 503) {
          return {
            ok: false,
            detail: `Refusing to start managed GBrain HTTP server on ${targetBaseUrl}: another listener is already answering /health on that port.`,
          };
        }
        let cmd: string;
        let args: string[];
        const spawnEnv: NodeJS.ProcessEnv = { ...childEnv };
        if (mode === 'wrapper') {
          const wrapperPath = join(brainDir, 'serve', 'gbrain-serve.sh');
          if (!existsSync(wrapperPath)) {
            return { ok: false, detail: `Expected manual service wrapper not found at ${wrapperPath}` };
          }
          // Execute the generated executable directly so its #!/bin/bash shebang is honored.
          cmd = wrapperPath;
          args = [];
        } else {
          const adminToken = readAdminToken(brainDir);
          secretsToRedact.push(adminToken);
          const bootstrapEnvName = 'GBRAIN_ADMIN_BOOTSTRAP_TOKEN';
          spawnEnv[bootstrapEnvName] = adminToken;
          cmd = resolvedBin.path;
          args = ['serve', '--http', '--bind', '127.0.0.1', '--port', String(portToRun), '--surface', 'core'];
        }
        let spawnError: Error | null = null;
        let child: ChildProcess;
        try {
          child = spawnChild(cmd, args, { env: spawnEnv });
        } catch (err) {
          const msg = redactSecrets(err instanceof Error ? err.message : String(err), secretsToRedact);
          return { ok: false, detail: `Failed to spawn managed GBrain HTTP server: ${msg}` };
        }
        child.on('error', (err) => {
          spawnError = err instanceof Error ? err : new Error(String(err));
        });
        let stderrTail = '';
        child.stderr?.on('data', (chunk: Buffer | string) => {
          stderrTail = (stderrTail + String(chunk)).slice(-1024);
        });
        managedChild = child;
        managedChildMode = mode;
        managedStatePath = statePath;
        managedProfileKey = profileKey;
        managedMcpUrl = `${targetBaseUrl}/mcp`;
        const waited = await waitForLoopbackHealth(targetBaseUrl, child, {
          fetchImpl: deps.fetchImpl,
          sleep,
          timeoutMs: healthTimeoutMs,
          getSpawnError: () => spawnError,
        });
        if (!waited.ok) {
          await terminateChild(child);
          if (managedChild === child) {
            managedChild = null;
            managedChildMode = null;
          }
          const tail = redactSecrets(stderrTail.trim(), secretsToRedact);
          return {
            ok: false,
            detail: `Managed GBrain HTTP server failed to become healthy on ${targetBaseUrl}: ${waited.reason}${tail ? ` (${tail})` : ''}`,
          };
        }
        child.once('exit', () => {
          if (managedChild === child) {
            managedChild = null;
            managedChildMode = null;
            setMcpReady(false);
          }
        });
        return { ok: true };
      };

      if (noSupervisor) {
        // Explicit no-supervisor mode (CI / bench:ttfv / containers): never touch launchd/systemd.
        activePort = opts.pluginConfig.port;
        baseUrl = `http://127.0.0.1:${activePort}`;
        const expRes = runCommand(
          resolvedBin.path,
          ['mcp', 'expose', '--no-tailscale', '--no-service', '--yes', '--port', String(activePort), '--surface', 'core', '--json'],
          { env: childEnv, timeoutMs: DEFAULT_COMMAND_TIMEOUT_MS },
        );
        if (expRes.exitCode !== 0) {
          const detail = `gbrain mcp expose --no-service failed (exit ${expRes.exitCode}): ${(expRes.stderr || expRes.stdout).trim().slice(0, 300)}`;
          logger.error(`[gbrain] ${redactSecrets(detail, secretsToRedact)}`);
          return finish({ phase: 'failed', detail: redactSecrets(detail, secretsToRedact) });
        }
        const spawned = await spawnManagedServer('direct', activePort);
        if (!spawned.ok) {
          logger.error(`[gbrain] ${spawned.detail}`);
          return finish({ phase: 'failed', detail: spawned.detail });
        }
        listenerVerified = true;
      } else if (receipt) {
        // Adopt-first: NEVER restart or re-run mcp expose when expose.json already exists!
        activePort = receipt.port ?? opts.pluginConfig.port;
        baseUrl = `http://127.0.0.1:${activePort}`;
        if (receiptHasTailscale(receipt)) {
          logger.info(`[gbrain] Adopting existing GBrain HTTP service on ${baseUrl} (Tailscale publish detected and preserved untouched).`);
        }
        const health = await verifyGbrainHealth(baseUrl, { fetchImpl: deps.fetchImpl });
        if (health.ok) {
          const statusRes = runCommand(
            resolvedBin.path,
            ['mcp', 'expose', '--status', '--json'],
            { env: childEnv, timeoutMs: DEFAULT_COMMAND_TIMEOUT_MS },
          );
          const parsedStatus = statusRes.exitCode === 0 ? parseExposeStatusJson(statusRes.stdout) : null;
          if (parsedStatus?.running && (parsedStatus.port === undefined || parsedStatus.port === activePort)) {
            listenerVerified = true;
          } else {
            const msg = `Listener on ${baseUrl} passed /health but could not be corroborated via \`gbrain mcp expose --status --json\`; refusing to send credentials to an unverified listener.`;
            logger.warn(`[gbrain] ${msg}`);
            return finish({ phase: 'degraded', detail: msg, port: activePort });
          }
        } else if (health.status === 503) {
          const msg = `GBrain HTTP server on ${baseUrl} returned HTTP 503 (status-only or saturated); backing off without restarting.`;
          logger.warn(`[gbrain] ${msg}`);
          return finish({ phase: 'degraded', detail: msg, port: activePort });
        } else if (receipt.service?.target === 'none' && health.status === 0) {
          // Unsupervised host (Docker / headless Linux): start manual wrapper as managed child.
          const spawned = await spawnManagedServer('wrapper', activePort);
          if (!spawned.ok) {
            logger.error(`[gbrain] ${spawned.detail}`);
            return finish({ phase: 'failed', detail: spawned.detail, port: activePort });
          }
          listenerVerified = true;
        } else {
          const msg = `Existing expose.json points to ${baseUrl}, which is not healthy (${health.reason}); refusing to restart or send credentials.`;
          logger.warn(`[gbrain] ${msg}`);
          return finish({ phase: 'degraded', detail: msg, port: activePort });
        }
      } else {
        // No expose.json yet: guard against clobbering another brain's UID-global launchd/systemd service.
        const foreign = detectForeignHostSupervisor(brainDir, { platform, homeDir });
        if (foreign.conflict) {
          const msg = foreign.detail ?? 'Existing host service belongs to another brain.';
          logger.warn(`[gbrain] ${msg}`);
          return finish({ phase: 'refused', detail: msg });
        }
        activePort = opts.pluginConfig.port;
        baseUrl = `http://127.0.0.1:${activePort}`;
        const expRes = runCommand(
          resolvedBin.path,
          ['mcp', 'expose', '--no-tailscale', '--yes', '--port', String(activePort), '--surface', 'core', '--json'],
          { env: childEnv, timeoutMs: DEFAULT_COMMAND_TIMEOUT_MS },
        );
        if (expRes.exitCode !== 0) {
          const detail = `gbrain mcp expose failed (exit ${expRes.exitCode}): ${(expRes.stderr || expRes.stdout).trim().slice(0, 300)}`;
          logger.error(`[gbrain] ${redactSecrets(detail, secretsToRedact)}`);
          return finish({ phase: 'failed', detail: redactSecrets(detail, secretsToRedact) });
        }
        receipt = readExposeReceipt(brainDir);
        activePort = receipt?.port ?? activePort;
        baseUrl = `http://127.0.0.1:${activePort}`;

        if (receipt?.service?.target === 'none') {
          const spawned = await spawnManagedServer('wrapper', activePort);
          if (!spawned.ok) {
            logger.error(`[gbrain] ${spawned.detail}`);
            return finish({ phase: 'failed', detail: spawned.detail, port: activePort });
          }
          listenerVerified = true;
        } else {
          const waited = await waitForLoopbackHealth(baseUrl, null, {
            fetchImpl: deps.fetchImpl,
            sleep,
            timeoutMs: healthTimeoutMs,
          });
          if (!waited.ok) {
            const msg = `Supervised GBrain HTTP server on ${baseUrl} did not become healthy: ${waited.reason}`;
            logger.warn(`[gbrain] ${msg}`);
            return finish({ phase: 'degraded', detail: msg, port: activePort });
          }
          const statusRes = runCommand(
            resolvedBin.path,
            ['mcp', 'expose', '--status', '--json'],
            { env: childEnv, timeoutMs: DEFAULT_COMMAND_TIMEOUT_MS },
          );
          const parsedStatus = statusRes.exitCode === 0 ? parseExposeStatusJson(statusRes.stdout) : null;
          if (!parsedStatus?.running) {
            const msg = `GBrain HTTP listener on ${baseUrl} could not be corroborated by \`gbrain mcp expose --status --json\`.`;
            logger.warn(`[gbrain] ${msg}`);
            return finish({ phase: 'degraded', detail: msg, port: activePort });
          }
          listenerVerified = true;
        }
      }

      if (!listenerVerified) {
        const msg = `Refusing to exchange credentials with unverified listener at ${baseUrl}.`;
        logger.warn(`[gbrain] ${msg}`);
        return finish({ phase: 'degraded', detail: msg, port: activePort });
      }

      const mcpUrl = `${baseUrl}/mcp`;

      // Step 5: Existing provisioned key check (one-shot probe + R29 revocation respect).
      if (existingProfile && existingProfile.status === 'revoked') {
        const msg =
          'GBrain MCP API key for this OpenClaw profile was previously revoked (HTTP 401/403). Plugin will not auto-re-mint (R29). Mint a new key with `gbrain api-keys create` or remove this profile entry from openclaw-plugin-state.json to re-provision.';
        logger.warn(`[gbrain] ${msg}`);
        return finish({ phase: 'needs_reauth', detail: msg, port: activePort, mcpUrl, childPid: managedChild?.pid });
      }

      const existingToken =
        existingInspection.kind === 'owned' && existingInspection.token
          ? existingInspection.token
          : extractBearerTokenFromEntry((ctx.config?.mcp as { servers?: Record<string, unknown> } | undefined)?.servers?.gbrain);
      if (existingToken) secretsToRedact.push(existingToken);

      if (existingProfile && existingProfile.status === 'active') {
        if (!existingToken) {
          const msg =
            'GBrain previously provisioned mcp.servers.gbrain for this profile, but the config entry is no longer present. Respecting manual removal; remove the profile entry from openclaw-plugin-state.json to re-provision.';
          logger.warn(`[gbrain] ${msg}`);
          return finish({ phase: 'needs_reauth', detail: msg, port: activePort, mcpUrl, childPid: managedChild?.pid });
        }
        const probe = await probeMcpInitialize(mcpUrl, existingToken, { fetchImpl: deps.fetchImpl });
        if (probe.status === 'ok') {
          const syncRes = await syncMcpServerConfig({
            runtime: opts.api.runtime,
            mcpUrl,
            bearerToken: existingToken,
            expectedOwnership: { url: existingProfile.url, tokenSha256: existingProfile.tokenSha256 },
            logger,
          });
          if (syncRes.action === 'written' || syncRes.action === 'unchanged') {
            setMcpReady(true);
            return finish({
              phase: 'ready',
              detail: `Connected to GBrain HTTP MCP at ${mcpUrl} (existing key verified; config ${syncRes.action})`,
              port: activePort,
              mcpUrl,
              childPid: managedChild?.pid,
            });
          }
          return finish({
            phase: syncRes.action === 'preserved' ? 'preserved' : 'degraded',
            detail: syncRes.detail,
            port: activePort,
            mcpUrl,
            childPid: managedChild?.pid,
          });
        }
        if (probe.status === 'unauthorized') {
          const revokedRecord: ProfileKeyRecord = {
            ...existingProfile,
            status: 'revoked',
            updatedAt: new Date().toISOString(),
          };
          upsertProfileState(statePath, revokedRecord);
          const msg = `Stored GBrain MCP bearer token returned HTTP ${probe.httpStatus}. Respecting owner key revocation — not auto-re-minting. Create a new key with \`gbrain api-keys create\` or remove this profile from ${statePath} to re-provision.`;
          logger.warn(`[gbrain] ${msg}`);
          return finish({ phase: 'needs_reauth', detail: msg, port: activePort, mcpUrl, childPid: managedChild?.pid });
        }
        // Transient / status-only (400/406/415/429/503/timeout): NEVER rotate or mark revoked.
        const msg = `One-shot GBrain MCP probe returned ${probe.status}: ${redactSecrets(probe.detail, secretsToRedact)}`;
        logger.warn(`[gbrain] ${msg}`);
        return finish({ phase: 'degraded', detail: msg, port: activePort, mcpUrl, childPid: managedChild?.pid });
      }

      // Step 6: No active key yet — verify admin-token -> /admin/login -> mint scoped read,write key -> [C7] order!
      const adminToken = readAdminToken(brainDir);
      secretsToRedact.push(adminToken);
      const adminCookie = await loginAdminSession(baseUrl, adminToken, { fetchImpl: deps.fetchImpl });
      secretsToRedact.push(adminCookie);

      const previousPending = existingProfile?.status === 'pending' ? existingProfile : null;
      const keyName = `openclaw-plugin-${profileHash}`;
      const minted = await mintScopedApiKey(baseUrl, adminCookie, keyName, { fetchImpl: deps.fetchImpl });
      if (!minted.ok) {
        if (minted.code === 'credential_scope_required') {
          const msg =
            'Multi-member GBrain requires a member-scoped API key (credential_scope_required). Configure per-member wiring per docs/mcp/OPENCLAW.md#one-bot-for-several-people-in-dms.';
          logger.warn(`[gbrain] ${msg}`);
          return finish({ phase: 'multi_member_scope_required', detail: msg, port: activePort, mcpUrl, childPid: managedChild?.pid });
        }
        const msg = `Failed to mint GBrain API key: ${redactSecrets(minted.message, secretsToRedact)}`;
        logger.error(`[gbrain] ${msg}`);
        return finish({ phase: 'failed', detail: msg, port: activePort, mcpUrl, childPid: managedChild?.pid });
      }
      secretsToRedact.push(minted.token);

      // [C7] step 1: persist pending state BEFORE touching openclaw.json, retaining any prior
      // pending token hash so a crash mid-write never strands the existing config entry as custom.
      const pendingRecord: ProfileKeyRecord = {
        profileKey,
        openclawConfigPath: configPath,
        keyId: minted.id,
        keyName: minted.name,
        url: mcpUrl,
        tokenSha256: sha256Hex(minted.token),
        ...(previousPending ? { previousTokenSha256: previousPending.tokenSha256 } : {}),
        status: 'pending',
        updatedAt: new Date().toISOString(),
      };
      upsertProfileState(statePath, pendingRecord);

      const rollbackFailedSync = async () => {
        await revokeApiKey(baseUrl, adminCookie, minted.id, { fetchImpl: deps.fetchImpl }).catch(() => false);
        if (previousPending) {
          upsertProfileState(statePath, previousPending);
        } else {
          deleteProfileState(statePath, profileKey, minted.id);
        }
      };

      // [C7] step 2: transactionally write mcp.servers.gbrain via mutateConfigFile.
      let syncRes;
      try {
        syncRes = await syncMcpServerConfig({
          runtime: opts.api.runtime,
          mcpUrl,
          bearerToken: minted.token,
          expectedOwnership: existingProfile
            ? {
                url: existingProfile.url,
                tokenSha256: existingProfile.tokenSha256,
                ...(existingProfile.previousTokenSha256 ? { previousTokenSha256: existingProfile.previousTokenSha256 } : {}),
              }
            : null,
          logger,
        });
      } catch (syncErr) {
        await rollbackFailedSync();
        throw syncErr;
      }
      if (syncRes.action !== 'written' && syncRes.action !== 'unchanged') {
        await rollbackFailedSync();
        if (syncRes.action === 'preserved') {
          return finish({ phase: 'preserved', detail: syncRes.detail, port: activePort, mcpUrl, childPid: managedChild?.pid });
        }
        logger.warn(`[gbrain] ${syncRes.detail}`);
        return finish({ phase: 'degraded', detail: syncRes.detail, port: activePort, mcpUrl, childPid: managedChild?.pid });
      }

      // Only revoke the superseded pending key AFTER OpenClaw committed the replacement token.
      if (previousPending?.keyId && previousPending.keyId !== minted.id) {
        await revokeApiKey(baseUrl, adminCookie, previousPending.keyId, { fetchImpl: deps.fetchImpl }).catch(() => false);
      }

      // [C7] step 3: live POST /mcp initialize + tools/list verification (rejects status-only servers) before marking active.
      const verifyProbe = await probeMcpInitialize(mcpUrl, minted.token, { fetchImpl: deps.fetchImpl });
      if (verifyProbe.status !== 'ok') {
        const msg = `Minted key failed live MCP initialize check (${verifyProbe.status}): ${redactSecrets(verifyProbe.detail, secretsToRedact)}`;
        logger.warn(`[gbrain] ${msg}`);
        return finish({ phase: 'degraded', detail: msg, port: activePort, mcpUrl, childPid: managedChild?.pid });
      }
      const toolsProbe = await probeMcpToolsList(mcpUrl, minted.token, {
        fetchImpl: deps.fetchImpl,
        sessionId: verifyProbe.sessionId,
      });
      if (toolsProbe.status !== 'ok') {
        const msg = `Minted key failed live MCP tools/list check (${toolsProbe.status}): ${redactSecrets(toolsProbe.detail, secretsToRedact)}`;
        logger.warn(`[gbrain] ${msg}`);
        return finish({ phase: 'degraded', detail: msg, port: activePort, mcpUrl, childPid: managedChild?.pid });
      }

      // [C7] step 4: mark active (dropping temporary previousTokenSha256) and enable turn-rule readiness.
      const { previousTokenSha256: _cleared, ...activeBase } = pendingRecord;
      upsertProfileState(statePath, {
        ...activeBase,
        status: 'active',
        updatedAt: new Date().toISOString(),
      });
      setMcpReady(true);
      logger.info(`[gbrain] Connected OpenClaw to local GBrain HTTP MCP at ${mcpUrl} (key ${minted.name}).`);
      return finish({
        phase: 'ready',
        detail: `Provisioned GBrain HTTP MCP at ${mcpUrl} (key ${minted.name})`,
        port: activePort,
        mcpUrl,
        childPid: managedChild?.pid,
      });
    } catch (err) {
      const msg = redactSecrets(err instanceof Error ? err.message : String(err), secretsToRedact);
      logger.error(`[gbrain] Startup provisioning failed: ${msg}`);
      return finish({ phase: 'failed', detail: msg, childPid: managedChild?.pid });
    }
  }

  async function stop(_ctx?: OpenClawServiceContext): Promise<void> {
    setMcpReady(false);
    if (managedChild) {
      const child = managedChild;
      const mode = managedChildMode;
      const stPath = managedStatePath;
      const profKey = managedProfileKey;
      const url = managedMcpUrl;
      managedChild = null;
      managedChildMode = null;
      if (mode === 'wrapper' && stPath && profKey && url) {
        try {
          const fresh = readPluginStateFile(stPath);
          const otherActive = Object.values(fresh.profiles).some(
            (p) => p.profileKey !== profKey && p.status === 'active' && p.url === url && existsSync(p.openclawConfigPath),
          );
          if (otherActive) {
            child.unref?.();
            return;
          }
        } catch {
          // Fall through to clean termination on unreadable state
        }
      }
      await terminateChild(child);
    }
  }

  return {
    start,
    stop,
    isMcpReady: () => mcpReady,
    getLastResult: () => lastResult,
  };
}
