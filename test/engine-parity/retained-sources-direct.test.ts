/** Contract: retained-source probes do not invent recovery bindings for unbound sources. */
import {expect} from 'bun:test';
import {createSource,parityArms} from './harness.ts';
import {testBackends} from '../helpers/test-backends.ts';
const {parityTest} = parityArms(testBackends());
parityTest('retained source probe returns no rows for empty input',{methods:['readRetainedSources']},async engine => {
  const rows = await engine.readRetainedSources([]);
  expect(rows).toEqual([]);
  return rows;
});
parityTest('retained source probe does not invent recovery state for existing or missing sources',{methods:['readRetainedSources']},async (engine,backend) => {
  await createSource(engine,backend,'work');
  const rows = await engine.readRetainedSources(['work','default','missing','work']);
  expect(rows).toEqual([]);
  return rows;
});
