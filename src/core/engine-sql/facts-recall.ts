/**
 * Group 5 facts statements, recall's candidate-pool reads (docs/research/rust-cli-contract-map.md, "Facts queries, purge and
 * unlinked-fact checks"). Each function runs the statement `search/fact-relevance.ts` and `facts/question-recall.ts` ran through
 * `executeRaw`, on the engine's own `executeRaw`; only its home moved. They read under the pool's read policy
 * (`poolWhere` in facts-trust.ts), so a row the caller cannot see never shapes what a caller sees.
 *
 * Six are byte-identical to the statement the caller sent (the placeholders were each used once, in order, so the renderer
 * numbers them as the caller did). `listNearestFacts` is not: the caller hand-numbered the query vector, the model and the
 * dimensions and used each twice; the renderer binds each once per use, so those three values are sent twice and the
 * placeholders after the pool's own are numbered in the order they appear. The same rows come back (test/facts-rest-sites-sql-pin.test.ts
 * pins the new text; test/engine-parity/facts-rest-sites.test.ts pins the rows).
 */
import { rederiveHiddenSql } from '../eligibility/sql.ts';
import { CONVERSATION_SLOT_SQL } from '../chronicle/ontology.ts';
import { SCOPED_SLOT_BASES, type SlotRow } from '../facts/slots.ts';
import { addDays } from '../temporal-grammar.ts';
import type { FactCandidate } from '../search/fact-relevance.ts';
import type { HnswIterativeScanMode } from '../search/hnsw-iterative-scan.ts';
import { RETRACTION } from '../search/saved-facts-match.ts';
import { VECTOR_EXTENSION_VERSION_SQL } from '../search/vector-statement.ts';
import { withVectorSettings } from '../search/vector-settings.ts';
import { supportsHnswIterativeScan } from '../vector-index.ts';
import { renderFragment, sqlFragment, trustedSql, type SqlFragment } from './fragment.ts';
import {
  endedFactLiteralSql, FACT_POOL_COLUMNS, poolWhere, relevanceSimilarity,
  type EngineRawRead, type EngineRawTransaction, type FactPoolFilters, type FactPoolScope, type RelevanceVector,
} from './facts-trust.ts';
import type { FactRowSqlShape } from './facts.ts';
import { pageReadFilter } from '../search/read-policy-sql.ts';
import { memberFactAdmitSql } from '../access/member-facts.ts';
import type { PageReadScope } from '../types.ts';

/** Master recall candidates include a normalized value; other fact-pool consumers do not project it. */
const RECALL_COLUMNS = 'f.id, f.fact, f.kind, f.entity_slug, f.source_id, f.source, f.valid_from, f.valid_until, f.created_at, f.claim_metric, f.claim_period, f.source_markdown_slug, f.visibility, f.attributed_to, f.dimension, f.value, f.value_hash';
/** Constant candidate text keeps the caller's out-of-order bind slots ahead of the live pool policy. */
const SLOT_CANDIDATES_SQL = trustedSql(`WITH cand AS MATERIALIZED (
       SELECT f.* FROM facts f
       WHERE f.source_id = ANY($6::text[]) AND f.entity_slug = ANY($7::text[])
         AND f.expired_at IS NULL AND f.superseded_by IS NULL AND f.dimension IS NOT NULL AND f.value_hash IS NOT NULL
         AND COALESCE(f.dim_status, 'active') = 'active' AND COALESCE(source, '') LIKE 'cli:extract-conversation-facts%' AND f.source != ALL($2::text[])
         AND f.dimension = ANY($8::text[])
         AND (f.source_id, f.entity_slug, f.dimension) IN (SELECT * FROM unnest($3::text[], $4::text[], $5::text[]))
     )
     SELECT f.id, f.fact, f.kind, f.entity_slug, f.source_id, f.source, f.valid_from, f.valid_until, f.created_at, f.claim_metric, f.claim_period, f.source_markdown_slug, f.visibility, f.attributed_to, f.dimension, f.value, f.value_hash FROM cand f
     WHERE `);
const SCOPED_SLOT_CANDIDATES_PREFIX = trustedSql(`WITH cand AS MATERIALIZED (
       SELECT f.* FROM facts f
       WHERE f.source_id = ANY($6::text[]) AND f.entity_slug = ANY($7::text[])
         AND f.expired_at IS NULL AND f.superseded_by IS NULL AND f.dimension IS NOT NULL AND f.value_hash IS NOT NULL
         AND COALESCE(f.dim_status, 'active') = 'active' AND COALESCE(source, '') LIKE 'cli:extract-conversation-facts%' AND f.source != ALL($2::text[])`);
