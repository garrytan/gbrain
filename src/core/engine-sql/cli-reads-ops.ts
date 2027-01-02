import { buildExactBatchStatement, type ExactBatchRow, type ExactScanOpts } from '../search/exact-scan.ts';
import { privateProvenanceFilterUnderPolicy } from '../search/private-visibility.ts';
import { deletedPageProjectionHiddenSql, projectionEligibleSql, rederiveHiddenSql } from '../eligibility/sql.ts';

import { activationSuppressedSql } from '../eligibility/sql.ts';
import { heldNarrowerAdmitExclusionSql, heldWorldEligibleClaimSql } from '../eligibility/fence-overlay.ts';
import { holdAppliesToPageSql } from '../write-gate-binding.ts';
import { endedWithoutInputSql } from '../facts/private-fact-pages.ts';
import { unverifiedExtractionFragment } from '../extraction-review.ts';
import { buildVisibilityClause } from '../search/sql-ranking.ts';
import { chunkVisibleFilter, safeChunksFilter } from '../search/safe-chunks.ts';
import { closedWantedFilterForCaller, privatePagesFilterForCaller } from '../search/private-visibility.ts';
import { renderFragment, sourceScopeFragment, sqlFragment, trustedSql } from './fragment.ts';
import type { BrainEngine } from '../engine.ts';
import { withEngineScope } from '../engine-scope.ts';
import { recordSchemaVersionIfKnown, schemaVersionSeen } from '../migrate-pending.ts';

/** The engine's `executeRaw` (bound), with the two bounds these reads use. */
export type EngineRawRead = <R = Record<string, unknown>>(sql: string, params?: unknown[], opts?: { timeoutMs?: number; jitOff?: boolean; prepare?: boolean }) => Promise<R[]>;

/** One facts-fence cell of a page's text: its row number (-1 for a fragment), its claim, whether a chunk boundary cut it, and the entity its row names on a holding page. */
export interface HeldFenceCellKey { sourceId: string; slug: string; rowNum: number; claim: string; partial: boolean; entity?: string | null }
/** A fence cell held from the current caller (fence-overlay.ts `heldRowSql`). */
export interface HeldFenceCellRow { source_id: string; slug: string; row_num: number; claim: string; entity?: string }

/**
 * GST-2891: the fence cells among `keys` held from the current caller, whose fact reads are world-only
 * (fence-overlay.ts `heldRowSql`, rendered for the caller in context: its member page and its private-facts grant). One
 * row per distinct held (source, slug, row number, claim, entity); the order is not defined.
 */
export async function withHeldFenceScope<T>(engine: BrainEngine, active: boolean, run: () => Promise<T>): Promise<T> {
  if (!active) return run();
  if (schemaVersionSeen(engine) === undefined) await recordSchemaVersionIfKnown(engine);
  return withEngineScope(engine, run);
}

/** Fact `f` states the text of cell `k`, or contains it where a chunk boundary cut the cell. */
const CELL_STATES_SQL = (f: string, k: string) => `(CASE WHEN ${k}.partial = 't' THEN strpos(${f}.fact, ${k}.claim) > 0 ELSE ${f}.fact = ${k}.claim END)`;

