/**
 * Cross-process disk cache for capacity snapshots (#11380).
 *
 * One-shot CLI processes (`put`, `sync`, `sync status`, `cycle`, etc.) share a
 * single `0600` JSON file under `GBRAIN_HOME` (`capacity-snapshot.json`), keyed
 * by a SHA-256 digest of the brain's normalized database identity (never storing
 * raw URLs or credentials, and working identically on repo-less brains). Fails
 * open on every filesystem or parse error; never caches `status: 'unknown'`;
 * fences concurrent writes against invalidations via a short `O_EXCL` lockfile
 * and per-brain `invalidated_at` tombstones.
 */
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, closeSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { gbrainPath } from '../core/config.ts';
import { engineKey } from '../core/engine-key.ts';
import { isReadOnlyEngine } from '../core/read-only-engine.ts';
import { managedFilesystemDatastorePath } from '../core/persistence/filesystem-guard.ts';
import {
  invalidateCapacitySnapshot,
  setDefaultSharedCapacityCache,
  type CapacityAttention,
  type CapacitySnapshot,
  type SharedCapacityCache,
  type SharedCapacityCacheEntry,
} from '../core/persistence/capacity-snapshot.ts';

export const CAPACITY_SHARED_TTL_ENV = 'GBRAIN_CAPACITY_SHARED_TTL_MS';
export const DEFAULT_CAPACITY_SHARED_TTL_MS = 300_000;
const CAPACITY_SHARED_MAX_BRAINS = 64;
const CAPACITY_SHARED_MAX_FILE_BYTES = 256 * 1024;
const CAPACITY_SHARED_CLOCK_SKEW_MS = 5_000;
const CAPACITY_SHARED_MIN_RETAIN_MS = 24 * 60 * 60 * 1000;
const CAPACITY_SHARED_LOCK_STALE_MS = 2_000;

interface StoredBrainEntry {
  at?: number;
  snapshot?: CapacitySnapshot;
  invalidated_at?: number;
}

interface SharedCacheFile {
  version: 1;
  brains: Record<string, StoredBrainEntry>;
}

export function capacitySharedTtlMs(env: Record<string, string | undefined> = process.env): number {
  const raw = env[CAPACITY_SHARED_TTL_ENV]?.trim();
  if (!raw) return DEFAULT_CAPACITY_SHARED_TTL_MS;
  if (!/^\d+$/.test(raw)) return DEFAULT_CAPACITY_SHARED_TTL_MS;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : DEFAULT_CAPACITY_SHARED_TTL_MS;
}

export function capacitySharedCachePath(): string {
  return gbrainPath('capacity-snapshot.json');
}

export function isCapacityConfigKey(key: string): boolean {
  return key.startsWith('persistence.limits.') || key.startsWith('persistence.capacity.') || key === 'persistence.receipt_retention_days';
}

function normalizePostgresUrl(url: string): string {
  try {
    const parsed = new URL(url.replace(/^postgres:/i, 'postgresql:'));
    const port = parsed.port || '5432';
    const options = parsed.searchParams.get('options') ?? '';
    return `pg\0${parsed.username}\0${parsed.hostname.toLowerCase()}\0${port}\0${parsed.pathname}\0${options}`;
  } catch {
    return url;
  }
}

/** Stable, secret-free digest identifying the database behind `engine`, or null for in-memory/stub engines. */
export function capacitySharedBrainKey(engine: object): string | null {
  const root = engineKey(engine) as {
    kind?: string;
    connectedDatabaseUrl?: string;
    databasePath?: string;
  };
  const pgUrl = typeof root.connectedDatabaseUrl === 'string' && root.connectedDatabaseUrl.length > 0
    ? root.connectedDatabaseUrl : undefined;
  const fsPath = (typeof root.databasePath === 'string' && root.databasePath.length > 0 ? root.databasePath : undefined)
    ?? managedFilesystemDatastorePath(root as never);
  const raw = pgUrl
    ? `postgres\0${normalizePostgresUrl(pgUrl)}`
    : fsPath ? `${root.kind ?? 'local'}\0${resolve(fsPath)}` : null;
  if (!raw) return null;
  return createHash('sha256').update(raw).digest('hex').slice(0, 24);
}

