/**
 * v0.32.3 search-lite mode bundles.
 *
 * Three named modes that bundle the search-lite knobs from PR #897 into a
 * single config key so users pick once at install time and stop thinking
 * about it. Each mode resolves to a complete knob set; per-call SearchOpts
 * and per-key config overrides still win — mode just supplies the default.
 *
 * The resolution chain matches the v0.31.12 model-tier pattern at
 * `src/core/model-config.ts:resolveModel`:
 *   per-call opts → per-key config → MODE_BUNDLES[cfg.search.mode] → MODE_BUNDLES.balanced
 *
 * `resolveSearchMode` is called at the top of bare `hybridSearch`, NOT just
 * inside the `hybridSearchCached` wrapper. Eval commands (`eval replay`,
 * `eval longmemeval`) call bare hybridSearch and must test the same
 * mode-affected behavior as production. See `[CDX-5+6]` in the plan.
 *
 * `knobsHash` produces the SHA-256 the query cache uses to prevent
 * cross-mode contamination. The PR #897 cache keyed only on
 * (source_id, query_text) — a tokenmax run with expansion+limit=50 would
 * populate a row that a subsequent conservative call reads back. Migration
 * v56 adds `knobs_hash` column; lookup filters by knobs_hash equality AND
 * embedding similarity. See `[CDX-4]` in the plan.
 */

import { normalizeChainSlots } from './relational-chain.ts';
import { STATUS_PRIORS_KEY } from './status-priors.ts';
import { createHash } from 'crypto';
import { CR_MODES, type CRMode } from '../types.ts';
import { getFtsLanguage } from '../fts-language.ts';
import { privateFactSources, privateReadableSources, currentCallerAccess } from './private-visibility.ts';
import { loadConfigSnapshot, type BulkConfigReader } from '../config-snapshot.ts';
import { pickDecideConfig } from '../ai/decide/config.ts';
import { getRecipe } from '../ai/recipes/index.ts';
import { engineRerankerModel } from '../ai/engine-gateway.ts';
// #3657 seam: the runtime/mode-bundle reranker default has ONE code home
// (ai/defaults.ts — a leaf module, no SDK loads). The three bundles below
// resolve through DEFAULT_RERANKER_MODEL (voyage:rerank-3-lite, gbrain-evals #148).
import { DEFAULT_RERANKER_MODEL } from '../ai/defaults.ts';
import { normalizeExpansionVariantBudget } from './fusion-lists.ts';
import { DEFAULT_SUBQUERY_FUSION, normalizeSubqueryFusion, type SubqueryFusionMode } from './subquery-rrf.ts';
import { DEFAULT_RELATIONAL_RERANK_PIN, normalizeRelationalRerankPin } from './relational-rerank-pin.ts';
import { normalizeKeywordArmConfidenceFloor } from './arm-confidence.ts';
import { normalizeDiversePoolDepth } from './diverse-pool.ts';
import {
  DEFAULT_METADATA_BOOST_GATE,
  normalizeMetadataBoostGate,
  type MetadataBoostGate,
} from './metadata-boost-gate.ts';
import {
  DEFAULT_RERANK_GATE,
  DEFAULT_RERANK_GATE_MIN_GAP,
  normalizeRerankGate,
  normalizeRerankGateMinGap,
  type RerankGateMode,
} from './crag.ts';
import { DEFAULT_HIGH_COSINE_FLOOR } from './evidence.ts';

/**
 * Look up the `reranker.default_timeout_ms` declared by the resolved
 * reranker model's recipe touchpoint. Returns undefined when:
 *   - modelStr is empty/null,
 *   - the provider id doesn't resolve to a registered recipe,
 *   - the recipe has no reranker touchpoint, or
 *   - the touchpoint doesn't declare a default_timeout_ms.
 *
 * Used by `resolveSearchMode()` to slot the recipe default between the
 * config-key override and the mode-bundle fallback for `reranker_timeout_ms`.
 * Local rerankers (CPU-only llama.cpp + 4B+ cross-encoder) need >5s for
 * first-call warmup; without this, the recipe field is dead because
 * hybridSearch always passes the bundle's 5000ms value to gateway.rerank().
 *
 * Crosses a layer boundary (mode → recipes) deliberately and bounded:
 * only the touchpoint timeout. Other touchpoint fields stay on the recipe.
 */
function lookupRerankerRecipeDefaultTimeout(modelStr: string | undefined): number | undefined {
  if (!modelStr) return undefined;
  const colon = modelStr.indexOf(':');
  const providerId = colon === -1 ? modelStr : modelStr.slice(0, colon);
  const recipe = getRecipe(providerId);
  return recipe?.touchpoints?.reranker?.default_timeout_ms;
}

export type SearchMode = 'conservative' | 'balanced' | 'tokenmax';

export const SEARCH_MODES: ReadonlyArray<SearchMode> = Object.freeze([
  'conservative',
  'balanced',
  'tokenmax',
]);

/**
 * A complete knob set for one mode. Every field is required so the bundle
 * is self-contained and per-key overrides are obvious diffs.
 */
export interface ModeBundle {
  /** Semantic query cache (PR #897). Free win; on for everyone. */
  cache_enabled: boolean;
  cache_similarity_threshold: number;
  cache_ttl_seconds: number;
  /** Zero-LLM intent classifier weight adjustments (PR #897). On for everyone. */
  intentWeighting: boolean;
  /**
   * Keyword-arm AND→OR zero-recall fallback (fix/title-retrieval-arm, D2).
   * websearch AND semantics at chunk grain mean one non-co-occurring token
   * zeroes keyword recall; the fallback retries once with OR-of-terms.
   * On corpora the FTS config can't stem (CJK/agglutinative text under
   * 'english') the OR retry can match a large fraction of the corpus, and
   * ts_rank has no IDF to demote common-token hits — the relaxed rows read
   * as noise in the RRF blend. This knob lets those corpora turn the
   * fallback off. Default on (the previous hardcoded behavior).
   */
  keywordOrFallback: boolean;
  /**
   * Per-call token budget cap (PR #897). undefined = no-op (tokenmax).
   * 4000 = tight (conservative, fits Haiku context loop).
   * 12000 = balanced (sweet-spot for Sonnet).
   */
  tokenBudget: number | undefined;
  /**
   * LLM multi-query expansion (one chat call per expanded search). The
   * `query` op's default when a call leaves `expand` unset; `search` and the
   * memory verbs never expand. Off in every bundle (gbrain-evals GBRA-94).
   * Override: per-call `expand` → `search.expansion` → bundle.
   */
  expansion: boolean;
  /**
   * Total RRF weight budget shared by every LLM-expansion variant list (and
   * any clause-decomposition list) at fusion time; the original query's list
   * always keeps weight 1. `null` = legacy: every list fuses at weight 1,
   * byte-identical to the pre-knob path. A number `b` in (0, 4] is split
   * equally across the VOTING variant lists: `weight_i = b / n_voting_arms`
   * where n_voting_arms counts the NON-EMPTY variant/clause lists (an empty
   * list casts no vote and does not dilute the budget — same formula as the
   * fusion-lists.ts header), so total expansion influence no longer scales
   * with the nondeterministic variant count. Range/parse contract lives in
   * ONE place: `normalizeExpansionVariantBudget` (fusion-lists.ts), used by
   * the config parser AND both per-call seams in hybrid.ts.
   * Arithmetic: two variants agreeing on a distractor at rank 0 tie
   * the original's rank-0 vote exactly at `b = 1.0`; legacy with two variants
   * is ≈ `b = 2.0`; `b = 0.5` subordinates them. Receipt (LongMemEval-S strict
   * recall_all@5, recorded expansions, reranker off, gbrain-evals 2026-10-04):
   * legacy-weight expansion 436/470 vs plain hybrid 434/470 (+6/−4, p = 0.75)
   * — no measured gain. No-op when `expansion` is off.
   * Override: per-call → `search.expansion_variant_budget` config → bundle.
   */
  expansion_variant_budget: number | null;
  /** Sub-query fusion strategy ('legacy_sum' default | 'max_rrf' opt-in). Override: per-call → search.subquery_fusion → bundle. */
  subquery_fusion: SubqueryFusionMode;
  /**
   * Default `limit` for the operation layer (`src/core/operations.ts:1087`).
   * Mode bundle becomes the default ONLY when the caller omits the field —
   * same chain semantics as model-tier resolution. See `[CDX-1+2+3]` in the
   * plan: the original "tokenmax preserves Garry's setup" framing is wrong;
   * tokenmax is an EXPANSION from the implicit historical default (limit 20).
   * (That flat-20 default no longer exists anywhere in `query`: #4360 fixed
   * the text/hybrid path's cache-hit slice, #4356 Problem 2 fixed the
   * image-similarity branch. `search_by_image`, a separate op with no mode
   * param, still hard-defaults to 20 — a different public contract.)
   */
  searchLimit: number;
  /**
   * v0.35.0.0+ — cross-encoder reranker. Off for conservative, on for
   * balanced/tokenmax. Model: `DEFAULT_RERANKER_MODEL` (voyage:rerank-3-lite),
   * overridable via `search.reranker.model`. Slots between dedup and token-budget
   * enforcement in hybrid.ts; fail-open on any RerankError (audit-logged).
   * Cost anchor: ~$0.0006/query at tokenmax topNIn=50 with rerank-3-lite
   * (gbrain-evals #148; rounding error vs Opus, meaningful vs Haiku).
   */
  reranker_enabled: boolean;

  reranker_model: string;
  /** Candidates to send upstream (default 30). The full result list always
   *  reaches the user — topNIn just caps API spend on the rerank call. */
  reranker_top_n_in: number;
  /**
   * Truncate the reranked output to this many. `null` = no truncate; the
   * caller's `limit` is what trims final output. Distinct from undefined
   * (which would fall through to mode bundle) — `null` is the explicit
   * "don't truncate" signal, see CDX2-F15+F16.
   */
  reranker_top_n_out: number | null;
  /** HTTP timeout in ms (default 5000). Threaded into gateway.rerank. */
  reranker_timeout_ms: number;

  /**
   * v0.35.6.0 — floor-ratio gate for metadata-axis boost stages (backlink,
   * salience, recency). `undefined` = no gate (default for all three modes;
   * preserves prior behavior bit-for-bit). When set to a number in [0, 1],
   * each gated stage skips results whose score is below
   * `floorRatio * topScore`, where topScore is computed ONCE at
   * runPostFusionStages entry from the post-cosine-rescore snapshot.
   *
   * Sensible operator override values for dense-embedder corpora: 0.85-0.95.
   * Default stays undefined until per-corpus ablation evidence supports a
   * mode-level default. See `TODOS.md` floor-ratio ablation entry.
   *
   * Scoped to the three metadata boost stages — exact-match boost
   * (intent-weights.applyExactMatchBoost) runs independently as a lexical
   * relevance signal and is NOT gated.
   */
  floor_ratio: number | undefined;

  /**
   * T2 (retrieval-maxpool incident) — title-phrase boost multiplier. When a
   * query is a contiguous token-run inside a page's title (or an exact full-
   * title match), multiply that result's score by this factor. <= 1.0 or
   * undefined disables. Floor-ratio-gated so a title hit can't bury a strong
   * semantic match. Correctness fix (cheap, in-memory) — ON in all bundles.
   * Override: per-call SearchOpts → `search.title_boost` config → bundle.
   */
  title_boost: number | undefined;

  /**
   * v0.46.15 — cosine floor for evidence's `high_vector_match` (see
   * evidence.ts DEFAULT_HIGH_COSINE_FLOOR). Config `search.evidence_cosine_floor`.
   * Labels results and decides the rerank gate's `high_vector_match` grade
   * (`reranker_gate`), so it is part of knobsHash (`ecf=`, v=31).
   */
  evidence_cosine_floor: number | undefined;
  /**
   * W3 — confidence-gated reranking (crag.ts `gradePreRerank`). `off` never
   * grades; `shadow` grades the deduped candidates before the cross-encoder,
   * stamps `meta.rerank_gate` and still reranks (results identical to `off`).
   * `off` in every bundle. Override: per-call HybridSearchOpts.rerankGate →
   * `search.reranker.gate` → bundle. knobsHash part `rrg=`.
   */
  reranker_gate: RerankGateMode;
  /**
   * W3 — δ: the cosine margin a `high_vector_match` rank-1 needs over the best
   * candidate from a different page before the gate calls it strong. [0, 1].
   * Override: `search.reranker.gate_min_gap` → bundle. knobsHash part `rrgg=`.
   */
  reranker_gate_min_gap: number;

