/**
 * `gbrain repair prune-noisy-mentions` (GST-5451): safely prune existing plain-text
 * auto-mention edges (`link_type = 'mentions' AND link_source = 'mentions'`) whose
 * target page title is now rejected by the updated `buildGazetteer` gate (common
 * English words, stopwords, punctuation/numeric noise, `DEFAULT_IGNORE_LIST`,
 * `mentions.ignore`, `mentions.exclude_slugs`, or below-min-length titles).
 *
 * Safety invariants:
 *   - Explicit-only and dry-run by default: previews candidate edge count, per-reason
 *     breakdown, and top noisy targets; mutates only with `--apply`.
 *   - Strictly targets derived plain-text auto-mentions ONLY:
 *     `link_type = 'mentions' AND link_source = 'mentions' AND (link_kind IS NULL OR link_kind = 'plain')`.
 *     Never touches explicit markdown links, wikilinks, manual `add_link`,
 *     `mcp-remote-mention`, `typed_ner`, non-`mentions` link types, git files, or pages.
 *   - Exact parity with `buildGazetteer`: calls `buildGazetteer(engine, { policy, dropped })`
 *     directly so user `mentions.allow` / `mentions.ignore` / `mentions.exclude_slugs`
 *     are honoured identically. Targets that still have a surviving gazetteer entry
 *     (e.g. a multi-word frontmatter alias) are left intact and reported as a residual
 *     so `gbrain extract --stale` can reconcile them per-page without losing valid alias links.
 *   - Scale-safe on multi-million-row Postgres brains: each item is one noisy target page
 *     (bounded memory), and `apply` deletes its matching edges in bounded short-transaction
 *     batches (`--batch-size`, default 10,000) via `idx_links_to` with zero sort and zero
 *     long-running table lock. Interruptible and idempotent on resume; works on PGLite,
 *     Postgres, repo-less, and git-backed brains alike.
 */

import type { BrainEngine } from '../engine.ts';
import { buildGazetteer, tokenizeTitle, type DroppedName } from '../by-mention.ts';
import { readMentionPolicy } from '../mentions/policy.ts';
import { beliefCoveredSources, unmanagedBeliefPoint } from '../belief/projection-point.ts';
import { rethrowCapabilityRefusal } from '../engine-capability-refusal.ts';
import { isMissingSchemaObject } from '../utils.ts';
import type { RepairHandler, RepairItem, RepairPlan, RepairPlanOptions, RepairScope } from './core.ts';

export const DEFAULT_PRUNE_BATCH_SIZE = 10_000;
export const MAX_PRUNE_BATCH_SIZE = 100_000;
const TARGET_PROBE_CHUNK = 500;
const TOP_TARGETS_LIMIT = 25;

/** Title drop reasons whose plain-text auto-mention edges are eligible for pruning. */
export const NOISY_TITLE_DROP_REASONS: ReadonlySet<DroppedName['reason']> = new Set([
  'common_word',
  'generic_token',
  'ignored',
  'excluded_slug',
  'below_min_length',
]);

export interface NoisyTargetCandidate {
  page_id: number;
  source_id: string;
  slug: string;
  title: string;
  reason: DroppedName['reason'];
  edge_count: number;
  single_token_title: boolean;
}

interface RunStats {
  deleted_edges: number;
  batches: number;
  pruned_targets: number;
  batch_size: number;
  target_ids: number[];
}

interface PruneTargetItem extends RepairItem {
  target: NoisyTargetCandidate;
  batchSize: number;
  stats: RunStats;
}

const STATS_SYM = Symbol('prune_noisy_mentions_stats');
type ScopeWithStats = RepairScope & { [STATS_SYM]?: RunStats };

export function normalizePruneBatchSize(raw: number | undefined): number {
  if (raw === undefined) return DEFAULT_PRUNE_BATCH_SIZE;
  if (!Number.isSafeInteger(raw) || raw < 1 || raw > MAX_PRUNE_BATCH_SIZE) {
    throw new Error(`batchSize must be an integer between 1 and ${MAX_PRUNE_BATCH_SIZE} (got ${raw})`);
  }
  return raw;
}

