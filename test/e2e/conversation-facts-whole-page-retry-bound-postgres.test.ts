/**
 * GST-6699 / gbrain#11579: whole-page conversation facts retry bound (Postgres arm).
 * Shared cases: test/helpers/conversation-facts-whole-page-retry-cases.ts.
 * PGLite arm: test/conversation-facts-whole-page-retry-bound.serial.test.ts.
 */
import { afterAll, beforeAll, describe } from 'bun:test';
import type { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { isolatedPersistencePostgres } from '../helpers/persistence-postgres.ts';
import { requirePostgresTestDatabase } from '../helpers/test-backends.ts';
import { hasDatabase } from './helpers.ts';
import { defineWholePageRetryBoundCases } from '../helpers/conversation-facts-whole-page-retry-cases.ts';

(hasDatabase() ? describe : describe.skip)('whole-page conversation facts retry bound [postgres]', () => {
  let engine: PostgresEngine;
  let close: (() => Promise<void>) | undefined;

  beforeAll(async () => {
    const pg = await isolatedPersistencePostgres(requirePostgresTestDatabase());
    engine = pg.engine;
    close = pg.close;
  }, 120_000);

  afterAll(async () => {
    await close?.();
  }, 120_000);

  defineWholePageRetryBoundCases({ getEngine: () => engine, databaseUrl: requirePostgresTestDatabase });
});
