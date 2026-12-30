/** Tests with their own processes share one Postgres, and each brain there begins with nothing in it. */
import { PostgresEngine } from '../../src/core/postgres-engine.ts';

export async function emptyDatabase(url: string): Promise<void> {
  const engine = new PostgresEngine();
  await engine.connect({ engine: 'postgres', database_url: url });
  try { await engine.executeRaw('DROP SCHEMA public CASCADE'); await engine.executeRaw('CREATE SCHEMA public'); } finally { await engine.disconnect(); }
}
