import type { PageReadPolicy } from '../core/types.ts';
/**
 * gbrain whoknows — "Who should I talk to about X?"
 *
 * v0.33 wedge: expertise + relationship-proximity routing query.
 * Returns ranked person/company candidates from the brain that
 * know about the given topic.
 *
 * Ranking spec (locked by ENG-D1):
 *
 *   score(page) = expertise × max(0.1, recency_decay) × (1 + 0.15 × salience)
 *
 *   where:
 *     expertise     = log(1 + chunk_match_count)
 *                       // sub-linear; prevents one-big-page-dominates.
 *                       // v0.33 implementation uses hybrid search's raw
 *                       // score as a proxy for chunk_match_count (search
 *                       // score is already a non-linear relevance signal
 *                       // post-RRF + source-boost). The eval gate will
 *                       // tell us if we need the literal count.
 *     recency_decay = exp(-days_since_effective_date / 180)
 *                       // ~6 month half-life; floored at 0.1 so cold-start
 *                       // people stay visible (multiplicative-zero defense).
 *     salience      = pages.salience_score (already 0..1)
 *                       // additive lift (1.0 at salience 0 / missing, up to 1.15 at 1.0)
 *                       // so salience-0 entities are never halved or beaten by missing salience.
 *
 * The query path is hybrid search (keyword + vector + RRF + source-boost)
 * filtered at SQL level to person/company pages via the new SearchOpts.types
 * parameter (no post-filter waste). Salience and recency boosts in
 * hybridSearch are disabled (we apply our own formula on top of the
 * raw relevance score).
 *
 * Usage:
 *   gbrain whoknows "lab automation"
 *   gbrain whoknows "fintech compliance" --explain
 *   gbrain whoknows "ai agents" --limit 10 --json
 */

import type { BrainEngine } from '../core/engine.ts';
import type { HybridSearchMeta, PageType, SearchResult } from '../core/types.ts';
import { hybridSearch } from '../core/search/hybrid.ts';
import { INTERNAL_BREADTH_SEARCH_OPTS } from '../core/search/internal-breadth.ts';
import { getEmbeddingModel } from '../core/ai/gateway.ts';
import { resolveEmbeddingColumn } from '../core/search/embedding-column.ts';
import {
  expertMatchNotice, expertRerankScore, expertSimilarityFloor, MAX_WEAK_EXPERTS, strongExpertMatch,
  type ExpertMatchBy, type ExpertMatchSummary,
} from '../core/search/expert-match.ts';
import { loadConfigWithEngine, isThinClient, MERGED_CONFIG_BY_ENGINE, type GBrainConfig } from '../core/config.ts';
import { tryLoadConfig } from '../cli/safe-config.ts';
import type { OperationContext } from '../core/ops/contract.ts';
import { callRemoteTool, extractNotices, unpackToolResult } from '../core/mcp-client.ts';
import { rethrowCapabilityRefusal } from '../core/engine-capability-refusal.ts';

/** The MCP notice that says nobody clearly matches, or how many weaker matches the list left out. */
export const EXPERT_MATCHES_NOTICE = 'expert_matches';

export interface WhoknowsOpts extends PageReadPolicy {
  topic: string;
  limit?: number;
  explain?: boolean;
  /**
   * Override the default person/company filter. Most callers should leave
   * this undefined and accept the default; surface is here so future ops
   * (find_experts_in_companies, find_advisors, etc.) can reuse the
   * ranking function without redefining the type filter.
   *
   * v0.39 T1.5: callers with an `activePack` should derive `types` via
   * `expertTypesFromPack(pack)` from `src/core/schema-pack/expert-types.ts`
   * and pass the result here. This honors user-defined `expert_routing:`
   * declarations in the active pack. Backward compatible: undefined types
   * falls back to DEFAULT_TYPES (person/company).
   */
  types?: PageType[];
  /** GBRA-200: the inner search's meta, so the op can stamp a degraded (keyword-only, cut) ranking. */
  onMeta?: (meta: HybridSearchMeta) => void;
  /** How many strong and weak matches the search found, and how many weak ones the list leaves out. */
  onMatches?: (summary: ExpertMatchSummary) => void;
  /**
   * v0.34.1 (#861, D3 — P0 leak seal): scope expert candidates to a
   * single source. The op-handler at operations.ts:find_experts threads
   * `ctx.sourceId` here so an authenticated MCP client scoped to src-A
   * cannot surface people pages from src-B in the rankings. Pre-fix, the
   * whoknows op was authored against v0.33 after PR #861 was drafted and
   * the source-scope thread was missing entirely.
   */
  sourceId?: string;
  /**
   * v0.34.1 (#876, D9): federated read — scope candidates to ANY of these
   * source ids. Threaded from `ctx.auth?.allowedSources` via
   * `sourceScopeOpts` in operations.ts. Array wins over scalar `sourceId`.
   */
  sourceIds?: string[];
}

