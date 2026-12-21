/**
 * Bounded evictable LRU byte-slice cache (`$GBRAIN_HOME/.gbrain/libraries/<library_id>/cache/`).
 *
 * Invariant (D5 / COO 260578258771349504):
 * Evicting or clearing `cache/` NEVER destroys the underlying library, its originals,
 * its derived snapshots, or its historical `pin_records`.
 */
import type { Database } from 'bun:sqlite';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const DEFAULT_LIBRARY_CACHE_MAX_BYTES = 128 * 1024 * 1024;

function cacheFilePath(libDir: string, cacheKey: string): string {
  const safeName = createHash('sha256').update(cacheKey).digest('hex');
  return join(libDir, 'cache', safeName + '.bin');
}

export function readCachedSlice(
  libDir: string,
  catalogDb: Database | null,
  cacheKey: string,
  expectedSha256: string,
): Buffer | null {
  const fp = cacheFilePath(libDir, cacheKey);
  if (!existsSync(fp)) return null;
  try {
    const bytes = readFileSync(fp);
    const actual = createHash('sha256').update(bytes).digest('hex');
    if (actual !== expectedSha256) {
      try { unlinkSync(fp); } catch {}
      return null;
    }
    if (catalogDb) {
      try {
        catalogDb.run('UPDATE cache_entries SET last_access_ms = ? WHERE cache_key = ?', [Date.now(), cacheKey]);
      } catch {
        // Read-only catalog handle is fine; skip LRU touch
      }
    }
    return bytes;
  } catch { // silent-read-ok: cache miss falls back cleanly to verified cold storage reopen
    return null;
  }
}

export function writeCachedSlice(
  libDir: string,
  catalogDb: Database,
  cacheKey: string,
  bytes: Buffer,
  maxBytes = DEFAULT_LIBRARY_CACHE_MAX_BYTES,
): void {
  if (bytes.byteLength > maxBytes) return;
  const cacheDir = join(libDir, 'cache');
  mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
  const target = cacheFilePath(libDir, cacheKey);
  const partial = join(cacheDir, `.slice-${randomBytes(8).toString('hex')}.partial`);
  try {
    writeFileSync(partial, bytes, { mode: 0o600 });
    renameSync(partial, target);
  } catch {
    try { unlinkSync(partial); } catch {}
    return;
  }

  const now = Date.now();
  catalogDb.run(
    'INSERT OR REPLACE INTO cache_entries (cache_key, size_bytes, last_access_ms) VALUES (?, ?, ?)',
    [cacheKey, bytes.byteLength, now],
  );
  evictCacheToLimit(libDir, catalogDb, maxBytes);
}

export function evictCacheToLimit(libDir: string, catalogDb: Database, maxBytes: number): number {
  const totalRow = catalogDb.query('SELECT COALESCE(SUM(size_bytes), 0) AS total FROM cache_entries').get() as { total: number };
  let total = totalRow.total;
  let evicted = 0;
  if (total <= maxBytes) return 0;

  const victims = catalogDb.query(
    'SELECT cache_key, size_bytes FROM cache_entries ORDER BY last_access_ms ASC',
  ).all() as Array<{ cache_key: string; size_bytes: number }>;

  for (const v of victims) {
    if (total <= maxBytes) break;
    const fp = cacheFilePath(libDir, v.cache_key);
    if (existsSync(fp)) {
      try { unlinkSync(fp); } catch {}
    }
    catalogDb.run('DELETE FROM cache_entries WHERE cache_key = ?', [v.cache_key]);
    total -= v.size_bytes;
    evicted++;
  }
  return evicted;
}

export function cacheStats(catalogDb: Database): { entries: number; bytes: number } {
  const row = catalogDb.query('SELECT COUNT(*) AS cnt, COALESCE(SUM(size_bytes), 0) AS bytes FROM cache_entries').get() as {
    cnt: number;
    bytes: number;
  };
  return { entries: row.cnt, bytes: row.bytes };
}

export function clearLibraryCache(libDir: string, catalogDb: Database): { clearedEntries: number; clearedBytes: number } {
  const before = cacheStats(catalogDb);
  const cacheDir = join(libDir, 'cache');
  if (existsSync(cacheDir)) {
    rmSync(cacheDir, { recursive: true, force: true });
    mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
  }
  catalogDb.run('DELETE FROM cache_entries');
  return { clearedEntries: before.entries, clearedBytes: before.bytes };
}
