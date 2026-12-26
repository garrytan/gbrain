import { afterAll, beforeAll, expect, test } from 'bun:test';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import { makeFakeSql } from './helpers/fake-postgres-sql.ts';

let engine: PostgresEngine;
const db = makeFakeSql(({ text }) => text.includes("current_setting('jit')") ? [{ jit: 'on' }] : []);

beforeAll(() => {
  engine = new PostgresEngine();
  Object.assign(engine, { _sql: db.sql });
});
afterAll(() => engine.disconnect());

test('disables JIT on the connection reading a page of facts-fence rows', async () => {
  await engine.readFenceOverlayRows(
    { sourceId: 'default', slug: 'notes/sample' },
    [{ row_num: 1, claim: 'Sample claim', visibility: 'world', fp: null }],
    { hideHeld: false },
  );

  const statements = db.statements();
  const read = statements.findIndex(stmt => stmt.text.includes('AS narrower_cand'));
  expect(read).toBeGreaterThanOrEqual(0);
  const setup = statements.slice(0, read).filter(stmt => stmt.lane === statements[read]!.lane);
  expect(setup.some(stmt => stmt.text.includes('SET LOCAL jit = off'))).toBe(true);
});