  // v0.36 cross-modal wave knobs (D2 + D3 + D6 + D8 + D13 + LLM-intent).
  // All three mode bundles default these to the same values — cross-modal
  // is opt-in per-call (D6 weighting), opt-in per-brain (D8 unified flags),
  // and opt-in per-feature-flag (LLM intent). The mode bundle just gives
  // resolveSearchMode a default to return.

  /**
   * D6 'both'-mode RRF weight for text-vector results when merging
   * text + image searches in parallel. Defaults to 0.6 — biases toward
   * text recall because most queries with ambiguous modality are still
   * text-leaning. Pair with cross_modal_both_image_weight.
   */
  cross_modal_both_text_weight: number;
  /**
   * D6 'both'-mode RRF weight for image-vector results. Defaults to 0.4.
   * Sum with text weight does NOT need to be 1.0 — RRF is rank-based, so
   * weights normalize internally; the ratio is what matters.
   */
  cross_modal_both_image_weight: number;
  /**
   * D13 image-query text-refinement RRF weight for the TEXT branch of
   * searchByImage when the caller provides an optional `query` refinement.
   * Defaults to 0.4 (image-dominant since the caller chose image-first).
   */
  image_query_text_refinement_weight: number;
  /**
   * D13 image-query refinement RRF weight for the IMAGE branch. Defaults to 0.6.
   */
  image_query_image_refinement_weight: number;
  /**
   * D8 Phase 3 flag: route ALL queries through the multimodal query embed
   * + `embedding_multimodal` column. Default false. Operator opt-in after
   * `gbrain reindex --multimodal` populates the unified column.
   */
  unified_multimodal: boolean;
  /**
   * D8 Phase 3 strict mode: when true, the dual-column fallback path is
   * bypassed entirely. Used by operators who finished re-embedding and
   * want to commit to the unified space. Doctor surface errors when this
   * is on and coverage < 99%.
   */
  unified_multimodal_only: boolean;
  /**
   * Commit 4: opt-in LLM tie-break for ambiguous modality classification.
   * Default false. When true, queries where regex returns 'text' but the
   * ambiguity heuristic fires get a Haiku call to refine the classification.
   * Fires for <1% of queries when on; ~$0.0001 per escalation.
   */
  cross_modal_llm_intent: boolean;
  /**
   * v0.40.4 — gate for the graph-signals stage (4th post-fusion stage).
   * Default: off for conservative, on for balanced + tokenmax. When on,
   * applyGraphSignals fires inside runPostFusionStages with three sub-
   * signals (adjacency hub, cross-source hub, session diversification).
   *
   * Magnitudes (graph-signals.ts constants): 1.05 / 1.10 / 0.95.
   * Conservative-by-construction (D14=B); calibration wave T-todo-2
   * tunes them against real production data after 30 days.
   *
   * Override path: per-call SearchOpts → `search.graph_signals` config
   * key → mode bundle default.
   */
  graph_signals: boolean;

  /**
   * v0.40.3.0 — contextual retrieval tier per mode. Wraps chunks at embed
   * time so the embedder sees document-level orientation alongside the
   * chunk. Wrapper is built JUST IN TIME and never persisted as
   * `content_chunks.chunk_text` (D20-T1 — search snippets, FTS, reranker,
   * debug all read the canonical chunk_text).
   *
   * Per-mode defaults (D1+D2):
   *   conservative → 'none' (minimum surface)
   *   balanced     → 'title' (free at runtime — pure string concat)
   *   tokenmax     → 'per_chunk_synopsis' (Anthropic's published method)
   *
   * Override resolution chain (D5+D6+D15): page frontmatter > source row >
   * global mode bundle. Mount-frontmatter overrides honored only when
   * `sources.trust_frontmatter_overrides` is true (host id='default' is
   * always trusted). See `src/core/contextual-retrieval-resolver.ts`.
   */
  contextual_retrieval: CRMode;

  /**
   * v0.40.3.0 — soft kill switch (D18). When true, `hybridSearch` treats
   * all tiers as 'none' at query time AND `import-file.ts` skips wrapper
   * resolution entirely. Existing wrapped vectors in `content_chunks`
   * keep serving queries (cosine similarity is preserved between wrapped
   * documents and raw queries). Single config-key rollback if quality
   * regresses post-deploy.
   */
  contextual_retrieval_disabled: boolean;

  /**
   * autocut (score-discontinuity result-sizing). OFF in every bundle: conservative has no reranker (no cliff
   * signal); balanced/tokenmax turned it off on the ranker wave's rule R2 receipt (balanced note). When on AND a reranker scored ≥2
   * items, hybridSearch cuts the ranked set at the largest cross-encoder
   * rerank-score gap (instead of returning the full top-K). No-op without a
   * reranker. Override path: per-call SearchOpts.autocut → `search.autocut`
   * config → mode bundle. See src/core/search/autocut.ts.
   */
  autocut: boolean;
  /**
   * v0.42.3.0 — autocut sensitivity: the minimum normalized score gap (as a
   * fraction of the top score) that counts as a cliff. Default 0.20. Lower =
   * cuts more aggressively (tighter sets); higher = only cuts on dramatic
   * cliffs. Eval-derived starting point, calibrated by the PrecisionMemBench
   * run. Override: `search.autocut_jump` config → mode bundle.
   */
  autocut_jump: number;

  autocut_min_top: number;
  /**
   * Autocut floor: never trim the returned set below this many results when
   * candidates exist. Default 1 (the never-empty failsafe — the previous
   * hardcoded behavior, so nothing changes unless an operator opts in).
   * Raising it protects "deep but present" answers on score curves without a
   * dramatic cliff (a reranker whose scores decay smoothly makes the largest
   * gap a noisy cut signal) — useful when the consumer is an LLM that reads
   * the whole returned list, where "deep but visible" beats "trimmed away".
   * Override: `search.autocut_min_keep` config → mode bundle.
   */
  autocut_min_keep: number;
  /**
   * v0.43 — relational recall arm. When on, a relational query ("who invested
   * in widget-co", "what connects fund-a and fund-b") resolves its seed
   * entity and walks the typed-edge graph, injecting edge-derived candidates
   * as a fourth RRF arm. Pure no-op for non-relational queries. Default OFF
   * for conservative; ON for balanced/tokenmax. Override path: per-call
   * SearchOpts.relationalRetrieval → `search.relational_retrieval` config →
   * mode bundle. See src/core/search/relational-recall.ts.
   */
  relationalRetrieval: boolean;
  /** v0.43 — max hops for relational traversal. Default 2, hard-capped at 3. */
  relational_retrieval_depth: number;
  /**
   * Ranker wave (R1 receipt) — relational-arm rows bypass reranker DEMOTION.
   * After the cross-encoder reorders the pool, up to this many relational-arm
   * rows are re-pinned above the reranked text rows in their fused (RRF)
   * order (a permutation; one row per page; a row the reranker itself ranked
   * higher keeps that position). The cross-encoder scores chunk TEXT, and an
   * edge-derived answer's text need not mention the query's entity, so it
   * demotes exactly the rows the arm exists to surface: NamedThingBench
   * relational fixture, balanced default, hit@1 21/39 → 3/39 and hit@3
   * 27/39 → 5/39 with the reranker on (scripts/r1-namedthing-rerank-ab.ts).
   * `0` disables (pre-pin ranking); range [0, 10] via the ONE contract
   * `normalizeRelationalRerankPin` (relational-rerank-pin.ts). No-op for
   * non-relational queries, when the reranker did not reorder (off / fail-open),
   * and for image modality. Override: per-call SearchOpts.relationalRerankPin →
   * `search.relational_rerank_pin` config → bundle. Pinned rows survive
   * autocut (`relational_pinned` stamp) and are excluded from its cliff math.
   */
  relational_rerank_pin: number;
  /**
   * Multi-relation planner: questions that chain 2-3 typed relations ("who
   * founded the companies Alice invested in?") walk typed hop chains
   * (relational-plan.ts + relational-chain.ts). Also routes keyless `recall`
   * relational questions through the relational arm. Override: per-call
   * SearchOpts.relationalPlanner → `search.relational_planner` → bundle.
   */
  relational_planner: boolean;
  /**
   * Typed one-hop walks read edges stored from either page's side by the
   * relation's type signature (opt-in; `null` follows `relational_planner`). Override:
   * per-call SearchOpts.relationalOrientOneHop → `search.relational_orient_onehop`.
   */
  relational_orient_onehop: boolean | null;
  /**
   * Chain slots: when a multi-hop chain fired, up to this many chain rows
   * (answers, then their evidence pages) lead page 1. 0 = only the single
   * page-1 evidence slot. Override: per-call SearchOpts.relationalChainSlots →
   * `search.relational_chain_slots` (0..10).
   */
  relational_chain_slots: number;
  /**
   * Session-diverse candidate pool before the reranker (BEAM-1M S1). When N > 0:
   * every retrieval arm fetches at least N candidates (still capped at
   * MAX_SEARCH_LIMIT), the deduped pool keeps one row per session (pages
   * sharing a `sessionPrefix`, otherwise one page), and the reranker reads at
   * least N candidates, so one session's chunks cannot fill the window the
   * gold competes for. 0 = off (every bundle). Override:
   * `search.diverse_pool_depth` (0..100).
   */
  diverse_pool_depth: number;
  /**
   * Result-time collapse (search/collapse.ts, #4612 #7153 #7154): a same-slug
   * twin in another source, a redirect stub and copies of one document fold
   * into the best-ranked row, which lists them in `collapsed`. On in every
   * bundle. Override: `search.collapse` (boolean).
   */
  collapse: boolean;
  /**
   * Rank priors after the reranker (search/rank-priors.ts, #7155 #7162
   * #6058): organization over person when the query names no person, weak
   * OCR matches, dated over undated rows on 'when' questions. On in every
   * bundle. Override: `search.rank_priors` (boolean).
   */
  rank_priors: boolean;
  /** #7175: keyword phrase factor (sql-ranking.ts KEYWORD_PHRASE_FACTOR). Off in every bundle (opt-in). Override: `search.keyword_phrase` (boolean). */
  keyword_phrase: boolean;
  /** Qualified alias hop (alias-hop.ts): a 3-6 token sub-phrase of the query that is one readable page's alias leads. Off in every bundle (opt-in). Override: `search.qualified_aliases` (boolean). */
  qualified_aliases: boolean;
  /** Qualified title boost (intent-weights.ts): a person or company title mentioned inside the query. Off in every bundle (opt-in). Override: `search.title_qualified` (boolean). */
  title_qualified: boolean;
  /**
   * Ranker wave (Phase E2, Cat 13) — arm-confidence-weighted fusion of the
   * LEXICAL arms (arm-confidence.ts). When the keyword arm's scale-free
   * confidence `margin_ratio = top / (top + second)` over its returned rows
   * (1 for a single row, 0 when empty) is BELOW this floor, the keyword AND
   * title lists fuse at weight 0.5 (k×2 in the old k-only form) — but only
   * when a text vector arm voted and the query is not relational; never on
   * the keyword-only fallback paths. `null` = off (byte-identical fusion).
   * Receipt (Cat 13 conceptual recall, Voyage space voyage-4@1024, reranker
   * off, autocut off): hybrid nDCG@5 53.0 on the held-out concepts vs bare
   * vector 60.5 (P@1 48.1 vs 65.2); grep-only 52.2 — the keyword arm's noise
   * on paraphrase probes drags the fused result below the vector arm.
   * Every bundle lands at `null`; the Phase E2 receipt decides the flip, with
   * the floor calibrated as the median `margin_ratio` (read from
   * `HybridSearchMeta.keyword_arm_confidence` with the knob off) over
   * tuning-split probes whose keyword top hit is NOT gold. Range `(0, 1]`
   * via the ONE contract `normalizeKeywordArmConfidenceFloor`. Override:
   * per-call SearchOpts.keywordArmConfidenceFloor →
   * `search.keyword_arm_confidence_floor` config (`off` = null) → bundle.
   */
  keyword_arm_confidence_floor: number | null;
  /**
   * Ranker wave (Phase E3, Cat 13) — post-fusion METADATA boost gate
   * (metadata-boost-gate.ts). `always` = today's pipeline: backlink, salience,
   * recency (+ chronicle), graph-signal and alias-resolved boosts run on every
   * query. `lexical` = those stages run ONLY when a lexical arm voted in fusion
   * (a strict keyword row, a title-arm row or a relational row reached
   * composeFusionLists after the relaxed-row demotion); when the vector arm was
   * the only voter they are skipped and the vector order stands. Untouched
   * either way: supersede downrank, exact-match boost, title-phrase boost,
   * compiled-truth boost, cosine re-score, dedup, reranker, autocut.
   * Receipt (Cat 13 E1 localization, tuning split): gbrain's own vector arm
   * nDCG@5 60.3 vs live hybrid 50.6; 73/105 gap probes had BOTH lexical arms
   * empty while hub pages carried backlink / graph-adjacency / recency boosts
   * of 1.035–1.124x that the gold concept page never carried (0/96); the gate
   * fixes 73/105 with 0 collateral (tuning 57.3). Every bundle is `lexical`:
   * the pre-registered Phase E3 held-out receipt passed (gbrain 57.8 nDCG@5 vs
   * 53.0 before; NamedThingBench, BrainBench and the LongMemEval dev slice
   * byte-identical). `always` restores the pre-wave pipeline.
   * Parse contract in ONE place: `normalizeMetadataBoostGate`. Override: per-call
   * HybridSearchOpts.metadataBoostGate → `search.metadata_boost_gate` config → bundle. knobsHash part `mbg=`.
   */
  metadata_boost_gate: MetadataBoostGate;
  /** GST-6937/XMEMORY-283180: opt-in Arm 3 supersession promotion, veto-guarded echo collapse & keyless relaxed-title split (default false). Override: `search.supersession_promote` or `GBRAIN_SEARCH_SUPERSESSION_PROMOTE`. */
  supersession_promote: boolean;
}

