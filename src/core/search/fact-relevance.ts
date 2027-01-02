/**
 * Question relevance for saved facts, shared by recall's `question` ranking
 * (src/core/facts/question-recall.ts) and the temporal fact reserve
 * (facts-arm.ts `applyTemporalFactReserve`); the `query` facts arm reads the
 * same candidate pool and keeps its own match rule.
 *
 * Candidates: one bounded pool per call under the caller's read policy
 * (source scope, active rows, audit rows excluded, quarantine and rederive
 * hiding, the trust floor, remote world-only plus the private-provenance
 * filter), optionally narrowed by recall's filters (entity pairs, session,
 * event-time since, escaped grep) inside the SQL. Three arms fill it: keyword
 * (FTS over fact text and entity), cosine (nearest by the question embedding,
 * cast to the facts column type) and the facts of the one entity page the
 * question names, constrained to that page's source. With `history` (GBRA-574
 * B1) that last arm also takes the entity's ended facts (ENDED_FACT_SQL),
 * under the same read policy.
 *
 * Score: cosine + term share + DATED_BONUS when the writer supplied the date.
 * Term share matches words on their stems under the brain's full-text config
 * (one to_tsvector read per pool, as the keyword arm matches them; whole words
 * when that read fails). ISO dates, years, auxiliaries and the config's own
 * stopwords count on neither side (GBRA-574 A4), so an as-of phrasing does not
 * dilute the share. Its denominator grows with a long fact's own term count,
 * so a fact stuffed with common words cannot match most questions. Order:
 * score, then newest valid_from, then id.
 *
 * Errors: a missing embedding column or a dimension mismatch skips the cosine
 * arm (expected on old or migrating brains); any other database error throws,
 * and each caller picks its policy.
 */
import type { BrainEngine } from '../engine.ts';
import type { TrustTier } from '../trust/tier.ts';
import { FACT_LIST_COLUMNS } from '../engine-sql/facts.ts';
import { AUDIT_ROW_SOURCES } from '../facts/audit-sources.ts';
import { CONVERSATION_SLOT_SQL } from '../chronicle/ontology.ts';
import { addDays } from '../temporal-grammar.ts';
import { PAGE_EXTRACTION_SOURCE_LIST, contextHeadSql } from '../facts/gone-page-facts.ts';
import { factsFtsDocument, factsFtsDocumentOnce, getFtsLanguage } from '../fts-language.ts';
import { getEmbeddingModel } from '../ai/gateway.ts';
import { splitFactWords } from './keyword-or-narrow.ts';
import { privateProvenanceFilterUnderPolicy } from './private-visibility.ts';
import { factVisibilityCandidateSql, factVisibilitySql, withdrawalCoversFactSql } from '../access/member-facts.ts';
import { FACT_WORD_RE, NAME_BREAK_RE } from '../word-pattern.ts';
import { notWithdrawnFactSql } from '../facts/withdrawal-join-sql.ts';
import { fallbackSlugify } from '../entities/resolve.ts';
import { namedKeys } from '../entities/name-key.ts';
import { namedEntity } from './entity-anchor.ts';
import { projectionEligibleSql, trustFloorSql } from '../eligibility/sql.ts';
import { pipelined } from '../page-state/transactions.ts';
import { escapeLikePattern } from '../cjk.ts';
import { requestSignal } from '../request-signal.ts';
import { supportsHnswIterativeScan } from '../vector-index.ts';
import { VECTOR_EXTENSION_VERSION_SQL } from './vector-statement.ts';
import { withVectorSettings } from './vector-settings.ts';
import { hnswIterativeScanFor, type HnswIterativeScanMode } from './hnsw-iterative-scan.ts';
import { RETRACTION } from './retraction-cues.ts';
import { SCOPED_SLOT_BASES, type SlotRow, type UnslottedTransitionRow } from '../facts/slots.ts';

const STOPWORDS = new Set(['the', 'and', 'for', 'who', 'what', 'when', 'where', 'which', 'with', 'from', 'that', 'this', 'are', 'was', 'were', 'our', 'your', 'their',
  'now', 'current', 'currently', 'should', 'does', 'did', 'has', 'have', 'how', 'any', 'all', 'about', 'into', 'its', 'next', 'use', 'uses', 'tell']);
/** Words that frame a question's time or tense, never its subject: they count toward neither side of the term share. */
const DATE_TOKEN = /^\d{4}(-\d{2}(-\d{2})?)?$/;
const AUXILIARIES = new Set(['had', 'been', 'being', 'having', 'will', 'would', 'could', 'might', 'must', 'shall']);
const neutralWord = (w: string) => DATE_TOKEN.test(w) || AUXILIARIES.has(w);

/** A question with more content terms than this is scored on the ones its candidates hold (`heldTerms`). */
export const MAX_QUERY_TERMS = 12;
/** The content terms such a question is searched on: its last ones, where a provider puts the turn after its preamble. */
const SEARCH_TERMS = 24;
const contentTerms = (query: string) => [...new Set(query.toLowerCase().match(FACT_WORD_RE) ?? [])].filter(t => t.length >= 3 && !STOPWORDS.has(t));

/** The question's content terms: distinct words of 3+ characters, stopwords dropped, at most 12. */
export function queryTerms(query: string): string[] {
  return contentTerms(query).slice(0, MAX_QUERY_TERMS);
}

/** A question none of whose content terms is scored (only short words and dates: "AI", "2026"). */
export const literalQuestion = (query: string) => !contentTerms(query).some(t => !neutralWord(t));
/** Such a question's terms as written: its distinct words, stopwords dropped, at most 12 (recall's `literalFallback`). */
export function literalTerms(query: string): string[] {
  return [...new Set(query.toLowerCase().match(FACT_WORD_RE) ?? [])].filter(t => !STOPWORDS.has(t)).slice(0, MAX_QUERY_TERMS);
}

export const DATED_BONUS = 0.1;
/** What a term matched only through its stem (Rogers for Roger, lives for live) adds to the score, as a share of an exact match. */
const STEM_ONLY_WEIGHT = 0.9;
/** valid_from this far from created_at means the writer supplied the date. */
const DATED_MIN_MS = 24 * 60 * 60 * 1000;
/** A fact with more content terms than this many times the question's has its term share scaled down (term stuffing). */
export const TERM_STUFFING_RATIO = 3;

/** The two preregistered admission rules; dev picks one (`recall.question_admission`). */
export const QUESTION_ADMISSION_RULES = ['reserve', 'facts_arm'] as const;
export type QuestionAdmissionRule = (typeof QUESTION_ADMISSION_RULES)[number];
/**
 * Absolute cosine floors: a fact passes on similarity alone at or above them.
 * They are a property of the embedding model's cosine scale and no model has
 * a measured floor yet (#6590): on a high-baseline embedder an unrelated
 * question clears them, so an empty facts list stops meaning "nothing
 * matched". Doctor `fact_admission_floors` says so for the configured model.
 */
export const RESERVE_COSINE_MIN = 0.5;
const RESERVE_TERM_SHARE_MIN = 0.34;
/** The facts-arm floor; `query`'s facts arm (facts-arm.ts) and the `facts_arm` admission rule share it. */
export const FACTS_ARM_COSINE_MIN = 0.6;
/**
 * Embedding models whose admission floors an eval measured, keyed
 * `provider:model@dims` (facts/supersession-threshold.ts calibrationKey). Add
 * a row only with an eval behind it. Doctor `fact_admission_floors` and
 * recall's `facts_calibration` (#6590) read it.
 */
export const FACT_ADMISSION_FLOOR_EVIDENCE: Readonly<Record<string, string>> = {};

export interface FactPoolScope {
  sourceId?: string; sourceIds?: string[];
  /** World-only facts: worldOnlyFacts(remote) for the caller (private facts only for the local CLI and the brain owner). */
  worldOnly: boolean;
  /** #5575 read floor and activation control, applied in the pool SQL like every retrieval arm. */
  minTrust?: TrustTier; suppressFlagged?: boolean;
  /** Hide facts whose provenance page is private (resolveExcludePrivatePages for the caller). */
  excludePrivate: boolean;
}

/** recall's fact filters, applied inside every arm before its LIMIT. */
export interface FactPoolFilters {
  /** (source_id, entity_slug) pairs the entity resolved to, one per source. */
  entities?: Array<{ sourceId: string; slug: string }>;
  sessionId?: string;
  /** Event time, COALESCE(valid_from, created_at). */
  since?: Date;
  /** With `since`: also facts with no event date saved in the window (recall's `include_undated`). */
  includeUndated?: boolean;
  grep?: string;
  /** Also pool expired, superseded and lapsed facts (recall's `include_expired`). */
  includeExpired?: boolean;
}

