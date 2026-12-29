/**
 * explain-target.ts — "why is this page missing from my results?"
 *
 * A `TargetTrace` rides one hybridSearch call (HybridSearchOpts.explainTarget)
 * and records, at each pipeline stage, whether the target page was present
 * and at what rank: every retrieval arm instance, the keyword arm before and
 * after relaxed-row demotion, fusion, dedup, rerank, return sizing (autocut,
 * adaptive return, identity tiers, relational evidence slot), the limit slice,
 * the token budget and the remote page cap. `diagnoseTrace` turns those observations into one
 * state — retrieved / dropped / reinjected / not_retrieved / not_recorded —
 * naming the first stage that lost the page. It never claims a cause it did
 * not observe: boost stages only re-order (they are reported through
 * score_details, never as a drop), and a stage the path never ran is absent
 * from the observations rather than guessed.
 *
 * When no arm retrieved the page, `probeTarget` runs ONE read under the
 * caller's read policy to tell "not indexed" from "not retrieved". A page the
 * caller cannot read and a page that does not exist return the same
 * `target_not_found_or_not_visible`, so the diagnosis never leaks existence.
 *
 * Tracking runs only when a target is set; normal searches pay nothing.
 */

import type { BrainEngine } from '../engine.ts';
import type { SearchResult, PageReadPolicy } from '../types.ts';
import type { Action, Effect } from '../agent-output.ts';
import { belowSafeChunkFence } from './safe-chunks.ts';

export interface ExplainTargetRef {
  slug: string;
  /** Required when the slug exists in more than one readable source. */
  sourceId?: string;
}

export interface TargetObservation {
  /** Pipeline stage, or `arm:<instance>` for one retrieval arm's list. */
  stage: string;
  present: boolean;
  /** 1-based rank within that stage's list when present. */
  rank?: number;
  /** The row matched only some of the query's words (`keyword_relaxed`, the any-word retry). */
  relaxed?: true;
}

export class TargetTrace {
  readonly observations: TargetObservation[] = [];
  constructor(readonly target: ExplainTargetRef) {}

  matches(r: SearchResult): boolean {
    if (r.slug !== this.target.slug) return false;
    return this.target.sourceId === undefined || (r.source_id ?? 'default') === this.target.sourceId;
  }

  /** Record presence (page-level: the first matching row's rank) in one stage's list. */
  observe(stage: string, rows: readonly SearchResult[]): void {
    const i = rows.findIndex(r => this.matches(r));
    this.observations.push(i >= 0 ? { stage, present: true, rank: i + 1, ...(rows[i].keyword_relaxed === true ? { relaxed: true as const } : {}) } : { stage, present: false });
  }

  arms(): TargetObservation[] {
    return this.observations.filter(o => o.stage.startsWith('arm:'));
  }

  last(stage: string): TargetObservation | undefined {
    for (let i = this.observations.length - 1; i >= 0; i--) if (this.observations[i].stage === stage) return this.observations[i];
    return undefined;
  }
}

/** The ordered post-arm stages a target can be lost at, with the code each loss maps to. */
const LOSS_STAGES: ReadonlyArray<{ stage: string; code: string; why: string }> = [
  { stage: 'fused', code: 'target_dropped_relaxed_keyword', why: 'Only the relaxed (OR-of-terms) match found the page, and it holds too little of the question to vote while the semantic arm is healthy.' },
  { stage: 'deduped', code: 'target_dropped_dedup', why: 'Result dedup removed the page (per-page chunk cap, near-duplicate text, or type-diversity cap) in favor of a higher-ranked row.' },
  { stage: 'reranked', code: 'target_dropped_rerank', why: 'The page fell out during reranking.' },
  { stage: 'return_pool', code: 'target_dropped_return_sizing', why: 'Return sizing cut the page: autocut found a relevance cliff above it, or adaptive return sizing trimmed the tail.' },
  { stage: 'limit_slice', code: 'target_beyond_limit', why: 'The page ranked below the requested result limit (or before the offset).' },
  { stage: 'token_budget', code: 'target_dropped_token_budget', why: 'The token budget filled before the page was reached.' },
  { stage: 'page_cap', code: 'target_dropped_page_cap', why: 'The operator\'s page cap (search.remote_page_cap) left the page out: a remote call without `limit` keeps the pages that match the whole query and fills up to the cap with the best of the others.' },
];

export type TargetState = 'retrieved' | 'dropped' | 'reinjected' | 'not_retrieved' | 'not_recorded';

