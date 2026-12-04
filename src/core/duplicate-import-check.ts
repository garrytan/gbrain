/**
 * GST-4957: Detect when a directory being registered as a new source (or synced)
 * holds files already imported into another live source via `gbrain import <dir>`,
 * or overlaps an unsynced `default` source holding live copies.
 *
 * Registration blocking relies on importer-owned `pages.source_uri` (`file://...`),
 * never caller-writable `ingest_log` entries: remote `put_page` clears `source_uri`,
 * each page records its file atomically on commit (surviving interrupted imports),
 * and subtree overlap checks the actual file paths inside the requested directory.
 */
import { isAbsolute, resolve } from 'node:path';
import type { BrainEngine } from './engine.ts';
import { rethrowCapabilityRefusal } from './engine-capability-refusal.ts';
import { realpathOrResolve } from './path-confine.ts';
import { opError, type OperationError } from './ops/contract.ts';
import { readFix } from './ops/op-fix.ts';

export interface PriorDirectoryImport {
  source_id: string;
  source_ref: string;
  live_page_count: number;
  sample_slugs: string[];
  shares_write_root?: boolean;
}

const FILE_URI_PREFIX = 'file://';
const SAMPLE_LIMIT = 5;
const MAX_RECEIPT_SOURCES = 5;
const MAX_RECEIPT_PATH_CHARS = 256;
const MAX_RECEIPT_SLUG_CHARS = 128;

const IMPORT_ORIGIN_URI = Symbol('gbrain.importOriginUri');

/** Internal carrier threading file:// origin provenance via a non-enumerable symbol without altering public export signatures. */
export function tagImportOriginUri<T extends object>(opts: T, uri: string | undefined): T {
  if (uri) Object.defineProperty(opts, IMPORT_ORIGIN_URI, { value: uri, enumerable: false, configurable: true });
  return opts;
}

export function getImportOriginUri(opts: object | undefined): string | undefined {
  return opts ? (opts as Record<symbol, string | undefined>)[IMPORT_ORIGIN_URI] : undefined;
}

function normalizeComparablePath(p: string): string {
  const isWin = process.platform === 'win32' || /^[A-Za-z]:[\\/]/.test(p);
  const s = isWin ? p.replace(/\\/g, '/') : p;
  return s.length > 1 ? s.replace(/\/+$/, '') : s;
}

function canonicalForms(p: string): [string, string] {
  return [normalizeComparablePath(resolve(p)), normalizeComparablePath(realpathOrResolve(p))];
}

function pairOverlaps(a: string, b: string): boolean {
  if (a === b) return true;
  if (b !== '/' && a.startsWith(b + '/')) return true;
  if (a !== '/' && b.startsWith(a + '/')) return true;
  return false;
}

function pairUnderOrEqual(child: string, parent: string): boolean {
  if (child === parent) return true;
  if (parent === '/') return child.startsWith('/');
  return child.startsWith(parent + '/');
}

export function pathsOverlap(a: string, b: string): boolean {
  if (!a || !b) return false;
  const [aRes, aReal] = canonicalForms(a);
  const [bRes, bReal] = canonicalForms(b);
  return pairOverlaps(aRes, bRes) || pairOverlaps(aReal, bReal) || pairOverlaps(aRes, bReal) || pairOverlaps(aReal, bRes);
}

/** True when `childDir` equals `parentDir` or lives physically inside it (symlink-aware). */
export function dirIsUnderOrEqual(childDir: string, parentDir: string): boolean {
  if (!childDir || !parentDir) return false;
  const cReal = normalizeComparablePath(realpathOrResolve(childDir));
  const pReal = normalizeComparablePath(realpathOrResolve(parentDir));
  return pairUnderOrEqual(cReal, pReal);
}

