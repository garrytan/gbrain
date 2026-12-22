/**
 * SQL read primitives for Revision Delivery Receipt v1.2 (engine-sql module).
 * Zero schema migrations: probes existing pages, sources, content_chunks,
 * timeline_entries, links, takes, facts, raw_data, page_purges, op_checkpoints,
 * write_gate_holds, persistence_requests, persistence_effects, page_generation_clock,
 * derived_generations, needs_rederive, and open_loops tables.
 */
import type { BrainEngine } from '../engine.ts';
import { extractedFromPageSql } from '../facts/gone-page-facts.ts';
import type { DerivedViewsCleared } from '../receipts/types.ts';
import { chunkGenerationFilter } from '../search/safe-chunks.ts';
import { normalizeSlug } from '../utils.ts';
import { holdReachCte } from '../write-gate-binding.ts';
import { renderFragment, sqlFragment, trustedSql } from './fragment.ts';
import type { WorkLeaseSqlExec } from './work-lease.ts';

export interface SourceReceiptRow {
  id: string;
  incarnation: string;
  local_path: string | null;
  last_commit: string | null;
  last_sync_at: string | null;
  archived: boolean;
  config: Record<string, unknown> | null;
}

export interface PageReceiptRow {
  id: number;
  source_id: string;
  slug: string;
  source_path: string | null;
  content_hash: string | null;
  generation: string;
  knowledge_revision: string;
  text_projection_revision: string | null;
  revision_write_request_id: string | null;
  deleted_at: string | null;
  updated_at: string;
  links_extracted_at: string | null;
}

export interface ChunkEvidenceRow {
  page_id: number;
  total_chunks: number;
  indexed_chunks: number;
  embedded_chunks: number;
  stale_embedded_chunks: number;
  latest_model: string | null;
  latest_embedded_at: string | null;
  latest_chunk_at: string | null;
  stale_embed_hash: string | null;
}

export interface PagePurgeRow {
  slug: string;
  content_hash: string;
  request_id: string | null;
  purged_at: string;
}

export interface WriteRequestReceiptRow {
  id: string;
  request_id: string;
  source_id: string;
  source_incarnation: string;
  slug: string;
  state: string;
  error_code: string | null;
  updated_at: string;
}

export interface PersistenceEffectRow {
  kind: string;
  state: string;
  revision: string | null;
  error_code: string | null;
  updated_at: string;
}

export interface SyncHoldRecordRow {
  path: string;
  /** Other stored paths the hold names: the held file's path in the repository, a rename's old path, spelling twins. */
  other_paths: string[];
  slug?: string | null;
  /** Every page the hold names: its bound page, or for an unbound hold its candidates and the pages its slug leads to. */
  page_ids: string[];
  /** When the hold may also match a path by name: always, only when no page row exists there, or never. */
  match_name: 'always' | 'missing_page' | 'never';
  /** Other slugs the hold names, or that an unbound hold's own slug leads to through renames. */
  reached_slugs: string[];
  /** The hold names no page, or one whose id cannot be read exactly, so no path can be ruled out. */
  unidentified: boolean;
  reason_code: string;
  kind: 'held' | 'skipped';
  recoverable: boolean;
}

export interface GenerationClockRow {
  generation_id: string;
  generation_seq: number;
  /** False when the true clock exceeds the exact integer range; generation_id still carries it verbatim. */
  exact: boolean;
  activated_at_utc: string | null;
}

/** Decimal-string key for a BIGINT page id. Never goes through a lossy Number conversion; null when the value is not an exact positive id. */
export function canonicalPageId(v: unknown): string | null {
  if (typeof v === 'bigint') return v > 0n ? v.toString() : null;
  if (typeof v === 'number') return Number.isSafeInteger(v) && v > 0 ? String(v) : null;
  return typeof v === 'string' && /^[1-9][0-9]*$/.test(v) ? v : null;
}

export async function readSourceReceiptMetaSql(
  engine: BrainEngine,
  sourceId: string,
): Promise<SourceReceiptRow | null> {
  const [row] = await engine.executeRaw<SourceReceiptRow>(
    `SELECT id, incarnation::text AS incarnation, local_path, last_commit, last_sync_at::text AS last_sync_at, archived, config
     FROM sources WHERE id = $1`,
    [sourceId],
  );
  return row ?? null;
}

