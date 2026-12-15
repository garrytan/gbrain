import type {HnswIterativeScanMode} from '../search/hnsw-iterative-scan.ts';
import {VECTOR_EXTENSION_VERSION_SQL} from '../search/vector-statement.ts';
import {withVectorSettings} from '../search/vector-settings.ts';
import {supportsHnswIterativeScan} from '../vector-index.ts';
import {relevanceSimilarity,type RelevanceVector,type EngineRawTransaction} from './facts-trust.ts';
import {RETRACTION} from '../search/retraction-cues.ts';
import type {FactRowSqlShape} from './facts.ts';
import type {FactPoolFilters} from './facts-trust.ts';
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
import { CONVERSATION_SLOT_SQL } from '../chronicle/ontology.ts';
import { AUDIT_ROW_SOURCES } from '../facts/audit-sources.ts';
import { SCOPED_SLOT_BASES, type SlotRow, type UnslottedTransitionRow } from '../facts/slots.ts';
import type { FactCandidate } from '../search/fact-relevance.ts';
import { renderFragment, sqlFragment, trustedSql } from './fragment.ts';
import { FACT_POOL_COLUMNS, endedFactSql, poolWhere, type EngineRawRead, type FactPoolScope } from './facts-trust.ts';

// The vetted builder below is named in scripts/check-engine-sql-dynamic.ts: it wraps one constant fragment.
function conversationSlotSql(): string { return CONVERSATION_SLOT_SQL; }

export type SlotFactRow = SlotRow & Omit<FactCandidate, 'entity'>;

/** `includeScoped`: a slot of a SCOPED_SLOT_BASES dimension (lead, vendor) also matches the rows of its `base:scope` dimensions. */
export interface SlotRowsOptions { includeScoped?: boolean }

/**
 * GBRA-574 B2: every active conversation slot row (dim_status active; ontology observations never shape a window) of the given
 * (source, entity, dimension) slots under exactly the pool's read policy; ordered by valid_from, id. A row whose stored valid_until
 * has passed still ends the value before it; withdrawn and superseded rows never do. A slot of a source the scope does not read
 * names no row.
 */
export async function listSlotRows(raw: EngineRawRead, scope: FactPoolScope,
  slots: ReadonlyArray<{ source_id: string; entity_slug: string; dimension: string }>, opts?: SlotRowsOptions): Promise<SlotFactRow[]> {
  const allowedSources = new Set(scope.sourceIds?.length ? scope.sourceIds : [scope.sourceId ?? 'default']);
  const scopedSlots = slots.filter(s => allowedSources.has(s.source_id));
  if (!scopedSlots.length) return [];
  const includeScoped = opts?.includeScoped === true && scopedSlots.some(s => SCOPED_SLOT_BASES.has(s.dimension));
  const slotSources = scopedSlots.map(s => s.source_id), slotEntities = scopedSlots.map(s => s.entity_slug), slotDimensions = scopedSlots.map(s => s.dimension);
  const uniqSources = [...new Set(slotSources)], uniqSlugs = [...new Set(slotEntities)], uniqDims = [...new Set(slotDimensions)];
  const match = includeScoped
    ? sqlFragment`EXISTS (
         SELECT 1 FROM unnest(${slotSources}::text[], ${slotEntities}::text[], ${slotDimensions}::text[]) AS s(source_id, entity_slug, dimension)
         WHERE f.source_id = s.source_id AND f.entity_slug = s.entity_slug
           AND (f.dimension = s.dimension OR (s.dimension = ANY(${[...SCOPED_SLOT_BASES]}::text[]) AND f.dimension LIKE s.dimension || ':%'))
       )`
    : sqlFragment`f.dimension = ANY(${uniqDims}::text[])
         AND (f.source_id, f.entity_slug, f.dimension) IN (SELECT * FROM unnest(${slotSources}::text[], ${slotEntities}::text[], ${slotDimensions}::text[]))`;
  const { text, params } = renderFragment(sqlFragment`WITH cand AS MATERIALIZED (
       SELECT f.* FROM facts f
       WHERE f.source_id = ANY(${uniqSources}::text[]) AND f.entity_slug = ANY(${uniqSlugs}::text[])
         AND f.expired_at IS NULL AND f.superseded_by IS NULL AND f.dimension IS NOT NULL AND f.value_hash IS NOT NULL
         AND COALESCE(f.dim_status, 'active') = 'active' AND ${trustedSql(conversationSlotSql())} AND f.source != ALL(${[...AUDIT_ROW_SOURCES]}::text[])
         AND ${match}
     )
     SELECT ${trustedSql(FACT_POOL_COLUMNS)}, f.value FROM cand f
     WHERE ${poolWhere(scope, { includeExpired: true })}
     ORDER BY f.valid_from, f.id`);
  const rows = await raw<SlotFactRow>(text, params);
  return rows.map(r => ({ ...r, id: Number(r.id) }));
}

