/** Part 5/6 members that the 8.5 callers call, carried from the part 5/6 donor, declared here so 8.5 stands on its own. */
import type * as CycleReadsSql from '../engine-sql/cycle-reads.ts';
import type { BeliefCoverageEventRow } from '../engine-sql/belief-ledger.ts';

export interface Part56Carried85Members {
  /** The source's open lifetimes with no page at their slug and, when `deep`, events naming a lifetime that does not exist: the count and the first `limit` by slug then lifetime bytes. */
  listOrphanLifetimes(sourceId: string, limit: number, deep: boolean): Promise<CycleReadsSql.OrphanLifetimeSamples>;
  /** and a source's belief-ledger coverage events of its current incarnation, by id (belief/coverage-report.ts). */
  readBeliefCoverageEvents(sourceId: string): Promise<BeliefCoverageEventRow[]>;
}
