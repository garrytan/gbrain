import type { CoverageRelevance, ProjectionRebuildProgress, ScopedCount } from '../../search/retrieval-coverage.ts';
import type { ProjectionReadinessRow, ProjectionReadinessScope } from '../../search/projection-readiness.ts';
import { coveragePatternWord } from './coverage-pattern.ts';
import { storeCall, type StoreMember } from './common.ts';
import { coverageScope } from './coverage-scope.ts';

const ids = (pageIds: readonly number[]) => pageIds.map(Number);

export const countPendingProjectionPages: StoreMember<[ProjectionReadinessScope, CoverageRelevance], ScopedCount | null> = async (brain, scope, relevance) => {
  const member = 'countPendingProjectionPages';
  return storeCall({ member }, () => brain.countPendingProjectionPages({
    scope: coverageScope(member, scope),
    relevance: {
      all: relevance.all === true, types: [...relevance.types], terms: relevance.patterns.map(pattern => coveragePatternWord(member, pattern)),
      pageIds: ids(relevance.pageIds), exactTopPageId: relevance.exactTopPageId == null ? null : Number(relevance.exactTopPageId), imageArm: relevance.imageArm === true,
    },
  })) as Promise<ScopedCount | null>;
};

export const projectionRebuildProgress: StoreMember<[ProjectionReadinessScope], ProjectionRebuildProgress | null> = (brain, scope) =>
  storeCall({ member: 'projectionRebuildProgress' }, () => brain.projectionRebuildProgress(coverageScope('projectionRebuildProgress', scope)));

export const readProjectionReadinessGeneration: StoreMember<[], string | null> = brain =>
  storeCall({ member: 'readProjectionReadinessGeneration' }, () => brain.readProjectionReadinessGeneration());

export const readProjectionReadiness: StoreMember<[ProjectionReadinessScope], ProjectionReadinessRow> = (brain, scope) =>
  storeCall({ member: 'readProjectionReadiness' }, () => brain.readProjectionReadiness(coverageScope('readProjectionReadiness', scope)));
