/**
 * #13501: SQL inspection and atomic mark/fact restoration for pages wrongly
 * hidden by an over-broad input-purge cascade (`gbrain repair hidden-derived-pages`).
 */
import type { BrainEngine } from '../engine.ts';
import { extractCitedSlugs } from '../cycle/dream-taint.ts';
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
  own_takes_restorable: number;
}

export interface HiddenDerivedKeptCounts {
  explicit_purge_held: number;
  synthesized_concept: number;
  restatement: number;
}

export interface HiddenDerivedScan {
  restorable: RestorableHiddenDerivedPage[];
  kept: HiddenDerivedKeptCounts;
}

function hasBoundaryMatch(haystackLower: string, needleLower: string): boolean {
  if (!needleLower || !haystackLower) return false;
  let idx = haystackLower.indexOf(needleLower);
  while (idx >= 0) {
    const before = idx > 0 ? haystackLower[idx - 1]! : '';
    const after = idx + needleLower.length < haystackLower.length ? haystackLower[idx + needleLower.length]! : '';
    const okBefore = !before || !/[a-z0-9_/-]/.test(before);
    const okAfter = !after || !/[a-z0-9_/-]/.test(after);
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

/**
 * Scan `sourceIds` for pages hidden by an input purge (`page purge` / `retention purge`)
 * that can safely be restored without resurfacing explicitly purged content.
 * Passing `pageId` narrows the scan to a single page for apply-time rechecking.
 */
export async function scanHiddenDerivedPages(
  db: BrainEngine,
  sourceIds: readonly string[],
  pageId?: number,
): Promise<HiddenDerivedScan> {
  const kept: HiddenDerivedKeptCounts = { explicit_purge_held: 0, synthesized_concept: 0, restatement: 0 };
  if (!sourceIds.length) return { restorable: [], kept };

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
        AND (n.reason LIKE 'page purge%' OR n.reason LIKE 'retention purge%')
        AND (p.deleted_at IS NULL OR n.marked_at = p.deleted_at)
        AND ($2::int IS NULL OR p.id = $2::int)
      ORDER BY p.source_id ASC, p.id ASC`,
    [[...sourceIds], pageId ?? null],
  );

  if (!rows.length) return { restorable: [], kept };

  const candidates = [];
  for (const r of rows) {
    if (r.is_restatement) { kept.restatement++; continue; }
    if (r.is_synthesized_concept) { kept.synthesized_concept++; continue; }
    candidates.push(r);
  }
  if (!candidates.length) return { restorable: [], kept };

  const activeSources = [...new Set(candidates.map(c => c.source_id))];
  const candidateIds = candidates.map(c => Number(c.id));

  // Explicit page_purges tombstones per source (retention purges never write page_purges!).
  const pagePurgeRows = await db.executeRaw<{ source_id: string; slug: string }>(
    'SELECT DISTINCT source_id, slug FROM page_purges WHERE source_id = ANY($1::text[])',
    [activeSources],
  );
  const purgedSlugsBySource = new Map<string, { slugs: Set<string>; basenames: Set<string> }>();
  for (const r of pagePurgeRows) {
    let entry = purgedSlugsBySource.get(r.source_id);
    if (!entry) { entry = { slugs: new Set(), basenames: new Set() }; purgedSlugsBySource.set(r.source_id, entry); }
    const lower = r.slug.toLowerCase();
    entry.slugs.add(lower);
    const base = lower.split('/').pop() ?? '';
    if (base.length >= 3) entry.basenames.add(base);
  }

  // Check whether any mark_request_id came from an explicit (non-retention) delete_page --purge.
  const requestIds = [...new Set(candidates.map(c => c.mark_request_id).filter((x): x is string => Boolean(x)))];
  const explicitRequestIds = new Set<string>();
  if (requestIds.length) {
    const reqRows = await db.executeRaw<{ id: string }>(
      `SELECT id::text AS id FROM persistence_requests
        WHERE id = ANY($1::uuid[])
          AND operation = 'delete_page'
          AND COALESCE(intent->>'purge', 'false') = 'true'
          AND COALESCE(intent->>'retention', 'false') <> 'true'`,
      [requestIds],
    );
    for (const r of reqRows) explicitRequestIds.add(r.id);
  }

  // Live derivation_inputs (other live pages) per candidate.
  const liveInputRows = await db.executeRaw<{ derived_id: string; input_page_id: number | string; slug: string }>(
    `SELECT d.derived_id, ip.id AS input_page_id, ip.slug
       FROM derivation_inputs d
       JOIN pages ip
         ON d.input_table = 'pages'
        AND ip.id = (CASE WHEN d.input_id ~ '^[0-9]{1,18}$' THEN d.input_id::bigint END)
        AND ip.deleted_at IS NULL
      WHERE d.derived_table = 'pages'
        AND d.derived_id = ANY($1::text[])`,
    [candidateIds.map(String)],
  );
  const liveInputsByPage = new Map<number, Array<{ id: number; slug: string }>>();
  for (const r of liveInputRows) {
    const cid = Number(r.derived_id), iid = Number(r.input_page_id);
    if (cid === iid) continue;
    const list = liveInputsByPage.get(cid) ?? [];
    list.push({ id: iid, slug: r.slug });
    liveInputsByPage.set(cid, list);
  }

  // Live links from candidate pages to their live inputs.
  const allLiveInputIds = [...new Set([...liveInputsByPage.values()].flat().map(x => x.id))];
  const linkedInputsByPage = new Map<number, Set<number>>();
  if (allLiveInputIds.length) {
    const linkRows = await db.executeRaw<{ from_page_id: number | string; to_page_id: number | string }>(
      `SELECT from_page_id, to_page_id FROM links
        WHERE (from_page_id = ANY($1::int[]) AND to_page_id = ANY($2::int[]))
           OR (to_page_id = ANY($1::int[]) AND from_page_id = ANY($2::int[]))`,
      [candidateIds, allLiveInputIds],
    );
    const candSet = new Set(candidateIds);
    for (const l of linkRows) {
      const f = Number(l.from_page_id), t = Number(l.to_page_id);
      if (candSet.has(f)) {
        const s = linkedInputsByPage.get(f) ?? new Set<number>();
        s.add(t);
        linkedInputsByPage.set(f, s);
      }
      if (candSet.has(t)) {
        const s = linkedInputsByPage.get(t) ?? new Set<number>();
        s.add(f);
        linkedInputsByPage.set(t, s);
      }
    }
  }

  // Pages carrying any fact whose fingerprint matches an explicit fact_purges tombstone.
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
      WHERE p.id = ANY($1::int[])`,
    [candidateIds],
  );
  const pagesWithFactPurgeConflict = new Set(factConflictRows.map(r => Number(r.page_id)));

  // Count own non-purged facts & takes hidden alongside each candidate page.
  const ownFactCounts = await db.executeRaw<{ page_id: number | string; n: number }>(
    `SELECT p.id AS page_id, count(DISTINCT f.id)::int AS n
       FROM pages p
       JOIN needs_rederive pn ON pn.derived_table = 'pages' AND pn.derived_id = p.id::text
       JOIN facts f
         ON f.source_id = p.source_id
        AND (f.source_markdown_slug = p.slug OR (f.source_markdown_slug IS NULL AND f.entity_slug = p.slug))
        AND f.expired_at IS NOT NULL
       JOIN needs_rederive fn
         ON fn.derived_table = 'facts'
        AND fn.derived_id = f.id::text
        AND (fn.reason LIKE 'page purge%' OR fn.reason LIKE 'retention purge%')
      WHERE p.id = ANY($1::int[])
        AND ((pn.request_id IS NOT NULL AND fn.request_id = pn.request_id) OR f.expired_at = pn.marked_at OR fn.marked_at = pn.marked_at)
        AND NOT EXISTS (
          SELECT 1 FROM fact_purges fp
           WHERE fp.source_id = f.source_id
             AND fp.fact_hash = gbrain_fact_fingerprint(f.fact)
             AND fp.subject IN ('*', p.slug, COALESCE(f.entity_slug, '*'))
        )
      GROUP BY p.id`,
    [candidateIds],
  );
  const ownFactsMap = new Map(ownFactCounts.map(r => [Number(r.page_id), Number(r.n)]));

  const ownTakeCounts = await db.executeRaw<{ page_id: number | string; n: number }>(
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
        AND NOT EXISTS (
          SELECT 1 FROM take_purges tp
           WHERE tp.source_id = p.source_id
             AND tp.claim_hash = gbrain_fact_fingerprint(t.claim)
        )
      GROUP BY p.id`,
    [candidateIds],
  );
  const ownTakesMap = new Map(ownTakeCounts.map(r => [Number(r.page_id), Number(r.n)]));

  const restorable: RestorableHiddenDerivedPage[] = [];
  for (const row of candidates) {
    const pid = Number(row.id);
    if (pagesWithFactPurgeConflict.has(pid)) {
      kept.explicit_purge_held++;
      continue;
    }
    let bodyText = `${row.compiled_truth ?? ''}\n${row.timeline ?? ''}`;
    if (row.body_storage === 'segmented') {
      if (Number(row.body_bytes ?? 0) > PAGE_MAX_BYTES) {
        kept.explicit_purge_held++;
        continue;
      }
      const mat = await materializeSegmentedBody(db, pid, row.source_id);
      bodyText = `${mat.compiled_truth ?? ''}\n${mat.timeline ?? ''}`;
    }
    const combined = [row.title ?? '', bodyText, row.frontmatter ? JSON.stringify(row.frontmatter) : ''].join('\n');
    const srcPurged = purgedSlugsBySource.get(row.source_id);
    if (srcPurged && mentionsPurgedSlug(combined, srcPurged.slugs, srcPurged.basenames)) {
      kept.explicit_purge_held++;
      continue;
    }
    const liveInputs = liveInputsByPage.get(pid) ?? [];
    if (row.mark_request_id && explicitRequestIds.has(row.mark_request_id)) {
      const linkedSet = linkedInputsByPage.get(pid);
      const hasLinkedLive = linkedSet ? liveInputs.some(li => linkedSet.has(li.id)) : false;
      const citedLive = hasLinkedLive ? new Set(['_linked']) : extractCitedSlugs(combined, liveInputs.map(li => li.slug));
      if (citedLive.size === 0) {
        kept.explicit_purge_held++;
        continue;
      }
    }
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
      live_inputs: liveInputs.length,
      own_facts_restorable: ownFactsMap.get(pid) ?? 0,
      own_takes_restorable: ownTakesMap.get(pid) ?? 0,
    });
  }

  return { restorable, kept };
}

/**
 * Clear the stale `needs_rederive` mark on `page` and restore its own non-purged
 * expired facts and deactivated takes inside an active transaction.
 */
export async function clearHiddenDerivedPageMarks(
  tx: BrainEngine,
  page: Pick<RestorableHiddenDerivedPage, 'id' | 'source_id' | 'slug'>,
): Promise<{ cleared_rederive: boolean; restored_facts: number; restored_takes: number }> {
  // Join needs_rederive for the page directly in SQL before deleting it so microsecond timestamps match identically on Postgres and PGLite.
  const pageIdText = String(page.id);
  const restoredFacts = await tx.executeRaw<{ id: number | string }>(
    `WITH target_facts AS (
       SELECT f.id
         FROM needs_rederive pn
         JOIN facts f
           ON f.source_id = $1
          AND (f.source_markdown_slug = $2 OR (f.source_markdown_slug IS NULL AND f.entity_slug = $2))
          AND f.expired_at IS NOT NULL
         JOIN needs_rederive fn
           ON fn.derived_table = 'facts'
          AND fn.derived_id = f.id::text
          AND (fn.reason LIKE 'page purge%' OR fn.reason LIKE 'retention purge%')
        WHERE pn.derived_table = 'pages'
          AND pn.derived_id = $3::text
          AND (pn.reason LIKE 'page purge%' OR pn.reason LIKE 'retention purge%')
          AND ((pn.request_id IS NOT NULL AND fn.request_id = pn.request_id) OR f.expired_at = pn.marked_at OR fn.marked_at = pn.marked_at)
          AND NOT EXISTS (
            SELECT 1 FROM fact_purges fp
             WHERE fp.source_id = f.source_id
               AND fp.fact_hash = gbrain_fact_fingerprint(f.fact)
               AND fp.subject IN ('*', $2, COALESCE(f.entity_slug, '*'))
          )
     ),
     revived AS (
       UPDATE facts SET expired_at = NULL WHERE id IN (SELECT id FROM target_facts) RETURNING id
     ),
     cleared AS (
       DELETE FROM needs_rederive WHERE derived_table = 'facts' AND derived_id IN (SELECT id::text FROM revived)
     )
     SELECT id FROM revived`,
    [page.source_id, page.slug, pageIdText],
  );

  const restoredTakes = await tx.executeRaw<{ id: number | string }>(
    `WITH target_takes AS (
       SELECT t.id
         FROM needs_rederive pn
         JOIN takes t
           ON t.page_id = $1
          AND t.active = false
         JOIN needs_rederive tn
           ON tn.derived_table = 'takes'
          AND tn.derived_id = t.id::text
          AND (tn.reason LIKE 'page purge%' OR tn.reason LIKE 'retention purge%')
        WHERE pn.derived_table = 'pages'
          AND pn.derived_id = $2::text
          AND (pn.reason LIKE 'page purge%' OR pn.reason LIKE 'retention purge%')
          AND ((pn.request_id IS NOT NULL AND tn.request_id = pn.request_id) OR tn.marked_at = pn.marked_at)
          AND NOT EXISTS (
            SELECT 1 FROM take_purges tp
             WHERE tp.source_id = $3
               AND tp.claim_hash = gbrain_fact_fingerprint(t.claim)
          )
     ),
     revived AS (
       UPDATE takes SET active = true WHERE id IN (SELECT id FROM target_takes) RETURNING id
     ),
     cleared AS (
       DELETE FROM needs_rederive WHERE derived_table = 'takes' AND derived_id IN (SELECT id::text FROM revived)
     )
     SELECT id FROM revived`,
    [page.id, pageIdText, page.source_id],
  );

  const clearedPage = await tx.executeRaw<{ derived_id: string }>(
    `DELETE FROM needs_rederive
      WHERE derived_table = 'pages'
        AND derived_id = $1::text
        AND (reason LIKE 'page purge%' OR reason LIKE 'retention purge%')
      RETURNING derived_id`,
    [pageIdText],
  );

  return {
    cleared_rederive: clearedPage.length > 0,
    restored_facts: restoredFacts.length,
    restored_takes: restoredTakes.length,
  };
}