export interface ExplainTargetDiagnosis {
  target: { slug: string; source_id?: string };
  state: TargetState;
  code: string;
  why: string;
  /** 1-based rank in the returned rows, when returned. */
  rank?: number;
  /** Arm instances that retrieved the page, with their 1-based list rank. */
  arms: Array<{ arm: string; rank: number; relaxed?: true }>;
  /** The stage that last held the page, and the first that lost it. */
  last_seen?: TargetObservation;
  lost_at?: string;
  /** Rank the page held at the last stage that had it (for limit retries). */
  last_rank?: number;
  stages: TargetObservation[];
  fix?: Action;
}

function armsOf(trace: TargetTrace): ExplainTargetDiagnosis['arms'] {
  return trace.arms().filter(o => o.present).map(o => ({ arm: o.stage.slice(4), rank: o.rank!, ...(o.relaxed ? { relaxed: o.relaxed } : {}) }));
}

type Retry = { tool: 'search' | 'query'; arguments: Record<string, unknown> };

/** A complete retry: the MCP call and the CLI argv for the same arguments (#7192: a fix always names its command). */
function retryAction(tool: 'search' | 'query', args: Record<string, unknown>, why: string, consent: Effect[] = []): Action {
  const { json, ...mcpArgs } = args;
  const argv = ['gbrain', tool, String(args.query ?? '')];
  for (const [key, value] of Object.entries(mcpArgs)) {
    if (key === 'query' || value === undefined || value === null) continue;
    const flag = key.replace(/_/g, '-');
    if (typeof value === 'object') argv.push(`--${flag}`, JSON.stringify(value));
    else if (typeof value === 'boolean') argv.push(value ? `--${flag}` : `--no-${flag}`);
    else argv.push(`--${flag}`, String(value));
  }
  if (json === true) argv.push('--json');
  return { mcp: { tool, arguments: mcpArgs }, argv, consent, actor: 'agent', requires_exclusive: false, why };
}

/** Recall-affecting arm failures on this call, as one clause (#7171): an arm that did not answer is not evidence of absence. */
function degradedClause(degraded: ReadonlyArray<{ stage?: string; reason?: string }> | undefined): string {
  const arms = (degraded ?? []).filter(d => /_arm_failed$|^embed_(timeout|unavailable)$/.test(d.stage ?? ''))
    .map(d => `${d.stage}${d.reason ? ` (${d.reason})` : ''}`);
  return arms.length ? ` On this call ${arms.join(', ')}, so that arm returned nothing.` : '';
}

/**
 * Turn the observations into one state. `returned` is the final row list the
 * caller receives. `retry` holds the original search arguments so every fix
 * is a complete call.
 */
