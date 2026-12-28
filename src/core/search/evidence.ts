/**
 * T4 — evidence + create_safety contract (retrieval-maxpool incident).
 *
 * The incident's ROOT behavior: the agent read a single blended score (0.64)
 * and decided "no strong match, safe to write a new page" — then wrote a
 * duplicate on top of a fully-developed concept page. A blended RRF/cosine
 * score is not a calibrated probability (Codex#5), so keying the
 * don't-duplicate decision off a raw threshold is fragile.
 *
 * The fix (Codex#6): tell the agent WHY a result matched, not just a number.
 * `evidence` names the strongest signal that surfaced the page; `create_safety`
 * is the derived "is this page already here?" hint the agent keys off instead
 * of a raw score. Pure + deterministic; stamped on every result so MCP callers
 * and `--explain` read the same contract.
 *
 * Evidence precedence (strongest signal wins):
 *   alias_hit          — query exactly matched the page's declared chosen name
 *   exact_title_match  — query is a phrase in the page title (title boost fired)
 *   high_vector_match  — base (pre-boost) score >= HIGH_MATCH_FLOOR
 *   keyword_exact      — surfaced by a strict lexical arm (keyword/title FTS,
 *                        keyword_hit=true, not keyword_relaxed) with a solid
 *                        score (#3783 — a solid blended score alone no longer
 *                        earns this label); in keyword mode (GBRA-449) any
 *                        strict keyword row, whatever its score
 *   weak_semantic      — everything else (low-confidence tail)
 *
 * create_safety:
 *   exists   — strong evidence this IS the page; do NOT create a duplicate
 *   probable — likely the page; prefer updating over creating
 *   unknown  — weak signal; the agent should look closer before deciding
 */

import type { SearchResult } from '../types.ts';
import { applySnippetCap } from './snippet-cap.ts';
import type { DeliveredEvidence, DeliveryMeta } from './evidence-delivery.ts';

export type Evidence =
  | 'alias_hit'
  | 'exact_title_match'
  | 'high_vector_match'
  | 'keyword_exact'
  | 'weak_keyword'
  | 'weak_semantic';

/** GST-6435 (GBEV-267): keyword-only low-score noise controls. */
export const WEAK_KEYWORD_LOW_SCORE_FLOOR = 0.15;
export const WEAK_KEYWORD_RELAXED_MAX_ROWS = 5;
export const WEAK_KEYWORD_SNIPPET_CHARS = 300;

export type CreateSafety = 'exists' | 'probable' | 'unknown';

/**
 * Legacy pre-v0.46.15 floor — kept exported for back-compat, but
 * `high_vector_match` no longer keys off it: base_score is a blended
 * RRF/keyword/title/alias composite, NOT a cosine, so a generic
 * high-scoring page could read as a confident vector match (#3963,
 * TODOS retrieval-cathedral P1).
 */
export const HIGH_MATCH_FLOOR = 0.85;
/** base_score at/above this is a solid (not weak) match. */
export const SOLID_MATCH_FLOOR = 0.6;
/**
 * v0.46.15 — `high_vector_match` fires ONLY on a real query↔chunk cosine at/
 * above this floor (SearchResult.cosine, hydrated from the active embedding
 * column). Config-overridable via `search.evidence_cosine_floor`; the default
 * is calibrated for the current default embedding columns — per-model
 * calibration is a filed follow-up. Keyless/hermetic runs have no cosine and
 * honestly fall through to keyword_exact/weak_semantic (create_safety
 * degrades exists→probable, the safe direction for the don't-duplicate
 * contract).
 */
export const DEFAULT_HIGH_COSINE_FLOOR = 0.8;