const SCOPED_SLOT_CANDIDATES_GAP = trustedSql('\n         \n');
const SCOPED_SLOT_CANDIDATES_TAIL = trustedSql(`         AND EXISTS (
         SELECT 1 FROM unnest($3::text[], $4::text[], $5::text[]) AS s(source_id, entity_slug, dimension)
         WHERE f.source_id = s.source_id AND f.entity_slug = s.entity_slug
           AND (f.dimension = s.dimension OR (s.dimension = ANY($8::text[]) AND f.dimension LIKE s.dimension || ':%'))
       )
     )
     SELECT f.id, f.fact, f.kind, f.entity_slug, f.source_id, f.source, f.valid_from, f.valid_until, f.created_at, f.claim_metric, f.claim_period, f.source_markdown_slug, f.visibility, f.attributed_to, f.dimension, f.value, f.value_hash FROM cand f
     WHERE `);
const SLOT_CANDIDATES_TAIL_SQL = trustedSql(`
     ORDER BY f.valid_from, f.id`);

/** Constant cue text likewise retains the caller's higher candidate slots after the two pool binds. */
const CALL_OFF_CANDIDATES_SQL = trustedSql(`WITH cand AS MATERIALIZED (
       SELECT f.* FROM facts f
       WHERE f.source_id = ANY($6::text[]) AND f.entity_slug = ANY($7::text[])
         AND f.expired_at IS NULL AND f.superseded_by IS NULL AND (f.valid_until IS NULL OR f.valid_until > now())
         AND f.source != ALL($2::text[]) AND f.valid_from IS NOT NULL
         AND (f.source_id, f.entity_slug) IN (SELECT * FROM unnest($4::text[], $5::text[]))
         AND f.fact ~* $3
     )
     SELECT f.id, f.fact, f.kind, f.entity_slug, f.source_id, f.source, f.valid_from, f.valid_until, f.created_at, f.claim_metric, f.claim_period, f.source_markdown_slug, f.visibility, f.attributed_to, f.dimension, f.value, f.value_hash FROM (SELECT f.*, row_number() OVER (PARTITION BY f.source_id, f.entity_slug ORDER BY (CASE WHEN f.valid_from IS NULL OR f.valid_from > now() THEN f.created_at ELSE f.valid_from END) DESC, f.id DESC) AS call_off_rank
       FROM cand f WHERE `);
const CALL_OFF_CANDIDATES_TAIL_SQL = trustedSql(`) f
     WHERE f.call_off_rank <= $8`);

// The vetted builder below is named in scripts/check-engine-sql-dynamic.ts: it wraps one constant fragment.
function conversationSlotSql(): string { return CONVERSATION_SLOT_SQL; }

/** GBRA-574 B5: plain cancellation words the call-off cue adds to saved-facts-match.ts's RETRACTION. Fixed, never configurable. */
export const CALLED_OFF = String.raw`rumour|rumor|called off|cancelled|canceled|fell through|not happening|never happened|no longer planned`;
/** The Postgres regex a call-off cue fact matches (`\m...\M` word bounds). */
export const CALL_OFF_SQL = String.raw`\m(${RETRACTION}|${CALLED_OFF})\M`;
/** Cue facts read per entity at most, the newest first. */
export const CALL_OFF_DEPTH = 50;

/** The type and declared dimensions of the facts embedding column (`atttypmod`; 0 or less when undeclared), or null when there is none. */
export async function readFactsEmbeddingColumn(raw: EngineRawRead): Promise<{ type: string; dims: number } | null> {
  const [row] = await raw<{ type: string; dims: number }>(
    `SELECT t.typname AS type, a.atttypmod AS dims FROM pg_attribute a JOIN pg_type t ON t.oid = a.atttypid
     WHERE a.attrelid = to_regclass('facts') AND a.attname = 'embedding' AND NOT a.attisdropped`);
  return row ?? null;
}

export type SlotFactRow = SlotRow & Omit<FactCandidate, 'entity'>;