async function resolvePageIds(
  engine: Pick<BrainEngine, 'executeRaw'>,
  pairs: ReadonlyArray<{ source_id: string; slug: string }>,
): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  for (let i = 0; i < pairs.length; i += TARGET_PROBE_CHUNK) {
    const slice = pairs.slice(i, i + TARGET_PROBE_CHUNK);
    const rows = await engine.executeRaw<{ id: number; source_id: string; slug: string }>(
      `SELECT p.id, p.source_id, p.slug
         FROM pages p
         JOIN unnest($1::text[], $2::text[]) AS k(source_id, slug)
           ON p.source_id = k.source_id AND p.slug = k.slug
        WHERE p.deleted_at IS NULL`,
      [slice.map(p => p.source_id), slice.map(p => p.slug)],
    );
    for (const r of rows) out.set(`${r.source_id}\0${r.slug}`, Number(r.id));
  }
  return out;
}

async function countPlainMentionEdgesByTarget(
  engine: Pick<BrainEngine, 'executeRaw'>,
  pageIds: readonly number[],
): Promise<Map<number, number>> {
  const counts = new Map<number, number>();
  for (let i = 0; i < pageIds.length; i += TARGET_PROBE_CHUNK) {
    const slice = pageIds.slice(i, i + TARGET_PROBE_CHUNK);
    const rows = await engine.executeRaw<{ page_id: number; edge_count: string | number }>(
      `SELECT l.to_page_id AS page_id, COUNT(*)::bigint AS edge_count
         FROM links l
        WHERE l.to_page_id = ANY($1::int[])
          AND l.link_type = 'mentions'
          AND l.link_source = 'mentions'
          AND (l.link_kind IS NULL OR l.link_kind = 'plain')
        GROUP BY l.to_page_id`,
      [slice],
    );
    for (const r of rows) counts.set(Number(r.page_id), Number(r.edge_count));
  }
  return counts;
}

/**
 * Delete one bounded batch of plain auto-mention links targeting `targetPageId`.
 * Uses `idx_links_to` with a bounded LIMIT (no sort, short transaction).
 * Respects belief-ledger coverage when any origin source has active belief coverage.
 */
async function deleteOneMentionBatch(
  engine: BrainEngine,
  targetPageId: number,
  batchSize: number,
  hasBeliefCoverage: boolean,
): Promise<number> {
  if (!hasBeliefCoverage) {
    return engine.transaction(async tx => {
      const deleted = await tx.executeRaw<{ id: number }>(
        `WITH batch AS (
           SELECT l.id
             FROM links l
            WHERE l.to_page_id = $1
              AND l.link_type = 'mentions'
              AND l.link_source = 'mentions'
              AND (l.link_kind IS NULL OR l.link_kind = 'plain')
            LIMIT $2
         )
         DELETE FROM links l
         USING batch b
         WHERE l.id = b.id
         RETURNING l.id`,
        [targetPageId, batchSize],
      );
      return deleted.length;
    });
  }

  const beliefs: Array<ReturnType<typeof unmanagedBeliefPoint>> = [];
  const count = await engine.transaction(async tx => {
    const rows = await tx.executeRaw<{ id: number; from_source_id: string; from_slug: string }>(
      `SELECT l.id, f.source_id AS from_source_id, f.slug AS from_slug
         FROM links l
         JOIN pages f ON f.id = l.from_page_id
        WHERE l.to_page_id = $1
          AND l.link_type = 'mentions'
          AND l.link_source = 'mentions'
          AND (l.link_kind IS NULL OR l.link_kind = 'plain')
        LIMIT $2`,
      [targetPageId, batchSize],
    );
    if (!rows.length) return 0;
    const ids = rows.map(r => Number(r.id));
    const covered = await beliefCoveredSources(tx, rows.map(r => r.from_source_id));
    const bySource = new Map<string, string[]>();
    for (const r of rows) {
      if (!covered.has(r.from_source_id)) continue;
      const list = bySource.get(r.from_source_id) ?? [];
      list.push(r.from_slug);
      bySource.set(r.from_source_id, list);
    }
    const execDelete = async () => {
      const deleted = await tx.executeRaw<{ id: number }>(
        `DELETE FROM links
          WHERE id = ANY($1::int[])
            AND to_page_id = $2
            AND link_type = 'mentions'
            AND link_source = 'mentions'
            AND (link_kind IS NULL OR link_kind = 'plain')
          RETURNING id`,
        [ids, targetPageId],
      );
      return deleted.length;
    };
    const sources = [...bySource.keys()].sort();
    const runNested = (idx: number): Promise<number> => {
      if (idx >= sources.length) return execDelete();
      const src = sources[idx]!;
      const point = unmanagedBeliefPoint(src, bySource.get(src)!, 'prune_noisy_mentions');
      beliefs.push(point);
      return point.run(tx, () => runNested(idx + 1));
    };
    return runNested(0);
  });
  for (const point of beliefs) await point.commit(engine);
  return count;
}

