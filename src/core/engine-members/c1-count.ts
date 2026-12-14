import type { BrainMaturityRow } from '../engine-sql/health.ts';

export interface C1CountMembers {
  countBrainLivePages(): Promise<number | null>;
  /** Live pages, active facts and the earliest source or page timestamp, brain-wide (backup coverage; engine-sql/health.ts). */
  readBrainMaturity(): Promise<BrainMaturityRow | null>;
}
