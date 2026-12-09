// C1a adds 39 historical names under an exact allow-list; every other name stays absent; a later part that adds one extends the list in its own PR.
import { expect, test } from 'bun:test';
import fixture from './fixtures/rule409-historical-surface.json';
import { interfaceMethods } from './engine-parity/coverage.ts';

const historicalNames = fixture.names;
const C1A_ALLOWED = [
  'admitJob',
  'advanceEffectRow',
  'bumpPageRetrievals',
  'countPageChunks',
  'countPendingProjectionPages',
  'findPagesByTitles',
  'hasGuestSource',
  'isSourceClaimed',
  'listEmbeddingStores',
  'listExactRescanChunks',
  'listFactQuotedPageMatches',
  'listFileClaimCandidates',
  'listMentionSourceIds',
  'listQuarantinedSlugs',
  'maxFenceRowNum',
  'parkEffectRow',
  'probeTargetRows',
  'projectionRebuildProgress',
  'pruneSatisfiedWantedMarkers',
  'readContentSetupSource',
  'readExactSnippetChunks',
  'readFreshContentDatabase',
  'readPageDatabaseOnlyReason',
  'readPageFileOrigin',
  'readPageStampTimes',
  'readProjectionReadiness',
  'readProjectionReadinessGeneration',
  'readReasonPurgeTombstones',
  'readRetirementHop',
  'readSourceLocalPath',
  'readSourceMaxPageId',
  'readStoredPageTier',
  'readStoredSlugSpellings',
  'readSyncDispatchRow',
  'readWindowChunk',
  'recordNotifierSyncerHost',
  'requeueEffectRow',
  'retryBusyEffectRow',
  'retryEffectRow',
];

test('Rule409 historical surface fixture is complete, unique, and sorted', () => {
  expect(historicalNames).toHaveLength(409);
  expect(new Set(historicalNames).size).toBe(409);
  expect(historicalNames).toEqual([...historicalNames].sort());
});

test('Rule409 historical additions exactly match the implemented C1a allow-list', () => {
  const currentMethods = new Set(interfaceMethods());
  const newlyExposed = historicalNames.filter((name) => currentMethods.has(name));

  expect(newlyExposed).toEqual(C1A_ALLOWED);
});