export interface PageClock {
  seq: string;
  /** False when a write the clock may already count was still uncommitted at the end of the wait. */
  settled: boolean;
}

const CLOCK_SETTLE_MS = 5_000;
const CLOCK_POLL_MS = 25;

/**
 * The brain's page clock, once every write it counts has committed or rolled back. A sequence ignores snapshots and
 * transactions, so read it before opening the snapshot that supplies the evidence, and wait for the transactions that
 * were writing pages at that moment. A later writer takes a later number, so steady writes never extend the wait.
 */
export async function readPageClockSql(engine: BrainEngine): Promise<PageClock> {
  const [row] = await engine.executeRaw<{ seq: string }>(
    `SELECT COALESCE((SELECT last_value FROM page_generation_clock_seq), 0)::text AS seq`,
  );
  const seq = row?.seq ?? '0';
  if (engine.kind !== 'postgres') return { seq, settled: true };
  const deadline = Date.now() + CLOCK_SETTLE_MS;
  const writers = (
    await engine.executeRaw<{ vxid: string }>(
      `SELECT DISTINCT virtualtransaction AS vxid FROM pg_locks
       WHERE locktype = 'relation' AND relation = 'pages'::regclass AND mode = 'RowExclusiveLock' AND granted
         AND database = (SELECT oid FROM pg_database WHERE datname = current_database()) AND pid <> pg_backend_pid()`,
    )
  ).map((w) => w.vxid);
  let open = writers.length > 0;
  while (open && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, CLOCK_POLL_MS));
    open = (await engine.executeRaw(`SELECT 1 AS ok FROM pg_locks WHERE virtualtransaction = ANY($1::text[]) LIMIT 1`, [writers])).length > 0;
  }
  return { seq, settled: !open };
}

export async function readGenerationClockSql(
  engine: BrainEngine,
  sourceId: string,
  pageClock: string,
): Promise<GenerationClockRow> {
  const [dg] = await engine.executeRaw<{ id: string; generation: string; updated_at: string }>(
    `SELECT id::text AS id, generation::text AS generation, updated_at::text AS updated_at
     FROM derived_generations
     WHERE source_id = $1 AND state = 'live'
     ORDER BY derived_generations.generation DESC, derived_generations.updated_at DESC
     LIMIT 1`,
    [sourceId],
  );
  const clockSeq = BigInt(pageClock);
  const liveSeq = BigInt(dg?.generation ?? '0');
  const effectiveSeq = clockSeq > liveSeq ? clockSeq : liveSeq;
  const exact = effectiveSeq <= BigInt(Number.MAX_SAFE_INTEGER);
  return {
    generation_id: `gen-${sourceId}-${dg && exact ? dg.id : effectiveSeq}`,
    generation_seq: exact ? Number(effectiveSeq) : 0,
    exact,
    activated_at_utc: dg ? new Date(dg.updated_at).toISOString() : null,
  };
}

/**
 * Static parameterized page metadata query for authorized callers.
 * Reads only identity/hash/revision columns (never whole page bodies, so segmented pages never throw).
 */
