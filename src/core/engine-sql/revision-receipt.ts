/**
 * SQL read primitives for Revision Delivery Receipt v1.3 (engine-sql module).
 * Zero schema migrations: probes existing pages, sources, content_chunks,
 * timeline_entries, links, takes, facts, raw_data, page_purges, op_checkpoints,
 * write_gate_holds, persistence_requests, persistence_effects, page_generation_clock,
 * derived_generations, needs_rederive, open_loops, and config tables.
 */
import { BULK_CONFIG_EXCLUDED_PREFIX } from '../config-snapshot.ts';
import type { BrainEngine } from '../engine.ts';
import { extractedFromPageSql } from '../facts/gone-page-facts.ts';
import type { DerivedViewsCleared } from '../receipts/types.ts';
import { chunkGenerationFilter } from '../search/safe-chunks.ts';
import type { PageKind } from '../types.ts';
import { normalizeSlug } from '../utils.ts';
import { holdReachCte } from '../write-gate-binding.ts';
import { currentSpaceChunkFragment } from './chunks.ts';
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
  total_chunks: number;
  indexed_chunks: number;
  /** Chunks with a vector in the built-in embedding column, or an image vector. */
  embedded_chunks: number;
  /** Those whose vector came from other text. */
  stale_embedded_chunks: number;
  /** Those whose vector is not shown to come from the current model: an image vector records no model, and one with no date was cleared or replaced in another column. */
  other_model_chunks: number;
  /** Text chunks that also have a vector in a built-in image column, so their model may describe that one. */
  other_column_chunks: number;
  latest_model: string | null;
  stale_embed_hash: string | null;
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

export const DROPPED_COLUMN = 'a dropped column';

/**
 * The columns that keep a brain from proving its embeddings. A chunk records one model for all its text vectors, so only
 * the built-in column can be tied to a model, and only while no other text column exists, searches read it and nothing
 * redefines it. A column dropped after the built-in one was made counts too: Postgres keeps its place, storage and width
 * but not its type or name. A restore from a database dump loses that trace. `local` is what this process loaded; the
 * brain's own settings are read here.
 */
export async function readCustomEmbeddingColumnsSql(engine: BrainEngine, local: { search_embedding_column?: string; embedding_columns?: Record<string, unknown> } | undefined): Promise<string[]> {
  const rows = await engine.executeRaw<{ kind: string; value: string }>(
    `SELECT 'column' AS kind, a.attname::text AS value FROM pg_attribute a JOIN pg_type t ON t.oid = a.atttypid
     WHERE a.attrelid = 'content_chunks'::regclass AND NOT a.attisdropped AND t.typname IN ('vector', 'halfvec')
       AND a.attname NOT IN ('embedding', 'embedding_image', 'embedding_multimodal')
     UNION ALL SELECT 'column', '${DROPPED_COLUMN}' WHERE EXISTS (
       SELECT 1 FROM pg_attribute a WHERE a.attrelid = 'content_chunks'::regclass AND a.attisdropped AND a.attlen = -1 AND (a.attstorage = 'e' OR a.atttypmod > 0)
         AND a.attnum > (SELECT e.attnum FROM pg_attribute e WHERE e.attrelid = a.attrelid AND e.attname = 'embedding'))
     UNION ALL SELECT key, value FROM config WHERE key IN ('search_embedding_column', 'embedding_columns')`,
  );
  const names = new Set<string>();
  const redefined = (columns: unknown) => {
    if (columns !== null && typeof columns === 'object' && Object.hasOwn(columns, 'embedding')) names.add('embedding');
  };
  if (local?.search_embedding_column) names.add(local.search_embedding_column);
  for (const { kind, value } of rows) if (kind !== 'embedding_columns' && value) names.add(value);
  names.delete('embedding');
  redefined(local?.embedding_columns);
  for (const { kind, value } of rows) {
    if (kind !== 'embedding_columns' || !value) continue;
    try {
      redefined(JSON.parse(value));
    } catch {
      // silent-read-ok: search ignores a registry that is not valid JSON, and so does the receipt.
    }
  }
  return [...names].sort();
}

