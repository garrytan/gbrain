/**
 * Cross-rerun links-walk progress for `gbrain extract all --source db` (#10477).
 * Uses only engine.getConfig/setConfig/unsetConfig so it works identically on PGLite,
 * Postgres, and Rust without any schema migration or raw SQL.
 */
import type { BrainEngine } from './engine.ts';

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

/** True when `ref` was cleanly completed in an earlier interrupted run and has not been modified since. */
export function isRefCoveredByCheckpoint(
  ref: { source_id: string; slug: string; updated_at: Date },
  checkpoint: ExtractDbLinksCheckpoint,
  retryKeys: ReadonlySet<string>,
): boolean {
  const { source_id: curSrc, slug: curSlug } = checkpoint.cursor;
  if (ref.source_id > curSrc || (ref.source_id === curSrc && ref.slug > curSlug)) return false;
  if (retryKeys.has(`${ref.source_id}\0${ref.slug}`)) return false;
  return ref.updated_at.getTime() <= Date.parse(checkpoint.readAt);
}

export function filterResumedWalkRefs<T extends { source_id: string; slug: string; updated_at: Date }>(
  refs: readonly T[],
  checkpoint: ExtractDbLinksCheckpoint | null,
  resumedLinks?: Map<string, string>,
): T[] {
  if (!checkpoint) return [...refs];
  const retryKeys = new Set(checkpoint.retry.map(r => `${r.source_id}\0${r.slug}`));
  const pending: T[] = [];
  for (const ref of refs) {
    if (isRefCoveredByCheckpoint(ref, checkpoint, retryKeys)) {
      resumedLinks?.set(`${ref.source_id}\0${ref.slug}`, checkpoint.readAt);
    } else {
      pending.push(ref);
    }
  }
  return pending;
}