export interface FactPoolOpts {
  depth: { keyword: number; cosine: number; entity: number };
  filters?: FactPoolFilters;
  /** Score every candidate's cosine, whichever arm found it (recall and the reserve); the facts arm keeps cosine-arm-only similarity. */
  cosineForAll?: boolean;
  /** Set for filtered recall pools: hnsw.ef_search sized to the depth plus pgvector's iterative scan when supported. */
  hnswIterativeScan?: HnswIterativeScanMode;
  /** Search a question over MAX_QUERY_TERMS content terms on its last SEARCH_TERMS and score it on those its candidates hold (recall). */
  distinctiveTerms?: boolean;
  /** GBRA-574 B1: the named-entity arm also pools that entity's ended facts (ENDED_FACT_SQL), the most recent first. */
  history?: boolean;
  /** Search and score a literalQuestion on its literalTerms instead of no terms (recall). */
  literalFallback?: boolean;
  /** Pre-resolved named entity (e.g. from readSlotHistory) to avoid repeating entity resolution in the same request. */
  resolvedEntity?: { source_id: string; slug: string } | null;
}

export interface FactCandidate {
  id: number; fact: string; kind: string; entity_slug: string | null; source_id: string; source: string;
  valid_from: Date | string | null; valid_until: Date | string | null; created_at?: Date | string | null; claim_metric: string | null; claim_period: string | null;
  /** The page the fact was taken from (its observation date) and the columns copies collapse on (capture-dedup.ts). */
  source_markdown_slug?: string | null; visibility?: string; attributed_to?: import('../engine.ts').FactAttribution | null;
  /** GBRA-574 B2: the fact's slot (facts/slots.ts), when it carries one. */
  dimension?: string | null; value?: string | null; value_hash?: string | null;
  similarity?: number;
  /** Found by the named-entity arm. */
  entity: boolean;
  /** True when loaded from the ENDED_FACT_SQL (expired/superseded) branch for historical display only. */
  is_ended?: boolean;
}

export interface FactPool {
  candidates: FactCandidate[];
  /** Whether the cosine arm ran (an embedding was given and the facts column can be compared with it). */
  cosine: boolean;
  /** Whether the facts table has an embedding column (probed only when an embedding was given). */
  column: boolean;
  /** The content terms the keyword arm searched and `scoreFactCandidates` scores with. */
  terms: string[];
  /** Each question and candidate word's lexemes under the brain's full-text config (empty: a stopword); null when that read failed. */
  stems: WordStems | null;
  /** The terms are literalTerms: `scoreFactCandidates` counts short words and dates too. */
  literal: boolean;
}

/** Word to its full-text lexemes, for `scoreFactCandidates`. */
export type WordStems = Map<string, string[]>;

/** One to_tsvector read for every word: its lexemes under the brain's full-text config. Null on any database error (whole words then). */
async function wordStems(engine: BrainEngine, words: string[]): Promise<WordStems | null> {
  if (!words.length) return new Map();
  try {
    const rows = await engine.executeRaw<{ w: string; lexemes: string[] | string | null }>(
      `SELECT w, tsvector_to_array(to_tsvector('${getFtsLanguage()}'::regconfig, w)) AS lexemes FROM unnest($1::text[]) AS w`, [words]);
    return new Map(rows.map(r => {
      const all = Array.isArray(r.lexemes) ? r.lexemes : typeof r.lexemes === 'string' ? r.lexemes.replace(/^\{|\}$/g, '').split(',').filter(Boolean) : [];
      const whole = all.filter(l => l.length > 1 || l === r.w);
      return [r.w, whole.length ? whole : all];
    }));
  } catch {
    return null;
  }
}

/**
 * An ended fact a history read may show: superseded by a successor, or closed by a valid_until in the past while still
 * unexpired. A fact expired with no successor (forgotten or withdrawn) never matches, nor does any fact whose claim the
 * withdrawal ledger covers, nor one whose page a purge removed: a purge expires only the page's unexpired facts
 * (gone-page-facts.ts), so a superseded fact filed on or extracted from that page would otherwise come back. Only an
 * ontology observation's page is provenance; a conversation fact's slot (GBRA-574 B2) is filed on its page.
 */
export const ENDED_FACT_SQL = `(f.superseded_by IS NOT NULL OR (f.expired_at IS NULL AND f.valid_until <= now()))
  AND ${notWithdrawnFactSql({ subjectSql: withdrawalCoversFactSql('w', 'f'), keyMatch: 'equal' })}
  AND (f.source_markdown_slug IS NULL OR (f.dimension IS NOT NULL AND NOT ${CONVERSATION_SLOT_SQL})
    OR EXISTS (SELECT 1 FROM pages hp WHERE hp.source_id = f.source_id AND hp.slug = f.source_markdown_slug))
  AND (f.source_markdown_slug IS NOT NULL OR f.source NOT IN (${PAGE_EXTRACTION_SOURCE_LIST.map(s => `'${s}'`).join(', ')})
    OR EXISTS (SELECT 1 FROM pages hp WHERE hp.source_id = f.source_id AND hp.slug = ${contextHeadSql('f')}))`;

/**
 * Provenance-page cutoff predicate for a fact alias `f` or `sup`:
 * - Facts filed on a page (`source_markdown_slug` set, non-ontology or conversation slot): the page must be live and dated <= cutoff.
 * - Ontology observations (`dimension` set, non-conversation slot) with `source_markdown_slug`: survive page purge,
 *   but are excluded when their provenance page exists and is dated after cutoff.
 * - Page-extraction rows without `source_markdown_slug`: the context-head page must be live and dated <= cutoff.
 */
function factProvenanceCutoffSql(alias: string, cutoffParam: string, op: '<=' | '<', gtOp: '>' | '>='): string {
  const convSlotSql = CONVERSATION_SLOT_SQL.replace('COALESCE(source,', `COALESCE(${alias}.source,`);
  const extractionSources = PAGE_EXTRACTION_SOURCE_LIST.map(s => `'${s}'`).join(', ');
  return `(${alias}.source_markdown_slug IS NULL
    OR ((${alias}.dimension IS NOT NULL AND NOT ${convSlotSql})
      AND NOT EXISTS (SELECT 1 FROM pages hp WHERE hp.source_id = ${alias}.source_id AND hp.slug = ${alias}.source_markdown_slug AND COALESCE(hp.effective_date, hp.updated_at, hp.created_at) ${gtOp} ${cutoffParam}))
    OR ((${alias}.dimension IS NULL OR ${convSlotSql})
      AND EXISTS (SELECT 1 FROM pages hp WHERE hp.source_id = ${alias}.source_id AND hp.slug = ${alias}.source_markdown_slug AND hp.deleted_at IS NULL AND COALESCE(hp.effective_date, hp.updated_at, hp.created_at) ${op} ${cutoffParam})))
  AND (${alias}.source_markdown_slug IS NOT NULL OR ${alias}.source NOT IN (${extractionSources})
    OR EXISTS (SELECT 1 FROM pages hp WHERE hp.source_id = ${alias}.source_id AND hp.slug = ${contextHeadSql(alias)} AND hp.deleted_at IS NULL AND COALESCE(hp.effective_date, hp.updated_at, hp.created_at) ${op} ${cutoffParam}))`;
}

/**
 * Point-in-time active-fact predicate under `--until` / `beforeDate`:
 * admits a fact that existed at cutoff (including its provenance page) and was either still unexpired or expired
 * strictly by a post-cutoff supersession (never by withdrawal, gone-page purge, fence deletion, or repair expiry
 * where superseded_by IS NULL), ignores retrospective post-cutoff superseders, enforces the withdrawal ledger and
 * live source-page existence/cutoff, and compares valid_until against LEAST(now(), cutoff).
 */
export function cutoffFactLifecycleSql(
  cutoffParam: string,
  opts: { inclusive?: boolean; includeValidUntil?: boolean } = {},
): string {
  const op = opts.inclusive ? '<=' : '<';
  const gtOp = opts.inclusive ? '>' : '>=';
  const supActiveAtCutoff = `COALESCE(sup.valid_from, sup.created_at) ${op} ${cutoffParam} AND ${factProvenanceCutoffSql('sup', cutoffParam, op, gtOp)}`;
  // Match supersession-stamped valid_until across microsecond, JS-Date millisecond (expireSuperseded), and whole-second fence (formatFenceDate) truncation,
  // as well as JS-vs-SQL clock skew when valid_until was stamped at supersession time (f.expired_at).
  const supersededStampSql = `((sup.valid_from IS NOT NULL AND f.valid_until <= sup.valid_from AND date_trunc('second', f.valid_until) = date_trunc('second', sup.valid_from)) OR (f.valid_until <= f.expired_at + INTERVAL '5 seconds' AND f.expired_at - f.valid_until <= INTERVAL '5 seconds'))`;
  const validUntilSql = opts.includeValidUntil
    ? ` AND (f.valid_until IS NULL OR f.valid_until ${gtOp} LEAST(now(), ${cutoffParam}) OR (f.superseded_by IS NOT NULL AND EXISTS (SELECT 1 FROM facts sup WHERE sup.id = f.superseded_by AND ${supersededStampSql} AND NOT (${supActiveAtCutoff}))))`
    : '';
  return `COALESCE(f.valid_from, f.created_at) ${op} ${cutoffParam}
  AND (f.expired_at IS NULL OR (f.superseded_by IS NOT NULL AND f.expired_at ${gtOp} ${cutoffParam}))
  AND (f.superseded_by IS NULL OR NOT EXISTS (SELECT 1 FROM facts sup WHERE sup.id = f.superseded_by AND ${supActiveAtCutoff}))
  AND ${notWithdrawnFactSql({ subjectSql: withdrawalCoversFactSql('w', 'f'), keyMatch: 'equal' })}
  AND ${factProvenanceCutoffSql('f', cutoffParam, op, gtOp)}${validUntilSql}`;
}

