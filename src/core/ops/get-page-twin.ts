/**
 * GST-4957: When an unqualified federated `get_page` lands on an unsynced
 * copy (for example, a page imported into `default` before adding a synced
 * source on the same folder), prefer a fresher actively synced twin within
 * the caller's visible source scope.
 *
 * Preserves:
 * - Explicit `--source` pins (never switches when caller named a source).
 * - Newer edits made directly to the unsynced copy (`updated_at` wins).
 * - Remote visibility and trust rules (`excludePrivate` + `pageTrustForRead`
 *   are verified before switching, preventing existence oracles and false 404s).
 */
import type { PageSnapshot } from '../page-state/types.ts';
import type { OperationContext } from './contract.ts';
import { ALL_SOURCES } from '../source-resolver.ts';
import { isPrivatePageForCaller, privatePagesFilterForCaller } from '../search/private-visibility.ts';
import { pageTrustForRead } from './get-page-projection.ts';
import { hasImportedDirectoryProvenance } from '../duplicate-import-check.ts';
import { rethrowCapabilityRefusal } from '../engine-capability-refusal.ts';

interface TwinCandidateRow {
  source_id: string;
  updated_at: Date | string | null;
  local_path: string | null;
  last_sync_at: Date | string | null;
  last_commit: string | null;
}

const toMs = (value: Date | string | null | undefined): number => {
  if (!value) return 0;
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.getTime() : 0;
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) ? parsed : 0;
};

const isSynced = (row: TwinCandidateRow): boolean => row.last_sync_at != null || row.last_commit != null;

export async function resolvePreferredPageSnapshot(
  ctx: OperationContext,
  slug: string,
  opts: {
    snapshot: PageSnapshot | null;
    sourceIdParam: string | undefined;
    sourceOpts: { sourceId?: string; sourceIds?: string[] };
    includeDeleted: boolean;
    excludePrivate: boolean;
    minTrust: unknown;
  },
): Promise<PageSnapshot | null> {
  const { snapshot, sourceIdParam, sourceOpts, includeDeleted, excludePrivate, minTrust } = opts;
  if (!snapshot?.page) return snapshot;
  if (snapshot.page.slug !== slug) return snapshot;
  if (sourceIdParam !== undefined && sourceIdParam !== ALL_SOURCES) return snapshot;
  if (sourceOpts.sourceId !== undefined) return snapshot;
  if (sourceOpts.sourceIds !== undefined && sourceOpts.sourceIds.length < 2) return snapshot;
  if (excludePrivate && isPrivatePageForCaller(snapshot.page)) return snapshot;

  let candidates: TwinCandidateRow[];
  try {
    const privClause = excludePrivate ? ` AND ${privatePagesFilterForCaller('p')}` : '';
    const scopeClause = sourceOpts.sourceIds ? ' AND p.source_id = ANY($2::text[])' : '';
    const params: unknown[] = sourceOpts.sourceIds ? [slug, sourceOpts.sourceIds] : [slug];
    candidates = await ctx.engine.executeRaw<TwinCandidateRow>(
      `SELECT p.source_id, p.updated_at, s.local_path, s.last_sync_at, s.last_commit
         FROM pages p
         JOIN sources s ON s.id = p.source_id AND s.archived IS NOT TRUE
        WHERE p.slug = $1${scopeClause}
          AND p.deleted_at IS NULL${privClause}`,
      params,
    );
  } catch (err) { // silent-read-ok: stub engines without sources table keep primary snapshot
    rethrowCapabilityRefusal(err);
    return snapshot;
  }
  if (candidates.length < 2) return snapshot;

  const currentSource = snapshot.page.source_id ?? 'default';
  const current = candidates.find(c => c.source_id === currentSource);
  if (!current || isSynced(current)) return snapshot;

  const currentMs = toMs(current.updated_at);
  const syncedCandidates = candidates.filter(c => c.source_id !== currentSource && isSynced(c));
  if (!syncedCandidates.length) return snapshot;

  const qualifying: TwinCandidateRow[] = [];
  for (const cand of syncedCandidates) {
    if (toMs(cand.updated_at) < currentMs) continue;
    if (currentSource === 'default' || await hasImportedDirectoryProvenance(ctx.engine, currentSource, cand.local_path)) {
      qualifying.push(cand);
    }
  }
  if (!qualifying.length) return snapshot;

  const scopeRank = new Map((sourceOpts.sourceIds ?? []).map((id, idx) => [id, idx]));
  qualifying.sort((a, b) => {
    const dt = toMs(b.updated_at) - toMs(a.updated_at);
    if (dt !== 0) return dt;
    const ra = scopeRank.get(a.source_id) ?? Number.MAX_SAFE_INTEGER;
    const rb = scopeRank.get(b.source_id) ?? Number.MAX_SAFE_INTEGER;
    if (ra !== rb) return ra - rb;
    return a.source_id.localeCompare(b.source_id);
  });

  for (const cand of qualifying) {
    try {
      const next = await ctx.engine.readPageSnapshot(slug, {
        includeDeleted,
        excludePrivate,
        sourceId: cand.source_id,
        resolveAlias: false,
      });
      if (!next?.page) continue;
      if (excludePrivate && isPrivatePageForCaller(next.page)) continue;
      const readable = await pageTrustForRead(ctx, next.page, minTrust);
      if (!readable) continue;
      return next;
    } catch (err) { // silent-read-ok: unreadable twin candidate falls back to next candidate or primary snapshot
      rethrowCapabilityRefusal(err);
      continue;
    }
  }
  return snapshot;
}
