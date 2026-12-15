import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'bun:test';
import { runScenario, scenarios } from './gnosis/scenarios.ts';
import { catalogCandidate, openColdPglite } from './gnosis/catalog.ts';
import { withColdPglite } from './helpers/with-snapshot.ts';

const GNOSIS_SUBPROCESS_PROOFS = [
  'test/gnosis/synthetic.ts',
  'test/gnosis/dormant-proof.ts',
  'test/gnosis/ticks-proof.ts',
  'test/gnosis/owner-proof.ts',
  'test/gnosis/death-proof.ts',
] as const;

test('gnosis subprocess proof scripts exist', () => {
  for (const rel of GNOSIS_SUBPROCESS_PROOFS) {
    expect(existsSync(join(import.meta.dir, '..', rel))).toBe(true);
  }
});

test('private catalog, migration, and rollback hold on each PGLite golden', () => withColdPglite(() =>
  catalogCandidate(openColdPglite)), 210_000);

for (const scenario of scenarios) {
  test(`private ideas on disk PGLite: ${scenario}`, () => runScenario(scenario), 210_000);
}