/**
 * The three mode bundles. Frozen at import time so a typo can't redefine
 * "conservative" to mean different things on different installs — the
 * public eval table depends on these being canonical. Power-user
 * customization happens via per-key config overrides; if there's real
 * demand for a custom bundle, that's a v0.34 conversation.
 */
export const MODE_BUNDLES: Readonly<Record<SearchMode, Readonly<ModeBundle>>> = Object.freeze({
  conservative: Object.freeze({
    cache_enabled: true,
    cache_similarity_threshold: 0.92,
    cache_ttl_seconds: 3600,
    intentWeighting: true,
    keywordOrFallback: true,
    tokenBudget: 4000,
    expansion: false,
    expansion_variant_budget: null,
    subquery_fusion: DEFAULT_SUBQUERY_FUSION,
    searchLimit: 10,
    // v0.35.0.0+: reranker off — conservative is cost-sensitive; reranker
    // spend doesn't fit the tier's value prop.
    reranker_enabled: false,
    reranker_model: DEFAULT_RERANKER_MODEL,
    reranker_top_n_in: 30,
    reranker_top_n_out: null,
    reranker_timeout_ms: 5000,
    // v0.35.6.0 — undefined for all three bundles; the per-corpus ablation
    // (TODOS.md) gates any default flip.
    floor_ratio: undefined,
    // T2 — title-phrase boost ON by default (correctness fix, cheap + gated).
    title_boost: 1.25,
    evidence_cosine_floor: 0.8,
    reranker_gate: DEFAULT_RERANK_GATE,
    reranker_gate_min_gap: DEFAULT_RERANK_GATE_MIN_GAP,
    // v0.36 cross-modal defaults (same across all modes — opt-in)
    cross_modal_both_text_weight: 0.6,
    cross_modal_both_image_weight: 0.4,
    image_query_text_refinement_weight: 0.4,
    image_query_image_refinement_weight: 0.6,
    unified_multimodal: false,
    unified_multimodal_only: false,
    cross_modal_llm_intent: false,
    // v0.40.4 — graph signals OFF for conservative (cost-sensitive tier,
    // matches the "minimize per-query overhead" posture). Signal still
    // useful for power users via per-call SearchOpts.graph_signals = true.
    graph_signals: false,
    // v0.40.3.0 contextual retrieval — none for conservative (minimum surface).
    contextual_retrieval: 'none' as CRMode,
    contextual_retrieval_disabled: false,
    // v0.42.3.0 — autocut OFF: conservative has no reranker, so no trustworthy
    // cliff signal exists (autocut would no-op). Explicit for clarity.
    autocut: false,
    // v0.43 — relational recall OFF for conservative (cost-sensitive tier,
    // matches graph_signals posture). Power users opt in per-call.
    relationalRetrieval: false,
    relational_retrieval_depth: 2,
    // Ranker wave (R1) — relational rows re-pinned above reranked text rows (0 = off).
    relational_rerank_pin: DEFAULT_RELATIONAL_RERANK_PIN,
    // Multi-hop planner: relational retrieval is off in this tier, so the planner is too.
    relational_planner: false,
    relational_orient_onehop: false,
    relational_chain_slots: 10,
    diverse_pool_depth: 0,
    collapse: true,
    rank_priors: true,
    keyword_phrase: false,
    qualified_aliases: false,
    title_qualified: false,
    autocut_jump: 0.2,
    autocut_min_top: 0.35,
    autocut_min_keep: 1,
    // Ranker wave (Phase E2) — keyword-arm confidence floor OFF (null) until the Cat 13 receipt.
    keyword_arm_confidence_floor: null,
    // Phase E3 — metadata boost gate `lexical` (flipped on the Cat 13 held-out receipt); `always` restores the pre-wave pipeline.
    metadata_boost_gate: 'lexical',
    supersession_promote: false,
  }),
  balanced: Object.freeze({
    cache_enabled: true,
    cache_similarity_threshold: 0.92,
    cache_ttl_seconds: 3600,
    intentWeighting: true,
    keywordOrFallback: true,
    tokenBudget: 12000,
    expansion: false,
    expansion_variant_budget: null,
    subquery_fusion: DEFAULT_SUBQUERY_FUSION,
    searchLimit: 25,
    reranker_enabled: true,
    reranker_model: DEFAULT_RERANKER_MODEL,
    // v0.42.3.0 D4: topNIn = searchLimit (25) so the cross-encoder scores
    // every result the limit slice will return — no unscored tail for autocut
    // to wrongly drop (Codex #2). Was 30; tracking searchLimit is the
    // correctness precondition for autocut.
    reranker_top_n_in: 25,
    reranker_top_n_out: null,
    reranker_timeout_ms: 5000,
    // v0.35.6.0 — undefined for all three bundles; the per-corpus ablation
    // (TODOS.md) gates any default flip.
    floor_ratio: undefined,
    // T2 — title-phrase boost ON by default (correctness fix, cheap + gated).
    title_boost: 1.25,
    evidence_cosine_floor: 0.8,
    reranker_gate: DEFAULT_RERANK_GATE,
    reranker_gate_min_gap: DEFAULT_RERANK_GATE_MIN_GAP,
    // v0.36 cross-modal defaults (same across all modes — opt-in)
    cross_modal_both_text_weight: 0.6,
    cross_modal_both_image_weight: 0.4,
    image_query_text_refinement_weight: 0.4,
    image_query_image_refinement_weight: 0.6,
    unified_multimodal: false,
    unified_multimodal_only: false,
    cross_modal_llm_intent: false,
    // v0.40.4 — graph signals ON for balanced. Adjacency + cross-source
    // signals exploit the link graph the brain already has; session
    // diversification stops same-session weak chunks from competing
    // with strong hits for token budget. Conservative magnitudes
    // (1.05/1.10/0.95) with floor-gate inheritance keep regression risk
    // bounded. Opt out with `gbrain config set search.graph_signals false`.
    graph_signals: true,
    // v0.40.3.0 contextual retrieval — title-only for balanced (free at
    // runtime; pure string concat, no Haiku). Default mode for most users
    // per the cost-tier philosophy.
    contextual_retrieval: 'title' as CRMode,
    contextual_retrieval_disabled: false,
    // autocut OFF (ranker wave, rule R2): the post-rerank cliff dropped the second gold session on
    // multi-part questions (LME recall_all@5 449→379/470; no floor in {0.10..0.80} passed). `search.autocut true` re-enables.
    autocut: false,
    // v0.43 — relational recall ON (contingent on the no-regression gate;
    // ships default-false everywhere if the gate flags any regression).
    relationalRetrieval: true,
    relational_retrieval_depth: 2,
    // Ranker wave (R1) — relational rows re-pinned above reranked text rows (0 = off).
    relational_rerank_pin: DEFAULT_RELATIONAL_RERANK_PIN,
    // Multi-hop planner ON, one-hop orientation opt-in: docs/eval/decisions/p7-heldout-2026-10-05.
    relational_planner: true,
    relational_orient_onehop: false,
    relational_chain_slots: 10,
    diverse_pool_depth: 0,
    collapse: true,
    rank_priors: true,
    keyword_phrase: false,
    qualified_aliases: false,
    title_qualified: false,
    autocut_jump: 0.2,
    autocut_min_top: 0.35,
    autocut_min_keep: 1,
    // Ranker wave (Phase E2) — keyword-arm confidence floor OFF (null) until the Cat 13 receipt.
    keyword_arm_confidence_floor: null,
    // Phase E3 — metadata boost gate `lexical` (flipped on the Cat 13 held-out receipt); `always` restores the pre-wave pipeline.
    metadata_boost_gate: 'lexical',
    supersession_promote: false,
  }),
  tokenmax: Object.freeze({
    cache_enabled: true,
    cache_similarity_threshold: 0.92,
    cache_ttl_seconds: 3600,
    intentWeighting: true,
    keywordOrFallback: true,
    tokenBudget: undefined,
    expansion: false, // GBRA-94 (2026-10-14): strict recall@10 298 vs 299 with the reranker, `query` p50 2,022 -> 227 ms
    expansion_variant_budget: null,
    subquery_fusion: DEFAULT_SUBQUERY_FUSION,
    searchLimit: 50,
    // tokenmax is the high-cost-tolerant tier that already pays for
    // 50-result payloads. Reranker is the natural capstone:
    // better ordering of a large candidate set is where rerankers earn
    // their fee. ~$0.0006/query at this shape (rerank-3-lite); rounding error vs the
    // tier's $700/mo @ Opus pairing per CLAUDE.md cost matrix.
    reranker_enabled: true,
    reranker_model: DEFAULT_RERANKER_MODEL,
    // v0.42.3.0 D4: topNIn = searchLimit (50) so every returned result is
    // cross-encoder scored — closes the Codex #2 recall gap where autocut
    // would drop the deliberately-preserved un-reranked tail (results 31-50).
    // Was 30. Reranking 50 docs vs 30 is cheap vs the downstream LLM.
    reranker_top_n_in: 50,
    reranker_top_n_out: null,
    reranker_timeout_ms: 5000,
    // v0.35.6.0 — undefined for all three bundles; the per-corpus ablation
    // (TODOS.md) gates any default flip.
    floor_ratio: undefined,
    // T2 — title-phrase boost ON by default (correctness fix, cheap + gated).
    title_boost: 1.25,
    evidence_cosine_floor: 0.8,
    reranker_gate: DEFAULT_RERANK_GATE,
    reranker_gate_min_gap: DEFAULT_RERANK_GATE_MIN_GAP,
    // v0.36 cross-modal defaults (same across all modes — opt-in)
    cross_modal_both_text_weight: 0.6,
    cross_modal_both_image_weight: 0.4,
    image_query_text_refinement_weight: 0.4,
    image_query_image_refinement_weight: 0.6,
    unified_multimodal: false,
    unified_multimodal_only: false,
    cross_modal_llm_intent: false,
    // v0.40.4 — graph signals ON for tokenmax (power-user tier). Same
    // rationale as balanced. The score-distribution probe collects data
    // for T-todo-2 magnitude calibration wave.
    graph_signals: true,
    // v0.40.3.0 contextual retrieval — per-chunk Haiku synopsis for tokenmax
    // (Anthropic's published method). One-time backfill cost ~$5-50 for a
    // 10K-page brain; documented in the post-upgrade cost prompt.
    contextual_retrieval: 'per_chunk_synopsis' as CRMode,
    contextual_retrieval_disabled: false,
    // autocut OFF (ranker wave, rule R2 — see the balanced bundle's note).
    autocut: false,
    // v0.43 — relational recall ON for tokenmax (max-recall tier).
    relationalRetrieval: true,
    relational_retrieval_depth: 2,
    // Ranker wave (R1) — relational rows re-pinned above reranked text rows (0 = off).
    relational_rerank_pin: DEFAULT_RELATIONAL_RERANK_PIN,
    // Multi-hop planner ON, one-hop orientation opt-in: docs/eval/decisions/p7-heldout-2026-10-05.
    relational_planner: true,
    relational_orient_onehop: false,
    relational_chain_slots: 10,
    diverse_pool_depth: 0,
    collapse: true,
    rank_priors: true,
    keyword_phrase: false,
    qualified_aliases: false,
    title_qualified: false,
    autocut_jump: 0.2,
    autocut_min_top: 0.35,
    autocut_min_keep: 1,
    // Ranker wave (Phase E2) — keyword-arm confidence floor OFF (null) until the Cat 13 receipt.
    keyword_arm_confidence_floor: null,
    // Phase E3 — metadata boost gate `lexical` (flipped on the Cat 13 held-out receipt); `always` restores the pre-wave pipeline.
    metadata_boost_gate: 'lexical',
    supersession_promote: false,
  }),
});

