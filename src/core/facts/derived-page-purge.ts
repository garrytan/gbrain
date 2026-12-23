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
import { rethrowCapabilityRefusal } from '../engine-capability-refusal.ts';
import { opError } from '../ops/contract.ts';
import { escapeFenceCell } from '../fence-shared.ts';
import { REDERIVE_READABLE_SQL } from '../eligibility/sql.ts';
import { resolvePageWriteTarget, writePageThrough } from '../write-through.ts';
import { sweepPeopleStores } from '../people/purge.ts';
import { scrubGenerationLedger } from '../generations/ledger-scrub.ts';
import { rebuildPendingPageProjections } from '../page-state/projections.ts';
import { isSegmentedPage } from '../page-body/page-shape.ts';
import { buildSegmentedProjection } from '../page-body/projection.ts';
import { recordDerivationPurge } from '../page-body/segment-derive.ts';
import { CONSUMER_LAPSED_MS } from '../persistence/consumer-heartbeat.ts';
import { jsonBytes, sha256 } from '../persistence/digest.ts';
import { isGitHeadPin, type GitHeadPin } from '../persistence/effect-model.ts';
import { FileBytes, hashFile } from '../persistence/large-file.ts';
import { declarePersistenceProtocol, DERIVED_PAGE_PURGE_GIT_CAPABILITY, DERIVED_PURGE_GIT_CAPABILITY } from '../persistence/protocol.ts';
import { clearRebuildableCache } from '../persistence/rebuildable-cache.ts';
import { assertHeldPageKeys } from '../page-state/guards.ts';
import { bumpWithdrawalVersion } from '../context/withdrawal-version.ts';
import { outcomeMarkerSql } from './audit-sources.ts';
import { derivedRowsFrom, type DerivationRef, type DerivedRow } from './derivation-inputs.ts';
import { extractedFromPageSql } from './gone-page-facts.ts';
import { replaceableFile } from './file-body-guard.ts';
import { dropFactFenceRowsByNumber, dropPurgedFenceRows } from './purge-overlay.ts';
import { assertNoPendingPublication, purgeSegmentStorage, redactPageVersions, rewritePageBodies, stagingsHoldingClaim } from './purge.ts';
import { WITHDRAWAL_LIMITS } from './withdrawal-overlay.ts';

const byCodepoint = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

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

export interface ScrubbedFactMarker {
  rowNum: number | null;
  claim: string;
  visibility: string;
  tombstoned: boolean;
}

/** Text-free identifier of a non-tombstoned derived fence row stripped from target page B. */
export interface StrippedFenceRow {
  row_num: number;
  claim_sha256: string;
  visibility: string;
}

/** Drop scrubbed derived fence rows matching `rows` by `(row_num, sha256(claim))`, ignoring fence/DB visibility drift (GST-2511). */
export function stripMirroredRows(text: string, rows: readonly StrippedFenceRow[] | undefined): string {
  if (!rows?.length) return text;
  return dropFactFenceRowsByNumber(text, row =>
    !rows.some(r => r.row_num === row.rowNum && r.claim_sha256 === sha256(row.claim)));
}

export interface DerivedPageScrubResult {
  tombstonedFacts: DerivedTombstoneEntry[];
  tombstonedFactIds: number[];
  tombstonedClaims: string[];
  tombstonedHashes: string[];
  survivingFactHashes: string[];
  detachedFactIds: number[];
  rewrittenSlugs: string[];
  unsealedSlugs: string[];
  rewrittenPages: RewrittenDerivedPage[];
  strippedRows: Record<string, StrippedFenceRow[]>;
  scrubbedBySlug: Record<string, ScrubbedFactMarker[]>;
  hasDerivationSweep: boolean;
  versionsRedacted: number;
  chunksRemoved: number;
}

