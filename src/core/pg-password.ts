/**
 * Opt-in per-connection Postgres password provider (#12932).
 *
 * Supports dynamic credentials (IAM-signed tokens, Vault/Kubernetes mounted secret
 * files, rotated secrets, or programmatic callbacks) evaluated on EVERY new Postgres
 * connection via the vendored driver's `options.pass` function hook.
 *
 * Security & compatibility invariants:
 * - Zero behavior change when unconfigured (static URL passwords and PGPASSWORD work unchanged).
 * - Zero shell execution: commands are parsed into argv and spawned with `shell: false`.
 * - Fail-closed on refresh failure: never falls back to stale/empty credentials.
 * - Zero credential logging: error messages never include passwords, stdout, stderr, or file contents.
 * - Trust boundary: remote callers (`remote !== false`) cannot configure or invoke local file/command sources.
 */
import { spawn } from './spawn.ts';
import { readFile, stat } from 'node:fs/promises';
import type { EngineConfig } from './types.ts';

export type PgPasswordProvider = () => string | Promise<string>;

export interface PgPasswordSourceConfig {
  /** Programmatic per-connection password provider (embedded / library callers). */
  password?: PgPasswordProvider;
  /** Path to a file whose trimmed contents are read fresh on every new connection. */
  passwordFile?: string;
  /** Argv command (JSON string array or simple tokenized args, shell: false) returning the password on stdout. */
  passwordCommand?: string;
}

export type PgPasswordRefreshReason =
  | 'conflict'
  | 'invalid_config'
  | 'file_unreadable'
  | 'file_too_large'
  | 'command_failed'
  | 'command_timeout'
  | 'command_output_too_large'
  | 'provider_failed'
  | 'empty_password'
  | 'remote_forbidden';

export const PG_PASSWORD_FILE_ENV = 'GBRAIN_DATABASE_PASSWORD_FILE';
export const PG_PASSWORD_COMMAND_ENV = 'GBRAIN_DATABASE_PASSWORD_COMMAND';
export const PG_PASSWORD_COMMAND_TIMEOUT_ENV = 'GBRAIN_DATABASE_PASSWORD_COMMAND_TIMEOUT_MS';
export const MAX_PG_PASSWORD_BYTES = 16 * 1024;
export const DEFAULT_PG_PASSWORD_COMMAND_TIMEOUT_MS = 10_000;
const MIN_COMMAND_TIMEOUT_MS = 100;
const MAX_COMMAND_TIMEOUT_MS = 60_000;

export class PgPasswordRefreshError extends Error {
  readonly code = 'POSTGRES_PASSWORD_REFRESH_FAILED';
  readonly reason: PgPasswordRefreshReason;

  constructor(reason: PgPasswordRefreshReason, message: string) {
    super(message);
    this.name = 'PgPasswordRefreshError';
    this.reason = reason;
  }
}

export function isPgPasswordRefreshError(err: unknown): err is PgPasswordRefreshError {
  return err instanceof PgPasswordRefreshError
    || (typeof err === 'object' && err !== null && (err as { code?: unknown }).code === 'POSTGRES_PASSWORD_REFRESH_FAILED');
}

type Env = Record<string, string | undefined>;
const processEnv = (): Env => process.env;

/** Validate a resolved credential without ever echoing its value in errors. */
function validateResolvedPassword(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new PgPasswordRefreshError('empty_password', 'Postgres password refresh failed (empty_password): provider did not return a string');
  }
  const trimmed = raw.replace(/[\r\n]+$/, '');
  if (trimmed.length === 0 || trimmed.trim().length === 0) {
    throw new PgPasswordRefreshError('empty_password', 'Postgres password refresh failed (empty_password): resolved password was empty');
  }
  if (trimmed.includes('\0') || trimmed.includes('\n') || trimmed.includes('\r')) {
    throw new PgPasswordRefreshError('invalid_config', 'Postgres password refresh failed (invalid_config): resolved password must be a single line without NUL bytes');
  }
  if (Buffer.byteLength(trimmed, 'utf8') > MAX_PG_PASSWORD_BYTES) {
    throw new PgPasswordRefreshError('command_output_too_large', `Postgres password refresh failed: resolved password exceeds ${MAX_PG_PASSWORD_BYTES} bytes`);
  }
  return trimmed;
}