export const DEFAULT_SEARCH_MODE: SearchMode = 'balanced';

export function isSearchMode(x: unknown): x is SearchMode {
  return typeof x === 'string' && (SEARCH_MODES as ReadonlyArray<string>).includes(x);
}

/**
 * Per-key config overrides. Read at search-time from the `config` table.
 * Every field is optional; an undefined field means "fall through to the
 * mode bundle default."
 */
export interface SearchKeyOverrides {
  cache_enabled?: boolean;
  cache_similarity_threshold?: number;
  cache_ttl_seconds?: number;
  intentWeighting?: boolean;
  keywordOrFallback?: boolean;
  tokenBudget?: number;
  expansion?: boolean;
  expansion_variant_budget?: number | null;
  subquery_fusion?: SubqueryFusionMode;
  searchLimit?: number;
  // v0.35.0.0+ reranker overrides
  reranker_enabled?: boolean;
  reranker_model?: string;
  reranker_top_n_in?: number;
  // CDX2-F16: null is the explicit "don't truncate" signal; undefined
  // means "fall through to mode bundle". Use number | null, not
  // number | undefined.
  reranker_top_n_out?: number | null;
  reranker_timeout_ms?: number;
  // v0.35.6.0 — floor-ratio gate override.
  floor_ratio?: number;
  // T2 — title-phrase boost override.
  title_boost?: number;
  // v0.46.15 — evidence cosine-floor override (knobsHash `ecf=` since v=31).
  evidence_cosine_floor?: number;
  // W3 — confidence-gated reranking overrides.
  reranker_gate?: RerankGateMode;
  reranker_gate_min_gap?: number;
  // v0.36 cross-modal overrides
  cross_modal_both_text_weight?: number;
  cross_modal_both_image_weight?: number;
  image_query_text_refinement_weight?: number;
  image_query_image_refinement_weight?: number;
  unified_multimodal?: boolean;
  unified_multimodal_only?: boolean;
  cross_modal_llm_intent?: boolean;
  // v0.40.4 — graph_signals override (boolean).
  graph_signals?: boolean;
  // v0.40.3.0 contextual retrieval. CRMode override + soft kill switch.
  contextual_retrieval?: CRMode;
  contextual_retrieval_disabled?: boolean;
  // v0.42.3.0 — autocut overrides.
  autocut?: boolean;
  // v0.43 — relational recall overrides.
  relationalRetrieval?: boolean;
  relational_retrieval_depth?: number;
  relational_rerank_pin?: number;
  relational_planner?: boolean;
  relational_orient_onehop?: boolean | null;
  relational_chain_slots?: number;
  diverse_pool_depth?: number;
  collapse?: boolean;
  rank_priors?: boolean;
  keyword_phrase?: boolean;
  qualified_aliases?: boolean;
  title_qualified?: boolean;
  // Ranker wave (Phase E2) — keyword-arm confidence floor override (null = off; (0, 1]).
  keyword_arm_confidence_floor?: number | null;
  // Ranker wave (Phase E3) — metadata boost gate override (`always` | `lexical`).
  metadata_boost_gate?: MetadataBoostGate;
  autocut_jump?: number;
  autocut_min_top?: number;
  autocut_min_keep?: number;
  supersession_promote?: boolean;
}

/**
 * Per-call opts that can override the bundle for this single search.
 * Same shape as ModeBundle but every field is optional. These are passed
 * through from `SearchOpts` / `HybridSearchOpts` so the existing per-call
 * surface continues to work — mode just provides the default that the
 * caller's explicit field overrides.
 */
export interface SearchPerCallOpts {
  cache_enabled?: boolean;
  cache_similarity_threshold?: number;
  cache_ttl_seconds?: number;
  intentWeighting?: boolean;
  keywordOrFallback?: boolean;
  tokenBudget?: number;
  expansion?: boolean;
  expansion_variant_budget?: number | null;
  subquery_fusion?: SubqueryFusionMode;
  searchLimit?: number;
  // v0.35.0.0+ reranker per-call overrides (same shape as SearchKeyOverrides).
  reranker_enabled?: boolean;
  reranker_model?: string;
  reranker_top_n_in?: number;
  reranker_top_n_out?: number | null;
  reranker_timeout_ms?: number;
  // v0.35.6.0 — floor-ratio per-call override.
  floor_ratio?: number;
  // T2 — title-phrase boost per-call override.
  title_boost?: number;
  // v0.46.15 — evidence cosine-floor per-call override.
  evidence_cosine_floor?: number;
  // W3 — confidence-gated reranking per-call override (RERANK_GATE_MODES).
  reranker_gate?: RerankGateMode;
  reranker_gate_min_gap?: number;
  // v0.36 cross-modal per-call overrides
  cross_modal_both_text_weight?: number;
  cross_modal_both_image_weight?: number;
  image_query_text_refinement_weight?: number;
  image_query_image_refinement_weight?: number;
  unified_multimodal?: boolean;
  unified_multimodal_only?: boolean;
  cross_modal_llm_intent?: boolean;
  // v0.40.4 — graph_signals per-call override (boolean).
  graph_signals?: boolean;
  // v0.40.3.0 contextual retrieval per-call overrides.
  contextual_retrieval?: CRMode;
  contextual_retrieval_disabled?: boolean;
  // v0.42.3.0 — autocut per-call overrides. NOTE: the boolean per-call
  // autocut toggle from SearchOpts is handled at the hybrid.ts boundary
  // (it's an AutocutInput, not a plain bool here); autocut_jump is the
  // numeric per-call knob threaded through the bundle.
  autocut?: boolean;
  autocut_jump?: number;
  autocut_min_top?: number;
  autocut_min_keep?: number;
  // v0.43 — relational recall per-call overrides.
  relationalRetrieval?: boolean;
  relational_retrieval_depth?: number;
  // Ranker wave — relational rerank pin per-call override (0 = off; [0, 10]).
  relational_rerank_pin?: number;
  relational_planner?: boolean;
  relational_orient_onehop?: boolean | null;
  relational_chain_slots?: number;
  diverse_pool_depth?: number;
  collapse?: boolean;
  rank_priors?: boolean;
  keyword_phrase?: boolean;
  qualified_aliases?: boolean;
  title_qualified?: boolean;
  // Ranker wave (Phase E2) — keyword-arm confidence floor per-call override (null = off; (0, 1]).
  keyword_arm_confidence_floor?: number | null;
  // Ranker wave (Phase E3) — metadata boost gate per-call override (`always` | `lexical`).
  metadata_boost_gate?: MetadataBoostGate;
  /** GST-6937 rollback kill switch per-call override. */
  supersession_promote?: boolean;
}

/**
 * Resolve the active search knob set for one search call.
 *
 * Resolution chain (matches v0.31.12 model-tier semantics):
 *   1. perCallOpts.<key> if defined → wins
 *   2. config.search.<key> if defined → wins
 *   3. MODE_BUNDLES[config.search.mode].<key> → mode default
 *   4. MODE_BUNDLES.balanced.<key> → safety fallback when config.search.mode is invalid/unset
 *
 * Pure function: no DB calls, no env reads. Caller pre-loads the relevant
 * config rows (one SELECT for the whole batch of keys, not one per key).
 */
export interface ResolveSearchModeInput {
  /** Resolved value of `config.search.mode`. Undefined → fallback to balanced. */
  mode?: string;
  /** Resolved per-key overrides from config table. */
  overrides?: SearchKeyOverrides;
  /** Per-call opts (SearchOpts / HybridSearchOpts). */
  perCall?: SearchPerCallOpts;
  /** Raw `search.source_boosts` (read in the same snapshot; see source-boost.ts). */
  sourceBoosts?: string;
  /** Raw `search.status_priors` (read in the same snapshot; see status-priors.ts). */
  statusPriors?: string;
  /** Raw `search.alias_token_hop` (read in the same snapshot; #5428, opt-in). */
  aliasTokenHop?: string;
  /** decide.* keys from the same snapshot; absent when none are set (System One all-off fast path). */
  decide?: Record<string, string>;
}

export interface ResolvedSearchKnobs extends ModeBundle {
  /** Which mode bundle supplied the defaults (after fallback). */
  resolved_mode: SearchMode;
  /** True if the caller's `mode` input was a recognized SearchMode. */
  mode_valid: boolean;
}