const COLS = 'f.id, f.fact, f.kind, f.entity_slug, f.source_id, f.source, f.valid_from, f.valid_until, f.created_at, f.claim_metric, f.claim_period, f.source_markdown_slug, f.visibility, f.attributed_to, f.dimension, f.value, f.value_hash';

/** The facts embedding column's type and declared dimensions, or null when there is none. */
async function factsEmbeddingColumn(engine: BrainEngine): Promise<{ type: string; dims: number } | null> {
  const [row] = await engine.executeRaw<{ type: string; dims: number }>(
    `SELECT t.typname AS type, a.atttypmod AS dims FROM pg_attribute a JOIN pg_type t ON t.oid = a.atttypid
     WHERE a.attrelid = to_regclass('facts') AND a.attname = 'embedding' AND NOT a.attisdropped`);
  return row && (row.type === 'vector' || row.type === 'halfvec') ? { type: row.type, dims: Number(row.dims) } : null;
}

/**
 * The pool's WHERE clause and its bound params ($1.. in order): the caller's
 * read policy plus the filters. Arms append their own params after these.
 *
 * `where` is the row filters and `policy` (correlated probes) together; `own`
 * is the row filters plus what `policy` implies on the fact's own columns. #13172: Postgres estimates that the policy keeps almost no fact,
 * so an arm that orders and cuts under `where` checks it on every fact in the
 * source. The ranked arms order under `own` in an inner select and apply the
 * whole `policy` outside it (`admitted`), best row first, until their LIMIT is
 * met. As a CASE the policy counts as keeping half the facts, so the planner
 * prices the inner select for LIMIT; a NULL policy still keeps a fact out.
 */
function poolPredicate(scope: FactPoolScope, filters: FactPoolFilters | undefined): { where: string; own: string; admitted: string; params: unknown[] } {
  const params: unknown[] = [scope.sourceIds?.length ? scope.sourceIds : [scope.sourceId ?? 'default'], [...AUDIT_ROW_SOURCES]];
  const bind = (v: unknown) => { params.push(v); return `$${params.length}`; };
  const clauses = [
    filters?.includeExpired ? 'f.source_id = ANY($1::text[])' : 'f.source_id = ANY($1::text[]) AND f.expired_at IS NULL AND f.superseded_by IS NULL',
    filters?.includeExpired ? 'f.source != ALL($2::text[])' : '(f.valid_until IS NULL OR f.valid_until > now()) AND f.source != ALL($2::text[])',
  ];
  const policy = [
    ...(scope.worldOnly ? [factVisibilitySql('f', ['world'])] : []),
    ...(scope.excludePrivate ? [privateProvenanceFilterUnderPolicy('f')] : []),
    projectionEligibleSql('facts', 'f', { floor: scope.minTrust, suppressFlagged: scope.suppressFlagged }),
  ];
  if (filters?.entities) {
    clauses.push(`(f.source_id, f.entity_slug) IN (SELECT * FROM unnest(${bind(filters.entities.map(e => e.sourceId))}::text[], ${bind(filters.entities.map(e => e.slug))}::text[]))`);
  }
  if (filters?.sessionId) clauses.push(`f.source_session = ${bind(filters.sessionId)}`);
  if (filters?.since) clauses.push(...(filters.includeUndated ? [] : ['f.valid_from IS NOT NULL']), `COALESCE(f.valid_from, f.created_at) >= ${bind(filters.since.toISOString())}::text::timestamptz`);
  if (filters?.grep?.trim()) clauses.push(`f.fact ILIKE ${bind(`%${escapeLikePattern(filters.grep.trim())}%`)} ESCAPE '\\'`);
  const implied = [
    ...(scope.worldOnly ? [factVisibilityCandidateSql('f', ['world'])] : []),
    ...(scope.minTrust ? [trustFloorSql('f', scope.minTrust)] : []),
  ];
  return { where: [...clauses, ...policy].join(' AND '), own: [...clauses, ...implied].join(' AND '), admitted: `CASE WHEN ${policy.join(' AND ')} THEN TRUE ELSE FALSE END`, params };
}

/** The comparable-embedding predicate: same model, current text hash, same dimensions (`dims` null when the column declares the query's). */
const comparable = (model: string, dims: string | null) =>
  `f.embedding IS NOT NULL AND f.embedding_model = ${model} AND f.embedded_text_hash = md5(f.fact)${dims ? ` AND vector_dims(f.embedding) = ${dims}` : ''}`;

/**
 * Run with a custom plan per call. A cached generic plan (PGLite reuses named
 * statements) cannot see the source arrays, estimates one matching fact and
 * nests the policy anti-joins over every match: about 9x slower at 100k facts.
 */
function customPlan<T>(engine: BrainEngine, sql: string, params: unknown[], jitOff = false): Promise<T[]> {
  return engine.transaction(async tx => {
    // #12456: sent together, in order on the transaction's connection, so the setting costs no round trip of its own.
    const [, rows] = await pipelined(tx, [
      () => tx.executeRaw('SET LOCAL plan_cache_mode = force_custom_plan'),
      () => tx.executeRaw<T>(sql, params, jitOff ? { jitOff: true } : undefined),
    ]);
    return rows as T[];
  });
}

/**
 * GST-1304: a question of up to MAX_QUERY_TERMS content terms is scored on them all. A longer one (a provider's
 * instruction preamble ahead of the turn) is searched on its last SEARCH_TERMS and scored on the MAX_QUERY_TERMS of
 * those the fewest pooled candidates hold, the later word first on a tie, so preamble words no readable fact holds stop
 * filling the term share's denominator. The pool is already under the caller's read policy; when no candidate holds a
 * term, the first MAX_QUERY_TERMS searched.
 */
function heldTerms(searched: string[], candidates: FactCandidate[]): string[] {
  if (searched.length <= MAX_QUERY_TERMS) return searched;
  const words = candidates.map(wordsOf);
  const held = searched.map((t, i) => ({ i, n: words.filter(w => w.has(t)).length })).filter(r => r.n > 0)
    .sort((a, b) => a.n - b.n || b.i - a.i).slice(0, MAX_QUERY_TERMS);
  return held.length ? held.sort((a, b) => a.i - b.i).map(r => searched[r.i]!) : searched.slice(0, MAX_QUERY_TERMS);
}

/** Nearest facts the cosine arm's index walk may read past the policy: pgvector's scan bound, and the inner LIMIT that keeps the planner on the vector index. */
const NEAREST_SCAN_ROWS = 20_000;

/**
 * The bounded candidate pool for `question`. Throws on a database error
 * (callers choose fail-open or `unavailable`).
 */
