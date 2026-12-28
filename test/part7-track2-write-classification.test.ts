import { expect, test } from 'bun:test';
import { memberKind, READ_ONLY_MEMBERS, UNMAPPED_WRITE_MEMBERS } from '../src/core/engine-write-map.ts';

const reads = ['factsOrAliasesMayMatch', 'maxConversationRowNum', 'scanUnfencedFactRows'] as const;
const guarded = [
  'clearConversationPageFacts', 'deleteConversationOutcomeRows', 'expireAndDetachFact', 'expireFactInPlace',
  'expireFactsByIds', 'installFactEmbeddings', 'linkConversationFact', 'lockPageById',
  'moveConversationSourceWindows', 'narrowConversationExpiredCopies', 'placeRelinkedFact', 'setFactSupersededBy',
  'stampConversationSourceWindows', 'updateFenceFactCells', 'adoptFactIntoFence', 'clearFenceHoldRows',
  'moveKeptFactRows', 'setRowTrustTier', 'replayPagePurges', 'restoreArchivedSource',
  'writeReasonPurgeTombstones', 'expireCapturedFacts', 'insertImpactLogRow', 'reattributeSessionFacts',
  'rehomeEntityFacts', 'replaceOpCheckpointAtVersion', 'restoreOntologyFact', 'retireSessionTakes',
  'deriveAccessReaders', 'rewriteTimelineRow',
] as const;

test('all 33 converted members retain explicit read or fail-closed write classification', () => {
  expect(reads.length + guarded.length).toBe(33);
  expect(new Set([...reads, ...guarded]).size).toBe(33);
  for (const name of reads) {
    expect(READ_ONLY_MEMBERS.has(name)).toBe(true);
    expect(memberKind(name)).toBe('read_name');
  }
  for (const name of guarded) {
    expect(UNMAPPED_WRITE_MEMBERS.has(name)).toBe(true);
    expect(memberKind(name)).toBe('unmapped');
  }
});