export function resolveSearchMode(input: ResolveSearchModeInput): ResolvedSearchKnobs {
  const requested = typeof input.mode === 'string' ? input.mode.trim().toLowerCase() : '';
  const valid = isSearchMode(requested);
  const resolved_mode: SearchMode = valid ? (requested as SearchMode) : DEFAULT_SEARCH_MODE;
  const bundle = MODE_BUNDLES[resolved_mode];

  const ov = input.overrides ?? {};
  const pc = input.perCall ?? {};

  const pick = <K extends keyof ModeBundle>(key: K): ModeBundle[K] => {
    if (pc[key] !== undefined) return pc[key] as ModeBundle[K];
    if (ov[key] !== undefined) return ov[key] as ModeBundle[K];
    return bundle[key];
  };

  const resolvedRerankerModel = pc.reranker_model ?? ov.reranker_model ?? engineRerankerModel() ?? bundle.reranker_model;
  const pickRerankerTimeoutMs = (): number => {
    if (pc.reranker_timeout_ms !== undefined) return pc.reranker_timeout_ms;
    if (ov.reranker_timeout_ms !== undefined) return ov.reranker_timeout_ms;
    const recipeDefault = lookupRerankerRecipeDefaultTimeout(resolvedRerankerModel);
    if (recipeDefault !== undefined) return recipeDefault;
    return bundle.reranker_timeout_ms;
  };

  return {
    cache_enabled: pick('cache_enabled'),
    cache_similarity_threshold: pick('cache_similarity_threshold'),
    cache_ttl_seconds: pick('cache_ttl_seconds'),
    intentWeighting: pick('intentWeighting'),
    keywordOrFallback: pick('keywordOrFallback'),
    tokenBudget: pick('tokenBudget'),
    expansion: pick('expansion'),
    expansion_variant_budget: pick('expansion_variant_budget'),
    subquery_fusion: pick('subquery_fusion'),
    searchLimit: pick('searchLimit'),
    reranker_enabled: pick('reranker_enabled'),
    reranker_model: resolvedRerankerModel,
    reranker_top_n_in: pick('reranker_top_n_in'),
    reranker_top_n_out: pick('reranker_top_n_out'),
    reranker_timeout_ms: pickRerankerTimeoutMs(),
    // v0.35.6.0 — floor-ratio resolved via the same pick chain.
    floor_ratio: pick('floor_ratio'),
    title_boost: pick('title_boost'),
    evidence_cosine_floor: pick('evidence_cosine_floor'),
    reranker_gate: pick('reranker_gate'),
    reranker_gate_min_gap: pick('reranker_gate_min_gap'),
    // v0.36 cross-modal knobs
    cross_modal_both_text_weight: pick('cross_modal_both_text_weight'),
    cross_modal_both_image_weight: pick('cross_modal_both_image_weight'),
    image_query_text_refinement_weight: pick('image_query_text_refinement_weight'),
    image_query_image_refinement_weight: pick('image_query_image_refinement_weight'),
    unified_multimodal: pick('unified_multimodal'),
    unified_multimodal_only: pick('unified_multimodal_only'),
    cross_modal_llm_intent: pick('cross_modal_llm_intent'),
    // v0.40.4
    graph_signals: pick('graph_signals'),
    // v0.40.3.0 contextual retrieval — resolved via the same pick chain.
    contextual_retrieval: pick('contextual_retrieval'),
    contextual_retrieval_disabled: pick('contextual_retrieval_disabled'),
    // v0.42.3.0 — autocut resolved via the same pick chain.
    autocut: pick('autocut'),
    autocut_jump: pick('autocut_jump'),
    autocut_min_top: pick('autocut_min_top'),
    autocut_min_keep: pick('autocut_min_keep'),
    // v0.43 — relational recall resolved via the same pick chain.
    relationalRetrieval: pick('relationalRetrieval'),
    relational_retrieval_depth: pick('relational_retrieval_depth'),
    relational_rerank_pin: pick('relational_rerank_pin'),
    relational_planner: pick('relational_planner'),
    relational_orient_onehop: pick('relational_orient_onehop'),
    relational_chain_slots: pick('relational_chain_slots'),
    diverse_pool_depth: pick('diverse_pool_depth'),
    collapse: pick('collapse'),
    rank_priors: pick('rank_priors'),
    keyword_phrase: pick('keyword_phrase'),
    qualified_aliases: pick('qualified_aliases'),
    title_qualified: pick('title_qualified'),
    keyword_arm_confidence_floor: pick('keyword_arm_confidence_floor'),
    metadata_boost_gate: pick('metadata_boost_gate'),
    supersession_promote: pc.supersession_promote ?? readSupersessionPromoteEnv() ?? ov.supersession_promote ?? bundle.supersession_promote,
    resolved_mode,
    mode_valid: valid,
  };
}

/**
 * Per-knob source attribution for `gbrain search modes` dashboard.
 * Tells the user where each resolved value came from so override drift
 * is legible. Mirrors `gbrain models` (v0.31.12) attribution shape.
 */
export type KnobSource = 'per-call' | 'override' | 'mode' | 'fallback';

export interface ResolvedKnobAttribution {
  knob: keyof ModeBundle;
  value: ModeBundle[keyof ModeBundle];
  source: KnobSource;
  // For 'override' source, the config key path; for 'mode' source, the mode name.
  source_detail: string;
}

export function attributeKnob<K extends keyof ModeBundle>(
  knob: K,
  input: ResolveSearchModeInput,
  resolved: ResolvedSearchKnobs,
): ResolvedKnobAttribution {
  const pc = input.perCall ?? {};
  const ov = input.overrides ?? {};
  if (pc[knob] !== undefined) {
    return { knob, value: resolved[knob], source: 'per-call', source_detail: 'SearchOpts' };
  }
  if (knob === 'supersession_promote' && readSupersessionPromoteEnv() !== undefined) return { knob, value: resolved[knob], source: 'override', source_detail: 'env: GBRAIN_SEARCH_SUPERSESSION_PROMOTE' };
  if (ov[knob] !== undefined) {
    return { knob, value: resolved[knob], source: 'override', source_detail: `config: ${KNOB_CONFIG_KEY[knob]}` };
  }
  if (resolved.mode_valid) {
    return { knob, value: resolved[knob], source: 'mode', source_detail: `mode: ${resolved.resolved_mode}` };
  }
  return { knob, value: resolved[knob], source: 'fallback', source_detail: `mode: ${DEFAULT_SEARCH_MODE} (default — search.mode unset)` };
}

/**
 * Stable hash of the resolved knob set. Used as part of the query_cache
 * primary key so a tokenmax cache write can't be served to a conservative
 * lookup (cross-mode contamination, [CDX-4]).
 *
 * Knob order is FIXED so the hash is deterministic across releases. NEVER
 * reorder or add a knob without bumping a constant — a hash collision would
 * mean stale cache rows silently reading the wrong shape.
 */
export const KNOBS_HASH_VERSION = 35;

/**
 * v0.36 (D8 / CDX-2) — second-arg context for the cache key. The
 * embedding column + provider live OUTSIDE ResolvedSearchKnobs because
 * they're orthogonal to search mode (mode bundles don't pick columns).
 * Passing them as a second argument keeps ModeBundle pure and lets the
 * hash invalidate correctly across column/provider switches.
 *
 * When undefined, the hash falls back to the legacy 'embedding' /
 * 'default' values so unrelated callers (eval-replay, telemetry) that
 * don't know the column produce a stable hash for the default case.
 */
export interface KnobsHashContext {
  /**
   * #5691: the brain's `embedding_query_prefix`. The query embedding the
   * cache keys on is computed from prefix + query, so a row written under one
   * prefix must never serve another. Empty/undefined adds no key part, so
   * rows written without a prefix keep their key.
   */
  queryPrefix?: string;
  /** Resolved column name, e.g. 'embedding', 'embedding_voyage'. */
  embeddingColumn?: string;
  /** Resolved provider:model, e.g. 'voyage:voyage-3-large'. */
  embeddingModel?: string;
  /**
   * v0.39 T21 + codex finding #5: cache + eval pack isolation. A cache
   * row written when pack `garry-pack@1.2` was active must NEVER be
   * served when pack `research-state@0.5` is active — they may resolve
   * different type closures for the same query. The hash folds in
   * pack name + version so cross-pack contamination is structurally
   * impossible. Undefined falls back to the literal 'none' for
   * backward compat with callers that don't yet thread pack identity.
   */
  schemaPack?: string;
  schemaPackVersion?: string;
  /**
   * v=12 (#2825): the RESOLVED effective hard-exclude prefix list — the same
   * value resolveHardExcludes() produces at query-build time (defaults ∪
   * GBRAIN_SEARCH_EXCLUDE ∪ per-call exclude_slug_prefixes, minus
   * include_slug_prefixes). Folded (sorted, so input order is irrelevant)
   * into the hash so a cache row written under one exclude policy can never
   * be served to a lookup under another. Undefined falls back to the literal
   * 'none' for legacy callers that don't thread excludes.
   */
  hardExcludes?: string[];
  /**
   * v=27 (2026-08 fix wave, E5b): the RESOLVED adaptive-return gate for this
   * call — params + the query's resolved intent class (classifier-
   * deterministic, computed pre-lookup by hybridSearchCached). Enabled folds
   * all five parts; disabled/absent hashes like legacy rows. See the ar=/ari=
   * comment in knobsHash for the cross-intent contamination rationale.
   */
  adaptiveReturn?: {
    enabled: boolean;
    entityMax: number;
    otherMax: number;
    minKeep: number;
    intent: string;
  };
  /**
   * v=16 (#3515): the EFFECTIVE detail level for this call — per-call
   * SearchOpts.detail, or the auto-detected level when the caller didn't
   * specify (hybridSearchCached threads `opts.detail ?? autoDetectDetail(query)`,
   * matching what bare hybridSearch resolves). detail gates dedup,
   * chunk-source filtering, and the compiled_truth boost, so a detail=low
   * write must never be served to a detail=medium lookup. Lives in ctx (not
   * ResolvedSearchKnobs) because it's per-call, not a mode knob — same path
   * as col=/prov=. Undefined falls back to 'medium' (the documented default).
   */
  detail?: 'low' | 'medium' | 'high';
  /**
   * v=23 (#4352 follow-up): the private-visibility posture for this call.
   * `excludePrivate=true` (the default for every remote MCP caller) filters
   * `visibility: private` pages out of every recall arm, so the result set
   * differs from a trusted private-included run. Lives in ctx (not
   * ResolvedSearchKnobs) because it's per-call trust posture, not a mode
   * knob — same path as detail/hardExcludes. Undefined hashes like `false`
   * (private included), matching enforcement's strict `=== true` semantics.
   */
  excludePrivate?: boolean;
  /**
   * v=24 (#4415, wave-g): the EFFECTIVE salience/recency boost modes for
   * this call — per-call SearchOpts, or the classifier's auto-suggestion
   * when the caller didn't specify (hybridSearchCached resolves them with
   * the same chain bare hybridSearch uses). Both reorder the post-fusion
   * result set, so a 'strong' write must never serve an 'off' lookup.
   * Undefined falls back to 'off' (the classifier's default for unmatched
   * queries) so legacy callers hash stably.
   */
  salience?: 'off' | 'on' | 'strong';
  recency?: 'off' | 'on' | 'strong';
  /**
   * v=24 (#4415, wave-g): fingerprint of the applied `search.intent_patterns`
   * config (query-intent.ts intentPatternFingerprint — 'none' when unset).
   * The patterns change classification (intent weights + auto salience/
   * recency/detail) and therefore results; folding the fingerprint makes a
   * config edit invalidate immediately instead of after the TTL. Threaded
   * through ctx (not read process-globally like fts=) because the applied
   * config is PER ENGINE (wave-g) — a process-global read would key one
   * brain's rows under another brain's patterns in a multi-engine process.
   */
  intentPatterns?: string;
  /** System One decide knobs (search/decide-stage.ts decideKnobsPart); absent when every slot is off. */
  decide?: string;
  /** Canonicalized `search.status_priors` key (search/status-priors.ts); absent when empty. */
  statusPriors?: string;
}