/** `includeScoped`: a slot of a SCOPED_SLOT_BASES dimension (lead, vendor) also matches the rows of its `base:scope` dimensions. */
export interface SlotRowsOptions { includeScoped?: boolean }
export type CueFactRow = FactCandidate;
export type { FactRowSqlShape };
export type PoolFactRow = FactCandidate & { similarity?: number | null };

export interface NearestFactsQuery {
  scope: FactPoolScope;
  filters?: FactPoolFilters;
  /** The query embedding, its column type, and the model and dimensions a row must carry. */
  vector: RelevanceVector;
  /** Whether the facts embedding column declares its dimensions (when it does not, rows are also matched on `vector_dims`). */
  declared: boolean;
  limit: number;
  /** Set: the read runs in a transaction that sets the HNSW iterative-scan settings first (`off` leaves them as the server has them). */
  hnswIterativeScan?: HnswIterativeScanMode;
}

/** One fact the facts arm reserves and the live page that holds it (search/facts-arm.ts applyFactSourcePages). */
export interface FactSourcePageRow { id: number; page_id: number; slug: string; title: string | null; type: string | null }

/**
 * The facts arm's source-page read: for each of `ids`, the live page of its own source whose slug is the fact's
 * `source_markdown_slug`, when that slug is not the fact's entity (a fact held on its entity's page names no other
 * page). Facts of any source; a fact with no such page has no row. The rows come in no set order.
 */
export async function listFactSourcePages(raw: EngineRawRead, ids: readonly number[]): Promise<FactSourcePageRow[]> {
  if (!ids.length) return [];
  const { text, params } = renderFragment(sqlFragment`SELECT f.id, p.id AS page_id, p.slug, p.title, p.type FROM facts f
       JOIN pages p ON p.source_id = f.source_id AND p.slug = f.source_markdown_slug AND p.deleted_at IS NULL AND ${trustedSql(rederiveHiddenSql('pages', 'p'))}
       WHERE f.id = ANY(${[...ids]}::bigint[]) AND f.source_markdown_slug IS DISTINCT FROM f.entity_slug`);
  const rows = await raw<{ id: number | string; page_id: number | string; slug: string; title: string | null; type: string | null }>(text, params);
  return rows.map(r => ({ id: Number(r.id), page_id: Number(r.page_id), slug: r.slug, title: r.title, type: r.type }));
}

/** A fact's holding page ref (`listFactHoldingRefs`): its source, `source_markdown_slug` as `slug`, and its entity. */
export interface FactHoldingRefRow { id: number; source_id: string; slug: string | null; entity_slug: string | null }

/**
 * Each of `ids`'s source, holding page slug and entity (search/evidence-date.ts `factObservationDates`, for facts
 * that do not carry their holding slug), facts of any source and any state; a missing id has no row. The rows come
 * in no set order. The text is the one evidence-date.ts sent (pinned in test/engine-sql-caller-raw-sql-pins.test.ts).
 */
export async function listFactHoldingRefs(raw: EngineRawRead, ids: readonly number[]): Promise<FactHoldingRefRow[]> {
  if (!ids.length) return [];
  const rows = await raw<{ id: number | string; source_id: string; slug: string | null; entity_slug: string | null }>(
    'SELECT id, source_id, source_markdown_slug AS slug, entity_slug FROM facts WHERE id = ANY($1::bigint[])', [[...ids]]);
  return rows.map(r => ({ ...r, id: Number(r.id) }));
}

/** A typed-claim fact of `listTypedClaimFactsAtPages`. `id` is a JS number; `valid_from` is whatever the driver hands back. */
export interface TypedClaimFactRow {
  id: number;
  source_markdown_slug: string;
  source_id: string;
  entity_slug: string;
  claim_metric: string;
  claim_period: string | null;
  /** Null for a fact with no event date (#10288). */
  valid_from: Date | string | null;
}

/**
 * The facts arm's superseded-claim read (search/facts-arm.ts stampSupersededClaims): the typed-claim facts held on
 * one of `pageSlugs` about one of `entitySlugs`, of any source and any state (expired, superseded and consolidated
 * rows count). The rows come in no set order. The text is the one the arm sent (pinned in
 * test/engine-sql-caller-raw-sql-pins.test.ts).
 */