/**
 * Remove stale saved gazetteer entries for a pruned single-token target so the
 * next `gbrain extract --stale` does not scan the whole corpus for a 1-token word
 * that could never mask a longer phrase under maximal-munch.
 */
async function clearStaleGazetteerEntries(engine: BrainEngine, sourceId: string, targetSlug: string): Promise<void> {
  try {
    await engine.transaction(async tx => {
      await tx.executeRaw('SELECT pg_advisory_xact_lock(hashtext($1)::bigint)', [`gbrain:mention-entries:${sourceId}`]);
      await tx.executeRaw(
        'DELETE FROM mention_gazetteer_entries WHERE source_id = $1 AND target_slug = $2',
        [sourceId, targetSlug],
      );
    });
  } catch (err) {
    rethrowCapabilityRefusal(err);
    if (!isMissingSchemaObject(err, 'table', 'mention_gazetteer_entries')) throw err;
  }
}

async function anyBeliefCoveredSource(engine: BrainEngine): Promise<boolean> {
  if (typeof engine.readLedgerSource !== 'function') return false;
  try {
    const sources = await engine.executeRaw<{ id: string }>('SELECT id FROM sources');
    if (!sources.length) return false;
    return (await beliefCoveredSources(engine, sources.map(s => s.id))).size > 0;
  } catch (err) { // silent-read-ok: older schemas without sources or belief tables have no belief-covered sources
    rethrowCapabilityRefusal(err);
    if (isMissingSchemaObject(err, 'table', ['sources', 'ledger_sources'])) return false;
    throw err;
  }
}