export async function readSourcePagesForReceiptSql(
  engine: BrainEngine,
  sourceId: string,
  opts: {
    paths?: string[];
    includeDeleted: boolean;
    limit?: number;
    offset?: number;
  },
): Promise<{ rows: PageReceiptRow[]; totalMatching: number }> {
  let pathList: string[] | null = null;
  let slugList: string[] | null = null;
  if (opts.paths && opts.paths.length > 0) {
    pathList = [...new Set(opts.paths)];
    slugList = [...new Set(opts.paths.map((path) => normalizeSlug(path.replace(/\.md$/, ''))))];
  }

  const [cntRow] = await engine.executeRaw<{ cnt: string }>(
    `SELECT count(*)::text AS cnt
     FROM pages p
     WHERE p.source_id = $1
       AND ($2::boolean OR p.deleted_at IS NULL)
       AND ($3::text[] IS NULL OR p.source_path = ANY($3::text[]) OR p.slug = ANY($4::text[]))`,
    [sourceId, opts.includeDeleted, pathList, slugList],
  );
  const totalMatching = Number(cntRow?.cnt ?? 0);

  const rowLimit = typeof opts.limit === 'number' && opts.limit > 0 ? opts.limit : null;
  const rowOffset = typeof opts.offset === 'number' && opts.offset > 0 ? opts.offset : 0;

  const rows = await engine.executeRaw<PageReceiptRow>(
    `SELECT p.id, p.source_id, p.slug, p.source_path, p.content_hash, p.generation::text AS generation,
            p.knowledge_revision::text AS knowledge_revision,
            p.text_projection_revision::text AS text_projection_revision,
            p.revision_write_request_id::text AS revision_write_request_id,
            p.deleted_at::text AS deleted_at,
            p.updated_at::text AS updated_at,
            p.links_extracted_at::text AS links_extracted_at
     FROM pages p
     WHERE p.source_id = $1
       AND ($2::boolean OR p.deleted_at IS NULL)
       AND ($3::text[] IS NULL OR p.source_path = ANY($3::text[]) OR p.slug = ANY($4::text[]))
     ORDER BY COALESCE(p.source_path, p.slug) ASC, p.deleted_at DESC NULLS FIRST, p.id DESC
     LIMIT $5 OFFSET $6`,
    [sourceId, opts.includeDeleted, pathList, slugList, rowLimit, rowOffset],
  );

  return { rows, totalMatching };
}

export async function readChunkEvidenceByPageIdsSql(
  engine: BrainEngine,
  pageIds: number[],
): Promise<Map<number, ChunkEvidenceRow>> {
  const out = new Map<number, ChunkEvidenceRow>();
  if (pageIds.length === 0) return out;
  const q = renderFragment(sqlFragment`SELECT cc.page_id,
            count(*)::text AS total_chunks,
            count(*) FILTER (WHERE cc.search_vector IS NOT NULL)::text AS indexed_chunks,
            count(*) FILTER (WHERE cc.embedding IS NOT NULL OR cc.embedding_image IS NOT NULL OR cc.embedding_multimodal IS NOT NULL)::text AS embedded_chunks,
            count(*) FILTER (
              WHERE (cc.embedding IS NOT NULL OR cc.embedding_image IS NOT NULL OR cc.embedding_multimodal IS NOT NULL)
                AND (cc.embedded_text_hash <> md5(cc.chunk_text)
                  OR (cc.embedded_text_hash IS NULL AND cc.modality <> 'image'))
            )::text AS stale_embedded_chunks,
            max(cc.model) AS latest_model,
            max(cc.embedded_at)::text AS latest_embedded_at,
            max(cc.created_at)::text AS latest_chunk_at,
            min(cc.embedded_text_hash) FILTER (
              WHERE cc.embedded_text_hash IS NOT NULL AND cc.embedded_text_hash <> md5(cc.chunk_text)
            ) AS stale_embed_hash
     FROM content_chunks cc
     JOIN pages p ON p.id = cc.page_id
     WHERE cc.page_id = ANY(${pageIds}::int[])
       AND ${trustedSql(chunkGenerationFilter('p', 'cc'))}
     GROUP BY cc.page_id`);
  const rows = await engine.executeRaw<{
    page_id: number;
    total_chunks: string;
    indexed_chunks: string;
    embedded_chunks: string;
    stale_embedded_chunks: string;
    latest_model: string | null;
    latest_embedded_at: string | null;
    latest_chunk_at: string | null;
    stale_embed_hash: string | null;
  }>(q.text, q.params);
  for (const r of rows) {
    out.set(Number(r.page_id), {
      page_id: Number(r.page_id),
      total_chunks: Number(r.total_chunks),
      indexed_chunks: Number(r.indexed_chunks),
      embedded_chunks: Number(r.embedded_chunks),
      stale_embedded_chunks: Number(r.stale_embedded_chunks),
      latest_model: r.latest_model ?? null,
      latest_embedded_at: r.latest_embedded_at ?? null,
      latest_chunk_at: r.latest_chunk_at ?? null,
      stale_embed_hash: r.stale_embed_hash ?? null,
    });
  }
  return out;
}