const SHELL_METACHAR_RE = /[;|&`><\r\n\0]|\$\(/;

/**
 * Parse a password command specification into an argv array for `spawn(..., { shell: false })`.
 * Accepts either a JSON string array (e.g. `["aws","rds","generate-db-auth-token",...]`)
 * or a simple whitespace/quote-tokenized command with no shell metacharacters.
 */
export function parsePasswordCommandArgv(raw: string): string[] {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new PgPasswordRefreshError('invalid_config', 'Postgres password command must be non-empty');
  }
  if (trimmed.startsWith('[')) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new PgPasswordRefreshError('invalid_config', 'Postgres password command JSON array could not be parsed');
    }
    if (!Array.isArray(parsed) || parsed.length === 0 || !parsed.every(item => typeof item === 'string')) {
      throw new PgPasswordRefreshError('invalid_config', 'Postgres password command JSON array must be a non-empty array of strings');
    }
    if (!parsed[0] || parsed.some(item => item.includes('\0'))) {
      throw new PgPasswordRefreshError('invalid_config', 'Postgres password command executable must be non-empty without NUL bytes');
    }
    return parsed;
  }
  if (SHELL_METACHAR_RE.test(trimmed)) {
    throw new PgPasswordRefreshError(
      'invalid_config',
      'Postgres password command contains shell metacharacters; pass a JSON argv array or a plain command without shell operators',
    );
  }
  const argv: string[] = [];
  let current = '';
  let quote: "'" | '"' | null = null;
  let escaping = false;
  let hasToken = false;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]!;
    if (escaping) {
      current += ch;
      escaping = false;
      hasToken = true;
      continue;
    }
    if (quote === "'") {
      if (ch === "'") quote = null;
      else { current += ch; hasToken = true; }
      continue;
    }
    if (quote === '"') {
      if (ch === '"') quote = null;
      else if (ch === '\\') escaping = true;
      else { current += ch; hasToken = true; }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      hasToken = true;
    } else if (ch === '\\') {
      escaping = true;
    } else if (/\s/.test(ch)) {
      if (hasToken) {
        argv.push(current);
        current = '';
        hasToken = false;
      }
    } else {
      current += ch;
      hasToken = true;
    }
  }
  if (quote !== null || escaping) {
    throw new PgPasswordRefreshError('invalid_config', 'Postgres password command has an unterminated quote or escape');
  }
  if (hasToken) argv.push(current);
  if (argv.length === 0 || !argv[0]) {
    throw new PgPasswordRefreshError('invalid_config', 'Postgres password command must name an executable');
  }
  return argv;
}

function resolveCommandTimeoutMs(env: Env): number {
  const raw = env[PG_PASSWORD_COMMAND_TIMEOUT_ENV]?.trim();
  if (!raw) return DEFAULT_PG_PASSWORD_COMMAND_TIMEOUT_MS;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < MIN_COMMAND_TIMEOUT_MS) return MIN_COMMAND_TIMEOUT_MS;
  return Math.min(Math.round(n), MAX_COMMAND_TIMEOUT_MS);
}

async function readPasswordFromFile(filePath: string): Promise<string> {
  let info;
  try {
    info = await stat(filePath);
  } catch {
    throw new PgPasswordRefreshError('file_unreadable', 'Postgres password refresh failed (file_unreadable): configured password file could not be read');
  }
  if (info.isDirectory()) {
    throw new PgPasswordRefreshError('file_unreadable', 'Postgres password refresh failed (file_unreadable): configured password path is a directory');
  }
  if (info.isFile() && info.size > MAX_PG_PASSWORD_BYTES) {
    throw new PgPasswordRefreshError('file_too_large', `Postgres password refresh failed (file_too_large): configured password file exceeds ${MAX_PG_PASSWORD_BYTES} bytes`);
  }
  let raw: string;
  try {
    raw = await readFile(filePath, 'utf8');
  } catch {
    throw new PgPasswordRefreshError('file_unreadable', 'Postgres password refresh failed (file_unreadable): configured password file could not be read');
  }
  return validateResolvedPassword(raw);
}

function readPasswordFromCommand(argv: readonly string[], timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let totalBytes = 0;
    const chunks: Buffer[] = [];
    let child: ReturnType<typeof spawn>;
    try {
      // Never inherit or capture stderr: a failing CLI helper may echo partial tokens or env on stderr.
      child = spawn(argv[0]!, argv.slice(1), { shell: false, stdio: ['ignore', 'pipe', 'ignore'] });
    } catch {
      reject(new PgPasswordRefreshError('command_failed', 'Postgres password refresh failed (command_failed): could not start configured password command'));
      return;
    }
    let killTimer: ReturnType<typeof setTimeout> | null = null;
    const stopChild = () => {
      try { child.kill('SIGTERM'); } catch { /* already exited */ }
      killTimer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* already exited */ } }, 500);
      killTimer.unref?.();
    };
    const cleanup = () => {
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
    };
    const finishErr = (err: PgPasswordRefreshError) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };
    const timer = setTimeout(() => {
      stopChild();
      finishErr(new PgPasswordRefreshError('command_timeout', `Postgres password refresh failed (command_timeout): configured password command timed out after ${timeoutMs} ms`));
    }, timeoutMs);
    timer.unref?.();

    child.stdout?.on('data', (chunk: Buffer | string) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buf.length;
      if (totalBytes > MAX_PG_PASSWORD_BYTES + 2) {
        stopChild();
        finishErr(new PgPasswordRefreshError('command_output_too_large', `Postgres password refresh failed (command_output_too_large): command output exceeded ${MAX_PG_PASSWORD_BYTES} bytes`));
        return;
      }
      chunks.push(buf);
    });
    child.on('error', () => {
      finishErr(new PgPasswordRefreshError('command_failed', 'Postgres password refresh failed (command_failed): configured password command could not be executed'));
    });
    child.on('close', (code, signal) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (code !== 0) {
        const detail = signal ? `terminated by signal ${signal}` : `exited with code ${code ?? 'unknown'}`;
        reject(new PgPasswordRefreshError('command_failed', `Postgres password refresh failed (command_failed): configured password command ${detail}`));
        return;
      }
      try {
        resolve(validateResolvedPassword(Buffer.concat(chunks).toString('utf8')));
      } catch (err) {
        reject(err);
      }
    });
  });
}

/**
 * Wrap any per-connection password provider so failures fail closed with a safe,
 * non-secret `PgPasswordRefreshError` and never leak raw values or provider error text.
 */
export function wrapPgPasswordProvider(fn: PgPasswordProvider, onFailure?: () => void): () => Promise<string> {
  return async () => {
    try {
      const value = await Promise.resolve(fn());
      return validateResolvedPassword(value);
    } catch (err) {
      try { onFailure?.(); } catch { /* observer failure never replaces refresh error */ }
      if (err instanceof PgPasswordRefreshError) throw err;
      throw new PgPasswordRefreshError('provider_failed', 'Postgres password refresh failed (provider_failed): configured password provider threw an error');
    }
  };
}

export interface ResolvePgPasswordOpts {
  env?: Env;
  /** False for embedded engines (openEngine): never consult process.env. Defaults to true. */
  allowEnv?: boolean;
  /** Fail-closed trust boundary: remote !== false rejects local file/command password sources. */
  remote?: boolean;
  /** Optional observer invoked whenever a refresh attempt fails (e.g. invalidate readiness cache). */
  onFailure?: () => void;
}

/** Extract password-source fields from an EngineConfig. */
export function pgPasswordConfigFromEngineConfig(config?: EngineConfig): PgPasswordSourceConfig | undefined {
  if (!config) return undefined;
  const { database_password, database_password_file, database_password_command } = config;
  if (!database_password && !database_password_file && !database_password_command) return undefined;
  return {
    ...(database_password ? { password: database_password } : {}),
    ...(database_password_file ? { passwordFile: database_password_file } : {}),
    ...(database_password_command ? { passwordCommand: database_password_command } : {}),
  };
}

/**
 * Resolve the opt-in dynamic per-connection password provider, or null when static
 * URL / PGPASSWORD authentication should remain in effect unchanged.
 */
export function resolvePgPasswordProvider(
  config?: PgPasswordSourceConfig,
  opts: ResolvePgPasswordOpts = {},
): (() => Promise<string>) | null {
  const allowEnv = opts.allowEnv !== false;
  const env = opts.env ?? processEnv();
  const onFailure = opts.onFailure;

  if (config?.password !== undefined) {
    if (typeof config.password !== 'function') {
      throw new PgPasswordRefreshError('invalid_config', 'Postgres password provider must be a function');
    }
    return wrapPgPasswordProvider(config.password, onFailure);
  }

  const envFile = allowEnv ? env[PG_PASSWORD_FILE_ENV]?.trim() : undefined;
  const envCmd = allowEnv ? env[PG_PASSWORD_COMMAND_ENV]?.trim() : undefined;
  if (envFile && envCmd) {
    throw new PgPasswordRefreshError('conflict', `Set only one of ${PG_PASSWORD_FILE_ENV} or ${PG_PASSWORD_COMMAND_ENV}, not both`);
  }

  const cfgFile = config?.passwordFile?.trim() || undefined;
  const cfgCmd = config?.passwordCommand?.trim() || undefined;
  if (!envFile && !envCmd && cfgFile && cfgCmd) {
    throw new PgPasswordRefreshError('conflict', 'Set only one of database_password_file or database_password_command, not both');
  }

  const filePath = envFile || (!envCmd ? cfgFile : undefined);
  const commandRaw = envCmd || (!envFile ? cfgCmd : undefined);
  if (!filePath && !commandRaw) return null;

  if (opts.remote === true) {
    throw new PgPasswordRefreshError('remote_forbidden', 'Local Postgres password file/command sources are refused for remote callers');
  }

  if (filePath) {
    return wrapPgPasswordProvider(() => readPasswordFromFile(filePath), onFailure);
  }

  const argv = parsePasswordCommandArgv(commandRaw!);
  const timeoutMs = resolveCommandTimeoutMs(env);
  return wrapPgPasswordProvider(() => readPasswordFromCommand(argv, timeoutMs), onFailure);
}

/**
 * Compose the dynamic per-connection password provider into postgres.js options.
 * When no dynamic source is configured, returns `opts` untouched (100% static back-compat).
 */
export function withPgPassword<T extends Record<string, unknown>>(
  opts: T,
  config?: PgPasswordSourceConfig,
  resolveOpts: ResolvePgPasswordOpts = {},
): T {
  const provider = resolvePgPasswordProvider(config, resolveOpts);
  if (!provider) return opts;
  const next = { ...opts, password: provider } as Record<string, unknown>;
  delete next.pass;
  return next as T;
}
