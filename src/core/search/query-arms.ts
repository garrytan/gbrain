/**
 * The facts arm of `search` and `query` (`prepareFactsArm`, `applySearchFacts`) and
 * the `query` op's post-retrieval arms, applied after hybrid search and the
 * declared-name fan-out, before the CRAG grade: entity anchoring
 * (`search.entity_anchoring`, default off, search/entity-anchor.ts), fact
 * source pages (`search.fact_source_pages`, default off) and then the facts
 * arm (`search.query_facts_arm`, default on, search/facts-arm.ts), or in its
 * place, for a query whose caller passed a token budget, the facts block
 * (`search.query_facts_block`, default on; the no-budget evidence plan's
 * implicit budget does not count, #8411) or, with a temporal cue, the
 * temporal fact reserve (`search.temporal_fact_reserve`, default off). With
 * all off the rows pass through unchanged; the facts block is checked first, so
 * turning it off restores the temporal reserve or the facts arm.
 */
import type { BrainEngine } from '../engine.ts';
import type { PageReadScope, SearchResult } from '../types.ts';
import { anchorOpResults } from './entity-anchor.ts';
import { applyFactsArm, applyFactsBlock, applyFactSourcePages, applyTemporalFactReserve, factsArmRead, type FactsArmRead, factSourcePagesEnabled, hasTemporalCue, queryFactsArmEnabled, queryFactsBlockEnabled, temporalFactReserveEnabled } from './facts-arm.ts';
import { type StageTimer, UNTIMED } from './stage-timings.ts';
import { filterExcludedRows, type ParsedQueryOperators } from './query-operators.ts';

type ArmScope = PageReadScope & { filtered: boolean; evidencePlan: boolean; evidenceBudget?: number; remote: boolean; operators?: ParsedQueryOperators };
type ArmRunScope = ArmScope & { queryEmbedding: Float32Array | null; rowCap: () => Promise<number>; timer?: StageTimer; facts?: FactsArmRead | null };

const hasBound = (v: unknown) => typeof v === 'string' ? v.trim() !== '' : Boolean(v);
/** A page, type, date, language or symbol filter: saved facts carry none of these, so no facts are added. */
const factsFiltered = (p: Record<string, unknown>, scope: ArmScope) =>
  Boolean(p.offset || scope.filtered || hasBound(p.since) || hasBound(p.until) || p.lang || p.symbol_kind || p.near_symbol);

const callerTokenBudget = (p: Record<string, unknown>, scope: ArmScope) => !scope.evidencePlan && typeof p.token_budget === 'number' ? p.token_budget : undefined;

/** Which facts stage the request gets: `query`'s facts block or temporal reserve under a token budget, else the facts arm. */
async function factsLane(engine: BrainEngine, p: Record<string, unknown>, query: string, scope: ArmScope, op: 'search' | 'query'): Promise<'block' | 'reserve' | 'arm' | null> {
  if (factsFiltered(p, scope)) return null;
  const budget = op === 'search' ? undefined : scope.evidencePlan ? scope.evidenceBudget : callerTokenBudget(p, scope);
  const callerBudget = typeof p.token_budget === 'number' && p.token_budget > 0;
  if (budget && callerBudget && await queryFactsBlockEnabled(engine)) return 'block';
  if (budget && hasTemporalCue(query) && await temporalFactReserveEnabled(engine)) return 'reserve';
  return await queryFactsArmEnabled(engine) ? 'arm' : null;
}

/**
 * The facts arm's read for this request, or null when the arm will not run. The caller starts it with the query
 * embedding and passes `riders` to hybrid search, so the facts are read and scored beside the pages.
 */
export async function prepareFactsArm(engine: BrainEngine, p: Record<string, unknown>, query: string, scope: ArmScope, op: 'search' | 'query'): Promise<FactsArmRead | null> {
  return await factsLane(engine, p, query, scope, op) === 'arm' ? factsArmRead(engine, query, scope, op === 'search') : null;
}

/** `search`: the closest-facts row over the page rows, when `prepareFactsArm` found the arm on. */
export async function applySearchFacts(engine: BrainEngine, p: Record<string, unknown>, query: string, results: SearchResult[], scope: ArmRunScope): Promise<SearchResult[]> {
  if (!scope.facts) return results;
  return (scope.timer ?? UNTIMED).stage('facts_arm', () => applyFactsArm(engine, query, results, armOpts(p, scope)));
}

const armOpts = (p: Record<string, unknown>, scope: ArmRunScope) => ({ sourceId: scope.sourceId, sourceIds: scope.sourceIds, remote: scope.remote, minTrust: scope.minTrust, suppressFlagged: scope.suppressFlagged,
  queryEmbedding: scope.queryEmbedding, rowCap: scope.rowCap, readScope: scope, tokenBudget: callerTokenBudget(p, scope), operators: scope.operators, ...(scope.facts ? { read: scope.facts } : {}) });

export async function applyQueryArms(engine: BrainEngine, p: Record<string, unknown>, query: string, results: SearchResult[], scope: ArmRunScope): Promise<SearchResult[]> {
  const timer = scope.timer ?? UNTIMED;
  const rawAnchored = await timer.stage('anchoring', () => anchorOpResults(engine, p, query, results, scope));
  const anchored = scope.operators?.hasExclusions ? filterExcludedRows(rawAnchored, scope.operators) : rawAnchored;
  return timer.stage('facts_arm', () => applyFactsStage(engine, p, query, anchored, scope));
}

async function applyFactsStage(engine: BrainEngine, p: Record<string, unknown>, query: string, anchored: SearchResult[], scope: ArmRunScope): Promise<SearchResult[]> {
  if (factsFiltered(p, scope)) return anchored;
  const opts = armOpts(p, scope);
  const pages = await factSourcePagesEnabled(engine) ? await applyFactSourcePages(engine, query, anchored, opts) : anchored;
  const lane = scope.facts ? 'arm' : await factsLane(engine, p, query, scope, 'query');
  if (lane === 'arm') return applyFactsArm(engine, query, pages, opts);
  const budget = scope.evidencePlan ? scope.evidenceBudget : opts.tokenBudget;
  if (!lane || !budget) return pages;
  return lane === 'block' ? applyFactsBlock(engine, query, pages, { ...opts, budget }) : applyTemporalFactReserve(engine, query, pages, { ...opts, budget });
}