export async function collectFactCandidates(engine: BrainEngine, question: string, scope: FactPoolScope, queryEmbedding: Float32Array | null | undefined,
  opts: FactPoolOpts): Promise<FactPool> {
  const literal = opts.literalFallback === true && literalQuestion(question);
  const all = literal ? literalTerms(question) : contentTerms(question);
  const searched = opts.distinctiveTerms && all.length > MAX_QUERY_TERMS ? all.slice(-SEARCH_TERMS) : all.slice(0, MAX_QUERY_TERMS);
  const { where, own, admitted, params } = poolPredicate(scope, opts.filters);
  const [column, split] = await Promise.all([
    queryEmbedding?.length ? factsEmbeddingColumn(engine) : null,
    splitFactWords((sql, p) => engine.executeRaw(sql, p), literal ? searched : searched.filter(t => !neutralWord(t)), getFtsLanguage()),
  ]);
  const cosine = !!column && (column.dims <= 0 || column.dims === queryEmbedding!.length);
  const armParams = (extra: unknown[]) => [...params, ...extra];
  const vec = cosine ? { lit: `[${Array.from(queryEmbedding!).join(',')}]`, cast: column!.type === 'halfvec' ? '::halfvec' : '::vector' } : null;
  const n = params.length;
  const simParams = vec ? [vec.lit, getEmbeddingModel(), queryEmbedding!.length] : [];
  const simSql = vec ? `CASE WHEN ${comparable(`$${n + 2}`, `$${n + 3}`)} THEN 1 - (f.embedding <=> $${n + 1}${vec.cast}) END AS similarity` : 'NULL::float8 AS similarity';
  const allSim = vec && opts.cosineForAll;
  const found = new Map<number, FactCandidate>();
  const add = (rows: Array<FactCandidate & { similarity?: number | null }>, entity = false) => {
    for (const r of rows) {
      const prev = found.get(Number(r.id));
      const sim = r.similarity === null || r.similarity === undefined ? prev?.similarity : Number(r.similarity);
      found.set(Number(r.id), { ...r, id: Number(r.id), similarity: sim, entity: entity || !!prev?.entity });
    }
  };

  type Row = FactCandidate & { similarity?: number | null };
  const keyword = async (): Promise<Row[]> => {
    if (!searched.length) return [];
    const p = armParams(allSim ? simParams : []);
    const doc = factsFtsDocument('f');
    const anyOf = (param: number) => `NULLIF(replace(plainto_tsquery('${getFtsLanguage()}'::regconfig, $${param})::text, ' & ', ' | '), '')::tsquery`;
    const tsq = anyOf(p.length + 1);
    // A fact holding every searched word is pooled ahead of any partial match, however many partial matches rank higher.
    const matching = (chosenBy: string, words: string[]) => customPlan<Row>(engine,
      `SELECT ${COLS}, ${allSim ? simSql : 'NULL::float8 AS similarity'} FROM (
         SELECT f.*, x.d @@ plainto_tsquery('${getFtsLanguage()}'::regconfig, $${p.length + 1}) AS arm_all, ts_rank_cd(x.d, ${tsq}) AS arm_rank, COALESCE(f.valid_from, f.created_at) AS arm_at
           FROM facts f CROSS JOIN LATERAL (SELECT ${factsFtsDocumentOnce('f')} AS d OFFSET 0) x WHERE ${own} AND ${doc} @@ (${chosenBy}) ORDER BY arm_all DESC, arm_rank DESC, arm_at DESC, f.id DESC OFFSET 0) f
        WHERE ${admitted} ORDER BY f.arm_all DESC, f.arm_rank DESC, f.arm_at DESC, f.id DESC LIMIT $${p.length + 2}`,
      [...p, searched.join(' '), opts.depth.keyword, ...words], Boolean(scope.excludePrivate || opts.filters?.includeExpired));
    // #14993: ranking every fact that holds the owner's name takes seconds on a big brain. A fact is chosen by a rarer word or
    // by two common ones, so only facts holding a single common word are left out, and every word still ranks. A caller who
    // may read too few of those to fill the pool gets the whole question's.
    if (split) {
      const at = p.length + 3;
      const pairs = split.common.slice(1).map((_, i) => `(${anyOf(at + i + 2)} && (${split.common.slice(0, i + 1).map((_, j) => anyOf(at + j + 1)).join(' || ')}))`);
      const rows = await matching([anyOf(at), ...pairs].join(' || '), [split.rarer.join(' '), ...(pairs.length ? split.common : [])]);
      if (rows.length >= opts.depth.keyword) return rows;
    }
    return matching(tsq, []);
  };
  const nearest = async (): Promise<Row[]> => {
    if (!vec) return [];
    const p = armParams(simParams);
    const embedded = `f.embedding IS NOT NULL AND f.embedding_model = $${n + 2}${column!.dims > 0 ? '' : ` AND vector_dims(f.embedding) = $${n + 3}`}`;
    const bound = [...p, opts.depth.cosine];
    const whole = `SELECT ${COLS}, ${simSql} FROM facts f WHERE ${where} AND ${embedded}
       ORDER BY f.embedding <=> $${n + 1}${vec.cast} LIMIT $${p.length + 1}`;
    const mode = opts.hnswIterativeScan ?? (scope.worldOnly || scope.excludePrivate ? hnswIterativeScanFor(engine) : undefined);
    if (!mode) return engine.executeRaw<Row>(whole, bound, { jitOff: true });
    const nearestFirst = `SELECT ${COLS}, ${simSql} FROM (
         SELECT f.*, f.embedding <=> $${n + 1}${vec.cast} AS arm_distance FROM facts f WHERE ${own} AND ${embedded} ORDER BY arm_distance LIMIT ${NEAREST_SCAN_ROWS}) f
        WHERE ${admitted} ORDER BY f.arm_distance LIMIT $${p.length + 1}`;
    return engine.transaction(async tx => {
      // A cached generic plan cannot see the source arrays and leaves the vector index (see customPlan).
      const [vector] = await tx.executeRaw<{ extversion: string | null }>(`SELECT set_config('plan_cache_mode', 'force_custom_plan', true), (${VECTOR_EXTENSION_VERSION_SQL}) AS extversion`);
      const iterative = mode !== 'off' && supportsHnswIterativeScan(vector?.extversion ?? undefined);
      // Inside a transaction a statement takes no request signal by itself; without it an abandoned read keeps running on the server.
      const read = (sql: string) => tx.executeRaw<Row>(sql, bound, { jitOff: true, signal: requestSignal() });
      return withVectorSettings((s, v) => tx.executeRaw(s, v), iterative, opts.depth.cosine, NEAREST_SCAN_ROWS, async () => {
        // Without the iterative scan the index hands over ef_search facts and stops, so the policy stays in the scan. A walk
        // that ends short may have stopped at its bound among facts the caller may not read; the whole statement decides then.
        // The vector index holds no expired fact, so a read that includes them has no walk to try.
        if (iterative && !opts.filters?.includeExpired) {
          const rows = await read(nearestFirst);
          if (rows.length >= opts.depth.cosine) return rows;
        }
        return read(whole);
      }, undefined, mode);
    }, { readOnly: true });
  };
  const entityFacts = async (): Promise<Row[]> => {
    let named = opts.resolvedEntity;
    if (named === undefined) {
      const sourceIds = scope.sourceIds?.length ? scope.sourceIds : [scope.sourceId ?? 'default'];
      const page = await namedEntity(engine, question, { sourceIds, excludePrivate: scope.excludePrivate });
      const unbacked = page ? null : await matchUnbackedKey(engine, question, scope, opts.filters, opts.history);
      named = page
        ? { source_id: page.source_id, slug: page.slug }
        : unbacked
          ? { source_id: unbacked.source_id, slug: unbacked.entity_slug }
          : null;
    }
    if (!named) return [];
    const p = armParams(allSim ? simParams : []);
    // GST-3170: a future-dated fact ranks as of when it was written, and #10288 an undated one as of when it was saved;
    // each branch keeps an index-ordered scan.
    const arm = (order: string, from: string) => `(SELECT ${COLS}, ${allSim ? simSql : 'NULL::float8 AS similarity'} FROM facts f WHERE ${where}
       AND f.source_id = $${p.length + 1} AND f.entity_slug = $${p.length + 2} AND ${from} ORDER BY ${order} DESC, f.id DESC LIMIT $${p.length + 3})`;
    const active = await engine.executeRaw<Row>(
      `SELECT * FROM (${arm('f.valid_from', 'f.valid_from <= now()')} UNION ALL ${arm('f.created_at', '(f.valid_from > now() OR f.valid_from IS NULL)')}) f
       ORDER BY (CASE WHEN f.valid_from IS NULL OR f.valid_from > now() THEN f.created_at ELSE f.valid_from END) DESC, f.id DESC LIMIT $${p.length + 3}`,
      [...p, named.source_id, named.slug, opts.depth.entity], scope.excludePrivate || opts.filters?.includeExpired ? { jitOff: true } : undefined);
    if (!opts.history) return active;
    const ended = poolPredicate(scope, { ...opts.filters, includeExpired: true });
    const e = [...ended.params, ...(allSim ? simParams : [])];
    return [...active, ...await engine.executeRaw<Row>(
      `SELECT ${COLS}, ${allSim ? simSql : 'NULL::float8 AS similarity'} FROM facts f WHERE ${ended.where} AND ${ENDED_FACT_SQL} AND f.source_id = $${e.length + 1} AND f.entity_slug = $${e.length + 2}
       ORDER BY (CASE WHEN f.valid_from IS NULL OR f.valid_from > now() THEN f.created_at ELSE f.valid_from END) DESC, f.id DESC LIMIT $${e.length + 3}`,
      [...e, named.source_id, named.slug, opts.depth.entity], { jitOff: true })];
  };
  // Independent arms run concurrently (separate connections on Postgres); merged in a fixed order.
  const [byKeyword, byCosine, byEntity] = await Promise.all([keyword(), nearest(), entityFacts()]);
  add(byKeyword);
  add(byCosine);
  add(byEntity, true);
  const candidates = [...found.values()];
  const terms = heldTerms(searched, candidates);
  const stems = await wordStems(engine, [...new Set([...terms, ...candidates.flatMap(c => [...wordsOf(c)])])].filter(w => !neutralWord(w)));
  return { candidates, cosine, column: !!column, terms, stems, literal };
}

/**
 * The pooled facts with these ids, read again under the pool's read policy and filters, so a fact whose visibility,
 * provenance or trust narrowed after the pool read is not returned. Throws on a database error.
 */