export async function readNeedsRederivePageIdsSql(
  engine: BrainEngine,
  pageIds: number[],
): Promise<Set<number>> {
  const out = new Set<number>();
  if (pageIds.length === 0) return out;
  const rows = await engine.executeRaw<{ derived_id: string }>(
    `SELECT derived_id FROM needs_rederive WHERE derived_table = 'pages' AND derived_id = ANY($1::text[])`,
    [pageIds.map(String)],
  );
  for (const r of rows) out.add(Number(r.derived_id));
  return out;
}

export async function readPagePurgesBySlugsSql(
  engine: BrainEngine,
  sourceId: string,
  slugs: string[],
): Promise<Map<string, PagePurgeRow>> {
  const out = new Map<string, PagePurgeRow>();
  if (slugs.length === 0) return out;
  const rows = await engine.executeRaw<PagePurgeRow>(
    `SELECT slug, content_hash, request_id::text AS request_id, purged_at::text AS purged_at
     FROM page_purges
     WHERE source_id = $1 AND slug = ANY($2::text[])
     ORDER BY purged_at DESC`,
    [sourceId, slugs],
  );
  for (const r of rows) {
    if (!out.has(r.slug)) out.set(r.slug, r);
  }
  return out;
}

export interface PageFileRow {
  id: number;
  slug: string;
  source_path: string | null;
  deleted: boolean;
}

export async function readSourcePageFilesSql(engine: BrainEngine, sourceId: string): Promise<PageFileRow[]> {
  return engine.executeRaw<PageFileRow>(`SELECT id, slug, source_path, deleted_at IS NOT NULL AS deleted FROM pages WHERE source_id = $1 ORDER BY id`, [sourceId]);
}

/** Those of `slugs` whose latest Git effect ended without a commit, newest first, with the reason gbrain recorded. */
export async function readSkippedGitCommitsSql(engine: BrainEngine, sourceId: string, sourceIncarnation: string, slugs: string[]): Promise<Array<{ slug: string; reason: string | null; updated_at: string }>> {
  return engine.executeRaw(
    `SELECT slug, outcome->>'reason' AS reason, updated_at::text AS updated_at FROM (
       SELECT DISTINCT ON (pr.slug) pr.slug, pe.state, pe.outcome, pe.updated_at
       FROM persistence_effects pe JOIN persistence_requests pr ON pr.id = pe.request_id
       WHERE pe.kind = 'git' AND pr.source_id = $1 AND pr.source_incarnation = $2::uuid AND pr.slug = ANY($3::text[])
       ORDER BY pr.slug, pe.id DESC
     ) latest
     WHERE state = 'committed' AND outcome->>'git' = 'skipped'
     ORDER BY updated_at DESC`,
    [sourceId, sourceIncarnation, slugs],
  );
}

/** SQL true for an active fact about, filed on, or extracted from the page at `slug`. */
function survivingFactSql(alias: string, slug: string): string {
  return `(${alias}.expired_at IS NULL AND (${alias}.entity_slug = ${slug} OR ${alias}.source_markdown_slug = ${slug} OR ${extractedFromPageSql(alias, slug)}))`;
}

/**
 * Purged slugs whose facts survived the purge: residue no page entry would report. Where a new page has since taken the
 * slug, only the earlier page's own facts count: filed on or extracted from it, or filed nowhere, and older than the purge.
 */
export async function readPurgedSlugsWithResidueSql(engine: BrainEngine, sourceId: string): Promise<string[]> {
  const q = renderFragment(sqlFragment`SELECT DISTINCT pp.slug
     FROM page_purges pp
     WHERE pp.source_id = ${sourceId}
       AND EXISTS (
         SELECT 1 FROM facts f
         WHERE f.source_id = pp.source_id AND ${trustedSql(survivingFactSql('f', 'pp.slug'))}
           AND (NOT EXISTS (SELECT 1 FROM pages p WHERE p.source_id = pp.source_id AND p.slug = pp.slug)
             OR (f.created_at <= pp.purged_at AND (f.source_markdown_slug IS NULL OR f.source_markdown_slug = pp.slug))))
     ORDER BY pp.slug`);
  return (await engine.executeRaw<{ slug: string }>(q.text, q.params)).map((row) => row.slug);
}