const EMPTY_SCRUB: DerivedPageScrubResult = {
  tombstonedFacts: [],
  tombstonedFactIds: [],
  tombstonedClaims: [],
  tombstonedHashes: [],
  survivingFactHashes: [],
  detachedFactIds: [],
  rewrittenSlugs: [],
  unsealedSlugs: [],
  rewrittenPages: [],
  strippedRows: {},
  scrubbedBySlug: {},
  hasDerivationSweep: false,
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

interface TargetPageRef {
  page_id: number;
  slug: string;
  deleted: boolean;
}

/**
 * Page-owned facts, takes, and timeline entries that actually appear as inputs
 * in `derivation_inputs`, bounded at 1000 rows. Filtering by `derivation_inputs`
 * prevents high-activity pages with >1000 historical facts or timeline entries
 * and zero derived references from hitting `withdrawal_capacity`.
 */
export async function readReferencedPageDerivationInputs(
  engine: Pick<BrainEngine, 'executeRaw'>,
  sourceId: string,
  slug: string,
  pageId: number,
  opts: { includeUnfencedAbout?: boolean } = {},
): Promise<{ inputs: DerivationRef[]; truncated: boolean }> {
  const includeUnfencedAbout = opts.includeUnfencedAbout === true;
  const rows = await engine.executeRaw<{ input_table: string; input_id: string }>(
    `SELECT input_table, input_id FROM (
       SELECT 'facts'::text AS input_table, f.id::text AS input_id
         FROM facts f
        WHERE f.source_id = $1
          AND (f.source_markdown_slug = $2 OR ($4::boolean AND f.source_markdown_slug IS NULL AND f.entity_slug = $2) OR ${extractedFromPageSql('f', '$2')})
          AND EXISTS (SELECT 1 FROM derivation_inputs d WHERE d.input_table = 'facts' AND d.input_id = f.id::text)
       UNION ALL
       SELECT 'takes'::text AS input_table, t.id::text AS input_id
         FROM takes t
        WHERE t.page_id = $3
          AND EXISTS (SELECT 1 FROM derivation_inputs d WHERE d.input_table = 'takes' AND d.input_id = t.id::text)
       UNION ALL
       SELECT 'timeline_entries'::text AS input_table, te.id::text AS input_id
         FROM timeline_entries te
        WHERE te.page_id = $3
          AND EXISTS (SELECT 1 FROM derivation_inputs d WHERE d.input_table = 'timeline_entries' AND d.input_id = te.id::text)
     ) refs
     ORDER BY input_table, input_id
     LIMIT 1001`,
    [sourceId, slug, pageId, includeUnfencedAbout],
  );
  const truncated = rows.length > 1000;
  const inputs: DerivationRef[] = rows.slice(0, 1000).map(r => ({
    table: r.input_table,
    id: Number(r.input_id),
  }));
  return { inputs, truncated };
}

async function readDerivedFactSummariesFromRows(
  engine: BrainEngine,
  sourceId: string,
  derivedRows: readonly DerivedRow[],
  purgedFactIds: ReadonlySet<string> = new Set(),
): Promise<Array<{ id: string; slug: string | null; fact: string; has_page: boolean }>> {
  const factIds = derivedRows
    .filter(r => r.table === 'facts' && !purgedFactIds.has(r.id) && /^\d+$/.test(r.id))
    .map(r => Number(r.id));
  if (!factIds.length) return [];
  return engine.executeRaw<{ id: string; slug: string | null; fact: string; has_page: boolean }>(
    `SELECT f.id::text AS id, f.source_markdown_slug AS slug, f.fact, p.id IS NOT NULL AS has_page
       FROM facts f
       LEFT JOIN pages p ON p.source_id = f.source_id AND p.slug = f.source_markdown_slug
      WHERE f.source_id = $1
        AND f.id = ANY($2::bigint[])
        AND NOT ${outcomeMarkerSql('f')}`,
    [sourceId, factIds],
  );
}

/**
 * Filter a derivation walk down to non-outcome `facts` rows belonging to
 * `sourceId`. Unmanaged retention purges scrub only same-source derived facts
 * so cross-source and page-level owner-only lineage stays readable by the owner.
 */
export async function filterSameSourceDerivedFactRows(
  engine: BrainEngine,
  sourceId: string,
  derivedRows: readonly DerivedRow[],
  purgedFactIds: ReadonlySet<string> = new Set(),
): Promise<DerivedRow[]> {
  const rows = await readDerivedFactSummariesFromRows(engine, sourceId, derivedRows, purgedFactIds);
  if (!rows.length) return [];
  const keep = new Set(rows.map(r => r.id));
  return derivedRows.filter(r => r.table === 'facts' && /^\d+$/.test(r.id) && keep.has(String(Number(r.id))));
}

/**
 * Same-source page slugs (live and soft-deleted) holding derived facts from
 * `derivedRows`, excluding `excludeSlugs`, sorted strictly by JS codepoint.
 */
export async function listDerivedFactTargetSlugsFromRows(
  engine: BrainEngine,
  sourceId: string,
  derivedRows: readonly DerivedRow[],
  purgedFactIds: ReadonlySet<string> = new Set(),
  excludeSlugs: ReadonlySet<string> = new Set(),
): Promise<string[]> {
  const rows = await readDerivedFactSummariesFromRows(engine, sourceId, derivedRows, purgedFactIds);
  return [...new Set(rows.filter(r => r.has_page && r.slug && !excludeSlugs.has(r.slug)).map(r => r.slug!))].sort(byCodepoint);
}

/**
 * Same-source page slugs (live and soft-deleted) holding derived facts from
 * `inputs`, excluding `excludeSlugs`. Used at preparation time so `lockPageKeys`
 * locks every target entity page alongside the purged source page (both
 * explicit and retention purges, regardless of belief-ledger state).
 */
export async function listDerivedFactTargetSlugs(
  engine: BrainEngine,
  sourceId: string,
  inputs: readonly DerivationRef[],
  excludeSlugs: ReadonlySet<string> = new Set(),
  opts: { includeUnfencedAbout?: boolean } = {},
): Promise<string[]> {
  if (!inputs.length) return [];
  const pageIds = inputs.filter(i => i.table === 'pages' && /^\d+$/.test(String(i.id))).map(i => Number(i.id));
  const walk = await derivedRowsFrom(engine, inputs, excludeSlugs.size || pageIds.length
    ? { excludeOwnOf: { sourceId, slugs: [...excludeSlugs], pageIds, includeUnfencedAbout: opts.includeUnfencedAbout === true } }
    : {});
  const purgedFacts = new Set(inputs.filter(i => i.table === 'facts').map(i => String(i.id)));
  return listDerivedFactTargetSlugsFromRows(engine, sourceId, walk.rows, purgedFacts, excludeSlugs);
}

/** Dedicated journal-needle budget for derived purge claims so high-fact source pages never crowd out derived claims. */
export const DERIVED_PURGE_NEEDLE_CAP = 32;

/**
 * Trimmed derived fact claims (`>= 8` chars) derived from `inputs` on non-excluded
 * same-source pages or unfenced rows, so historical `persistence_requests` sweeps
 * include derived claims before the purge transaction begins.
 */
export async function readDerivedPurgeClaims(
  engine: BrainEngine,
  sourceId: string,
  inputs: readonly DerivationRef[],
  excludeSlugs: ReadonlySet<string> = new Set(),
  opts: { uncapped?: boolean } = {},
): Promise<{ claims: string[]; truncated: boolean; walkTruncated: boolean }> {
  if (!inputs.length) return { claims: [], truncated: false, walkTruncated: false };
  const pageIds = inputs.filter(i => i.table === 'pages' && /^\d+$/.test(String(i.id))).map(i => Number(i.id));
  const walk = await derivedRowsFrom(engine, inputs, excludeSlugs.size || pageIds.length
    ? { excludeOwnOf: { sourceId, slugs: [...excludeSlugs], pageIds } }
    : {});
  const purgedFacts = new Set(inputs.filter(i => i.table === 'facts').map(i => String(i.id)));
  const rows = await readDerivedFactSummariesFromRows(engine, sourceId, walk.rows, purgedFacts);
  const claims = new Set<string>();
  for (const r of rows) {
    if (r.slug && excludeSlugs.has(r.slug)) continue;
    const trimmed = r.fact.trim();
    if (trimmed.length >= 8) claims.add(trimmed);
  }
  const sorted = [...claims].sort(byCodepoint);
  const truncated = !opts.uncapped && sorted.length > DERIVED_PURGE_NEEDLE_CAP;
  return {
    claims: opts.uncapped ? sorted : sorted.slice(0, DERIVED_PURGE_NEEDLE_CAP),
    truncated,
    walkTruncated: walk.truncated,
  };
}

function subjectsForDerivedFact(row: DerivedFactRow): string[] {
  const subjects: string[] = [];
  if (row.entity_slug) subjects.push(row.entity_slug);
  if (row.source_markdown_slug && !subjects.includes(row.source_markdown_slug)) {
    subjects.push(row.source_markdown_slug);
  }
  return subjects.length ? subjects : ['*'];
}

/**
 * Derived fact ids that still have a verified live surviving input (excluding
 * host-page self-edges, purged pages/inputs, and trust-only marks). Fails closed
 * on unknown input tables and when `needs_rederive` cannot be read.
 */
const notExcludedSlugSql = (alias: string, param: string, unfencedAboutParam: string) =>
  `CASE WHEN ${alias}.source_markdown_slug IS NOT NULL THEN NOT (${alias}.source_markdown_slug = ANY(${param}::text[])) `
  + `WHEN ${unfencedAboutParam}::boolean AND ${alias}.entity_slug IS NOT NULL THEN NOT (${alias}.entity_slug = ANY(${param}::text[])) ELSE TRUE END`;

async function findSurvivingMultiInputFactIds(
  tx: BrainEngine,
  sourceId: string,
  allDerivedIds: readonly number[],
  purgedInputKeys: readonly string[],
  purgedPageIds: readonly number[],
  excludeSlugs: readonly string[],
  excludeUnfencedAbout: boolean,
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
        AND ${REDERIVE_READABLE_SQL}
        AND (
          (d.input_table = 'pages' AND d.input_id ~ '^(0|[1-9][0-9]{0,17})$'
            AND EXISTS (
              SELECT 1 FROM pages p
               WHERE p.id = d.input_id::bigint
                 AND p.deleted_at IS NULL
                 AND NOT (p.id = ANY($3::int[]))
                 AND NOT EXISTS (SELECT 1 FROM needs_rederive nr WHERE nr.derived_table = 'pages' AND nr.derived_id = p.id::text AND nr.reason <> 'input_lowered')
            ))
          OR (d.input_table = 'facts' AND d.input_id ~ '^(0|[1-9][0-9]{0,17})$'
            AND EXISTS (
              SELECT 1 FROM facts f
              LEFT JOIN pages fp ON fp.source_id = f.source_id AND fp.slug = f.source_markdown_slug
               WHERE f.id = d.input_id::bigint
                 AND f.expired_at IS NULL
                 AND (f.source_id <> $5 OR (
                   (${notExcludedSlugSql('f', '$4', '$6')})
                   AND NOT EXISTS (
                     SELECT 1 FROM unnest($4::text[]) AS ex(slug)
                      WHERE ${extractedFromPageSql('f', 'ex.slug')}
                   )
                 ))
                 AND (f.source_markdown_slug IS NULL OR (
                   fp.id IS NOT NULL
                   AND fp.deleted_at IS NULL
                   AND NOT (fp.id = ANY($3::int[]))
                   AND NOT EXISTS (SELECT 1 FROM needs_rederive nrp WHERE nrp.derived_table = 'pages' AND nrp.derived_id = fp.id::text AND nrp.reason <> 'input_lowered')
                 ))
                 AND NOT EXISTS (SELECT 1 FROM needs_rederive nr WHERE nr.derived_table = 'facts' AND nr.derived_id = f.id::text AND nr.reason <> 'input_lowered')
            ))
          OR (d.input_table = 'takes' AND d.input_id ~ '^(0|[1-9][0-9]{0,17})$'
            AND EXISTS (
              SELECT 1 FROM takes t
              JOIN pages tp ON tp.id = t.page_id
               WHERE t.id = d.input_id::bigint
                 AND t.active = true
                 AND tp.deleted_at IS NULL
                 AND NOT (tp.id = ANY($3::int[]))
                 AND NOT EXISTS (SELECT 1 FROM needs_rederive nrp WHERE nrp.derived_table = 'pages' AND nrp.derived_id = tp.id::text AND nrp.reason <> 'input_lowered')
                 AND NOT EXISTS (SELECT 1 FROM needs_rederive nr WHERE nr.derived_table = 'takes' AND nr.derived_id = t.id::text AND nr.reason <> 'input_lowered')
            ))
          OR (d.input_table = 'timeline_entries' AND d.input_id ~ '^(0|[1-9][0-9]{0,17})$'
            AND EXISTS (
              SELECT 1 FROM timeline_entries te
              JOIN pages tp ON tp.id = te.page_id
               WHERE te.id = d.input_id::bigint
                 AND tp.deleted_at IS NULL
                 AND NOT (tp.id = ANY($3::int[]))
                 AND NOT EXISTS (SELECT 1 FROM needs_rederive nrp WHERE nrp.derived_table = 'pages' AND nrp.derived_id = tp.id::text AND nrp.reason <> 'input_lowered')
                 AND NOT EXISTS (SELECT 1 FROM needs_rederive nr WHERE nr.derived_table = 'timeline_entries' AND nr.derived_id = te.id::text AND nr.reason <> 'input_lowered')
            ))
        )`,
    [allDerivedIds.map(String), [...purgedInputKeys], [...purgedPageIds], [...excludeSlugs], sourceId, excludeUnfencedAbout],
  );
  return new Set(rows.map(r => Number(r.derived_id)));
}

/**
 * Derived fact ids whose claim collides with an independent active non-purged
 * copy on a live non-hidden page under the same subject. Fails closed when
 * `needs_rederive` cannot be read.
 */
async function insertDerivedFactPurges(
  tx: BrainEngine,
  opts: Pick<ScrubDerivedPageFactsOpts, 'sourceId' | 'requestId' | 'tombstoneRequestId' | 'actor' | 'reason'>,
  entries: readonly DerivedTombstoneEntry[],
): Promise<void> {
  if (!entries.length) return;
  const tombstoneReqId = opts.tombstoneRequestId !== undefined ? opts.tombstoneRequestId : opts.requestId;
  await tx.executeRaw(
    `INSERT INTO fact_purges(source_id, visibility, subject, fact_hash, request_id, actor, reason)
     SELECT $1, r.visibility, r.subject, r.fact_hash, $2::uuid, $3, $4
       FROM jsonb_to_recordset($5::text::jsonb) AS r(visibility text, subject text, fact_hash text)
     ON CONFLICT DO NOTHING`,
    [opts.sourceId, tombstoneReqId, opts.actor, opts.reason, JSON.stringify(entries)],
  );
}

async function findCollidingClaimFactIds(
  tx: BrainEngine,
  sourceId: string,
  facts: readonly DerivedFactRow[],
  hasSurvivingInput: ReadonlySet<number>,
  excludedFactIds: readonly number[],
  excludeSlugs: readonly string[],
  excludeUnfencedAbout: boolean,
  visibilityOverride?: ReadonlyMap<number, readonly string[]>,
): Promise<Set<number>> {
  const candidateEntries = facts
    .filter(f => !hasSurvivingInput.has(Number(f.id)))
    .flatMap(f => {
      const id = Number(f.id);
      const visibilities = visibilityOverride?.get(id) ?? [f.visibility];
      return visibilities.flatMap(visibility =>
        subjectsForDerivedFact(f).map(subject => ({
          id,
          visibility,
          subject,
          fact_hash: f.fact_hash,
        })),
      );
    });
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
       AND (${notExcludedSlugSql('other', '$4', '$5')})
       AND NOT EXISTS (
         SELECT 1 FROM unnest($4::text[]) AS ex(slug)
          WHERE ${extractedFromPageSql('other', 'ex.slug')}
       )
       AND NOT ${outcomeMarkerSql('other')}
       AND (c.subject = '*' OR other.entity_slug = c.subject OR other.source_markdown_slug = c.subject)
      LEFT JOIN pages op
        ON other.source_markdown_slug IS NOT NULL
       AND op.source_id = other.source_id
       AND op.slug = other.source_markdown_slug
     WHERE ${REDERIVE_READABLE_SQL}
       AND NOT EXISTS (SELECT 1 FROM needs_rederive nr WHERE nr.derived_table = 'facts' AND nr.derived_id = other.id::text AND nr.reason <> 'input_lowered')
       AND (other.source_markdown_slug IS NULL OR (
         op.id IS NOT NULL
         AND op.deleted_at IS NULL
         AND NOT EXISTS (SELECT 1 FROM needs_rederive nrp WHERE nrp.derived_table = 'pages' AND nrp.derived_id = op.id::text AND nrp.reason <> 'input_lowered')
       ))`,
    [sourceId, JSON.stringify(candidateEntries), [...excludedFactIds], [...excludeSlugs], excludeUnfencedAbout],
  );
  for (const row of collisions) collidingIds.add(Number(row.id));
  return collidingIds;
}

