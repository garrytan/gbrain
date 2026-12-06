/**
 * The count and list reads of takes, salience and code edges (engine-sql/takes-reads.ts), served by the store
 * (rust/docs/store/takes-reads.md).
 *
 * `countMcpResolvedTakes` reads the caller's source and holder scope. Under `excludePrivate` the SQL adds the page
 * policy of the caller in context (`privatePagesFilterForCaller('p')`): `storePagePolicy` sends the flags the store
 * applies, with the caller's reader identity and private-readable grant (the same caller the scorecard it decorates
 * serves), and refuses with `engine_capability_missing` for a caller whose folder rules, audience or lineage widen
 * the policy.
 *
 * The reads and the delete of `gbrain extract takes` (readLivePageIdBySlug through findTakeId) and stampTakeResolvedAt refuse a page, take or
 * row id that is not an integer, as the SQL's integer casts refuse it.
 */
import type { PurgeTakesSpec } from '../../engine-sql/takes-reads.ts';
import { storeCall } from './common.ts';
import type { StoreMember } from './common.ts';

export const planFactPurgeTakes: StoreMember<[spec: PurgeTakesSpec], Array<{ id: number; page_id: number }>> = (brain, spec) =>
  storeCall({ member: 'planFactPurgeTakes' }, () => brain.planFactPurgeTakes({
    sourceId: spec.sourceId, factIds: [...spec.factIds], factHash: spec.factHash, subject: spec.subject,
  }));
