/**
 * Part 7b: a list of ids binds as one array parameter on the SQL engines, so a list of 900,000 ids is one valid bind
 * there. The Rust adapters check each id against its column type before the native call; that check must walk the list,
 * not spread it into a function call (Bun throws a RangeError for a call with more than about 650,000 arguments), so
 * every arm answers the same. The list stays under the addon boundary's own cap of a million JSON values per call.
 */
import { expect } from 'bun:test';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import type { BrainEngine } from '../../src/core/engine.ts';

const { parityTest } = parityArms(testBackends());

const MANY = 900_000;

parityTest('a list of 900,000 valid ids is answered the same by every arm in each member that checks a list of ids', {
  methods: ['listPurgedPageFactCandidates', 'listActivePositionedFactIds', 'listFactRowsByIds', 'countEmbeddedFactsAmong', 'listFactRelinkOutcomes',
    'listHeldWideningFactIds', 'listFactSourcePages', 'listFactHoldingRefs', 'readFactWrittenDates', 'listPageDateFields', 'listPagesBySlugsOrIds',
    'listTakeHorizons', 'readLatestTakeGrades'],
  timeout: 600_000,
}, async (e: BrainEngine) => {
  const ids = Array.from({ length: MANY }, (_, i) => 1_000_000_000 + i);
  const calls: Array<[string, () => Promise<unknown>]> = [
    ['listPurgedPageFactCandidates', () => e.listPurgedPageFactCandidates(['default'], ids)],
    ['listActivePositionedFactIds', () => e.listActivePositionedFactIds(ids)],
    ['listFactRowsByIds', () => e.listFactRowsByIds(['default'], ids)],
    ['countEmbeddedFactsAmong', () => e.countEmbeddedFactsAmong('default', ids)],
    ['listFactRelinkOutcomes', () => e.listFactRelinkOutcomes('default', ids, ['linked'])],
    ['listHeldWideningFactIds', () => e.listHeldWideningFactIds('default', ids)],
    ['listFactSourcePages', () => e.listFactSourcePages(ids)],
    ['listFactHoldingRefs', () => e.listFactHoldingRefs(ids)],
    ['readFactWrittenDates', () => e.readFactWrittenDates(ids)],
    ['listPageDateFields', () => e.listPageDateFields(ids)],
    ['listPagesBySlugsOrIds', () => e.listPagesBySlugsOrIds('default', [], ids)],
    ['listTakeHorizons', () => e.listTakeHorizons(ids)],
    ['readLatestTakeGrades', () => e.readLatestTakeGrades(ids)],
  ];
  const got: Record<string, unknown> = {};
  for (const [label, call] of calls) {
    try {
      const out = await call();
      got[label] = Array.isArray(out) ? out.length : out;
    } catch (err) {
      got[label] = { name: (err as Error).name, message: (err as Error).message };
    }
  }
  expect(got).toEqual({
    listPurgedPageFactCandidates: 0, listActivePositionedFactIds: 0, listFactRowsByIds: 0, countEmbeddedFactsAmong: 0, listFactRelinkOutcomes: 0,
    listHeldWideningFactIds: 0, listFactSourcePages: 0, listFactHoldingRefs: 0, readFactWrittenDates: 0, listPageDateFields: 0, listPagesBySlugsOrIds: 0,
    listTakeHorizons: 0, readLatestTakeGrades: 0,
  });
  return got;
});