export interface EvidenceOpts {
  /** Cosine floor for high_vector_match (default DEFAULT_HIGH_COSINE_FLOOR). */
  cosineFloor?: number;
  /**
   * GBRA-449: the rows come from a keyword-mode search (search `match: "keyword"`;
   * not the operator's `search.mcp_keyword_only` route), where every strict row satisfies the query as the
   * caller wrote it, its own OR included. Such a row (unless it matched only an
   * entity name the engine added, `matched_alias`) is keyword_exact whatever its
   * score; normalized ts_rank for an OR or one-word query sits far under
   * SOLID_MATCH_FLOOR. create_safety still follows the score floor.
   */
  keywordMode?: boolean;
  /**
   * GST-6435 (GBEV-267): vector search did not run (keyword-only brain,
   * `search.mcp_keyword_only`, `match: "keyword"`, or empty vector fallback).
   * Low-confidence fallback rows emit `weak_keyword` instead of `weak_semantic`.
   */
  vectorRan?: boolean;
}

export function classifyEvidence(r: SearchResult, opts: EvidenceOpts = {}): Evidence {
  if (r.alias_hit) return 'alias_hit';
  if (r.title_match_boost && r.title_match_boost > 1.0) return 'exact_title_match';
  const floor = typeof opts.cosineFloor === 'number' ? opts.cosineFloor : DEFAULT_HIGH_COSINE_FLOOR;
  if (typeof r.cosine === 'number' && Number.isFinite(r.cosine) && r.cosine >= floor) {
    return 'high_vector_match';
  }
  // #3783 — keyword_exact requires ACTUAL lexical-arm membership
  // (keyword_hit stamped pre-fusion by markKeywordHits, OR-propagated
  // through RRF). Pre-fix, any base_score >= SOLID_MATCH_FLOOR was labeled
  // keyword_exact with zero keyword verification, so a pure-vector row with
  // a solid blended score lied to the agent about WHY it matched. Rows
  // without the flag (incl. legacy cached rows) honestly degrade to
  // weak_semantic — create_safety 'unknown', the safe look-closer direction.
  // gbrain-evals A4-2: an OR-relaxed lexical row (keyword_relaxed, the
  // zero-strict-recall fallback) matched some query terms, not the query, so
  // it is not lexically verified.
  const base = typeof r.base_score === 'number' ? r.base_score : r.score;
  // GBRA-449: keyword mode waives the floor for a row that matched the caller's own statement, not an engine-added
  // name (matched_alias: the row matched only one of the entity's other names the engine ORed into the query).
  const callersOwnMatch = opts.keywordMode === true && !r.matched_alias;
  if (r.keyword_hit === true && r.keyword_relaxed !== true && (callersOwnMatch || (Number.isFinite(base) && base >= SOLID_MATCH_FLOOR))) {
    return 'keyword_exact';
  }
  return opts.vectorRan === false ? 'weak_keyword' : 'weak_semantic';
}

/**
 * #3783 — stamp lexical-arm membership on rows a keyword/title FTS query
 * surfaced. Called on the raw arm output BEFORE fusion (hybrid pipeline) or
 * before stampEvidence (direct keyword-only consumers: MCP keyword-only
 * opt-out, no-embedding fallbacks, entity near-miss suggestions). Mutates in
 * place, idempotent. RRF fusion OR-propagates the flag so a row that also
 * appeared in a vector list keeps it regardless of merge order.
 */
export function markKeywordHits(results: SearchResult[]): void {
  for (const r of results) r.keyword_hit = true;
}

export function createSafetyFor(evidence: Evidence): CreateSafety {
  switch (evidence) {
    case 'alias_hit':
    case 'exact_title_match':
    case 'high_vector_match':
      return 'exists';
    case 'keyword_exact':
      return 'probable';
    case 'weak_keyword':
    case 'weak_semantic':
      return 'unknown';
  }
}

