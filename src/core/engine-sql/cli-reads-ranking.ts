/** Ranking and identity read statements; kept out of the shared fence-overlay import closure used by OpenClaw. */
import { rankCoverageStatement, rankEntitiesStatement, type RankCoverageStatementOpts, type RankEntitiesStatementOpts, type RankEntityRow } from './graph-rank.ts';
import { exactIdentityStatement, type ExactIdentityRow, type ExactIdentityStatementOpts } from './exact-identity.ts';
import type { EngineRawRead } from './cli-reads-ops.ts';

/** rank_entities: the ranked rows (engine-sql/graph-rank.ts) under a `timeoutMs` statement deadline. */
export async function rankEntities(raw: EngineRawRead, opts: RankEntitiesStatementOpts, timeoutMs: number): Promise<RankEntityRow[]> {
  const { text, params } = rankEntitiesStatement(opts);
  return raw<RankEntityRow>(text, params, { timeoutMs });
}

/** One source's remote rank coverage: a readable page still owes link extraction, or (with mention types) a mention pass. */
export interface RankCoverageRow { link_behind: boolean; mention_due: boolean }

/** rank_entities' remote coverage for one source (engine-sql/graph-rank.ts `rankCoverageStatement`) under a `timeoutMs` statement deadline. */
export async function readRankCoverage(raw: EngineRawRead, opts: RankCoverageStatementOpts, timeoutMs: number): Promise<RankCoverageRow> {
  const { text, params } = rankCoverageStatement(opts);
  const [row] = await raw<RankCoverageRow>(text, params, { timeoutMs });
  return { link_behind: row?.link_behind === true, mention_due: row?.mention_due === true };
}

/** whois: the title, slug-basename, alias and email candidates (engine-sql/exact-identity.ts). */
export async function listExactIdentityCandidates(raw: EngineRawRead, opts: ExactIdentityStatementOpts): Promise<ExactIdentityRow[]> {
  const { text, params } = exactIdentityStatement(opts);
  return raw<ExactIdentityRow>(text, params);
}