export interface WhoknowsResult {
  slug: string;
  source_id: string;
  title: string;
  type: PageType;
  score: number;
  /** `weak`: nobody clearly matches the topic, and this page is only among the closest. */
  match: 'strong' | 'weak';
  /** What made the match strong; null on a weak one. */
  match_by: ExpertMatchBy | null;
  factors: {
    expertise: number;
    recency_decay: number;
    recency_factor: number;
    salience: number;
    salience_factor: number;
    days_since_effective: number | null;
    raw_match: number;
  };
}

// v0.39 T1.5 — DEFAULT_TYPES preserved for parity when no activePack is
// threaded. Pack-aware callers go through expertTypesFromPack().
const DEFAULT_TYPES: PageType[] = ['person', 'company'];
const DEFAULT_LIMIT = 5;
const RECENCY_HALF_LIFE_DAYS = 180; // 6 months
const RECENCY_FLOOR = 0.1;
const SALIENCE_NEUTRAL = 0; // missing/NaN salience gets no lift (factor 1.0), matching salience 0
const SALIENCE_LIFT_WEIGHT = 0.15; // up to +15% lift; never discounts salience-0 matches

export interface CandidateInput {
  slug: string;
  source_id: string;
  title: string;
  type: PageType;
  raw_match: number;
  days_since_effective: number | null;
  salience_raw: number | null;
}

/**
 * Pure ranking function. Exported for tests; the CLI/MCP path calls
 * findExperts() which adds the search step.
 *
 * Inputs are pre-fetched candidates with their raw_match + recency +
 * salience signals; output is the same set with computed final scores
 * and full factor breakdown for --explain.
 */
export function rankCandidates(
  candidates: CandidateInput[],
  limit: number = DEFAULT_LIMIT,
): Array<Omit<WhoknowsResult, 'match' | 'match_by'>> {
  const ranked = candidates.map((c) => {
    // expertise: sub-linear via log(1 + raw_match). raw_match comes from
    // hybridSearch's score, which is already RRF + source-boost-adjusted.
    // Clamp to 0 to defend against negative-score producers; log(1+0)=0.
    const safeRaw = Math.max(0, Number.isFinite(c.raw_match) ? c.raw_match : 0);
    const expertise = Math.log1p(safeRaw);

    // recency_decay: exp(-days/180). Floor at 0.1 so cold-start (no
    // effective_date) people don't multiplicative-zero out.
    let recency_decay: number;
    if (c.days_since_effective == null || !Number.isFinite(c.days_since_effective)) {
      recency_decay = RECENCY_FLOOR;
    } else {
      const days = Math.max(0, c.days_since_effective);
      recency_decay = Math.exp(-days / RECENCY_HALF_LIFE_DAYS);
    }
    const recency_factor = Math.max(RECENCY_FLOOR, recency_decay);

    // salience: additive lift [1.0, 1.15]. Missing/NaN → 0 (factor 1.0, no penalty and no free lift over salience 0).
    let salience = c.salience_raw == null ? SALIENCE_NEUTRAL : c.salience_raw;
    if (!Number.isFinite(salience)) salience = SALIENCE_NEUTRAL;
    salience = Math.min(1, Math.max(0, salience));
    const salience_factor = 1 + SALIENCE_LIFT_WEIGHT * salience;

    const score = expertise * recency_factor * salience_factor;

    return {
      slug: c.slug,
      source_id: c.source_id,
      title: c.title,
      type: c.type,
      score: Number.isFinite(score) ? score : 0,
      factors: {
        expertise,
        recency_decay,
        recency_factor,
        salience,
        salience_factor,
        days_since_effective: c.days_since_effective,
        raw_match: c.raw_match,
      },
    };
  });

  // Sort by score DESC; tie-break by slug alphabetical for determinism.
  ranked.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return a.slug.localeCompare(b.slug);
  });

  return ranked.slice(0, Math.max(1, limit));
}

/**
 * Public entrypoint. Searches, fetches per-candidate signals,
 * applies the locked ranking spec, returns top-K.
 */