function isValidAttention(value: unknown): value is CapacityAttention {
  if (!value || typeof value !== 'object') return false;
  const r = value as Record<string, unknown>;
  return typeof r.scope === 'string'
    && (r.resource === 'lifetime_ids' || r.resource === 'terminal_bytes')
    && typeof r.used === 'number' && Number.isFinite(r.used)
    && typeof r.limit === 'number' && Number.isFinite(r.limit)
    && typeof r.pct === 'number' && Number.isFinite(r.pct)
    && (r.days_to_exhaustion === null || (typeof r.days_to_exhaustion === 'number' && Number.isFinite(r.days_to_exhaustion)))
    && typeof r.config_key === 'string'
    && typeof r.recommended_limit === 'number' && Number.isFinite(r.recommended_limit)
    && typeof r.command === 'string';
}

function isValidSnapshot(value: unknown): value is CapacitySnapshot {
  if (!value || typeof value !== 'object') return false;
  const s = value as Record<string, unknown>;
  return s.status === 'ok'
    && typeof s.pause_pct === 'number' && Number.isFinite(s.pause_pct)
    && Array.isArray(s.rows) && s.rows.every(isValidAttention)
    && Array.isArray(s.low) && s.low.every(isValidAttention)
    && Array.isArray(s.paused) && s.paused.every(isValidAttention);
}

function isValidStoredEntry(value: unknown): value is StoredBrainEntry {
  if (!value || typeof value !== 'object') return false;
  const e = value as Record<string, unknown>;
  const hasSnap = typeof e.at === 'number' && Number.isFinite(e.at) && isValidSnapshot(e.snapshot);
  const hasInv = typeof e.invalidated_at === 'number' && Number.isFinite(e.invalidated_at);
  if (!hasSnap && !hasInv) return false;
  if (e.at !== undefined && !hasSnap) return false;
  if (e.invalidated_at !== undefined && !hasInv) return false;
  return true;
}

function entryStamp(entry: StoredBrainEntry): number {
  return Math.max(entry.at ?? 0, entry.invalidated_at ?? 0);
}

function readCacheBrains(filePath: string): Record<string, StoredBrainEntry> {
  try {
    if (statSync(filePath).size > CAPACITY_SHARED_MAX_FILE_BYTES) return {};
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as Partial<SharedCacheFile>;
    if (parsed?.version !== 1 || !parsed.brains || typeof parsed.brains !== 'object') return {};
    const out: Record<string, StoredBrainEntry> = {};
    for (const [k, v] of Object.entries(parsed.brains)) {
      if (isValidStoredEntry(v)) out[k] = v;
    }
    return out;
  } catch { // silent-read-ok: missing, oversized, or corrupt shared capacity cache file fails open to cache miss
    return {};
  }
}

function pruneBrains(brains: Record<string, StoredBrainEntry>, now: number, retainMs: number): Record<string, StoredBrainEntry> {
  const maxStamp = now + CAPACITY_SHARED_CLOCK_SKEW_MS;
  const kept = Object.entries(brains)
    .filter(([, entry]) => {
      const stamp = entryStamp(entry);
      return stamp <= maxStamp && now - stamp < retainMs;
    })
    .sort((a, b) => entryStamp(b[1]) - entryStamp(a[1]))
    .slice(0, CAPACITY_SHARED_MAX_BRAINS);
  return Object.fromEntries(kept);
}