/**
 * GST-6435 (GBEV-267): on keyword-only searches, curb low-score (< 0.15)
 * `weak_keyword` noise floods without dropping strict relevant keyword hits or
 * explicit `match: "keyword"` enumerations:
 *   1. Cap low-score OR-relaxed (`keyword_relaxed` and not `keyword_fill`)
 *      `weak_keyword` tail rows at WEAK_KEYWORD_RELAXED_MAX_ROWS (5) on page 1.
 *   2. Compact-cap `chunk_text` on remaining low-score `weak_keyword` rows to
 *      WEAK_KEYWORD_SNIPPET_CHARS (300) unless the caller explicitly asked for
 *      `snippet_chars`, `return_unit`, or `match: "keyword"`.
 */
/**
 * True when a row is a low-score OR-relaxed (`keyword_relaxed` and not
 * `keyword_fill`) un-aliased `weak_keyword` noise candidate. Strict keyword
 * hits stay untouched so exact-token matches never get truncated or dropped.
 */
export function isWeakKeywordLowScore(r: SearchResult, rawScore = r.score): boolean {
  return (
    r.evidence === 'weak_keyword' &&
    r.keyword_relaxed === true &&
    r.keyword_fill !== true &&
    !r.matched_alias &&
    Number.isFinite(rawScore) &&
    rawScore < WEAK_KEYWORD_LOW_SCORE_FLOOR
  );
}

/**
 * Drop page-1 low-score OR-relaxed `weak_keyword` tail rows past
 * `WEAK_KEYWORD_RELAXED_MAX_ROWS`, updating `delivery` counts (`blocks`,
 * `dropped`, `dropped_reasons`, `tokens_delivered`, `budget_used` including
 * title tokens) when provided. Call before response metadata / feedback
 * recording so dropped rows never enter feedback or stale delivery counters.
 */
export function dropWeakKeywordTailRows<T extends SearchResult>(
  results: T[],
  opts: {
    explicitKeywordMatch?: boolean;
    offset?: number;
    rawScores?: ReadonlyArray<number>;
    delivery?: DeliveryMeta;
    countTokens?: (text: string) => number;
  } = {},
): T[] {
  const pageOne = !opts.offset || opts.offset <= 0;
  if (opts.explicitKeywordMatch || !pageOne || !results.some(r => r.evidence === 'weak_keyword')) return results;
  let relaxedLowKept = 0;
  const filtered: T[] = [];
  for (let i = 0; i < results.length; i++) {
    const r = results[i]!;
    const rawScore = opts.rawScores && i < opts.rawScores.length ? opts.rawScores[i]! : r.score;
    if (isWeakKeywordLowScore(r, rawScore)) {
      if (relaxedLowKept >= WEAK_KEYWORD_RELAXED_MAX_ROWS) continue;
      relaxedLowKept++;
    }
    filtered.push(r);
  }
  if (filtered.length !== results.length && opts.delivery) {
    const lost = results.length - filtered.length;
    const count = opts.countTokens ?? ((t: string) => Math.ceil(t.length / 4));
    opts.delivery.blocks = filtered.length;
    opts.delivery.dropped += lost;
    opts.delivery.dropped_reasons = {
      ...opts.delivery.dropped_reasons,
      weak_keyword_tail: (opts.delivery.dropped_reasons.weak_keyword_tail ?? 0) + lost,
    };
    opts.delivery.tokens_delivered = filtered.reduce((n, r) => n + (r.delivered?.tokens ?? count(r.chunk_text ?? '')), 0);
    opts.delivery.budget_used = opts.delivery.tokens_delivered + filtered.reduce((n, r) => n + count(r.title ?? ''), 0);
  }
  return filtered;
}

/**
 * Delivery-aware weak_keyword snippet cap: runs `capDelivered` only on rows
 * matching `shouldCap` (preserving `long_page` exemptions, clipping
 * `match_spans`, marking unmapped chunk IDs, and recounting `tokens_delivered`
 * and `budget_used`). Takes delivery helpers as callbacks so evidence.ts never
 * statically pulls evidence-delivery.ts (and tree-sitter.wasm) into the Node
 * OpenClaw assemble() or CLI cold-start module graph.
 */
