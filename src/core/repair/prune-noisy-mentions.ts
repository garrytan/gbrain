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
 *   - Strictly targets derived plain-text auto-mentions originating from active sources
 *     in scope ONLY:
 *     `link_type = 'mentions' AND link_source = 'mentions' AND (link_kind IS NULL OR link_kind = 'plain') AND f.source_id = ANY($scopeSources)`.
 *     Never touches explicit markdown links, wikilinks, manual `add_link`,
 *     `mcp-remote-mention`, `typed_ner`, non-`mentions` link types, archived or
 *     out-of-scope sources, git files, or pages.
 *   - Exact parity with `buildGazetteer(..., { strict: true })` inside one
 *     `REPEATABLE READ READ ONLY` snapshot transaction: a failed pack or
 *     `page_aliases` read aborts rather than authorizing deletion, and target
 *     slug/title/handle/alias validation snapshots match classification atomically.
 *   - In-transaction TOCTOU & concurrency hardening: each batch transaction
 *     acquires `tx.lockPageKeys` across the target page (and any belief-covered
 *     origin pages in canonical sorted order) — sharing the same conflicting
 *     page-write guard as `putPage`, `setPageAliases`, `writeDerivedAliases`, and
 *     `refreshDerivedAliases` — before re-checking policy, slug, title,
 *     frontmatter handles, and aliases inside `tx`; locks selected active origin
 *     `sources` rows `FOR SHARE` before checking `beliefCoveredSources` (probing
 *     `belief_events` via `to_regclass` so Postgres transactions never enter
 *     `25P02`); binds the `DELETE` to exact selected `(l.id, l.from_page_id,
 *     f.source_id, f.slug)` tuples plus `to_page_id`, provenance, and an in-DELETE
 *     `page_aliases` predicate; and locks the target source `FOR SHARE` checking
 *     `archived IS NOT TRUE` inside the gazetteer cleanup transaction.
 *   - Scale-safe on multi-million-row Postgres brains: deletes in bounded short-transaction
 *     batches (`--batch-size`, default 10,000) via `idx_links_to` with zero sort and zero
 *     long-running table lock. Interruptible and idempotent on resume; works on PGLite,
 *     Postgres, repo-less, and git-backed brains alike.
 */

import { createHash } from 'node:crypto';
import type { BrainEngine } from '../engine.ts';
import {
  buildGazetteer,
  frontmatterHandle,
  HANDLE_FRONTMATTER_KEYS,
  tokenizeTitle,
  type DroppedName,
} from '../by-mention.ts';
import { readMentionPolicy, type MentionPolicy } from '../mentions/policy.ts';
import { beliefCoveredSources, unmanagedBeliefPoint } from '../belief/projection-point.ts';
import { PageSourceMissingError } from '../page-state/guards.ts';
import type { PageKey } from '../page-state/types.ts';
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
  /** Exact normalized single token when the dropped title is 1 token; null otherwise. */
  single_token_norm: string | null;
  /** Sorted `page_aliases.alias_norm` values captured atomically in `plan()`. */
  planned_aliases: string[];
  /** Sorted normalized `HANDLE_FRONTMATTER_KEYS` values captured atomically in `plan()`. */
  planned_handles: string[];
}

interface TargetSnapshot {
  page_id: number;
  slug: string;
  title: string;
  aliases: string[];
  handles: string[];
}

interface RunStats {
  deleted_edges: number;
  batches: number;
  pruned_targets: number;
  batch_size: number;
  target_ids: number[];
  scope_sources: string[];
}

