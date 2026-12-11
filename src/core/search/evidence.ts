import type { OperationContext } from '../ops/contract.ts';
import { cjkMatchGroups, escapeLikePattern, hasCJK } from '../cjk.ts';
import { getFtsLanguage } from '../fts-language.ts';
import { buildKeywordMatch } from './keyword-statement.ts';
import { chunkVisibleFilter } from './safe-chunks.ts';
import { parseQueryOperators } from './query-operators.ts';
import type { SearchOpts } from '../types.ts';
import { countEvidenceTokens } from './evidence-delivery.ts';
import { filterSourceBlocks } from '../timeline-source-blocks.ts';
import { remoteTargetHidden } from '../persistence/page-visibility.ts';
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

export type Evidence =
  | 'alias_hit'
  | 'exact_title_match'
  | 'high_vector_match'
  | 'keyword_exact'
  | 'weak_semantic';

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
  return 'weak_semantic';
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
    case 'weak_semantic':
      return 'unknown';
  }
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

export async function withoutHiddenCitationHits(ctx: OperationContext, p: Record<string, unknown> | undefined, rows: SearchResult[]): Promise<SearchResult[]> {
  if (ctx.remote === false || rows.length === 0) return rows;
  // Saved-fact rows use the synthetic page id 0. They passed the fact arm's
  // own source-read policy already; do not treat them as an unresolved page
  // when they share a response with ordinary page hits.
  const ids = [...new Set(rows.filter(r => !(r.fact_row && Number(r.page_id) === 0)).map(r => Number(r.page_id)).filter(n => Number.isInteger(n) && n > 0))];
  if (!ids.length) return rows;
  const refs = new Map((await ctx.engine.executeRaw<{ id: unknown; slug: string; source_id: string; body_storage: string | null }>(
    'SELECT id, slug, source_id, body_storage FROM pages WHERE id = ANY($1)', [ids])).map(r => [Number(r.id), r] as const));
  const { visibleCanon, visibleChunkTextFor, segmentedDocHidden, withoutHiddenSourceBullets } = await import('../ops/timeline-quote.ts');
  type PageState = { canon: string[]; hasHidden: boolean } | { clean: true };
  const states = new Map<number, PageState>();
  for (const id of ids) {
    const ref = refs.get(id);
    if (!ref) continue;
    if (ref.body_storage === 'segmented') {
      const state = await segmentedPageState(ctx, id, ref.source_id, segmentedDocHidden, withoutHiddenSourceBullets);
      if (state) states.set(id, state);
      continue;
    }
    const snap = await ctx.engine.readPageSnapshot(ref.slug, { sourceId: ref.source_id });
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
    // A page whose row the caller cannot even resolve fails closed: a keyword row cannot be witnessed and drops; any
    // other row stays without its text or the delivery metadata that described it.
    if (state === undefined) { if (!keyword) out.push(invalidateDeliveredMeta(row, '')); continue; }
    const sourceId = refs.get(id)?.source_id ?? 'default';
    const text = typeof row.chunk_text === 'string' ? row.chunk_text : '';
    // Nothing hidden for this caller (a segmented page it can cut safely, or a page whose every citation it can read): bytes unchanged.
    if ('clean' in state || !state.hasHidden) {
      // A clean page needs no redaction. Candidate superset enumeration still
      // checks every eligible chunk against the original query; the selected
      // positive row may be a different chunk from the final strict witness.
      if (!needsOriginalWitness || await visibleKeywordWitness(ctx, id, sourceId, [], query,
        p?.__keywordOpts as SearchOpts | undefined, candidateSuperset, visibleChunkTextFor)) out.push(row);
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
    if (!keyword) { out.push(shown); continue; }
    if (!query || await visibleKeywordWitness(ctx, id, sourceId, state.canon, query, p?.__keywordOpts as SearchOpts | undefined, candidateSuperset, visibleChunkTextFor)) out.push(shown);
  }
  return out;
}

/**
 * A segmented page's state for this caller. The manifest's derived citation sources decide first (those of the body a
 * window read confirmed, when one did in this scope), so a page that cites nothing hidden costs no segment read. The
 * text is read only for a hidden or unjudgeable page. A failed read leaves the page unresolved: its rows fail closed.
 */
async function segmentedPageState(ctx: OperationContext, id: number, sourceId: string,
  docHidden: typeof import('../ops/timeline-quote.ts').segmentedDocHidden,
  withoutBullets: typeof import('../ops/timeline-quote.ts').withoutHiddenSourceBullets): Promise<{ canon: string[]; hasHidden: boolean } | { clean: true } | undefined> {
  const { remoteHiddenSource } = await import('../timeline-source-blocks.ts');
  const { confirmedSegmentCites } = await import('./segmented-evidence.ts');
  const anyHidden = async (slugs: string[]) => {
    for (const slug of slugs) if (await remoteHiddenSource(ctx.engine, sourceId, slug)) return true;
    return false;
  };
  try {
    const confirmed = confirmedSegmentCites(id);
    if (confirmed && !(await anyHidden(confirmed))) return { clean: true };
    const { openSegmentedBody, derivedCitationSources } = await import('../page-body/read-range.ts');
    const body = await openSegmentedBody(ctx.engine, { pageId: id });
    const derived = derivedCitationSources(body);
    if (derived && !(await anyHidden(derived))) return { clean: true };
    const seg = await (await import('../page-window/segmented.ts')).segmentedReadDocument(ctx.engine, body);
    if (!derived && !(await docHidden(ctx, sourceId, seg))) return { clean: true };
    const parts: Buffer[] = [];
    for await (const part of seg.stream()) parts.push(part);
    return { canon: [await withoutBullets(ctx, sourceId, Buffer.concat(parts).toString('utf8'))], hasHidden: true };
  } catch {
    return undefined;
  }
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

/** Does the caller-visible page text still satisfy the original keyword query? */
async function visibleKeywordMatch(ctx: OperationContext, hay: string, query: string): Promise<boolean> {
  // The keyword engines use the CJK fallback instead of FTS. Keep its OR of
  // AND groups rather than sending CJK through websearch_to_tsquery.
  if (hasCJK(query)) {
    for (const group of cjkMatchGroups(query)) {
      const patterns = group.map(term => `%${escapeLikePattern(term)}%`);
      const [m] = await ctx.engine.executeRaw<{ m: unknown }>(
        `SELECT NOT EXISTS (SELECT 1 FROM unnest($2::text[]) term WHERE $1 NOT ILIKE term ESCAPE '\\') AS m`, [hay, patterns]);
      if (m?.m === true) return true;
    }
    return false;
  }
  const lang = getFtsLanguage();
  const [m] = await ctx.engine.executeRaw<{ m: unknown }>(
    `SELECT to_tsvector('${lang}', gbrain_fts_input($1)) @@ websearch_to_tsquery('${lang}', gbrain_fts_input($2)) AS m`, [hay, query]);
  return m?.m === true;
}

/**
 * Matches the strict keyword-page statement exactly: one eligible original
 * chunk must still match after citation redaction. The shared builder retains
 * language, symbol, detail, source and visibility constraints; a slug-handle
 * page may instead pass its builder's direct handle arm.
 */
async function visibleKeywordWitness(ctx: OperationContext, pageId: number, sourceId: string, canon: string[], query: string, opts: SearchOpts | undefined,
  candidateSuperset = false,
  chunkTextFor: (ctx: OperationContext, sourceId: string, text: string, canon: string[]) => Promise<string>): Promise<boolean> {
  // The original pass must retain the engine's exact query and score. Only a
  // supplementary candidate pass drops exclusions before filtering its public
  // chunks with the complete original query.
  const parsed = parseQueryOperators(query);
  const positiveRaw = parsed.alternatives.map(branch => branch.map(node => node.kind === 'phrase' ? `"${node.text}"` : node.text).join(' ')).join(' OR ');
  const positiveQuery = candidateSuperset
    ? parseQueryOperators(positiveRaw).compiledWebsearchQuery || positiveRaw
    : query;
  // The text arm must not carry a handle-only bind: PostgreSQL rejects an
  // unused untyped bind, and the strict chunk arm never needs it.
  const match = buildKeywordMatch(positiveQuery, opts, null);
  if (!match) return false;
  const params = match.params.slice(0, match.whereParamCount);
  const page = `$${params.push(pageId)}`;
  const chunks = await ctx.engine.executeRaw<{ chunk_text: string }>(
    `SELECT cc.chunk_text FROM content_chunks cc JOIN pages p ON p.id = cc.page_id JOIN sources s ON s.id = p.source_id
      WHERE cc.page_id = ${page} AND ${match.where} AND ${chunkVisibleFilter('p', 'cc')}`,
    params,
  );
  for (const chunk of chunks) {
    // A clean segmented page carries no canonical redaction text because no
    // source citation is hidden. Its stored chunk is already public byte for
    // byte; using it directly still enforces the original query per chunk.
    const visible = canon.length
      ? await chunkTextFor(ctx, sourceId, String(chunk.chunk_text ?? ''), canon)
      : String(chunk.chunk_text ?? '');
    if (visible && await visibleKeywordMatch(ctx, visible, query)) return true;
  }
  const handleMatch = buildKeywordMatch(query, opts, undefined, true);
  if (!handleMatch?.handleWhere) return false;
  const handleParams = handleMatch.params.slice(0, handleMatch.whereParamCount);
  const handlePage = `$${handleParams.push(pageId)}`;
  const [handle] = await ctx.engine.executeRaw<{ m: unknown }>(
    `SELECT EXISTS (SELECT 1 FROM content_chunks cc JOIN pages p ON p.id = cc.page_id JOIN sources s ON s.id = p.source_id
      WHERE $1::text IS NOT NULL AND cc.page_id = ${handlePage} AND ${handleMatch.handleWhere} AND ${chunkVisibleFilter('p', 'cc')}) AS m`,
    handleParams,
  );
  return handle?.m === true;
}