export function capWeakKeywordDeliveredSnippets<T extends SearchResult & { delivered?: DeliveredEvidence }>(
  results: T[],
  cap: number,
  delivery: DeliveryMeta,
  shouldCap: (row: T, index: number) => boolean,
  deps: {
    capDelivered: (rows: T[], maxChars: number, meta: DeliveryMeta) => T[];
    countTokens: (text: string) => number;
  },
): T[] {
  const indices: number[] = [];
  const selected: T[] = [];
  for (let i = 0; i < results.length; i++) {
    const r = results[i]!;
    if (shouldCap(r, i) && r.delivered?.reason !== 'long_page' && typeof r.chunk_text === 'string' && r.chunk_text.length > cap) {
      indices.push(i);
      selected.push(r);
    }
  }
  if (!selected.length) return results;
  const scratch: DeliveryMeta = { ...delivery, budget_tokens: Number.MAX_SAFE_INTEGER, fallbacks: [...delivery.fallbacks] };
  const capped = deps.capDelivered(selected, cap, scratch);
  const out = [...results];
  for (let k = 0; k < indices.length; k++) out[indices[k]!] = capped[k]!;
  delivery.fallbacks = scratch.fallbacks;
  delivery.tokens_delivered = out.reduce((n, r) => n + (r.delivered?.tokens ?? deps.countTokens(r.chunk_text ?? '')), 0);
  delivery.budget_used = delivery.tokens_delivered + out.reduce((n, r) => n + deps.countTokens(r.title ?? ''), 0);
  return out;
}

export function trimWeakKeywordNoise(
  results: SearchResult[],
  opts: {
    explicitKeywordMatch?: boolean;
    explicitSnippet?: boolean;
    explicitReturnUnit?: boolean;
    offset?: number;
    rawScores?: ReadonlyArray<number>;
    skipSnippetCap?: boolean;
    hasDateHeader?: boolean;
  } = {},
): SearchResult[] {
  if (opts.explicitKeywordMatch || !results.some(r => r.evidence === 'weak_keyword')) return results;
  const rawByRow = opts.rawScores ? new WeakMap(results.map((r, i) => [r, opts.rawScores![i] ?? r.score])) : null;
  const filtered = dropWeakKeywordTailRows(results, { explicitKeywordMatch: opts.explicitKeywordMatch, offset: opts.offset, rawScores: opts.rawScores });
  const keptScores = filtered.map(r => rawByRow?.get(r) ?? r.score);
  if (opts.explicitSnippet || opts.explicitReturnUnit || opts.skipSnippetCap) return filtered;
  let anyCapped = false;
  const out = filtered.map((r, i) => {
    if (
      !r.delivered &&
      isWeakKeywordLowScore(r, keptScores[i]) &&
      typeof r.chunk_text === 'string' &&
      r.chunk_text.length > WEAK_KEYWORD_SNIPPET_CHARS
    ) {
      const [capped] = applySnippetCap([r], WEAK_KEYWORD_SNIPPET_CHARS, opts.hasDateHeader === true);
      if (capped !== r) {
        anyCapped = true;
        return capped!;
      }
    }
    return r;
  });
  return anyCapped ? out : filtered;
}

/**
 * Stamp `evidence` + `create_safety` on every result in place. Called once at
 * the end of the hybrid pipeline (after the alias hop, before slice) so the
 * agent-facing result carries the contract. Idempotent. GBRA-449: create_safety
 * is derived from the label without `keywordMode`, so a keyword-mode row
 * relabelled keyword_exact under the score floor keeps the `unknown` it had.
 */
export function stampEvidence(results: SearchResult[], opts: EvidenceOpts = {}): void {
  for (const r of results) {
    const e = classifyEvidence(r, opts);
    r.evidence = e;
    r.create_safety = createSafetyFor(opts.keywordMode ? classifyEvidence(r, { ...opts, keywordMode: false }) : e);
  }
}