export function diagnoseTrace(
  trace: TargetTrace,
  returned: readonly SearchResult[],
  retry: Retry,
  degraded?: ReadonlyArray<{ stage?: string; reason?: string }>,
): ExplainTargetDiagnosis {
  const target = { slug: trace.target.slug, ...(trace.target.sourceId ? { source_id: trace.target.sourceId } : {}) };
  const stages = trace.observations;
  const arms = armsOf(trace);
  const getPage: Action = {
    mcp: { tool: 'get_page', arguments: { slug: trace.target.slug, ...(trace.target.sourceId ? { source_id: trace.target.sourceId } : {}) } },
    argv: ['gbrain', 'get', trace.target.slug],
    consent: [], actor: 'agent', requires_exclusive: false,
    why: 'Read the page directly; search ranking does not limit a direct read.',
  };
  const idx = returned.findIndex(r => trace.matches(r));
  if (idx >= 0) {
    const reinjected = stages.some(o => o.stage === 'reranked' && !o.present) && trace.last('return_pool')?.present === true;
    const promotedFrom = returned[idx]?.supersession_promoted_from;
    const promotedSuffix = promotedFrom
      ? ` It was promoted via the supersession chain from superseded ancestor ${promotedFrom}.`
      : '';
    return reinjected
      ? { target, state: 'reinjected', code: 'target_reinjected', rank: idx + 1, arms, stages,
          why: `The page was cut earlier and put back on page 1 by the relational evidence slot or an identity tier (exact slug/title, declared alias).${promotedSuffix}` }
      : { target, state: 'retrieved', code: 'target_returned', rank: idx + 1, arms, stages,
          why: `The page is result #${idx + 1}; score_details on that row shows how its score was formed.${promotedSuffix}${returned[idx].keyword_fill === true ? ' It matched only some of the query\'s words, so it was added after the other results (keyword_fill: the keyless any-word fill).' : returned[idx].keyword_relaxed === true ? ' It matched only some of the query\'s words (keyword_relaxed: the any-word fallback).' : ''}` };
  }
  const into = returned.findIndex(r => r.collapsed?.some(c => c.slug === trace.target.slug && (trace.target.sourceId === undefined || (c.source_id ?? 'default') === trace.target.sourceId)));
  if (into >= 0) {
    const kept = returned[into];
    const reason = kept.collapsed!.find(c => c.slug === trace.target.slug)!.reason;
    return { target, state: 'retrieved', code: 'target_collapsed', rank: into + 1, arms, stages,
      why: `The page was folded into result #${into + 1} (${kept.source_id ?? 'default'}:${kept.slug}) as a ${reason}; that row lists it in \`collapsed\`. \`search.collapse false\` returns every copy.` };
  }
  if (stages.length === 0) {
    return { target, state: 'not_recorded', code: 'target_not_recorded', arms, stages,
      why: 'This search path did not record stage observations for the target.' };
  }
  if (arms.length === 0 && !trace.last('supersession_promote')?.present) {
    return { target, state: 'not_retrieved', code: 'target_not_retrieved', arms, stages,
      why: `No retrieval arm (semantic, keyword, title, relational) returned the page for this query.${degradedClause(degraded)}`,
      fix: retryAction('query', { ...retry.arguments, expand: true }, 'Expansion (one LLM call) recovers pages phrased differently from the question; or read the page directly with get_page.', ['paid']) };
  }
  // The page reached at least one arm: find the first post-arm stage that lost it.
  const keywordRaw = trace.last('arm:keyword_raw');
  const keyword = trace.last('arm:keyword');
  if (keywordRaw?.present && keyword && !keyword.present && arms.every(a => a.arm === 'keyword_raw')) {
    const loss = LOSS_STAGES[0];
    return { target, state: 'dropped', code: loss.code, why: loss.why, arms, stages, lost_at: 'fused', last_seen: keywordRaw, last_rank: keywordRaw.rank, fix: getPage };
  }
  let lastSeen: TargetObservation | undefined = trace.arms().filter(o => o.present).pop() ?? (trace.last('supersession_promote')?.present ? trace.last('supersession_promote') : undefined);
  for (const loss of LOSS_STAGES) {
    const o = trace.last(loss.stage);
    if (!o) continue;
    if (o.present) { lastSeen = o; continue; }
    const base = { target, state: 'dropped' as const, code: loss.code, why: loss.why, arms, stages, lost_at: loss.stage, last_seen: lastSeen, last_rank: lastSeen?.rank };
    if (loss.code === 'target_beyond_limit' && lastSeen?.rank) {
      const armRanks = arms.map(a => a.arm + ' #' + a.rank).join(', ');
      return { ...base, why: loss.why + ' It was #' + lastSeen.rank + ' after ranking' + (armRanks ? ' (arm ranks: ' + armRanks + ')' : '') + '.', fix: retryAction(retry.tool, { ...retry.arguments, limit: Math.min(100, lastSeen.rank + 5) }, `Repeat the same search with a limit that reaches rank ${lastSeen.rank}.`) };
    }
    if (loss.code === 'target_dropped_token_budget') {
      return { ...base, fix: retryAction(retry.tool, { ...retry.arguments, token_budget: 12000 }, 'Repeat the same search with a larger evidence token budget, or read the page directly with get_page.') };
    }
    if (loss.code === 'target_dropped_page_cap') {
      return { ...base, fix: retryAction(retry.tool, { ...retry.arguments, limit: Math.min(100, (lastSeen?.rank ?? 0) + 5) }, 'Repeat the same search with a limit: the page cap applies only to calls without one.') };
    }
    return { ...base, fix: getPage };
  }
  return { target, state: 'not_recorded', code: 'target_not_recorded', arms, stages, last_seen: lastSeen,
    why: 'The page reached the pipeline but the stage that removed it was not observed (evidence delivery or an output filter after the traced stages).', fix: getPage };
}

/**
 * The search returned the target, but an answer fitted to the agent's client holds only the rows `from` to `to`
 * (0-based, `to` excluded) of `rows`: a target outside them did not reach the reader. `callAt` gives the arguments
 * that start at a row.
 */
export function targetInPart(d: ExplainTargetDiagnosis | undefined, rows: ReadonlyArray<{ slug?: unknown; source_id?: unknown }>, from: number, to: number,
  tool: 'search' | 'query', callAt: (row: number) => Record<string, unknown>): ExplainTargetDiagnosis | undefined {
  if (!d?.rank || (d.state !== 'retrieved' && d.state !== 'reinjected')) return d;
  const { slug, source_id } = rows[d.rank - 1] ?? {};
  const at = rows.flatMap((r, i) => (r.slug === slug && r.source_id === source_id ? [i] : []));
  if (at.length === 0 || at.some(i => i >= from && i < to)) return d;
  const why = `The page is result #${at[0]! + 1}, and this part of the answer holds results ${from + 1}-${to}.`;
  return { ...d, state: 'dropped', code: 'target_in_other_part', lost_at: 'answer_size', last_rank: at[0]! + 1, rank: undefined, why,
    fix: retryAction(tool, callAt(at[0]!), 'The same search, from this page on.') };
}

