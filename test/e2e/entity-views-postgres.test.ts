/**
 * Deterministic Timeline and Conflict views (find_conflicts, entity_timeline; GST-4444) on LIVE Postgres (and
 * PgBouncer when the lane points DATABASE_URL at the pooler): the scenarios the PGLite suite runs
 * (test/helpers/entity-views-scenarios.ts).
 *
 *   Run: DATABASE_URL=... bun test test/e2e/entity-views-postgres.test.ts
 */
import { afterAll, beforeAll, describe } from 'bun:test';
import type { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { hasDatabase, setupDB, teardownDB } from './helpers.ts';
import { registerEntityViewSuite } from '../helpers/entity-views-scenarios.ts';

const d = hasDatabase() ? describe : describe.skip;
let engine: PostgresEngine;

d('entity views (live Postgres)', () => {
  beforeAll(async () => {
    engine = await setupDB();
  }, 120_000);

  afterAll(async () => {
    await teardownDB();
  });

  registerEntityViewSuite('postgres', () => engine);
});