export async function listHeldFenceCells(raw: EngineRawRead, keys: readonly HeldFenceCellKey[]): Promise<HeldFenceCellRow[]> {
  if (!keys.length) return [];
  const pre = renderFragment(sqlFragment`SELECT DISTINCT k.source_id, k.slug, k.row_num, k.claim, k.partial, k.entity
      FROM unnest(${keys.map(k => k.sourceId)}::text[], ${keys.map(k => k.slug)}::text[], ${keys.map(k => k.rowNum)}::int[], ${keys.map(k => k.claim)}::text[], ${keys.map(k => (k.partial ? 't' : 'f'))}::text[], ${keys.map(k => k.entity ?? null)}::text[]) AS k(source_id, slug, row_num, claim, partial, entity)
      WHERE EXISTS (SELECT 1 FROM facts hn WHERE hn.source_id = k.source_id AND hn.source_markdown_slug = k.slug AND hn.visibility <> 'world'
        AND CASE WHEN hn.expired_at IS NULL THEN hn.row_num = k.row_num OR ${trustedSql(CELL_STATES_SQL('hn', 'k'))} ELSE ${trustedSql(endedWithoutInputSql('hn', CELL_STATES_SQL('hn', 'k')))} END)`);
  const cands = await raw<{ source_id: string; slug: string; row_num: number | string; claim: string; partial: string; entity: string | null }>(pre.text, pre.params);
  if (!cands.length) return [];
  const narrowed = renderFragment(sqlFragment`WITH cands AS MATERIALIZED (
        SELECT k.source_id, k.slug, k.row_num, k.claim, k.partial, k.entity
        FROM unnest(${cands.map(k => k.source_id)}::text[], ${cands.map(k => k.slug)}::text[], ${cands.map(k => Number(k.row_num))}::int[], ${cands.map(k => k.claim)}::text[], ${cands.map(k => k.partial)}::text[], ${cands.map(k => k.entity)}::text[]) AS k(source_id, slug, row_num, claim, partial, entity)
      ),
      narrower_facts AS MATERIALIZED (
        SELECT f.source_id, f.source_markdown_slug AS slug, CASE WHEN f.expired_at IS NULL THEN f.row_num END AS row_num, f.fact
        FROM facts f
        WHERE (f.source_id, f.source_markdown_slug) IN (SELECT DISTINCT source_id, slug FROM cands)
          AND (f.expired_at IS NULL OR ${trustedSql(endedWithoutInputSql('f', `EXISTS (SELECT 1 FROM cands c WHERE c.source_id = f.source_id AND c.slug = f.source_markdown_slug AND ${CELL_STATES_SQL('f', 'c')})`))})
          AND ${trustedSql(heldNarrowerAdmitExclusionSql('f'))}
      )
      SELECT c.source_id, c.slug, c.row_num, c.claim, c.partial, c.entity,
        EXISTS (SELECT 1 FROM narrower_facts nf WHERE nf.source_id = c.source_id AND nf.slug = c.slug AND nf.row_num = c.row_num) AS by_row,
        EXISTS (SELECT 1 FROM narrower_facts nf WHERE nf.source_id = c.source_id AND nf.slug = c.slug AND (CASE WHEN c.partial = 't' THEN strpos(nf.fact, c.claim) > 0 ELSE nf.fact = c.claim END)) AS by_claim
      FROM cands c`);
  const rows = await raw<{ source_id: string; slug: string; row_num: number | string; claim: string; partial: string; entity: string | null; by_row: boolean; by_claim: boolean }>(narrowed.text, narrowed.params, { jitOff: true });
  const out: HeldFenceCellRow[] = [];
  const seen = new Set<string>();
  const add = (r: { source_id: string; slug: string; row_num: number | string; claim: string; entity: string | null }) => {
    const rowNum = Number(r.row_num);
    const key = `${r.source_id}\0${r.slug}\0${rowNum}\0${r.claim}\0${r.entity ?? ''}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ source_id: r.source_id, slug: r.slug, row_num: rowNum, claim: r.claim, ...(r.entity === null ? {} : { entity: r.entity }) });
  };
  const needWorld: Array<{ source_id: string; slug: string; row_num: number; claim: string; partial: string; entity: string | null }> = [];
  for (const r of rows) {
    if (r.by_row === true) add(r);
    else if (r.by_claim === true) needWorld.push({ source_id: r.source_id, slug: r.slug, row_num: Number(r.row_num), claim: r.claim, partial: r.partial, entity: r.entity });
  }
  if (needWorld.length) {
    const world = renderFragment(sqlFragment`SELECT DISTINCT k.source_id, k.slug, k.row_num, k.claim, k.entity
      FROM unnest(${needWorld.map(k => k.source_id)}::text[], ${needWorld.map(k => k.slug)}::text[], ${needWorld.map(k => k.row_num)}::int[], ${needWorld.map(k => k.claim)}::text[], ${needWorld.map(k => k.partial)}::text[], ${needWorld.map(k => k.entity)}::text[]) AS k(source_id, slug, row_num, claim, partial, entity)
      WHERE NOT ${trustedSql(heldWorldEligibleClaimSql('k.source_id', 'k.slug', 'k.claim', "k.partial = 't'", 'k.entity'))}`);
    const held = await raw<{ source_id: string; slug: string; row_num: number | string; claim: string; entity: string | null }>(world.text, world.params, { jitOff: true });
    for (const r of held) add(r);
  }
  return out;
}

/** One world fence row of a page body, as the fence overlay asks about it: its row number, claim, visibility, hold fingerprint (null: no hold check) and, on a holding page, the entity it names. */
export interface FenceOverlayIncomingRow { row_num: number; claim: string; visibility: string; fp: string | null; entity?: string | null }
/**
 * What the fence overlay reads for one incoming row: the page's tier (a deleted page's too: a restore cuts its text before it is live again), the tier of the page's newest fact at the row
 * number and whether that fact is activation-suppressed (null when the page or the fact is missing), whether a fact
 * purge, a held write-gate hold or, for a world-only fact reader, a narrower stored fact (`narrower`) hides the row.
 */
export interface FenceOverlayRow { row_num: number; page_tier: string | null; row_tier: string | null; row_flagged: boolean | null; purged: boolean; held: boolean; narrower: boolean }

/**
 * #5575 ENG-1: the fence overlay's read of one page (eligibility/fence-overlay.ts `loadFenceChunkOverlay`), one row per
 * incoming row in incoming order. `held` is a `kind = 'fact'` hold with status `held` for the row's fingerprint on the
 * page (never for a null fingerprint). `narrower` is `heldRowSql` for the caller in context when `hideHeld` is set, and
 * false otherwise.
 */
export async function readFenceOverlayRows(raw: EngineRawRead, page: { sourceId: string; slug: string }, incoming: readonly FenceOverlayIncomingRow[], opts: { hideHeld: boolean }): Promise<FenceOverlayRow[]> {
  if (!incoming.length) return [];
  // #14549: one read of the page's facts that are not world, then two hashed lookups per incoming row. A correlated EXISTS
  // read every fact of the page again for each incoming row.
  const narrowerFacts = opts.hideHeld
    ? sqlFragment`, claims AS MATERIALIZED (SELECT DISTINCT claim FROM unnest(${incoming.map(row => row.claim)}::text[]) AS w(claim)),
    n AS MATERIALIZED (SELECT CASE WHEN hn.expired_at IS NULL THEN hn.row_num END AS row_num, hn.fact FROM facts hn, v WHERE hn.source_id = v.source_id AND hn.source_markdown_slug = v.slug
      AND (hn.expired_at IS NULL OR ${trustedSql(endedWithoutInputSql('hn', 'hn.fact IN (SELECT c.claim FROM claims c)'))}) AND hn.visibility <> 'world')`
    : trustedSql('');
  const narrowerCand = trustedSql(opts.hideHeld
    ? '(i.row_num IN (SELECT n.row_num FROM n WHERE n.row_num IS NOT NULL) OR i.claim IN (SELECT n.fact FROM n)) IS TRUE'
    : 'false');
  const flagged = trustedSql(activationSuppressedSql('facts', 'f'));
  const { text, params } = renderFragment(sqlFragment`WITH v AS MATERIALIZED (SELECT ${page.sourceId}::text AS source_id, ${page.slug}::text AS slug)${narrowerFacts}
  SELECT i.row_num,
    (SELECT p.trust_tier FROM pages p WHERE p.source_id = v.source_id AND p.slug = v.slug LIMIT 1) AS page_tier,
    (SELECT f.trust_tier FROM facts f WHERE f.source_id = v.source_id AND f.source_markdown_slug = v.slug AND f.row_num = i.row_num
      ORDER BY f.id DESC LIMIT 1) AS row_tier,
    (SELECT ${flagged} FROM facts f WHERE f.source_id = v.source_id AND f.source_markdown_slug = v.slug AND f.row_num = i.row_num
      ORDER BY f.id DESC LIMIT 1) AS row_flagged,
    EXISTS (SELECT 1 FROM fact_purges fp WHERE fp.source_id = v.source_id AND fp.visibility = i.visibility
      AND fp.fact_hash = gbrain_fact_fingerprint(i.claim) AND (fp.subject = '*' OR fp.subject = v.slug)) AS purged,
    EXISTS (SELECT 1 FROM write_gate_holds h WHERE h.kind = 'fact' AND h.source_id = v.source_id
      AND h.status = 'held' AND h.fingerprint = i.fp
      AND ${trustedSql(holdAppliesToPageSql('h', '(SELECT p.id FROM pages p WHERE p.source_id = v.source_id AND p.slug = v.slug)', 'v.slug'))}) AS held,
    ${narrowerCand} AS narrower_cand
  FROM ROWS FROM (jsonb_to_recordset(${JSON.stringify(incoming)}::text::jsonb) AS (row_num integer, claim text, visibility text, fp text)) WITH ORDINALITY AS i(row_num, claim, visibility, fp, ord)
  CROSS JOIN v
  ORDER BY i.ord`);
  const rows = await raw<{ row_num: number | string; page_tier: string | null; row_tier: string | null; row_flagged: boolean | null; purged: boolean; held: boolean; narrower_cand: boolean }>(text, params);
  const candIdxs = opts.hideHeld ? rows.flatMap((r, idx) => (r.narrower_cand === true ? [idx] : [])) : [];
  const narrowerByRow = new Set<number>();
  const narrowerByClaim = new Set<number>();
  if (candIdxs.length) {
    const narrowed = renderFragment(sqlFragment`WITH claims AS MATERIALIZED (SELECT DISTINCT claim FROM unnest(${candIdxs.map(idx => incoming[idx]!.claim)}::text[]) AS w(claim)),
      narrower_facts AS MATERIALIZED (
        SELECT CASE WHEN f.expired_at IS NULL THEN f.row_num END AS row_num, f.fact FROM facts f
        WHERE f.source_id = ${page.sourceId}::text AND f.source_markdown_slug = ${page.slug}::text
          AND (f.expired_at IS NULL OR ${trustedSql(endedWithoutInputSql('f', 'f.fact IN (SELECT w.claim FROM claims w)'))}) AND ${trustedSql(heldNarrowerAdmitExclusionSql('f'))}
      )
      SELECT c.idx,
        EXISTS (SELECT 1 FROM narrower_facts nf WHERE nf.row_num = c.row_num) AS by_row,
        EXISTS (SELECT 1 FROM narrower_facts nf WHERE nf.fact = c.claim) AS by_claim
      FROM unnest(${candIdxs}::int[], ${candIdxs.map(idx => incoming[idx]!.row_num)}::int[], ${candIdxs.map(idx => incoming[idx]!.claim)}::text[]) AS c(idx, row_num, claim)`);
    const narrowedRows = await raw<{ idx: number | string; by_row: boolean; by_claim: boolean }>(narrowed.text, narrowed.params, { jitOff: true });
    for (const r of narrowedRows) {
      const idx = Number(r.idx);
      if (r.by_row === true) narrowerByRow.add(idx);
      else if (r.by_claim === true) narrowerByClaim.add(idx);
    }
  }
  let opened = new Set<number>();
  if (narrowerByClaim.size) {
    const needWorld = [...narrowerByClaim];
    const world = renderFragment(sqlFragment`WITH v AS MATERIALIZED (SELECT ${page.sourceId}::text AS source_id, ${page.slug}::text AS slug)
      SELECT c.idx FROM unnest(${needWorld}::int[], ${needWorld.map(idx => incoming[idx]!.claim)}::text[], ${needWorld.map(idx => incoming[idx]!.entity ?? null)}::text[]) AS c(idx, claim, entity)
      CROSS JOIN v
      WHERE ${trustedSql(heldWorldEligibleClaimSql('v.source_id', 'v.slug', 'c.claim', 'false', 'c.entity'))}`);
    const worldRows = await raw<{ idx: number | string }>(world.text, world.params, { jitOff: true });
    opened = new Set(worldRows.map(r => Number(r.idx)));
  }
  return rows.map((r, idx) => ({
    row_num: Number(r.row_num),
    page_tier: r.page_tier,
    row_tier: r.row_tier,
    row_flagged: r.row_flagged,
    purged: r.purged === true,
    held: r.held === true,
    narrower: narrowerByRow.has(idx) || (narrowerByClaim.has(idx) && !opened.has(idx)),
  }));
}

/** One unverified auto-extracted page waiting for review (the `extraction_pending` op's `pending` list). */
export interface ExtractionPendingRow { slug: string; title: string; type: string; source_id: string; extracted_from: string | null; created_at: string }

/**
 * The unverified auto-extracted pages (extraction-review.ts `unverifiedExtractionFragment`) that are live, served, in
 * an unarchived source and unquarantined (sql-ranking.ts `buildVisibilityClause`), newest first. `excludePrivate` adds
 * the caller page-read policy list_pages applies (private-visibility.ts `privatePagesFilterForCaller`: private pages,
 * folder rules, readable_by, owner-only sources). A set `sourceIds` wins over `sourceId`, and an explicit empty list
 * reads no rows.
 */
export async function listExtractionPendingPages(raw: EngineRawRead, opts: { sourceIds?: readonly string[]; sourceId?: string; limit: number; offset: number; excludePrivate?: boolean }): Promise<ExtractionPendingRow[]> {
  // The list_pages page-read policy (pages.ts listPages); a page list needs no safe-chunk filter.
  const privacy = trustedSql(opts.excludePrivate === true ? ` AND ${privatePagesFilterForCaller('p')}` : '');
  const { text, params } = renderFragment(sqlFragment`SELECT p.slug, p.title, p.type, p.source_id,
              p.frontmatter ->> 'source' AS extracted_from,
              p.created_at::text AS created_at
       FROM pages p
       JOIN sources s ON s.id = p.source_id
       WHERE ${trustedSql(unverifiedExtractionFragment('p'))}
         ${trustedSql(buildVisibilityClause('p', 's'))}${privacy}${sourceScopeFragment('p.source_id', opts)}
       ORDER BY p.created_at DESC, p.id DESC
       LIMIT ${opts.limit} OFFSET ${opts.offset}`);
  return raw<ExtractionPendingRow>(text, params);
}

export async function nextLivePageAfter(raw: EngineRawRead, afterPageId: number): Promise<{ id: number; slug: string; source_id: string } | null> {
  const { text, params } = renderFragment(sqlFragment`SELECT id, slug, source_id FROM pages WHERE id > ${afterPageId}::int AND deleted_at IS NULL AND ${trustedSql(rederiveHiddenSql('pages', 'pages'))} ORDER BY id LIMIT 1`);
  const [next] = await raw<{ id: number; slug: string; source_id: string }>(text, params);
  return next ?? null;
}

export interface UnattributedFactRow {
  id: number | string;
  fact: string;
  kind: string | null;
  visibility: string;
  source_id: string;
  created_at: string;
  source: string | null;
}

export async function listUnattributedFacts(raw: EngineRawRead, opts: { sourceIds: string[]; worldOnly: boolean; excludePrivateProvenance: boolean; limit: number; offset: number }): Promise<UnattributedFactRow[]> {
  const provenance = trustedSql(opts.excludePrivateProvenance ? ` AND ${privateProvenanceFilterUnderPolicy('facts')}` : '');
  const { text, params } = renderFragment(sqlFragment`SELECT id, fact, kind, visibility, source_id, created_at::text AS created_at, source FROM facts
      WHERE source_id = ANY(${opts.sourceIds}::text[]) AND entity_slug IS NULL AND expired_at IS NULL
        AND (valid_until IS NULL OR valid_until > now())
        AND (${opts.worldOnly}::boolean = false OR visibility = 'world')${provenance}
        AND ${trustedSql(projectionEligibleSql('facts', 'facts', undefined))}
      ORDER BY id DESC LIMIT ${opts.limit} OFFSET ${opts.offset}`);
  return raw<UnattributedFactRow>(text, params);
}

export async function scanExactBatch(raw: EngineRawRead, opts: ExactScanOpts, afterPageId: number, batchPages: number, timeoutMs: number): Promise<ExactBatchRow[] | null> {
  const stmt = buildExactBatchStatement(opts, afterPageId, batchPages);
  if (!stmt) return null;
  return raw<ExactBatchRow>(stmt.sql, stmt.params, { timeoutMs, jitOff: true });
}

/** One exact-scan snippet to place in its stored chunk: the page, the chunk index and the snippet text. */
export interface ExactSnippetKey { pageId: number; chunkIndex: number; snippet: string }
/** The stored chunk a snippet was cut from; `i` is the 1-based position of its key. */
export interface ExactSnippetChunkRow { i: number; chunk_text: string }
/** One visible, safe-fenced chunk of a page the exact scan reads again. */
export interface ExactRescanChunkRow { page_id: number; chunk_index: number; chunk_source: string; chunk_text: string }

/**
 * search_exact's held-snippet check: per key, the text of its chunk when the chunk is visible (served projection, not
 * ahead of the page's body generation) and holds the snippet, by key position. With `excludePrivate` a private page
 * the caller may not read gives no row.
 */
export async function readExactSnippetChunks(raw: EngineRawRead, keys: readonly ExactSnippetKey[], opts: { excludePrivate: boolean }): Promise<ExactSnippetChunkRow[]> {
  if (!keys.length) return [];
  const privacy = trustedSql(opts.excludePrivate ? ` AND ${privatePagesFilterForCaller('p')}` : '');
  const { text, params } = renderFragment(sqlFragment`SELECT k.i, cc.chunk_text
      FROM unnest(${keys.map(k => k.pageId)}::int[], ${keys.map(k => k.chunkIndex)}::int[], ${keys.map(k => k.snippet)}::text[]) WITH ORDINALITY AS k(page_id, chunk_index, snippet, i)
      JOIN pages p ON p.id = k.page_id JOIN content_chunks cc ON cc.page_id = k.page_id AND cc.chunk_index = k.chunk_index
      WHERE ${trustedSql(chunkVisibleFilter('p', 'cc'))} AND ${trustedSql(rederiveHiddenSql('pages', 'p'))} AND strpos(cc.chunk_text, k.snippet) > 0${privacy}
      ORDER BY k.i`);
  const rows = await raw<{ i: number | string; chunk_text: string }>(text, params);
  return rows.map(r => ({ i: Number(r.i), chunk_text: r.chunk_text }));
}

/**
 * search_exact's rescan: every visible chunk of `pageIds`, by page id then chunk index, past the safe-chunk fence
 * unless `requireSafeChunks` is false (the owner). With
 * `excludePrivate` a private page the caller may not read gives no rows.
 */
export async function listExactRescanChunks(raw: EngineRawRead, pageIds: readonly number[], opts: { excludePrivate: boolean; requireSafeChunks?: boolean }): Promise<ExactRescanChunkRow[]> {
  if (!pageIds.length) return [];
  const privacy = trustedSql(opts.excludePrivate ? ` AND ${privatePagesFilterForCaller('p')}` : '');
  const { text, params } = renderFragment(sqlFragment`SELECT cc.page_id, cc.chunk_index, cc.chunk_source, cc.chunk_text
      FROM content_chunks cc JOIN pages p ON p.id = cc.page_id
      WHERE cc.page_id = ANY(${[...pageIds]}::int[]) AND ${trustedSql(chunkVisibleFilter('p', 'cc'))} AND ${trustedSql(opts.requireSafeChunks === false ? 'true' : safeChunksFilter('p'))} AND ${trustedSql(rederiveHiddenSql('pages', 'p'))}${privacy}
      ORDER BY cc.page_id, cc.chunk_index`);
  const rows = await raw<{ page_id: number | string; chunk_index: number | string; chunk_source: string; chunk_text: string }>(text, params);
  return rows.map(r => ({ page_id: Number(r.page_id), chunk_index: Number(r.chunk_index), chunk_source: r.chunk_source, chunk_text: r.chunk_text }));
}

export interface WantedPageRow {
  target: string;
  target_source_id: string;
  ref_kind: 'slug' | 'name';
  referenced_by: number;
  sample_origins: Array<{ slug: string; source_id: string }>;
  link_types: string[];
  /** Live pages whose basename equals a bare-name target (link them by slug). */
  existing_matches: Array<{ slug: string; source_id: string }>;
  first_seen: string;
  last_checked: string;
}

interface WantedPageRawRow {
  target_source_id: string;
  target_ref: string;
  ref_kind: 'slug' | 'name';
  referenced_by: number;
  origins: Array<{ slug: string; source_id: string }>;
  link_types: string[];
  matches: Array<{ slug: string; source_id: string }> | null;
  first_seen: Date | string;
  last_checked: Date | string;
}

export async function listWantedPages(raw: EngineRawRead, opts: { sourceId?: string; sourceIds?: string[]; excludePrivate?: boolean; limit: number; offset: number }): Promise<{ total: number; rows: WantedPageRow[] }> {
  const scope = opts.sourceIds?.length ? sqlFragment` AND o.source_id = ANY(${opts.sourceIds}::text[])`
    : opts.sourceId ? sqlFragment` AND o.source_id = ${opts.sourceId}` : sqlFragment``;
  const originPrivacy = trustedSql(opts.excludePrivate ? ` AND ${privatePagesFilterForCaller('o')} AND ${closedWantedFilterForCaller('w')}` : '');
  const matchPrivacy = trustedSql(opts.excludePrivate ? ` AND ${privatePagesFilterForCaller('m')}` : '');
  const base = sqlFragment`WITH wanted AS (
      SELECT w.target_source_id, w.target_ref, w.ref_kind, w.link_type, w.first_seen_at, w.checked_at,
        o.slug AS origin_slug, o.source_id AS origin_source_id
      FROM wanted_links w JOIN pages o ON o.id = w.origin_page_id AND o.deleted_at IS NULL
      WHERE NOT EXISTS (SELECT 1 FROM pages t WHERE t.source_id = w.target_source_id AND t.slug = w.target_ref AND t.deleted_at IS NULL)
        ${scope}${originPrivacy}
    ), grouped AS (
      SELECT target_source_id, target_ref, min(ref_kind) AS ref_kind,
        count(DISTINCT (origin_source_id, origin_slug))::int AS referenced_by,
        jsonb_agg(jsonb_build_object('slug', origin_slug, 'source_id', origin_source_id) ORDER BY origin_slug COLLATE "C") AS origins,
        coalesce(jsonb_agg(DISTINCT link_type) FILTER (WHERE link_type <> ''), '[]'::jsonb) AS link_types,
        min(first_seen_at) AS first_seen, max(checked_at) AS last_checked
      FROM wanted GROUP BY target_source_id, target_ref
    )`;
  const count = renderFragment(sqlFragment`${base} SELECT count(*)::int AS total FROM grouped`);
  const [{ total }] = await raw<{ total: number }>(count.text, count.params);
  const page = renderFragment(sqlFragment`${base}
    SELECT g.*, (SELECT jsonb_agg(jsonb_build_object('slug', m.slug, 'source_id', m.source_id))
        FROM (SELECT m.slug, m.source_id FROM pages m WHERE g.ref_kind = 'name' AND m.source_id = g.target_source_id
          AND regexp_replace(m.slug, '^.*/', '') = g.target_ref AND m.deleted_at IS NULL${matchPrivacy}
          ORDER BY m.slug COLLATE "C" LIMIT 3) m) AS matches
    FROM grouped g ORDER BY g.referenced_by DESC, g.target_source_id COLLATE "C", g.target_ref COLLATE "C"
    LIMIT ${opts.limit} OFFSET ${opts.offset}`);
  const rows = await raw<WantedPageRawRow>(page.text, page.params);
  const iso = (value: Date | string) => (value instanceof Date ? value : new Date(value)).toISOString();
  return { total: Number(total ?? 0), rows: rows.map(row => {
    const seen = new Set<string>();
    const origins = (row.origins ?? []).filter(o => !seen.has(`${o.source_id}\0${o.slug}`) && seen.add(`${o.source_id}\0${o.slug}`));
    return { target: row.target_ref, target_source_id: row.target_source_id, ref_kind: row.ref_kind,
      referenced_by: Number(row.referenced_by), sample_origins: origins.slice(0, 3), link_types: row.link_types ?? [],
      existing_matches: row.matches ?? [], first_seen: iso(row.first_seen),
      last_checked: Number.isFinite(new Date(row.last_checked).getTime()) ? iso(row.last_checked) : 'pending' };
  }) };
}
export * from './cli-reads-ops-part6a.ts';

export type { LongPageSizeRow } from '../search/long-page-sizes.ts';
