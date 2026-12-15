/** The fact pool a pool read sends to the store (world-only rule, privacy policy, filters), as trunk's fact-pool.ts. Not a store member. */
import type { StoreBrain } from '../store.ts';
import type {FactPoolScope,FactPoolFilters} from '../../engine-sql/facts-trust.ts';
import {escapeLikePattern} from '../../cjk.ts';
import {privateProvenanceFilterUnderPolicy} from '../../search/private-visibility.ts';
import {factVisibilitySql} from '../../access/member-facts.ts';
import {storePrivacyPolicy} from './private-provenance.ts';
import {refuseMember} from './common.ts';
type Row=Record<string,unknown>;
export async function poolArgs(brain: StoreBrain, member: string, scope: FactPoolScope, filters: FactPoolFilters | undefined): Promise<Row> {
  // A world-only pool is served when the caller's fact visibility is the plain world rule. SQL widens it per row for
  // the caller's member page and private-facts grant; the store has no widening rule yet (trunk storeVisibility is not
  // ported), so a widened caller refuses by name instead of reading the narrower world rows.
  if (scope.worldOnly) {
    if (factVisibilitySql('facts', ['world']) !== "facts.visibility IN ('world')") {
      refuseMember(member, 'visibility widened by member pages or grants');
    }
  }
  const widen=undefined;
  const grep = filters?.grep?.trim();
  const excludePrivate = await storePrivacyPolicy(brain, member, scope.excludePrivate, () => privateProvenanceFilterUnderPolicy('facts'), { callerReaders: true });
  return {
    sourceIds: [...new Set(Array.isArray(scope.sourceIds) ? scope.sourceIds : [scope.sourceId ?? 'default'])],
    worldOnly: scope.worldOnly,
    ...(widen ? { widen } : {}),
    // A caller with a reader identity and a private-readable grant is served (`callerReaders`).
    excludePrivate,
    minTrust: scope.minTrust || null,
    suppressFlagged: scope.suppressFlagged === true,
    ...(filters?.entities ? { entities: filters.entities.map(e => ({ sourceId: e.sourceId, slug: e.slug })) } : {}),
    ...(filters?.sessionId ? { sessionId: filters.sessionId } : {}),
    ...(filters?.since ? { since: filters.since.toISOString(), ...(filters.includeUndated ? { includeUndated: true } : {}) } : {}),
    ...(grep ? { grep: `%${escapeLikePattern(grep)}%` } : {}),
    includeExpired: filters?.includeExpired === true,
  };
}