/** Default maximum unslotted transition rows read per (source_id, entity_slug) for slot-window derivation. */
export const MAX_UNSLOTTED_TRANSITION_ROWS = 200;
/**
 * The cue stems of the broad prefilter an unslotted transition text must match (a stem at a word start, any ending, any case), so
 * unrelated chatter never consumes the per-entity cap. The SQL reads them as one regex and the Rust store takes the same list, so the
 * engines cannot drift.
 */
export const UNSLOTTED_TRANSITION_STEMS: readonly string[] = [
  'moved', 'relocat', 'joined', 'hired', 'employ', 'work', 'switched', 'left', 'started', 'took', 'stepped', 'promoted', 'named',
  'appointed', 'became', 'lead', 'head', 'run', 'oversee', 'use', 'buy', 'contract', 'replaced', 'migrated', 'report', 'manager',
  'transferred', 'reassigned', 'upgraded', 'downgraded', 'entered', 'shifted', 'transitioned', 'changed', 'updated', 'salary', 'pay',
  'compensation', 'wage', 'stipend', 'budget', 'spending', 'spend', 'valuation', 'market', 'based', 'living', 'located',
  'headquartered', 'lives', 'resides',
];
/** The Postgres regex of `UNSLOTTED_TRANSITION_STEMS` (`\m` is a word start). */
export const UNSLOTTED_TRANSITION_SQL_RE = String.raw`\m(${UNSLOTTED_TRANSITION_STEMS.join('|')})`;

/**
 * What `readUnslottedTransitionRows` reads: the active, readable, unslotted conversation facts of the given (source, entity) pairs.
 * `minValidFrom` keeps only the facts dated after it; `limit` (default MAX_UNSLOTTED_TRANSITION_ROWS, at most 500) is per pair.
 */
export interface UnslottedTransitionQuery {
  scope: FactPoolScope;
  entities: ReadonlyArray<{ source_id: string; entity_slug: string }>;
  minValidFrom?: Date | string | null;
  limit?: number;
}

/** The read as every engine runs it: the entities once each, the date floor as an ISO instant (null when none or not a date), the per-pair limit clamped to 1..500. */
export function unslottedTransitionBounds(q: UnslottedTransitionQuery): { entities: Array<{ source_id: string; entity_slug: string }>; floor: string | null; limit: number } {
  const allowedSources = new Set(q.scope.sourceIds?.length ? q.scope.sourceIds : [q.scope.sourceId ?? 'default']);
  const entities = [...new Map(q.entities.filter(e => allowedSources.has(e.source_id)).map(e => [`${e.source_id}\u0000${e.entity_slug}`, { source_id: e.source_id, entity_slug: e.entity_slug }])).values()];
  let floor: string | null = null;
  if (q.minValidFrom != null) {
    const d = q.minValidFrom instanceof Date ? q.minValidFrom : new Date(q.minValidFrom);
    if (!Number.isNaN(d.getTime())) floor = d.toISOString();
  }
  return { entities, floor, limit: Math.max(1, Math.min(q.limit ?? MAX_UNSLOTTED_TRANSITION_ROWS, 500)) };
}

/**
 * GST-5166: active, readable, unslotted conversation fact candidates for the given (source_id, entity_slug) pairs, under the exact same
 * read policy as listSlotRows (expired rows included by the pool, then dropped here with the superseded, ended and slotted ones).
 * Excludes assistant statements and non-fact/event kinds; per pair the newest `limit` rows that match a transition cue, by valid_from, id.
 */
