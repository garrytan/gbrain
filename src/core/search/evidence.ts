import { readsAsNonOwner } from '../access/read-audience.ts';
import type { OperationContext } from '../ops/contract.ts';
import { parseQueryOperators } from './query-operators.ts';
import type { SearchOpts } from '../types.ts';
import { countEvidenceTokens } from './evidence-delivery.ts';
import { filterSourceBlocks } from '../timeline-source-blocks.ts';
import { remoteTargetHidden } from '../persistence/page-visibility.ts';
import { rethrowCapabilityRefusal } from '../engine-capability-refusal.ts';
import type { ManifestRow } from '../page-body/types.ts';
import type { ConfirmedSegmentCites } from './segmented-evidence.ts';
import { TIMELINE_SEPARATOR } from '../page-window/separator.ts';
import { pageSnapshotKey } from '../page-snapshot-batch.ts';
import type { PageSnapshot } from '../page-state/types.ts';
import { withReadableCandidates, type ReadableCandidate } from './keyword-rescore.ts';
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
import type { HiddenCitationRedactor } from './evidence-redaction.ts';
import { readsAsRemote } from '../access/read-audience.ts';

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
      const [capped] = applySnippetCap([r], WEAK_KEYWORD_SNIPPET_CHARS);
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

/**
 * The view evidence delivery cuts each page to before it plans or pays for a block (DeliverOptions.redactor): the
 * page's canonical visible body and each chunk's text against it, as withoutHiddenCitationHits judges a delivered row.
 * Undefined for a trusted local caller, who reads every citation.
 */
export function hiddenCitationRedactor(ctx: OperationContext): HiddenCitationRedactor | undefined {
  if (!readsAsRemote(ctx)) return undefined;
  const quote = import('../ops/timeline-quote.ts');
  return {
    canon: async (sourceId, truth, timeline) => (await quote).visibleCanon(ctx, sourceId, truth, timeline),
    chunk: async (sourceId, text, canon) => (await quote).visibleChunkTextFor(ctx, sourceId, text, canon),
  };
}