export async function findExperts(
  engine: BrainEngine,
  opts: WhoknowsOpts,
): Promise<WhoknowsResult[]> {
  const types = opts.types ?? DEFAULT_TYPES;
  const limit = opts.limit ?? DEFAULT_LIMIT;
  const innerLimit = Math.max(limit * 10, 50);

  let searchMeta: HybridSearchMeta | undefined;

  // 1. Hybrid search with SQL-level types filter (v0.33 typeFilter parameter).
  //    Disable salience + recency boosts in hybridSearch — we apply our own
  //    locked formula on top of the raw relevance score.
  //    v0.34.1 (#861, D3): thread source-scope so an authenticated MCP
  //    client only ranks experts within its accessible sources.
  const results: SearchResult[] = await hybridSearch(engine, opts.topic, {
    ...INTERNAL_BREADTH_SEARCH_OPTS,
    types,
    limit: innerLimit,
    salience: 'off',
    recency: 'off',
    sourceId: opts.sourceId,
    sourceIds: opts.sourceIds,
    excludePrivate: opts.excludePrivate,
    requireSafeChunks: opts.requireSafeChunks,
    takesHoldersAllowList: opts.takesHoldersAllowList,
    onMeta: (meta) => { searchMeta = meta; opts.onMeta?.(meta); },
  });

  if (results.length === 0) return [];

  // 2. Dedup to one row per (slug, source_id) — hybridSearch already does
  //    chunk-grain dedup, but defend against duplicates from cross-source
  //    fan-out by taking max raw_match per composite key.
  const byKey = new Map<string, SearchResult>();
  const rowsByKey = new Map<string, SearchResult[]>();
  for (const r of results) {
    const key = `${r.source_id ?? 'default'}::${r.slug}`;
    rowsByKey.set(key, [...(rowsByKey.get(key) ?? []), r]);
    const prev = byKey.get(key);
    if (!prev || r.score > prev.score) byKey.set(key, r);
  }
  const candidates = Array.from(byKey.values());

  // 3. Enrich by exact page identity, then recheck admission. Salience is an
  // optional ranking signal; dates also prove the current page is readable.
  const refs = candidates.map((c) => ({
    slug: c.slug,
    source_id: c.source_id ?? 'default',
  }));
  const salienceMap = await engine.getSalienceScores(refs, opts).catch((e: unknown) => {
    rethrowCapabilityRefusal(e);
    return new Map<string, number>();
  });
  // Admission must happen AFTER optional work: that work can race a source or
  // visibility edit. This read is required for trusted local callers too.
  const dateMap = await engine.getEffectiveDates(refs, opts);

  // 4. Build the ranking-function input shape.
  const now = Date.now();
  const inputs = candidates.filter(c => dateMap.has(`${c.source_id ?? 'default'}::${c.slug}`)).map((c) => {
    const sourceId = c.source_id ?? 'default';
    const key = `${sourceId}::${c.slug}`;
    const salienceRaw = salienceMap.get(key);
    // Salience scores from getSalienceScores are emotional_weight × 5 +
    // ln(1+take_count); they're unbounded, not 0..1. Normalize by clamping
    // to [0, 1] via a tanh-ish squash: ratio = score / (1 + score).
    const salienceNormalized =
      salienceRaw == null || !Number.isFinite(salienceRaw) || salienceRaw < 0
        ? null
        : salienceRaw / (1 + salienceRaw);
    const dateObj = dateMap.get(key);
    let daysSinceEffective: number | null = null;
    if (dateObj instanceof Date && Number.isFinite(dateObj.getTime())) {
      daysSinceEffective = (now - dateObj.getTime()) / 86_400_000;
      if (daysSinceEffective < 0) daysSinceEffective = 0;
    }
    return {
      slug: c.slug,
      source_id: sourceId,
      title: c.title,
      type: c.type,
      raw_match: c.score,
      days_since_effective: daysSinceEffective,
      salience_raw: salienceNormalized,
    };
  });

  // 5. Rank, then list only the strong matches, or the closest weak ones when there are none.
  // Both come from `inputs`, which holds only pages the caller may read, so no count includes a hidden page.
  const similarityFloor = await similarityFloorFor(engine, searchMeta);
  const rowsOf = (r: { source_id: string; slug: string }) => rowsByKey.get(`${r.source_id}::${r.slug}`) ?? [];
  const ranked: WhoknowsResult[] = rankCandidates(inputs, inputs.length).map((r) => {
    const match_by = strongExpertMatch(rowsOf(r), similarityFloor);
    return { ...r, match: match_by ? 'strong' : 'weak', match_by };
  });
  const strong = ranked.filter((r) => r.match === 'strong');
  // Weak pages go by closeness to the topic alone: recency must not push out the page nearest to it.
  const weak = ranked.filter((r) => r.match === 'weak')
    .map((r) => ({ r, reranked: expertRerankScore(rowsOf(r)) ?? -1 }))
    .sort((a, b) => b.reranked - a.reranked || b.r.factors.raw_match - a.r.factors.raw_match)
    .map(({ r }) => r);
  const listed = strong.length > 0
    ? strong.slice(0, Math.max(1, limit))
    : weak.slice(0, Math.min(MAX_WEAK_EXPERTS, Math.max(1, limit)));
  const weakListed = strong.length > 0 ? 0 : listed.length;
  opts.onMatches?.({
    strong: strong.length,
    weak_listed: weakListed,
    weak_left_out: weak.length - weakListed,
    search_capped: results.length >= innerLimit,
  });
  return listed;
}