function decodeRawFileUri(raw: string, allowBareDrive: boolean): string | null {
  let path = raw.replace(/^localhost(?=\/)/i, '');
  if (!path || path.includes('\0')) return null;
  path = path.replace(/(?:%[0-9A-Fa-f]{2})+/g, seq => {
    try { return decodeURIComponent(seq); } catch { return seq; }
  });
  if (/^\/[A-Za-z]:[\\/]/.test(path)) path = path.slice(1);
  if (!path || path.includes('\0')) return null;
  const winDrive = allowBareDrive ? /^[A-Za-z]:(?:[\\/]|$)/ : /^[A-Za-z]:[\\/]/;
  if (!isAbsolute(path) && !winDrive.test(path)) return null;
  return path;
}

/**
 * Decode a stored importer `file://...` URI into a local path without truncating
 * literal `#` or `?` characters in legacy unencoded URIs (percent-decodes `%XX`
 * sequences only).
 */
export function filePathFromSourceUri(sourceUri: string | null | undefined): string | null {
  if (!sourceUri || !sourceUri.startsWith(FILE_URI_PREFIX)) return null;
  return decodeRawFileUri(sourceUri.slice(FILE_URI_PREFIX.length), false);
}

function dirPathFromDirUri(dirUri: string | null | undefined): string | null {
  if (!dirUri || !dirUri.startsWith(FILE_URI_PREFIX)) return null;
  if (dirUri === FILE_URI_PREFIX) return '/';
  return decodeRawFileUri(dirUri.slice(FILE_URI_PREFIX.length), true);
}

/**
 * Exact page-level file identity check: true iff the unsynced page's importer
 * `file://...` URI points to the exact same canonical file on disk as
 * `resolve(syncedLocalPath, syncedSourcePath)` (symlink-aware, confined under
 * `syncedLocalPath`). Unrelated files in the same directory or subdirectories
 * return false.
 */
export function sameImportedFile(
  unsyncedSourceUri: string | null | undefined,
  syncedLocalPath: string | null | undefined,
  syncedSourcePath: string | null | undefined,
): boolean {
  const originFile = filePathFromSourceUri(unsyncedSourceUri);
  if (!originFile || !syncedLocalPath || !syncedSourcePath) return false;
  const rootLex = normalizeComparablePath(resolve(syncedLocalPath));
  const rootReal = normalizeComparablePath(realpathOrResolve(syncedLocalPath));
  const syncedRaw = resolve(syncedLocalPath, syncedSourcePath);
  const syncedLex = normalizeComparablePath(syncedRaw);
  const syncedReal = normalizeComparablePath(realpathOrResolve(syncedRaw));
  if (syncedLex === rootLex || syncedReal === rootReal) return false;
  if (!pairUnderOrEqual(syncedLex, rootLex) || !pairUnderOrEqual(syncedReal, rootReal)) return false;
  const originReal = normalizeComparablePath(realpathOrResolve(originFile));
  return originReal === syncedReal;
}

function isMissingTableStubError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const code = (err as { code?: unknown }).code;
  if (code === '42P01') return true;
  const msg = err instanceof Error ? err.message : String(err);
  return /relation\s+"[^"]+"\s+does\s+not\s+exist|no\s+such\s+table/i.test(msg);
}

interface DistinctOriginDirRow {
  source_id: string;
  dir_uri: string;
  local_path: string | null;
}

interface MatchedSlugRow {
  total: number;
  slug: string;
}

async function sourceSharesWriteRoot(
  engine: BrainEngine,
  sourceId: string,
  sourceLocalPath: string | null,
  dirPath: string,
): Promise<boolean> {
  if (sourceLocalPath && pathsOverlap(sourceLocalPath, dirPath)) return true;
  if (sourceId !== 'default' || typeof engine.getConfig !== 'function') return false;
  try {
    const repoPath = await engine.getConfig('sync.repo_path');
    return !!repoPath && pathsOverlap(repoPath, dirPath);
  } catch (err) { // silent-read-ok: best-effort sync.repo_path check; fail safe by not claiming disk safety
    rethrowCapabilityRefusal(err);
    return true;
  }
}