export async function readPooledFacts<T>(engine: BrainEngine, scope: FactPoolScope, filters: FactPoolFilters | undefined, ids: readonly number[]): Promise<T[]> {
  return readPoolRows<T>(engine, scope, filters, n => `f.id = ANY($${n + 1}::bigint[])`, [[...ids]]);
}

/** Fact rows in the pool that also match `rest`, whose own params follow the pool's `n`. */
function readPoolRows<T>(engine: BrainEngine, scope: FactPoolScope, filters: FactPoolFilters | undefined, rest: (n: number) => string, restParams: unknown[], columns = 'f.*'): Promise<T[]> {
  const { where, params } = poolPredicate(scope, filters);
  return engine.executeRaw<T>(`SELECT ${columns} FROM facts f WHERE ${where} AND ${rest(params.length)}`, [...params, ...restParams]);
}

/** `entities`' facts (no embeddings) newer than `after`, newest first, under exactly the pool's read policy and filters (#13260, facts/newer-value.ts). */
export function readNewerEntityFacts<T>(engine: BrainEngine, scope: FactPoolScope, filters: FactPoolFilters | undefined,
  entities: ReadonlyArray<{ source_id: string; entity_slug: string }>, after: Date, limit: number): Promise<T[]> {
  return readPoolRows<T>(engine, scope, { ...filters, entities: entities.map(e => ({ sourceId: e.source_id, slug: e.entity_slug })) },
    n => `f.entity_slug = ANY($${n + 1}::text[]) AND COALESCE(f.valid_from, f.created_at) > $${n + 2}::text::timestamptz
     ORDER BY COALESCE(f.valid_from, f.created_at) DESC, f.id DESC LIMIT $${n + 3}`, [[...new Set(entities.map(e => e.entity_slug))], after.toISOString(), limit], `${FACT_LIST_COLUMNS}, dimension`);
}

/**
 * Facts in the same authorized, filtered pool that the cosine arm cannot
 * compare (no vector, another model, a stale text hash or other
 * dimensions), per source. Only meaningful when an embedding was compared.
 */
export async function countUncomparableFacts(engine: BrainEngine, scope: FactPoolScope, filters: FactPoolFilters | undefined, dims: number): Promise<Array<{ source_id: string; n: number }>> {
  const { where, params } = poolPredicate(scope, filters);
  const model = `$${params.length + 1}`;
  const column = await factsEmbeddingColumn(engine);
  if (!column) return [];
  const declared = column.dims === dims;
  const active = filters?.includeExpired ? '' : ' AND f.expired_at IS NULL';
  // Cheap candidates first (idx_facts_unembedded, idx_facts_embedding_model), then the read policy on those rows only.
  const uncomparable = declared
    ? `SELECT f.id FROM facts f WHERE f.source_id = ANY($1::text[])${active} AND (f.embedding IS NULL OR f.embedded_text_hash IS DISTINCT FROM md5(f.fact))
       UNION SELECT f.id FROM facts f WHERE f.source_id = ANY($1::text[])${active} AND (f.embedding_model IS NULL OR f.embedding_model < ${model} OR f.embedding_model > ${model})`
    : `SELECT f.id FROM facts f WHERE f.source_id = ANY($1::text[])${active} AND NOT (${comparable(model, `$${params.length + 2}`)})`;
  const rows = await customPlan<{ source_id: string; n: number | string }>(engine,
    `WITH u AS MATERIALIZED (${uncomparable})
     SELECT f.source_id, count(*) AS n FROM facts f WHERE f.id IN (SELECT id FROM u) AND ${where}
     GROUP BY f.source_id ORDER BY count(*) DESC, f.source_id`, [...params, getEmbeddingModel(), ...(declared ? [] : [dims])], Boolean(scope.excludePrivate || filters?.includeExpired));
  return rows.map(r => ({ source_id: r.source_id, n: Number(r.n) }));
}

/**
 * GBRA-574 B2: every active conversation slot row (dim_status active; ontology observations never shape a window) of the given (source, entity, dimension) slots under exactly
 * the pool's read policy, so a row the caller cannot see never shapes a window the caller sees; ordered by valid_from, id.
 * A row whose stored valid_until has passed still ends the value before it; withdrawn and superseded rows never do.
 */
export async function readSlotRows(
  engine: BrainEngine,
  scope: FactPoolScope,
  slots: ReadonlyArray<{ source_id: string; entity_slug: string; dimension: string }>,
  opts?: { includeScoped?: boolean; beforeDate?: string; beforeDateInclusive?: boolean },
): Promise<Array<SlotRow & Omit<FactCandidate, 'entity'> & { cutoff_us?: string | null }>> {
  if (!slots.length) return [];
  const allowedSources = new Set(scope.sourceIds?.length ? scope.sourceIds : [scope.sourceId ?? 'default']);
  const scopedSlots = slots.filter(s => allowedSources.has(s.source_id));
  if (!scopedSlots.length) return [];
  const { where, params } = poolPredicate(scope, { includeExpired: true });
  const n = params.length;
  const includeScoped = opts?.includeScoped === true && scopedSlots.some(s => SCOPED_SLOT_BASES.has(s.dimension));
  const uniqSources = [...new Set(scopedSlots.map(s => s.source_id))];
  const uniqSlugs = [...new Set(scopedSlots.map(s => s.entity_slug))];
  const uniqDims = [...new Set(scopedSlots.map(s => s.dimension))];
  const matchSql = includeScoped
    ? `EXISTS (
         SELECT 1 FROM unnest($${n + 1}::text[], $${n + 2}::text[], $${n + 3}::text[]) AS s(source_id, entity_slug, dimension)
         WHERE f.source_id = s.source_id AND f.entity_slug = s.entity_slug
           AND (f.dimension = s.dimension OR (s.dimension = ANY($${n + 6}::text[]) AND f.dimension LIKE s.dimension || ':%'))
       )`
    : `f.dimension = ANY($${n + 6}::text[])
         AND (f.source_id, f.entity_slug, f.dimension) IN (SELECT * FROM unnest($${n + 1}::text[], $${n + 2}::text[], $${n + 3}::text[]))`;
  const args: unknown[] = [
    ...params,
    scopedSlots.map(s => s.source_id),
    scopedSlots.map(s => s.entity_slug),
    scopedSlots.map(s => s.dimension),
    uniqSources,
    uniqSlugs,
    includeScoped ? [...SCOPED_SLOT_BASES] : uniqDims,
  ];
  let lifecycleSql = 'AND f.expired_at IS NULL AND f.superseded_by IS NULL';
  let cutoffSelectSql = '';
  if (opts?.beforeDate) {
    args.push(opts.beforeDate);
    const p = `$${args.length}::text::timestamptz`;
    lifecycleSql = `AND ${cutoffFactLifecycleSql(p, { inclusive: opts.beforeDateInclusive })}`;
    cutoffSelectSql = `, ROUND(EXTRACT(EPOCH FROM ${p}) * 1000000)::bigint::text AS cutoff_us`;
  }
  const rows = await engine.executeRaw<SlotRow & Omit<FactCandidate, 'entity'> & { cutoff_us?: string | null }>(
    `WITH cand AS MATERIALIZED (
       SELECT f.* FROM facts f
       WHERE f.source_id = ANY($${n + 4}::text[]) AND f.entity_slug = ANY($${n + 5}::text[])
         ${lifecycleSql}
         AND f.dimension IS NOT NULL AND f.value_hash IS NOT NULL
         AND COALESCE(f.dim_status, 'active') = 'active' AND ${CONVERSATION_SLOT_SQL} AND f.source != ALL($2::text[])
         AND ${matchSql}
     )
     SELECT ${COLS}${cutoffSelectSql} FROM cand f
     WHERE ${where}
     ORDER BY f.valid_from, f.id`,
    args);
  return rows.map(r => ({ ...r, id: Number(r.id) }));
}

/**
 * GST-5166: active, readable, unslotted conversation fact candidates for the given (source_id, entity_slug) pairs,
 * under the exact same read policy as readSlotRows. Passed to deriveSlotEnds so an unslotted state-change update
 * (including reported updates tagged attributed_to='other') closes the prior slotted stint cleanly instead of letting
 * the older value span across it. Excludes assistant statements and non-fact/event kinds.
 */
/** Default maximum unslotted transition rows read per (source_id, entity_slug) for slot-window derivation. */
export const MAX_UNSLOTTED_TRANSITION_ROWS = 200;
/** Broad SQL prefilter matching any transition cue stem in UNSLOTTED_TRANSITION_CUES so unrelated chatter never consumes the per-entity cap. */
const UNSLOTTED_TRANSITION_SQL_RE = '\\m(moved|relocat|joined|hired|employ|work|switched|left|started|took|stepped|promoted|named|appointed|became|leads?|heads?|runs?|oversees?|uses?|buys?|contracts?|replaced|migrated|reports?|manager|transferred|reassigned|upgraded|downgraded|entered|shifted|transitioned|changed|updated|salary|pay|compensation|wage|stipend|budget|spending|spend|valuation|market|based|living|located|headquartered|lives|resides)';

