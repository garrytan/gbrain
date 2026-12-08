/**
 * `readBeliefStateRows` carries rederive marks for pages, facts, and takes so
 * the belief ledger emits derived-hidden state consistently on every engine.
 */
import { expect } from 'bun:test';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

parityTest(
  'belief state rows retain needs_rederive marks for pages, facts, and takes',
  {
    methods: ['putPage', 'addTakesBatch', 'insertFact', 'markNeedsRederive', 'readBeliefStateRows'],
  },
  async engine => {
    const page = await engine.putPage('notes/rederive-belief-state', {
      type: 'note',
      title: 'Rederive belief state',
      compiled_truth: 'belief state source body',
    });
    const fact = await engine.insertFact({
      fact: 'Rederive belief state fact.',
      entity_slug: 'notes/rederive-belief-state',
      source: 'test',
    }, { source_id: 'default' });
    await engine.addTakesBatch([{
      page_id: page.id,
      row_num: 1,
      claim: 'Rederive belief state take.',
      kind: 'take',
      holder: 'brain',
    }]);
    const [take] = await engine.listTakes({ page_slug: 'notes/rederive-belief-state', active: true });
    await engine.markNeedsRederive('pages', [String(page.id)], 'default', null, 'test', []);
    await engine.markNeedsRederive('facts', [String(fact.id)], 'default', null, 'test', []);
    await engine.markNeedsRederive('takes', [String(take!.id)], 'default', null, 'test', []);

    const state = await engine.readBeliefStateRows({
      sourceId: 'default',
      slugs: ['notes/rederive-belief-state'],
      pageIds: [],
      knownFp: {},
      knownCounts: null,
      knownPages: [],
      knownEntitySlugs: [],
      suppressed: false,
      planModePrev: null,
    });
    const facts = state.facts ?? [];
    const takes = state.takes ?? [];
    expect(state.pages).toMatchObject([{ id: page.id, needs_rederive: true }]);
    expect(facts).toMatchObject([{ id: fact.id, needs_rederive: true }]);
    expect(takes).toMatchObject([{ id: take!.id, needs_rederive: true }]);
    return {
      page: state.pages.map(row => ({ id: row.id, rederive: row.needs_rederive === true })),
      facts: facts.map(row => ({ id: row.id, rederive: row.needs_rederive === true })),
      takes: takes.map(row => ({ id: row.id, rederive: row.needs_rederive === true })),
    };
  },
);