/** One readable copy of the target page. */
export interface TargetProbeRow {
  source_id: string;
  chunks: number;
  /** Chunks with a vector; 0 with chunks > 0 means only the keyword and title arms can return the page. */
  embedded: number;
  current: boolean;
  chunker_version: number | null;
}

/** Every readable live copy of `slug` under the caller's policy (one typed read). */
export async function probeTarget(engine: Pick<BrainEngine, 'probeTargetRows'>, slug: string, policy: PageReadPolicy, chunkManifest = true): Promise<TargetProbeRow[]> {
  return engine.probeTargetRows(slug, policy, chunkManifest);
}

/**
 * Refine a `not_retrieved` diagnosis (or resolve the target before search)
 * from the probe. `requireSafeChunks` mirrors the remote read legs.
 */
export function diagnoseProbe(
  ref: ExplainTargetRef,
  rows: readonly TargetProbeRow[],
  opts: { requireSafeChunks: boolean; retry: Retry },
): ExplainTargetDiagnosis | null {
  const target = { slug: ref.slug, ...(ref.sourceId ? { source_id: ref.sourceId } : {}) };
  const scoped = ref.sourceId ? rows.filter(r => r.source_id === ref.sourceId) : rows;
  if (scoped.length === 0) {
    return { target, state: 'not_retrieved', code: 'target_not_found_or_not_visible', arms: [], stages: [],
      why: 'No page with this slug is readable by this caller in the searched sources: it may not exist, may be private, or may live in a source outside this search.',
      fix: { consent: [], actor: 'user', requires_exclusive: false, why: 'Ask the user whether the page exists and which source holds it; a private or out-of-scope page cannot be diagnosed from here.',
        user_message: `I could not find a readable page "${ref.slug}" in the searched sources. Does it exist, and in which source?` } };
  }
  if (scoped.length > 1) {
    return { target, state: 'not_retrieved', code: 'target_ambiguous', arms: [], stages: [],
      why: `The slug exists in ${scoped.length} readable sources (${scoped.map(r => r.source_id).join(', ')}); name one as source:slug.`,
      fix: retryAction(opts.retry.tool, { ...opts.retry.arguments, explain_target: `${scoped[0].source_id}:${ref.slug}` }, `Repeat with explain_target as <source>:${ref.slug}, source one of: ${scoped.map(r => r.source_id).join(', ')}.`) };
  }
  const row = scoped[0];
  const withSource = { ...target, source_id: row.source_id };
  if (row.chunks === 0) {
    return { target: withSource, state: 'not_retrieved', code: 'target_not_indexed', arms: [], stages: [],
      why: 'The page has no indexed chunks, so no search arm can return it.',
      fix: { argv: ['gbrain', 'doctor', '--json'], consent: [], actor: 'agent', requires_exclusive: false,
        why: 'Doctor reports pages missing chunks or embeddings and the command that re-indexes them.' } };
  }
  if (!row.current) {
    return { target: withSource, state: 'not_retrieved', code: 'target_projection_stale', arms: [], stages: [],
      why: 'The page changed and its searchable text has not been rebuilt yet; search reads only the current revision.',
      fix: { argv: ['gbrain', 'doctor', '--json'], consent: [], actor: 'agent', requires_exclusive: false,
        why: 'Doctor shows the projection backlog and whether a worker is draining it; retry the search after it catches up.' } };
  }
  if (row.embedded === 0) {
    return { target: withSource, state: 'not_retrieved', code: 'target_not_embedded', arms: [], stages: [],
      why: `None of the page's ${row.chunks} chunks has a vector (held from embedding or not embedded yet), so the semantic arm cannot return it; only an exact keyword or title match can.`,
      fix: { argv: ['gbrain', 'doctor', '--json'], consent: [], actor: 'agent', requires_exclusive: false,
        why: 'Doctor reports pages held from embedding or missing vectors and the command that embeds them.' } };
  }
  if (opts.requireSafeChunks && belowSafeChunkFence(row.chunker_version)) {
    return { target: withSource, state: 'not_retrieved', code: 'target_safe_chunks_uncertified', arms: [], stages: [],
      why: 'The page was indexed before the current safe-chunk format; remote reads withhold it until it is re-sealed.',
      fix: { argv: ['gbrain', 'repair', 'safe-chunks'], consent: [], actor: 'host_admin', requires_exclusive: false,
        why: 'The brain host operator re-seals older pages; the page becomes searchable remotely afterwards.' } };
  }
  return null;
}