export function knobsHash(
  knobs: ResolvedSearchKnobs,
  ctx?: KnobsHashContext,
): string {
  // Fixed-order key list. Adding a knob here REQUIRES bumping
  // KNOBS_HASH_VERSION and is a breaking change for any persisted cache.
  const parts = [
    `v=${KNOBS_HASH_VERSION}`,
    `mode=${knobs.resolved_mode}`,
    `cache=${knobs.cache_enabled ? 1 : 0}`,
    `sim=${knobs.cache_similarity_threshold.toFixed(4)}`,
    `ttl=${knobs.cache_ttl_seconds}`,
    `iw=${knobs.intentWeighting ? 1 : 0}`,
    `tb=${knobs.tokenBudget ?? 'none'}`,
    `exp=${knobs.expansion ? 1 : 0}`,
    `lim=${knobs.searchLimit}`,
    // v=2 additions (append-only).
    `rr=${knobs.reranker_enabled ? 1 : 0}`,
    `rrm=${knobs.reranker_model}`,
    `rri=${knobs.reranker_top_n_in}`,
    `rro=${knobs.reranker_top_n_out ?? 'none'}`,
    `rrt=${knobs.reranker_timeout_ms}`,
    // v=3 additions (append-only). Both contributions landed under v=3:
    //
    //   floor_ratio (v0.35.6.0 / codex T1): a floor-on write must not be
    //     served to a floor-off lookup. 4-decimal precision so 0.85 and
    //     0.851 produce different hashes; undefined uses literal 'none'.
    //
    //   col + prov (v0.36 / D8 / CDX-2): cross-column + cross-provider
    //     cache contamination. A query against `embedding_voyage` must
    //     NEVER be served from a cache row that ran against `embedding`
    //     — they sit in different vector spaces. ctx is optional so
    //     unrelated callers fall back to the default-column hash.
    `fr=${knobs.floor_ratio === undefined ? 'none' : knobs.floor_ratio.toFixed(4)}`,
    // v=3 cross-modal additions (append-only).
    `cmbt=${knobs.cross_modal_both_text_weight.toFixed(2)}`,
    `cmbi=${knobs.cross_modal_both_image_weight.toFixed(2)}`,
    `iqt=${knobs.image_query_text_refinement_weight.toFixed(2)}`,
    `iqi=${knobs.image_query_image_refinement_weight.toFixed(2)}`,
    `um=${knobs.unified_multimodal ? 1 : 0}`,
    `umo=${knobs.unified_multimodal_only ? 1 : 0}`,
    `lli=${knobs.cross_modal_llm_intent ? 1 : 0}`,
    // v=3 column + provider additions (D8 / CDX-2): cross-column +
    // cross-provider cache isolation. A query against `embedding_voyage`
    // must never be served from a row that ran against `embedding`.
    `col=${ctx?.embeddingColumn ?? 'embedding'}`,
    `prov=${ctx?.embeddingModel ?? 'default'}`,
    // v=4 additions (append-only).
    //   graph_signals (v0.40.4): graph-on write must not be served to a
    //     graph-off lookup.
    //   schema-pack name + version (v0.39 T21 / codex #5): cross-pack
    //     contamination is structurally impossible — a query that
    //     resolved type `researcher` against pack A cannot be served
    //     from a row that resolved against pack B.
    `gs=${knobs.graph_signals ? 1 : 0}`,
    `pack=${ctx?.schemaPack ?? 'none'}`,
    `pver=${ctx?.schemaPackVersion ?? 'none'}`,
    // v=5 contextual retrieval additions (v0.40.3.0, per D8 sequencing
    // behind salem's pending v=4 graph signals). A query against a brain
    // on tokenmax (per-chunk synopsis) must NEVER be served from a cache
    // row written when the brain was on balanced (title-only) — different
    // embedding spaces. Soft kill switch participates too so flipping it
    // neutralizes prior cache rows.
    `cr=${knobs.contextual_retrieval}`,
    `crd=${knobs.contextual_retrieval_disabled ? 1 : 0}`,
    // v=7 addition (append-only) — T2 title-phrase boost (retrieval-maxpool).
    `tib=${knobs.title_boost === undefined ? 'none' : knobs.title_boost.toFixed(4)}`,
    // v=8 additions (v0.42.3.0, append-only): autocut. An autocut-on write
    // (trimmed result set) must not be served to an autocut-off lookup, and a
    // sensitivity change (jumpRatio) shifts where the cut lands. Conservative
    // (autocut off) hashes differently from balanced/tokenmax (autocut on),
    // which is correct — the result sets differ.
    `ac=${knobs.autocut ? 1 : 0}`,
    // `?? 0.2` mirrors the module's defensive read of other knobs (graph_signals
    // etc.) so a partial-knobs caller (tests passing a minimal literal) can't
    // crash the hash. Typed callers always carry the field.
    `acj=${(knobs.autocut_jump ?? 0.2).toFixed(2)}`,
    // v=18 addition (v0.46.15 #1863, append-only): weak-top floor. A floored
    // write (full cluster kept on a weak top) must not be served to an
    // unfloored lookup and vice versa — the kept set differs.
    `acm=${(knobs.autocut_min_top ?? 0.35).toFixed(2)}`,
    // v=10 additions (v0.43, append-only): relational recall arm. A
    // relational-on write (edge-seeded result set) must NOT be served to a
    // relational-off lookup — same contamination class as graph_signals. The
    // depth changes the candidate set too, so it folds in as well. ONE-TIME
    // cold-miss on upgrade as v=9 rows become unreachable; pinned by
    // test/model-pricing.test.ts-style drift guards and the mode tests.
    `rel=${knobs.relationalRetrieval ? 1 : 0}`,
    `reld=${knobs.relational_retrieval_depth ?? 2}`,
    // v=12 addition (#2825, append-only): resolved hard-exclude prefixes.
    // Before this, resolveHardExcludes() only ran at DB-query build time
    // (cache miss), so cached rows leaked GBRAIN_SEARCH_EXCLUDE'd slugs
    // across processes. Sorted copy so ['a/','b/'] and ['b/','a/'] hash
    // identically; undefined falls back to 'none' for legacy callers.
    `hx=${ctx?.hardExcludes ? [...ctx.hardExcludes].sort().join(',') : 'none'}`,
    // v=15 addition (append-only): the resolved FTS configuration name. Read
    // from getFtsLanguage() rather than threaded through KnobsHashContext on
    // purpose — the language is a process-global env read with no per-call
    // dimension, and the `prov=` bump note above records what threading costs:
    // a ctx field only isolates callers that pass it, so legacy callers keep
    // hashing the fallback literal on both sides of a switch. Reading it here
    // covers every knobsHash() caller, present and future. getFtsLanguage()
    // memoizes and validates against /^[a-z][a-z0-9_]*$/, so this stays a
    // cheap, bounded string.
    `fts=${getFtsLanguage()}`,
    // v=16 addition (#3515, append-only): effective detail level. detail
    // gates dedup, chunk-source filtering, and the compiled_truth boost, so
    // a low write (compiled-truth-only set) must never be served to a
    // medium/high lookup. Undefined falls back to 'medium' (the default).
    `det=${ctx?.detail ?? 'medium'}`,
    // v=19 addition (#3621, append-only): autocut minKeep floor. Changing the
    // floor changes how many rows survive the cut, so a write under one floor
    // must not serve a lookup under another — same contamination class as
    // ac=/acj=. Token is `ack=`, not the PR's original `acm=`: master's
    // weak-top floor (v=18) already owns `acm=`. `?? 1` mirrors the defensive
    // read of acj= above for partial-knobs callers.
    `ack=${Math.max(1, Math.floor(knobs.autocut_min_keep ?? 1))}`,
    // v=23 addition (#4352 follow-up, append-only): private-visibility
    // posture. A private-included (trusted) write must never serve a
    // private-excluding (remote-default) lookup and vice versa. Replaces
    // #4352's wholesale skipCache bypass, which disabled the semantic cache
    // for every remote MCP caller (excludePrivate=true is their default).
    // Strict `=== true` mirrors the enforcement predicate so undefined and
    // false (both private-included) hash identically.
    `xp=${ctx?.excludePrivate === true ? 1 : 0}`,
    // v=25 addition (#3617, append-only): keyword AND→OR fallback knob. A
    // fallback-on write (OR-relaxed rows blended in) must not be served
    // to a fallback-off lookup — the zero-strict-recall result sets are
    // disjoint (relaxed rows vs empty keyword arm). `?? true` mirrors the
    // module's defensive read of other knobs for partial-knobs callers.
    `kof=${(knobs.keywordOrFallback ?? true) ? 1 : 0}`,
    // v=26 additions (#4415, wave-g, append-only): effective salience/
    // recency boost modes + applied intent-pattern config fingerprint. A
    // salience/recency-boosted (reordered) write must never serve a lookup
    // under different modes, and a `search.intent_patterns` edit changes
    // classification → results, so it must change the key. 'off'/'none'
    // fallbacks keep legacy callers stable.
    `sal=${ctx?.salience ?? 'off'}`,
    `rec=${ctx?.recency ?? 'off'}`,
    `ipat=${ctx?.intentPatterns ?? 'none'}`,
    // v=27 ALSO covers a same-knobs behavioral change shipped in the same
    // release (#3617 follow-up): OR-relaxed keyword/title rows no longer
    // vote in RRF when the vector arm is non-empty, so a pre-fix cache row
    // (relaxed junk fused in) must not serve post-fix lookups — the version
    // bump invalidates them wholesale (one-bump-per-wave rule).
    // v=27 additions (2026-08 fix wave, E5b + outside-voice F11, append-only):
    // adaptive-return gate params + the query's resolved intent class. An
    // adaptive-on write (intent-capped result set) must never serve an
    // adaptive-off lookup or a different cap config — and because the
    // semantic cache admits SIMILAR queries, an entity-intent row (cap 2)
    // must never serve a concept-intent lookup (cap 6) either; folding the
    // resolved intent class closes that channel (same-query lookups are
    // classifier-deterministic; near-duplicate queries with a different
    // class simply miss). Residual, documented: a future classifier change
    // reclassifies queries and silently re-keys — acceptable, cache-only.
    // Gate-off calls hash identically to legacy rows ('0'/'none' fallbacks).
    `ar=${ctx?.adaptiveReturn?.enabled ? 1 : 0}`,
    `arem=${ctx?.adaptiveReturn?.enabled ? ctx.adaptiveReturn.entityMax : 'none'}`,
    `arom=${ctx?.adaptiveReturn?.enabled ? ctx.adaptiveReturn.otherMax : 'none'}`,
    `armk=${ctx?.adaptiveReturn?.enabled ? ctx.adaptiveReturn.minKeep : 'none'}`,
    `ari=${ctx?.adaptiveReturn?.enabled ? ctx.adaptiveReturn.intent : 'none'}`,
    // v=29 addition (ranker wave, append-only): expansion variant budget.
    // Weighted-RRF fusion of variant lists changes the fused order for
    // identical knobs, so a budget write must never serve a legacy lookup.
    // `== null` (not `=== null`) keeps a partial-knobs literal hashing as legacy.
    `evb=${knobs.expansion_variant_budget == null ? 'legacy' : knobs.expansion_variant_budget.toFixed(3)}`,
    // v=29 addition (ranker wave, append-only): relational rerank pin. The
    // pin permutes the post-rerank pool (relational rows to the top), so a
    // pin-3 write must never serve a pin-0 lookup. A partial-knobs literal
    // without the field hashes as the bundle default.
    `rrp=${knobs.relational_rerank_pin ?? DEFAULT_RELATIONAL_RERANK_PIN}`,
    // v=29 addition (ranker wave Phase E2, append-only): keyword-arm
    // confidence floor. A weak-arm down-weight reorders the fused page, so a
    // floor write must never serve a floor-off lookup. `== null` keeps a
    // partial-knobs literal (and the all-null bundles) hashing as `off`.
    `kacf=${knobs.keyword_arm_confidence_floor == null ? 'off' : knobs.keyword_arm_confidence_floor.toFixed(3)}`,
    // v=29 addition (ranker wave Phase E3, append-only): metadata boost gate.
    // `lexical` skips the metadata boosts on vector-only-voter queries and
    // re-orders the fused page, so a `lexical` write must never serve an
    // `always` lookup. A partial-knobs literal hashes as `always` — the deliberate pre-wave hash identity, NOT the bundle default (`lexical`).
    `mbg=${knobs.metadata_boost_gate ?? DEFAULT_METADATA_BOOST_GATE}`,
    // v=31 additions (W3 confidence-gated reranking, append-only): the gate,
    // its δ and the evidence cosine floor. The gate's grade rides the stored
    // meta, and δ and the floor decide that grade, so rows written under one
    // setting must not serve another. The floor was label-only before this
    // block and stayed out of the hash.
    // Partial-knobs literals hash as the bundle defaults.
    `rrg=${knobs.reranker_gate ?? DEFAULT_RERANK_GATE}`,
    `rrgg=${(knobs.reranker_gate_min_gap ?? DEFAULT_RERANK_GATE_MIN_GAP).toFixed(3)}`,
    `ecf=${(knobs.evidence_cosine_floor ?? DEFAULT_HIGH_COSINE_FLOOR).toFixed(3)}`,
    // System One (append-only, emitted only when a decide slot is not off, so
    // the all-off key is unchanged and needs no version bump).
    ...(ctx?.decide ? [`dec=${ctx.decide}`] : []),
    // Multi-hop planner (append-only, emitted only when on, so every
    // planner-off key is unchanged and needs no version bump).
    ...(knobs.relational_planner ? ['rp=1'] : []),
    ...(knobs.relational_orient_onehop ?? knobs.relational_planner ? ['ro=1'] : []),
    ...(knobs.relational_planner && knobs.relational_chain_slots ? [`rcs=${knobs.relational_chain_slots}`] : []),
    // Session-diverse pool (append-only, emitted only when on, so every off key is unchanged).
    ...(knobs.diverse_pool_depth ? [`dpd=${knobs.diverse_pool_depth}`] : []),
    // Collapse and rank priors (append-only, emitted only when turned off).
    ...(knobs.collapse === false ? ['col=0'] : []),
    ...(knobs.rank_priors === false ? ['rpr=0'] : []),
    ...(knobs.keyword_phrase === true ? ['kph=1'] : []),
    ...(knobs.qualified_aliases === true ? ['qa=1'] : []),
    ...(knobs.title_qualified === true ? ['tq=1'] : []),
    ...(knobs.subquery_fusion === 'max_rrf' ? ['sqf=max_rrf', `sqvw=${knobs.expansion_variant_budget == null ? '1.000' : knobs.expansion_variant_budget.toFixed(3)}`] : []),
    `sp=${knobs.supersession_promote === true ? 1 : 0}`,
  ];
  // #5691 (append-only, no version bump): only a non-empty query prefix adds
  // a part, so every row written without one keeps its key.
  if (ctx?.queryPrefix) parts.push(`qp=${createHash('sha256').update(ctx.queryPrefix).digest('hex').slice(0, 16)}`);
  if (ctx?.statusPriors) parts.push(`stp=${ctx.statusPriors}`);
  // GBRA-156 (append-only, no bump): a read granted private pages keys on its sorted private-readable
  // set (read here so every knobsHash() caller is covered); an empty set adds no part and keeps the key. GBRA-575: xpf= likewise, its private-fact sources.
  const privateReadable = ctx?.excludePrivate === true ? privateReadableSources() : [];
  for (const [key, ids] of [['xpr', privateReadable], ['xpf', privateFactSources()]] as const) if (ids.length) parts.push(`${key}=${[...ids].sort().join(',')}`);
  // GBRA-218 (append-only, no bump): a read under the read policy keys on its member identity (sorted at
  // record time) and on a privacy relaxation (operator or, GST-2059, owner); an unbound, unrelaxed read adds no part.
  if (ctx?.excludePrivate === true) {
    const access = currentCallerAccess();
    if (access.identity.length) parts.push(`xid=${createHash('sha256').update(access.identity.join(',')).digest('hex').slice(0, 16)}`);
    if (access.audienceIdentities.length) parts.push(`xau=${createHash('sha256').update(JSON.stringify(access.audienceIdentities)).digest('hex').slice(0, 16)}`);
    if (!access.hidePrivate) parts.push('xhp=0');
    if (access.lineage) parts.push(!access.owner ? 'xol=3' : access.ownerReadsRestricted ? 'xol=2' : 'xol=1');
    if (access.labelledOnly) parts.push('xlo=1');
    if (access.audienceKindMembers.length) parts.push(`xak=${createHash('sha256').update(access.audienceKindMembers.join(',')).digest('hex').slice(0, 16)}`);
  }
  const h = createHash('sha256');
  h.update(parts.join('|'));
  return h.digest('hex').slice(0, 16);
}