export async function readUnslottedTransitionRows(raw: EngineRawRead, q: UnslottedTransitionQuery): Promise<UnslottedTransitionRow[]> {
  const { entities, floor, limit } = unslottedTransitionBounds(q);
  if (!entities.length) return [];
  const uniqSources = [...new Set(entities.map(e => e.source_id))], uniqSlugs = [...new Set(entities.map(e => e.entity_slug))];
  const floorSql = floor == null ? sqlFragment`` : sqlFragment` AND f.valid_from > ${floor}::timestamptz`;
  const { text, params } = renderFragment(sqlFragment`WITH cand AS MATERIALIZED (
       SELECT f.* FROM facts f
       WHERE f.source_id = ANY(${uniqSources}::text[]) AND f.entity_slug = ANY(${uniqSlugs}::text[])
         AND f.expired_at IS NULL AND f.superseded_by IS NULL AND f.valid_until IS NULL AND f.dimension IS NULL AND f.valid_from IS NOT NULL
         AND COALESCE(f.dim_status, 'active') = 'active' AND ${trustedSql(conversationSlotSql())} AND f.source != ALL(${[...AUDIT_ROW_SOURCES]}::text[])
         AND (f.attributed_to IS NULL OR f.attributed_to <> 'assistant')
         AND (f.kind IS NULL OR f.kind IN ('fact', 'event'))
         AND (f.source_id, f.entity_slug) IN (SELECT * FROM unnest(${entities.map(e => e.source_id)}::text[], ${entities.map(e => e.entity_slug)}::text[]))${floorSql}
         AND f.fact ~* ${UNSLOTTED_TRANSITION_SQL_RE}
     ), ranked AS (
       SELECT f.id, f.source_id, f.entity_slug, f.valid_from, f.source_markdown_slug, f.fact, f.attributed_to, f.kind,
              ROW_NUMBER() OVER (PARTITION BY f.source_id, f.entity_slug ORDER BY f.valid_from DESC, f.id DESC) AS _rn
       FROM cand f
       WHERE ${poolWhere(q.scope, { includeExpired: true })}
     )
     SELECT id, source_id, entity_slug, valid_from, source_markdown_slug, fact, attributed_to, kind
     FROM ranked WHERE _rn <= ${limit}
     ORDER BY valid_from, id`);
  const rows = await raw<UnslottedTransitionRow>(text, params);
  return rows.map(r => ({ ...r, id: Number(r.id) }));
}

export async function readFactsEmbeddingColumn(raw: EngineRawRead): Promise<{ type: string; dims: number } | null> {
  const [row] = await raw<{ type: string; dims: number }>(
    `SELECT t.typname AS type, a.atttypmod AS dims FROM pg_attribute a JOIN pg_type t ON t.oid = a.atttypid
     WHERE a.attrelid = to_regclass('facts') AND a.attname = 'embedding' AND NOT a.attisdropped`);
  return row ?? null;
}

/**
 * The distinct (source_id, entity_slug) pairs among `keys` that hold an active fact in the pool under its read policy
 * and filters and have no live page at that slug (an unbacked name key), at most `limit`, by source then slug in the
 * database collation, as the old fact-relevance.ts caller sorted them (a Rust brain sorts in byte order, a named limit
 * in rust/README.md). With `history` (and not `includeExpired`) a key held only by ended facts (endedFactSql) counts too.
 */
export async function listPoolUnbackedKeys(raw: EngineRawRead, scope: FactPoolScope, keys: readonly string[], limit: number,
  filters?: FactPoolFilters, history?: boolean): Promise<Array<{ source_id: string; entity_slug: string }>> {
  const includeEnded = history === true && !filters?.includeExpired;
  const ended = includeEnded
    ? sqlFragment` AND ((f.expired_at IS NULL AND f.superseded_by IS NULL AND (f.valid_until IS NULL OR f.valid_until > now())) OR (${endedFactSql()}))`
    : sqlFragment``;
  const { text, params } = renderFragment(sqlFragment`SELECT DISTINCT f.source_id, f.entity_slug FROM facts f WHERE ${poolWhere(scope, includeEnded ? { ...filters, includeExpired: true } : filters)}${ended} AND f.entity_slug = ANY(${[...keys]}::text[])
       AND NOT EXISTS (SELECT 1 FROM pages p WHERE p.source_id = f.source_id AND p.slug = f.entity_slug AND p.deleted_at IS NULL)
     ORDER BY f.source_id COLLATE "C", f.entity_slug COLLATE "C" LIMIT ${limit}`);
  return raw<{ source_id: string; entity_slug: string }>(text, params, scope.excludePrivate ? { jitOff: true } : undefined);
}

