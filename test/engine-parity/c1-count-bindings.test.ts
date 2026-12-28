import { expect } from 'bun:test';
import { createSource, parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

parityTest('C1 backup coverage counts only live pages across every source', {
  methods: ['countBrainLivePages', 'putPage', 'softDeletePage'],
}, async (engine, backend) => {
  await engine.putPage('notes/live-a', { type: 'note', title: 'Live A', compiled_truth: 'a' });
  await engine.putPage('notes/deleted', { type: 'note', title: 'Deleted', compiled_truth: 'b' });
  await engine.softDeletePage('notes/deleted');
  await createSource(engine, backend, 'other');
  await engine.putPage('notes/live-b', { type: 'note', title: 'Live B', compiled_truth: 'c' }, { sourceId: 'other' });
  const count = await engine.countBrainLivePages();
  expect(count).toBe(2);
  return { count };
});
