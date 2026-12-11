/** Explicit Own33 closure: classification alone must never disguise an absent engine member. */
import { describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import { RustEngine } from '../src/core/rust-engine.ts';
import { RUST_ENGINE_MEMBERS } from '../src/core/rust-engine/members.ts';
import { STORE_MEMBERS } from '../src/core/rust-engine/store-members/index.ts';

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
    test('Rust explicitly classifies and dispatches a concrete store adapter', () => {
      expect(Reflect.get(RUST_ENGINE_MEMBERS, member)).toBe('implemented');
      expect(Object.hasOwn(STORE_MEMBERS, member)).toBe(true);
      expect(typeof Reflect.get(STORE_MEMBERS, member)).toBe('function');
      expect(typeof Object.getOwnPropertyDescriptor(RustEngine.prototype, member)?.value).toBe('function');
    });
  });
}
