/**
 * Opt-in redacted crash trace writer (GBRAIN_DEBUG_TRACE=1).
 *
 * Writes owner-only (0700 dir, 0600 file) redacted diagnostics to
 * <gbrain_home>/logs/crash-<ts>-<rand>.log, capping retention at 20 files and 7 days.
 * Never writes anything unless GBRAIN_DEBUG_TRACE=1 is set.
 */
import { randomBytes } from 'node:crypto';
import { chmodSync, closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, rmSync, statSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { configDir } from './config.ts';
import { flushDirectory } from './fs-durable.ts';
import { applyRedaction, planRedaction, TRANSCRIPT_LANE_SCAN_OPTS } from './secret-scan.ts';

const MAX_TRACE_FILES = 20;
const MAX_TRACE_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const PRE_SCAN_TRACE_CAP_BYTES = 1024 * 1024;
const MAX_TRACE_BYTES = 128 * 1024;
const CRASH_FILE_RE = /^crash-\d{8}T\d{6}Z-[0-9a-f]{8}\.log$/;
const TRACE_PRESIGNED_RE = /((?:[?&]|\\u0026)(?:X-Amz-Signature|X-Amz-Credential|X-Amz-Security-Token|X-Goog-Signature|Signature|sig|token|access_token|api_key|apikey|key)=)((?:\\\/|[^&#\s'"\\])+)/gi;
const TRACE_RECOVERY_KEY_RE = /(?:gbrain-rk-v\d+-[A-Za-z0-9_-]{16,}|GBRAIN_RECOVERY_KEY=(?:\\\/|[A-Za-z0-9_+/=-]){16,})(?![A-Za-z0-9_+/=-])/g;

export function debugTraceEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.GBRAIN_DEBUG_TRACE === '1';
}

function redactTraceText(raw: string): string {
  const preCapped = raw.length > PRE_SCAN_TRACE_CAP_BYTES ? raw.slice(0, PRE_SCAN_TRACE_CAP_BYTES) : raw;
  const plan = planRedaction(preCapped, TRANSCRIPT_LANE_SCAN_OPTS);
  let redacted = applyRedaction(plan)
    .replace(TRACE_PRESIGNED_RE, '$1<REDACTED:presigned_url>')
    .replace(TRACE_RECOVERY_KEY_RE, (m) => {
      const eq = m.indexOf('=');
      return eq > 0 ? m.slice(0, eq + 1) + '<REDACTED:gbrain_recovery_key>' : '<REDACTED:gbrain_recovery_key>';
    });
  if (redacted.length > MAX_TRACE_BYTES) {
    let cut = redacted.slice(0, MAX_TRACE_BYTES);
    const openTag = cut.lastIndexOf('<REDACTED:');
    if (openTag !== -1 && cut.indexOf('>', openTag) === -1) cut = cut.slice(0, openTag);
    redacted = cut + '\n...[truncated]';
  }
  return redacted;
}

function ensurePrivateLogsDir(dir: string): boolean {
  if (existsSync(dir)) {
    const st = lstatSync(dir);
    if (st.isSymbolicLink() || !st.isDirectory()) return false;
    if (process.platform !== 'win32') chmodSync(dir, 0o700);
    return true;
  }
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') chmodSync(dir, 0o700);
  return true;
}

function pruneCrashLogs(logsDir: string, nowMs: number): void {
  const entries: Array<{ name: string; full: string; mtimeMs: number }> = [];
  for (const name of readdirSync(logsDir)) {
    if (!CRASH_FILE_RE.test(name)) continue;
    // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- name validated by strict CRASH_FILE_RE regex under private logsDir
    const full = join(logsDir, name);
    try {
      const st = statSync(full);
      if (!st.isFile()) continue;
      if (nowMs - st.mtimeMs > MAX_TRACE_AGE_MS) {
        rmSync(full, { force: true });
      } else {
        entries.push({ name, full, mtimeMs: st.mtimeMs });
      }
    } catch {
      /* best-effort cleanup */
    }
  }
  if (entries.length > MAX_TRACE_FILES) {
    entries.sort((a, b) => a.mtimeMs - b.mtimeMs);
    for (const old of entries.slice(0, entries.length - MAX_TRACE_FILES)) {
      try { rmSync(old.full, { force: true }); } catch { /* best-effort */ }
    }
  }
}

export interface DebugTraceInput {
  command: string;
  code: string;
  error: unknown;
  home?: string;
  now?: Date;
}

export function writeRedactedDebugTrace(
  input: DebugTraceInput,
  env: Record<string, string | undefined> = process.env,
): string | null {
  if (!debugTraceEnabled(env)) return null;
  try {
    const now = input.now ?? new Date();
    const home = input.home ?? configDir();
    const logsDir = join(home, 'logs');
    if (!ensurePrivateLogsDir(logsDir)) return null;
    const stamp = now.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
    const name = 'crash-' + stamp + '-' + randomBytes(4).toString('hex') + '.log';
    // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- generated safe filename under private logsDir
    const full = join(logsDir, name);
    const err = input.error;
    const rawDetail = err instanceof Error
      ? err.name + ': ' + err.message + '\n' + (err.stack ?? '')
      : typeof err === 'string'
        ? err
        : JSON.stringify(err ?? null);
    const body = redactTraceText(
      'timestamp=' + now.toISOString() + '\ncommand=' + input.command + '\ncode=' + input.code + '\n\n' + rawDetail + '\n',
    );
    const fd = openSync(full, 'wx', 0o600);
    try {
      writeSync(fd, body, undefined, 'utf8');
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    if (process.platform !== 'win32') chmodSync(full, 0o600);
    flushDirectory(logsDir, { bestEffort: true });
    pruneCrashLogs(logsDir, now.getTime());
    return full;
  } catch { // silent-read-ok: best-effort opt-in crash trace must never mask the primary CLI error
    return null;
  }
}
