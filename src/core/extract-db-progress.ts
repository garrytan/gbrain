/**
 * Cross-rerun links-walk progress for `gbrain extract all --source db` (#10477).
 * Uses only engine.getConfig/setConfig/unsetConfig so it works identically on PGLite,
 * Postgres, and Rust without any schema migration or raw SQL.
 */
import type { BrainEngine } from './engine.ts';
import { LINK_EXTRACTOR_VERSION_TS } from './link-extraction.ts';

export const EXTRACT_DB_LINKS_PROGRESS_KEY = 'extract.all_db.links_progress';
const MAX_RETRY_KEYS = 2_000;

export interface ExtractDbLinksCheckpoint {
  scope: string;
  readAt: string;
  cursor: { source_id: string; slug: string };
  retry: Array<{ source_id: string; slug: string }>;
}

export function extractDbLinksScope(opts: {
  sourceIdFilter?: string;
  typeFilter?: string;
  since?: string;
  includeFrontmatter: boolean;
  globalBasename: boolean;
  crossSource: boolean;
  linkDefaultSourceId: string;
  generation: string | null;
}): string {
  return JSON.stringify([
    opts.sourceIdFilter ?? null,
    opts.typeFilter ?? null,
    opts.since ?? null,
    opts.includeFrontmatter,
    opts.globalBasename,
    opts.crossSource,
    opts.linkDefaultSourceId,
    opts.generation ?? null,
    LINK_EXTRACTOR_VERSION_TS,
  ]);
}

export async function loadExtractDbLinksCheckpoint(
  engine: Pick<BrainEngine, 'getConfig'>,
  scope: string,
): Promise<ExtractDbLinksCheckpoint | null> {
  const raw = await engine.getConfig(EXTRACT_DB_LINKS_PROGRESS_KEY);
  if (!raw) return null;
  let parsed: Partial<ExtractDbLinksCheckpoint>;
  try {
    parsed = JSON.parse(raw) as Partial<ExtractDbLinksCheckpoint>;
  } catch {
    return null;
  }
  if (
    parsed.scope !== scope
    || typeof parsed.readAt !== 'string'
    || !Number.isFinite(Date.parse(parsed.readAt))
    || !parsed.cursor
    || typeof parsed.cursor.source_id !== 'string'
    || typeof parsed.cursor.slug !== 'string'
    || !Array.isArray(parsed.retry)
  ) return null;
  return {
    scope: parsed.scope,
    readAt: parsed.readAt,
    cursor: { source_id: parsed.cursor.source_id, slug: parsed.cursor.slug },
    retry: parsed.retry.filter(
      (r): r is { source_id: string; slug: string } =>
        !!r && typeof r.source_id === 'string' && typeof r.slug === 'string',
    ),
  };
}

export async function saveExtractDbLinksCheckpoint(
  engine: Pick<BrainEngine, 'setConfig'>,
  checkpoint: ExtractDbLinksCheckpoint,
): Promise<void> {
  if (checkpoint.retry.length > MAX_RETRY_KEYS) return;
  await engine.setConfig(EXTRACT_DB_LINKS_PROGRESS_KEY, JSON.stringify(checkpoint)).catch(() => undefined);
}

export async function clearExtractDbLinksCheckpoint(engine: Pick<BrainEngine, 'unsetConfig'>): Promise<void> {
  await engine.unsetConfig(EXTRACT_DB_LINKS_PROGRESS_KEY).catch(() => undefined);
}

/** Deterministic JS code-unit order shared by the walk and cursor comparison regardless of DB collation. */
export function compareWalkRef(
  a: { source_id: string; slug: string },
  b: { source_id: string; slug: string },
): number {
  if (a.source_id !== b.source_id) return a.source_id < b.source_id ? -1 : 1;
  if (a.slug !== b.slug) return a.slug < b.slug ? -1 : 1;
  return 0;
}

export function seedPendingRetry(
  checkpoint: ExtractDbLinksCheckpoint | null,
): Map<string, { source_id: string; slug: string }> {
  const map = new Map<string, { source_id: string; slug: string }>();
  for (const r of checkpoint?.retry ?? []) map.set(`${r.source_id}\0${r.slug}`, r);
  return map;
}

/** True when `ref` was cleanly completed in an earlier interrupted run and has not been modified since. */
export function isRefCoveredByCheckpoint(
  ref: { source_id: string; slug: string; updated_at: Date },
  checkpoint: ExtractDbLinksCheckpoint,
  retryKeys: ReadonlySet<string>,
): boolean {
  if (compareWalkRef(ref, checkpoint.cursor) > 0) return false;
  if (retryKeys.has(`${ref.source_id}\0${ref.slug}`)) return false;
  return ref.updated_at.getTime() < Date.parse(checkpoint.readAt);
}

export function filterResumedWalkRefs<T extends { source_id: string; slug: string; updated_at: Date }>(
  refs: readonly T[],
  checkpoint: ExtractDbLinksCheckpoint | null,
  resumedLinks?: Map<string, string>,
): T[] {
  const ordered = [...refs].sort(compareWalkRef);
  if (!checkpoint) return ordered;
  const retryKeys = new Set(checkpoint.retry.map(r => `${r.source_id}\0${r.slug}`));
  const pending: T[] = [];
  for (const ref of ordered) {
    if (isRefCoveredByCheckpoint(ref, checkpoint, retryKeys)) {
      resumedLinks?.set(`${ref.source_id}\0${ref.slug}`, checkpoint.readAt);
    } else {
      pending.push(ref);
    }
  }
  return pending;
}