/**
 * Convenience: build SearchKeyOverrides from a flat config-table snapshot.
 * Used by hybridSearch's hot path so the search code pays one round-trip
 * to load all relevant config keys rather than one per knob.
 *
 * Returns sparse overrides — only keys actually present in the config
 * map appear. Falsy/missing keys fall through to the mode bundle default.
 */
export function loadOverridesFromConfig(
  configMap: Record<string, string | undefined>,
): SearchKeyOverrides {
  const out: SearchKeyOverrides = {};
  const get = (k: string): string | undefined => configMap[k];

  const ce = get('search.cache.enabled');
  if (ce !== undefined) {
    out.cache_enabled = ce === '1' || ce.toLowerCase() === 'true';
  }
  const st = get('search.cache.similarity_threshold');
  if (st !== undefined) {
    const n = parseFloat(st);
    if (Number.isFinite(n) && n > 0 && n <= 1) out.cache_similarity_threshold = n;
  }
  const tt = get('search.cache.ttl_seconds');
  if (tt !== undefined) {
    const n = parseInt(tt, 10);
    if (Number.isFinite(n) && n > 0) out.cache_ttl_seconds = n;
  }
  const iw = get('search.intentWeighting');
  if (iw !== undefined) {
    out.intentWeighting = iw === '1' || iw.toLowerCase() === 'true';
  }
  const kof = get('search.keywordOrFallback');
  if (kof !== undefined) {
    out.keywordOrFallback = kof === '1' || kof.toLowerCase() === 'true';
  }
  const tb = get('search.tokenBudget');
  if (tb !== undefined) {
    const n = parseInt(tb, 10);
    if (Number.isFinite(n) && n > 0) out.tokenBudget = n;
  }
  const ex = get('search.expansion');
  if (ex !== undefined) {
    out.expansion = ex === '1' || ex.toLowerCase() === 'true';
  }
  // `search.expansion_variant_budget`: the literal `legacy`/`null` pins the
  // pre-knob weighting (null); a number in (0, 4] is the shared variant
  // budget. Out-of-range/non-numeric falls through to the bundle (mirrors
  // autocut_jump). ONE range contract with the per-call seams in hybrid.ts:
  // normalizeExpansionVariantBudget (fusion-lists.ts).
  const evb = get('search.expansion_variant_budget');
  if (evb !== undefined) {
    const n = normalizeExpansionVariantBudget(evb);
    if (n !== undefined) out.expansion_variant_budget = n;
  }
  const sqf = normalizeSubqueryFusion(get('search.subquery_fusion'));
  if (sqf !== undefined) out.subquery_fusion = sqf;
  const sl = get('search.searchLimit');
  if (sl !== undefined) {
    const n = parseInt(sl, 10);
    if (Number.isFinite(n) && n > 0) out.searchLimit = n;
  }

  // v0.35.0.0+ reranker overrides
  const re = get('search.reranker.enabled');
  if (re !== undefined) {
    out.reranker_enabled = re === '1' || re.toLowerCase() === 'true';
  }
  const rm = get('search.reranker.model');
  if (rm !== undefined && rm.trim().length > 0) {
    out.reranker_model = rm.trim();
  }
  const ri = get('search.reranker.top_n_in');
  if (ri !== undefined) {
    const n = parseInt(ri, 10);
    if (Number.isFinite(n) && n > 0) out.reranker_top_n_in = n;
  }
  // CDX2-F15 null parsing: top_n_out distinguishes three input shapes:
  //   key absent → undefined → fall through to mode bundle
  //   'null' / 'none' / '' → explicit null (no truncate)
  //   positive integer → that number
  const ro = get('search.reranker.top_n_out');
  if (ro !== undefined) {
    const trimmed = ro.trim().toLowerCase();
    if (trimmed === '' || trimmed === 'null' || trimmed === 'none') {
      out.reranker_top_n_out = null;
    } else {
      const n = parseInt(trimmed, 10);
      if (Number.isFinite(n) && n > 0) out.reranker_top_n_out = n;
    }
  }
  const rt = get('search.reranker.timeout_ms');
  if (rt !== undefined) {
    const n = parseInt(rt, 10);
    if (Number.isFinite(n) && n > 0) out.reranker_timeout_ms = n;
  }

  // v0.35.6.0 — floor-ratio config key. Accepts a number in [0, 1]; values
  // outside that range silently fall through (no override applied). The
  // runtime computeFloorThreshold also guards against out-of-range so a
  // malformed value never gates anything — defense in depth.
  const fr = get('search.floor_ratio');
  if (fr !== undefined) {
    const n = parseFloat(fr);
    if (Number.isFinite(n) && n >= 0 && n <= 1) out.floor_ratio = n;
  }

  // T2 — title-phrase boost factor. >= 1.0 (1.0 disables). Bounded sanity cap
  // at 5.0 so a fat-fingered config can't make a title hit dominate everything.
  const tib = get('search.title_boost');
  if (tib !== undefined) {
    const n = parseFloat(tib);
    if (Number.isFinite(n) && n >= 1.0 && n <= 5.0) out.title_boost = n;
  }

  // v0.46.15 — evidence cosine floor. [0, 1] sanity-bounded. Part of
  // knobsHash since v=31: it also decides the rerank gate's grade.
  const ecf = get('search.evidence_cosine_floor');
  if (ecf !== undefined) {
    const n = parseFloat(ecf);
    if (Number.isFinite(n) && n >= 0 && n <= 1) out.evidence_cosine_floor = n;
  }

  // W3 — confidence-gated reranking. One parse contract each (crag.ts);
  // anything unrecognized falls through to the bundle.
  const rrg = normalizeRerankGate(get('search.reranker.gate'));
  if (rrg !== undefined) out.reranker_gate = rrg;
  const rrgg = normalizeRerankGateMinGap(get('search.reranker.gate_min_gap'));
  if (rrgg !== undefined) out.reranker_gate_min_gap = rrgg;

  // v0.36 cross-modal overrides (D3 registry)
  const cmbt = get('search.cross_modal.both_mode_text_weight');
  if (cmbt !== undefined) {
    const n = parseFloat(cmbt);
    if (Number.isFinite(n) && n >= 0) out.cross_modal_both_text_weight = n;
  }
  const cmbi = get('search.cross_modal.both_mode_image_weight');
  if (cmbi !== undefined) {
    const n = parseFloat(cmbi);
    if (Number.isFinite(n) && n >= 0) out.cross_modal_both_image_weight = n;
  }
  const iqt = get('search.image_query.text_refinement_weight');
  if (iqt !== undefined) {
    const n = parseFloat(iqt);
    if (Number.isFinite(n) && n >= 0) out.image_query_text_refinement_weight = n;
  }
  const iqi = get('search.image_query.image_refinement_weight');
  if (iqi !== undefined) {
    const n = parseFloat(iqi);
    if (Number.isFinite(n) && n >= 0) out.image_query_image_refinement_weight = n;
  }
  const um = get('search.unified_multimodal');
  if (um !== undefined) {
    out.unified_multimodal = um === '1' || um.toLowerCase() === 'true';
  }
  const umo = get('search.unified_multimodal_only');
  if (umo !== undefined) {
    out.unified_multimodal_only = umo === '1' || umo.toLowerCase() === 'true';
  }
  const lli = get('search.cross_modal.llm_intent');
  if (lli !== undefined) {
    out.cross_modal_llm_intent = lli === '1' || lli.toLowerCase() === 'true';
  }
  // v0.40.3.0 contextual retrieval. tier override + soft kill switch.
  const cr = get('search.contextual_retrieval');
  if (cr !== undefined && (CR_MODES as readonly string[]).includes(cr.trim().toLowerCase())) {
    out.contextual_retrieval = cr.trim().toLowerCase() as CRMode;
  }
  const crd = get('search.contextual_retrieval_disabled');
  if (crd !== undefined) {
    out.contextual_retrieval_disabled = crd === '1' || crd.toLowerCase() === 'true';
  }

  // v0.40.4 — graph_signals
  const gs = get('search.graph_signals');
  if (gs !== undefined) {
    out.graph_signals = gs === '1' || gs.toLowerCase() === 'true';
  }

  // v0.42.3.0 — autocut. `search.autocut` is the master toggle (the ceiling
  // override agents use to force the full top-K); `search.autocut_jump` tunes
  // sensitivity (clamped to (0, 1] — out-of-range falls through to the bundle).
  const ac = get('search.autocut');
  if (ac !== undefined) {
    out.autocut = ac === '1' || ac.toLowerCase() === 'true';
  }
  const acj = get('search.autocut_jump');
  if (acj !== undefined) {
    const n = parseFloat(acj);
    if (Number.isFinite(n) && n > 0 && n <= 1) out.autocut_jump = n;
  }
  // v0.46.15 (#1863) — weak-top floor. [0, 1]; 0 disables the floor.
  const acm = get('search.autocut_min_top');
  if (acm !== undefined) {
    const n = parseFloat(acm);
    if (Number.isFinite(n) && n >= 0 && n <= 1) out.autocut_min_top = n;
  }

  // `search.autocut_min_keep` floors the cut (integer ≥ 1; 1 = the previous
  // hardcoded failsafe). Out-of-range/non-numeric falls through to the bundle
  // — mirrors autocutFromConfig's validation in autocut.ts.
  const ack = get('search.autocut_min_keep');
  if (ack !== undefined) {
    const n = parseInt(ack, 10);
    if (Number.isFinite(n) && n >= 1) out.autocut_min_keep = n;
  }

  // v0.43 — relational recall arm.
  const rel = get('search.relational_retrieval');
  if (rel !== undefined) {
    out.relationalRetrieval = rel === '1' || rel.toLowerCase() === 'true';
  }
  const reld = get('search.relational_retrieval_depth');
  if (reld !== undefined) {
    const n = parseInt(reld, 10);
    if (Number.isFinite(n) && n >= 1 && n <= 3) out.relational_retrieval_depth = n;
  }
  // Ranker wave — relational rerank pin: `off`/`0` disables, a non-negative
  // integer <= 10 is the pinned-row cap; anything else falls through to the
  // bundle. ONE range contract with the per-call seams in hybrid.ts:
  // normalizeRelationalRerankPin (relational-rerank-pin.ts).
  const rrp = get('search.relational_rerank_pin');
  if (rrp !== undefined) {
    const n = normalizeRelationalRerankPin(rrp);
    if (n !== undefined) out.relational_rerank_pin = n;
  }
  // Multi-hop planner + one-hop orientation (booleans; anything else falls through).
  const rp = parseBoolKnob(get('search.relational_planner'));
  if (rp !== undefined) out.relational_planner = rp;
  const roh = parseBoolKnob(get('search.relational_orient_onehop'));
  if (roh !== undefined) out.relational_orient_onehop = roh;
  const rcs = normalizeChainSlots(get('search.relational_chain_slots'));
  if (rcs !== undefined) out.relational_chain_slots = rcs;
  const dpd = normalizeDiversePoolDepth(get('search.diverse_pool_depth'));
  if (dpd !== undefined) out.diverse_pool_depth = dpd;
  const col = parseBoolKnob(get('search.collapse'));
  if (col !== undefined) out.collapse = col;
  const rpr = parseBoolKnob(get('search.rank_priors'));
  if (rpr !== undefined) out.rank_priors = rpr;
  const kph = parseBoolKnob(get('search.keyword_phrase'));
  if (kph !== undefined) out.keyword_phrase = kph;
  const qa = parseBoolKnob(get('search.qualified_aliases'));
  if (qa !== undefined) out.qualified_aliases = qa;
  const tq = parseBoolKnob(get('search.title_qualified'));
  if (tq !== undefined) out.title_qualified = tq;
  // Ranker wave (Phase E2) — keyword-arm confidence floor: the literal
  // `off`/`null` pins the knob off (null); a number in (0, 1] is the floor;
  // anything else falls through to the bundle. ONE range contract with the
  // per-call seams in hybrid.ts: normalizeKeywordArmConfidenceFloor
  // (arm-confidence.ts).
  const kacf = get('search.keyword_arm_confidence_floor');
  if (kacf !== undefined) {
    const n = normalizeKeywordArmConfidenceFloor(kacf);
    if (n !== undefined) out.keyword_arm_confidence_floor = n;
  }
  // Ranker wave (Phase E3) — metadata boost gate: the literals `always` /
  // `lexical` (any case); anything else falls through to the bundle. ONE
  // parse contract with the per-call seams in hybrid.ts:
  // normalizeMetadataBoostGate (metadata-boost-gate.ts).
  const mbg = get('search.metadata_boost_gate');
  if (mbg !== undefined) {
    const g = normalizeMetadataBoostGate(mbg);
    if (g !== undefined) out.metadata_boost_gate = g;
  }
  const sp = parseBoolKnob(get('search.supersession_promote'));
  if (sp !== undefined) out.supersession_promote = sp;

  return out;
}

