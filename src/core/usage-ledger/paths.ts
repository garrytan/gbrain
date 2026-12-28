/**
 * Self-contained filesystem path, timezone, and session-attribute helpers for
 * the usage ledger sidecar. Keeps zero dependency on BrainEngine, config.ts,
 * or src/core/telemetry/*.
 */
import { chmodSync, existsSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { UsageLedgerError, type UsageLedgerPathOptions } from './types.ts';

const SAFE_HARNESS_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const KNOWN_CLIENTS = new Set([
  'ghome',
  'telegram',
  'discord',
  'slack',
  'whatsapp',
  'web',
  'cron',
  'hook',
  'api',
  'cli',
  'unknown',
]);

export function validateGbrainHomeParent(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || !isAbsolute(trimmed)) {
    throw new UsageLedgerError(
      'usage_ledger_unavailable',
      'GBRAIN_HOME must be an absolute path.',
      false,
    );
  }
  if (trimmed.split(/[\\/]/).includes('..')) {
    throw new UsageLedgerError(
      'usage_ledger_unavailable',
      'GBRAIN_HOME must not contain parent directory traversal segments.',
      false,
    );
  }
  return trimmed;
}

export function resolveUsageGbrainDir(opts: UsageLedgerPathOptions = {}): string {
  const env = opts.env ?? process.env;
  const candidate = opts.gbrainHome?.trim() || env.GBRAIN_HOME?.trim();
  if (candidate) {
    return join(validateGbrainHomeParent(candidate), '.gbrain');
  }
  return join(homedir(), '.gbrain');
}

export function resolveUsageDbPath(opts: UsageLedgerPathOptions = {}): string {
  return join(resolveUsageGbrainDir(opts), 'usage.sqlite');
}

export function resolveUsageSpoolRoot(opts: UsageLedgerPathOptions = {}): string {
  return join(resolveUsageGbrainDir(opts), 'usage-spool');
}

export function validateHarnessName(harness: string): string {
  const normalized = harness.trim().toLowerCase();
  if (!SAFE_HARNESS_RE.test(normalized)) {
    throw new UsageLedgerError(
      'usage_contract_mismatch',
      `Invalid harness identifier: ${harness}`,
      false,
    );
  }
  return normalized;
}

export function resolveHarnessSpoolDir(harness: string, opts: UsageLedgerPathOptions = {}): string {
  return join(resolveUsageSpoolRoot(opts), validateHarnessName(harness));
}

export function ensureSecureDir(dir: string): void {
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  if (process.platform !== 'win32') {
    try {
      chmodSync(dir, 0o700);
    } catch {
      /* best-effort on shared filesystems */
    }
  }
}

export function ensureSecureFileMode(filePath: string): void {
  if (process.platform === 'win32' || !existsSync(filePath)) return;
  try {
    chmodSync(filePath, 0o600);
  } catch {
    /* best-effort on shared filesystems */
  }
}

export function deriveClient(
  sessionKey?: string | null,
  explicitClient?: string | null,
  harness?: string | null,
): string {
  const direct = String(explicitClient ?? '').trim().toLowerCase();
  if (direct) return direct;

  const key = String(sessionKey ?? '').trim().toLowerCase();
  if (key) {
    const parts = key.split(':');
    for (const part of parts) {
      if (KNOWN_CLIENTS.has(part) && part !== 'unknown') return part;
    }
    if (parts.includes('hooks')) return 'hook';
    if (parts[0] === 'claude_code' || parts[0] === 'codex') return 'cli';
  }
  if (String(harness ?? '').trim().toLowerCase() === 'claude_code') return 'cli';
  return 'unknown';
}

export function parseAgentAndSource(
  sessionKey?: string | null,
  explicitAgentId?: string | null,
): { agent: string; source: 'chat' | 'cron' | 'hooks' } {
  const raw = String(sessionKey ?? '').trim();
  const explicit = String(explicitAgentId ?? '').trim();
  if (!raw) {
    return { agent: explicit || 'unknown', source: 'chat' };
  }
  const parts = raw.split(':');
  const fromKey = parts[0] === 'agent' && parts[1]?.trim() ? parts[1].trim() : '';
  const agent = explicit || fromKey || 'unknown';
  const source: 'chat' | 'cron' | 'hooks' = parts.includes('hook') || parts.includes('hooks')
    ? 'hooks'
    : parts.includes('cron')
      ? 'cron'
      : 'chat';
  return { agent, source };
}

export function normalizeTimeZone(timeZone?: string | null): string {
  const trimmed = String(timeZone ?? '').trim();
  if (!trimmed) return 'UTC';
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: trimmed }).format(0);
    return trimmed;
  } catch {
    throw new UsageLedgerError(
      'usage_contract_mismatch',
      `Invalid IANA time zone: ${trimmed}`,
      false,
    );
  }
}

export function createDayKeyFormatter(timeZone: string): (timestampMs: number) => string {
  if (timeZone === 'UTC') {
    return (ts: number) => new Date(ts).toISOString().slice(0, 10);
  }
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
  return (ts: number) => fmt.format(new Date(ts));
}

export function toDayKey(timestampMs: number, timeZone: string): string {
  return createDayKeyFormatter(timeZone)(timestampMs);
}
