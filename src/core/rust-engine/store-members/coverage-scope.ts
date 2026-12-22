import type { ProjectionReadinessScope } from '../../search/projection-readiness.ts';
import { refuseMember } from './common.ts';
import { refuseUnmodelledLineage, storePagePolicy } from './private-provenance.ts';
import type { StoreBrain } from '../store.ts';

export async function coverageScope(brain: StoreBrain, member: string, scope: ProjectionReadinessScope = {}) {
  if (scope.beforeDate) refuseMember(member, 'option beforeDate');
  const excludePrivate = await storePagePolicy(brain, member, scope.excludePrivate, { callerReaders: true });
  await refuseUnmodelledLineage(brain, member, excludePrivate);
  return {
    sourceId: scope.sourceId ?? null,
    sourceIds: scope.sourceIds ? [...scope.sourceIds] : null,
    excludePrivate: excludePrivate ?? null,
    pageKind: scope.pageKind ?? null,
    types: scope.types ? [...scope.types] : null,
    excludeSlugPrefixes: [...(scope.excludeSlugPrefixes ?? [])],
    minTrust: scope.minTrust || null,
    suppressFlagged: scope.suppressFlagged === true,
  };
}
