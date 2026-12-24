/** The Postgres arms give each test file its own database: what one file leaves behind never reaches the next. */
import { describe, expect, test } from 'bun:test';
import postgres from '#postgres';
import { fileDatabases } from '../../scripts/postgres-arm-databases.ts';
import { configureGateway, resetGateway } from '../../src/core/ai/gateway.ts';
import { assertSafeE2eDatabaseUrl } from '../helpers/db-guard.ts';
import { LEGACY_EMBEDDING_CONFIG } from '../helpers/legacy-embedding-config.ts';

describe.skipIf(!process.env.DATABASE_URL)('fileDatabases', () => {
  test('a file gets a migrated database without the rows or the managed state an earlier file left', async () => {
    const databases = await fileDatabases(process.env.DATABASE_URL!);
    const state = async (url: string, leave = false) => {
      const sql = postgres(url, { max: 1, prepare: false });
      try {
        if (leave) {
          await sql`INSERT INTO sources (id, name) VALUES ('left-behind', 'left-behind')`;
          await sql`UPDATE persistence_brain SET enabled = true`;
        }
        const [row] = await sql`SELECT (SELECT enabled FROM persistence_brain) AS managed, (SELECT count(*)::int FROM sources WHERE id = 'left-behind') AS sources`;
        return { ...row };
      } finally { await sql.end(); }
    };
    try {
      const first = await databases.create('first');
      expect(await state(first.url, true)).toEqual({ managed: true, sources: 1 });
      await first.drop();
      const second = await databases.create('second');
      expect(second.url).not.toBe(first.url);
      expect(await state(second.url)).toEqual({ managed: false, sources: 0 });
      await second.drop();
      await expect(state(second.url)).rejects.toThrow('does not exist');
    } finally { await databases.close(); }
  }, 120_000);

  test('an empty server gets the vector width the test preload pins, whatever the gateway had', async () => {
    const name = 'gbrain_test_arm_width';
    assertSafeE2eDatabaseUrl(process.env.DATABASE_URL!);
    const admin = postgres(process.env.DATABASE_URL!, { max: 1, prepare: false, onnotice: () => {} });
    const url = new URL(process.env.DATABASE_URL!);
    url.pathname = `/${name}`;
    try {
      await admin.unsafe(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      await admin.unsafe(`CREATE DATABASE ${name}`);
      configureGateway({ embedding_model: 'voyage:voyage-4', embedding_dimensions: 1024, env: {} });
      const databases = await fileDatabases(url.toString());
      const file = await databases.create('width');
      const sql = postgres(file.url, { max: 1, prepare: false });
      const [row] = await sql`SELECT format_type(atttypid, atttypmod) AS type FROM pg_attribute WHERE attrelid = 'content_chunks'::regclass AND attname = 'embedding'`;
      expect(row!.type).toBe(`vector(${LEGACY_EMBEDDING_CONFIG.embedding_dimensions})`);
      await sql.end();
      await file.drop();
      await databases.close();
    } finally {
      resetGateway();
      await admin.unsafe(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      await admin.end();
    }
  }, 120_000);
});
