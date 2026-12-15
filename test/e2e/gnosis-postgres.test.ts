import { describe, test } from 'bun:test';
import { isolatedPersistencePostgres } from '../helpers/persistence-postgres.ts';
import { assertSafeE2eDatabaseUrl } from '../helpers/db-guard.ts';
import { runScenario, scenarios } from '../gnosis/scenarios.ts';
import { catalogCandidate } from '../gnosis/catalog.ts';
import { preparedReadsAcrossLiveDdlProof, scopedWriterAndIsolationProof } from '../gnosis/postgres-proof.ts';

const url = process.env.DATABASE_URL;
function assertLoopbackTestDb(dbUrl: string) {
  assertSafeE2eDatabaseUrl(dbUrl);
  if (!['127.0.0.1', 'localhost'].includes(new URL(dbUrl).hostname)) {
    throw Error('Loopback test database required.');
  }
}

(url ? describe : describe.skip)('private ideas on Postgres', () => {
  test('private catalog, migration, and rollback hold on each Postgres golden', async () => {
    assertLoopbackTestDb(url!);
    await catalogCandidate(() => isolatedPersistencePostgres(url!));
  }, 240_000);

  test('scoped Postgres writer edits unrelated classic notes and stays isolated from all 13 private tables', async () => {
    assertLoopbackTestDb(url!);
    const fixture = await isolatedPersistencePostgres(url!);
    try {
      await scopedWriterAndIsolationProof(fixture.engine, fixture.databaseUrl);
    } finally {
      await fixture.close();
    }
  }, 180_000);

  test('prepared reads handle 0A000 cached-plan invalidation cleanly across live v352 DDL and reconnect', async () => {
    assertLoopbackTestDb(url!);
    const fixture = await isolatedPersistencePostgres(url!);
    try {
      await preparedReadsAcrossLiveDdlProof(fixture.engine, fixture.databaseUrl);
    } finally {
      await fixture.close();
    }
  }, 180_000);

  for (const scenario of scenarios) test(scenario, async () => {
    assertLoopbackTestDb(url!);
    const fixture = await isolatedPersistencePostgres(url!);
    try {
      await fixture.engine.disconnect();
      await runScenario(scenario, fixture.databaseUrl);
    } finally {
      await fixture.close();
    }
  }, 240_000);
});
