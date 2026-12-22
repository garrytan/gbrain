/** Explicit Own33 closure: classification alone must never disguise an absent engine member. */
import { describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { PostgresEngine } from '../src/core/postgres-engine.ts';

const members = [
  'clearConversationPageFacts', 'deleteConversationOutcomeRows', 'expireAndDetachFact',
  'expireFactInPlace', 'expireFactsByIds', 'factsOrAliasesMayMatch', 'installFactEmbeddings',
  'linkConversationFact', 'lockPageById', 'maxConversationRowNum', 'moveConversationSourceWindows',
  'narrowConversationExpiredCopies', 'placeRelinkedFact', 'scanUnfencedFactRows', 'setFactSupersededBy',
  'stampConversationSourceWindows', 'updateFenceFactCells', 'adoptFactIntoFence', 'clearFenceHoldRows',
  'moveKeptFactRows', 'setRowTrustTier', 'replayPagePurges', 'restoreArchivedSource',
  'writeReasonPurgeTombstones', 'expireCapturedFacts', 'insertImpactLogRow', 'reattributeSessionFacts',
  'rehomeEntityFacts', 'replaceOpCheckpointAtVersion', 'restoreOntologyFact', 'retireSessionTakes',
  'deriveAccessReaders', 'rewriteTimelineRow',
] as const;

test('Own33 registration receipt names exactly 33 distinct members', () => {
  expect(members).toHaveLength(33);
  expect(new Set(members).size).toBe(33);
});

for (const member of members) {
  describe(member, () => {
    for (const Engine of [PGLiteEngine, PostgresEngine]) {
      test(`${Engine.name} has a concrete installed descriptor`, () => {
        const descriptor = Object.getOwnPropertyDescriptor(Engine.prototype, member);
        expect(typeof descriptor?.value).toBe('function');
      });
    }
  });
}
