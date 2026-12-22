/** Jobs of one command under one approved total, on real Postgres (#13350). Cases: test/helpers/group-spend-cases.ts. */
import { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { groupSpendCases } from '../helpers/group-spend-cases.ts';
import { requirePostgresTestDatabase } from '../helpers/test-backends.ts';

const databaseUrl = requirePostgresTestDatabase();
groupSpendCases(async () => {
  const engine = new PostgresEngine();
  await engine.connect({ database_url: databaseUrl, poolSize: 8 });
  await engine.initSchema();
  return { engine, close: () => engine.disconnect() };
});