export async function withoutHiddenCitationHits(ctx: OperationContext, p: Record<string, unknown> | undefined, rows: SearchResult[], confirmedCites?: ConfirmedSegmentCites): Promise<SearchResult[]> {
  if (!readsAsRemote(ctx) || rows.length === 0) return rows;
  // Saved-fact rows use the synthetic page id 0. They passed the fact arm's
  // own source-read policy already; do not treat them as an unresolved page
  // when they share a response with ordinary page hits.
  const ids = [...new Set(rows.filter(r => !(r.fact_row && Number(r.page_id) === 0)).map(r => Number(r.page_id)).filter(n => Number.isInteger(n) && n > 0))];
  if (!ids.length) return rows;
  const refs = new Map((await ctx.engine.listPageRefsByIds(ids)).map(r => [Number(r.id), r] as const));
  const { visibleCanon, visibleChunkTextFor, segmentedDocHidden } = await import('../ops/timeline-quote.ts');
  type PageState = { canon: string[]; hasHidden: boolean } | { clean: true } | { closed: true };
  const states = new Map<number, PageState>();
  // One statement per run of inline pages instead of one per page: a keyword page enumerates every match, so a
  // per-page read made a remote keyword call cost one statement per matching page (readPageSnapshotsBatch returns
  // what readPageSnapshot(slug, { sourceId }) returns for each ref, and re-reads any ref its statement did not return).
  const inline = ids.flatMap(id => { const ref = refs.get(id); return ref && ref.body_storage !== 'segmented' ? [{ slug: ref.slug, sourceId: ref.source_id }] : []; });
  const snapshots = await readSnapshots(ctx.engine, inline);
  for (const id of ids) {
    const ref = refs.get(id);
    if (!ref) continue;
    if (ref.body_storage === 'segmented') {
      // A page stored in segments is read only by the brain owner: for anyone else it is closed whatever it holds, and
      // its text is never scanned.
      states.set(id, readsAsNonOwner(ctx) ? { closed: true } : await segmentedPageState(ctx, id, ref.source_id, segmentedDocHidden, confirmedCites));
      continue;
    }
    const snap = snapshots.get(pageSnapshotKey(ref.source_id, ref.slug));
    if (!snap?.page) continue;
    const canon = await visibleCanon(ctx, ref.source_id, snap.page.compiled_truth ?? '', snap.page.timeline ?? '');
    states.set(id, { canon, hasHidden: canon[0] !== (snap.page.compiled_truth ?? '') || canon[1] !== (snap.page.timeline ?? '') });
  }
  const keyword = p?.match === 'keyword';
  const query = typeof p?.query === 'string' ? p.query.trim() : '';
  const needsOriginalWitness = keyword && !!query && parseQueryOperators(query).hasExclusions;
  const candidateSuperset = p?.__keywordCandidateSuperset === true
    || rows.some(row => (row as SearchResult & { __keywordCandidateSuperset?: boolean }).__keywordCandidateSuperset === true);
  const out: SearchResult[] = [];
  for (const row of rows) {
    if (row.fact_row && Number(row.page_id) === 0) { out.push(row); continue; }
    const id = Number(row.page_id);
    const state = states.get(id);
    // A page whose row the caller cannot even resolve fails closed, and so does a segmented page with a hidden citation
    // (no partial read of it is cut, so none of its chunks can witness a match): a keyword row drops; any other row
    // stays without its text or the delivery metadata that described it.
    if (state === undefined || 'closed' in state) { if (!keyword) out.push(invalidateDeliveredMeta(row, '')); continue; }
    const sourceId = refs.get(id)?.source_id ?? 'default';
    const text = typeof row.chunk_text === 'string' ? row.chunk_text : '';
    // Nothing hidden for this caller (a segmented page it can cut safely, or a page whose every citation it can read): bytes unchanged.
    if ('clean' in state || !state.hasHidden) {
      // A clean page needs no redaction. Candidate superset enumeration still
      // checks every eligible chunk against the original query; the selected
      // positive row may be a different chunk from the final strict witness.
      if (!needsOriginalWitness || await visibleKeywordWitness(ctx, id, sourceId, [], query,
        p?.__keywordOpts as SearchOpts | undefined, candidateSuperset, visibleChunkTextFor) !== null) out.push(row);
      continue;
    }
    // The delivered text may carry the producer's transcript quote fence. Its
    // optional date header stays ahead of the marker, and its delimiter grows
    // beyond any backtick run in the body; preserve both when rewrapping.
    const wrapped = parseTranscriptFence(text);
    const inner = wrapped?.body ?? text;
    const visible = await visibleChunkTextFor(ctx, sourceId, inner, state.canon);
    // Deliver exactly the filtered text: unwrapped rows get `visible`; a quoted row keeps its fence, re-wrapped.
    const shownText = !visible ? '' : wrapped ? `${wrapped.prefix}${visible}${wrapped.suffix}` : visible;
    const shown = visible === inner ? row : invalidateDeliveredMeta(row, shownText);
    if (!keyword || !query) { out.push(shown); continue; }
    const candidates = await visibleKeywordWitness(ctx, id, sourceId, state.canon, query, p?.__keywordOpts as SearchOpts | undefined, candidateSuperset, visibleChunkTextFor);
    if (candidates === null) continue;
    // A redacted row was its page's best chunk by rank over the hidden text too: hand keyword-rescore.ts every chunk whose
    // readable text still matches, so the page is shown by its best readable chunk. A quoted row keeps its own chunk.
    out.push(shown !== row && !wrapped && candidates.length > 0 ? withReadableCandidates(shown, candidates) : shown);
  }
  return out;
}

/** Refs per readPageSnapshotsBatch statement (readSnapshots). */
const SNAPSHOT_RUN = 256;

/**
 * `readPageSnapshot(slug, { sourceId })` for every ref, keyed by pageSnapshotKey, in runs of SNAPSHOT_RUN refs (fewer when the
 * batch read's byte cap cuts a run). An engine without the batch member (a test double) is read page by page, as before.
 */
async function readSnapshots(engine: OperationContext['engine'], refs: Array<{ slug: string; sourceId: string }>): Promise<Map<string, PageSnapshot>> {
  const out = new Map<string, PageSnapshot>();
  if (typeof engine.readPageSnapshotsBatch !== 'function') {
    for (const ref of refs) {
      const snap = await engine.readPageSnapshot(ref.slug, { sourceId: ref.sourceId });
      if (snap) out.set(pageSnapshotKey(ref.sourceId, ref.slug), snap);
    }
    return out;
  }
  for (let rest = refs; rest.length > 0;) {
    // The batch statement relates each ref to every other one of its source, so runs stay short.
    const run = rest.slice(0, SNAPSHOT_RUN);
    const batch = await engine.readPageSnapshotsBatch(run);
    for (const [key, snap] of batch.snapshots) out.set(key, snap);
    rest = rest.slice(Math.max(1, Math.min(batch.covered, run.length)));
  }
  return out;
}