export const pruneNoisyMentionsRepair: RepairHandler = {
  kind: 'prune-noisy-mentions',
  publication: 'projection',
  embeds: false,

  async plan(engine: BrainEngine, scope: RepairScope, _after, opts?: RepairPlanOptions): Promise<RepairPlan> {
    const batchSize = normalizePruneBatchSize(opts?.batchSize);
    const policy = await readMentionPolicy(engine);
    const dropped: DroppedName[] = [];
    const gazetteer = await buildGazetteer(engine, { policy, dropped });

    const survivingTargets = new Set<string>();
    for (const bucket of gazetteer.values()) {
      for (const entry of bucket) survivingTargets.add(`${entry.source_id}\0${entry.slug}`);
    }

    const scopeSet = new Set(scope.source_ids);
    const candidateDrops = new Map<string, DroppedName>();
    const survivingAliasDrops = new Map<string, DroppedName>();

    for (const d of dropped) {
      if (d.origin !== 'title' || !scopeSet.has(d.source_id) || !NOISY_TITLE_DROP_REASONS.has(d.reason)) continue;
      const key = `${d.source_id}\0${d.slug}`;
      if (survivingTargets.has(key)) {
        if (!survivingAliasDrops.has(key)) survivingAliasDrops.set(key, d);
      } else if (!candidateDrops.has(key)) {
        candidateDrops.set(key, d);
      }
    }

    const allPairs = [...candidateDrops.values(), ...survivingAliasDrops.values()].map(d => ({
      source_id: d.source_id,
      slug: d.slug,
    }));
    const pageIdsByKey = allPairs.length ? await resolvePageIds(engine, allPairs) : new Map<string, number>();

    const candidatePageIds: number[] = [];
    const survivingAliasPageIds: number[] = [];
    for (const [key] of candidateDrops) {
      const id = pageIdsByKey.get(key);
      if (id !== undefined) candidatePageIds.push(id);
    }
    for (const [key] of survivingAliasDrops) {
      const id = pageIdsByKey.get(key);
      if (id !== undefined) survivingAliasPageIds.push(id);
    }

    const [candidateCounts, survivingAliasCounts] = await Promise.all([
      candidatePageIds.length ? countPlainMentionEdgesByTarget(engine, candidatePageIds) : Promise.resolve(new Map<number, number>()),
      survivingAliasPageIds.length ? countPlainMentionEdgesByTarget(engine, survivingAliasPageIds) : Promise.resolve(new Map<number, number>()),
    ]);

    const targets: NoisyTargetCandidate[] = [];
    for (const [key, drop] of candidateDrops) {
      const pageId = pageIdsByKey.get(key);
      if (pageId === undefined) continue;
      const edgeCount = candidateCounts.get(pageId) ?? 0;
      if (edgeCount <= 0) continue;
      targets.push({
        page_id: pageId,
        source_id: drop.source_id,
        slug: drop.slug,
        title: drop.name,
        reason: drop.reason,
        edge_count: edgeCount,
        single_token_title: tokenizeTitle(drop.name).length <= 1,
      });
    }

    // Deterministic monotonic cursor order by page_id. Completed targets have
    // edge_count = 0 and naturally leave the plan; interrupted targets retain
    // edge_count > 0 and resume cleanly on rerun.
    targets.sort((a, b) => a.page_id - b.page_id);

    const stats: RunStats = {
      deleted_edges: 0,
      batches: 0,
      pruned_targets: 0,
      batch_size: batchSize,
      target_ids: targets.map(t => t.page_id),
    };
    Object.defineProperty(scope, STATS_SYM, { value: stats, configurable: true, writable: true });

    const items: PruneTargetItem[] = targets.map(target => ({
      cursor: { phase: 0, id: target.page_id },
      source_id: target.source_id,
      slug: target.slug,
      chars: 0,
      action: `prune_${target.edge_count}_noisy_mention_edge(s)`,
      change: { from: String(target.edge_count), to: '0' },
      target,
      batchSize,
      stats,
    }));

    const byReason: Record<string, number> = {};
    let candidateEdges = 0;
    for (const t of targets) {
      candidateEdges += t.edge_count;
      byReason[t.reason] = (byReason[t.reason] ?? 0) + t.edge_count;
    }

    const topTargets = [...targets]
      .sort((a, b) => (b.edge_count - a.edge_count) || a.source_id.localeCompare(b.source_id) || a.slug.localeCompare(b.slug))
      .slice(0, TOP_TARGETS_LIMIT)
      .map(t => ({
        source_id: t.source_id,
        slug: t.slug,
        title: t.title,
        reason: t.reason,
        edge_count: t.edge_count,
      }));

    let targetsWithSurvivingAliases = 0;
    for (const id of survivingAliasPageIds) {
      if ((survivingAliasCounts.get(id) ?? 0) > 0) targetsWithSurvivingAliases++;
    }
    const residuals: Record<string, number> = targetsWithSurvivingAliases > 0
      ? { targets_with_surviving_aliases: targetsWithSurvivingAliases }
      : {};

    return {
      items,
      residuals,
      details: {
        candidate_edges: candidateEdges,
        candidate_targets: targets.length,
        batch_size: batchSize,
        by_reason: byReason,
        top_targets: topTargets,
      },
    };
  },

  async apply(ctx, item, opts) {
    const { target, batchSize, stats } = item as PruneTargetItem;
    const hasBeliefs = await anyBeliefCoveredSource(ctx.engine);

    let deletedEdges = 0;
    let batches = 0;
    let interrupted = false;

    for (;;) {
      if (opts?.stop?.aborted) {
        interrupted = true;
        break;
      }
      const deleted = await deleteOneMentionBatch(ctx.engine, target.page_id, batchSize, hasBeliefs);
      if (deleted === 0) break;
      deletedEdges += deleted;
      batches++;
      if (deleted < batchSize) break;
    }

    stats.deleted_edges += deletedEdges;
    stats.batches += batches;

    if (interrupted) {
      return {
        applied: deletedEdges > 0,
        outcome: 'partial',
        detail: { deleted_edges: deletedEdges, batches, title: target.title, reason: target.reason },
        stop: {
          reason: 'interrupted',
          message: `Stopped mid-target on ${target.source_id}:${target.slug} after deleting ${deletedEdges} edge(s) in ${batches} batch(es). Rerun with --apply to resume cleanly.`,
        },
      };
    }

    if (target.single_token_title) {
      await clearStaleGazetteerEntries(ctx.engine, target.source_id, target.slug);
    }

    if (deletedEdges > 0) {
      stats.pruned_targets++;
      return {
        applied: true,
        outcome: 'pruned',
        detail: { deleted_edges: deletedEdges, batches, title: target.title, reason: target.reason },
      };
    }
    return {
      applied: false,
      outcome: 'already_clean',
      detail: { deleted_edges: 0, batches: 0, title: target.title, reason: target.reason },
    };
  },

  async report(ctx, scope, result, opts) {
    if (!opts.apply) return {};
    const scoped = scope as ScopeWithStats;
    const stats = scoped[STATS_SYM];
    delete scoped[STATS_SYM];
    const remainingMap = stats && stats.target_ids.length
      ? await countPlainMentionEdgesByTarget(ctx.engine, stats.target_ids)
      : new Map<number, number>();
    let remainingEdges = 0;
    for (const count of remainingMap.values()) remainingEdges += count;
    return {
      details: {
        deleted_edges: stats?.deleted_edges ?? 0,
        batches: stats?.batches ?? 0,
        batch_size: stats?.batch_size ?? normalizePruneBatchSize(opts.batchSize),
        pruned_targets: stats?.pruned_targets ?? result.applied,
        remaining_edges: remainingEdges,
      },
    };
  },

  render(details) {
    const lines: string[] = [];
    if (typeof details.candidate_edges === 'number') {
      lines.push(`  candidate_edges: ${details.candidate_edges} across ${details.candidate_targets ?? 0} noisy target page(s) (batch_size=${details.batch_size ?? DEFAULT_PRUNE_BATCH_SIZE})`);
      const byReason = details.by_reason as Record<string, number> | undefined;
      if (byReason && Object.keys(byReason).length > 0) {
        lines.push(`  by_reason: ${Object.entries(byReason).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${k}=${v}`).join(', ')}`);
      }
      const top = details.top_targets as Array<{ source_id: string; slug: string; title: string; reason: string; edge_count: number }> | undefined;
      if (top && top.length > 0) {
        lines.push('  top noisy targets:');
        for (const t of top) {
          lines.push(`    ${t.source_id}:${t.slug} ("${t.title}", ${t.reason}): ${t.edge_count} edge(s)`);
        }
      }
    } else if (typeof details.deleted_edges === 'number') {
      lines.push(`  pruned: ${details.deleted_edges} plain auto-mention edge(s) across ${details.pruned_targets ?? 0} target(s) in ${details.batches ?? 0} batch(es) (batch_size=${details.batch_size ?? DEFAULT_PRUNE_BATCH_SIZE}; remaining=${details.remaining_edges ?? 0})`);
    }
    return lines;
  },
};
