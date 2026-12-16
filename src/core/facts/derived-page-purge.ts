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
import { escapeFenceCell } from '../fence-shared.ts';
import { rebuildPendingPageProjections } from '../page-state/projections.ts';
import { buildSegmentedProjection } from '../page-body/projection.ts';
import { recordDerivationPurge } from '../page-body/segment-derive.ts';
import { clearRebuildableCache } from '../persistence/rebuildable-cache.ts';
import { assertHeldPageKeys } from '../page-state/guards.ts';
import { bumpWithdrawalVersion } from '../context/withdrawal-version.ts';
import { outcomeMarkerSql } from './audit-sources.ts';
import { derivedRowsFrom, type DerivationRef, type DerivedRow } from './derivation-inputs.ts';
import { dropFactFenceRowsByNumber, dropPurgedFenceRows } from './purge-overlay.ts';
import { assertNoPendingPublication, purgeSegmentStorage, redactPageVersions, rewritePageBodies, stagingsHoldingClaim } from './purge.ts';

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

interface LiveTargetRef {
  page_id: number;
  slug: string;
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

/** Derived fact ids that still have a live surviving input (excluding host-page self-edges and trust-only marks). */
async function findSurvivingMultiInputFactIds(
  tx: BrainEngine,
  allDerivedIds: readonly number[],
  purgedInputKeys: readonly string[],
): Promise<Set<number>> {
  const rows = await tx.executeRaw<{ derived_id: string }>(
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
    [allDerivedIds.map(String), [...purgedInputKeys]],
  );
  return new Set(rows.map(r => Number(r.derived_id)));
}

/** Derived fact ids whose claim collides with an independent active non-purged copy under the same subject. */
async function findCollidingClaimFactIds(
  tx: BrainEngine,
  sourceId: string,
  facts: readonly DerivedFactRow[],
  hasSurvivingInput: ReadonlySet<number>,
  excludedFactIds: readonly number[],
): Promise<Set<number>> {
  const candidateEntries = facts
    .filter(f => !hasSurvivingInput.has(Number(f.id)))
    .flatMap(f => subjectsForDerivedFact(f).map(subject => ({
      id: Number(f.id),
      visibility: f.visibility,
      subject,
      fact_hash: f.fact_hash,
    })));
  const collidingIds = new Set<number>();
  if (!candidateEntries.length) return collidingIds;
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
    [sourceId, JSON.stringify(candidateEntries), [...excludedFactIds]],
  );
  for (const row of collisions) collidingIds.add(Number(row.id));
  return collidingIds;
}

