/**
 * #12022: Scrub derived facts filed on other entity pages when their source
 * page is purged (explicit `delete_page --purge`, managed/unmanaged retention
 * purge, or restore-time page-purge replay).
 *
 * Without this pass, `hideDerivedRows` only expires the `facts` row and marks
 * `needs_rederive`, leaving the derived claim inside target entity page B's
 * `## Facts` fence and leaving `fact_purges` empty — so the next `extract_facts`
 * run resurrects the erased claim as live.
 *
 * Multi-source / multi-input preservation:
 * - Every derived fact row in the purged page's source is expired, detached
 *   (`row_num = NULL`), and stripped from page B's `## Facts` fence by exact
 *   `(rowNum, claim, visibility)` match so unrelated rows on page B stay intact.
 * - A `fact_purges` tombstone (scoped to page B / entity slug, never over-broad
 *   `'*'` when a slug exists) is written ONLY when the derived fact has no
 *   surviving live input in `derivation_inputs` AND no other active non-purged,
 *   non-derived fact row holds the same claim under that subject.
 */
import type { BrainEngine } from '../engine.ts';
import { opError } from '../ops/contract.ts';
import { contentHash, rowToPage } from '../utils.ts';
import { escapeFenceCell } from '../fence-shared.ts';
import { createPageVersion } from '../page-state/versions.ts';
import { rebuildPendingPageProjections } from '../page-state/projections.ts';
import { buildSegmentedProjection } from '../page-body/projection.ts';
import { rewriteLiveSegmentedFences } from '../page-body/segment-rewrite.ts';
import { recordDerivationPurge } from '../page-body/segment-derive.ts';
import { scrubCapturedPages } from '../persistence/capture-scrub.ts';
import { clearRebuildableCache } from '../persistence/rebuildable-cache.ts';
import { assertHeldPageKeys } from '../page-state/guards.ts';
import { withPageTierKept } from '../trust/fence-append.ts';
import { bumpWithdrawalVersion } from '../context/withdrawal-version.ts';
import { outcomeMarkerSql } from './audit-sources.ts';
import { derivedRowsFrom, type DerivationRef, type DerivedRow } from './derivation-inputs.ts';
import { dropFactFenceRowsByNumber, dropPurgedFenceRows } from './purge-overlay.ts';
import { assertNoPendingPublication, purgeSegmentStorage, redactPageVersions, stagingsHoldingClaim } from './purge.ts';

export interface DerivedTombstoneEntry {
  fact_hash: string;
  visibility: string;
  subject: string;
}

export interface RewrittenDerivedPage {
  slug: string;
  page_id: number;
  revision: string;
}

export interface DerivedPageScrubResult {
  tombstonedFacts: DerivedTombstoneEntry[];
  tombstonedClaims: string[];
  detachedFactIds: number[];
  rewrittenSlugs: string[];
  unsealedSlugs: string[];
  rewrittenPages: RewrittenDerivedPage[];
  versionsRedacted: number;
  chunksRemoved: number;
}

const EMPTY_SCRUB: DerivedPageScrubResult = {
  tombstonedFacts: [],
  tombstonedClaims: [],
  detachedFactIds: [],
  rewrittenSlugs: [],
  unsealedSlugs: [],
  rewrittenPages: [],
  versionsRedacted: 0,
  chunksRemoved: 0,
};

interface DerivedFactRow {
  id: number | string;
  source_id: string;
  fact: string;
  visibility: string;
  entity_slug: string | null;
  source_markdown_slug: string | null;
  row_num: number | string | null;
  fact_hash: string;
}

/**
 * Same-source live page slugs holding derived facts from `inputs`, excluding
 * `excludeSlugs`. Used at preparation time so `lockPageKeys` locks every
 * target entity page alongside the purged source page (both explicit and
 * retention purges, regardless of belief-ledger state).
 */
export async function listDerivedFactTargetSlugs(
  engine: BrainEngine,
  sourceId: string,
  inputs: readonly DerivationRef[],
  excludeSlugs: ReadonlySet<string> = new Set(),
): Promise<string[]> {
  if (!inputs.length) return [];
  const walk = await derivedRowsFrom(engine, inputs);
  const purgedFacts = new Set(inputs.filter(i => i.table === 'facts').map(i => String(i.id)));
  const factIds = walk.rows
    .filter(r => r.table === 'facts' && !purgedFacts.has(r.id) && /^\d+$/.test(r.id))
    .map(r => Number(r.id));
  if (!factIds.length) return [];
  const rows = await engine.executeRaw<{ slug: string }>(
    `SELECT DISTINCT f.source_markdown_slug AS slug
       FROM facts f
       JOIN pages p ON p.source_id = f.source_id AND p.slug = f.source_markdown_slug AND p.deleted_at IS NULL
      WHERE f.source_id = $1
        AND f.id = ANY($2::bigint[])
        AND f.source_markdown_slug IS NOT NULL
        AND NOT ${outcomeMarkerSql('f')}
      ORDER BY f.source_markdown_slug`,
    [sourceId, factIds],
  );
  return rows.map(r => r.slug).filter(slug => !excludeSlugs.has(slug));
}

