/**
 * Postgres twin of test/tx-sibling-savepoint-rollback.test.ts: a write sent beside an open nested transaction (a
 * savepoint on the transaction's one connection) is undone when that nested transaction rolls back. Red today on
 * purpose. Needs DATABASE_URL; skips without it.
 */
import { afterAll, beforeAll, beforeEach, afterEach, describe, test } from 'bun:test';
import type { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { hasDatabase } from './helpers.ts';
import { persistencePostgresTemplate } from '../helpers/persistence-postgres.ts';
import { deleteAfterSiblingFinishedIsKept, outerConfigDeleteSurvivesSiblingRollback, outerPageDeleteSurvivesSiblingRollback } from '../helpers/tx-sibling-savepoint.ts';

const d = hasDatabase() ? describe : describe.skip;
let template: Awaited<ReturnType<typeof persistencePostgresTemplate>>;
let engine: PostgresEngine;
let close: () => Promise<void>;
d('a delete beside a nested transaction that rolls back (Postgres)', () => {
  beforeAll(async () => { template = await persistencePostgresTemplate(process.env.DATABASE_URL!); }, 120_000);
  afterAll(async () => { await template.dispose(); });
  beforeEach(async () => { ({ engine, close } = await template.clone()); }, 60_000);
  afterEach(async () => { await close(); });
  test('an acknowledged config delete stays deleted', async () => { await outerConfigDeleteSurvivesSiblingRollback(engine); }, 60_000);
  test('an acknowledged page delete stays deleted', async () => { await outerPageDeleteSurvivesSiblingRollback(engine); }, 60_000);
  test('control: a delete after the nested transaction finished is kept', async () => { await deleteAfterSiblingFinishedIsKept(engine); }, 60_000);
});