function writeCacheBrainsAtomic(filePath: string, brains: Record<string, StoredBrainEntry>): void {
  const tmp = `${filePath}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
  try {
    mkdirSync(dirname(filePath), { recursive: true });
    const body = `${JSON.stringify({ version: 1, brains })}\n`;
    if (Buffer.byteLength(body, 'utf8') > CAPACITY_SHARED_MAX_FILE_BYTES) return;
    writeFileSync(tmp, body, { mode: 0o600, flag: 'wx' });
    chmodSync(tmp, 0o600);
    renameSync(tmp, filePath);
  } catch {
    try { rmSync(tmp, { force: true }); } catch { /* ignore cleanup failure */ }
  }
}

function withCacheLock(filePath: string, fn: () => void): void {
  const lockPath = `${filePath}.lock`;
  let locked = false;
  try {
    mkdirSync(dirname(filePath), { recursive: true });
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const fd = openSync(lockPath, 'wx', 0o600);
        closeSync(fd);
        locked = true;
        break;
      } catch {
        try {
          if (Date.now() - statSync(lockPath).mtimeMs > CAPACITY_SHARED_LOCK_STALE_MS) rmSync(lockPath, { force: true });
        } catch { /* ignore concurrent lock release */ }
      }
    }
    if (!locked) return;
    fn();
  } catch { /* best-effort fail-open */ } finally {
    if (locked) {
      try { rmSync(lockPath, { force: true }); } catch { /* ignore cleanup failure */ }
    }
  }
}

export function createFileSharedCapacityCache(opts: {
  path?: string | (() => string);
  ttlMs?: number | (() => number);
} = {}): SharedCapacityCache {
  const resolvePath = () => typeof opts.path === 'function' ? opts.path() : opts.path ?? capacitySharedCachePath();
  const resolveTtl = () => typeof opts.ttlMs === 'function' ? opts.ttlMs() : opts.ttlMs ?? capacitySharedTtlMs();

  return {
    read(engine: object, now: number): SharedCapacityCacheEntry | null {
      const ttlMs = resolveTtl();
      if (ttlMs <= 0) return null;
      const key = capacitySharedBrainKey(engine);
      if (!key) return null;
      const entry = readCacheBrains(resolvePath())[key];
      if (!entry || entry.at === undefined || !entry.snapshot) return null;
      if (entry.invalidated_at !== undefined && entry.at <= entry.invalidated_at) return null;
      if (entry.at > now + CAPACITY_SHARED_CLOCK_SKEW_MS) return null;
      if (now - entry.at >= ttlMs) return null;
      return { at: entry.at, snapshot: entry.snapshot, expiresAt: entry.at + ttlMs };
    },

    write(engine: object, at: number, snapshot: CapacitySnapshot): void {
      if (isReadOnlyEngine(engine)) return;
      if (snapshot.status !== 'ok') return;
      const ttlMs = resolveTtl();
      if (ttlMs <= 0) return;
      const key = capacitySharedBrainKey(engine);
      if (!key) return;
      const filePath = resolvePath();
      withCacheLock(filePath, () => {
        const existing = readCacheBrains(filePath);
        const prev = existing[key];
        const maxStamp = at + CAPACITY_SHARED_CLOCK_SKEW_MS;
        const prevInv = prev?.invalidated_at !== undefined && prev.invalidated_at <= maxStamp ? prev.invalidated_at : undefined;
        const prevAt = prev?.at !== undefined && prev.at <= maxStamp ? prev.at : undefined;
        if (prevInv !== undefined && at <= prevInv) return;
        if (prevAt !== undefined && prevAt >= at) return;
        const retainMs = Math.max(ttlMs * 2, CAPACITY_SHARED_MIN_RETAIN_MS);
        const next: StoredBrainEntry = { at, snapshot, ...(prevInv !== undefined ? { invalidated_at: prevInv } : {}) };
        writeCacheBrainsAtomic(filePath, pruneBrains({ ...existing, [key]: next }, at, retainMs));
      });
    },

    invalidate(engine: object, now: number = Date.now()): void {
      if (isReadOnlyEngine(engine)) return;
      const key = capacitySharedBrainKey(engine);
      if (!key) return;
      const filePath = resolvePath();
      withCacheLock(filePath, () => {
        const existing = readCacheBrains(filePath);
        const prev = existing[key];
        const prevInv = prev?.invalidated_at !== undefined && prev.invalidated_at <= now + CAPACITY_SHARED_CLOCK_SKEW_MS ? prev.invalidated_at : 0;
        const invAt = Math.max(now, prevInv);
        const retainMs = Math.max(resolveTtl() * 2, CAPACITY_SHARED_MIN_RETAIN_MS);
        writeCacheBrainsAtomic(filePath, pruneBrains({ ...existing, [key]: { invalidated_at: invAt } }, invAt, retainMs));
      });
    },
  };
}

export const fileSharedCapacityCache: SharedCapacityCache = createFileSharedCapacityCache();

export function enableCliSharedCapacityCache(): void {
  setDefaultSharedCapacityCache(fileSharedCapacityCache);
}

export function invalidateSharedCapacityCache(engine: object, now?: number): void {
  invalidateCapacitySnapshot(engine, { sharedCache: fileSharedCapacityCache, now });
}
