import { test } from 'bun:test';
import { runScenario, scenarios } from './gnosis/scenarios.ts';
import { catalogCandidate, openColdPglite } from './gnosis/catalog.ts';
import { withColdPglite } from './helpers/with-snapshot.ts';

test('private catalog, migration, and rollback hold on each PGLite golden', () => withColdPglite(() =>
  catalogCandidate(openColdPglite)), 210_000);

for (const scenario of scenarios) {
  test(`private ideas on disk PGLite: ${scenario}`, () => runScenario(scenario), 210_000);
}