/** `space` is the model and width that embed text now; null when no model is configured. */
export async function readChunkEvidenceByPageIdsSql(
  engine: BrainEngine,
  pageIds: number[],
  space: { model: string; dims: number | null } | null,
): Promise<Map<number, ChunkEvidenceRow>> {
  if (pageIds.length === 0) return new Map();
  const image = trustedSql(`(cc.modality = 'image' AND (cc.embedding_image IS NOT NULL OR cc.embedding_multimodal IS NOT NULL))`);
  const current = space ? currentSpaceChunkFragment('embedding', space.model, space.dims) : sqlFragment`false`;
  const q = renderFragment(sqlFragment`SELECT cc.page_id,
            count(*)::text AS total_chunks,
            count(*) FILTER (WHERE cc.search_vector IS NOT NULL)::text AS indexed_chunks,
            count(*) FILTER (WHERE cc.embedding IS NOT NULL OR ${image})::text AS embedded_chunks,
            count(*) FILTER (WHERE (cc.embedding IS NOT NULL OR ${image})
              AND (cc.embedded_text_hash <> md5(cc.chunk_text) OR (cc.embedded_text_hash IS NULL AND cc.modality <> 'image')))::text AS stale_embedded_chunks,
            count(*) FILTER (WHERE (cc.embedding IS NOT NULL OR ${image})
              AND NOT (cc.modality <> 'image' AND cc.embedded_at IS NOT NULL AND ${current}))::text AS other_model_chunks,
            count(*) FILTER (WHERE cc.modality <> 'image' AND (cc.embedding_image IS NOT NULL OR cc.embedding_multimodal IS NOT NULL))::text AS other_column_chunks,
            max(cc.model) AS latest_model,
            min(cc.embedded_text_hash) FILTER (
              WHERE cc.embedded_text_hash IS NOT NULL AND cc.embedded_text_hash <> md5(cc.chunk_text)
            ) AS stale_embed_hash
     FROM content_chunks cc
     JOIN pages p ON p.id = cc.page_id
     WHERE cc.page_id = ANY(${pageIds}::int[])
       AND ${trustedSql(chunkGenerationFilter('p', 'cc'))}
     GROUP BY cc.page_id`);
  const rows = await engine.executeRaw<Record<string, string | null> & { page_id: number }>(q.text, q.params);
  return new Map(
    rows.map((r) => [
      Number(r.page_id),
      {
        total_chunks: Number(r.total_chunks),
        indexed_chunks: Number(r.indexed_chunks),
        embedded_chunks: Number(r.embedded_chunks),
        stale_embedded_chunks: Number(r.stale_embedded_chunks),
        other_model_chunks: Number(r.other_model_chunks),
        other_column_chunks: Number(r.other_column_chunks),
        latest_model: r.latest_model ?? null,
        stale_embed_hash: r.stale_embed_hash ?? null,
      },
    ]),
  );
}

export interface StoredPageChunks {
  page_kind: PageKind;
  title: string;
  mode: string | null;
  corpus_generation: string | null;
  chunks: Array<{ chunk_text: string; chunk_source: string | null; embedding_input_hash: string | null }>;
}