/**
 * Version token for a source with no commit: changes whenever a page is added, edited, moved, deleted or purged, so a token
 * issued for one set of contents never matches another. Page generations count per page and cannot serve as one.
 */
export async function readSourceContentVersionSql(engine: BrainEngine, sourceId: string): Promise<string> {
  const [row] = await engine.executeRaw<{ version: string }>(
    `SELECT md5(count(*)::text || ':' ||
              COALESCE(sum(hashtextextended(jsonb_build_array(id, knowledge_revision, content_hash, slug, source_path, deleted_at IS NOT NULL)::text, 0)), 0)::text) AS version
     FROM pages WHERE source_id = $1`,
    [sourceId],
  );
  return row!.version;
}

/**
 * Probe ALL SIX derived view tables for a deleted/purged page so deletion_proof
 * carries positive clearance evidence (chunks, timeline_entries, links_csr,
 * vectors, takes_and_facts, raw_data).
 */
export async function probeDeletedDerivedViewsSql(
  engine: BrainEngine,
  args: { sourceId: string; slug: string; pageId: number | null },
): Promise<DerivedViewsCleared> {
  let chunks = true;
  let vectors = true;
  let timelineEntries = true;
  let linksCsr = true;
  let takesClear = true;
  let factsClear = true;
  let rawData = true;

  if (args.pageId !== null) {
    const [chunkRow, tlRow, linkRow, takeRow, rawRow] = await Promise.all([
      engine.executeRaw<{ total: string; vecs: string }>(
        `-- chunk-visibility-ok: deletion proof must verify zero surviving rows across every generation (including staged/retired)
         SELECT count(*)::text AS total,
                count(*) FILTER (WHERE embedding IS NOT NULL OR embedding_image IS NOT NULL OR embedding_multimodal IS NOT NULL)::text AS vecs
         FROM content_chunks WHERE page_id = $1`,
        [args.pageId],
      ),
      engine.executeRaw<{ cnt: string }>(
        `SELECT count(*)::text AS cnt FROM timeline_entries WHERE page_id = $1 OR event_page_id = $1`,
        [args.pageId],
      ),
      engine.executeRaw<{ cnt: string }>(
        `SELECT count(*)::text AS cnt FROM links WHERE from_page_id = $1 OR to_page_id = $1 OR origin_page_id = $1`,
        [args.pageId],
      ),
      engine.executeRaw<{ cnt: string }>(
        `SELECT count(*)::text AS cnt FROM takes WHERE page_id = $1`,
        [args.pageId],
      ),
      engine.executeRaw<{ cnt: string }>(
        `SELECT count(*)::text AS cnt FROM raw_data WHERE page_id = $1`,
        [args.pageId],
      ),
    ]);
    chunks = Number(chunkRow[0]?.total ?? 0) === 0;
    vectors = Number(chunkRow[0]?.vecs ?? 0) === 0;
    timelineEntries = Number(tlRow[0]?.cnt ?? 0) === 0;
    linksCsr = Number(linkRow[0]?.cnt ?? 0) === 0;
    takesClear = Number(takeRow[0]?.cnt ?? 0) === 0;
    rawData = Number(rawRow[0]?.cnt ?? 0) === 0;
  }

  const [factRow] = await engine.executeRaw<{ cnt: string }>(
    renderFragment(sqlFragment`SELECT count(*)::text AS cnt FROM facts
     WHERE source_id = ${trustedSql('$1')} AND ${trustedSql(survivingFactSql('facts', '$2'))}`).text,
    [args.sourceId, args.slug],
  );
  factsClear = Number(factRow?.cnt ?? 0) === 0;

  return {
    chunks,
    timeline_entries: timelineEntries,
    links_csr: linksCsr,
    vectors,
    takes_and_facts: takesClear && factsClear,
    raw_data: rawData,
  };
}

const UNBOUND_HOLD_PATH = 'unbound-hold';

