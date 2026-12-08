import type { ScoreDetails } from './explain-formatter.ts';

/** Caller-visible diagnostics emitted by search result projections. */
export interface SearchResultEvidence {
  /** 1-based read-projection line range of verified delivered evidence (omitted on unexpanded/fallback/unverified/redacted rows). */
  line_start?: number;
  line_end?: number;
  /** Per-row ranking breakdown, set by the `search`/`query` ops only when the caller passes `explain: true`. */
  score_details?: ScoreDetails;
  /** Query content terms absent from this returned row, set only when the caller passes `explain: true`. */
  missing_terms?: string[];
}