interface PruneTargetItem extends RepairItem {
  target: NoisyTargetCandidate;
  batchSize: number;
  scopeSources: string[];
  plannedPolicyHash: string;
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

function hashPolicySnapshot(policy: MentionPolicy): string {
  return createHash('sha256').update(JSON.stringify({
    enabled: policy.enabled,
    disabledBy: policy.disabledBy,
    typeAdds: [...policy.typeAdds].sort(),
    typeRemoves: [...policy.typeRemoves].sort(),
    ignore: [...policy.ignore].map(s => s.toLowerCase()).sort(),
    allow: [...(policy.allow ?? [])].map(s => s.toLowerCase()).sort(),
    excludeSlugs: [...policy.excludeSlugs].sort(),
    aliasDeny: [...policy.aliasDeny].map(s => s.toLowerCase()).sort(),
    multiwordAliases: policy.multiwordAliases,
    siblingMerge: policy.siblingMerge,
  })).digest('hex');
}

function normalizeHandles(raws: ReadonlyArray<string | null | undefined>): string[] {
  const handles = new Set<string>();
  for (const r of raws) {
    const h = frontmatterHandle(r);
    if (h) handles.add(h);
  }
  return [...handles].sort();
}

function sameStringArray(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

async function loadTargetSnapshots(
  engine: Pick<BrainEngine, 'executeRaw'>,
  pairs: ReadonlyArray<{ source_id: string; slug: string }>,
): Promise<Map<string, TargetSnapshot>> {
  const out = new Map<string, TargetSnapshot>();
  for (let i = 0; i < pairs.length; i += TARGET_PROBE_CHUNK) {
    const slice = pairs.slice(i, i + TARGET_PROBE_CHUNK);
    const rows = await engine.executeRaw<{
      id: number;
      source_id: string;
      slug: string;
      title: string | null;
      h1: string | null;
      h2: string | null;
      h3: string | null;
      h4: string | null;
      alias_norms: string[] | null;
    }>(
      `SELECT p.id, p.source_id, p.slug, p.title,
              p.frontmatter->>$3 AS h1,
              p.frontmatter->>$4 AS h2,
              p.frontmatter->>$5 AS h3,
              p.frontmatter->>$6 AS h4,
              COALESCE(
                (SELECT array_agg(pa.alias_norm ORDER BY pa.alias_norm)
                   FROM page_aliases pa
                  WHERE pa.source_id = p.source_id AND pa.slug = p.slug),
                ARRAY[]::text[]
              ) AS alias_norms
         FROM pages p
         JOIN unnest($1::text[], $2::text[]) AS k(source_id, slug)
           ON p.source_id = k.source_id AND p.slug = k.slug
        WHERE p.deleted_at IS NULL`,
      [slice.map(p => p.source_id), slice.map(p => p.slug), ...HANDLE_FRONTMATTER_KEYS],
    );
    for (const r of rows) {
      out.set(`${r.source_id}\0${r.slug}`, {
        page_id: Number(r.id),
        slug: r.slug,
        title: r.title ?? '',
        aliases: Array.isArray(r.alias_norms) ? r.alias_norms : [],
        handles: normalizeHandles([r.h1, r.h2, r.h3, r.h4]),
      });
    }
  }
  return out;
}

async function countPlainMentionEdgesByTarget(
  engine: Pick<BrainEngine, 'executeRaw'>,
  pageIds: readonly number[],
  scopeSources: readonly string[],
): Promise<Map<number, number>> {
  const counts = new Map<number, number>();
  if (!pageIds.length || !scopeSources.length) return counts;
  for (let i = 0; i < pageIds.length; i += TARGET_PROBE_CHUNK) {
    const slice = pageIds.slice(i, i + TARGET_PROBE_CHUNK);
    const rows = await engine.executeRaw<{ page_id: number; edge_count: string | number }>(
      `SELECT l.to_page_id AS page_id, COUNT(*)::bigint AS edge_count
         FROM links l
         JOIN pages f ON f.id = l.from_page_id
        WHERE l.to_page_id = ANY($1::int[])
          AND f.source_id = ANY($2::text[])
          AND l.link_type = 'mentions'
          AND l.link_source = 'mentions'
          AND (l.link_kind IS NULL OR l.link_kind = 'plain')
        GROUP BY l.to_page_id`,
      [slice, [...scopeSources]],
    );
    for (const r of rows) counts.set(Number(r.page_id), Number(r.edge_count));
  }
  return counts;
}

/**
 * In-transaction TOCTOU fence: locks the target page `FOR SHARE` and re-verifies
 * mention policy, slug, title, frontmatter handles, and `page_aliases` inside
 * the same transaction that executes the batch `DELETE`.
 */
async function verifyTargetUnchangedInTx(
  tx: BrainEngine,
  target: NoisyTargetCandidate,
  plannedPolicyHash: string,
): Promise<string | null> {
  const currentPolicy = await readMentionPolicy(tx);
  if (hashPolicySnapshot(currentPolicy) !== plannedPolicyHash) {
    return 'mention policy changed since preview';
  }
  const rows = await tx.executeRaw<{
    slug: string;
    title: string | null;
    h1: string | null;
    h2: string | null;
    h3: string | null;
    h4: string | null;
    alias_norms: string[] | null;
  }>(
    `SELECT p.slug, p.title,
            p.frontmatter->>$2 AS h1,
            p.frontmatter->>$3 AS h2,
            p.frontmatter->>$4 AS h3,
            p.frontmatter->>$5 AS h4,
            COALESCE(
              (SELECT array_agg(pa.alias_norm ORDER BY pa.alias_norm)
                 FROM page_aliases pa
                WHERE pa.source_id = p.source_id AND pa.slug = p.slug),
              ARRAY[]::text[]
            ) AS alias_norms
       FROM pages p
      WHERE p.id = $1 AND p.deleted_at IS NULL
        FOR SHARE`,
    [target.page_id, ...HANDLE_FRONTMATTER_KEYS],
  );
  const row = rows[0];
  if (!row) return 'target page was deleted since preview';
  if (row.slug !== target.slug) return 'target page slug changed since preview';
  if ((row.title ?? '') !== target.title) return 'target page title changed since preview';
  const currentAliases = Array.isArray(row.alias_norms) ? row.alias_norms : [];
  if (!sameStringArray(currentAliases, target.planned_aliases)) {
    return 'target page aliases changed since preview';
  }
  const currentHandles = normalizeHandles([row.h1, row.h2, row.h3, row.h4]);
  if (!sameStringArray(currentHandles, target.planned_handles)) {
    return 'target page handles changed since preview';
  }
  return null;
}

/**
 * Delete up to `batchSize` plain derived auto-mention edges pointing to
 * `target.page_id` whose originating page belongs to an active source in
 * `scopeSources`, in one short transaction.
 *
 * Inside `tx`:
 *   1. Selects up to `batchSize` candidate edges via `idx_links_to` + `pages_pkey`
 *      with `LIMIT $3` and no sort (no locks held yet).
 *   2. Locks selected origin `sources` rows `FOR SHARE` in deterministic order,
 *      verifying `archived IS NOT TRUE` and probing `to_regclass('belief_events')`
 *      without raising an error (avoiding Postgres `25P02` aborted transactions).
 *   3. Reads `beliefCoveredSources` under the `FOR SHARE` source locks so live
 *      coverage activation cannot race with unjournaled deletion.
 *   4. Acquires `tx.lockPageKeys` ONCE in canonical sorted order across BOTH
 *      the target page and every belief-covered origin page (sharing the exact
 *      conflicting page-write guard used by `putPage`, `setPageAliases`,
 *      `writeDerivedAliases`, `refreshDerivedAliases`, and `unmanagedBeliefPoint`,
 *      with zero lock-order inversion).
 *   5. Re-verifies policy, slug, title, handles, and aliases under the target
 *      page guard (in-tx TOCTOU fence).
 *   6. Executes `DELETE` bound to the exact selected `(l.id, l.from_page_id,
 *      f.source_id, f.slug)` tuples plus `to_page_id`, provenance, and an
 *      in-DELETE `page_aliases` InitPlan check (defense-in-depth).
 */
async function deleteOneMentionBatch(
  engine: BrainEngine,
  target: NoisyTargetCandidate,
  plannedPolicyHash: string,
  scopeSources: readonly string[],
  batchSize: number,
): Promise<{ selected: number; deleted: number; driftReason?: string }> {
  const beliefs: Array<ReturnType<typeof unmanagedBeliefPoint>> = [];
  const res = await engine.transaction(async tx => {
    const rows = await tx.executeRaw<{
      id: number;
      from_page_id: number;
      from_source_id: string;
      from_slug: string;
    }>(
      `SELECT l.id, l.from_page_id, f.source_id AS from_source_id, f.slug AS from_slug
         FROM links l
         JOIN pages f ON f.id = l.from_page_id
        WHERE l.to_page_id = $1
          AND f.source_id = ANY($2::text[])
          AND l.link_type = 'mentions'
          AND l.link_source = 'mentions'
          AND (l.link_kind IS NULL OR l.link_kind = 'plain')
        LIMIT $3`,
      [target.page_id, [...scopeSources], batchSize],
    );
    if (!rows.length) return { selected: 0, deleted: 0 };

    const originSources = [...new Set(rows.map(r => r.from_source_id))].sort();
    const activeSourceRows = await tx.executeRaw<{ id: string; has_belief_events: boolean }>(
      `SELECT id, (to_regclass('belief_events') IS NOT NULL) AS has_belief_events
         FROM sources
        WHERE id = ANY($1::text[])
          AND archived IS NOT TRUE
        ORDER BY id
          FOR SHARE`,
      [originSources],
    );
    const activeSet = new Set(activeSourceRows.map(r => r.id));
    const activeRows = rows.filter(r => activeSet.has(r.from_source_id));
    if (!activeRows.length) {
      return { selected: rows.length, deleted: 0, driftReason: 'origin source archived since preview' };
    }

    const hasBeliefEvents = activeSourceRows[0]?.has_belief_events === true;
    const covered = hasBeliefEvents && typeof tx.readLedgerSource === 'function'
      ? await beliefCoveredSources(tx, activeSourceRows.map(r => r.id))
      : new Set<string>();

    const bySource = new Map<string, string[]>();
    for (const r of activeRows) {
      if (!covered.has(r.from_source_id)) continue;
      const list = bySource.get(r.from_source_id) ?? [];
      list.push(r.from_slug);
      bySource.set(r.from_source_id, list);
    }

    if (typeof tx.lockPageKeys === 'function') {
      const keysToLock: PageKey[] = [{ sourceId: target.source_id, slug: target.slug }];
      for (const [src, slugs] of bySource) {
        for (const slug of slugs) keysToLock.push({ sourceId: src, slug });
      }
      try {
        await tx.lockPageKeys(keysToLock);
      } catch (err) {
        if (err instanceof PageSourceMissingError) {
          return { selected: rows.length, deleted: 0, driftReason: 'target source was deleted since preview' };
        }
        throw err;
      }
    }

    const driftReason = await verifyTargetUnchangedInTx(tx, target, plannedPolicyHash);
    if (driftReason) return { selected: rows.length, deleted: 0, driftReason };

    const selIds = activeRows.map(r => Number(r.id));
    const selFromIds = activeRows.map(r => Number(r.from_page_id));
    const selFromSources = activeRows.map(r => r.from_source_id);
    const selFromSlugs = activeRows.map(r => r.from_slug);

    const execDelete = async () => {
      const deleted = await tx.executeRaw<{ id: number }>(
        `DELETE FROM links l
           USING unnest($1::int[], $2::int[], $3::text[], $4::text[]) AS sel(id, from_page_id, from_source_id, from_slug)
            JOIN pages f ON f.id = sel.from_page_id
          WHERE l.id = sel.id
            AND l.from_page_id = sel.from_page_id
            AND f.source_id = sel.from_source_id
            AND f.slug = sel.from_slug
            AND l.to_page_id = $5
            AND l.link_type = 'mentions'
            AND l.link_source = 'mentions'
            AND (l.link_kind IS NULL OR l.link_kind = 'plain')
            AND COALESCE(
              (SELECT array_agg(pa.alias_norm ORDER BY pa.alias_norm)
                 FROM page_aliases pa
                WHERE pa.source_id = $6 AND pa.slug = $7),
              ARRAY[]::text[]
            ) = $8::text[]
          RETURNING l.id`,
        [selIds, selFromIds, selFromSources, selFromSlugs, target.page_id, target.source_id, target.slug, target.planned_aliases],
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
    const deleted = await runNested(0);
    if (deleted === 0) {
      return { selected: rows.length, deleted: 0, driftReason: 'concurrent link mutation during batch delete' };
    }
    return { selected: rows.length, deleted };
  });
  for (const point of beliefs) await point.commit(engine);
  return res;
}

/**
 * Remove ONLY the stale saved single-token title entry for a name-wide
 * suppressed target in an active in-scope source (never for `excluded_slug`,
 * where a same-name sibling may need `saveEntries` invalidation to retarget
 * links, and never for out-of-scope or multi-word entries). Bumps
 * `mention_index_status.generation` in the same advisory-locked transaction
 * when any row is removed so concurrent sweeps observe the change.
 */
async function clearStaleSingleTokenGazetteerEntry(
  engine: BrainEngine,
  sourceId: string,
  targetSlug: string,
  singleTokenNorm: string,
  targetPageId: number,
): Promise<void> {
  try {
    await engine.transaction(async tx => {
      const activeTargetSource = await tx.executeRaw<{ id: string }>(
        `SELECT id FROM sources WHERE id = $1 AND archived IS NOT TRUE FOR SHARE`,
        [sourceId],
      );
      if (!activeTargetSource.length) return;
      await tx.executeRaw('SELECT pg_advisory_xact_lock(hashtext($1)::bigint)', [`gbrain:mention-entries:${sourceId}`]);
      const removed = await tx.executeRaw<{ name_norm: string }>(
        `DELETE FROM mention_gazetteer_entries
          WHERE source_id = $1
            AND target_slug = $2
            AND position(' ' in name_norm) = 0
            AND lower(name_norm) = $3
            AND NOT EXISTS (
              SELECT 1 FROM links l
               WHERE l.to_page_id = $4
                 AND l.link_type = 'mentions'
                 AND l.link_source = 'mentions'
                 AND (l.link_kind IS NULL OR l.link_kind = 'plain')
            )
          RETURNING name_norm`,
        [sourceId, targetSlug, singleTokenNorm, targetPageId],
      );
      if (removed.length > 0) {
        await tx.executeRaw(
          `UPDATE mention_index_status
              SET generation = generation + 1, updated_at = NOW()
            WHERE source_id = $1`,
          [sourceId],
        );
      }
    });
  } catch (err) {
    rethrowCapabilityRefusal(err);
    if (!isMissingSchemaObject(err, 'table', ['mention_gazetteer_entries', 'mention_index_status'])) throw err;
  }
}

export const pruneNoisyMentionsRepair: RepairHandler = {
  kind: 'prune-noisy-mentions',
  publication: 'projection',
  embeds: false,

  async plan(engine: BrainEngine, scope: RepairScope, _after, opts?: RepairPlanOptions): Promise<RepairPlan> {
    const batchSize = normalizePruneBatchSize(opts?.batchSize);

    // Execute classification, snapshot capture (slug/title/handles/aliases), and
    // edge counts inside one REPEATABLE READ READ ONLY snapshot transaction so an
    // alias or handle added concurrently cannot slip between classification and
    // validation snapshot capture.
    const planned = await engine.transaction(async tx => {
      await tx.executeRaw('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
      const policy = await readMentionPolicy(tx);
      const plannedPolicyHash = hashPolicySnapshot(policy);
      const dropped: DroppedName[] = [];
      // Strict mode: abort if pack or page_aliases cannot be read so a transient read
      // failure can never misclassify an aliased entity as alias-less and delete links.
      const gazetteer = await buildGazetteer(tx, { policy, dropped, strict: true });

      const survivingTargets = new Set<string>();
      for (const bucket of gazetteer.values()) {
        for (const entry of bucket) survivingTargets.add(`${entry.source_id}\0${entry.slug}`);
      }

      const candidateDrops = new Map<string, DroppedName>();
      const survivingAliasDrops = new Map<string, DroppedName>();
      for (const d of dropped) {
        if (d.origin !== 'title' || !NOISY_TITLE_DROP_REASONS.has(d.reason)) continue;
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
      const snapshotsByKey = allPairs.length
        ? await loadTargetSnapshots(tx, allPairs)
        : new Map<string, TargetSnapshot>();

      const candidatePageIds: number[] = [];
      const survivingAliasPageIds: number[] = [];
      for (const [key] of candidateDrops) {
        const snap = snapshotsByKey.get(key);
        if (snap) candidatePageIds.push(snap.page_id);
      }
      for (const [key] of survivingAliasDrops) {
        const snap = snapshotsByKey.get(key);
        if (snap) survivingAliasPageIds.push(snap.page_id);
      }

      const [candidateCounts, survivingAliasCounts] = await Promise.all([
        candidatePageIds.length
          ? countPlainMentionEdgesByTarget(tx, candidatePageIds, scope.source_ids)
          : Promise.resolve(new Map<number, number>()),
        survivingAliasPageIds.length
          ? countPlainMentionEdgesByTarget(tx, survivingAliasPageIds, scope.source_ids)
          : Promise.resolve(new Map<number, number>()),
      ]);

      return {
        plannedPolicyHash,
        candidateDrops,
        snapshotsByKey,
        candidateCounts,
        survivingAliasPageIds,
        survivingAliasCounts,
      };
    });

    const targets: NoisyTargetCandidate[] = [];
    for (const [key, drop] of planned.candidateDrops) {
      const snap = planned.snapshotsByKey.get(key);
      if (!snap) continue;
      const edgeCount = planned.candidateCounts.get(snap.page_id) ?? 0;
      if (edgeCount <= 0) continue;
      const tokens = tokenizeTitle(drop.name);
      targets.push({
        page_id: snap.page_id,
        source_id: drop.source_id,
        slug: snap.slug,
        title: snap.title,
        reason: drop.reason,
        edge_count: edgeCount,
        single_token_norm: tokens.length === 1 ? tokens[0]! : null,
        planned_aliases: snap.aliases,
        planned_handles: snap.handles,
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
      scope_sources: [...scope.source_ids],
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
      scopeSources: [...scope.source_ids],
      plannedPolicyHash: planned.plannedPolicyHash,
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
    for (const id of planned.survivingAliasPageIds) {
      if ((planned.survivingAliasCounts.get(id) ?? 0) > 0) targetsWithSurvivingAliases++;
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
    const { target, batchSize, scopeSources, plannedPolicyHash, stats } = item as PruneTargetItem;

    let deletedEdges = 0;
    let batches = 0;
    let interrupted = false;
    let driftReason: string | undefined;

    for (;;) {
      if (opts?.stop?.aborted) {
        interrupted = true;
        break;
      }
      const batch = await deleteOneMentionBatch(ctx.engine, target, plannedPolicyHash, scopeSources, batchSize);
      if (batch.driftReason) {
        driftReason = batch.driftReason;
        break;
      }
      if (batch.selected === 0) break;
      deletedEdges += batch.deleted;
      batches++;
      if (batch.selected < batchSize) break;
    }

    stats.deleted_edges += deletedEdges;
    stats.batches += batches;

    if (driftReason) {
      return {
        applied: deletedEdges > 0,
        outcome: 'target_changed',
        reason: `${driftReason}; skipped remaining edges on ${target.source_id}:${target.slug} — re-run preview to re-evaluate`,
        detail: { deleted_edges: deletedEdges, batches, title: target.title, reason: target.reason },
      };
    }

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

    // Clear the single-token saved gazetteer entry ONLY for name-wide suppressed
    // targets inside active in-scope sources (never for `excluded_slug`, where a
    // same-name sibling may rely on `saveEntries` invalidation to retarget notes,
    // and never writing out-of-scope or archived target sources).
    if (
      deletedEdges > 0
      && target.reason !== 'excluded_slug'
      && target.single_token_norm
      && scopeSources.includes(target.source_id)
    ) {
      await clearStaleSingleTokenGazetteerEntry(
        ctx.engine,
        target.source_id,
        target.slug,
        target.single_token_norm,
        target.page_id,
      );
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
      ? await countPlainMentionEdgesByTarget(ctx.engine, stats.target_ids, stats.scope_sources)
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