/**
 * Redact retained versions and segment storage for tombstoned derived claims on
 * target pages. Records at most one consolidated `page_segment_derivation_purges`
 * row per purge request so multiple tombstoned claims never collide on PK(request_id).
 */
async function redactDerivedTargetVersions(
  tx: BrainEngine,
  opts: ScrubDerivedPageFactsOpts,
  targetPages: readonly TargetPageRef[],
  tombstonedClaims: readonly string[],
  tombstonedBySlug: ReadonlyMap<string, ReadonlySet<string>>,
  segmentedIds: readonly number[],
  replacedSegments: readonly Uint8Array[],
): Promise<{ versionsRedacted: number; hasDerivationSweep: boolean }> {
  const fullClaimSet = new Set(tombstonedClaims);
  const allVersionClaims = [...new Set([
    ...tombstonedClaims,
    ...[...tombstonedBySlug.values()].flatMap(s => [...s]),
  ])];
  if (!opts.redactVersions || !allVersionClaims.length) return { versionsRedacted: 0, hasDerivationSweep: false };
  let versionsRedacted = 0;
  const segSet = new Set<number>(segmentedIds);
  const replaced = [...replacedSegments];
  const allClaimPageIds = new Set<number>();
  const allDerivationClaims = new Set<string>();
  const claimsWithPages: string[] = [];

  for (const claim of allVersionClaims) {
    const claimPageIds = targetPages
      .filter(r => tombstonedBySlug.get(r.slug)?.has(claim))
      .map(r => r.page_id);
    if (!claimPageIds.length) continue;
    claimsWithPages.push(claim);
    for (const pid of claimPageIds) allClaimPageIds.add(pid);
    allDerivationClaims.add(claim);
    allDerivationClaims.add(escapeFenceCell(claim));
    const versions = await redactPageVersions(
      tx, opts.sourceId, claim, claimPageIds, { scopedOnly: !fullClaimSet.has(claim) },
    );
    versionsRedacted += versions.redacted;
    for (const id of versions.segmentedPages) segSet.add(id);
    replaced.push(...versions.replaced);
  }

  let hasDerivationSweep = false;
  if (opts.requestId && claimsWithPages.length) {
    const segList = [...segSet];
    for (const claim of claimsWithPages) {
      const staged = fullClaimSet.has(claim)
        ? await stagingsHoldingClaim(tx, opts.sourceId, claim)
        : { stagings: [], held: [] };
      await purgeSegmentStorage(tx, opts.sourceId, claim, staged, segList, replaced, opts.requestId, { scopedOnly: !fullClaimSet.has(claim) });
    }
    if (segSet.size && opts.recordDerivationSweep !== false && allClaimPageIds.size && allDerivationClaims.size) {
      await recordDerivationPurge(tx, opts.requestId, opts.sourceId, [...allClaimPageIds], [...allDerivationClaims]);
      hasDerivationSweep = true;
    }
  }
  return { versionsRedacted, hasDerivationSweep };
}