/**
 * Find other live (non-archived) sources holding live (`deleted_at IS NULL`) pages
 * whose importer-recorded `source_uri` (`file://...`) lives inside `dirPath`.
 *
 * Uses O(distinct origin dirs) discovery plus bounded `COUNT(*)` + `LIMIT 5`
 * slug sampling per matched source. Propagates operational SQL errors on the
 * registration path; only missing-table stub engines return `[]`.
 */
export async function findPriorDirectoryImport(
  engine: BrainEngine,
  dirPath: string,
  targetSourceId: string,
): Promise<PriorDirectoryImport[]> {
  if (!dirPath || typeof engine.executeRaw !== 'function') return [];
  let dirRows: DistinctOriginDirRow[];
  try {
    dirRows = await engine.executeRaw<DistinctOriginDirRow>(
      `SELECT DISTINCT p.source_id,
              regexp_replace(p.source_uri, '[/\\\\][^/\\\\]+$', '') AS dir_uri,
              s.local_path
         FROM pages p
         JOIN sources s ON s.id = p.source_id AND s.archived IS NOT TRUE
        WHERE p.deleted_at IS NULL
          AND p.source_id <> $1
          AND p.source_uri LIKE 'file://%'`,
      [targetSourceId],
    );
  } catch (err) { // silent-read-ok: only missing-table stub engines fall open; real DB errors rethrow
    rethrowCapabilityRefusal(err);
    if (isMissingTableStubError(err)) return [];
    throw err;
  }
  if (!dirRows.length) return [];

  const grouped = new Map<string, { dirUris: string[]; firstDir: string; localPath: string | null }>();
  for (const row of dirRows) {
    const dirFromUri = dirPathFromDirUri(row.dir_uri);
    if (!dirFromUri || !dirIsUnderOrEqual(dirFromUri, dirPath)) continue;
    let entry = grouped.get(row.source_id);
    if (!entry) {
      entry = { dirUris: [], firstDir: dirFromUri, localPath: row.local_path };
      grouped.set(row.source_id, entry);
    }
    entry.dirUris.push(row.dir_uri);
  }
  if (!grouped.size) return [];

  const out: PriorDirectoryImport[] = [];
  for (const [sourceId, entry] of grouped) {
    let rows: MatchedSlugRow[];
    try {
      rows = await engine.executeRaw<MatchedSlugRow>(
        `WITH matched AS (
           SELECT slug FROM pages
            WHERE source_id = $1
              AND deleted_at IS NULL
              AND regexp_replace(source_uri, '[/\\\\][^/\\\\]+$', '') = ANY($2::text[])
         )
         SELECT (SELECT count(*)::int FROM matched) AS total, slug
           FROM matched
          ORDER BY slug
          LIMIT ${SAMPLE_LIMIT}`,
        [sourceId, entry.dirUris],
      );
    } catch (err) { // silent-read-ok: only missing-table stub engines fall open; real DB errors rethrow
      rethrowCapabilityRefusal(err);
      if (isMissingTableStubError(err)) continue;
      throw err;
    }
    if (!rows.length) continue;
    const total = Number(rows[0]!.total) || rows.length;
    const sharesWriteRoot = await sourceSharesWriteRoot(engine, sourceId, entry.localPath, dirPath);
    out.push({
      source_id: sourceId,
      source_ref: entry.firstDir,
      live_page_count: total,
      sample_slugs: rows.map(r => r.slug),
      ...(sharesWriteRoot ? { shares_write_root: true } : {}),
    });
  }
  return out.sort((a, b) => a.source_id.localeCompare(b.source_id));
}

/**
 * Post-sync overlap check for a synced non-default source: checks importer-owned
 * `pages.source_uri` matches under the source's `local_path`, plus a bounded
 * identical-hash fallback for legacy unsynced `default` pages imported without
 * `source_uri`. Best-effort advisory; never blocks sync.
 */