/** The pages a sync hold's details name beside its own path and slug: the claimants, twins or rename source it is about. */
function pagesNamedBySyncHold(meta: Record<string, unknown> | null): { ids: unknown[]; slugs: string[]; paths: string[] } {
  const strings = (v: unknown): string[] => (Array.isArray(v) ? v : [v]).filter((x): x is string => typeof x === 'string' && x.length > 0);
  const records = (v: unknown): Array<Record<string, unknown>> => (Array.isArray(v) ? v : [v]).filter((x): x is Record<string, unknown> => x !== null && typeof x === 'object');
  const claimants = records(meta?.origin_claimants);
  const renames = records(meta?.rename_from);
  return {
    ids: [...claimants.map((c) => c.id), ...renames.map((r) => r.pageId)],
    slugs: [...strings(meta?.canonical_slug), ...strings(meta?.identity_slugs), ...strings(meta?.legacy_slugs), ...claimants.flatMap((c) => strings(c.slug)), ...renames.flatMap((r) => strings(r.slug))],
    paths: [...strings(meta?.identity_paths), ...renames.flatMap((r) => strings(r.sourcePath))],
  };
}

export async function readSourceHoldsSql(
  engine: BrainEngine,
  sourceId: string,
  sourceIncarnation: string,
): Promise<SyncHoldRecordRow[]> {
  const out: SyncHoldRecordRow[] = [];
  const gateHolds = renderFragment(sqlFragment`SELECT h.slug, h.reason_families, h.page_id::text AS page_id, h.page_candidates::text[] AS page_candidates,
            CASE WHEN h.page_id IS NULL THEN ARRAY(
              SELECT p.id::text FROM (${trustedSql(holdReachCte('h'))} SELECT s FROM reach) r
              JOIN pages p ON p.source_id = h.source_id AND p.slug = r.s
            ) END AS reached_ids,
            CASE WHEN h.page_id IS NULL THEN ARRAY(${trustedSql(holdReachCte('h'))} SELECT s FROM reach WHERE s <> '') END AS reached_slugs
     FROM write_gate_holds h
     WHERE h.source_id = ${sourceId} AND h.status = 'held'`);
  const [syncHolds, gateHoldRows] = await Promise.all([
    engine.executeRaw<{ record: Record<string, unknown>; page_id: string | null }>(
      `SELECT completed_keys->0 AS record,
              COALESCE(completed_keys->0->>'page_id', completed_keys->0->'meta'->>'page_id') AS page_id
       FROM op_checkpoints
       WHERE op = 'sync-hold'
         AND completed_keys->0->>'source_id' = $1
         AND completed_keys->0->>'incarnation' = $2`,
      [sourceId, sourceIncarnation],
    ),
    engine.executeRaw<{
      slug: string | null;
      reason_families: string[] | null;
      page_id: string | null;
      page_candidates: string[] | null;
      reached_ids: string[] | null;
      reached_slugs: string[] | null;
    }>(gateHolds.text, gateHolds.params),
  ]);

  for (const row of syncHolds) {
    const rec = row.record ?? {};
    const meta = rec.meta && typeof rec.meta === 'object' ? (rec.meta as Record<string, unknown>) : null;
    const rawPath =
      typeof rec.path === 'string' && rec.path
        ? rec.path
        : typeof rec.rel_path === 'string' && rec.rel_path
          ? rec.rel_path
          : typeof rec.source_path === 'string' && rec.source_path
            ? rec.source_path
            : typeof meta?.source_path === 'string' && meta.source_path
              ? meta.source_path
              : '';
    const rawSlug =
      typeof rec.slug === 'string' && rec.slug
        ? normalizeSlug(rec.slug)
        : typeof meta?.slug === 'string' && meta.slug
          ? normalizeSlug(meta.slug)
          : null;
    const recPageId = canonicalPageId(row.page_id);
    const originPath = [rec.source_path, meta?.source_path].find((p): p is string => typeof p === 'string' && p.length > 0) ?? null;
    const named = pagesNamedBySyncHold(meta);
    const namedIds = named.ids.map(canonicalPageId);
    const pageIds = [...new Set([recPageId, ...namedIds].filter((id): id is string => id !== null))];
    const path = rawPath || (rawSlug ? `${rawSlug}.md` : recPageId !== null ? `pg-${recPageId}` : UNBOUND_HOLD_PATH);
    const code = typeof rec.code === 'string' && rec.code ? rec.code : null;
    const metaReason = typeof meta?.reason === 'string' && meta.reason ? meta.reason : null;
    const topReason = typeof rec.reason === 'string' && rec.reason ? rec.reason : null;
    const reason = code ?? metaReason ?? topReason ?? 'sync_hold';
    const lower = `${reason} ${metaReason ?? ''}`.toLowerCase();
    const isSkip =
      lower.includes('skip') ||
      lower.includes('binary') ||
      lower.includes('ignored') ||
      lower.includes('over_size') ||
      lower.includes('oversize');
    out.push({
      path,
      other_paths: [...(originPath ? [originPath] : []), ...named.paths],
      slug: rawSlug ?? (originPath ? normalizeSlug(originPath.replace(/\.md$/i, '')) : null),
      page_ids: pageIds,
      match_name: 'always',
      reached_slugs: named.slugs.map(normalizeSlug),
      unidentified: (row.page_id !== null && recPageId === null) || namedIds.includes(null) || (pageIds.length === 0 && rawSlug === null && originPath === null),
      kind: isSkip ? 'skipped' : 'held',
      reason_code: reason,
      recoverable: !isSkip,
    });
  }

  for (const g of gateHoldRows) {
    const rawIds = (g.page_id !== null ? [g.page_id] : (g.page_candidates ?? [])).filter((id) => id !== null && id !== undefined);
    const pageIds = [...new Set([...rawIds, ...(g.reached_ids ?? [])].map(canonicalPageId).filter((id): id is string => id !== null))];
    const normSlug = g.slug && g.slug.trim().length > 0 ? normalizeSlug(g.slug) : null;
    out.push({
      path: normSlug ? (normSlug.endsWith('.md') ? normSlug : `${normSlug}.md`) : pageIds[0] ? `pg-${pageIds[0]}` : UNBOUND_HOLD_PATH,
      other_paths: [],
      slug: normSlug,
      page_ids: pageIds,
      match_name: g.page_id !== null ? 'never' : 'missing_page',
      reached_slugs: g.reached_slugs ?? [],
      unidentified: rawIds.some((id) => canonicalPageId(id) === null) || (pageIds.length === 0 && normSlug === null),
      kind: 'held',
      reason_code: g.reason_families?.[0] ? `write_gate_${g.reason_families[0]}` : 'write_gate_hold',
      recoverable: true,
    });
  }

  return out;
}