export interface ScrubDerivedPageFactsOpts {
  sourceId: string;
  excludeSlugs: ReadonlySet<string>;
  purgedInputs: readonly DerivationRef[];
  purgedPageIds?: readonly number[];
  derivedRows: readonly DerivedRow[];
  requestId: string | null;
  tombstoneRequestId?: string | null;
  actor: string;
  reason: string;
  redactVersions: boolean;
  recordDerivationSweep?: boolean;
  createVersion?: boolean;
  checkPendingPublication?: boolean;
  requireHeldPageKeys?: boolean;
  excludeUnfencedAbout?: boolean;
}

async function findSurvivingFactHashes(
  tx: BrainEngine,
  sourceId: string,
  facts: readonly DerivedFactRow[],
  hasSurvivingInput: ReadonlySet<number>,
  collidingIds: ReadonlySet<number>,
  excludedFactIds: readonly number[],
  excludeSlugs: ReadonlySet<string>,
  deletedTargetSlugs: ReadonlySet<string>,
  excludeUnfencedAbout: boolean,
): Promise<Set<string>> {
  const surviving = new Set<string>();
  const candidates = new Set<string>();
  for (const f of facts) {
    const id = Number(f.id);
    if (hasSurvivingInput.has(id) || collidingIds.has(id)) {
      if (!f.source_markdown_slug || (!excludeSlugs.has(f.source_markdown_slug) && !deletedTargetSlugs.has(f.source_markdown_slug))) {
        surviving.add(f.fact_hash);
      }
    } else {
      candidates.add(f.fact_hash);
    }
  }
  const toCheck = [...candidates].filter(h => !surviving.has(h));
  if (!toCheck.length) return surviving;
  const excludeSlugList = [...excludeSlugs].sort(byCodepoint);
  const rows = await tx.executeRaw<{ fact_hash: string }>(
    `SELECT DISTINCT gbrain_fact_fingerprint(other.fact) AS fact_hash
       FROM facts other
       LEFT JOIN pages op
         ON other.source_markdown_slug IS NOT NULL
        AND op.source_id = other.source_id
        AND op.slug = other.source_markdown_slug
      WHERE other.source_id = $1
        AND gbrain_fact_fingerprint(other.fact) = ANY($2::text[])
        AND other.expired_at IS NULL
        AND NOT (other.id = ANY($3::bigint[]))
        AND (${notExcludedSlugSql('other', '$4', '$5')})
        AND NOT EXISTS (
          SELECT 1 FROM unnest($4::text[]) AS ex(slug)
           WHERE ${extractedFromPageSql('other', 'ex.slug')}
        )
        AND NOT ${outcomeMarkerSql('other')}
        AND (other.source_markdown_slug IS NULL OR (
          op.id IS NOT NULL AND op.deleted_at IS NULL
          AND NOT EXISTS (
            SELECT 1 FROM needs_rederive nrp
             WHERE nrp.derived_table = 'pages'
               AND nrp.derived_id = op.id::text
               AND nrp.reason <> 'input_lowered'
          )
        ))
        AND ${REDERIVE_READABLE_SQL}
        AND NOT EXISTS (
          SELECT 1 FROM needs_rederive nr
           WHERE nr.derived_table = 'facts'
             AND nr.derived_id = other.id::text
             AND nr.reason <> 'input_lowered'
        )`,
    [sourceId, toCheck, excludedFactIds, excludeSlugList, excludeUnfencedAbout],
  );
  for (const r of rows) surviving.add(r.fact_hash);
  return surviving;
}

