/** Every deferred part 7 method refuses before store admission or argument access. */
import { describe, test, expect } from 'bun:test';
import { openRustEngine, rustMemberCapability } from '../src/core/rust-engine.ts';
import { RUST_ENGINE_MEMBERS } from '../src/core/rust-engine/members.ts';
import { servedCapabilities } from '../src/core/rust-engine/store-capabilities.ts';
import { PART7_SURFACE_STOPS } from '../src/core/rust-engine/part7-surface-stops.ts';

// Literal cases are independently compared with the production stop set.
const cases = {
  countLabelFacts: '7.4',
  countPurgedPageFacts: '7.3',
  countUnfilledAttribution: '7.5',
  deriveAccessReaders: '7.5',
  hasTakeClaim: '7.2',
  insertImpactLogRow: '7.4',
  installFactEmbeddings: '7.1',
  listAcceptedTakeRemovals: '7.5',
  listAccessReaderDrift: '7.5',
  listAgentSessionTakeCandidates: '7.4',
  listCommittedRestorePages: '7.4',
  listFactsToRetireFromPage: '7.2',
  listFailedWriteRequests: '7.5',
  listInactiveTakeIds: '7.4',
  listLabelFactCandidates: '7.4',
  listLexicalContestCandidates: '7.2',
  listPageTruths: '7.5',
  listProvenAttributionTargets: '7.5',
  listPurgedPageFactCandidates: '7.3',
  listRestatedPrivateCopies: '7.2',
  listRestorableGenerationRows: '7.4',
  listRetiredFenceItems: '7.2',
  listSegmentedLabelPages: '7.4',
  listStaleFactEmbeddingBatch: '7.1',
  listTakePointers: '7.5',
  listTakeRowNums: '7.2',
  listTakeSupersedeReceipts: '7.5',
  listTakeSupersessionCandidates: '7.5',
  listUnmatchedGenerationRows: '7.4',
  listUnwithdrawnFacts: '7.4',
  lockSourceShared: '7.1',
  pruneHoldingPageVersions: '7.2',
  readArchivedVersionBody: '7.5',
  readClaimWithdrawal: '7.2',
  readContentReceiptBinding: '7.5',
  readFactVisibility: '7.2',
  readGenerationItemsByIds: '7.4',
  readHeldGenerationProposal: '7.4',
  readLivePageByPath: '7.4',
  readMemberPageWithdrawal: '7.2',
  readPendingWriteReceipt: '7.2',
  readPurgeReplaySchema: '7.3',
  readReindexSpendInputs: '7.4',
  readReplacementTarget: '7.2',
  readSourceDeleteImpact: '7.3',
  readStaleFactEmbeddingCensus: '7.1',
  readTakeRowTier: '7.5',
  readTakeRowTierByClaim: '7.2',
  readWithdrawalAnchor: '7.2',
  replayPagePurges: '7.3',
  restoreExtractorFact: '7.4',
  retireSessionTakes: '7.4',
  setPurgeEffectData: '7.3',
  setTakeSupersededBy: '7.5',
  writeReasonPurgeTombstones: '7.3',
} as const;

describe('part 7 named surface losses', () => {
  test('the tested set exactly matches the production losses', () => {
    expect(cases).toEqual(PART7_SURFACE_STOPS);
  });
  for (const [member, slice] of Object.entries(cases)) {
    test(`${slice}: ${member} refuses with no store work and no argument inspection`, async () => {
      let touched = 0;
      const poison = new Proxy({}, { get() { touched++; throw new Error('must not inspect argument or addon'); } });
      const engine = openRustEngine({ addon: poison as never, databasePath: '/var/tmp/part7-must-not-open' });
      const call = (engine as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>)[member]!;
      let error: unknown;
      try { await call.call(engine, poison, poison, poison, poison); } catch (caught) { error = caught; }
      expect(error).toBeInstanceOf(Error);
      expect(error).toMatchObject({ code: 'engine_capability_missing', reason: 'raw_sql' });
      expect((error as { detail?: string }).detail).toContain(`member=${member} capability=raw_sql outcome=none written=nothing`);
      expect(touched).toBe(0);
      expect(rustMemberCapability(member)).toBe('raw_sql');
      expect(RUST_ENGINE_MEMBERS[member as keyof typeof PART7_SURFACE_STOPS]).toBe('raw_sql');
      expect(servedCapabilities().has('raw_sql')).toBe(false);
    });
  }
});