export async function listTypedClaimFactsAtPages(raw: EngineRawRead, pageSlugs: readonly string[], entitySlugs: readonly string[]): Promise<TypedClaimFactRow[]> {
  const rows = await raw<{ id: number | string; source_markdown_slug: string; source_id: string; entity_slug: string; claim_metric: string; claim_period: string | null; valid_from: Date | string | null }>(
    `SELECT f.id, f.source_markdown_slug, f.source_id, f.entity_slug, f.claim_metric, f.claim_period, f.valid_from FROM facts f
     WHERE f.source_markdown_slug = ANY($1::text[]) AND f.entity_slug = ANY($2::text[]) AND f.claim_metric IS NOT NULL`,
    [[...pageSlugs], [...entitySlugs]]);
  return rows.map(r => ({ ...r, id: Number(r.id) }));
}

/**
 * The pool facts nearest `vector.literal` by cosine distance under the pool's read policy, closest first, with `similarity` on rows
 * whose embedding is comparable. With `hnswIterativeScan` the read is wrapped in the iterative-scan settings of
 * search/vector-settings.ts on one connection.
 */
export async function listNearestFacts(raw: EngineRawRead, transaction: EngineRawTransaction, q: NearestFactsQuery): Promise<PoolFactRow[]> {
  const v = q.vector;
  const cast = v.type === 'halfvec' ? '::halfvec' : '::vector';
  const dimsMatch = q.declared ? sqlFragment`` : sqlFragment` AND vector_dims(f.embedding) = ${v.dims}`;
  // The inner query orders by distance alone so the HNSW index (and its iterative scan) serves it; the outer sort breaks ties
  // inside the limit by fact id. Which rows tie at the cut stays approximate, as any ANN read is.
  const { text, params } = renderFragment(sqlFragment`SELECT ${trustedSql(RECALL_COLUMNS)}, f.similarity FROM (
       SELECT ${trustedSql(RECALL_COLUMNS)}, ${relevanceSimilarity(v)}, f.embedding <=> ${v.literal}${trustedSql(cast)} AS distance FROM facts f WHERE ${poolWhere(q.scope, q.filters)} AND f.embedding IS NOT NULL AND f.embedding_model = ${v.model}${dimsMatch}
        ORDER BY f.embedding <=> ${v.literal}${trustedSql(cast)} LIMIT ${q.limit}) f
       ORDER BY f.distance, f.id`);
  if (!q.hnswIterativeScan) return raw<PoolFactRow>(text, params);
  const mode = q.hnswIterativeScan;
  return transaction(async tx => {
    const iterative = mode !== 'off' && supportsHnswIterativeScan((await tx<{ extversion: string }>(VECTOR_EXTENSION_VERSION_SQL))[0]?.extversion);
    return withVectorSettings((s, vals) => tx(s, vals), iterative, q.limit, 20_000, () => tx<PoolFactRow>(text, params), undefined, mode);
  });
}

/**
 * GBRA-574 B2: every active conversation slot row (dim_status active; ontology observations never shape a window) of the given
 * (source, entity, dimension) slots under exactly the pool's read policy; ordered by valid_from, id. A row whose stored valid_until
 * has passed still ends the value before it; withdrawn and superseded rows never do.
 */
export async function listSlotRows(raw: EngineRawRead, scope: FactPoolScope,
  slots: ReadonlyArray<{ source_id: string; entity_slug: string; dimension: string }>, opts?: SlotRowsOptions): Promise<SlotFactRow[]> {
  const allowedSources = new Set(scope.sourceIds?.length ? scope.sourceIds : [scope.sourceId ?? 'default']);
  const scopedSlots = slots.filter(s => allowedSources.has(s.source_id));
  if (!scopedSlots.length) return [];
  const includeScoped = opts?.includeScoped === true && scopedSlots.some(s => SCOPED_SLOT_BASES.has(s.dimension));
  const slotSources = scopedSlots.map(s => s.source_id), slotEntities = scopedSlots.map(s => s.entity_slug), slotDimensions = scopedSlots.map(s => s.dimension);
  const sources = [...new Set(slotSources)], entities = [...new Set(slotEntities)];
  const candidateSql = includeScoped
    ? sqlFragment`${SCOPED_SLOT_CANDIDATES_PREFIX}${SCOPED_SLOT_CANDIDATES_GAP}${SCOPED_SLOT_CANDIDATES_TAIL}`
    : SLOT_CANDIDATES_SQL;
  const { text, params } = renderFragment(sqlFragment`${candidateSql}${poolWhere(scope, { includeExpired: true })}${SLOT_CANDIDATES_TAIL_SQL}`);
  if (params.length !== 2) throw new Error('slot candidate pool must bind source and audit arrays first');
  params.push(slotSources, slotEntities, slotDimensions, sources, entities, includeScoped ? [...SCOPED_SLOT_BASES] : [...new Set(slotDimensions)]);
  const rows = await raw<SlotFactRow>(text, params);
  return rows.map(r => ({ ...r, id: Number(r.id) }));
}