function planDerivedFactTombstones(
  facts: readonly DerivedFactRow[],
  hasSurvivingInput: ReadonlySet<number>,
  collidingIds: ReadonlySet<number>,
  excludeSlugs: ReadonlySet<string>,
  deletedTargetSlugs: ReadonlySet<string>,
  survivingFactHashes: ReadonlySet<string>,
) {
  const survivingSupportKeys = new Set<string>();
  const survivingWildcardKeys = new Set<string>();
  for (const f of facts) {
    const id = Number(f.id);
    if (!hasSurvivingInput.has(id) && !collidingIds.has(id)) continue;
    if (f.source_markdown_slug && (excludeSlugs.has(f.source_markdown_slug) || deletedTargetSlugs.has(f.source_markdown_slug))) continue;
    survivingWildcardKeys.add(`${f.visibility}\u0000${f.fact_hash}`);
    for (const subject of subjectsForDerivedFact(f)) {
      survivingSupportKeys.add(`${f.visibility}\u0000${subject}\u0000${f.fact_hash}`);
    }
  }
  const hasSurvivingSupport = (visibility: string, subject: string, factHash: string): boolean =>
    survivingSupportKeys.has(`${visibility}\u0000${subject}\u0000${factHash}`)
    || survivingSupportKeys.has(`${visibility}\u0000*\u0000${factHash}`)
    || (subject === '*' && survivingWildcardKeys.has(`${visibility}\u0000${factHash}`));

  const tombstonedKeySet = new Set<string>();
  const tombstonedFacts: DerivedTombstoneEntry[] = [];
  const tombstonedFactIds: number[] = [];
  const tombstonedAnySubjectIds = new Set<number>();
  const suppressedBySurvivingSupport = new Set<number>();
  const tombstonedClaimsSet = new Set<string>();
  const tombstonedHashesSet = new Set<string>();
  const tombstonedBySlug = new Map<string, Set<string>>();
  for (const f of facts) {
    const id = Number(f.id);
    if (hasSurvivingInput.has(id) || collidingIds.has(id)) continue;
    const subjects = subjectsForDerivedFact(f);
    const unsuppressedSubjects = subjects.filter(
      subject => !hasSurvivingSupport(f.visibility, subject, f.fact_hash),
    );
    const pageSubjectSuppressed = !!f.source_markdown_slug && !unsuppressedSubjects.includes(f.source_markdown_slug);
    if (!unsuppressedSubjects.length || pageSubjectSuppressed) {
      suppressedBySurvivingSupport.add(id);
    }
    if (!unsuppressedSubjects.length) continue;
    tombstonedAnySubjectIds.add(id);
    if (unsuppressedSubjects.length === subjects.length) {
      tombstonedFactIds.push(id);
      if (!survivingFactHashes.has(f.fact_hash)) {
        tombstonedClaimsSet.add(f.fact);
        tombstonedHashesSet.add(f.fact_hash);
      }
    }
    if (f.source_markdown_slug && unsuppressedSubjects.includes(f.source_markdown_slug)) {
      let claims = tombstonedBySlug.get(f.source_markdown_slug);
      if (!claims) { claims = new Set(); tombstonedBySlug.set(f.source_markdown_slug, claims); }
      claims.add(f.fact);
    }
    for (const subject of unsuppressedSubjects) {
      const k = `${f.visibility}\u0000${subject}\u0000${f.fact_hash}`;
      if (tombstonedKeySet.has(k)) continue;
      tombstonedKeySet.add(k);
      tombstonedFacts.push({ fact_hash: f.fact_hash, visibility: f.visibility, subject });
    }
  }
  return {
    hasSurvivingSupport,
    tombstonedKeySet,
    tombstonedFacts,
    tombstonedFactIds,
    tombstonedAnySubjectIds,
    suppressedBySurvivingSupport,
    tombstonedClaimsSet,
    tombstonedHashesSet,
    tombstonedBySlug,
  };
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
  if (!derivedFactIds.length) return { ...EMPTY_SCRUB, strippedRows: {}, scrubbedBySlug: {} };

  const excludeSlugList = [...opts.excludeSlugs].sort(byCodepoint);
  const excludeUnfencedAbout = opts.excludeUnfencedAbout === true;
  const facts = await tx.executeRaw<DerivedFactRow>(
    `SELECT f.id, f.source_id, f.fact, f.visibility, f.entity_slug, f.source_markdown_slug, f.row_num,
            gbrain_fact_fingerprint(f.fact) AS fact_hash
       FROM facts f
      WHERE f.source_id = $1
        AND f.id = ANY($2::bigint[])
        AND NOT ${outcomeMarkerSql('f')}
        AND (${notExcludedSlugSql('f', '$3', '$4')})
        AND NOT EXISTS (
          SELECT 1 FROM unnest($3::text[]) AS ex(slug)
           WHERE ${extractedFromPageSql('f', 'ex.slug')}
        )
      ORDER BY f.source_markdown_slug NULLS LAST, f.row_num NULLS LAST, f.id`,
    [opts.sourceId, derivedFactIds, excludeSlugList, excludeUnfencedAbout],
  );
  if (!facts.length) return { ...EMPTY_SCRUB, strippedRows: {}, scrubbedBySlug: {} };

  const allDerivedIds = facts.map(f => Number(f.id));
  const purgedInputKeys = opts.purgedInputs.map(i => `${i.table}:${i.id}`);
  const purgedPageIds = [
    ...new Set([
      ...(opts.purgedPageIds ?? []),
      ...opts.purgedInputs.filter(i => i.table === 'pages' && /^\d+$/.test(String(i.id))).map(i => Number(i.id)),
    ]),
  ];
  const excludedFactIds = [
    ...new Set([
      ...allDerivedIds,
      ...opts.purgedInputs.filter(i => i.table === 'facts' && /^\d+$/.test(String(i.id))).map(i => Number(i.id)),
    ]),
  ];

  const hasSurvivingInput = await findSurvivingMultiInputFactIds(
    tx, opts.sourceId, allDerivedIds, purgedInputKeys, purgedPageIds, excludeSlugList, excludeUnfencedAbout,
  );
  const collidingIds = await findCollidingClaimFactIds(
    tx, opts.sourceId, facts, hasSurvivingInput, excludedFactIds, excludeSlugList, excludeUnfencedAbout,
  );

  const targetSlugs = [...new Set(
    facts.map(f => f.source_markdown_slug).filter((s): s is string => !!s && !opts.excludeSlugs.has(s)),
  )].sort(byCodepoint);

  const rawTargets = targetSlugs.length
    ? await tx.executeRaw<{ id: number; slug: string; deleted: boolean }>(
        `SELECT id, slug, deleted_at IS NOT NULL AS deleted
           FROM pages
          WHERE source_id = $1 AND slug = ANY($2::text[])`,
        [opts.sourceId, targetSlugs],
      )
    : [];
  rawTargets.sort((a, b) => byCodepoint(String(a.slug), String(b.slug)));
  const targetPages: TargetPageRef[] = rawTargets.map(r => ({
    page_id: Number(r.id),
    slug: String(r.slug),
    deleted: r.deleted === true,
  }));
  const deletedTargetSlugs = new Set(targetPages.filter(t => t.deleted).map(t => t.slug));

  if (targetPages.length) {
    const targetRefs = targetPages.map(r => ({ sourceId: opts.sourceId, slug: r.slug }));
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

  const survivingFactHashes = await findSurvivingFactHashes(
    tx, opts.sourceId, facts, hasSurvivingInput, collidingIds, excludedFactIds, opts.excludeSlugs, deletedTargetSlugs, excludeUnfencedAbout,
  );
  const {
    hasSurvivingSupport,
    tombstonedKeySet,
    tombstonedFacts,
    tombstonedFactIds,
    tombstonedAnySubjectIds,
    suppressedBySurvivingSupport,
    tombstonedClaimsSet,
    tombstonedHashesSet,
    tombstonedBySlug,
  } = planDerivedFactTombstones(facts, hasSurvivingInput, collidingIds, opts.excludeSlugs, deletedTargetSlugs, survivingFactHashes);
  await insertDerivedFactPurges(tx, opts, tombstonedFacts);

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
  const scrubbedBySlug: Record<string, ScrubbedFactMarker[]> = {};
  const strippedRows: Record<string, StrippedFenceRow[]> = {};
  for (const f of facts) {
    if (!f.source_markdown_slug) continue;
    const list = factsBySlug.get(f.source_markdown_slug) ?? [];
    list.push(f);
    factsBySlug.set(f.source_markdown_slug, list);
    const tombstoned = tombstonedKeySet.has(`${f.visibility}\u0000${f.source_markdown_slug}\u0000${f.fact_hash}`);
    const rowNum = f.row_num == null ? null : Number(f.row_num);
    const markers = scrubbedBySlug[f.source_markdown_slug] ?? [];
    markers.push({ rowNum, claim: f.fact, visibility: f.visibility, tombstoned });
    scrubbedBySlug[f.source_markdown_slug] = markers;
    if (rowNum != null && !deletedTargetSlugs.has(f.source_markdown_slug)) {
      const stripped = strippedRows[f.source_markdown_slug] ?? [];
      stripped.push({ row_num: rowNum, claim_sha256: sha256(f.fact), visibility: f.visibility });
      strippedRows[f.source_markdown_slug] = stripped;
    }
  }

  // GST-2511: if a stripped fence row had a widened visibility (e.g. fence 'world', DB 'private'),
  // record it so we also tombstone that visibility when uncollided before redacting page_versions.
  const widenedByFactId = new Map<number, { fact: DerivedFactRow; visibilities: Set<string> }>();
  const strippedFactIds = new Set<number>();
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
          const matched = candidates.find(df => df.fact === row.claim);
          if (!matched) return true;
          const id = Number(matched.id);
          strippedFactIds.add(id);
          if (tombstonedAnySubjectIds.has(id) && row.visibility && row.visibility !== matched.visibility) {
            let rec = widenedByFactId.get(id);
            if (!rec) { rec = { fact: matched, visibilities: new Set() }; widenedByFactId.set(id, rec); }
            rec.visibilities.add(row.visibility);
          }
          return false;
        })
      : text;
    if (tombstonedBySlug.has(slug)) {
      next = await dropPurgedFenceRows(tx, opts.sourceId, next, slug);
    }
    return next;
  };

  const body = await rewritePageBodies(tx, opts.sourceId, targetPages, {
    strip: stripPageText,
    createVersion: opts.createVersion,
  });

  if (widenedByFactId.size) {
    const widenedFacts = [...widenedByFactId.values()].map(v => v.fact);
    const visMap = new Map<number, readonly string[]>(
      [...widenedByFactId.entries()].map(([id, v]) => [id, [...v.visibilities]]),
    );
    const widenedColliding = await findCollidingClaimFactIds(
      tx, opts.sourceId, widenedFacts, hasSurvivingInput, excludedFactIds, excludeSlugList, excludeUnfencedAbout, visMap,
    );
    const extraTombstones: DerivedTombstoneEntry[] = [];
    for (const [id, { fact: df, visibilities }] of widenedByFactId) {
      if (widenedColliding.has(id)) continue;
      for (const visibility of visibilities) {
        for (const subject of subjectsForDerivedFact(df)) {
          if (hasSurvivingSupport(visibility, subject, df.fact_hash)) continue;
          const k = `${visibility}\u0000${subject}\u0000${df.fact_hash}`;
          if (tombstonedKeySet.has(k)) continue;
          tombstonedKeySet.add(k);
          const entry: DerivedTombstoneEntry = { fact_hash: df.fact_hash, visibility, subject };
          tombstonedFacts.push(entry);
          extraTombstones.push(entry);
        }
      }
    }
    await insertDerivedFactPurges(tx, opts, extraTombstones);
  }

  // Mark cleanly scrubbed multi-input / colliding derived facts so extract_facts allows
  // legitimate post-purge re-derivation onto a later revision of page B, while legacy or
  // unscrubbed needs_rederive rows stay blocked across repeated extract_facts runs.
  const rewrittenSlugSet = new Set(body.rewritten);
  const scrubbedRederivableIds = facts
    .filter(f => {
      const id = Number(f.id);
      return (hasSurvivingInput.has(id) || collidingIds.has(id) || suppressedBySurvivingSupport.has(id))
        && !!f.source_markdown_slug
        && rewrittenSlugSet.has(f.source_markdown_slug)
        && strippedFactIds.has(id);
    })
    .map(f => String(f.id));
  if (scrubbedRederivableIds.length) {
    await tx.executeRaw(
      `UPDATE needs_rederive
          SET reason = CASE WHEN reason LIKE '%:scrubbed' THEN reason ELSE reason || ':scrubbed' END,
              marked_at = now()
        WHERE source_id = $1
          AND derived_table = 'facts'
          AND derived_id = ANY($2::text[])
          AND reason <> 'input_lowered'`,
      [opts.sourceId, scrubbedRederivableIds],
    );
  }

  let chunksRemoved = 0;
  let versionsRedacted = 0;
  let hasDerivationSweep = false;
  const tombstonedClaims = [...tombstonedClaimsSet].sort(byCodepoint);
  if (targetPages.length) {
    const segmentedSet = new Set(body.segmented);
    const rewrittenSet = new Set(body.rewritten);
    const inlinePageIds = targetPages.filter(r => rewrittenSet.has(r.slug) && !segmentedSet.has(r.page_id)).map(r => r.page_id);
    if (inlinePageIds.length) {
      const gone = await tx.executeRaw(
        `WITH gone AS (DELETE FROM content_chunks WHERE page_id = ANY($1::integer[]) RETURNING page_id),
          unsealed AS (UPDATE pages SET text_projection_revision = NULL WHERE id IN (SELECT page_id FROM gone) AND text_projection_revision IS NOT NULL)
         SELECT 1 FROM gone`,
        [inlinePageIds],
      );
      chunksRemoved = gone.length;
    }
    const redacted = await redactDerivedTargetVersions(
      tx, opts, targetPages, tombstonedClaims, tombstonedBySlug, body.segmented, body.replaced,
    );
    versionsRedacted = redacted.versionsRedacted;
    hasDerivationSweep = redacted.hasDerivationSweep;
  }
  if (body.rewritten.length || tombstonedFacts.length) {
    await clearRebuildableCache(tx, 'query_cache');
  }

  const liveRewrittenSlugs = body.rewritten.filter(slug => !deletedTargetSlugs.has(slug)).sort(byCodepoint);
  const liveUnsealedSlugs = body.unsealed.filter(slug => !deletedTargetSlugs.has(slug)).sort(byCodepoint);
  const rewrittenPages: RewrittenDerivedPage[] = liveRewrittenSlugs.length
    ? (await tx.executeRaw<{ id: number; slug: string; knowledge_revision: string }>(
        `SELECT id, slug, knowledge_revision::text AS knowledge_revision
           FROM pages
          WHERE source_id = $1 AND slug = ANY($2::text[]) AND deleted_at IS NULL`,
        [opts.sourceId, liveRewrittenSlugs],
      ))
        .map(p => ({ slug: String(p.slug), page_id: Number(p.id), revision: String(p.knowledge_revision) }))
        .sort((a, b) => byCodepoint(a.slug, b.slug))
    : [];

  return {
    tombstonedFacts,
    tombstonedFactIds,
    tombstonedClaims,
    tombstonedHashes: [...tombstonedHashesSet].sort(byCodepoint),
    survivingFactHashes: [...survivingFactHashes].sort(byCodepoint),
    detachedFactIds,
    rewrittenSlugs: liveRewrittenSlugs,
    unsealedSlugs: liveUnsealedSlugs,
    rewrittenPages,
    strippedRows,
    scrubbedBySlug,
    hasDerivationSweep,
    versionsRedacted,
    chunksRemoved,
  };
}

