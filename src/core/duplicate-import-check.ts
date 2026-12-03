/**
 * GST-4957: Detect when a directory being registered as a new source (or synced)
 * was already imported into another live source via `gbrain import <dir>`, or
 * overlaps an unsynced `default` source holding live copies of the same slugs.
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
}

const SAMPLE_LIMIT = 5;

function toSlash(p: string): string {
  const s = p.replace(/\\/g, '/');
  return s.length > 1 ? s.replace(/\/+$/, '') : s;
}

function canonicalForms(p: string): [string, string] {
  return [toSlash(resolve(p)), toSlash(realpathOrResolve(p))];
}

function pairOverlaps(a: string, b: string): boolean {
  if (a === b) return true;
  if (b !== '/' && a.startsWith(b + '/')) return true;
  if (a !== '/' && b.startsWith(a + '/')) return true;
  return false;
}

export function pathsOverlap(a: string, b: string): boolean {
  if (!a || !b) return false;
  const [aRes, aReal] = canonicalForms(a);
  const [bRes, bReal] = canonicalForms(b);
  return pairOverlaps(aRes, bRes) || pairOverlaps(aReal, bReal) || pairOverlaps(aRes, bReal) || pairOverlaps(aReal, bRes);
}

interface DirectoryIngestRow {
  source_id: string;
  source_ref: string;
  pages_updated: string[] | null;
}

/**
 * Find other live (non-archived) sources that previously imported `dirPath`
 * (exact match, symlink, parent, or subdirectory) via `gbrain import` and still
 * hold at least one live (`deleted_at IS NULL`) page from those imports.
 * Fail-open on stub engines that lack `ingest_log`.
 */
export async function findPriorDirectoryImport(
  engine: BrainEngine,
  dirPath: string,
  targetSourceId: string,
): Promise<PriorDirectoryImport[]> {
  if (!dirPath) return [];
  let rows: DirectoryIngestRow[];
  try {
    rows = await engine.executeRaw<DirectoryIngestRow>(
      `SELECT il.source_id, il.source_ref, il.pages_updated
         FROM ingest_log il
         JOIN sources s ON s.id = il.source_id AND s.archived IS NOT TRUE
        WHERE il.source_type = 'directory'
          AND il.source_id <> $1
          AND il.source_ref IS NOT NULL
        ORDER BY il.created_at DESC`,
      [targetSourceId],
    );
  } catch (err) { // silent-read-ok: stub engines without ingest_log report no prior directory imports
    rethrowCapabilityRefusal(err);
    return [];
  }
  if (!rows.length) return [];

  const grouped = new Map<string, { sourceRef: string; slugs: Set<string> }>();
  for (const row of rows) {
    if (!row.source_ref || !isAbsolute(row.source_ref)) continue;
    if (!pathsOverlap(dirPath, row.source_ref)) continue;
    let entry = grouped.get(row.source_id);
    if (!entry) {
      entry = { sourceRef: row.source_ref, slugs: new Set() };
      grouped.set(row.source_id, entry);
    }
    if (Array.isArray(row.pages_updated)) {
      for (const slug of row.pages_updated) {
        if (typeof slug === 'string' && slug.length > 0) entry.slugs.add(slug);
      }
    }
  }
  if (!grouped.size) return [];

  const out: PriorDirectoryImport[] = [];
  for (const [sourceId, entry] of grouped) {
    const slugs = [...entry.slugs];
    if (!slugs.length) continue;
    let liveRows: Array<{ slug: string }>;
    try {
      liveRows = await engine.executeRaw<{ slug: string }>(
        `SELECT slug FROM pages
          WHERE source_id = $1
            AND slug = ANY($2::text[])
            AND deleted_at IS NULL
          ORDER BY slug`,
        [sourceId, slugs],
      );
    } catch (err) { // silent-read-ok: stub engines without pages table skip live-slug probe
      rethrowCapabilityRefusal(err);
      continue;
    }
    if (!liveRows.length) continue;
    out.push({
      source_id: sourceId,
      source_ref: entry.sourceRef,
      live_page_count: liveRows.length,
      sample_slugs: liveRows.slice(0, SAMPLE_LIMIT).map(r => r.slug),
    });
  }
  return out.sort((a, b) => a.source_id.localeCompare(b.source_id));
}

/**
 * Post-sync overlap check for a synced source: checks both `ingest_log`
 * directory provenance and any live slug overlap against an unsynced `default`
 * source (catches pre-upgrade brains where `ingest_log` predates the import).
 */
