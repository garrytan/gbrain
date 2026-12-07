/**
 * The forget commit's claim lock and the `fact_withdrawn` refusal's reads build their remote provenance floor from the
 * live caller, the brain's alias policy and the schema version (PGLite). Scenarios: test/helpers/withdrawal-floor-scenarios.ts;
 * the Postgres twin is test/e2e/withdrawal-floor-live-caller-postgres.test.ts.
 */
import { afterAll, beforeAll, beforeEach, describe, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { aliasedPageFollowsHonorAliases, labelledOnlyCallerMissesUnlabelledPages, ownerReadsOwnerOnlySourceAtCurrentSchema } from './helpers/withdrawal-floor-scenarios.ts';

let engine: PGLiteEngine;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
});
afterAll(async () => { await engine.disconnect(); });
beforeEach(async () => { await resetPgliteState(engine); });

describe('the withdrawal statements read the floor of the caller that runs them', () => {
  test('a labelled-only caller reaches no fact on an unlabelled page', () => labelledOnlyCallerMissesUnlabelledPages(engine));
  test('an access:private page follows honor_aliases', () => aliasedPageFollowsHonorAliases(engine));
  test('an owner reaches owner-only data at schema v320 and later', () => ownerReadsOwnerOnlySourceAtCurrentSchema(engine));
});