/**
 * Queue withdrawal-mirror, embedding, and Git v2 effects for derived entity
 * pages rewritten inside a managed `delete_page --purge` transaction. Upgrades
 * an existing single-file `git` effect with `deleted_target` so both page A's
 * deletion and page B's fence scrub publish cleanly without leaking page A's
 * slug into Git history or `persistence_effects.data`.
 */
/**
 * Verify every active consumer on the worktree owner host supports v2
 * derived-purge Git effects. Runs both in `validate` (before file publication
 * and strict door commits) and inside `purgePageInTransaction` / `afterEffects`.
 */
async function assertWorktreeConsumerCapability(
  tx: BrainEngine,
  worktreeId: string | null | undefined,
  capability: string,
  message: string,
): Promise<void> {
  if (!worktreeId) return;
  const [incapable] = await tx.executeRaw<{ incapable: boolean }>(`SELECT
    EXISTS (SELECT 1 FROM persistence_consumers c JOIN persistence_worktrees w ON w.owner_host_id=c.host_id
      WHERE w.id=$1::uuid AND c.renewed_at>now()-($2::integer*interval '1 millisecond')
        AND NOT COALESCE($3=ANY(c.capabilities),false)) AS incapable`,
    [worktreeId, CONSUMER_LAPSED_MS, capability]);
  if (incapable?.incapable) {
    throw opError(
      'writer_not_quiesced',
      message,
      'Upgrade or stop older gbrain consumers on the canonical owner host, then retry this purge with a new request_id.',
    );
  }
}

export async function assertDerivedPurgeGitConsumers(
  tx: BrainEngine,
  worktreeId: string | null | undefined,
): Promise<void> {
  await assertWorktreeConsumerCapability(tx, worktreeId, DERIVED_PURGE_GIT_CAPABILITY,
    'An active persistence consumer does not support derived-purge Git effects.');
}

/** #13108: verify every active consumer on the owner host supports v2 Git effects with deleted_targets. */
export async function assertDerivedPagePurgeGitConsumers(
  tx: BrainEngine,
  worktreeId: string | null | undefined,
): Promise<void> {
  await assertWorktreeConsumerCapability(tx, worktreeId, DERIVED_PAGE_PURGE_GIT_CAPABILITY,
    'An active persistence consumer does not support multi-file derived-page purge Git effects.');
}

/** Build ordered v2 effect payloads and enforce `WITHDRAWAL_LIMITS` before any Git door commit. */
function buildDerivedPurgeEffectPayloads(
  targets: readonly RewrittenDerivedPage[],
  retention: boolean,
  strippedRows?: Readonly<Record<string, readonly StrippedFenceRow[]>>,
) {
  const deduped = new Map<string, RewrittenDerivedPage>();
  for (const t of targets) deduped.set(t.slug, t);
  const orderedTargets = [...deduped.values()].sort((a, b) => byCodepoint(a.slug, b.slug));
  if (
    orderedTargets.length > WITHDRAWAL_LIMITS.targets
    || Buffer.byteLength(JSON.stringify(orderedTargets), 'utf8') > WITHDRAWAL_LIMITS.targetBytes
  ) {
    throw opError(
      'withdrawal_capacity',
      `Purging this page rewrites more than ${WITHDRAWAL_LIMITS.targets} derived target pages (${orderedTargets.length} matched), the atomic effect bound, so nothing was purged.`,
      'Reduce derived facts referencing this page first (for example, forget or edit derived facts on a subset of entity pages), then retry the purge with a new request_id.',
    );
  }
  const commitNote = retention ? 'purge expired page derived facts' : 'purge derived facts';
  const payload = { version: 2 as const, mode: 'purge' as const, commit_subject: `gbrain: ${commitNote}`, commit_line: commitNote, targets: orderedTargets };
  const targetStripped: Record<string, readonly StrippedFenceRow[]> = {};
  if (strippedRows) {
    for (const t of orderedTargets) {
      if (strippedRows[t.slug]?.length) targetStripped[t.slug] = strippedRows[t.slug]!;
    }
  }
  const mirrorPayload = Object.keys(targetStripped).length ? { ...payload, stripped_rows: targetStripped } : payload;
  return { orderedTargets, payload, mirrorPayload };
}