export async function readWriteRequestAndEffectsSql(
  engine: BrainEngine,
  sourceId: string,
  writeRequestId: string | null,
): Promise<{ request: WriteRequestReceiptRow | null; effects: PersistenceEffectRow[]; ambiguous: boolean }> {
  const none = { request: null, effects: [], ambiguous: false };
  if (!writeRequestId) return none;
  const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(writeRequestId);
  if (!isUuid) return none;
  const matches = await engine.executeRaw<WriteRequestReceiptRow>(
    `SELECT id::text AS id, request_id::text AS request_id, source_id,
            source_incarnation::text AS source_incarnation, slug, state, error_code,
            updated_at::text AS updated_at
     FROM persistence_requests
     WHERE source_id = $1 AND (request_id = $2::uuid OR id = $2::uuid)
     LIMIT 2`,
    [sourceId, writeRequestId],
  );
  if (matches.length > 1) return { ...none, ambiguous: true };
  const [req] = matches;
  if (!req) return none;
  const effects = await engine.executeRaw<PersistenceEffectRow>(
    `SELECT kind,
            CASE WHEN state = 'failed' AND (data ? 'settled') THEN 'committed' ELSE state END AS state,
            revision::text AS revision,
            error_code,
            updated_at::text AS updated_at
     FROM persistence_effects
     WHERE request_id = $1::uuid`,
    [req.id],
  );
  return { request: req, effects, ambiguous: false };
}

