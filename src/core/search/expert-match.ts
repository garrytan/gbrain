/**
 * Does a page clearly support the topic asked of whoknows / find_experts?
 *
 * Search always returns its nearest pages, so a row on its own is not a reason
 * to name someone. A page is a strong match when it holds all the topic's
 * words, or the reranker scores it at or above `EXPERT_RERANK_FLOOR`, or, when
 * the reranker gave it no score, its similarity reaches the line measured for
 * the embedding model. Every other page is a weak match. A missing reranker
 * score is not a low one: such a page is judged by its similarity.
 */
import type { SearchResult } from '../types.ts';

export type ExpertMatchBy = 'words' | 'reranker' | 'similarity';

/** Measured with voyage:rerank-3-lite, the default reranker. */
export const EXPERT_RERANK_FLOOR = 0.45;

/** Weak matches listed when nobody matches strongly. */
export const MAX_WEAK_EXPERTS = 3;

/**
 * The lowest similarity above every page of a topic nobody supports, on 40
 * made-up people and company pages with 142 topics. It moves with the model and
 * the vector width, so any other model or width has no line and never matches
 * on similarity.
 */
const SIMILARITY_FLOORS: Readonly<Record<string, { dimensions: number; floor: number }>> = {
  'openai:text-embedding-3-large': { dimensions: 1536, floor: 0.40 },
  'openai:text-embedding-3-small': { dimensions: 1536, floor: 0.37 },
  'voyage:voyage-4-large': { dimensions: 1024, floor: 0.38 },
  'voyage:voyage-4': { dimensions: 1024, floor: 0.50 },
  'voyage:voyage-4-lite': { dimensions: 1024, floor: 0.51 },
  'voyage:voyage-3.5': { dimensions: 1024, floor: 0.53 },
  'google:gemini-embedding-001': { dimensions: 768, floor: 0.60 },
  'google:gemini-embedding-2': { dimensions: 768, floor: 0.70 },
};

/** The similarity line for an embedding model at a vector width; null when it was not measured. */
export function expertSimilarityFloor(model: string | undefined, dimensions: number | undefined): number | null {
  const measured = model !== undefined && Object.hasOwn(SIMILARITY_FLOORS, model) ? SIMILARITY_FLOORS[model] : undefined;
  return measured && measured.dimensions === dimensions ? measured.floor : null;
}

type MatchRow = Pick<SearchResult, 'keyword_hit' | 'keyword_relaxed' | 'rerank_score' | 'rerank_score_kind' | 'cosine' | 'modality'>;

/** The page's best calibrated reranker score; null when the reranker scored none of its rows. */
export function expertRerankScore(rows: readonly MatchRow[]): number | null {
  const scores = rows.filter(r => Number.isFinite(r.rerank_score) && r.rerank_score_kind !== 'rubric').map(r => r.rerank_score!);
  return scores.length > 0 ? Math.max(...scores) : null;
}

/** What makes a page a strong match, judged over all of its rows; null when it is a weak one. */
export function strongExpertMatch(rows: readonly MatchRow[], similarityFloor: number | null): ExpertMatchBy | null {
  if (rows.some(r => r.keyword_hit === true && r.keyword_relaxed !== true)) return 'words';
  const rerankScore = expertRerankScore(rows);
  if (rerankScore !== null) return rerankScore >= EXPERT_RERANK_FLOOR ? 'reranker' : null;
  if (similarityFloor === null) return null;
  return rows.some(r => r.modality !== 'image' && Number.isFinite(r.cosine) && r.cosine! >= similarityFloor) ? 'similarity' : null;
}

export interface ExpertMatchSummary {
  strong: number;
  weak_listed: number;
  weak_left_out: number;
  /** The search stopped at its row limit, so more weak matches may exist. */
  search_capped: boolean;
}

/** One line on what the list leaves out, for the MCP notice and the local command alike; null when it leaves out nothing. */
export function expertMatchNotice(s: ExpertMatchSummary): string | null {
  const leftOut = s.weak_left_out === 0 ? '' : `${s.search_capped ? 'At least ' : ''}${s.weak_left_out} weaker ${s.weak_left_out === 1 ? 'match was' : 'matches were'} left out.`;
  if (s.strong > 0) return leftOut || null;
  if (s.weak_listed === 0) return null;
  const closest = s.weak_listed === 1 ? 'The closest page is listed and marked weak.' : `The ${s.weak_listed} closest pages are listed and marked weak.`;
  return `Nobody clearly matches. ${closest}${leftOut ? ` ${leftOut}` : ''}`;
}
