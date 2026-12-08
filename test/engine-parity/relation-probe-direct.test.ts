/** Contract: relation probes recognize installed logical stores, public prefixes and unquoted case folding, without inventing unknown names. */
import { expect } from 'bun:test';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
const { parityTest } = parityArms(testBackends());
parityTest('relation presence recognizes the page fact and request stores with public qualification', {
  methods:['relationExists'],
}, async engine => {
  for (const name of ['pages','facts','persistence_requests','public.pages','PAGES']) expect(await engine.relationExists(name)).toBe(true);
  return true;
});
parityTest('relation presence does not invent unknown relation names', {
  methods:['relationExists'],
}, async engine => {
  for (const name of ['fixture_absent_relation','public.fixture_absent_relation','FIXTURE_ABSENT_RELATION']) expect(await engine.relationExists(name)).toBe(false);
  return false;
});