export async function readUnslottedTransitionRows(
  engine: BrainEngine,
  scope: FactPoolScope,
  entities: ReadonlyArray<{ source_id: string; entity_slug: string }>,
  opts: { minValidFrom?: Date | string | null; limit?: number; beforeDate?: string; beforeDateInclusive?: boolean } = {},
): Promise<UnslottedTransitionRow[]> {
  if (!entities.length) return [];
  const allowedSources = new Set(scope.sourceIds?.length ? scope.sourceIds : [scope.sourceId ?? 'default']);
  const dedup = [...new Map(entities.filter(e => allowedSources.has(e.source_id)).map(e => [`${e.source_id}\u0000${e.entity_slug}`, e])).values()];
  if (!dedup.length) return [];
  const { where, params } = poolPredicate(scope, { includeExpired: true });
  const uniqSources = [...new Set(dedup.map(e => e.source_id))];
  const uniqSlugs = [...new Set(dedup.map(e => e.entity_slug))];
  const sqlParams: unknown[] = [...params, dedup.map(e => e.source_id), dedup.map(e => e.entity_slug), uniqSources, uniqSlugs, UNSLOTTED_TRANSITION_SQL_RE];
  const n = params.length;
  const cueParam = n + 5;
  let floorSql = '';
  if (opts.minValidFrom != null) {
    const d = opts.minValidFrom instanceof Date ? opts.minValidFrom : new Date(opts.minValidFrom);
    if (!Number.isNaN(d.getTime())) {
      sqlParams.push(d.toISOString());
      floorSql = ` AND f.valid_from > $${sqlParams.length}::timestamptz`;
    }
  }
  let lifecycleSql = 'AND f.expired_at IS NULL AND f.superseded_by IS NULL AND f.valid_until IS NULL';
  if (opts.beforeDate) {
    sqlParams.push(opts.beforeDate);
    const p = `$${sqlParams.length}::text::timestamptz`;
    lifecycleSql = `AND ${cutoffFactLifecycleSql(p, { inclusive: opts.beforeDateInclusive, includeValidUntil: true })}`;
  }
  const limit = Math.max(1, Math.min(opts.limit ?? MAX_UNSLOTTED_TRANSITION_ROWS, 500));
  sqlParams.push(limit);
  const rows = await engine.executeRaw<UnslottedTransitionRow>(
    `WITH cand AS MATERIALIZED (
       SELECT f.* FROM facts f
       WHERE f.source_id = ANY($${n + 3}::text[]) AND f.entity_slug = ANY($${n + 4}::text[])
         ${lifecycleSql}
         AND f.dimension IS NULL AND f.valid_from IS NOT NULL
         AND COALESCE(f.dim_status, 'active') = 'active' AND ${CONVERSATION_SLOT_SQL} AND f.source != ALL($2::text[])
         AND (f.attributed_to IS NULL OR f.attributed_to <> 'assistant')
         AND (f.kind IS NULL OR f.kind IN ('fact', 'event'))
         AND (f.source_id, f.entity_slug) IN (SELECT * FROM unnest($${n + 1}::text[], $${n + 2}::text[]))${floorSql}
         AND f.fact ~* $${cueParam}
     ), ranked AS (
       SELECT f.id, f.source_id, f.entity_slug, f.valid_from, f.source_markdown_slug, f.fact, f.attributed_to, f.kind,
              ROW_NUMBER() OVER (PARTITION BY f.source_id, f.entity_slug ORDER BY f.valid_from DESC, f.id DESC) AS _rn
       FROM cand f
       WHERE ${where}
     )
     SELECT id, source_id, entity_slug, valid_from, source_markdown_slug, fact, attributed_to, kind
     FROM ranked WHERE _rn <= $${sqlParams.length}
     ORDER BY valid_from, id`,
    sqlParams,
  );
  return rows.map(r => ({ ...r, id: Number(r.id) }));
}

/** Maximum cross-entity mention-matched dated facts read per branch in slot-history recovery. */
export const MAX_MENTIONED_ENTITY_DATED_FACTS = 100;

/**
 * GST-5166: readable dated facts stored under OTHER entity_slugs (or NULL) whose text mentions one of `phrases`
 * (e.g. a person-slug fact "Alice Example became the lead on Project Alpha" when querying Project Alpha),
 * enforcing the exact same pool read policy and ENDED_FACT_SQL as readEntityDatedFacts. Callers must still verify
 * exact word-boundary entity mention and dimension-cue relevance in JS.
 */
export async function readMentionedEntityDatedFacts(
  engine: BrainEngine,
  scope: FactPoolScope,
  sourceId: string,
  excludeSlugs: readonly string[],
  phrases: readonly string[],
  opts: { limit?: number; targetWindows?: ReadonlyArray<{ start: string; end: string }> } = {},
): Promise<FactCandidate[]> {
  const cleanPhrases = [...new Set(phrases.map(p => p.trim()).filter(p => p.length >= 2))].slice(0, 4);
  if (!cleanPhrases.length) return [];
  const limit = opts.limit ?? MAX_MENTIONED_ENTITY_DATED_FACTS;
  const windows = opts.targetWindows?.length ? [...opts.targetWindows] : null;
  const active = poolPredicate(scope, undefined);
  const ended = poolPredicate(scope, { includeExpired: true });
  const doc = factsFtsDocument('f');
  const lang = getFtsLanguage();
  const build = (pred: { where: string; params: unknown[] }, extra: string, useFts: boolean) => {
    const params: unknown[] = [...pred.params, sourceId, [...excludeSlugs]];
    let nextParam = pred.params.length + 3;
    const phraseClauses: string[] = [];
    for (const phrase of cleanPhrases) {
      const likeParam = nextParam++;
      const likeWords = phrase.split(/[\s_-]+/).filter(Boolean).map(escapeLikePattern);
      params.push(`%${likeWords.join('%')}%`);
      if (useFts) {
        const ftsParam = nextParam++;
        params.push(phrase);
        phraseClauses.push(`((NULLIF(plainto_tsquery('${lang}'::regconfig, $${ftsParam})::text, '') IS NULL OR ${doc} @@ plainto_tsquery('${lang}'::regconfig, $${ftsParam})) AND f.fact ILIKE $${likeParam} ESCAPE '\\')`);
      } else {
        phraseClauses.push(`f.fact ILIKE $${likeParam} ESCAPE '\\'`);
      }
    }
    const baseWhere = `${pred.where}${extra} AND COALESCE(f.dim_status, 'active') = 'active'
         AND f.source_id = $${pred.params.length + 1}
         AND (f.entity_slug IS NULL OR NOT (f.entity_slug = ANY($${pred.params.length + 2}::text[])))
         AND f.valid_from IS NOT NULL
         AND (${phraseClauses.join(' OR ')})`;
    if (!windows) {
      params.push(limit);
      return {
        sql: `SELECT ${COLS} FROM facts f WHERE ${baseWhere} ORDER BY f.valid_from DESC, f.id DESC LIMIT $${nextParam}`,
        params,
      };
    }
    const wStartsParam = nextParam++;
    const wEndsParam = nextParam++;
    params.push(
      windows.map(w => `${w.start}T00:00:00Z`),
      windows.map(w => `${addDays(w.end, 1)}T00:00:00Z`),
    );
    params.push(limit);
    const limParam = `$${nextParam}`;
    return {
      sql: `WITH w(idx, s, e) AS (
         SELECT idx, s, e FROM unnest($${wStartsParam}::timestamptz[], $${wEndsParam}::timestamptz[]) WITH ORDINALITY AS t(s, e, idx)
       ), matched AS (
         SELECT ${COLS},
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
       SELECT ${COLS} FROM ranked f
       ORDER BY (CASE WHEN f._wtier > 0 THEN 1 ELSE 0 END) DESC,
         CASE WHEN f._wtier > 0 THEN f._wrank ELSE 0 END ASC,
         f._wtier DESC, f.valid_from DESC, f.id DESC
       LIMIT ${limParam}`,
      params,
    };
  };
  const a = build(active, '', true);
  const e = build(ended, ` AND ${ENDED_FACT_SQL} AND NOT (f.dimension IS NOT NULL AND ${CONVERSATION_SLOT_SQL} AND (f.expired_at IS NOT NULL OR f.superseded_by IS NOT NULL))`, false);
  const runBranch = (q: { sql: string; params: unknown[] }, jitOff: boolean) => engine.executeRaw<FactCandidate>(q.sql, q.params, jitOff ? { jitOff: true } : undefined);
  const [activeRows, endedRows] = await Promise.all([runBranch(a, Boolean(scope.excludePrivate)), runBranch(e, true)]);
  const byId = new Map<number, FactCandidate>();
  for (const r of activeRows) {
    const id = Number(r.id);
    if (!byId.has(id)) byId.set(id, { ...r, id, entity: true, is_ended: false });
  }
  for (const r of endedRows) {
    const id = Number(r.id);
    if (!byId.has(id)) byId.set(id, { ...r, id, entity: true, is_ended: true });
  }
  return [...byId.values()].sort((x, y) => factRecency(y) - factRecency(x) || y.id - x.id);
}