/** The similarity line of the column the search read; null when its model was not measured or an image arm took part. */
async function similarityFloorFor(engine: BrainEngine, meta: HybridSearchMeta | undefined): Promise<number | null> {
  if (!meta?.vector_enabled || meta.image_arm) return null;
  const fileConfig = tryLoadConfig() ?? ({ engine: engine.kind } as GBrainConfig);
  const config = await loadConfigWithEngine(engine, fileConfig).catch((e: unknown) => { // silent-read-ok: the file config answers instead
    rethrowCapabilityRefusal(e);
    return null;
  }) ?? fileConfig;
  const column = resolveEmbeddingColumn(undefined, config);
  if (column.name !== meta.embedding_column) return null;
  // A column without a recorded model is searched with the gateway's, so that is the model its similarities come from.
  return expertSimilarityFloor(column.embeddingModel || getEmbeddingModel(), column.dimensions);
}

// ---------------- CLI dispatch ----------------

interface CliOpts {
  topic: string;
  limit?: number;
  explain?: boolean;
  json?: boolean;
}

function parseArgs(args: string[]): CliOpts | { help: true } | { error: string } {
  const opts: Partial<CliOpts> = {};
  const positional: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--help' || a === '-h') return { help: true };
    if (a === '--json') { opts.json = true; continue; }
    if (a === '--explain') { opts.explain = true; continue; }
    if (a === '--limit') {
      const n = parseInt(args[++i] ?? '', 10);
      if (Number.isFinite(n) && n > 0) opts.limit = n;
      continue;
    }
    if (a?.startsWith('--')) continue; // ignore unknown flags
    if (typeof a === 'string') positional.push(a);
  }
  if (positional.length === 0) return { error: 'topic argument required' };
  opts.topic = positional.join(' ');
  return opts as CliOpts;
}

const HELP = `Usage: gbrain whoknows <topic> [options]

Ask your brain who knows about a topic. Returns ranked person/company
pages by expertise depth, relationship recency, and salience.

Lists the people and companies whose pages clearly support the topic and says
how many weaker matches it left out. When nobody clearly matches, it says so
and lists up to 3 of the closest pages, each marked weak. An empty list means
the search found nobody at all.

Options:
  --limit N           Max results (default 5)
  --explain           Show the ranking factor breakdown per result
  --json              JSON output for agents
  --help, -h          Show this help

Examples:
  gbrain whoknows "lab automation"
  gbrain whoknows fintech compliance --explain
  gbrain whoknows "ai agents" --limit 10 --json
`;