/**
 * Verify derived-purge effect payloads + completion outcome fit inside the
 * admitted `terminal_reservation` BEFORE `commitThroughDoor` runs.
 */
export function assertDerivedPurgeEffectsFit(
  row: { authority?: unknown; terminal_reservation?: number | string | null },
  targets: readonly RewrittenDerivedPage[],
  retention: boolean,
  strippedRows: Readonly<Record<string, readonly StrippedFenceRow[]>> | undefined,
  outcome: Record<string, unknown>,
  deletedTargetsBytes = 0,
): void {
  if (!targets.length && deletedTargetsBytes <= 0) return;
  const reservation = Number(row.terminal_reservation ?? 0);
  if (!Number.isFinite(reservation) || reservation <= 0) return;
  const gitHeadroom = 2048 + Math.max(0, deletedTargetsBytes);
  let effectsBytes = gitHeadroom + 'git'.length + 1024;
  let targetCount = 0;
  if (targets.length) {
    const { orderedTargets, payload, mirrorPayload } = buildDerivedPurgeEffectPayloads(targets, retention, strippedRows);
    targetCount = orderedTargets.length;
    const payloadBytes = jsonBytes(payload);
    const mirrorBytes = jsonBytes(mirrorPayload);
    effectsBytes =
      (mirrorBytes + 'withdrawal-mirror'.length + 1024)
      + (payloadBytes + 'embedding'.length + 1024)
      + (payloadBytes + gitHeadroom + 'git'.length + 1024);
  }
  const resultBytes = jsonBytes(outcome) + jsonBytes(row.authority) + 4096;
  if (resultBytes + effectsBytes > reservation) {
    throw opError(
      'withdrawal_capacity',
      targetCount > 0
        ? `Purging this page rewrites ${targetCount} derived target pages whose effects exceed this request's reserved receipt budget (${reservation} bytes), so nothing was purged.`
        : `Purging this page removes derived files whose Git effect exceeds this request's reserved receipt budget (${reservation} bytes), so nothing was purged.`,
      'Submit a fresh purge with a new request_id (or reduce derived facts referencing this page first).',
    );
  }
}

/**
 * Record the pre-mirror Git HEAD pin for target page `relPath` on the sibling
 * `git` effect if absent, preserving the oldest pre-mirror pin across retries.
 */
/**
 * Read current DB-side `data->'head_pins'` for a v2 Git effect (optionally locking
 * the row with `FOR UPDATE` inside a transaction) so a claimed Git effect never
 * misses or clobbers pins stamped concurrently by `withdrawal-mirror`.
 */
export async function readFreshGitHeadPins(
  engine: Pick<BrainEngine, 'executeRaw'>,
  effectId: number | string,
  forUpdate = false,
): Promise<Record<string, GitHeadPin> | undefined> {
  const [row] = await engine.executeRaw<{ head_pins: Record<string, unknown> | null }>(
    `SELECT data->'head_pins' AS head_pins FROM persistence_effects WHERE id = $1${forUpdate ? ' FOR UPDATE' : ''}`,
    [effectId],
  );
  if (!row?.head_pins || typeof row.head_pins !== 'object' || Array.isArray(row.head_pins)) return undefined;
  const out: Record<string, GitHeadPin> = {};
  for (const [k, v] of Object.entries(row.head_pins)) {
    if (isGitHeadPin(v)) out[k] = v;
  }
  return Object.keys(out).length ? out : undefined;
}

export async function stampGitEffectHeadPin(
  engine: BrainEngine,
  requestId: string,
  relPath: string,
  pin: GitHeadPin,
): Promise<void> {
  await engine.transaction(async tx => {
    await declarePersistenceProtocol(tx);
    await tx.executeRaw(
      `UPDATE persistence_effects
          SET data = jsonb_set(
                CASE WHEN jsonb_typeof(data->'head_pins') = 'object' THEN data
                     ELSE jsonb_set(data, '{head_pins}', '{}'::jsonb, true) END,
                ARRAY['head_pins', $2],
                $3::text::jsonb,
                true
              ),
              updated_at = now()
        WHERE request_id = $1::uuid
          AND kind = 'git'
          AND NOT COALESCE(jsonb_typeof(data->'head_pins') = 'object' AND (data->'head_pins' ? $2), false)`,
      [requestId, relPath, JSON.stringify(pin)],
    );
  });
}

export async function queueDerivedPurgeEffects(
  tx: BrainEngine,
  row: { id: string; source_id: string; slug: string },
  targets: readonly RewrittenDerivedPage[],
  retention: boolean,
  strippedRows?: Readonly<Record<string, readonly StrippedFenceRow[]>>,
): Promise<void> {
  if (!targets.length) return;
  const { payload, mirrorPayload } = buildDerivedPurgeEffectPayloads(targets, retention, strippedRows);
  await tx.executeRaw(`INSERT INTO persistence_effects(request_id,kind,data,source_id,source_incarnation,worktree_id)
    SELECT $1::uuid,'withdrawal-mirror',$3::text::jsonb,s.id,s.incarnation,b.worktree_id
    FROM sources s LEFT JOIN persistence_source_bindings b ON b.source_id=s.id AND b.source_incarnation=s.incarnation
    WHERE s.id=$2 ON CONFLICT(request_id,kind) DO NOTHING`, [row.id, row.source_id, JSON.stringify(mirrorPayload)]);
  await tx.executeRaw(`INSERT INTO persistence_effects(request_id,kind,data,source_id,source_incarnation,worktree_id)
    SELECT $1::uuid,'embedding',$3::text::jsonb,s.id,s.incarnation,b.worktree_id
    FROM sources s LEFT JOIN persistence_source_bindings b ON b.source_id=s.id AND b.source_incarnation=s.incarnation
    WHERE s.id=$2 ON CONFLICT(request_id,kind) DO NOTHING`, [row.id, row.source_id, JSON.stringify(payload)]);
  const [existingGit] = await tx.executeRaw<{ id: string; worktree_id: string | null; data: Record<string, unknown> }>(
    "SELECT id::text AS id, worktree_id::text AS worktree_id, data FROM persistence_effects WHERE request_id=$1::uuid AND kind='git'",
    [row.id],
  );
  const upgradeSingle = existingGit && typeof existingGit.data?.relative_path === 'string';
  const mergeMultiDeleted = !upgradeSingle && existingGit && (existingGit.data?.version === 2 || existingGit.data?.version === 3) && Array.isArray(existingGit.data.deleted_targets);
  if (upgradeSingle || mergeMultiDeleted) {
    await assertDerivedPurgeGitConsumers(tx, existingGit.worktree_id);
    if (mergeMultiDeleted) await assertDerivedPagePurgeGitConsumers(tx, existingGit.worktree_id);
    let merged: Record<string, unknown>;
    if (upgradeSingle) {
      const dtSlug = typeof existingGit.data.slug === 'string' ? existingGit.data.slug : row.slug;
      const pushOnly = existingGit.data.push_only === true;
      const deletedTarget = {
        relative_path: existingGit.data.relative_path as string,
        slug: dtSlug,
        expected_hash: (existingGit.data.expected_hash as string | null | undefined) ?? null,
        ...(!pushOnly && existingGit.data.head_pin !== undefined ? { head_pin: existingGit.data.head_pin } : {}),
        ...(pushOnly ? { push_only: true } : {}),
      };
      const headPins = !pushOnly && isGitHeadPin(existingGit.data.head_pin)
        ? { [existingGit.data.relative_path as string]: existingGit.data.head_pin }
        : undefined;
      merged = { ...payload, ...(headPins ? { head_pins: headPins } : {}), deleted_target: deletedTarget };
    } else {
      const existingPins = existingGit.data.head_pins && typeof existingGit.data.head_pins === 'object' && !Array.isArray(existingGit.data.head_pins)
        ? existingGit.data.head_pins as Record<string, unknown>
        : undefined;
      const { push_only: _pushOnly, ...existingData } = existingGit.data;
      merged = { ...existingData, ...payload, version: 3, ...(existingPins ? { head_pins: existingPins } : {}) };
    }
    await tx.executeRaw('UPDATE persistence_effects SET data=$2::text::jsonb, updated_at=now() WHERE id=$1::bigint',
      [existingGit.id, JSON.stringify(merged)]);
  } else if (!existingGit) {
    await tx.executeRaw(`INSERT INTO persistence_effects(request_id,kind,data,source_id,source_incarnation,worktree_id)
      SELECT $1::uuid,'git',$3::text::jsonb,s.id,s.incarnation,b.worktree_id
      FROM sources s LEFT JOIN persistence_source_bindings b ON b.source_id=s.id AND b.source_incarnation=s.incarnation
      WHERE s.id=$2 ON CONFLICT(request_id,kind) DO NOTHING`, [row.id, row.source_id, JSON.stringify(payload)]);
  }
}

