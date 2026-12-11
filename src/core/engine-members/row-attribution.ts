import type { RowAttributionRow, RowAttributionTarget } from '../engine-sql/write-attribution.ts';

/** The write-attribution read of one fact, take or timeline entry (SQL in engine-sql/write-attribution.ts). */
export interface RowAttributionMembers {
  /** The attributed row `target` names, or null when none is visible to the reader. */
  readRowAttribution(target: RowAttributionTarget): Promise<RowAttributionRow | null>;
}