/** One day window of a point-in-time question, `YYYY-MM-DD` to `YYYY-MM-DD` inclusive. */
export interface DatedFactWindow { start: string; end: string }

/**
 * What `listEntityDatedFacts` reads: the readable dated facts of one source's entity keys. `dimensions` (non-empty) keeps the
 * unslotted rows and the slotted rows of those dimensions or their `base:scope` children; `windows` (non-empty) bring the facts
 * of each window into the `limit` ahead of the rest. Each branch is cut at `limit`.
 */
export interface EntityDatedFactsQuery {
  scope: FactPoolScope;
  sourceId: string;
  slugs: readonly string[];
  dimensions?: readonly string[];
  windows?: ReadonlyArray<DatedFactWindow>;
  limit: number;
}

/** The two branches of the dated-fact read: the pool's active rows, and its ended rows (superseded, or closed by a past valid_until). */
export interface EntityDatedFactRows { active: FactCandidate[]; ended: FactCandidate[] }

/** The window bounds as timestamptz text: each window's first instant, and the first instant after its last day. */
export function datedFactWindowBounds(windows: ReadonlyArray<DatedFactWindow>): { starts: string[]; ends: string[] } {
  return { starts: windows.map(w => `${w.start}T00:00:00Z`), ends: windows.map(w => `${addDays(w.end, 1)}T00:00:00Z`) };
}

/**
 * GST-4534: readable dated facts (`valid_from IS NOT NULL`) of one entity across its keys, in two branches under exactly the pool's
 * read policy and an active dim_status (quarantined ontology rows excluded): the active rows, and the ended rows under
 * ENDED_FACT_SQL that are not retired conversation slot rows. Each branch is the newest `limit` rows by valid_from, id; with
 * windows, the rows of each window come first, one window at a time (a row inside a window, then a row still open at its start).
 * The caller merges the branches. (search/fact-relevance.ts readEntityDatedFacts)
 */
export async function listEntityDatedFacts(raw: EngineRawRead, q: EntityDatedFactsQuery): Promise<EntityDatedFactRows> {
  const dims = q.dimensions?.length ? [...q.dimensions] : null;
  const windows = q.windows?.length ? datedFactWindowBounds(q.windows) : null;
  const build = (pool: SqlFragment, extra: SqlFragment): SqlFragment => {
    const dimSql = dims
      ? sqlFragment` AND (f.dimension IS NULL OR f.dimension = ANY(${dims}::text[]) OR split_part(f.dimension, ':', 1) = ANY(${dims}::text[]))`
      : sqlFragment``;
    const baseWhere = sqlFragment`${pool}${extra} AND COALESCE(f.dim_status, 'active') = 'active'
         AND f.source_id = ${q.sourceId} AND f.entity_slug = ANY(${[...q.slugs]}::text[])
         AND f.valid_from IS NOT NULL${dimSql}`;
    if (!windows) {
      return sqlFragment`SELECT ${trustedSql(FACT_POOL_COLUMNS)} FROM facts f WHERE ${baseWhere} ORDER BY f.valid_from DESC, f.id DESC LIMIT ${q.limit}`;
    }
    return sqlFragment`WITH w(idx, s, e) AS (
         SELECT idx, s, e FROM unnest(${windows.starts}::timestamptz[], ${windows.ends}::timestamptz[]) WITH ORDINALITY AS t(s, e, idx)
       ), matched AS (
         SELECT ${trustedSql(FACT_POOL_COLUMNS)},
           COALESCE((SELECT MAX(CASE WHEN f.valid_from >= w.s AND f.valid_from < w.e THEN 2 WHEN f.valid_from < w.s AND (f.valid_until IS NULL OR f.valid_until > w.s) THEN 1 ELSE 0 END) FROM w), 0) AS _wtier,
           COALESCE(
             (SELECT MIN(w.idx) FROM w WHERE f.valid_from >= w.s AND f.valid_from < w.e),
             (SELECT MIN(w.idx) FROM w WHERE f.valid_from < w.s AND (f.valid_until IS NULL OR f.valid_until > w.s)),
             0
           ) AS _widx
         FROM facts f
         WHERE ${baseWhere}
       ), ranked AS (
         SELECT f.*,
           ROW_NUMBER() OVER (PARTITION BY f._widx ORDER BY f._wtier DESC, f.valid_from DESC, f.id DESC) AS _wrank
         FROM matched f
       )
       SELECT ${trustedSql(FACT_POOL_COLUMNS)} FROM ranked f
       ORDER BY (CASE WHEN f._wtier > 0 THEN 1 ELSE 0 END) DESC,
         CASE WHEN f._wtier > 0 THEN f._wrank ELSE 0 END ASC,
         f._wtier DESC, f.valid_from DESC, f.id DESC
       LIMIT ${q.limit}`;
  };
  const active = build(poolWhere(q.scope, undefined), sqlFragment``);
  const ended = build(poolWhere(q.scope, { includeExpired: true }),
    sqlFragment` AND ${endedFactLiteralSql()} AND NOT (f.dimension IS NOT NULL AND ${trustedSql(conversationSlotSql())} AND (f.expired_at IS NOT NULL OR f.superseded_by IS NOT NULL))`);
  const run = (fragment: SqlFragment) => { const { text, params } = renderFragment(fragment); return raw<FactCandidate>(text, params); };
  const [activeRows, endedRows] = await Promise.all([run(active), run(ended)]);
  return { active: activeRows, ended: endedRows };
}