export async function findDuplicateSourceOverlap(
  engine: BrainEngine,
  targetSourceId: string,
): Promise<PriorDirectoryImport[]> {
  if (!targetSourceId || targetSourceId === 'default' || typeof engine.executeRaw !== 'function') return [];
  try {
    const [source] = await engine.executeRaw<{ local_path: string | null }>(
      `SELECT local_path FROM sources WHERE id = $1`,
      [targetSourceId],
    );
    const matches = source?.local_path
      ? await findPriorDirectoryImport(engine, source.local_path, targetSourceId)
      : [];
    const byId = new Map(matches.map(m => [m.source_id, m]));

    if (!byId.has('default')) {
      const shared = await engine.executeRaw<MatchedSlugRow>(
        `WITH shared AS (
           SELECT p1.slug
             FROM pages p1
             JOIN pages p2
               ON p2.slug = p1.slug
              AND p2.source_id = 'default'
              AND p2.deleted_at IS NULL
              AND p2.source_uri IS NULL
              AND p2.content_hash IS NOT NULL
              AND p2.content_hash = p1.content_hash
             JOIN sources sd
               ON sd.id = 'default'
              AND sd.archived IS NOT TRUE
              AND sd.last_sync_at IS NULL
              AND sd.last_commit IS NULL
            WHERE p1.source_id = $1
              AND p1.deleted_at IS NULL
         )
         SELECT (SELECT count(*)::int FROM shared) AS total, slug
           FROM shared
          ORDER BY slug
          LIMIT ${SAMPLE_LIMIT}`,
        [targetSourceId],
      );
      if (shared.length > 0) {
        const sharesWriteRoot = source?.local_path
          ? await sourceSharesWriteRoot(engine, 'default', null, source.local_path)
          : false;
        byId.set('default', {
          source_id: 'default',
          source_ref: source?.local_path ?? '',
          live_page_count: Number(shared[0]!.total) || shared.length,
          sample_slugs: shared.map(r => r.slug),
          ...(sharesWriteRoot ? { shares_write_root: true } : {}),
        });
      }
    }
    return [...byId.values()].sort((a, b) => a.source_id.localeCompare(b.source_id));
  } catch (err) { // silent-read-ok: post-sync overlap warning is best-effort advisory
    rethrowCapabilityRefusal(err);
    return [];
  }
}

function truncate(s: string, max: number): string {
  return s.length <= max ? s : s.slice(0, max - 1) + '…';
}

/**
 * Bound `duplicate_import` metadata stored in managed topology receipts so
 * `recordTopologyChange` never trips `request_too_large` on many sources or long paths.
 */
export function boundDuplicateImportReceipt(matches: PriorDirectoryImport[]): {
  entries: PriorDirectoryImport[];
  truncated_sources: number;
} {
  const entries = matches.slice(0, MAX_RECEIPT_SOURCES).map(m => ({
    source_id: m.source_id,
    source_ref: truncate(m.source_ref, MAX_RECEIPT_PATH_CHARS),
    live_page_count: m.live_page_count,
    sample_slugs: m.sample_slugs.slice(0, SAMPLE_LIMIT).map(s => truncate(s, MAX_RECEIPT_SLUG_CHARS)),
    ...(m.shares_write_root ? { shares_write_root: true } : {}),
  }));
  return { entries, truncated_sources: Math.max(0, matches.length - entries.length) };
}

function summarizeSamples(item: PriorDirectoryImport): string {
  const more = item.live_page_count > item.sample_slugs.length ? ', ...' : '';
  return item.sample_slugs.join(', ') + more;
}