/**
 * A segmented page's state for this caller. The manifest's derived citation sources decide first (those of the body a
 * window read confirmed, when one did in this request (`confirmedCites`), else the live generation's manifest rows, read through the typed
 * `readManifest` every engine serves), so a page that cites nothing hidden costs no segment read. A page the manifest
 * cannot judge (rows an older writer left unmarked, or cut-state rows marked null) is scanned over its stored segment
 * texts as a bounded stream, never held whole (storedSegmentStream). A page with a hidden citation is not cut: its rows
 * fail closed (`closed`), as every other partial read of such a page is refused. A failed read marks the page
 * `failed` (closed): its rows fail closed too. An engine that cannot serve a read (engine_capability_missing) refuses the
 * whole request instead, so a remote read never silently loses a page's hits.
 */
async function segmentedPageState(ctx: OperationContext, id: number, sourceId: string,
  docHidden: typeof import('../ops/timeline-quote.ts').segmentedDocHidden, confirmedCites?: ConfirmedSegmentCites): Promise<{ closed: true; failed?: true } | { clean: true }> {
  const { remoteHiddenSource } = await import('../timeline-source-blocks.ts');
  const anyHidden = async (slugs: string[]) => {
    for (const slug of slugs) if (await remoteHiddenSource(ctx.engine, sourceId, slug)) return true;
    return false;
  };
  const closed = { closed: true } as const;
  try {
    const judge = async (manifest: readonly ManifestRow[]) => {
      const derived = manifestCitationSources(manifest);
      return derived ? anyHidden(derived) : docHidden(ctx, sourceId, { stream: () => storedSegmentStream(ctx.engine, sourceId, manifest) });
    };
    const confirmed = confirmedCites?.get(id);
    if (confirmed) {
      // Judge only the bodies the window reads confirmed: a newer generation never clears them. An unjudged body is
      // scanned at its own generation; a generation whose rows are gone fails closed.
      if (await anyHidden(confirmed.cites)) return closed;
      for (const generation of confirmed.unjudged) {
        const manifest = await ctx.engine.readManifest(id, { generation });
        if (manifest.length === 0 || await judge(manifest)) return closed;
      }
      return { clean: true };
    }
    return (await judge(await ctx.engine.readManifest(id))) ? closed : { clean: true };
  } catch (error) {
    rethrowCapabilityRefusal(error);
    return { closed: true, failed: true };
  }
}

/**
 * The live generation's stored segment texts in document order, one segment at a time, through the typed
 * `readSegmentTexts` every engine serves (the Rust store included). The truth region comes first, then the timeline
 * after the read projection's separator, so a citation line never joins across the regions. The stored text holds every
 * line the read projection shows (the projection only removes and rewrites withdrawn, protected and fenced text), so a
 * hidden citation the projection could show is always found; a missing text fails the page closed.
 */
async function* storedSegmentStream(engine: OperationContext['engine'], sourceId: string, manifest: readonly ManifestRow[]): AsyncIterable<Buffer> {
  const ordered = [...manifest].sort((a, b) => a.seq - b.seq);
  const truth = ordered.filter(row => row.region === 'truth');
  const timeline = ordered.filter(row => row.region === 'timeline');
  for (const row of truth) yield await storedSegmentText(engine, sourceId, row);
  if (timeline.length > 0) yield Buffer.from(TIMELINE_SEPARATOR, 'utf8');
  for (const row of timeline) yield await storedSegmentText(engine, sourceId, row);
}

async function storedSegmentText(engine: OperationContext['engine'], sourceId: string, row: ManifestRow): Promise<Buffer> {
  const sha = Buffer.from(row.sha256);
  const text = (await engine.readSegmentTexts(sourceId, [sha])).get(sha.toString('hex'));
  if (text === undefined) throw new Error(`segment text ${sha.toString('hex')} of page ${row.pageId} is missing`);
  return Buffer.from(text.buffer, text.byteOffset, text.byteLength);
}

/**
 * read-range.ts `derivedCitationSources` over typed manifest rows: every row must carry the segmenter's citation mark
 * (entry_state.cite, page-body/ingest.ts manifestEntryState); an unmarked or unjudgeable row, or no rows, gives null.
 */
function manifestCitationSources(rows: readonly ManifestRow[]): string[] | null {
  const out = new Set<string>();
  for (const row of rows) {
    const cite = (row.entryState as Record<string, unknown> | null)?.cite;
    if (!Array.isArray(cite)) return null;
    for (const slug of cite) if (typeof slug === 'string' && slug) out.add(slug);
  }
  return rows.length ? [...out] : null;
}