/**
 * GBRA-574 F (D1): the distinct (source_id, entity_slug) pairs among `keys` that hold an active fact in the pool under its read
 * policy and have no live page at that slug (an unbacked name key), at most `limit`, by source then slug.
 */
export async function listPoolUnbackedKeys(raw: EngineRawRead, scope: FactPoolScope, keys: readonly string[], limit: number): Promise<Array<{ source_id: string; entity_slug: string }>> {
  const { text, params } = renderFragment(sqlFragment`SELECT DISTINCT f.source_id COLLATE "C", f.entity_slug COLLATE "C" FROM facts f WHERE ${poolWhere(scope, undefined)} AND f.entity_slug = ANY(${[...keys]}::text[])
       AND NOT EXISTS (SELECT 1 FROM pages p WHERE p.source_id = f.source_id AND p.slug = f.entity_slug AND p.deleted_at IS NULL)
     ORDER BY f.source_id COLLATE "C", f.entity_slug COLLATE "C" LIMIT ${limit}`);
  return raw<{ source_id: string; entity_slug: string }>(text, params);
}

/**
 * GBRA-574 B5: the cue facts that retract or call off a fact: for each (source, entity) pair, the newest CALL_OFF_DEPTH active pool
 * facts whose text matches the call-off words, under exactly the pool's read policy.
 */
export async function listCallOffCueFacts(raw: EngineRawRead, scope: FactPoolScope, pairs: ReadonlyArray<{ source_id: string; entity_slug: string }>): Promise<CueFactRow[]> {
  const allowedSources = new Set(scope.sourceIds?.length ? scope.sourceIds : [scope.sourceId ?? 'default']);
  const scopedPairs = pairs.filter(p => allowedSources.has(p.source_id));
  if (!scopedPairs.length) return [];
  const sources = [...new Set(scopedPairs.map(p => p.source_id))], entities = [...new Set(scopedPairs.map(p => p.entity_slug))];
  const { text, params } = renderFragment(sqlFragment`${CALL_OFF_CANDIDATES_SQL}${poolWhere(scope, undefined)}${CALL_OFF_CANDIDATES_TAIL_SQL}`);
  if (params.length !== 2) throw new Error('call-off candidate pool must bind source and audit arrays first');
  params.push(CALL_OFF_SQL, scopedPairs.map(p => p.source_id), scopedPairs.map(p => p.entity_slug), sources, entities, CALL_OFF_DEPTH);
  return raw<FactCandidate>(text, params);
}

/** The distinct (source_id, entity_slug) pairs with a fact in the authorized, filtered pool (the namesake check runs on these before any ranking). */
export async function listPoolEntityPairs(raw: EngineRawRead, scope: FactPoolScope, filters: FactPoolFilters): Promise<Array<{ source_id: string; entity_slug: string }>> {
  const { text, params } = renderFragment(sqlFragment`SELECT DISTINCT f.source_id COLLATE "C", f.entity_slug COLLATE "C" FROM facts f WHERE ${poolWhere(scope, filters)} AND f.entity_slug IS NOT NULL ORDER BY f.source_id COLLATE "C", f.entity_slug COLLATE "C"`);
  return raw<{ source_id: string; entity_slug: string }>(text, params);
}