/** Maximum dated facts read per branch for one entity in the general temporal-history arm. */
export const MAX_ENTITY_DATED_FACTS = 200;

/**
 * GST-4534: readable dated facts (`valid_from IS NOT NULL`) of one entity across all its keys (active rows plus
 * ended non-retired-conversation-slot rows under ENDED_FACT_SQL), enforcing the exact pool read policy and active
 * dim_status (quarantined ontology rows excluded). When `allowedDimensions` is non-empty, slotted rows are restricted
 * to those dimensions while unslotted rows (`dimension IS NULL`) stay eligible.
 */
export async function readEntityDatedFacts(
  engine: BrainEngine,
  scope: FactPoolScope,
  sourceId: string,
  slugs: readonly string[],
  opts: { allowedDimensions?: readonly string[]; limit?: number; targetWindows?: ReadonlyArray<{ start: string; end: string }> } = {},
): Promise<FactCandidate[]> {
  if (!slugs.length) return [];
  const limit = opts.limit ?? MAX_ENTITY_DATED_FACTS;
  const dims = opts.allowedDimensions?.length ? [...opts.allowedDimensions] : null;
  const windows = opts.targetWindows?.length ? [...opts.targetWindows] : null;
  const active = poolPredicate(scope, undefined);
  const ended = poolPredicate(scope, { includeExpired: true });
  const build = (pred: { where: string; params: unknown[] }, extra: string) => {
    const params: unknown[] = [...pred.params, sourceId, [...slugs]];
    let nextParam = pred.params.length + 3;
    let dimSql = '';
    if (dims) {
      params.push(dims);
      const dimParam = nextParam++;
      dimSql = ` AND (f.dimension IS NULL OR f.dimension = ANY($${dimParam}::text[]) OR split_part(f.dimension, ':', 1) = ANY($${dimParam}::text[]))`;
    }
    const baseWhere = `${pred.where}${extra} AND COALESCE(f.dim_status, 'active') = 'active'
         AND f.source_id = $${pred.params.length + 1} AND f.entity_slug = ANY($${pred.params.length + 2}::text[])
         AND f.valid_from IS NOT NULL${dimSql}`;
    if (!windows) {
      params.push(limit);
      return {
        sql: `SELECT ${COLS} FROM facts f WHERE ${baseWhere} ORDER BY f.valid_from DESC, f.id DESC LIMIT $${nextParam}`,
        params,
      };
    }
    const wStartsParam = nextParam++;
    const wEndsParam = nextParam++;
    params.push(
      windows.map(w => `${w.start}T00:00:00Z`),
      windows.map(w => `${addDays(w.end, 1)}T00:00:00Z`),
    );
    params.push(limit);
    const limParam = `$${nextParam}`;
    return {
      sql: `WITH w(idx, s, e) AS (
         SELECT idx, s, e FROM unnest($${wStartsParam}::timestamptz[], $${wEndsParam}::timestamptz[]) WITH ORDINALITY AS t(s, e, idx)
       ), matched AS (
         SELECT ${COLS},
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
       SELECT ${COLS} FROM ranked f
       ORDER BY (CASE WHEN f._wtier > 0 THEN 1 ELSE 0 END) DESC,
         CASE WHEN f._wtier > 0 THEN f._wrank ELSE 0 END ASC,
         f._wtier DESC, f.valid_from DESC, f.id DESC
       LIMIT ${limParam}`,
      params,
    };
  };
  const a = build(active, '');
  const e = build(ended, ` AND ${ENDED_FACT_SQL} AND NOT (f.dimension IS NOT NULL AND ${CONVERSATION_SLOT_SQL} AND (f.expired_at IS NOT NULL OR f.superseded_by IS NOT NULL))`);
  const runBranch = (q: { sql: string; params: unknown[] }, jitOff: boolean) => engine.executeRaw<FactCandidate>(q.sql, q.params, jitOff ? { jitOff: true } : undefined);
  const [activeRows, endedRows] = await Promise.all([runBranch(a, Boolean(scope.excludePrivate)), runBranch(e, true)]);
  const byId = new Map<number, FactCandidate>();
  for (const r of activeRows) {
    const id = Number(r.id);
    if (!byId.has(id)) byId.set(id, { ...r, id, entity: true, is_ended: false });
  }
  for (const r of endedRows) {
    const id = Number(r.id);
    if (!byId.has(id)) byId.set(id, { ...r, id, entity: true, is_ended: true });
  }
  return [...byId.values()].sort((x, y) => factRecency(y) - factRecency(x) || y.id - x.id);
}

/**
 * GBRA-574 F (D1): the distinct (source_id, entity_slug) pairs among `keys` that hold an active fact in the pool under
 * its read policy and have no live page at that slug (an unbacked name key), at most `limit`, by source then slug.
 */
export async function poolUnbackedKeys(engine: BrainEngine, scope: FactPoolScope, keys: readonly string[], limit: number, filters?: FactPoolFilters, history?: boolean): Promise<Array<{ source_id: string; entity_slug: string }>> {
  if (!keys.length) return [];
  const includeEnded = history === true && !filters?.includeExpired;
  const { where, params } = poolPredicate(scope, includeEnded ? { ...filters, includeExpired: true } : filters);
  const endedClause = includeEnded
    ? ` AND ((f.expired_at IS NULL AND f.superseded_by IS NULL AND (f.valid_until IS NULL OR f.valid_until > now())) OR (${ENDED_FACT_SQL}))`
    : '';
  const n = params.length;
  return engine.executeRaw<{ source_id: string; entity_slug: string }>(
    `SELECT DISTINCT f.source_id, f.entity_slug FROM facts f WHERE ${where}${endedClause} AND f.entity_slug = ANY($${n + 1}::text[])
       AND NOT EXISTS (SELECT 1 FROM pages p WHERE p.source_id = f.source_id AND p.slug = f.entity_slug AND p.deleted_at IS NULL)
     ORDER BY f.source_id, f.entity_slug LIMIT $${n + 2}`, [...params, [...keys], limit], scope.excludePrivate || includeEnded ? { jitOff: true } : undefined);
}

const MAX_KEY_WORDS = 5;
const MAX_KEY_SCAN_WORDS = 64;
const MAX_KEY_MATCHES = 8;

