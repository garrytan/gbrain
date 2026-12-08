/**
 * Link temporal state (src/core/engine-sql/link-temporal.ts): the relationship evidence and state rows, the origin's
 * tense and derived transitions, manual transitions, and the reads of relationship notes, doctor edge_validity and
 * mentions/referrers. The store keeps them under `q <source> \0 R` and `q <source> \0 T`
 * (rust/docs/store/link_temporal.md). The relationship builder stays in TypeScript (link-relationships.ts): it reads
 * the pack's relation semantics, which live in this process.
 *
 * Also here: reindex-search-vector's steps, which are no-ops under the store's one keyword language, and retrieval
 * coverage. The embedding-held count is zero because the store keeps no embedding budget. The pending count, the
 * rebuild progress and the readiness probe's statement read the store's pages and projection queue
 * (rust/crates/gbrain-store/src/link_queries/retrieval_coverage.rs). The probe's generation is null: the store has no
 * page clock, so the probe never caches its answer here.
 *
 * Export only BrainEngine members from this file (index.ts spreads the module into STORE_MEMBERS); helpers stay
 * unexported.
 */
import { COVERAGE_COUNT_TIMEOUT_MS, type CoverageRelevance, type ProjectionRebuildProgress, type ScopedCount } from '../../search/retrieval-coverage.ts';
import { coveragePatternWord } from './coverage-pattern.ts';
import type { ProjectionReadinessRow, ProjectionReadinessScope } from '../../search/projection-readiness.ts';
import type * as LinkTemporalSql from '../../engine-sql/link-temporal.ts';
import type { RelationshipEvidence, RelationshipKey } from '../../link-relationships.ts';
import { privatePagesFilterFragment } from '../../search/private-visibility.ts';
import type { StoreBrain } from '../store.ts';
import { storeCall } from './common.ts';
import type { StoreMember } from './common.ts';
import { coverageScope } from './coverage-scope.ts';
import { pagePolicyFlags, storePagePolicy } from './private-provenance.ts';

type PageRef = { slug: string; source_id: string };

/** The no-caller page policy of `privatePagesFilterFragment`, which decides whether an evidence origin is public. */
function originPolicy() {
  return pagePolicyFlags(privatePagesFilterFragment('p'));
}

const ids = (pageIds: readonly number[]) => pageIds.map(Number);

export const readLinkRelationshipEvidence: StoreMember<[keys: readonly RelationshipKey[]], RelationshipEvidence> = (brain, keys) =>
  storeCall({ member: 'readLinkRelationshipEvidence' }, () =>
    brain.readLinkRelationshipEvidence({ keys: [...keys], originPolicy: originPolicy() }));

export const listRelationshipNoteRows: StoreMember<[subjects: ReadonlyArray<PageRef>, opts: { excludePrivate: boolean }],
  LinkTemporalSql.RelationshipNoteRow[]> = async (brain, subjects, opts) => {
    const excludePrivate = storePagePolicy('listRelationshipNoteRows', opts?.excludePrivate, { callerReaders: true }) ?? null;
    if (!subjects.length) return [];
    return storeCall({ member: 'listRelationshipNoteRows' }, () => brain.listRelationshipNoteRows({
      subjects: subjects.map(s => ({ slug: s.slug, source_id: s.source_id })), excludePrivate }));
  };

// ---------------------------------------------------------------------------------------------------------------------
// Retrieval coverage. The store keeps no embedding budget, so no page is held. The other reads send the scope with the
// store's private-page policy (a caller's reader identity and private-readable grant included), the trust floor and the
// flagged-page filter (the store reads each page's stamped tier and
// write-gate receipts), and `requireSafeChunks` changes nothing because these reads count pages, not chunks.
// ---------------------------------------------------------------------------------------------------------------------

/** The query word of one `coverageRelevance` pattern; any other pattern refuses (the store runs no POSIX regex). */
const patternWord = coveragePatternWord;

export const countPendingProjectionPages: StoreMember<[scope: ProjectionReadinessScope, relevance: CoverageRelevance], ScopedCount | null> =
  async (brain, scope, relevance) => {
    const member = 'countPendingProjectionPages';
    const input = {
      scope: coverageScope(member, scope),
      relevance: {
        all: relevance.all === true, types: [...relevance.types], terms: relevance.patterns.map(p => patternWord(member, p)),
        pageIds: ids(relevance.pageIds), exactTopPageId: relevance.exactTopPageId == null ? null : Number(relevance.exactTopPageId),
        imageArm: relevance.imageArm === true,
      },
      timeoutMs: COVERAGE_COUNT_TIMEOUT_MS,
    };
    // Each count is min(every match in scope, cap) on every engine, so a capped count is the same answer too. A walk
    // past the time limit gives null (unknown), as a SQL count that times out does.
    return storeCall({ member }, () => brain.countPendingProjectionPages(input)) as Promise<ScopedCount | null>;
  };

export const projectionRebuildProgress: StoreMember<[scope: ProjectionReadinessScope], ProjectionRebuildProgress | null> = async (brain, scope) => {
  const input = coverageScope('projectionRebuildProgress', scope);
  return storeCall({ member: 'projectionRebuildProgress' }, () => brain.projectionRebuildProgress(input));
};

/**
 * The brain and its commit sequence: every commit advances it, so the probe's cached answer lasts until the next write.
 * Null inside a transaction, whose own writes the sequence does not count yet, so the probe there is never cached.
 */
export const readProjectionReadinessGeneration: StoreMember<[], string | null> = async (brain) =>
  storeCall({ member: 'readProjectionReadinessGeneration' }, () => brain.readProjectionReadinessGeneration());

export const readProjectionReadiness: StoreMember<[scope: ProjectionReadinessScope], ProjectionReadinessRow> = async (brain, scope) => {
  const input = coverageScope('readProjectionReadiness', scope);
  return storeCall({ member: 'readProjectionReadiness' }, () => brain.readProjectionReadiness(input));
};

export const countEmbeddingHeldPages: StoreMember<[scope: ProjectionReadinessScope, relevance: CoverageRelevance], ScopedCount | null> =
  async (_brain: StoreBrain, _scope, relevance) => ({
    total: 0, could_affect: 0, capped: false, ...(relevance.exactTopPageId != null ? { top_counted: false } : {}),
  });