/**
 * knob → the config key `loadOverridesFromConfig` reads it from (#4605). The
 * Record type forces a row per ModeBundle knob. `attributeKnob` prints these
 * (the dashboard's copy-pasteable `config set` target — knob name and key
 * spelling differ for 14 of them); SEARCH_MODE_CONFIG_KEYS derives from it;
 * KNOWN_CONFIG_KEYS (config.ts, kept import-light) mirrors it by hand, pinned
 * equal by test/config-search-registry.test.ts.
 */
export const KNOB_CONFIG_KEY: Readonly<Record<keyof ModeBundle, string>> = Object.freeze({
  cache_enabled: 'search.cache.enabled',
  cache_similarity_threshold: 'search.cache.similarity_threshold',
  cache_ttl_seconds: 'search.cache.ttl_seconds',
  intentWeighting: 'search.intentWeighting',
  keywordOrFallback: 'search.keywordOrFallback',
  tokenBudget: 'search.tokenBudget',
  expansion: 'search.expansion',
  expansion_variant_budget: 'search.expansion_variant_budget',
  subquery_fusion: 'search.subquery_fusion',
  searchLimit: 'search.searchLimit',
  reranker_enabled: 'search.reranker.enabled',
  reranker_model: 'search.reranker.model',
  reranker_top_n_in: 'search.reranker.top_n_in',
  reranker_top_n_out: 'search.reranker.top_n_out',
  reranker_timeout_ms: 'search.reranker.timeout_ms',
  floor_ratio: 'search.floor_ratio',
  title_boost: 'search.title_boost',
  evidence_cosine_floor: 'search.evidence_cosine_floor',
  reranker_gate: 'search.reranker.gate',
  reranker_gate_min_gap: 'search.reranker.gate_min_gap',
  cross_modal_both_text_weight: 'search.cross_modal.both_mode_text_weight',
  cross_modal_both_image_weight: 'search.cross_modal.both_mode_image_weight',
  image_query_text_refinement_weight: 'search.image_query.text_refinement_weight',
  image_query_image_refinement_weight: 'search.image_query.image_refinement_weight',
  unified_multimodal: 'search.unified_multimodal',
  unified_multimodal_only: 'search.unified_multimodal_only',
  cross_modal_llm_intent: 'search.cross_modal.llm_intent',
  graph_signals: 'search.graph_signals',
  // Per-mode default lives in the bundle; these let power users override at
  // the per-key level without flipping the global mode.
  contextual_retrieval: 'search.contextual_retrieval',
  contextual_retrieval_disabled: 'search.contextual_retrieval_disabled',
  autocut: 'search.autocut',
  autocut_jump: 'search.autocut_jump',
  autocut_min_top: 'search.autocut_min_top',
  autocut_min_keep: 'search.autocut_min_keep',
  relationalRetrieval: 'search.relational_retrieval',
  relational_retrieval_depth: 'search.relational_retrieval_depth',
  relational_rerank_pin: 'search.relational_rerank_pin',
  relational_planner: 'search.relational_planner',
  relational_orient_onehop: 'search.relational_orient_onehop',
  relational_chain_slots: 'search.relational_chain_slots',
  diverse_pool_depth: 'search.diverse_pool_depth',
  collapse: 'search.collapse',
  rank_priors: 'search.rank_priors',
  keyword_phrase: 'search.keyword_phrase',
  qualified_aliases: 'search.qualified_aliases',
  title_qualified: 'search.title_qualified',
  keyword_arm_confidence_floor: 'search.keyword_arm_confidence_floor',
  metadata_boost_gate: 'search.metadata_boost_gate',
  supersession_promote: 'search.supersession_promote',
});

/** The full list of config keys this module reads. Used by `gbrain search modes --reset`. */
export const SEARCH_MODE_CONFIG_KEYS: ReadonlyArray<string> = Object.freeze(Object.values(KNOB_CONFIG_KEY));

/**
 * The mode-selection config key itself. Separated from SEARCH_MODE_CONFIG_KEYS
 * because `--reset` clears OVERRIDES (the per-knob keys) but should NOT clear
 * the operator's mode choice.
 */
export const SEARCH_MODE_KEY = 'search.mode';
/** Per-brain source-boost map, read alongside the mode keys (not a bundle knob). */
export const SOURCE_BOOSTS_KEY = 'search.source_boosts';
export { STATUS_PRIORS_KEY };
/** Opt-in single-token alias hop (#5428), read alongside the mode keys. */
export const ALIAS_TOKEN_HOP_KEY = 'search.alias_token_hop';

/**
 * Load the live mode config (mode + per-key overrides) from the brain engine.
 * This reads SEARCH_MODE_KEY plus every SEARCH_MODE_CONFIG_KEYS entry, and it
 * runs once per direct `hybridSearch` call. (#4359, fixed) On the cached path
 * it also runs exactly once — `hybridSearchCached` loads the snapshot to
 * resolve its own cache-key knobs, then threads that SAME snapshot into the
 * inner `hybridSearch` call (the INTERNAL `HybridSearchOpts._searchModeInput`
 * field in hybrid.ts) instead of letting it load a second, independent one.
 * One key per round trip is free on PGLite and is most of the pre-retrieval
 * wall clock on a hosted Postgres (dozens of pooler-slot grabs per query), so
 * read the whole config table once and answer every key from that snapshot.
 * See config-snapshot.ts.
 *
 * Errors are swallowed and fall through to mode-bundle defaults. The cache
 * config table predates v0.32.3 and may not exist on very old brains, and an
 * engine from outside this repo may lack the bulk read; in both cases every
 * key falls back to a per-key getConfig(), same as before.
 */
export async function loadSearchModeConfig(
  engine: BulkConfigReader,
): Promise<ResolveSearchModeInput> {
  const snapshot = await loadConfigSnapshot(engine);
  const safeGet = async (k: string): Promise<string | undefined> => {
    try {
      const v = snapshot ? snapshot[k] : await engine.getConfig(k);
      // getConfig's contract is string | null, but guard against engines that
      // return non-string junk (e.g. arrays/booleans). A non-string value is
      // treated as "not set" so it falls through to the mode-bundle default,
      // matching the behavior of a missing key. Without this, downstream
      // parsing (e.g. ce.toLowerCase()) crashes on a non-string.
      return typeof v === 'string' ? v : undefined;
    } catch {
      return undefined;
    }
  };

  const [mode, sourceBoosts, statusPriors, aliasTokenHop, ...overrideValues] = await Promise.all([
    safeGet(SEARCH_MODE_KEY),
    safeGet(SOURCE_BOOSTS_KEY),
    safeGet(STATUS_PRIORS_KEY),
    safeGet(ALIAS_TOKEN_HOP_KEY),
    ...SEARCH_MODE_CONFIG_KEYS.map(safeGet),
  ]);

  const configMap: Record<string, string | undefined> = {};
  SEARCH_MODE_CONFIG_KEYS.forEach((key, i) => {
    if (overrideValues[i] !== undefined) configMap[key] = overrideValues[i];
  });

  const decide = pickDecideConfig(snapshot);
  return {
    mode,
    overrides: loadOverridesFromConfig(configMap),
    ...(sourceBoosts !== undefined ? { sourceBoosts } : {}),
    ...(statusPriors !== undefined ? { statusPriors } : {}),
    ...(aliasTokenHop !== undefined ? { aliasTokenHop } : {}),
    ...(decide ? { decide } : {}),
  };
}

const readSupersessionPromoteEnv = (): boolean | undefined => parseBoolKnob(process.env.GBRAIN_SEARCH_SUPERSESSION_PROMOTE);
export function parseBoolKnob(v: string | undefined): boolean | undefined {
  if (v === undefined) return undefined;
  const l = v.trim().toLowerCase();
  if (l === 'true' || l === '1' || l === 'on') return true;
  if (l === 'false' || l === '0' || l === 'off') return false;
  return undefined;
}
