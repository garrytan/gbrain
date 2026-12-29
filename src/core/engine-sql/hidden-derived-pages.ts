/**
 * #13501: SQL inspection and atomic mark/fact restoration for pages wrongly
 * hidden by an over-broad retention-purge cascade (`gbrain repair hidden-derived-pages`).
 */
import type { BrainEngine } from '../engine.ts';
import { materializeSegmentedBody } from '../page-body/ingest.ts';
import { PAGE_MAX_BYTES } from '../page-size-policy.ts';

const WIKILINK_TARGET_RE = /\[\[([^\[\]|#]+)(?:[|#][^\[\]]*)?\]\]/g;

export interface RestorableHiddenDerivedPage {
  id: number;
  source_id: string;
  incarnation: string;
  slug: string;
  type: string;
  revision: string;
  deleted_at: string | null;
  marked_at: string;
  mark_reason: string;
  mark_request_id: string | null;
  live_inputs: number;
  own_facts_restorable: number;
  own_fact_ids: number[];
  inactive_takes_kept: number;
  /** True when the operator explicitly selected this page via `--slug` despite an explicit-purge hold. */
  explicit_purge_override?: boolean;
}

export interface HeldExplicitPurgePage {
  id: number;
  source_id: string;
  slug: string;
  type: string;
  deleted_at: string | null;
  marked_at: string;
  mark_reason: string;
  mark_request_id: string | null;
}

export interface HiddenDerivedKeptCounts {
  explicit_purge_held: number;
  synthesized_concept: number;
  restatement: number;
}

export interface HiddenDerivedScan {
  restorable: RestorableHiddenDerivedPage[];
  held: HeldExplicitPurgePage[];
  kept: HiddenDerivedKeptCounts;
}

function hasBoundaryMatch(haystackLower: string, needleLower: string): boolean {
  if (!needleLower || !haystackLower) return false;
  let idx = haystackLower.indexOf(needleLower);
  while (idx >= 0) {
    const before = idx > 0 ? haystackLower[idx - 1]! : '';
    const after = idx + needleLower.length < haystackLower.length ? haystackLower[idx + needleLower.length]! : '';
    const okBefore = !before || !/[\p{L}\p{N}_/-]/u.test(before);
    const okAfter = !after || !/[\p{L}\p{N}_/-]/u.test(after);
    if (okBefore && okAfter) return true;
    idx = haystackLower.indexOf(needleLower, idx + 1);
  }
  return false;
}

function mentionsPurgedSlug(textRaw: string, slugsLower: ReadonlySet<string>, basenamesLower: ReadonlySet<string>): boolean {
  if (!slugsLower.size) return false;
  const lower = textRaw.toLowerCase();
  for (const slug of slugsLower) {
    if (hasBoundaryMatch(lower, slug)) return true;
  }
  for (const m of textRaw.matchAll(WIKILINK_TARGET_RE)) {
    const target = (m[1] ?? '').trim().replace(/\.md$/i, '').toLowerCase();
    if (!target) continue;
    if (slugsLower.has(target) || basenamesLower.has(target)) return true;
  }
  return false;
}

export async function listSourceIncarnations(
  db: Pick<BrainEngine, 'executeRaw'>,
  sourceIds: readonly string[],
): Promise<Array<{ id: string; incarnation: string }>> {
  return db.executeRaw<{ id: string; incarnation: string }>(
    'SELECT id, incarnation::text AS incarnation FROM sources WHERE id = ANY($1::text[]) ORDER BY id',
    [[...sourceIds]],
  );
}

interface AncestorStats {
  missingOrDeletedCount: number;
  hasMarkedDeletedAncestor: boolean;
  hasCrossSourceHiddenAncestor: boolean;
  hasOrderedPurgeAncestor: boolean;
}

async function loadRetentionAndTombstoneProofs(
  db: Pick<BrainEngine, 'executeRaw'>,
  candidateIds: readonly number[],
  requestIds: readonly string[],
) {
  const tombstoneRequestIds = new Set<string>();
  const provenRetentionPageIds = new Set<number>();
  const [ppReqs, fpReqs, tpReqs, retentionPageRows, explicitMomentRows] = await Promise.all([
    requestIds.length
      ? db.executeRaw<{ request_id: string }>('SELECT DISTINCT request_id::text AS request_id FROM page_purges WHERE request_id = ANY($1::uuid[])', [requestIds])
      : Promise.resolve([]),
    requestIds.length
      ? db.executeRaw<{ request_id: string }>(`SELECT DISTINCT request_id::text AS request_id FROM fact_purges WHERE request_id = ANY($1::uuid[]) AND COALESCE(reason, '') <> 'retention purge'`, [requestIds])
      : Promise.resolve([]),
    requestIds.length
      ? db.executeRaw<{ request_id: string }>('SELECT DISTINCT request_id::text AS request_id FROM take_purges WHERE request_id = ANY($1::uuid[])', [requestIds])
      : Promise.resolve([]),
    requestIds.length
      ? db.executeRaw<{ page_id: number | string }>(
        `SELECT p.id AS page_id
           FROM pages p
           JOIN needs_rederive pn ON pn.derived_table = 'pages' AND pn.derived_id = p.id::text
           JOIN persistence_requests pr ON pr.id = pn.request_id
          WHERE p.id = ANY($1::int[])
            AND pr.source_id = p.source_id
            AND pr.operation = 'delete_page'
            AND pr.intent IS NOT NULL
            AND pr.intent->>'retention' = 'true'
            AND pn.marked_at >= pr.created_at
            AND (pr.completed_at IS NULL OR pn.marked_at <= pr.completed_at + interval '1 second')
            AND (
              p.deleted_at IS NOT NULL
              OR pn.reason LIKE 'retention purge%'
              OR EXISTS (
                SELECT 1 FROM persistence_requests rr
                 WHERE rr.source_id = p.source_id
                   AND rr.slug = p.slug
                   AND rr.operation = 'restore_page'
                   AND rr.state = 'committed'
                   AND rr.created_at >= pn.marked_at
              )
            )`,
        [candidateIds],
      )
      : Promise.resolve([]),
    db.executeRaw<{ page_id: number | string }>(
      `SELECT DISTINCT p.id AS page_id
         FROM pages p
         JOIN needs_rederive pn ON pn.derived_table = 'pages' AND pn.derived_id = p.id::text
        WHERE p.id = ANY($1::int[])
          AND (
            EXISTS (SELECT 1 FROM page_purges pp WHERE pp.purged_at = pn.marked_at)
            OR EXISTS (SELECT 1 FROM fact_purges fp WHERE fp.purged_at = pn.marked_at AND COALESCE(fp.reason, '') <> 'retention purge')
            OR EXISTS (SELECT 1 FROM take_purges tp WHERE tp.purged_at = pn.marked_at)
          )`,
      [candidateIds],
    ),
  ]);
  for (const r of [...ppReqs, ...fpReqs, ...tpReqs]) tombstoneRequestIds.add(r.request_id);
  for (const r of retentionPageRows) provenRetentionPageIds.add(Number(r.page_id));
  const explicitPurgeMomentPageIds = new Set(explicitMomentRows.map(r => Number(r.page_id)));

  const [pagePurgeRows, explicitPurgeSourceRows, ancestorStatsRows] = await Promise.all([
    db.executeRaw<{ slug: string }>('SELECT DISTINCT slug FROM page_purges'),
    db.executeRaw<{ source_id: string }>(
      `SELECT DISTINCT source_id FROM page_purges
        UNION
       SELECT DISTINCT source_id FROM fact_purges WHERE COALESCE(reason, '') <> 'retention purge'
        UNION
       SELECT DISTINCT source_id FROM take_purges`,
    ),
    db.executeRaw<{
      root_id: string;
      missing_or_deleted_count: number | string;
      has_marked_deleted_ancestor: boolean;
      has_cross_source_hidden_ancestor: boolean;
      has_ordered_purge_ancestor: boolean;
    }>(
      `WITH RECURSIVE anc(root_id, root_source_id, input_table, input_id) AS (
          SELECT p.id::text AS root_id, p.source_id AS root_source_id, d.input_table, d.input_id
            FROM pages p
            JOIN derivation_inputs d
              ON d.derived_table = 'pages' AND d.derived_id = p.id::text
           WHERE p.id = ANY($1::int[])
             AND NOT (d.input_table = 'pages' AND d.input_id = p.id::text)
          UNION
          SELECT a.root_id, a.root_source_id, d.input_table, d.input_id
            FROM anc a
            JOIN derivation_inputs d
              ON d.derived_table = a.input_table AND d.derived_id = a.input_id
           WHERE NOT (d.input_table = 'pages' AND d.input_id = a.root_id)
        ),
        -- Pages somebody ordered purged, refused or not. A compacted request no longer says, so it counts unless its outcome
        -- is an expiry or a plain delete.
        ordered AS MATERIALIZED (
          SELECT o.source_id, o.page_id, o.slug
            FROM persistence_requests o
           WHERE o.operation = 'delete_page'
             AND CASE WHEN o.intent IS NOT NULL THEN o.intent->>'purge' = 'true' AND COALESCE(o.intent->>'retention', '') <> 'true'
                   ELSE COALESCE(o.outcome->>'retention', '') <> 'true' AND COALESCE(o.outcome->>'status', '') <> 'soft_deleted' END
        ),
        -- Every name a deleted page went by in its own requests; a refused order may carry the name only.
        deleted_names AS MATERIALIZED (
          SELECT DISTINCT r.source_id, r.page_id, r.slug FROM persistence_requests r WHERE r.operation = 'delete_page' AND r.page_id IS NOT NULL
        ),
        ordered_pages AS MATERIALIZED (
          SELECT page_id FROM ordered WHERE page_id IS NOT NULL
          UNION SELECT n.page_id FROM ordered o JOIN deleted_names n ON n.source_id = o.source_id AND n.slug = o.slug
          UNION SELECT g.id FROM ordered o JOIN pages g ON g.source_id = o.source_id AND g.slug = o.slug AND g.deleted_at IS NOT NULL
        )
        SELECT d.root_id,
               count(*) FILTER (WHERE
                 (d.input_table = 'pages' AND (ip.id IS NULL OR ip.deleted_at IS NOT NULL))
                 OR (d.input_table = 'facts' AND inf.id IS NULL)
                 OR (d.input_table = 'takes' AND intk.id IS NULL)
                 OR (d.input_table = 'timeline_entries' AND inte.id IS NULL)
                 OR d.input_table NOT IN ('pages', 'facts', 'takes', 'timeline_entries')
               )::int AS missing_or_deleted_count,
               bool_or(
                 d.input_table = 'pages'
                 AND ip.deleted_at IS NOT NULL
                 AND EXISTS (SELECT 1 FROM needs_rederive nr WHERE nr.derived_table = 'pages' AND nr.derived_id = d.input_id)
               ) AS has_marked_deleted_ancestor,
               bool_or(
                 d.input_table = 'pages'
                 AND ip.id IS NOT NULL
                 AND ip.source_id <> d.root_source_id
                 AND (
                   ip.deleted_at IS NOT NULL
                   OR EXISTS (SELECT 1 FROM needs_rederive nr WHERE nr.derived_table = 'pages' AND nr.derived_id = d.input_id)
                 )
               ) AS has_cross_source_hidden_ancestor,
               bool_or(
                 d.input_table = 'pages'
                 AND (ip.id IS NULL OR ip.deleted_at IS NOT NULL)
                 AND EXISTS (SELECT 1 FROM ordered_pages op WHERE op.page_id::text = d.input_id)
               ) AS has_ordered_purge_ancestor
          FROM anc d
          LEFT JOIN pages ip
            ON d.input_table = 'pages'
           AND ip.id = (CASE WHEN d.input_id ~ '^[0-9]{1,18}$' THEN d.input_id::bigint END)
          LEFT JOIN facts inf
            ON d.input_table = 'facts'
           AND inf.id = (CASE WHEN d.input_id ~ '^[0-9]{1,18}$' THEN d.input_id::bigint END)
          LEFT JOIN takes intk
            ON d.input_table = 'takes'
           AND intk.id = (CASE WHEN d.input_id ~ '^[0-9]{1,18}$' THEN d.input_id::bigint END)
          LEFT JOIN timeline_entries inte
            ON d.input_table = 'timeline_entries'
           AND inte.id = (CASE WHEN d.input_id ~ '^[0-9]{1,18}$' THEN d.input_id::bigint END)
         GROUP BY d.root_id`,
      [candidateIds],
    ),
  ]);
  const allPurgedSlugs = new Set<string>();
  const allPurgedBasenames = new Set<string>();
  for (const r of pagePurgeRows) {
    const lower = r.slug.toLowerCase();
    allPurgedSlugs.add(lower);
    const base = lower.split('/').pop() ?? '';
    if (base.length >= 3) allPurgedBasenames.add(base);
  }
  const explicitPurgeSources = new Set(explicitPurgeSourceRows.map(r => r.source_id));
  const ancestorStatsMap = new Map<number, AncestorStats>(
    ancestorStatsRows.map(r => [
      Number(r.root_id),
      {
        missingOrDeletedCount: Number(r.missing_or_deleted_count),
        hasMarkedDeletedAncestor: Boolean(r.has_marked_deleted_ancestor),
        hasCrossSourceHiddenAncestor: Boolean(r.has_cross_source_hidden_ancestor),
        hasOrderedPurgeAncestor: Boolean(r.has_ordered_purge_ancestor),
      },
    ]),
  );
  return {
    tombstoneRequestIds,
    provenRetentionPageIds,
    explicitPurgeMomentPageIds,
    allPurgedSlugs,
    allPurgedBasenames,
    explicitPurgeSources,
    ancestorStatsMap,
  };
}

async function loadCandidateDiagnostics(
  db: Pick<BrainEngine, 'executeRaw'>,
  candidateIds: readonly number[],
) {
  const liveInputRows = await db.executeRaw<{ derived_id: string; n: number }>(
    `SELECT d.derived_id, count(DISTINCT ip.id)::int AS n
       FROM derivation_inputs d
       JOIN pages ip
         ON d.input_table = 'pages'
        AND ip.id = (CASE WHEN d.input_id ~ '^[0-9]{1,18}$' THEN d.input_id::bigint END)
        AND ip.deleted_at IS NULL
        AND ip.id::text <> d.derived_id
      WHERE d.derived_table = 'pages'
        AND d.derived_id = ANY($1::text[])
      GROUP BY d.derived_id`,
    [candidateIds.map(String)],
  );
  const liveInputCountMap = new Map(liveInputRows.map(r => [Number(r.derived_id), Number(r.n)]));

  const factConflictRows = await db.executeRaw<{ page_id: number | string }>(
    `SELECT DISTINCT p.id AS page_id
       FROM pages p
       JOIN facts f
         ON f.source_id = p.source_id
        AND (f.source_markdown_slug = p.slug OR (f.source_markdown_slug IS NULL AND f.entity_slug = p.slug))
       JOIN fact_purges fp
         ON fp.source_id = f.source_id
        AND fp.fact_hash = gbrain_fact_fingerprint(f.fact)
        AND fp.subject IN ('*', p.slug, COALESCE(f.entity_slug, '*'))
        AND COALESCE(fp.reason, '') <> 'retention purge'
      WHERE p.id = ANY($1::int[])`,
    [candidateIds],
  );
  const pagesWithFactPurgeConflict = new Set(factConflictRows.map(r => Number(r.page_id)));

  const ownFactRows = await db.executeRaw<{ page_id: number | string; fact_id: number | string }>(
    `SELECT DISTINCT p.id AS page_id, f.id AS fact_id
       FROM pages p
       JOIN needs_rederive pn ON pn.derived_table = 'pages' AND pn.derived_id = p.id::text
       JOIN facts f
         ON f.source_id = p.source_id
        AND (f.source_markdown_slug = p.slug OR (f.source_markdown_slug IS NULL AND f.entity_slug = p.slug))
        AND f.expired_at IS NOT NULL
        AND f.expired_at = pn.marked_at
        AND f.superseded_by IS NULL
        AND f.consolidated_at IS NULL
        AND f.consolidated_into IS NULL
       JOIN needs_rederive fn
         ON fn.derived_table = 'facts'
        AND fn.derived_id = f.id::text
        AND (fn.reason LIKE 'page purge%' OR fn.reason LIKE 'retention purge%')
      WHERE p.id = ANY($1::int[])
        AND NOT EXISTS (
          SELECT 1 FROM fact_purges fp
           WHERE fp.source_id = f.source_id
             AND fp.fact_hash = gbrain_fact_fingerprint(f.fact)
             AND fp.subject IN ('*', p.slug, COALESCE(f.entity_slug, '*'))
             AND COALESCE(fp.reason, '') <> 'retention purge'
        )
        AND NOT EXISTS (
          SELECT 1 FROM derivation_inputs di
          LEFT JOIN pages ip
            ON ip.source_id = f.source_id
           AND ip.id = (CASE WHEN di.input_id ~ '^[0-9]{1,18}$' THEN di.input_id::bigint END)
           WHERE di.derived_table = 'facts'
             AND di.derived_id = f.id::text
             AND di.input_table = 'pages'
             AND di.input_id <> p.id::text
             AND (ip.id IS NULL OR ip.deleted_at IS NOT NULL)
        )
      ORDER BY p.id ASC, f.id ASC`,
    [candidateIds],
  );
  const ownFactIdsMap = new Map<number, number[]>();
  for (const r of ownFactRows) {
    const pid = Number(r.page_id);
    const list = ownFactIdsMap.get(pid) ?? [];
    list.push(Number(r.fact_id));
    ownFactIdsMap.set(pid, list);
  }

  const inactiveTakeCounts = await db.executeRaw<{ page_id: number | string; n: number }>(
    `SELECT p.id AS page_id, count(DISTINCT t.id)::int AS n
       FROM pages p
       JOIN needs_rederive pn ON pn.derived_table = 'pages' AND pn.derived_id = p.id::text
       JOIN takes t ON t.page_id = p.id AND t.active = false
       JOIN needs_rederive tn
         ON tn.derived_table = 'takes'
        AND tn.derived_id = t.id::text
        AND (tn.reason LIKE 'page purge%' OR tn.reason LIKE 'retention purge%')
      WHERE p.id = ANY($1::int[])
        AND ((pn.request_id IS NOT NULL AND tn.request_id = pn.request_id) OR tn.marked_at = pn.marked_at)
      GROUP BY p.id`,
    [candidateIds],
  );
  const inactiveTakesMap = new Map(inactiveTakeCounts.map(r => [Number(r.page_id), Number(r.n)]));
  return { liveInputCountMap, pagesWithFactPurgeConflict, ownFactIdsMap, inactiveTakesMap };
}

/**
 * Scan `sourceIds` for pages hidden by an input purge that can safely be
 * restored without resurfacing explicitly purged content.
 *
 * Fail-closed rules:
 * - `explicit page purge%` marks are ALWAYS held (`explicit_purge_held`).
 * - Any mark whose `request_id` appears in durable `page_purges`, `fact_purges`,
 *   or `take_purges` tombstones is ALWAYS held (survives receipt compaction).
 * - Legacy ambiguous `page purge%` marks are restorable ONLY when their
 *   `persistence_requests` row is still present and proves `intent->>'retention' = 'true'`
 *   (missing or compacted `intent IS NULL` fails closed as `explicit_purge_held`).
 * - `retention purge%` marks are restorable unless the page matches a durable
 *   explicit purge tombstone or is an unreadable segmented page.
 *
 * Ordered by `p.id ASC` so multi-source cursor resume (`afterCursor`) never skips rows.
 */
export async function scanHiddenDerivedPages(
  db: BrainEngine,
  sourceIds: readonly string[],
  pageId?: number,
  explicitSlugs?: readonly string[],
): Promise<HiddenDerivedScan> {
  const kept: HiddenDerivedKeptCounts = { explicit_purge_held: 0, synthesized_concept: 0, restatement: 0 };
  const held: HeldExplicitPurgePage[] = [];
  if (!sourceIds.length) return { restorable: [], held, kept };
  const slugFilter = explicitSlugs?.length ? [...new Set(explicitSlugs.map(s => s.trim()).filter(Boolean))] : null;

  const rows = await db.executeRaw<{
    id: number | string;
    source_id: string;
    incarnation: string;
    slug: string;
    type: string;
    title: string | null;
    frontmatter: Record<string, unknown> | null;
    compiled_truth: string | null;
    timeline: string | null;
    body_storage: string | null;
    body_bytes: number | string | null;
    revision: string;
    deleted_at: string | null;
    marked_at: string;
    mark_reason: string;
    mark_request_id: string | null;
    is_restatement: boolean;
    is_synthesized_concept: boolean;
  }>(
    `SELECT p.id, p.source_id,
            (SELECT s.incarnation::text FROM sources s WHERE s.id = p.source_id) AS incarnation,
            p.slug, p.type, p.title, p.frontmatter, p.compiled_truth, p.timeline,
            p.body_storage, p.body_bytes,
            p.knowledge_revision::text AS revision,
            p.deleted_at::text AS deleted_at,
            n.marked_at::text AS marked_at,
            n.reason AS mark_reason,
            n.request_id::text AS mark_request_id,
            (p.type IN ('atom', 'event')) AS is_restatement,
            (p.type = 'concept' AND COALESCE(p.frontmatter->>'synthesized_by', '') LIKE 'synthesize_concepts%') AS is_synthesized_concept
       FROM pages p
       JOIN needs_rederive n
         ON n.derived_table = 'pages'
        AND n.derived_id = p.id::text
      WHERE p.source_id = ANY($1::text[])
        AND (n.reason LIKE 'page purge%' OR n.reason LIKE 'retention purge%' OR n.reason LIKE 'explicit page purge%')
        AND (p.deleted_at IS NULL OR n.marked_at = p.deleted_at)
        AND ($2::int IS NULL OR p.id = $2::int)
        AND ($3::text[] IS NULL OR p.slug = ANY($3::text[]))
      ORDER BY p.id ASC`,
    [[...sourceIds], pageId ?? null, slugFilter],
  );

  if (!rows.length) return { restorable: [], held, kept };

  const candidates = [];
  for (const r of rows) {
    if (r.is_restatement) { kept.restatement++; continue; }
    if (r.is_synthesized_concept) { kept.synthesized_concept++; continue; }
    // Default bulk repair never restores explicit-purge-hidden pages; explicit --slug allows preview-first opt-in.
    if (!slugFilter && r.mark_reason.startsWith('explicit page purge')) {
      kept.explicit_purge_held++;
      held.push({
        id: Number(r.id),
        source_id: r.source_id,
        slug: r.slug,
        type: r.type,
        deleted_at: r.deleted_at,
        marked_at: r.marked_at,
        mark_reason: r.mark_reason,
        mark_request_id: r.mark_request_id,
      });
      continue;
    }
    candidates.push(r);
  }
  if (!candidates.length) {
    held.sort((a, b) => a.source_id.localeCompare(b.source_id) || a.slug.localeCompare(b.slug));
    return { restorable: [], held, kept };
  }

  const activeSources = [...new Set(candidates.map(c => c.source_id))];
  const candidateIds = candidates.map(c => Number(c.id));
  const requestIds = [...new Set(candidates.map(c => c.mark_request_id).filter((x): x is string => Boolean(x)))];

  const {
    tombstoneRequestIds,
    provenRetentionPageIds,
    explicitPurgeMomentPageIds,
    allPurgedSlugs,
    allPurgedBasenames,
    explicitPurgeSources,
    ancestorStatsMap,
  } = await loadRetentionAndTombstoneProofs(db, candidateIds, requestIds);
  const {
    liveInputCountMap,
    pagesWithFactPurgeConflict,
    ownFactIdsMap,
    inactiveTakesMap,
  } = await loadCandidateDiagnostics(db, candidateIds);

  const restorable: RestorableHiddenDerivedPage[] = [];
  for (const row of candidates) {
    const pid = Number(row.id);
    let explicitHeld = row.mark_reason.startsWith('explicit page purge');

    // Fail closed if the mark came from or shares the exact hide moment of any explicit-purge tombstone.
    if (!explicitHeld && ((row.mark_request_id && tombstoneRequestIds.has(row.mark_request_id)) || explicitPurgeMomentPageIds.has(pid))) {
      explicitHeld = true;
    }

    // Prove the retention request actually caused the original hide (fail-closed on compacted intent or
    // later retention re-mark whose created_at postdates marked_at). Unmanaged marks (request_id IS NULL)
    // require explicit 'retention purge%' reason and no matching explicit tombstone timestamp.
    if (!explicitHeld) {
      if (row.mark_request_id) {
        if (!provenRetentionPageIds.has(pid)) explicitHeld = true;
      } else if (!row.mark_reason.startsWith('retention purge')) {
        explicitHeld = true;
      }
    }

    // Legacy cross-source & indirect ancestry guard: on base releases, an explicit purge in another source
    // wrote a mark-only needs_rederive row (deleted_at IS NULL), so a later local retention purge could set
    // deleted_at and replace both request_id and marked_at (and deleting the other source cascades its
    // tombstones away). For legacy non-'retention purge' marks, hold any page whose transitive derivation
    // ancestry has a cross-source hidden ancestor, a soft-deleted marked intermediate, >= 2 missing/deleted
    // ancestors (a single retention delete_page request can only delete 1 page), or any missing/deleted
    // ancestor while another source has recorded an explicit purge.
    if (!explicitHeld && !row.mark_reason.startsWith('retention purge')) {
      const stats = ancestorStatsMap.get(pid);
      if (stats) {
        let hasOtherSourceExplicitPurge = false;
        for (const s of explicitPurgeSources) {
          if (s !== row.source_id) { hasOtherSourceExplicitPurge = true; break; }
        }
        if (
          stats.hasCrossSourceHiddenAncestor
          || stats.hasMarkedDeletedAncestor
          || stats.missingOrDeletedCount >= 2
          || (hasOtherSourceExplicitPurge && stats.missingOrDeletedCount > 0)
        ) {
          explicitHeld = true;
        }
      }
    }

    // The user ordered a purge of a note this page was made from, and the order was refused because the note was already in
    // the trash or gone: the page stays hidden (--slug brings it back).
    if (!explicitHeld && ancestorStatsMap.get(pid)?.hasOrderedPurgeAncestor) explicitHeld = true;

    if (!explicitHeld && pagesWithFactPurgeConflict.has(pid)) {
      explicitHeld = true;
    }

    if (!explicitHeld) {
      let bodyText = `${row.compiled_truth ?? ''}\n${row.timeline ?? ''}`;
      if (row.body_storage === 'segmented') {
        if (Number(row.body_bytes ?? 0) > PAGE_MAX_BYTES) {
          explicitHeld = true;
        } else {
          const mat = await materializeSegmentedBody(db, pid, row.source_id);
          bodyText = `${mat.compiled_truth ?? ''}\n${mat.timeline ?? ''}`;
        }
      }
      if (!explicitHeld) {
        const combined = [row.title ?? '', bodyText, row.frontmatter ? JSON.stringify(row.frontmatter) : ''].join('\n');
        if (allPurgedSlugs.size > 0 && mentionsPurgedSlug(combined, allPurgedSlugs, allPurgedBasenames)) {
          explicitHeld = true;
        }
      }
    }

    if (explicitHeld && !slugFilter) {
      kept.explicit_purge_held++;
      held.push({
        id: pid,
        source_id: row.source_id,
        slug: row.slug,
        type: row.type,
        deleted_at: row.deleted_at,
        marked_at: row.marked_at,
        mark_reason: row.mark_reason,
        mark_request_id: row.mark_request_id,
      });
      continue;
    }

    const approvedFactIds = ownFactIdsMap.get(pid) ?? [];
    restorable.push({
      id: pid,
      source_id: row.source_id,
      incarnation: row.incarnation,
      slug: row.slug,
      type: row.type,
      revision: row.revision,
      deleted_at: row.deleted_at,
      marked_at: row.marked_at,
      mark_reason: row.mark_reason,
      mark_request_id: row.mark_request_id,
      live_inputs: liveInputCountMap.get(pid) ?? 0,
      own_facts_restorable: approvedFactIds.length,
      own_fact_ids: approvedFactIds,
      inactive_takes_kept: inactiveTakesMap.get(pid) ?? 0,
      ...(explicitHeld ? { explicit_purge_override: true } : {}),
    });
  }

  held.sort((a, b) => a.source_id.localeCompare(b.source_id) || a.slug.localeCompare(b.slug));
  return { restorable, held, kept };
}

/**
 * Clear the stale `needs_rederive` mark on `page` and restore ONLY its own
 * non-purged facts whose `expired_at` matches the exact purge mark timestamp
 * (never reviving previously expired, superseded, or consolidated facts, and
 * never blindly reactivating takes whose prior active state is unrecorded).
 */
export async function clearHiddenDerivedPageMarks(
  tx: BrainEngine,
  page: Pick<RestorableHiddenDerivedPage, 'id' | 'source_id' | 'slug' | 'own_fact_ids' | 'explicit_purge_override'>,
): Promise<{ cleared_rederive: boolean; restored_facts: number }> {
  const pageIdText = String(page.id);
  const approvedFactIds = page.own_fact_ids ?? [];
  const restoredFacts = approvedFactIds.length > 0
    ? await tx.executeRaw<{ id: number | string }>(
      `WITH target_facts AS (
         SELECT f.id
           FROM needs_rederive pn
           JOIN facts f
             ON f.id = ANY($4::bigint[])
            AND f.source_id = $1
            AND (f.source_markdown_slug = $2 OR (f.source_markdown_slug IS NULL AND f.entity_slug = $2))
            AND f.expired_at IS NOT NULL
            AND f.expired_at = pn.marked_at
            AND f.superseded_by IS NULL
            AND f.consolidated_at IS NULL
            AND f.consolidated_into IS NULL
           JOIN needs_rederive fn
             ON fn.derived_table = 'facts'
            AND fn.derived_id = f.id::text
            AND (fn.reason LIKE 'page purge%' OR fn.reason LIKE 'retention purge%')
          WHERE pn.derived_table = 'pages'
            AND pn.derived_id = $3::text
            AND (pn.reason LIKE 'page purge%' OR pn.reason LIKE 'retention purge%')
            AND NOT EXISTS (
              SELECT 1 FROM fact_purges fp
               WHERE fp.source_id = f.source_id
                 AND fp.fact_hash = gbrain_fact_fingerprint(f.fact)
                 AND fp.subject IN ('*', $2, COALESCE(f.entity_slug, '*'))
                 AND COALESCE(fp.reason, '') <> 'retention purge'
            )
            AND NOT EXISTS (
              SELECT 1 FROM derivation_inputs di
              LEFT JOIN pages ip
                ON ip.source_id = f.source_id
               AND ip.id = (CASE WHEN di.input_id ~ '^[0-9]{1,18}$' THEN di.input_id::bigint END)
               WHERE di.derived_table = 'facts'
                 AND di.derived_id = f.id::text
                 AND di.input_table = 'pages'
                 AND di.input_id <> $3::text
                 AND (ip.id IS NULL OR ip.deleted_at IS NOT NULL)
            )
       ),
       revived AS (
         UPDATE facts SET expired_at = NULL WHERE id IN (SELECT id FROM target_facts) RETURNING id
       ),
       cleared AS (
         DELETE FROM needs_rederive WHERE derived_table = 'facts' AND derived_id IN (SELECT id::text FROM revived)
       )
       SELECT id FROM revived`,
      [page.source_id, page.slug, pageIdText, approvedFactIds],
    )
    : [];

  const allowExplicit = page.explicit_purge_override === true;
  const clearedPage = await tx.executeRaw<{ derived_id: string }>(
    `DELETE FROM needs_rederive
      WHERE derived_table = 'pages'
        AND derived_id = $1::text
        AND (reason LIKE 'page purge%' OR reason LIKE 'retention purge%' OR ($2::boolean AND reason LIKE 'explicit page purge%'))
      RETURNING derived_id`,
    [pageIdText, allowExplicit],
  );

  return {
    cleared_rederive: clearedPage.length > 0,
    restored_facts: restoredFacts.length,
  };
}