export async function readSourcePendingOrFailedEffectsSql(
  engine: BrainEngine,
  sourceId: string,
  sourceIncarnation: string,
  slugs: string[] | null,
): Promise<PersistenceEffectRow[]> {
  return engine.executeRaw<PersistenceEffectRow>(
    `SELECT pe.kind, pe.state, pe.revision::text AS revision, pe.error_code, pe.updated_at::text AS updated_at
     FROM persistence_effects pe
     JOIN persistence_requests pr ON pr.id = pe.request_id
     WHERE pr.source_id = $1
       AND pr.source_incarnation = $2::uuid
       AND pe.state <> 'committed'
       AND NOT (pe.data ? 'settled')
       AND ($3::text[] IS NULL OR pr.slug = ANY($3::text[]))
     ORDER BY pe.updated_at DESC`,
    [sourceId, sourceIncarnation, slugs && slugs.length > 0 ? slugs : null],
  );
}

export interface ReplayTarget {
  sourceId: string;
  sourceIncarnation: string;
  lastCommit: string | null;
  /** The page row the receipt described, or null for an effect on the whole source. */
  page: PageReceiptRow | null;
}

/**
 * True while the source head and the page are still what the receipt described, holding both rows until the effect
 * commits. A row another writer holds counts as changed: waiting for a page while holding its source can deadlock with a
 * page write that goes on to update the source.
 */
export async function lockReplayTargetTxSql(tx: WorkLeaseSqlExec, target: ReplayTarget): Promise<boolean> {
  const source = await tx.executeRaw(
    `SELECT 1 AS ok FROM sources WHERE id = $1 AND incarnation = $2::uuid AND last_commit IS NOT DISTINCT FROM $3::text
     FOR SHARE SKIP LOCKED`,
    [target.sourceId, target.sourceIncarnation, target.lastCommit],
  );
  if (source.length === 0) return false;
  if (!target.page) return true;
  const page = await tx.executeRaw(
    `SELECT 1 AS ok FROM pages
     WHERE id = $1 AND source_id = $2 AND slug = $3 AND source_path IS NOT DISTINCT FROM $4::text
       AND knowledge_revision = $5::uuid AND content_hash IS NOT DISTINCT FROM $6::text
       AND (deleted_at IS NOT NULL) = $7::boolean
     FOR SHARE SKIP LOCKED`,
    [target.page.id, target.sourceId, target.page.slug, target.page.source_path, target.page.knowledge_revision, target.page.content_hash, target.page.deleted_at !== null],
  );
  return page.length > 0;
}

/**
 * Durably enqueue a projection rebuild for a page `lockReplayTargetTxSql` checks in the same transaction, without
 * replacing a rebuild another step has claimed, or deferred for this same revision. False when a writer holds the source
 * exclusively: a new job row's foreign key would wait for that writer while it may be waiting for the same job. The hold
 * taken here lets a job's holder still update the source.
 */
export async function queueReplayProjectionJobTxSql(
  tx: WorkLeaseSqlExec,
  sourceId: string,
  pageId: number,
  reason: string,
): Promise<boolean> {
  const source = await tx.executeRaw(`SELECT 1 AS ok FROM sources WHERE id = $1 FOR KEY SHARE SKIP LOCKED`, [sourceId]);
  if (source.length === 0) return false;
  await tx.executeRaw(
    `INSERT INTO page_projection_jobs (source_incarnation, slug, revision, reason)
     SELECT s.incarnation, p.slug, p.knowledge_revision, $3
     FROM pages p JOIN sources s ON s.id = p.source_id
     WHERE p.source_id = $1 AND p.id = $2
     ON CONFLICT (source_incarnation, slug) DO UPDATE
       SET revision = EXCLUDED.revision,
           reason = EXCLUDED.reason,
           updated_at = now()
       WHERE split_part(page_projection_jobs.reason, ':', 1) NOT IN ('segmented_projecting', 'chunk_replacement_continuing')
         AND NOT (page_projection_jobs.reason = 'chunk_replacement_deferred' AND page_projection_jobs.revision = EXCLUDED.revision)`,
    [sourceId, pageId, reason],
  );
  return true;
}

export async function hasSourceOpenLoopsSql(engine: BrainEngine, sourceId: string): Promise<boolean> {
  const [row] = await engine.executeRaw<{ ok: number }>(
    `SELECT 1 AS ok FROM open_loops WHERE source_id = $1 LIMIT 1`,
    [sourceId],
  );
  return row !== undefined;
}
