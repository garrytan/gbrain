/**
 * The `rank_entities` read pair (engine-sql/graph-rank.ts statements) as engine-member wrappers: the ranked rows under
 * a `timeoutMs` statement deadline, and one source's remote coverage under the same bound.
 *
 * Split from cli-reads-ops.ts so the slim OpenClaw context-engine read path keeps cli-reads-ops without the ranking
 * statements: those read `pages.ts` staleness (`staleForExtractionSql`), whose module drags server-only writers into
 * the standalone plugin bundle. The statements and their parameters are unchanged; only their wrapper's home moved.
 */
import { rankCoverageStatement, rankEntitiesStatement, type RankCoverageStatementOpts, type RankEntitiesStatementOpts, type RankEntityRow } from './graph-rank.ts';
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