function subjectsForDerivedFact(row: DerivedFactRow): string[] {
  const subjects: string[] = [];
  if (row.entity_slug) subjects.push(row.entity_slug);
  if (row.source_markdown_slug && !subjects.includes(row.source_markdown_slug)) {
    subjects.push(row.source_markdown_slug);
  }
  return subjects.length ? subjects : ['*'];
}

export interface ScrubDerivedPageFactsOpts {
  sourceId: string;
  excludeSlugs: ReadonlySet<string>;
  purgedInputs: readonly DerivationRef[];
  derivedRows: readonly DerivedRow[];
  requestId: string | null;
  actor: string;
  reason: string;
  redactVersions: boolean;
  createVersion?: boolean;
  checkPendingPublication?: boolean;
  requireHeldPageKeys?: boolean;
}

/**
 * Strip and tombstone derived facts filed on other entity pages of `sourceId`.
 * Runs inside the purge transaction alongside `hideDerivedRows`.
 */
export async function scrubDerivedPageFacts(
  tx: BrainEngine,
  opts: ScrubDerivedPageFactsOpts,
): Promise<DerivedPageScrubResult> {
  const derivedFactIds = opts.derivedRows
    .filter(r => r.table === 'facts' && /^\d+$/.test(r.id))
    .map(r => Number(r.id));
  if (!derivedFactIds.length) return { ...EMPTY_SCRUB };

  const facts = await tx.executeRaw<DerivedFactRow>(
    `SELECT f.id, f.source_id, f.fact, f.visibility, f.entity_slug, f.source_markdown_slug, f.row_num,
            gbrain_fact_fingerprint(f.fact) AS fact_hash
       FROM facts f
      WHERE f.source_id = $1
        AND f.id = ANY($2::bigint[])
        AND NOT ${outcomeMarkerSql('f')}
      ORDER BY f.source_markdown_slug NULLS LAST, f.row_num NULLS LAST, f.id`,
    [opts.sourceId, derivedFactIds],
  );
  if (!facts.length) return { ...EMPTY_SCRUB };

  const allDerivedIds = facts.map(f => Number(f.id));
  const purgedInputKeys = opts.purgedInputs.map(i => `${i.table}:${i.id}`);
  const excludedFactIds = [
    ...new Set([
      ...allDerivedIds,
      ...opts.purgedInputs.filter(i => i.table === 'facts' && /^\d+$/.test(String(i.id))).map(i => Number(i.id)),
    ]),
  ];

  // 1. Multi-input check: keep fact_purges clear when a derived fact still has a live surviving input
  //    (excluding the self-edge to the fact's own host page recorded by fence projection).
  const survivingInputRows = await tx.executeRaw<{ derived_id: string }>(
    `SELECT DISTINCT d.derived_id
       FROM derivation_inputs d
      WHERE d.derived_table = 'facts'
        AND d.derived_id = ANY($1::text[])
        AND NOT ((d.input_table || ':' || d.input_id) = ANY($2::text[]))
        AND NOT (
          d.input_table = 'pages' AND d.input_id ~ '^(0|[1-9][0-9]{0,17})$'
          AND EXISTS (
            SELECT 1 FROM facts df
            JOIN pages hp ON hp.source_id = df.source_id AND hp.slug = df.source_markdown_slug
           WHERE df.id::text = d.derived_id AND hp.id = d.input_id::bigint
          )
        )
        AND (
          (d.input_table = 'pages' AND d.input_id ~ '^(0|[1-9][0-9]{0,17})$'
            AND EXISTS (
              SELECT 1 FROM pages p
               WHERE p.id = d.input_id::bigint AND p.deleted_at IS NULL
                 AND NOT EXISTS (SELECT 1 FROM needs_rederive nr WHERE nr.derived_table = 'pages' AND nr.derived_id = p.id::text AND nr.reason <> 'input_lowered')
            ))
          OR (d.input_table = 'facts' AND d.input_id ~ '^(0|[1-9][0-9]{0,17})$'
            AND EXISTS (
              SELECT 1 FROM facts f
               WHERE f.id = d.input_id::bigint AND f.expired_at IS NULL
                 AND NOT EXISTS (SELECT 1 FROM needs_rederive nr WHERE nr.derived_table = 'facts' AND nr.derived_id = f.id::text AND nr.reason <> 'input_lowered')
            ))
          OR (d.input_table = 'takes' AND d.input_id ~ '^(0|[1-9][0-9]{0,17})$'
            AND EXISTS (
              SELECT 1 FROM takes t
               WHERE t.id = d.input_id::bigint AND t.active = true
                 AND NOT EXISTS (SELECT 1 FROM needs_rederive nr WHERE nr.derived_table = 'takes' AND nr.derived_id = t.id::text AND nr.reason <> 'input_lowered')
            ))
          OR (d.input_table NOT IN ('pages', 'facts', 'takes'))
        )`,
    [allDerivedIds.map(String), purgedInputKeys],
  );
  const hasSurvivingInput = new Set(survivingInputRows.map(r => Number(r.derived_id)));

  // 2. Duplicate independent claim check: never write a tombstone that would wipe a live non-purged copy.
  const candidateEntries = facts
    .filter(f => !hasSurvivingInput.has(Number(f.id)))
    .flatMap(f => subjectsForDerivedFact(f).map(subject => ({
      id: Number(f.id),
      visibility: f.visibility,
      subject,
      fact_hash: f.fact_hash,
    })));
  const collidingIds = new Set<number>();
  if (candidateEntries.length) {
    const collisions = await tx.executeRaw<{ id: number }>(
      `WITH c AS MATERIALIZED (
        SELECT id, visibility, subject, fact_hash
          FROM jsonb_to_recordset($2::text::jsonb) AS x(id bigint, visibility text, subject text, fact_hash text)
      )
      SELECT DISTINCT c.id
        FROM c
        JOIN facts other
          ON other.source_id = $1
         AND other.visibility = c.visibility
         AND gbrain_fact_fingerprint(other.fact) = c.fact_hash
         AND other.expired_at IS NULL
         AND NOT (other.id = ANY($3::bigint[]))
         AND NOT ${outcomeMarkerSql('other')}
         AND NOT EXISTS (SELECT 1 FROM needs_rederive nr WHERE nr.derived_table = 'facts' AND nr.derived_id = other.id::text AND nr.reason <> 'input_lowered')
         AND (c.subject = '*' OR other.entity_slug = c.subject OR other.source_markdown_slug = c.subject)`,
      [opts.sourceId, JSON.stringify(candidateEntries), excludedFactIds],
    );
    for (const row of collisions) collidingIds.add(Number(row.id));
  }

  // 3. Target live pages B in this source holding any of these derived facts.
  const targetSlugs = [...new Set(
    facts
      .map(f => f.source_markdown_slug)
      .filter((s): s is string => !!s && !opts.excludeSlugs.has(s)),
  )].sort();

  const liveTargets = targetSlugs.length
    ? await tx.executeRaw<Record<string, unknown>>(
        `SELECT p.*, COALESCE((SELECT jsonb_agg(t.tag ORDER BY t.tag) FROM tags t WHERE t.page_id = p.id), '[]'::jsonb) AS purge_tags
           FROM pages p
          WHERE p.source_id = $1 AND p.slug = ANY($2::text[]) AND p.deleted_at IS NULL
          ORDER BY p.slug`,
        [opts.sourceId, targetSlugs],
      )
    : [];

  if (liveTargets.length) {
    const targetRefs = liveTargets.map(r => ({ sourceId: opts.sourceId, slug: String(r.slug) }));
    if (opts.requireHeldPageKeys) {
      try {
        assertHeldPageKeys(tx, targetRefs);
      } catch {
        throw opError(
          'revision_conflict',
          'A target page holding derived facts from this purge appeared during preparation, so nothing was purged.',
          `Target page(s) in source ${opts.sourceId} gained derived facts after this purge was prepared; submit the purge again with a new request_id so their page keys are locked.`,
        );
      }
    }
    if (opts.checkPendingPublication && opts.requestId) {
      await assertNoPendingPublication(tx, opts.sourceId, targetRefs, opts.requestId);
    }
  }

  // 4. Insert scoped fact_purges tombstones for single-source non-colliding derived facts.
  const tombstonedKeySet = new Set<string>();
  const tombstonedFacts: DerivedTombstoneEntry[] = [];
  const tombstonedClaimsSet = new Set<string>();
  const tombstonedBySlug = new Map<string, Set<string>>();
  for (const f of facts) {
    const id = Number(f.id);
    if (hasSurvivingInput.has(id) || collidingIds.has(id)) continue;
    tombstonedClaimsSet.add(f.fact);
    if (f.source_markdown_slug) {
      let claims = tombstonedBySlug.get(f.source_markdown_slug);
      if (!claims) { claims = new Set(); tombstonedBySlug.set(f.source_markdown_slug, claims); }
      claims.add(f.fact);
    }
    for (const subject of subjectsForDerivedFact(f)) {
      const k = `${f.visibility}\u0000${subject}\u0000${f.fact_hash}`;
      if (tombstonedKeySet.has(k)) continue;
      tombstonedKeySet.add(k);
      tombstonedFacts.push({ fact_hash: f.fact_hash, visibility: f.visibility, subject });
    }
  }
  if (tombstonedFacts.length) {
    await tx.executeRaw(
      `INSERT INTO fact_purges(source_id, visibility, subject, fact_hash, request_id, actor, reason)
       SELECT $1, r.visibility, r.subject, r.fact_hash, $2::uuid, $3, $4
         FROM jsonb_to_recordset($5::text::jsonb) AS r(visibility text, subject text, fact_hash text)
       ON CONFLICT DO NOTHING`,
      [opts.sourceId, opts.requestId, opts.actor, opts.reason, JSON.stringify(tombstonedFacts)],
    );
  }

  // 5. Expire and detach all affected derived facts in this source so they no longer occupy fence row_nums.
  const detachedRows = await tx.executeRaw<{ id: number }>(
    `UPDATE facts
        SET expired_at = COALESCE(expired_at, now()),
            row_num = NULL
      WHERE source_id = $1 AND id = ANY($2::bigint[])
      RETURNING id`,
    [opts.sourceId, allDerivedIds],
  );
  const detachedFactIds = detachedRows.map(r => Number(r.id));

  // 6. Rewrite target pages B (inline and segmented), dropping only the derived rows.
  const factsBySlug = new Map<string, DerivedFactRow[]>();
  for (const f of facts) {
    if (!f.source_markdown_slug) continue;
    const list = factsBySlug.get(f.source_markdown_slug) ?? [];
    list.push(f);
    factsBySlug.set(f.source_markdown_slug, list);
  }

  const rewrittenSlugs: string[] = [];
  const unsealedSlugs: string[] = [];
  const segmentedIds: number[] = [];
  const inlinePageIds: number[] = [];
  const allTargetPageIds: number[] = [];
  const replacedSegments: Uint8Array[] = [];

  const stripPageText = async (slug: string, text: string): Promise<string> => {
    const pageFacts = factsBySlug.get(slug) ?? [];
    const dropByNum = new Map<number, DerivedFactRow[]>();
    for (const df of pageFacts) {
      if (df.row_num == null) continue;
      const num = Number(df.row_num);
      const list = dropByNum.get(num) ?? [];
      list.push(df);
      dropByNum.set(num, list);
    }
    let next = dropByNum.size
      ? dropFactFenceRowsByNumber(text, row => {
          const candidates = dropByNum.get(row.rowNum);
          if (!candidates) return true;
          return !candidates.some(df => df.fact === row.claim && df.visibility === row.visibility);
        })
      : text;
    if (tombstonedBySlug.has(slug)) {
      next = await dropPurgedFenceRows(tx, opts.sourceId, next, slug);
    }
    return next;
  };

  for (const row of liveTargets) {
    const pageId = Number(row.id);
    const slug = String(row.slug);
    allTargetPageIds.push(pageId);

    if (row.body_storage === 'segmented') {
      segmentedIds.push(pageId);
      const preimage = opts.createVersion !== false ? await tx.readPageSnapshot(slug, { sourceId: opts.sourceId, includeDeleted: true }) : null;
      const done = await rewriteLiveSegmentedFences(tx, pageId, fence => stripPageText(slug, fence));
      if (!done) continue;
      if (preimage) await createPageVersion(tx, slug, opts.sourceId, preimage);
      rewrittenSlugs.push(slug);
      replacedSegments.push(...done.replaced);
      if (!done.sealed) unsealedSlugs.push(slug);
      continue;
    }

    const page = rowToPage(row);
    const compiled = await stripPageText(slug, page.compiled_truth);
    const timeline = await stripPageText(slug, page.timeline ?? '');
    if (compiled === page.compiled_truth && timeline === (page.timeline ?? '')) continue;
    if (opts.createVersion !== false) {
      const preimage = await tx.readPageSnapshot(slug, { sourceId: opts.sourceId, includeDeleted: true });
      if (preimage) await createPageVersion(tx, slug, opts.sourceId, preimage);
    }
    const hash = contentHash({ ...page, compiled_truth: compiled, timeline, tags: row.purge_tags as string[] });
    await withPageTierKept(tx, { sourceId: opts.sourceId, slug }, () =>
      tx.executeRaw(
        `UPDATE pages
            SET compiled_truth = $3,
                timeline = $4,
                content_hash = $5,
                updated_at = now(),
                text_projection_revision = NULL,
                embedding_signature = NULL
          WHERE source_id = $1 AND id = $2`,
        [opts.sourceId, pageId, compiled, timeline, hash],
      ),
    );
    inlinePageIds.push(pageId);
    rewrittenSlugs.push(slug);
  }

  let chunksRemoved = 0;
  let versionsRedacted = 0;
  const tombstonedClaims = [...tombstonedClaimsSet];

  if (allTargetPageIds.length) {
    await scrubCapturedPages(tx, opts.sourceId, liveTargets.map(r => String(r.slug)), allTargetPageIds);
    if (inlinePageIds.length) {
      const gone = await tx.executeRaw(
        `WITH gone AS (DELETE FROM content_chunks WHERE page_id = ANY($1::integer[]) RETURNING page_id),
          unsealed AS (UPDATE pages SET text_projection_revision = NULL WHERE id IN (SELECT page_id FROM gone) AND text_projection_revision IS NOT NULL)
         SELECT 1 FROM gone`,
        [inlinePageIds],
      );
      chunksRemoved = gone.length;
    }

    if (opts.redactVersions && tombstonedClaims.length) {
      const segSet = new Set<number>(segmentedIds);
      const replaced = [...replacedSegments];
      for (const claim of tombstonedClaims) {
        const claimPageIds = liveTargets
          .filter(r => tombstonedBySlug.get(String(r.slug))?.has(claim))
          .map(r => Number(r.id));
        if (!claimPageIds.length) continue;
        const versions = await redactPageVersions(tx, opts.sourceId, claim, claimPageIds);
        versionsRedacted += versions.redacted;
        for (const id of versions.segmentedPages) segSet.add(id);
        replaced.push(...versions.replaced);
        if (opts.requestId && segSet.size) {
          const staged = await stagingsHoldingClaim(tx, opts.sourceId, claim);
          await purgeSegmentStorage(tx, opts.sourceId, claim, staged, [...segSet], replaced, opts.requestId);
          await recordDerivationPurge(tx, opts.requestId, opts.sourceId, claimPageIds, [claim, escapeFenceCell(claim)]).catch(() => undefined);
        }
      }
    }
    if (rewrittenSlugs.length || tombstonedFacts.length) {
      await clearRebuildableCache(tx, 'query_cache');
    }
  } else if (tombstonedFacts.length) {
    await clearRebuildableCache(tx, 'query_cache');
  }

  const rewrittenPages: RewrittenDerivedPage[] = rewrittenSlugs.length
    ? (await tx.executeRaw<{ id: number; slug: string; knowledge_revision: string }>(
        `SELECT id, slug, knowledge_revision::text AS knowledge_revision
           FROM pages
          WHERE source_id = $1 AND slug = ANY($2::text[]) AND deleted_at IS NULL
          ORDER BY slug`,
        [opts.sourceId, rewrittenSlugs],
      )).map(p => ({ slug: p.slug, page_id: Number(p.id), revision: p.knowledge_revision }))
    : [];

  return {
    tombstonedFacts,
    tombstonedClaims,
    detachedFactIds,
    rewrittenSlugs,
    unsealedSlugs,
    rewrittenPages,
    versionsRedacted,
    chunksRemoved,
  };
}

/** Post-commit rebuild of inline chunks and unsealed segmented projections for scrubbed derived target pages. */
export async function rebuildScrubbedDerivedPages(
  engine: BrainEngine,
  sourceId: string,
  rewrittenSlugs: readonly string[],
  unsealedSlugs: readonly string[] = [],
): Promise<void> {
  if (!rewrittenSlugs.length && !unsealedSlugs.length) return;
  bumpWithdrawalVersion();
  for (let start = 0; start < rewrittenSlugs.length; start += 100) {
    await rebuildPendingPageProjections(engine, 100, {
      pages: { sourceId, slugs: rewrittenSlugs.slice(start, start + 100) },
    }).catch(() => undefined);
  }
  for (const slug of unsealedSlugs) {
    await buildSegmentedProjection(engine, { sourceId, slug }).catch(() => undefined);
  }
}
