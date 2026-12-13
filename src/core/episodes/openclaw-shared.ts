import { createHash } from 'node:crypto';
import { opaqueId } from './identity.ts';
import type { EpisodeEvent, EpisodeRead, EpisodeStatus } from './types.ts';

export const OPENCLAW_FILE_MAX_RECORD_BYTES = 64 * 1024;
export const OPENCLAW_DEFAULT_MAX_BYTES = 1_048_576;
export const OPENCLAW_DEFAULT_MAX_EVENTS = 100;
export const OPENCLAW_FILE_RESCAN_BYTES = 64 * 1024;
export const OPENCLAW_FILE_ANCHOR_BYTES = 256;

export const OPENCLAW_GATEWAY_RPC_TIMEOUT_MS = 2_000;
export const OPENCLAW_GATEWAY_HARD_DEADLINE_MS = 12_000;
export const OPENCLAW_GATEWAY_MIN_LAUNCH_BUDGET_MS = 1_500;
export const OPENCLAW_GATEWAY_RETENTION_DAYS = 30;
export const OPENCLAW_GATEWAY_RETENTION_MS = OPENCLAW_GATEWAY_RETENTION_DAYS * 86_400_000;
export const OPENCLAW_GATEWAY_OVERLAP_MS = 5 * 60 * 1000;
export const OPENCLAW_GATEWAY_MAX_PAGE_LIMIT = 500;
export const OPENCLAW_GATEWAY_MAX_DESCENDANT_DEPTH = 8;

const CLOSED_ERROR_CODES: ReadonlySet<string> = new Set([
  'timeout',
  'timed_out',
  'cancelled',
  'canceled',
  'blocked',
  'rate_limited',
  'permission_denied',
  'not_found',
  'invalid_input',
  'invalid_request',
  'tool_error',
  'execution_failed',
  'internal_error',
  'auth_failed',
  'network_error',
  'context_exceeded',
  'aborted',
  'crashed',
]);

export function sha256Hex(data: string | Uint8Array, len = 32): string {
  return createHash('sha256').update(data).digest('hex').slice(0, len);
}

export function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

export function firstString(...values: unknown[]): string | undefined {
  for (const v of values) {
    if (typeof v === 'string' && v.length > 0) return v;
  }
  return undefined;
}

export function normalizeUtcTimestamp(value: unknown): string | null {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value < 0 || value > 8.64e15) return null;
    const d = new Date(value);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:?\d{2})$/.test(trimmed)) {
    return null;
  }
  const ms = Date.parse(trimmed);
  return Number.isNaN(ms) ? null : new Date(ms).toISOString();
}

export function parseIsoMs(value: unknown): number | null {
  const iso = normalizeUtcTimestamp(value);
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? null : ms;
}

export function buildDictionarySet(dictionary: readonly string[]): ReadonlySet<string> {
  const out = new Set<string>();
  for (const token of dictionary) {
    if (typeof token === 'string' && token.length > 0) out.add(token);
  }
  return out;
}

export function mapDictionaryToken(raw: string | undefined, dict: ReadonlySet<string>): string | undefined {
  if (!raw) return undefined;
  return dict.has(raw) ? raw : undefined;
}

export function mapErrorCode(raw: string | undefined, dict: ReadonlySet<string>): string | undefined {
  if (!raw) return undefined;
  if (dict.has(raw)) return raw;
  const lower = raw.toLowerCase();
  if (dict.has(lower)) return lower;
  if (CLOSED_ERROR_CODES.has(lower)) return lower;
  return undefined;
}

export function mapClosedToolStatus(raw: string | undefined): { status: EpisodeStatus; toolExitOk?: boolean } {
  if (!raw) return { status: 'unknown' };
  switch (raw.toLowerCase()) {
    case 'ok':
    case 'succeeded':
    case 'success':
    case 'completed':
      return { status: 'ok', toolExitOk: true };
    case 'error':
    case 'failed':
      return { status: 'error', toolExitOk: false };
    case 'timeout':
    case 'timed_out':
      return { status: 'timeout', toolExitOk: false };
    case 'cancelled':
    case 'canceled':
    case 'aborted':
      return { status: 'cancelled', toolExitOk: false };
    case 'blocked':
    case 'denied':
      return { status: 'blocked', toolExitOk: false };
    case 'crashed':
      return { status: 'crashed', toolExitOk: false };
    case 'running':
    case 'started':
      return { status: 'running' };
    case 'pending':
      return { status: 'pending' };
    case 'waiting':
      return { status: 'waiting' };
    default:
      return { status: 'unknown' };
  }
}

export function addGap(gaps: Record<string, number>, key: string, delta = 1): void {
  gaps[key] = (gaps[key] ?? 0) + delta;
}

export function pushUnknown(event: EpisodeEvent, field: string): void {
  if (!event.unknown_fields.includes(field)) {
    event.unknown_fields.push(field);
  }
}

export function resolveRootSessionId(req: EpisodeRead, rawSessionId: string | undefined, rotated: boolean): string | null {
  if (!rotated && req.input.session_id) return req.input.session_id;
  return rawSessionId ? opaqueId('session', req.input.producer, rawSessionId) : null;
}

export function resolveRootRunId(req: EpisodeRead, rawRunId: string | undefined): string | null {
  if (req.input.run_id) return req.input.run_id;
  return rawRunId ? opaqueId('run', req.input.producer, rawRunId) : null;
}

export function resolveRootWorkerId(req: EpisodeRead, rawWorkerId: string | undefined): string | undefined {
  if (req.input.worker_id) return req.input.worker_id;
  return rawWorkerId ? opaqueId('worker', req.input.producer, rawWorkerId) : undefined;
}

export function resolveCallId(req: EpisodeRead, id: string | undefined, source: 'raw' | 'audit' = 'raw'): string | null {
  if (!id) return null;
  const digest = source === 'audit' && /^sha256:[0-9a-f]{64}$/.test(id) ? id : 'sha256:' + sha256Hex(id, 64);
  return opaqueId('call', req.input.producer, digest);
}