/** The whole fact rows of these ids within these sources (recall's final read; the caller strips the embedding). */
export async function listFactRowsByIds(raw: EngineRawRead, sourceIds: readonly string[], ids: readonly number[]): Promise<FactRowSqlShape[]> {
  return raw<FactRowSqlShape>('SELECT * FROM facts WHERE source_id = ANY($1::text[]) AND id = ANY($2::bigint[])', [[...sourceIds], [...ids]]);
}

/** One fact's written day: `d` is `YYYY-MM-DD` in UTC, as the database writes it (a driver's timestamp parse reads years 1-99 as 19xx). */
export interface FactWrittenDateRow { id: number | string; d: string }

/** The statement `ops/qm-memory.ts` ran through `executeRaw` for memory_recall's dates, byte for byte. A fact with no event date (`valid_from` is nullable since migration v339) gets the day it was saved. */
export const FACT_WRITTEN_DATES_SQL = `SELECT id, to_char(COALESCE(valid_from, created_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS d FROM facts WHERE id = ANY($1::bigint[])`;

/** The written day of each of the facts `ids` (memory_recall's date column); a missing id has no row, and the rows come in no set order. */
export async function readFactWrittenDates(raw: EngineRawRead, ids: readonly number[]): Promise<FactWrittenDateRow[]> {
  return raw<FactWrittenDateRow>(FACT_WRITTEN_DATES_SQL, [[...ids]]);
}

/** One fact id of the caller's own member page (`readOwnMemberFactIds`). */
export interface OwnMemberFactIdRow { id: number | string }

/**
 * The facts among `ids` in `sourceId` that sit on the current caller's own member page, by `memberFactAdmitSql` (private facts on the
 * caller's live member page that names it, while the caller may read that page). The statement is the one `ownMemberFactIds`
 * (access/member-facts.ts) ran through `executeRaw`, byte for byte: the caller renders the admission text, so it names the caller's member.
 */
export async function readOwnMemberFactIds(raw: EngineRawRead, sourceId: string, ids: readonly number[]): Promise<OwnMemberFactIdRow[]> {
  const { text, params } = renderFragment(sqlFragment`SELECT id FROM facts WHERE id = ANY(${[...ids]}::bigint[]) AND source_id = ${sourceId} AND ${trustedSql(memberFactAdmitSql('facts'))}`);
  return raw<OwnMemberFactIdRow>(text, params);
}

/**
 * The whole fact rows of these ids read again under the pool's read policy and filters (#10225), so a fact whose visibility,
 * provenance or trust narrowed after the pool read is not returned (recall's final read; the caller strips the embedding).
 */
export async function listPooledFactRows(raw: EngineRawRead, scope: FactPoolScope, filters: FactPoolFilters | undefined, ids: readonly number[]): Promise<FactRowSqlShape[]> {
  const { text, params } = renderFragment(sqlFragment`SELECT f.* FROM facts f WHERE ${poolWhere(scope, filters)} AND f.id = ANY(${[...ids]}::bigint[])`);
  return raw<FactRowSqlShape>(text, params);
}

const READABLE_PAGE_SLUGS_HEAD = 'SELECT p.slug FROM pages p WHERE p.source_id = $1 AND p.slug = ANY($2::text[]) AND ';

/**
 * Of `slugs` in source `sourceId`, the live pages `scope`'s read policy admits (its source filter is not applied: the
 * source is `sourceId`), at most `limit` (search/slot-history.ts entityKeys).
 */
export async function listReadablePageSlugs(raw: EngineRawRead, sourceId: string, slugs: readonly string[], scope: PageReadScope,
  limit: number): Promise<string[]> {
  if (!Number.isFinite(limit)) throw new Error(`listReadablePageSlugs: limit must be a finite number, got ${limit}`);
  const params: unknown[] = [sourceId, [...slugs]];
  const filter = pageReadFilter('p', { ...scope, sourceId: undefined, sourceIds: undefined }, params, true);
  const rows = await raw<{ slug: string }>(`${READABLE_PAGE_SLUGS_HEAD}${filter} LIMIT ${limit}`, params);
  return rows.map(r => r.slug);
}