/** The pages' current chunks in order, each with the embedding input recorded when its vector was written, and what that input is made from. */
export async function readStoredChunksSql(engine: BrainEngine, pageIds: number[]): Promise<Map<number, StoredPageChunks>> {
  if (pageIds.length === 0) return new Map();
  const q = renderFragment(sqlFragment`SELECT p.id, p.page_kind, p.title, p.contextual_retrieval_mode AS mode, p.corpus_generation,
            cc.chunk_text, cc.chunk_source, cc.embedding_input_hash
     FROM content_chunks cc JOIN pages p ON p.id = cc.page_id
     WHERE cc.page_id = ANY(${pageIds}::int[]) AND ${trustedSql(chunkGenerationFilter('p', 'cc'))}
     ORDER BY p.id, cc.chunk_index`);
  const rows = await engine.executeRaw<Omit<StoredPageChunks, 'chunks'> & StoredPageChunks['chunks'][number] & { id: number }>(q.text, q.params);
  const pages = new Map<number, StoredPageChunks>();
  for (const { id, chunk_text, chunk_source, embedding_input_hash, ...page } of rows) {
    const entry = pages.get(Number(id)) ?? { ...page, chunks: [] };
    pages.set(Number(id), entry);
    entry.chunks.push({ chunk_text, chunk_source, embedding_input_hash });
  }
  return pages;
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

/** Those of a source's pages whose chunks gbrain will rebuild: one queued after a change that leaves the page's text alone, such as its trust tier, included. */
export async function readPagesAwaitingRebuildSql(engine: BrainEngine, sourceIncarnation: string, pageIds: number[]): Promise<Set<number>> {
  const queued = await engine.executeRaw<{ id: number }>(
    `SELECT p.id FROM pages p JOIN page_projection_jobs j ON j.source_incarnation = $1::uuid AND j.slug = p.slug WHERE p.id = ANY($2::int[])`,
    [sourceIncarnation, pageIds],
  );
  return new Set([...(await readNeedsRederivePageIdsSql(engine, pageIds)), ...queued.map((row) => Number(row.id))]);
}

/**
 * Whether every page removed from the source since it was added left a record. Classic writing removes pages without one,
 * so the source must be newer than managed writing, and managed writing must never have been turned off since.
 */
export async function readRemovalsRecordedSql(engine: BrainEngine, sourceId: string): Promise<boolean> {
  const [row] = await engine.executeRaw<{ recorded: boolean | null }>(
    `SELECT s.created_at > b.activated_at AND b.enabled AND b.mode_epoch <= 2 AS recorded
     FROM sources s CROSS JOIN persistence_brain b WHERE s.id = $1 AND b.singleton = 1`,
    [sourceId],
  );
  return row?.recorded === true;
}

/** A page whose row is gone: purged on request, or deleted and then cleaned up. */
export interface GonePage {
  slug: string;
  kind: 'purged' | 'removed';
  content_hash: string | null;
  request_id: string | null;
  removed_at: string;
  /** Active facts about, filed on or extracted from it are still there. */
  facts_left: boolean;
}

/**
 * The latest page known to be gone at each slug, or at each of `slugs`. Three records show one: a purge, a committed
 * write to a page id that no longer exists, and a committed write to a slug no page holds that was not renamed away since.
 * The slug may belong to a newer page by now; then only facts older than the removal and filed on the slug count as left.
 */
export async function readGonePagesSql(engine: BrainEngine, sourceId: string, sourceIncarnation: string, slugs: string[] | null): Promise<Map<string, GonePage>> {
  const q = renderFragment(sqlFragment`WITH held AS (
       SELECT slug, id FROM pages WHERE source_id = ${sourceId}
     ), writes AS (
       SELECT r.slug, r.page_id, r.id, r.sequence, r.created_at, r.outcome FROM persistence_requests r
       WHERE r.source_id = ${sourceId} AND r.source_incarnation = ${sourceIncarnation}::uuid AND r.state = 'committed'
         AND r.outcome->>'noop' IS DISTINCT FROM 'true' AND (${slugs}::text[] IS NULL OR r.slug = ANY(${slugs}::text[]))
     ), renamed AS (
       SELECT outcome->>'renamed_from' AS slug, max(sequence) AS sequence FROM persistence_requests
       WHERE source_id = ${sourceId} AND source_incarnation = ${sourceIncarnation}::uuid AND state = 'committed' AND outcome ? 'renamed_from'
       GROUP BY 1
     ), removed AS (
       SELECT DISTINCT ON (w.slug) w.slug, w.id, w.created_at FROM writes w LEFT JOIN renamed n ON n.slug = w.slug
       WHERE (w.page_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM pages g WHERE g.id = w.page_id))
          OR (w.outcome->>'slug' = w.slug AND w.outcome->>'status' IS DISTINCT FROM 'duplicate'
            AND NOT EXISTS (SELECT 1 FROM held h WHERE h.slug = w.slug)
            AND COALESCE(n.sequence, 0) < w.sequence)
       ORDER BY w.slug, w.sequence DESC
     ), purged AS (
       SELECT DISTINCT ON (slug) slug, content_hash, request_id, purged_at FROM page_purges
       WHERE source_id = ${sourceId} AND (${slugs}::text[] IS NULL OR slug = ANY(${slugs}::text[]))
       ORDER BY slug, purged_at DESC
     ), gone AS (
       SELECT COALESCE(p.slug, r.slug) AS slug, p.slug IS NOT NULL AND (r.created_at IS NULL OR r.created_at <= p.purged_at) AS purged,
              p.content_hash, p.request_id AS purge_request, p.purged_at, r.id AS removal_request, r.created_at
       FROM removed r FULL JOIN purged p ON p.slug = r.slug
     ), latest AS (
       SELECT slug, CASE WHEN purged THEN 'purged' ELSE 'removed' END AS kind, CASE WHEN purged THEN content_hash END AS content_hash,
              CASE WHEN purged THEN purge_request ELSE removal_request END AS request_id, CASE WHEN purged THEN purged_at ELSE created_at END AS removed_at
       FROM gone
     )
     SELECT l.slug, l.kind, l.content_hash, l.request_id::text AS request_id, l.removed_at::text AS removed_at,
            EXISTS (SELECT 1 FROM facts f WHERE f.source_id = ${sourceId} AND ${trustedSql(survivingFactSql('f', 'l.slug'))}
              AND (NOT EXISTS (SELECT 1 FROM held h WHERE h.slug = l.slug)
                OR (f.created_at <= l.removed_at AND (f.source_markdown_slug IS NULL OR f.source_markdown_slug = l.slug)))) AS facts_left
     FROM latest l ORDER BY l.slug`);
  return new Map((await engine.executeRaw<GonePage>(q.text, q.params)).map((row) => [row.slug, row]));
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

/** What is left of a soft-deleted page in each of the six derived view tables. */
export async function probeDeletedDerivedViewsSql(
  engine: BrainEngine,
  args: { sourceId: string; slug: string; pageId: number },
): Promise<DerivedViewsCleared> {
  const [chunkRow, tlRow, linkRow, takeRow, rawRow, factRow] = await Promise.all([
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
    engine.executeRaw<{ cnt: string }>(
      renderFragment(sqlFragment`SELECT count(*)::text AS cnt FROM facts
       WHERE source_id = ${trustedSql('$1')} AND ${trustedSql(survivingFactSql('facts', '$2'))}`).text,
      [args.sourceId, args.slug],
    ),
  ]);
  const none = (row: { cnt: string } | undefined): boolean => Number(row?.cnt ?? 0) === 0;
  return {
    chunks: Number(chunkRow[0]?.total ?? 0) === 0,
    timeline_entries: none(tlRow[0]),
    links_csr: none(linkRow[0]),
    vectors: Number(chunkRow[0]?.vecs ?? 0) === 0,
    takes_and_facts: none(takeRow[0]) && none(factRow[0]),
    raw_data: none(rawRow[0]),
  };
}

export const UNBOUND_HOLD_PATH = 'unbound-hold';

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

/** Where the rename record leads from each slug a connector holds: the slugs, its own included, and the pages now at them. */
export async function readHeldSlugReachSql(engine: BrainEngine, sourceId: string, slugs: string[]): Promise<Map<string, { slugs: string[]; page_ids: string[] }>> {
  if (slugs.length === 0) return new Map();
  const q = renderFragment(sqlFragment`SELECT h.slug,
            ARRAY(${trustedSql(holdReachCte('h'))} SELECT s FROM reach) AS slugs,
            ARRAY(${trustedSql(holdReachCte('h'))} SELECT p.id::text FROM reach r JOIN pages p ON p.source_id = h.source_id AND p.slug = r.s) AS page_ids
     FROM (SELECT ${sourceId}::text AS source_id, unnest(${slugs}::text[]) AS slug) h`);
  const rows = await engine.executeRaw<{ slug: string; slugs: string[]; page_ids: string[] }>(q.text, q.params);
  return new Map(rows.map((row) => [row.slug, row]));
}

/**
 * What the chat-history connectors and the conversation archive keep, as config rows, about the conversations they could not
 * bring into a source. A row that says nothing about a failure is left out, unless its text does not look like a record at all.
 */
export async function readConversationLedgersSql(engine: BrainEngine, sourceId: string): Promise<{ connector: string[]; archive: Array<{ key: string; value: string }> }> {
  const source = `.source.${sourceId}.`;
  const archive = `${BULK_CONFIG_EXCLUDED_PREFIX}${sourceId}.`;
  const rows = await engine.executeRaw<{ key: string; value: string; archive: boolean }>(
    `SELECT key, value, starts_with(key, $2) AS archive FROM config
     WHERE (starts_with(key, 'connectors.') AND right(key, length($1) + 6) = $1 || 'failed' AND value <> '')
        OR (starts_with(key, 'connectors.') AND right(key, length($1) + 7) = $1 || 'pending' AND value <> '')
        OR (starts_with(key, $2) AND (value LIKE '%"held"%' OR value LIKE '%"unsaved"%' OR value LIKE '%"pending"%' OR value NOT LIKE '{"%}'))`,
    [source, archive],
  );
  return {
    connector: rows.filter((row) => !row.archive).map((row) => row.value),
    archive: rows.filter((row) => row.archive).map((row) => ({ key: row.key.slice(archive.length), value: row.value })),
  };
}

/** The source's conversation pages by what their import recorded of the conversation: its id, that id's hash, and the page id without its part number. */
export async function readConversationPagesSql(
  engine: BrainEngine,
  sourceId: string,
  named: { sessions: string[]; hashes: string[]; stems: string[] },
): Promise<Array<{ page_id: string; slug: string; session: string | null; hash: string | null; stem: string | null }>> {
  return engine.executeRaw(
    `SELECT * FROM (
       SELECT id::text AS page_id, slug, frontmatter->'transcript_import'->>'session_id' AS session,
              substring(frontmatter->>'id' from '-([0-9a-f]{16})-p[0-9]+$') AS hash,
              substring(frontmatter->>'id' from '^(.*)-p[0-9]+$') AS stem
       FROM pages WHERE source_id = $1) p
     WHERE session = ANY($2::text[]) OR hash = ANY($3::text[]) OR stem = ANY($4::text[])`,
    [sourceId, named.sessions, named.hashes, named.stems],
  );
}

/** Those of the write requests a connector, chat or archive import was still waiting for that are not known to be committed. */
export async function readUncommittedRequestsSql(engine: BrainEngine, sourceId: string, sourceIncarnation: string, requests: string[]): Promise<Set<string>> {
  if (requests.length === 0) return new Set();
  const committed = await engine.executeRaw<{ request: string }>(
    `SELECT request_id::text AS request FROM persistence_requests
     WHERE source_id = $1 AND source_incarnation = $2::uuid AND state = 'committed' AND request_id::text = ANY($3::text[])`,
    [sourceId, sourceIncarnation, requests],
  );
  const done = new Set(committed.map((row) => row.request));
  return new Set(requests.filter((request) => !done.has(request)));
}

/**
 * Writes whose text a page does not show although gbrain accepted it: one that is not published yet, and an import by a
 * connector, a chat-history sync or the conversation archive that ended without being saved after its run had moved on, until a
 * later import of the page is. A connector's intent counts in every format, a retired one of an older version included. Any
 * other write that ended that way was answered to its caller. Compaction drops what kind of
 * job a row was: on a source with a connector of its own a failed one may then have been an import, and only the outcome
 * still tells a saved import.
 */
async function readUnsavedWritesSql(engine: BrainEngine, sourceId: string, sourceIncarnation: string, connector: boolean): Promise<Array<{ slug: string; page_id: string | null; reason_code: string }>> {
  return engine.executeRaw(
    `SELECT DISTINCT r.slug, r.page_id::text AS page_id, CASE WHEN r.state NOT IN ('failed','conflict','cancelled') THEN 'write_not_published'
              WHEN r.operation = 'submit_job' AND r.intent IS NULL THEN 'failed_write_not_identified' ELSE 'import_not_saved' END AS reason_code
     FROM persistence_requests r
     WHERE r.source_id = $1 AND r.source_incarnation = $2::uuid AND r.state <> 'committed'
       AND (r.state NOT IN ('failed','conflict','cancelled')
         OR (r.operation = 'put_page' AND r.client_request_id ~ '^transcript-[0-9a-f]{40}-[0-9]+$' AND NOT EXISTS (
           SELECT 1 FROM persistence_requests n
           WHERE n.source_id = r.source_id AND n.source_incarnation = r.source_incarnation AND n.slug = r.slug AND n.sequence > r.sequence
             AND n.state = 'committed' AND n.operation = 'put_page' AND n.client_request_id ~ '^transcript-[0-9a-f]{40}-[0-9]+$'))
         OR (r.operation = 'submit_job' AND (r.intent->>'kind' ~ '^(managed_)?connector_.*(import|delete)$' OR ($3::boolean AND r.intent IS NULL AND NOT starts_with(r.slug, '__managed_'))) AND NOT EXISTS (
           SELECT 1 FROM persistence_requests n
           WHERE n.source_id = r.source_id AND n.source_incarnation = r.source_incarnation AND n.slug = r.slug AND n.sequence > r.sequence
             AND n.state = 'committed' AND n.operation = 'submit_job' AND (n.intent->>'kind' ~ '^(managed_)?connector_.*(import|delete)$' OR n.outcome ? 'connector_database'))))`,
    [sourceId, sourceIncarnation, connector],
  );
}

export async function readSourceHoldsSql(
  engine: BrainEngine,
  sourceId: string,
  sourceIncarnation: string,
  connector: boolean,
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
  const [syncHolds, gateHoldRows, unsavedWrites] = await Promise.all([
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
    readUnsavedWritesSql(engine, sourceId, sourceIncarnation, connector),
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

  for (const { slug, page_id, reason_code } of unsavedWrites) {
    const id = canonicalPageId(page_id);
    out.push({
      path: slug ? `${normalizeSlug(slug)}.md` : UNBOUND_HOLD_PATH,
      other_paths: [],
      slug: slug ? normalizeSlug(slug) : null,
      page_ids: id ? [id] : [],
      match_name: slug ? 'always' : 'never',
      reached_slugs: [],
      unidentified: page_id !== null && id === null,
      kind: 'held',
      reason_code,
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

/** The pages an effect covers beside its request's own page: a fact withdrawn or purged from several pages is one effect. */
const EFFECT_TARGETS = trustedSql(`CASE WHEN jsonb_typeof(pe.data->'targets') = 'array' THEN pe.data->'targets' ELSE '[]'::jsonb END`);

export async function readSourcePendingOrFailedEffectsSql(
  engine: BrainEngine,
  sourceId: string,
  sourceIncarnation: string,
  slugs: string[] | null,
): Promise<PersistenceEffectRow[]> {
  const named = slugs && slugs.length > 0 ? slugs : null;
  const q = renderFragment(sqlFragment`SELECT pe.kind, pe.state, pe.revision::text AS revision, pe.error_code, pe.updated_at::text AS updated_at
     FROM persistence_effects pe
     JOIN persistence_requests pr ON pr.id = pe.request_id
     WHERE pr.source_id = ${sourceId}
       AND pr.source_incarnation = ${sourceIncarnation}::uuid
       AND pe.state <> 'committed'
       AND NOT (pe.data ? 'settled')
       AND (${named}::text[] IS NULL OR pr.slug = ANY(${named}::text[]) OR pe.data ? 'source_scan' OR EXISTS (
         SELECT 1 FROM jsonb_array_elements(${EFFECT_TARGETS}) t WHERE t->>'slug' = ANY(${named}::text[])))
     ORDER BY pe.updated_at DESC`);
  return engine.executeRaw<PersistenceEffectRow>(q.text, q.params);
}

export interface ReplayTarget {
  sourceId: string;
  sourceIncarnation: string;
  lastCommit: string | null;
  /** The page row the receipt described, or null for an effect on the whole source. */
  page: PageReceiptRow | null;
  /** The path the caller asked for, which another page may have taken since. */
  requestedPath: string | null;
  /** The other path those words could mean, which no page recorded when the receipt was built. */
  otherReading: string | null;
}

/**
 * True while the source head and the page are still what the receipt described, holding both rows until the effect
 * commits. A row another writer holds counts as changed: waiting for a page while holding its source can deadlock with a
 * page write that goes on to update the source.
 */
export async function lockReplayTargetTxSql(tx: WorkLeaseSqlExec, target: ReplayTarget): Promise<boolean> {
  const source = await tx.executeRaw(
    `SELECT 1 AS ok FROM sources WHERE id = $1 AND incarnation = $2::uuid AND last_commit IS NOT DISTINCT FROM $3::text AND NOT archived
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
       AND NOT EXISTS (SELECT 1 FROM pages o WHERE o.source_id = $2 AND o.id <> $1
         AND (o.source_path = $9::text OR (o.source_path = $8::text AND (o.deleted_at IS NULL OR $4::text IS DISTINCT FROM $8::text))))
     FOR SHARE SKIP LOCKED`,
    [target.page.id, target.sourceId, target.page.slug, target.page.source_path, target.page.knowledge_revision, target.page.content_hash, target.page.deleted_at !== null, target.requestedPath, target.otherReading],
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