export async function runWhoknows(
  engine: BrainEngine,
  args: string[],
): Promise<void> {
  const parsed = parseArgs(args);
  if ('help' in parsed) {
    console.log(HELP);
    return;
  }
  if ('error' in parsed) {
    if (args.includes('--json')) {
      const { exitCliError, usageError } = await import('../cli/cli-error.ts');
      exitCliError(usageError(`gbrain whoknows: ${parsed.error}`, 'Pass the topic as the positional argument, e.g. gbrain whoknows "lab automation" --json.'), 'whoknows', { json: true });
    }
    console.error(`gbrain whoknows: ${parsed.error}`);
    console.error(HELP);
    process.exit(2);
    return;
  }

  // Thin-client routing (v0.31.1): route through the remote `find_experts`
  // MCP op when this install has no local brain.
  let results: WhoknowsResult[];
  let notice: string | null = null;
  const cfg = tryLoadConfig();
  if (isThinClient(cfg)) {
    const raw = await callRemoteTool(cfg!, 'find_experts', {
      topic: parsed.topic,
      limit: parsed.limit,
      explain: parsed.explain,
    }, { timeoutMs: 30_000 });
    results = unpackToolResult<WhoknowsResult[]>(raw);
    const why = extractNotices(raw).find((n) => n.code === EXPERT_MATCHES_NOTICE)?.why;
    notice = typeof why === 'string' ? why : null;
  } else {
    const localOpts = await resolveLocalExpertOpts(engine, { rethrowPackRefusal: true });
    results = await findExperts(engine, {
      topic: parsed.topic,
      limit: parsed.limit,
      explain: parsed.explain,
      ...localOpts,
      onMatches: (summary) => { notice = expertMatchNotice(summary); },
    });
  }

  if (parsed.json) {
    console.log(JSON.stringify(results, null, 2));
    if (notice) console.error(notice);
    return;
  }

  if (results.length === 0) {
    console.log(`(no person or company pages match "${parsed.topic}")`);
    return;
  }

  if (notice) console.log(`${notice}\n`);

  // Human format: rank | score | type | slug — title
  const manySources = new Set(results.map((r) => r.source_id)).size > 1;
  const header = `${pad('#', 3)} ${pad('score', 7)} ${pad('type', 8)} slug — title`;
  console.log(header);
  console.log('-'.repeat(Math.min(80, header.length)));
  results.forEach((r, i) => {
    const score = r.score.toFixed(3);
    console.log(
      `${pad(String(i + 1), 3)} ${pad(score, 7)} ${pad(r.type, 8)} ${manySources ? `[${r.source_id}] ` : ''}${r.slug} — ${r.title}${r.match === 'weak' ? ' (weak match)' : ''}`,
    );
    if (parsed.explain) {
      const f = r.factors;
      const days = f.days_since_effective == null ? 'cold' : f.days_since_effective.toFixed(0);
      console.log(
        `      expertise=${f.expertise.toFixed(3)} (raw=${f.raw_match.toFixed(3)}) ` +
          `recency=${f.recency_factor.toFixed(3)} (${days}d) ` +
          `salience=${f.salience.toFixed(3)} → factor=${f.salience_factor.toFixed(3)}` +
          (r.match_by ? ` matched by ${r.match_by}` : ''),
      );
    }
  });
}

/**
 * Resolve real merged config, active-pack expert types, and read-policy source
 * scope for trusted local CLI/eval callers so they match MCP `find_experts` (#10462).
 */
export async function resolveLocalExpertOpts(
  engine: BrainEngine,
  opts: { rethrowPackRefusal?: boolean } = {},
): Promise<Omit<WhoknowsOpts, 'topic' | 'limit' | 'explain' | 'onMeta' | 'onMatches'>> {
  const [{ resolveSourceWithTier, localFederatedSourceIds }, { readPolicyOpts, localFederatedScope }, { loadActivePackBestEffort, expertTypesFromPack }] = await Promise.all([
    import('../core/source-resolver.ts'),
    import('../core/ops/context.ts'),
    import('../core/schema-pack/index.ts'),
  ]);
  const baseCfg = tryLoadConfig() ?? ({ engine: engine.kind } as GBrainConfig);
  const config = MERGED_CONFIG_BY_ENGINE.get(engine)
    ?? (await loadConfigWithEngine(engine, baseCfg).catch(() => baseCfg))
    ?? baseCfg;
  const resolved = await resolveSourceWithTier(engine, null);
  const ctx: OperationContext = {
    engine,
    config,
    logger: console,
    dryRun: false,
    remote: false,
    sourceId: resolved.source_id,
    localFederatedSourceIds: await localFederatedSourceIds(engine, resolved.source_id, resolved.tier),
  };
  const pack = await loadActivePackBestEffort(ctx, opts.rethrowPackRefusal ? { rethrowRefusal: true } : undefined);
  const types = pack ? (expertTypesFromPack(pack.manifest) as PageType[]) : [];
  const scope = await readPolicyOpts(ctx, localFederatedScope(ctx));
  return { types, ...scope };
}

function pad(s: string, n: number): string {
  return s.length >= n ? s : s + ' '.repeat(n - s.length);
}