export function duplicateImportErrorText(
  targetSourceId: string,
  dirPath: string,
  matches: PriorDirectoryImport[],
): string {
  const lead = matches[0]!;
  const detail = matches
    .map(m => `source "${m.source_id}" (${m.live_page_count} live page(s): ${summarizeSamples(m)})`)
    .join('; ');
  if (lead.shares_write_root) {
    return (
      `path "${dirPath}" was already imported into ${detail}, which already tracks this directory via sync.repo_path. ` +
      `Adding "${targetSourceId}" on the same directory creates duplicate copies on sync. ` +
      `Run 'gbrain sync' to keep syncing "${lead.source_id}", or rerun with '--force' to register "${targetSourceId}" alongside "${lead.source_id}" ` +
      `(do not run 'gbrain delete' on "${lead.source_id}" while sync.repo_path points here, because write-through would remove files on disk).`
    );
  }
  return (
    `path "${dirPath}" was already imported into ${detail}. ` +
    `Adding "${targetSourceId}" on the same directory creates duplicate copies on sync. ` +
    `Inspect "${lead.source_id}" with 'gbrain list --source ${lead.source_id}', or rerun with '--force' to register "${targetSourceId}" alongside "${lead.source_id}". ` +
    `Do not delete copies from "${lead.source_id}" until "${targetSourceId}" is synced and verified to hold the latest versions (and confirm "${lead.source_id}" has no write-through root on "${dirPath}").`
  );
}

export function duplicateImportRefusal(
  targetSourceId: string,
  dirPath: string,
  matches: PriorDirectoryImport[],
): OperationError {
  const lead = matches[0]!;
  const suggestion = lead.shares_write_root
    ? `Nothing was registered. Source '${lead.source_id}' already tracks '${dirPath}' via sync.repo_path (${lead.live_page_count} live page(s): ${summarizeSamples(lead)}). Run 'gbrain sync' instead of adding a duplicate source, or rerun 'gbrain sources add ${targetSourceId} --path ${dirPath} --force' to keep both sources intentionally. Do not run 'gbrain delete' while sync.repo_path points at '${dirPath}', because write-through would delete files on disk.`
    : `Nothing was registered. Inspect the ${lead.live_page_count} previously imported page(s) in '${lead.source_id}' (${summarizeSamples(lead)}) with 'gbrain list --source ${lead.source_id}', or rerun 'gbrain sources add ${targetSourceId} --path ${dirPath} --force' to register '${targetSourceId}' alongside '${lead.source_id}'. Sync and verify '${targetSourceId}' holds the latest copies before deleting stale database copies from '${lead.source_id}' (and confirm '${lead.source_id}' has no write-through root on '${dirPath}').`;
  return opError(
    'overlapping_path',
    duplicateImportErrorText(targetSourceId, dirPath, matches),
    suggestion,
    {
      fix: readFix(`Lists pages currently stored in source '${lead.source_id}'.`, {
        argv: ['gbrain', 'list', '--source', lead.source_id],
      }),
    },
  );
}

export function formatDuplicateImportWarning(
  targetSourceId: string,
  matches: PriorDirectoryImport[],
  prefix = '[gbrain]',
): string {
  const lines: string[] = [];
  for (const m of matches) {
    if (m.shares_write_root) {
      lines.push(
        `${prefix} Warning: ${m.live_page_count} page(s) from this directory already exist in source '${m.source_id}' (${summarizeSamples(m)}), which also points here via sync.repo_path. After syncing '${targetSourceId}', reads prefer '${targetSourceId}'; unset sync.repo_path (or set sync.write_through false) before removing any confirmed duplicate from '${m.source_id}' so files on disk are not deleted.`,
      );
    } else {
      const exampleSlug = m.sample_slugs[0] ?? 'people/example';
      lines.push(
        `${prefix} Warning: ${m.live_page_count} page(s) from this directory already exist in source '${m.source_id}' (${summarizeSamples(m)}). After syncing '${targetSourceId}', reads prefer '${targetSourceId}'; compare both sources ('gbrain list --source ${m.source_id}' and 'gbrain get ${exampleSlug} --source ${targetSourceId}') to confirm '${targetSourceId}' holds the latest copies before removing stale database copies from '${m.source_id}' (and confirm '${m.source_id}' has no write-through root on this directory).`,
      );
    }
  }
  return lines.join('\n');
}
