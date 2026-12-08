/**
 * Paragraph-level citations and contradiction flags on pinned answers (GST-4444) on LIVE Postgres (and PgBouncer when
 * the lane points DATABASE_URL at the pooler): the scenarios the PGLite suite runs
 * (test/helpers/pinned-questions-contradiction-scenarios.ts). Stub model; no network.
 *
 *   Run: DATABASE_URL=... bun test test/e2e/pinned-questions-contradictions-postgres.test.ts
 */
import { afterAll, beforeAll, describe } from 'bun:test';
import type { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { hasDatabase, setupDB, teardownDB } from './helpers.ts';
import { registerContradictionSuite } from '../helpers/pinned-questions-contradiction-scenarios.ts';

const d = hasDatabase() ? describe : describe.skip;
let engine: PostgresEngine;

d('pinned-question contradictions (live Postgres)', () => {
  beforeAll(async () => {
    engine = await setupDB();
  }, 120_000);

  afterAll(async () => {
    await teardownDB();
  });

  registerContradictionSuite('postgres', () => engine);
});