/** Redact retained versions and segment storage for tombstoned derived claims on target pages. */
async function redactDerivedTargetVersions(
  tx: BrainEngine,
  opts: ScrubDerivedPageFactsOpts,
  liveTargets: readonly LiveTargetRef[],
  tombstonedClaims: readonly string[],
  tombstonedBySlug: ReadonlyMap<string, ReadonlySet<string>>,
  segmentedIds: readonly number[],
  replacedSegments: readonly Uint8Array[],
): Promise<number> {
  if (!opts.redactVersions || !tombstonedClaims.length) return 0;
  let versionsRedacted = 0;
  const segSet = new Set<number>(segmentedIds);
  const replaced = [...replacedSegments];
  for (const claim of tombstonedClaims) {
    const claimPageIds = liveTargets
      .filter(r => tombstonedBySlug.get(r.slug)?.has(claim))
      .map(r => r.page_id);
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
  return versionsRedacted;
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

  const hasSurvivingInput = await findSurvivingMultiInputFactIds(tx, allDerivedIds, purgedInputKeys);
  const collidingIds = await findCollidingClaimFactIds(tx, opts.sourceId, facts, hasSurvivingInput, excludedFactIds);

  const targetSlugs = [...new Set(
    facts.map(f => f.source_markdown_slug).filter((s): s is string => !!s && !opts.excludeSlugs.has(s)),
  )].sort();

  const liveTargets: LiveTargetRef[] = targetSlugs.length
    ? (await tx.executeRaw<{ id: number; slug: string }>(
        `SELECT id, slug FROM pages WHERE source_id = $1 AND slug = ANY($2::text[]) AND deleted_at IS NULL ORDER BY slug`,
        [opts.sourceId, targetSlugs],
      )).map(r => ({ page_id: Number(r.id), slug: String(r.slug) }))
    : [];

  if (liveTargets.length) {
    const targetRefs = liveTargets.map(r => ({ sourceId: opts.sourceId, slug: r.slug }));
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

  const detachedRows = await tx.executeRaw<{ id: number }>(
    `UPDATE facts
        SET expired_at = COALESCE(expired_at, now()),
            row_num = NULL
      WHERE source_id = $1 AND id = ANY($2::bigint[])
      RETURNING id`,
    [opts.sourceId, allDerivedIds],
  );
  const detachedFactIds = detachedRows.map(r => Number(r.id));

  const factsBySlug = new Map<string, DerivedFactRow[]>();
  for (const f of facts) {
    if (!f.source_markdown_slug) continue;
    const list = factsBySlug.get(f.source_markdown_slug) ?? [];
    list.push(f);
    factsBySlug.set(f.source_markdown_slug, list);
  }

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

  const body = await rewritePageBodies(tx, opts.sourceId, liveTargets, {
    strip: stripPageText,
    createVersion: opts.createVersion,
  });

  let chunksRemoved = 0;
  let versionsRedacted = 0;
  const tombstonedClaims = [...tombstonedClaimsSet];
  if (liveTargets.length) {
    const segmentedSet = new Set(body.segmented);
    const rewrittenSet = new Set(body.rewritten);
    const inlinePageIds = liveTargets.filter(r => rewrittenSet.has(r.slug) && !segmentedSet.has(r.page_id)).map(r => r.page_id);
    if (inlinePageIds.length) {
      const gone = await tx.executeRaw(
        `WITH gone AS (DELETE FROM content_chunks WHERE page_id = ANY($1::integer[]) RETURNING page_id),
          unsealed AS (UPDATE pages SET text_projection_revision = NULL WHERE id IN (SELECT page_id FROM gone) AND text_projection_revision IS NOT NULL)
         SELECT 1 FROM gone`,
        [inlinePageIds],
      );
      chunksRemoved = gone.length;
    }
    versionsRedacted = await redactDerivedTargetVersions(
      tx, opts, liveTargets, tombstonedClaims, tombstonedBySlug, body.segmented, body.replaced,
    );
  }
  if (body.rewritten.length || tombstonedFacts.length) {
    await clearRebuildableCache(tx, 'query_cache');
  }

  const rewrittenPages: RewrittenDerivedPage[] = body.rewritten.length
    ? (await tx.executeRaw<{ id: number; slug: string; knowledge_revision: string }>(
        `SELECT id, slug, knowledge_revision::text AS knowledge_revision
           FROM pages
          WHERE source_id = $1 AND slug = ANY($2::text[]) AND deleted_at IS NULL
          ORDER BY slug`,
        [opts.sourceId, body.rewritten],
      )).map(p => ({ slug: p.slug, page_id: Number(p.id), revision: p.knowledge_revision }))
    : [];

  return {
    tombstonedFacts,
    tombstonedClaims,
    detachedFactIds,
    rewrittenSlugs: body.rewritten,
    unsealedSlugs: body.unsealed,
    rewrittenPages,
    versionsRedacted,
    chunksRemoved,
  };
}

/**
 * Queue withdrawal-mirror, embedding, and Git v2 effects for derived entity
 * pages rewritten inside a managed `delete_page --purge` transaction. Upgrades
 * an existing single-file `git` effect with `deleted_target` so both page A's
 * deletion and page B's fence scrub publish cleanly.
 */
export async function queueDerivedPurgeEffects(
  tx: BrainEngine,
  row: { id: string; source_id: string; slug: string },
  targets: readonly RewrittenDerivedPage[],
  retention: boolean,
): Promise<void> {
  if (!targets.length) return;
  const commitNote = retention ? `purge expired page ${row.slug}` : `purge page ${row.slug}`;
  const payload = { version: 2 as const, mode: 'purge' as const, commit_subject: `gbrain: ${commitNote}`, commit_line: commitNote, targets };
  await tx.executeRaw(`INSERT INTO persistence_effects(request_id,kind,data,source_id,source_incarnation,worktree_id)
    SELECT $1::uuid,k.kind,$3::text::jsonb,s.id,s.incarnation,b.worktree_id
    FROM sources s LEFT JOIN persistence_source_bindings b ON b.source_id=s.id AND b.source_incarnation=s.incarnation
    CROSS JOIN (VALUES ('withdrawal-mirror'),('embedding')) AS k(kind)
    WHERE s.id=$2 ON CONFLICT(request_id,kind) DO NOTHING`, [row.id, row.source_id, JSON.stringify(payload)]);
  const [existingGit] = await tx.executeRaw<{ id: string; data: Record<string, unknown> }>(
    "SELECT id::text AS id, data FROM persistence_effects WHERE request_id=$1::uuid AND kind='git'",
    [row.id],
  );
  if (existingGit && typeof existingGit.data?.relative_path === 'string') {
    const deletedTarget = {
      relative_path: existingGit.data.relative_path,
      expected_hash: (existingGit.data.expected_hash as string | null | undefined) ?? null,
      ...(existingGit.data.head_pin !== undefined ? { head_pin: existingGit.data.head_pin } : {}),
      ...(existingGit.data.push_only === true ? { push_only: true } : {}),
    };
    await tx.executeRaw('UPDATE persistence_effects SET data=$2::text::jsonb, updated_at=now() WHERE id=$1::bigint',
      [existingGit.id, JSON.stringify({ ...payload, deleted_target: deletedTarget })]);
  } else if (!existingGit) {
    await tx.executeRaw(`INSERT INTO persistence_effects(request_id,kind,data,source_id,source_incarnation,worktree_id)
      SELECT $1::uuid,'git',$3::text::jsonb,s.id,s.incarnation,b.worktree_id
      FROM sources s LEFT JOIN persistence_source_bindings b ON b.source_id=s.id AND b.source_incarnation=s.incarnation
      WHERE s.id=$2 ON CONFLICT(request_id,kind) DO NOTHING`, [row.id, row.source_id, JSON.stringify(payload)]);
  }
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
