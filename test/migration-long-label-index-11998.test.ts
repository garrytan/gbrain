/**
 * #11998: migrations 32, 33 and 43 build B-tree indexes over free-text labels.
 * Labels past the tuple limit made those builds fail; the preludes and the
 * bootstrap create bounded keys first so the published statements run as-is.
 */
import { beforeAll, afterAll, test, expect } from 'bun:test';
import type { PGlite } from '@electric-sql/pglite';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { runMigrationPrelude } from '../src/core/migration-preludes.ts';
import { applyForwardReferenceBootstrap, pgliteBootstrapTarget } from '../src/core/engine-sql/bootstrap.ts';
import { v004 } from '../src/core/schema-migrations/v004-access-tokens-and-mcp-log.ts';
import { v032 } from '../src/core/schema-migrations/v032-oauth-infrastructure.ts';
import { v033 } from '../src/core/schema-migrations/v033-admin-dashboard-columns-v0-26-3.ts';
import { v043 } from '../src/core/schema-migrations/v043-takes-resolved-quality-and-drift-decisions.ts';

let engine: PGLiteEngine;
let db: PGlite;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  db = (engine as unknown as { db: PGlite }).db;
  await db.exec(`CREATE TEMP TABLE words AS
    SELECT string_agg(md5(i::text), '' ORDER BY i) AS label FROM generate_series(20,179) AS g(i)`);
});
afterAll(async () => { await engine.disconnect(); });

async function upgrade(sql: string, version?: number): Promise<string> {
  try {
    if (version) await runMigrationPrelude(engine, version);
    await db.exec(sql);
    return 'done';
  } catch (e) {
    return String((e as { code?: string }).code ?? e);
  }
}

test('bootstrap bounds the request-log indexes before the schema blob', async () => {
  await db.exec(v004.sql);
  await db.exec("INSERT INTO mcp_request_log(token_name,operation) SELECT label,'list' FROM words");
  await applyForwardReferenceBootstrap(pgliteBootstrapTarget(db));
  const blob = await upgrade('CREATE INDEX IF NOT EXISTS idx_mcp_log_time_agent ON mcp_request_log(created_at,token_name)');
  expect(blob).toBe('done');
});

test('v32 keeps long historical request labels intact', async () => {
  await db.exec('CREATE SCHEMA orchard; SET search_path TO orchard');
  await db.exec(v004.sql);
  await db.exec("INSERT INTO mcp_request_log(token_name,operation) SELECT label,'list' FROM words");
  expect(await upgrade(v032.sql, 32)).toBe('done');
  expect((await db.query('SELECT token_name = label AS intact FROM mcp_request_log, words')).rows).toEqual([{ intact: true }]);
});

test('v33 backfills a long client name in full', async () => {
  await db.exec('CREATE SCHEMA harvest; SET search_path TO harvest');
  await db.exec(v004.sql);
  await db.exec(v032.sql);
  await db.exec(`ALTER TABLE mcp_request_log ADD COLUMN agent_name text;
    CREATE INDEX idx_mcp_log_agent_time ON mcp_request_log(agent_name, created_at DESC);`);
  await db.exec(`INSERT INTO oauth_clients(client_id,client_name) SELECT 'harvest', label FROM words;
    INSERT INTO mcp_request_log(token_name,operation) VALUES ('harvest','list')`);
  expect(await upgrade(v033.sql, 33)).toBe('done');
  expect((await db.query('SELECT agent_name = label AS intact FROM mcp_request_log, words')).rows).toEqual([{ intact: true }]);
});

test('v43 grades an inactive holder with a long name', async () => {
  await db.exec(`CREATE SCHEMA garden; SET search_path TO garden;
    CREATE TABLE takes(id bigserial PRIMARY KEY, holder text, kind text, active boolean, resolved_outcome boolean);
    INSERT INTO takes(holder,kind,active,resolved_outcome) SELECT label,'fact',false,true FROM words`);
  expect(await upgrade(v043.sqlFor!.pglite!, 43)).toBe('done');
  expect((await db.query('SELECT holder = label AS intact, resolved_quality FROM takes, words')).rows)
    .toEqual([{ intact: true, resolved_quality: 'correct' }]);
});