export async function listPoolEntityPairs(raw: EngineRawRead, scope: FactPoolScope, filters: FactPoolFilters): Promise<Array<{ source_id: string; entity_slug: string }>> {
  const { text, params } = renderFragment(sqlFragment`SELECT DISTINCT f.source_id COLLATE "C", f.entity_slug COLLATE "C" FROM facts f WHERE ${poolWhere(scope, filters)} AND f.entity_slug IS NOT NULL ORDER BY f.source_id COLLATE "C", f.entity_slug COLLATE "C"`);
  return raw<{ source_id: string; entity_slug: string }>(text, params, { jitOff: true });
}

export async function listPooledFactRows(raw: EngineRawRead, scope: FactPoolScope, filters: FactPoolFilters | undefined, ids: readonly number[]): Promise<FactRowSqlShape[]> {
  const { text, params } = renderFragment(sqlFragment`SELECT f.* FROM facts f WHERE ${poolWhere(scope, filters)} AND f.id = ANY(${[...ids]}::bigint[])`);
  return raw<FactRowSqlShape>(text, params);
}

export const CALLED_OFF = String.raw`rumour|rumor|called off|cancelled|canceled|fell through|not happening|never happened|no longer planned`;

export const CALL_OFF_SQL = String.raw`\m(${RETRACTION}|${CALLED_OFF})\M`;

export const CALL_OFF_DEPTH = 50;

export type CueFactRow = FactCandidate;

export async function listCallOffCueFacts(raw: EngineRawRead, scope: FactPoolScope, pairs: ReadonlyArray<{ source_id: string; entity_slug: string }>): Promise<CueFactRow[]> {
  const { text, params } = renderFragment(sqlFragment`SELECT ${trustedSql(FACT_POOL_COLUMNS)} FROM (SELECT f.*, row_number() OVER (PARTITION BY f.source_id, f.entity_slug ORDER BY (CASE WHEN f.valid_from IS NULL OR f.valid_from > now() THEN f.created_at ELSE f.valid_from END) DESC, f.id DESC) AS call_off_rank
       FROM facts f WHERE ${poolWhere(scope, undefined)} AND f.valid_from IS NOT NULL AND f.fact ~* ${CALL_OFF_SQL}
         AND (f.source_id, f.entity_slug) IN (SELECT * FROM unnest(${pairs.map(p => p.source_id)}::text[], ${pairs.map(p => p.entity_slug)}::text[]))) f
     WHERE f.call_off_rank <= ${CALL_OFF_DEPTH}`);
  return raw<FactCandidate>(text, params, scope.excludePrivate ? { jitOff: true } : undefined);
}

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

export async function listNearestFacts(raw: EngineRawRead, transaction: EngineRawTransaction, q: NearestFactsQuery): Promise<PoolFactRow[]> {
  const v = q.vector;
  const cast = v.type === 'halfvec' ? '::halfvec' : '::vector';
  const dimsMatch = q.declared ? sqlFragment`` : sqlFragment` AND vector_dims(f.embedding) = ${v.dims}`;
  // The inner query orders by distance alone so the HNSW index (and its iterative scan) serves it; the outer sort breaks ties
  // inside the limit by fact id. Which rows tie at the cut stays approximate, as any ANN read is.
  const { text, params } = renderFragment(sqlFragment`SELECT ${trustedSql(FACT_POOL_COLUMNS)}, f.similarity FROM (
       SELECT ${trustedSql(FACT_POOL_COLUMNS)}, ${relevanceSimilarity(v)}, f.embedding <=> ${v.literal}${trustedSql(cast)} AS distance FROM facts f WHERE ${poolWhere(q.scope, q.filters)} AND f.embedding IS NOT NULL AND f.embedding_model = ${v.model}${dimsMatch}
        ORDER BY f.embedding <=> ${v.literal}${trustedSql(cast)} LIMIT ${q.limit}) f
       ORDER BY f.distance, f.id`);
  if (!q.hnswIterativeScan) return raw<PoolFactRow>(text, params, { jitOff: true });
  const mode = q.hnswIterativeScan;
  return transaction(async tx => {
    const iterative = mode !== 'off' && supportsHnswIterativeScan((await tx<{ extversion: string }>(VECTOR_EXTENSION_VERSION_SQL))[0]?.extversion);
    return withVectorSettings((s, vals) => tx(s, vals), iterative, q.limit, 20_000, () => tx<PoolFactRow>(text, params, { jitOff: true }), undefined, mode);
  });
}
export type {FactRowSqlShape};