/**
 * Post-commit best-effort disk mirror for classic repo-backed unmanaged brains:
 * keeps page B's canonical Markdown file in sync with the scrubbed database
 * body so a subsequent `gbrain sync` does not re-import unscrubbed derived rows.
 * Skips pages whose disk file drifted from its pre-scrub body or whose DB
 * revision already moved on.
 */
export async function mirrorScrubbedDerivedPagesToDisk(
  engine: BrainEngine,
  sourceId: string,
  rewrittenPages: readonly RewrittenDerivedPage[],
  scrubbedBySlug: Readonly<Record<string, readonly ScrubbedFactMarker[]>> = {},
): Promise<void> {
  if (!rewrittenPages.length) return;
  for (const target of rewrittenPages) {
    try {
      const snapshot = await engine.readPageSnapshot(target.slug, { sourceId });
      if (!snapshot || snapshot.page.deleted_at || snapshot.revision !== target.revision) continue;
      const resolved = await resolvePageWriteTarget(engine, target.slug, sourceId);
      if (!resolved.ok) continue;
      const scrubbed = scrubbedBySlug[target.slug] ?? [];
      if (!scrubbed.length) continue;
      if (isSegmentedPage(snapshot.page)) {
        const preHash = hashFile(resolved.filePath);
        if (!preHash) continue;
        const stripped = scrubbed
          .filter(m => m.rowNum != null)
          .map(m => ({ row_num: m.rowNum!, claim_sha256: sha256(m.claim), visibility: m.visibility }));
        const { segmentedFileMatches } = await import('../persistence/page-prepare.ts');
        const bytes = FileBytes.open(resolved.filePath);
        let matches = false;
        try {
          matches = await segmentedFileMatches(engine, target.slug, bytes, snapshot, () => Promise.resolve(resolved.sourcePathToBind), undefined, undefined, stripped);
        } finally {
          bytes.close();
        }
        if (!matches) continue;
        await writePageThrough(engine, target.slug, { sourceId, expectedFileHash: preHash });
        continue;
      }
      let strippedDisk = false;
      const dropByNum = new Map<number, ScrubbedFactMarker[]>();
      const dropByClaim = new Set<string>();
      for (const marker of scrubbed) {
        if (marker.rowNum != null) {
          const list = dropByNum.get(marker.rowNum) ?? [];
          list.push(marker);
          dropByNum.set(marker.rowNum, list);
        }
        if (marker.tombstoned) dropByClaim.add(`${marker.visibility}\0${marker.claim}`);
      }
      const alsoHeldAs = (fileBytes: string): string | null => {
        const next = dropFactFenceRowsByNumber(fileBytes, row => {
          if (dropByClaim.has(`${row.visibility}\0${row.claim}`)) return false;
          const candidates = dropByNum.get(row.rowNum);
          if (!candidates) return true;
          return !candidates.some(c => c.claim === row.claim);
        });
        if (next === fileBytes) return null;
        strippedDisk = true;
        return next;
      };
      const check = await replaceableFile(engine, sourceId, target.slug, resolved.filePath, alsoHeldAs);
      if (!check.ok || check.expectedFileBytes === null || !strippedDisk) continue;
      await writePageThrough(engine, target.slug, { sourceId, expectedFileBytes: check.expectedFileBytes });
    } catch (err) { // silent-read-ok: post-commit best-effort unmanaged disk mirror leaves the committed DB scrub intact
      rethrowCapabilityRefusal(err);
    }
  }
}

/**
 * Scrub secondary stores carrying tombstoned derived facts (write_gate_holds,
 * take_proposals, open_loops, core_edit_notices, people stores, and the
 * generation ledger) so live page purges and restore replays leave no residual
 * derived claim text in swept inventory stores.
 */
export async function scrubDerivedPurgeSecondaryStores(
  tx: BrainEngine,
  sourceId: string,
  opts: {
    factIds: readonly number[];
    claims: readonly string[];
    hashes: readonly string[];
    present?: ReadonlySet<string>;
  },
): Promise<{ holdIds: string[]; removed: Record<string, number> }> {
  const removed: Record<string, number> = {};
  const holdIds: string[] = [];
  const has = (table: string) => !opts.present || opts.present.has(table);
  const existsIfPresent = async (table: string): Promise<boolean> => {
    if (!opts.present) return true;
    const [row] = await tx.executeRaw<{ ok: boolean }>('SELECT to_regclass($1) IS NOT NULL AS ok', [table]);
    return row?.ok === true;
  };
  if (opts.hashes.length) {
    if (has('write_gate_holds')) {
      const deleted = await tx.executeRaw<{ id: string }>(
        `DELETE FROM write_gate_holds
          WHERE source_id = $1
            AND gbrain_fact_fingerprint(COALESCE(payload->>'fact', payload->>'claim', '')) = ANY($2::text[])
          RETURNING id::text AS id`,
        [sourceId, [...opts.hashes]],
      );
      holdIds.push(...deleted.map(r => r.id));
      if (deleted.length) removed.write_gate_holds = deleted.length;
    }
    if (await existsIfPresent('take_proposals')) {
      const n = (await tx.executeRaw(
        `DELETE FROM take_proposals WHERE source_id = $1 AND gbrain_fact_fingerprint(claim_text) = ANY($2::text[]) RETURNING 1`,
        [sourceId, [...opts.hashes]],
      )).length;
      if (n) removed.take_proposals = n;
    }
  }
  if (opts.factIds.length) {
    if (await existsIfPresent('open_loops')) {
      const n = (await tx.executeRaw(
        `DELETE FROM open_loops WHERE source_id = $1 AND fact_id = ANY($2::bigint[]) RETURNING 1`,
        [sourceId, [...opts.factIds]],
      )).length;
      if (n) removed.open_loops = n;
    }
    for (const [table, n] of Object.entries(await sweepPeopleStores(tx, sourceId, { factIds: opts.factIds }))) {
      if (n) removed[table] = (removed[table] ?? 0) + n;
    }
  }
  if (opts.claims.length) {
    if (await existsIfPresent('core_edit_notices')) {
      const lowered = [...new Set(opts.claims.map(c => c.toLowerCase()).filter(Boolean))];
      if (lowered.length) {
        const n = (await tx.executeRaw(
          `UPDATE core_edit_notices SET base_text = NULL
            WHERE source_id = $1 AND base_text IS NOT NULL
              AND EXISTS (SELECT 1 FROM unnest($2::text[]) n WHERE strpos(lower(base_text), n) > 0)
            RETURNING 1`,
          [sourceId, lowered],
        )).length;
        if (n) removed.core_edit_notices = n;
      }
    }
    if (has('derived_generations') && has('derived_generation_items')) {
      const gen = await scrubGenerationLedger(tx, sourceId, { needles: opts.claims });
      if (gen.derived_generation_items) removed.derived_generation_items = gen.derived_generation_items;
      if (gen.derived_generations) removed.derived_generations = gen.derived_generations;
    }
  }
  return { holdIds, removed };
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