function keyCandidates(query: string): string[] {
  const words = query.split(NAME_BREAK_RE).filter(Boolean).slice(-MAX_KEY_SCAN_WORDS);
  const keys = new Set<string>();
  for (let i = 0; i < words.length; i++) {
    for (let n = 2; n <= MAX_KEY_WORDS && i + n <= words.length; n++) {
      const key = fallbackSlugify(words.slice(i, i + n).join(' ')) ?? '';
      if (key.includes('-')) keys.add(key);
    }
  }
  const spoken = query.split(/\s+/).map(word => word.replace(/^[("'`\[]+|[)"'`\]?!.,;:]+$/g, '')).filter(Boolean).slice(-MAX_KEY_SCAN_WORDS);
  for (let i = 0; i < spoken.length; i++) {
    for (let n = 1; n <= MAX_KEY_WORDS && i + n <= spoken.length; n++) for (const key of namedKeys(spoken.slice(i, i + n).join(' '))) keys.add(key);
  }
  return [...keys];
}

/** D1 + GST-5852: the one unbacked name key the question names in the authorized pool, or null for none or several. */
export async function matchUnbackedKey(engine: BrainEngine, query: string, scope: FactPoolScope, filters?: FactPoolFilters, history?: boolean): Promise<{ source_id: string; entity_slug: string } | null> {
  const matches = await poolUnbackedKeys(engine, scope, keyCandidates(query), MAX_KEY_MATCHES, filters, history);
  const inside = (short: string, long: string) => short.length < long.length && ('-' + long + '-').includes('-' + short + '-');
  const outer = matches.filter(m => !matches.some(o => inside(m.entity_slug, o.entity_slug)));
  return outer.length === 1 ? outer[0]! : null;
}

/** GBRA-574 B5: what marks a later fact as calling an earlier one off: saved-facts-match.ts's RETRACTION plus plain cancellation words. Fixed, never configurable. */
const CALLED_OFF = String.raw`rumour|rumor|called off|cancelled|canceled|fell through|not happening|never happened|no longer planned`;
const CALL_OFF_SQL = String.raw`\m(${RETRACTION}|${CALLED_OFF})\M`;
const CALL_OFF_WORDS = new RegExp(String.raw`\b(${RETRACTION}|${CALLED_OFF})\b`, 'gi');
/** A cue a word or two after one of these is negated ("not cancelled", "wasn't called off", "isn't a rumour"). Fixed, never configurable. */
const NEGATED = /(?:^|[^\p{L}\p{N}'’])(?:not|never|no|[\p{L}]+n['’]t)\s+(?:[\p{L}\p{N}'’-]+\s+)?$/iu;
/** Cue facts read per entity at most, the newest first. */
const CALL_OFF_DEPTH = 50;

/**
 * GBRA-574 B5: for each fact, the later facts that retract it or call it off, oldest first. One read of the cue facts
 * about the facts' entities, the newest CALL_OFF_DEPTH per entity, under exactly the pool's read policy (active rows
 * only, so a withdrawn, forgotten or superseded fact never comes back, nor one the caller cannot read). A cue fact
 * answers a fact when it is about the same entity in the same source, is dated strictly after it (both dated, #10288), carries a cue no
 * negation sits a word or two before (NEGATED; a cue that starts with one, "not happening", still counts), and either
 * carries the same slot (dimension and value_hash) or, on content terms other than the entity's name and the cue words,
 * has all of its terms (at least one) in the fact or shares at least two with it.
 */
export async function laterRetractions(engine: BrainEngine, scope: FactPoolScope, facts: readonly FactCandidate[]): Promise<Map<number, FactCandidate[]>> {
  const out = new Map<number, FactCandidate[]>();
  const keyed = facts.filter((f): f is FactCandidate & { valid_from: Date | string } => !!f.entity_slug && f.valid_from != null);
  if (!keyed.length) return out;
  const allowedSources = new Set(scope.sourceIds?.length ? scope.sourceIds : [scope.sourceId ?? 'default']);
  const pairs = [...new Map(keyed.filter(f => allowedSources.has(f.source_id)).map(f => [`${f.source_id}\u0000${f.entity_slug}`, f])).values()];
  if (!pairs.length) return out;
  const { where, params } = poolPredicate(scope, undefined);
  const n = params.length;
  const uniqSources = [...new Set(pairs.map(f => f.source_id))];
  const uniqSlugs = [...new Set(pairs.map(f => f.entity_slug!))];
  const cues = await engine.executeRaw<FactCandidate>(
    `WITH cand AS MATERIALIZED (
       SELECT f.* FROM facts f
       WHERE f.source_id = ANY($${n + 4}::text[]) AND f.entity_slug = ANY($${n + 5}::text[])
         AND f.expired_at IS NULL AND f.superseded_by IS NULL AND (f.valid_until IS NULL OR f.valid_until > now())
         AND f.source != ALL($2::text[]) AND f.valid_from IS NOT NULL
         AND (f.source_id, f.entity_slug) IN (SELECT * FROM unnest($${n + 2}::text[], $${n + 3}::text[]))
         AND f.fact ~* $${n + 1}
     )
     SELECT ${COLS} FROM (SELECT f.*, row_number() OVER (PARTITION BY f.source_id, f.entity_slug ORDER BY (CASE WHEN f.valid_from IS NULL OR f.valid_from > now() THEN f.created_at ELSE f.valid_from END) DESC, f.id DESC) AS call_off_rank
       FROM cand f WHERE ${where}) f
     WHERE f.call_off_rank <= $${n + 6}`,
    [...params, CALL_OFF_SQL, pairs.map(f => f.source_id), pairs.map(f => f.entity_slug), uniqSources, uniqSlugs, CALL_OFF_DEPTH], scope.excludePrivate ? { jitOff: true } : undefined);
  const time = (v: Date | string | null) => (v == null ? Number.NaN : new Date(v).getTime());
  const calledOff = (text: string) => [...text.matchAll(CALL_OFF_WORDS)].some(m => !NEGATED.test(text.slice(0, m.index)));
  const terms = (slug: string, text: string) => {
    const name = new Set(slug.toLowerCase().split(NAME_BREAK_RE));
    return new Set(contentTerms(text).flatMap(w => w.replace(/'s$/, '').split('-')).filter(w => w.length >= 3 && !STOPWORDS.has(w) && !neutralWord(w) && !name.has(w)));
  };
  for (const f of keyed) {
    const own = terms(f.entity_slug!, f.fact);
    const answers = cues.filter(r => {
      if (r.source_id !== f.source_id || r.entity_slug !== f.entity_slug || !(time(r.valid_from) > time(f.valid_from)) || !calledOff(r.fact)) return false;
      if (f.dimension && f.value_hash && r.dimension === f.dimension && r.value_hash === f.value_hash) return true;
      const theirs = [...terms(f.entity_slug!, r.fact.replace(CALL_OFF_WORDS, ' '))];
      const shared = theirs.filter(t => own.has(t)).length;
      return shared >= 2 || (theirs.length > 0 && shared === theirs.length);
    })
      .map(r => ({ ...r, id: Number(r.id), entity: false }))
      .sort((a, b) => time(a.valid_from) - time(b.valid_from) || a.id - b.id);
    if (answers.length) out.set(Number(f.id), answers);
  }
  return out;
}

/** The distinct (source_id, entity_slug) pairs with a fact in the authorized, filtered pool (the namesake check runs on these before any ranking). */
export async function poolEntityPairs(engine: BrainEngine, scope: FactPoolScope, filters: FactPoolFilters): Promise<Array<{ source_id: string; entity_slug: string }>> {
  const { where, params } = poolPredicate(scope, filters);
  return engine.executeRaw<{ source_id: string; entity_slug: string }>(
    `SELECT DISTINCT f.source_id, f.entity_slug FROM facts f WHERE ${where} AND f.entity_slug IS NOT NULL ORDER BY f.source_id, f.entity_slug`, params, { jitOff: true });
}

export interface ScoredFact {
  candidate: FactCandidate;
  cosine: number;
  /** Whole-word content terms of the question the fact holds. */
  matched: number;
  /** The question's words the fact holds (`matched` counts them). */
  held: ReadonlySet<string>;
  /** The question's content-term count. */
  terms: number;
  termShare: number;
  score: number;
}

const wordsOf = (c: FactCandidate) => {
  const slug = c.entity_slug ?? '';
  return new Set(`${c.fact} ${slug} ${slug.replace(/-/g, ' ')}`.toLowerCase().match(FACT_WORD_RE) ?? []);
};

export const isDatedFact = (f: Pick<FactCandidate, 'valid_from' | 'created_at'>) =>
  f.valid_from != null && !!f.created_at && Math.abs(new Date(f.valid_from).getTime() - new Date(f.created_at).getTime()) > DATED_MIN_MS;

/** Newest-first sort time: the event date, or the save time when the event date is unknown (#10288). */
export function factRecency(f: Pick<FactCandidate, 'valid_from' | 'created_at'> | undefined): number {
  const at = f?.valid_from ?? f?.created_at;
  return at == null ? 0 : new Date(at).getTime();
}

/**
 * Score every candidate (cosine + term share + DATED_BONUS when dated), ordered by score, newest valid_from, then id.
 * With `stems` (the pool's) a term matches a fact word sharing a lexeme, and a word with none is a stopword; dates,
 * years and auxiliaries count on neither side (both do for `literal` terms). A stem-only match adds STEM_ONLY_WEIGHT of
 * an exact one to the score (never to termShare, which admission reads), so "Roger" ranks the Roger fact above the Rogers one.
 */
export function scoreFactCandidates(question: string, candidates: FactCandidate[], terms = queryTerms(question), stems: WordStems | null = null, literal = false): ScoredFact[] {
  const lexemes = (w: string) => stems?.get(w) ?? [w];
  const counted = (w: string) => (literal || (w.length >= 3 && !neutralWord(w))) && !STOPWORDS.has(w) && lexemes(w).length > 0;
  const asked = terms.filter(counted);
  return candidates.map(c => {
    const words = [...wordsOf(c)].filter(counted);
    const held = new Set(words.flatMap(lexemes));
    const hits = asked.filter(t => lexemes(t).some(l => held.has(l)));
    const exact = hits.filter(t => words.includes(t)).length;
    const denominator = Math.max(asked.length, Math.ceil(words.length / TERM_STUFFING_RATIO));
    const termShare = asked.length ? hits.length / denominator : 0;
    const scoredShare = asked.length ? (exact + STEM_ONLY_WEIGHT * (hits.length - exact)) / denominator : 0;
    const cosine = c.similarity ?? 0;
    return { candidate: c, cosine, matched: hits.length, held: new Set(hits), terms: asked.length, termShare, score: cosine + scoredShare + (isDatedFact(c) ? DATED_BONUS : 0) };
  }).sort((a, b) => b.score - a.score
    || factRecency(b.candidate) - factRecency(a.candidate)
    || b.candidate.id - a.candidate.id);
}

/** Whether a scored fact passes the admission rule. */
export function admitted(s: ScoredFact, rule: QuestionAdmissionRule): boolean {
  if (rule === 'reserve') return s.cosine >= RESERVE_COSINE_MIN || s.termShare >= RESERVE_TERM_SHARE_MIN;
  return s.candidate.entity || s.cosine >= FACTS_ARM_COSINE_MIN
    || (s.terms > 0 && s.matched >= Math.max(Math.min(2, s.terms), Math.ceil(s.terms / 2)));
}