export async function findDuplicateSourceOverlap(
  engine: BrainEngine,
  sourceId: string,
): Promise<PriorDirectoryImport[]> {
  if (!sourceId || sourceId === 'default') return [];
  try {
    const [source] = await engine.executeRaw<{ local_path: string | null }>(
      `SELECT local_path FROM sources WHERE id = $1 AND archived IS NOT TRUE`,
      [sourceId],
    );
    const byId = new Map<string, PriorDirectoryImport>();
    if (source?.local_path) {
      for (const item of await findPriorDirectoryImport(engine, source.local_path, sourceId)) {
        byId.set(item.source_id, item);
      }
    }
    if (!byId.has('default')) {
      const shared = await engine.executeRaw<{ slug: string }>(
        `SELECT p1.slug
           FROM pages p1
           JOIN pages p2 ON p2.slug = p1.slug AND p2.source_id = 'default' AND p2.deleted_at IS NULL
           JOIN sources s2 ON s2.id = 'default' AND s2.archived IS NOT TRUE
            AND s2.last_sync_at IS NULL AND s2.last_commit IS NULL
          WHERE p1.source_id = $1 AND p1.deleted_at IS NULL
          ORDER BY p1.slug`,
        [sourceId],
      );
      if (shared.length > 0) {
        byId.set('default', {
          source_id: 'default',
          source_ref: source?.local_path ?? '',
          live_page_count: shared.length,
          sample_slugs: shared.slice(0, SAMPLE_LIMIT).map(r => r.slug),
        });
      }
    }
    return [...byId.values()].sort((a, b) => a.source_id.localeCompare(b.source_id));
  } catch (err) { // silent-read-ok: post-sync overlap warning is best-effort advisory
    rethrowCapabilityRefusal(err);
    return [];
  }
}

/**
 * Check whether `unsyncedSourceId` has a recorded `directory` ingest overlapping
 * `syncedLocalPath`. Used by read/search twin resolution to pair heavily edited
 * synced pages with their stale imported originals.
 */
export async function hasImportedDirectoryProvenance(
  engine: BrainEngine,
  unsyncedSourceId: string,
  syncedLocalPath: string | null | undefined,
): Promise<boolean> {
  if (!unsyncedSourceId || !syncedLocalPath) return false;
  try {
    const rows = await engine.executeRaw<{ source_ref: string | null }>(
      `SELECT DISTINCT source_ref FROM ingest_log
        WHERE source_type = 'directory'
          AND source_id = $1
          AND source_ref IS NOT NULL`,
      [unsyncedSourceId],
    );
    return rows.some(r => !!r.source_ref && isAbsolute(r.source_ref) && pathsOverlap(syncedLocalPath, r.source_ref));
  } catch (err) { // silent-read-ok: stub engines without ingest_log fall back to body-overlap twin check
    rethrowCapabilityRefusal(err);
    return false;
  }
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
  const exampleSlug = lead.sample_slugs[0] ?? 'people/example';
  const detail = matches
    .map(m => `source "${m.source_id}" (${m.live_page_count} live page(s): ${summarizeSamples(m)})`)
    .join('; ');
  return (
    `path "${dirPath}" was already imported into ${detail}. ` +
    `Adding "${targetSourceId}" on the same directory creates duplicate copies on sync. ` +
    `Delete the earlier copies first (e.g. 'gbrain delete ${exampleSlug} --source ${lead.source_id}'), ` +
    `or rerun with '--force' to register "${targetSourceId}" alongside "${lead.source_id}".`
  );
}

export function duplicateImportRefusal(
  targetSourceId: string,
  dirPath: string,
  matches: PriorDirectoryImport[],
): OperationError {
  const lead = matches[0]!;
  const exampleSlug = lead.sample_slugs[0] ?? 'people/example';
  return opError(
    'overlapping_path',
    duplicateImportErrorText(targetSourceId, dirPath, matches),
    `Nothing was registered. Either delete the ${lead.live_page_count} previously imported page(s) from '${lead.source_id}' (${summarizeSamples(lead)}), for example 'gbrain delete ${exampleSlug} --source ${lead.source_id}', and rerun 'gbrain sources add ${targetSourceId} --path ${dirPath}', or rerun with '--force' to keep both sources intentionally.`,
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
    const exampleSlug = m.sample_slugs[0] ?? 'people/example';
    lines.push(
      `${prefix} Warning: ${m.live_page_count} page(s) from this directory already exist in source '${m.source_id}' (${summarizeSamples(m)}). Reads prefer '${targetSourceId}'; remove stale copies with: gbrain delete ${exampleSlug} --source ${m.source_id}`,
    );
  }
  return lines.join('\n');
}
