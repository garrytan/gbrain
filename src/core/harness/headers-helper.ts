/**
 * Opt-in helper-based auth for native MCP configs (#11348):
 *   - Codex:       `http_headers_helper` in config.toml
 *   - Claude Code: `headersHelper` in ~/.claude.json
 *
 * Keeps live bearer tokens out of harness config files by storing the private
 * mode-0600 credential handoff under GBrain's own mode-0700 store and invoking
 * an isolated launcher (renderAgentLauncher: cd <storeRoot>, --no-env-file,
 * cleared ambient GBRAIN_* env) that runs `gbrain connect headers-helper`.
 */
import { existsSync, lstatSync, readdirSync, readFileSync, rmdirSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { configDir } from '../config.ts';
import { bunSpawn } from '../spawn.ts';
import { claudeUserMcpConfigPath, codexConfigPath } from '../bootstrap/host-specs.ts';
import { renderAgentLauncher } from '../agent-install/launcher.ts';
import { bunGlobalHostBunDir, isBunVirtualEntry, stableGbrainExecPath } from '../../cli/bun-global-bytecode-paths.ts';
import { assertNoSymlinks, confinedPath, sha256 } from '../agent-install/state.ts';
import { isValidName, shellQuote, validateToken } from '../mcp-registration.ts';
import { dropCachedToken, readCachedToken, tokenCacheKey, writeCachedToken } from '../remote-token-cache.ts';
import {
  exchangeCredentialAccessToken,
  readCredentials,
  redactCredentialSecrets,
  type HarnessCredentials,
} from './credentials.ts';

export type HeadersHelperHarness = 'codex' | 'claude-code';

export const HEADERS_HELPER_HARNESSES: readonly HeadersHelperHarness[] = ['codex', 'claude-code'];

export function isHeadersHelperHarness(id: string): id is HeadersHelperHarness {
  return id === 'codex' || id === 'claude-code';
}

export function headersHelperKeyForHarness(harness: HeadersHelperHarness): 'http_headers_helper' | 'headersHelper' {
  return harness === 'codex' ? 'http_headers_helper' : 'headersHelper';
}

export function defaultConfigPathForHeadersHelper(harness: HeadersHelperHarness): string {
  return harness === 'codex' ? codexConfigPath() : claudeUserMcpConfigPath();
}

export function headersHelperBaseDir(baseConfigDir: string = configDir()): string {
  return join(baseConfigDir, 'headers-helper');
}

function canonicalDefaultHarnessConfigPath(harness: HeadersHelperHarness): string {
  return harness === 'codex'
    ? join(homedir(), '.codex', 'config.toml')
    : join(homedir(), '.claude.json');
}

/**
 * Deterministic private store root under `<gbrainHome>/headers-helper/`.
 * Uses `<harness>-<name>` only for the un-overridden home config path and
 * appends a short hash of the resolved `configPath` for any other path
 * (including custom `CODEX_HOME` / `CLAUDE_CONFIG_DIR` profiles sharing a
 * `GBRAIN_HOME`) so separate profiles never collide or cross-read tokens.
 */
export function headersHelperStoreRoot(
  harness: HeadersHelperHarness,
  name: string,
  configPath: string,
  baseConfigDir: string = configDir(),
): string {
  if (!isValidName(name)) throw new Error('Invalid connection name');
  const resolvedConfig = resolve(configPath);
  const canonicalDefault = resolve(canonicalDefaultHarnessConfigPath(harness));
  const slug = resolvedConfig === canonicalDefault
    ? `${harness}-${name}`
    : `${harness}-${name}-${sha256(resolvedConfig).slice(0, 8)}`;
  return confinedPath(headersHelperBaseDir(baseConfigDir), slug);
}

export function headersHelperCredentialsPath(storeRoot: string): string {
  return confinedPath(storeRoot, '.gbrain/credentials.json');
}

export function headersHelperTokenCacheDir(storeRoot: string): string {
  return confinedPath(storeRoot, '.gbrain/remote-tokens');
}

export function headersHelperLauncherPath(storeRoot: string): string {
  return confinedPath(storeRoot, 'bin/gbrain');
}

export function headersHelperCommand(launcherPath: string): string {
  return `${shellQuote(launcherPath)} connect headers-helper`;
}

export function renderHeadersHelperLauncher(p: {
  storeRoot: string;
  harness: HeadersHelperHarness;
  mcpUrl: string;
  name: string;
  sourceCli?: string;
  sourceTree?: string;
}): string {
  const nameFlag = p.name === 'gbrain' ? '' : ` --name ${shellQuote(p.name)}`;
  const effectiveCli = p.sourceCli && !isBunVirtualEntry(p.sourceCli) && !p.sourceCli.includes('$bunfs') ? p.sourceCli : undefined;
  return renderAgentLauncher({
    root: p.storeRoot,
    bunPath: stableGbrainExecPath(process.execPath),
    cliPath: effectiveCli,
    extraPathDir: bunGlobalHostBunDir(process.execPath),
    mode: 'thin-client',
    dependencies: effectiveCli && p.sourceTree && existsSync(join(p.sourceTree, 'bun.lock')) && existsSync(join(p.sourceTree, 'node_modules'))
      ? p.sourceTree
      : undefined,
    repairHint: `Reinstall GBrain in this environment, then repeat: gbrain connect ${shellQuote(p.mcpUrl)} --harness ${shellQuote(p.harness)} --credentials-file <private-handoff-file>${nameFlag} --install --headers-helper`,
  });
}

export interface ResolveHeadersHelperOptions {
  /** Explicit path to the mode-0600 credentials JSON file (default: `<configDir>/credentials.json`). */
  credentialsPath?: string;
  /** Directory for mode-0600 cached OAuth tokens (default: `<configDir>/remote-tokens`). */
  tokenCacheDir?: string;
  /** Force minting a fresh token (ignores cached token and handoff access_token). */
  refresh?: boolean;
  /** Token exchange timeout in milliseconds (default: 15000). */
  timeoutMs?: number;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  nowMs?: () => number;
}

export interface ResolvedHeadersHelperToken {
  token: string;
  source: 'cached' | 'handoff' | 'refreshed' | 'static';
  credentials: HarnessCredentials;
}

const EXPIRY_BUFFER_MS = 30_000;
const DEFAULT_TOKEN_TTL_SEC = 3600;
const DEFAULT_EXCHANGE_TIMEOUT_MS = 15_000;

/**
 * Resolve a valid bearer token from the stored mode-0600 credential handoff,
 * reusing an unexpired token from `remote-token-cache.ts` or exchanging
 * `client_credentials` when expired/missing/forced.
 */
export async function resolveHeadersHelperToken(
  opts: ResolveHeadersHelperOptions = {},
): Promise<ResolvedHeadersHelperToken> {
  const credentialsPath = opts.credentialsPath ?? join(configDir(), 'credentials.json');
  const credentials = readCredentials(credentialsPath);
  const credsStatBefore = lstatSync(credentialsPath);
  const now = opts.nowMs ? opts.nowMs() : Date.now();
  const tokenCacheDir = opts.tokenCacheDir ?? join(configDir(), 'remote-tokens');

  if (!credentials.client_secret) {
    if (opts.refresh) {
      throw new Error('authentication_failed: stored credential has no client_secret and cannot refresh tokens automatically; re-run gbrain connect with a new handoff');
    }
    if (credentials.access_token && (credentials.expires_at === undefined || credentials.expires_at * 1000 > now + EXPIRY_BUFFER_MS)) {
      return { token: credentials.access_token, source: 'static', credentials };
    }
    throw new Error('authentication_failed: credential expired; issue a new access token without rotating the client secret');
  }

  // Renewable OAuth machine credentials: reuse mode-0600 cache or exchange fresh.
  // Never fall back to a static handoff access_token when client_secret is present,
  // so a forced refresh or cache expiry can never resurrect a revoked handoff bearer.
  const cacheKey = tokenCacheKey(
    { issuer_url: credentials.issuer_url, mcp_url: credentials.mcp_url, oauth_client_id: credentials.client_id },
    credentials.client_secret,
  );
  if (opts.refresh) {
    dropCachedToken(cacheKey, tokenCacheDir);
  } else {
    const cached = readCachedToken(cacheKey, tokenCacheDir);
    if (cached && cached.expires_at_ms > now) {
      return { token: cached.access_token, source: 'cached', credentials };
    }
  }

  const signal = opts.signal ?? AbortSignal.timeout(opts.timeoutMs ?? DEFAULT_EXCHANGE_TIMEOUT_MS);
  const exchanged = await exchangeCredentialAccessToken(credentials, signal, opts.fetchImpl);
  // Confirm the store's credentials file was not removed or replaced while /token was in flight
  // so an in-flight refresh can never recreate a removed store directory or pollute a replacement.
  let sameStore = false;
  try {
    const credsStatAfter = lstatSync(credentialsPath);
    sameStore = credsStatAfter.isFile()
      && !credsStatAfter.isSymbolicLink()
      && credsStatAfter.dev === credsStatBefore.dev
      && credsStatAfter.ino === credsStatBefore.ino;
  } catch { // silent-read-ok: store may have been removed while token exchange was in flight
  }
  if (!sameStore) {
    throw new Error('authentication_failed: headers-helper credentials were removed or replaced during token exchange');
  }
  const ttlSec = exchanged.expires_in ?? DEFAULT_TOKEN_TTL_SEC;
  const expiresAtMs = now + Math.max(0, ttlSec * 1000 - EXPIRY_BUFFER_MS);
  if (expiresAtMs > now) {
    writeCachedToken(cacheKey, { access_token: exchanged.access_token, expires_at_ms: expiresAtMs }, tokenCacheDir);
  }
  return { token: exchanged.access_token, source: 'refreshed', credentials };
}

/**
 * Format the exact JSON stdout payload required by both Codex `http_headers_helper`
 * and Claude Code `headersHelper`.
 */
export function formatHeadersHelperOutput(token: string): string {
  if (!validateToken(token).ok) {
    throw new Error('authentication_failed: resolved token is not a valid HTTP bearer value');
  }
  return JSON.stringify({ Authorization: `Bearer ${token}` });
}

export interface HeadersHelperVerification {
  status: 'passed' | 'failed' | 'skipped';
  via?: 'launcher_headers_helper';
  reason?: string;
  message?: string;
}

const ALLOWED_MINIMAL_ENV_KEYS = [
  'TERM',
  'TZ',
  'LANG',
  'LC_ALL',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'NODE_EXTRA_CA_CERTS',
  'HTTPS_PROXY',
  'HTTP_PROXY',
  'NO_PROXY',
  'https_proxy',
  'http_proxy',
  'no_proxy',
] as const;

function minimalHelperEnv(sourceEnv: Readonly<Record<string, string | undefined>> = {}): Record<string, string> {
  const out: Record<string, string> = {};
  if (process.platform === 'win32') {
    if (sourceEnv.PATH) out.PATH = sourceEnv.PATH;
    if (sourceEnv.SystemRoot) out.SystemRoot = sourceEnv.SystemRoot;
  } else {
    out.PATH = existsSync('/bin/bash') ? '/usr/bin:/bin' : (sourceEnv.PATH ?? '/usr/bin:/bin');
  }
  for (const key of ALLOWED_MINIMAL_ENV_KEYS) {
    const val = sourceEnv[key];
    if (val !== undefined) out[key] = val;
  }
  return out;
}

function readCachedTokensInDir(tokenCacheDir: string | undefined): string[] {
  if (!tokenCacheDir || !existsSync(tokenCacheDir)) return [];
  const found: string[] = [];
  try {
    assertNoSymlinks(tokenCacheDir);
    if (!lstatSync(tokenCacheDir).isDirectory()) return [];
    for (const entry of readdirSync(tokenCacheDir)) {
      if (!entry.endsWith('.json')) continue;
      const target = join(tokenCacheDir, entry);
      assertNoSymlinks(target);
      if (!lstatSync(target).isFile()) continue;
      const parsed = JSON.parse(readFileSync(target, 'utf8')) as { access_token?: unknown };
      if (typeof parsed?.access_token === 'string' && parsed.access_token.length > 0) {
        found.push(parsed.access_token);
      }
    }
  } catch { // silent-read-ok: best-effort extraction of cached tokens for error redaction
  }
  return found;
}

/**
 * Smoke-test the installed helper launcher in a Codex-like minimal environment
 * (no GBRAIN_HOME, no HOME, no bun on PATH) to confirm it prints ONLY valid
 * `{"Authorization":"Bearer <token>"}` JSON on stdout and nothing on stderr.
 */
export async function verifyHeadersHelperLauncher(
  launcherPath: string,
  c: HarnessCredentials,
  timeoutMs: number = DEFAULT_EXCHANGE_TIMEOUT_MS,
  tokenCacheDir?: string,
  sourceEnv?: Readonly<Record<string, string | undefined>>,
): Promise<HeadersHelperVerification> {
  let proc: ReturnType<typeof bunSpawn>;
  try {
    proc = bunSpawn([launcherPath, 'connect', 'headers-helper'], {
      cwd: dirname(launcherPath),
      env: minimalHelperEnv(sourceEnv),
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
    });
  } catch (error) {
    const raw = error instanceof Error ? error.message : String(error);
    return {
      status: 'failed',
      via: 'launcher_headers_helper',
      reason: 'spawn_error',
      message: redactCredentialSecrets(raw, c).slice(0, 400),
    };
  }

  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cancelStreams = () => {
    try {
      // silent-read-ok: cancelling stream readers on timeout/exit avoids hanging on inherited fds
      if (proc.stdout && typeof proc.stdout !== 'number') void proc.stdout.cancel().catch(() => {});
    } catch {
      // silent-read-ok: stdout stream already closed or locked
    }
    try {
      // silent-read-ok: cancelling stream readers on timeout/exit avoids hanging on inherited fds
      if (proc.stderr && typeof proc.stderr !== 'number') void proc.stderr.cancel().catch(() => {});
    } catch {
      // silent-read-ok: stderr stream already closed or locked
    }
  };
  const timeoutPromise = new Promise<'timeout'>((resolvePromise) => {
    timer = setTimeout(() => {
      timedOut = true;
      try { proc.kill('SIGKILL'); } catch {
        // silent-read-ok: helper process may have already exited
      }
      cancelStreams();
      resolvePromise('timeout');
    }, timeoutMs);
  });
  const stdoutPromise = proc.stdout && typeof proc.stdout !== 'number'
    ? new Response(proc.stdout).text().catch(() => '') // silent-read-ok: stream cancelled on timeout
    : Promise.resolve('');
  const stderrPromise = proc.stderr && typeof proc.stderr !== 'number'
    ? new Response(proc.stderr).text().catch(() => '') // silent-read-ok: stream cancelled on timeout
    : Promise.resolve('');

  try {
    const outcome = await Promise.race([
      proc.exited.then(code => ({ kind: 'exited' as const, code })),
      timeoutPromise.then(() => ({ kind: 'timeout' as const, code: -1 })),
    ]);
    if (outcome.kind === 'timeout' || timedOut) {
      return {
        status: 'failed',
        via: 'launcher_headers_helper',
        reason: 'timeout',
        message: `headers-helper timed out after ${timeoutMs}ms`,
      };
    }
    let drainTimer: ReturnType<typeof setTimeout> | undefined;
    const drainGraceMs = Math.min(1000, Math.max(100, timeoutMs));
    const [stdout, stderr] = await Promise.race([
      Promise.all([stdoutPromise, stderrPromise]),
      new Promise<[string, string]>((resolvePromise) => {
        drainTimer = setTimeout(() => {
          cancelStreams();
          resolvePromise(['', '']);
        }, drainGraceMs);
      }),
    ]);
    if (drainTimer) clearTimeout(drainTimer);
    const extraSecrets = readCachedTokensInDir(tokenCacheDir);
    if (outcome.code !== 0) {
      const detail = stderr.trim() || stdout.trim() || `exit code ${outcome.code}`;
      return {
        status: 'failed',
        via: 'launcher_headers_helper',
        reason: 'nonzero_exit',
        message: redactCredentialSecrets(detail, c, extraSecrets).slice(0, 400),
      };
    }
    if (stderr.trim().length > 0) {
      return {
        status: 'failed',
        via: 'launcher_headers_helper',
        reason: 'unexpected_stderr',
        message: `headers-helper wrote unexpected stderr: ${redactCredentialSecrets(stderr.trim(), c, extraSecrets).slice(0, 300)}`,
      };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(stdout.trim());
    } catch {
      return {
        status: 'failed',
        via: 'launcher_headers_helper',
        reason: 'invalid_json',
        message: 'headers-helper did not print valid JSON on stdout',
      };
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {
        status: 'failed',
        via: 'launcher_headers_helper',
        reason: 'invalid_payload',
        message: 'headers-helper stdout must be a JSON object',
      };
    }
    const keys = Object.keys(parsed as Record<string, unknown>);
    const auth = (parsed as Record<string, unknown>).Authorization;
    if (keys.length !== 1 || keys[0] !== 'Authorization' || typeof auth !== 'string' || !auth.startsWith('Bearer ')) {
      return {
        status: 'failed',
        via: 'launcher_headers_helper',
        reason: 'invalid_payload',
        message: 'headers-helper stdout must contain exactly {"Authorization":"Bearer <token>"}',
      };
    }
    const bearer = auth.slice('Bearer '.length);
    if (!validateToken(bearer).ok) {
      return {
        status: 'failed',
        via: 'launcher_headers_helper',
        reason: 'invalid_token',
        message: 'headers-helper returned an invalid bearer token',
      };
    }
    return { status: 'passed', via: 'launcher_headers_helper' };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Preflight helper-store removal before mutating any harness config.
 * - If `storeRoot` is outside the current `baseConfigDir` (e.g., `GBRAIN_HOME` moved)
 *   and no longer exists at `storeRoot`, returns `already_absent` so removal proceeds cleanly.
 * - If `storeRoot` still exists under another `GBRAIN_HOME`, refuses BEFORE any
 *   config mutation so credentials are never orphaned.
 */
export function preflightRemoveHeadersHelperStore(
  storeRoot: string,
  baseConfigDir: string = configDir(),
): { action: 'remove' | 'already_absent' } {
  const base = resolve(headersHelperBaseDir(baseConfigDir));
  const target = resolve(storeRoot);
  const insideBase = target.startsWith(base.endsWith(sep) ? base : base + sep);
  if (!insideBase) {
    if (!existsSync(target)) return { action: 'already_absent' };
    const owningConfigDir = dirname(dirname(target));
    const owningHome = basename(owningConfigDir) === '.gbrain' ? dirname(owningConfigDir) : owningConfigDir;
    throw new Error(
      `configuration_conflict: headers-helper store lives under another GBRAIN_HOME (${owningHome}); `
      + `re-run --remove with GBRAIN_HOME=${shellQuote(owningHome)} (or remove ${target} first) so credentials are not orphaned`,
    );
  }
  assertNoSymlinks(target);
  if (!existsSync(target)) return { action: 'already_absent' };
  if (!lstatSync(target).isDirectory()) {
    throw new Error(`configuration_conflict: refusing to remove non-directory headers-helper store (${target})`);
  }
  return { action: 'remove' };
}

/**
 * Remove an owned helper store directory created under `<configDir>/headers-helper/`.
 * Refuses if the path escapes the base dir, contains symlinks, or any recorded
 * owned file was hand-edited.
 */
export function removeHeadersHelperStore(
  storeRoot: string,
  ownedFiles?: Record<string, string | readonly string[]>,
  baseConfigDir: string = configDir(),
): boolean {
  const base = resolve(headersHelperBaseDir(baseConfigDir));
  const target = resolve(storeRoot);
  if (!target.startsWith(base.endsWith(sep) ? base : base + sep)) {
    throw new Error('configuration_conflict: refusing to remove a headers-helper store outside GBrain config dir');
  }
  assertNoSymlinks(target);
  if (!existsSync(target)) return false;

  for (const [rel, expected] of Object.entries(ownedFiles ?? {})) {
    const abs = confinedPath(target, rel);
    if (!existsSync(abs)) continue;
    assertNoSymlinks(abs);
    const allowed = Array.isArray(expected) ? expected : [expected];
    if (!lstatSync(abs).isFile() || !allowed.includes(sha256(readFileSync(abs)))) {
      throw new Error(`configuration_conflict: refusing to remove edited or unowned headers-helper file (${rel})`);
    }
  }

  for (const rel of ['bin/gbrain', '.gbrain/credentials.json']) {
    const abs = confinedPath(target, rel);
    if (existsSync(abs)) {
      assertNoSymlinks(abs);
      if (lstatSync(abs).isFile()) unlinkSync(abs);
    }
  }

  const tokensDir = join(target, '.gbrain', 'remote-tokens');
  if (existsSync(tokensDir)) {
    assertNoSymlinks(tokensDir);
    if (lstatSync(tokensDir).isDirectory()) {
      for (const entry of readdirSync(tokensDir)) {
        if (!entry.endsWith('.json')) continue;
        const abs = confinedPath(tokensDir, entry);
        if (existsSync(abs) && lstatSync(abs).isFile()) unlinkSync(abs);
      }
    }
  }

  for (const dir of [tokensDir, join(target, '.gbrain'), join(target, 'bin'), target]) {
    try {
      if (existsSync(dir)) rmdirSync(dir);
    } catch { // silent-read-ok: directory may be non-empty or already removed
    }
  }
  return true;
}
