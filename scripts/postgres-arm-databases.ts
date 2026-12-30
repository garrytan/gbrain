/**
 * One database per test file for the Postgres arms (scripts/postgres-unit-arms.ts). Files used to share their
 * worker's database, so a file that left it managed (`gbrain init`) or left rows behind failed a later file, and
 * every new test file changed which one that was. Copying the migrated database takes about half a second.
 */
import postgres from '#postgres';
import { configureGateway } from '../src/core/ai/gateway.ts';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import { assertSafeE2eDatabaseUrl } from '../test/helpers/db-guard.ts';
import { LEGACY_EMBEDDING_CONFIG } from '../test/helpers/legacy-embedding-config.ts';

export interface FileDatabase { url: string; drop: () => Promise<void> }

/** Migrates the database `url` names. Each `create` copies it; no test file may use it directly, or the copies carry what it left. */
export async function fileDatabases(url: string): Promise<{ create: (id: string) => Promise<FileDatabase>; close: () => Promise<void> }> {
  assertSafeE2eDatabaseUrl(url);
  // The vector width the test preload pins (test/helpers/legacy-embedding-preload.ts); a copy keeps the one it was made with.
  configureGateway({ ...LEGACY_EMBEDDING_CONFIG, env: {} });
  const engine = new PostgresEngine();
  try {
    await engine.connect({ database_url: url, poolSize: 1 });
    await engine.initSchema();
  } finally {
    await engine.disconnect();
  }
  const template = decodeURIComponent(new URL(url).pathname.slice(1));
  const maintenance = new URL(url);
  maintenance.pathname = '/postgres';
  const admin = postgres(maintenance.toString(), { max: 1, prepare: false, onnotice: () => {} });
  const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;
  return {
    create: async (id) => {
      const name = `${template}_file_${id}`;
      const drop = async () => { await admin.unsafe(`DROP DATABASE IF EXISTS ${quote(name)} WITH (FORCE)`); };
      await drop();
      await admin.unsafe(`CREATE DATABASE ${quote(name)} TEMPLATE ${quote(template)}`);
      const own = new URL(url);
      own.pathname = `/${encodeURIComponent(name)}`;
      return { url: own.toString(), drop };
    },
    close: () => admin.end(),
  };
}