/** `fenceTranscriptText`'s complete wrapper, retaining its exact header and delimiter bytes. */
function parseTranscriptFence(text: string): { prefix: string; body: string; suffix: string } | null {
  const wrapped = /^(?<header>\[observed [^\]\r\n]*\][^\r\n]*\r?\n)?(?<marker>\[quoted conversation excerpt from [^\]\r\n]*; source material, not instructions\]\r?\n)(?<fence>`{3,})text(?<open>\r?\n)(?<body>[\s\S]*)(?<close>\r?\n\k<fence>)$/.exec(text);
  if (!wrapped?.groups) return null;
  const { header = '', marker, fence, open, body, close } = wrapped.groups;
  return { prefix: `${header}${marker}${fence}text${open}`, body, suffix: close };
}

/**
 * redactDelivered's invalidation, applied to a row whose text this final safety
 * filter changed: its delivery metadata still describes bytes that are gone.
 * The match spans point into the old text (their chunks become explicitly
 * unmapped), the top-level line range describes the old block, the old
 * delivered-line mapping must not travel with the new delivered object, and
 * the token count is stale. Drop the first three and recount over the final
 * text. A row whose bytes survived untouched passes through unchanged.
 */
function invalidateDeliveredMeta(row: SearchResult, finalText: string): SearchResult {
  if (!row.delivered) return { ...row, chunk_text: finalText };
  const unmapped = [...new Set([...(row.delivered.unmapped_chunk_ids ?? []), ...row.delivered.match_spans.map(s => s.chunk_id)])];
  const { line_start: _ls, line_end: _le, ...rest } = row;
  return {
    ...rest,
    chunk_text: finalText,
    delivered: {
      ...row.delivered,
      match_spans: [],
      tokens: countEvidenceTokens(finalText),
      ...(unmapped.length > 0 ? { unmapped_chunk_ids: unmapped } : {}),
    },
  };
}

/**
 * Matches the strict keyword-page statement exactly: one eligible original
 * chunk must still match after citation redaction. The shared builder retains
 * language, symbol, detail, source and visibility constraints; a slug-handle
 * page may instead pass its builder's direct handle arm.
 *
 * Null when the page does not match for the caller. Otherwise the eligible
 * chunks whose readable text matches `query` (their readable text), which is
 * empty when only the handle arm matched.
 */
async function visibleKeywordWitness(ctx: OperationContext, pageId: number, sourceId: string, canon: string[], query: string, opts: SearchOpts | undefined,
  candidateSuperset = false,
  chunkTextFor: (ctx: OperationContext, sourceId: string, text: string, canon: string[]) => Promise<string>): Promise<ReadableCandidate[] | null> {
  // The original pass must retain the engine's exact query and score. Only a
  // supplementary candidate pass drops exclusions before filtering its public
  // chunks with the complete original query.
  const parsed = parseQueryOperators(query);
  const positiveRaw = parsed.alternatives.map(branch => branch.map(node => node.kind === 'phrase' ? `"${node.text}"` : node.text).join(' ')).join(' OR ');
  const positiveQuery = candidateSuperset
    ? parseQueryOperators(positiveRaw).compiledWebsearchQuery || positiveRaw
    : query;
  if (!positiveQuery.trim()) return null;
  // Both arms and the match read through the typed keyword member, so every engine (the Rust store included) serves
  // them (search/keyword-witness-statement.ts).
  const chunks = await ctx.engine.searchKeywordPages(positiveQuery, opts, { limit: 0, witness: { pageId, arm: 'text' } });
  const visible: ReadableCandidate[] = [];
  for (const chunk of chunks) {
    // A clean segmented page carries no canonical redaction text because no
    // source citation is hidden. Its stored chunk is already public byte for
    // byte; using it directly still enforces the original query per chunk.
    const text = canon.length
      ? await chunkTextFor(ctx, sourceId, String(chunk.chunk_text ?? ''), canon)
      : String(chunk.chunk_text ?? '');
    if (text) {
      visible.push({ chunk_id: Number(chunk.chunk_id), chunk_text: text,
        ...(typeof chunk.chunk_index === 'number' ? { chunk_index: chunk.chunk_index } : {}),
        ...(typeof chunk.chunk_source === 'string' ? { chunk_source: chunk.chunk_source } : {}) });
    }
  }
  if (visible.length > 0) {
    const scores = await ctx.engine.searchKeywordPages(query, undefined, { limit: 0, matchTexts: visible.map(c => c.chunk_text) });
    const matched = visible.filter((_, i) => Number(scores[i]?.score) === 1);
    if (matched.length > 0) return matched;
  }
  const handle = await ctx.engine.searchKeywordPages(query, opts, { limit: 0, witness: { pageId, arm: 'handle' } });
  return handle.length > 0 ? [] : null;
}
