/**
 * The seed evidence lane's three inputs must reach the test processes through scripts/run-e2e.sh. Its hermetic scrub
 * drops every GBRAIN_* variable it does not list, and the evidence suites read these three from the environment: with
 * one dropped, the Postgres 17 suite skips and the run still passes. This runs the scrub loop itself, with the three set.
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const SCRIPT = readFileSync(join(import.meta.dir, '..', 'scripts', 'run-e2e.sh'), 'utf8');
const LOOP = /^for _e2e_var in [\s\S]*?^done$/m.exec(SCRIPT)?.[0];

describe('run-e2e.sh env scrub', () => {
  test('keeps the seed evidence lane inputs and still drops an operator override', () => {
    expect(LOOP).toBeDefined();
    const env = {
      PATH: process.env.PATH!,
      GBRAIN_TEST_SEED_EVIDENCE: '1',
      GBRAIN_TEST_RUST_ADDON_REQUIRED: '1',
      GBRAIN_TEST_SEED_PG17_URL: 'postgresql://postgres@127.0.0.1:5546/gbrain_test',
      GBRAIN_BRAIN_ID: 'stray-operator-override',
    };
    const out = Bun.spawnSync(['bash', '-c', `${LOOP}\nprintenv GBRAIN_TEST_SEED_EVIDENCE GBRAIN_TEST_RUST_ADDON_REQUIRED GBRAIN_TEST_SEED_PG17_URL; printenv GBRAIN_BRAIN_ID || echo gone`], { env });
    expect(out.stdout.toString().trim().split('\n')).toEqual(['1', '1', 'postgresql://postgres@127.0.0.1:5546/gbrain_test', 'gone']);
  });
});
