/**
 * Red 6 (recall-entity-session-6938, Postgres arm): a test database reused across branches can carry a schema
 * `version` at or above 328 while missing the v328 functions, for example when another branch's migration already
 * used number 328 or a test dropped one. Migrations key only on `version`, so v328 never runs again, and every remote
 * non-owner recall then fails with "function gbrain_owner_only_read_mode() does not exist". setupDB must hand each
 * file the v328 owner-only functions a fresh brain has, the way it already rebuilds the #6948 origin index.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { dispatchToolCall } from '../../src/mcp/dispatch.ts';
import { hasDatabase, setupDB, teardownDB } from './helpers.ts';

const V328_FUNCTIONS = [
  'gbrain_owner_only_read_mode()',
  'gbrain_owner_only_lineage(text,bigint,text)',
  'gbrain_owner_only_lineage(text,bigint)',
  'gbrain_owner_only_reads_complete(regclass,text)',
  'gbrain_owner_only_marks_denied(text)',
];

describe.skipIf(!hasDatabase())('setupDB restores the v328 owner-only functions (red 6)', () => {
  afterAll(async () => { await teardownDB(); });

  test('a database stamped past v328 but missing its functions is repaired by setupDB', async () => {
    let engine = await setupDB();
    await engine.executeRaw('DROP FUNCTION IF EXISTS gbrain_owner_only_lineage(text,bigint)');
    await engine.executeRaw('DROP FUNCTION IF EXISTS gbrain_owner_only_lineage(text,bigint,text)');
    await engine.executeRaw('DROP FUNCTION IF EXISTS gbrain_owner_only_read_mode()');

    engine = await setupDB();
    const rows = await engine.executeRaw<{ fn: string; present: boolean }>(
      'SELECT fn, to_regprocedure(fn) IS NOT NULL AS present FROM unnest($1::text[]) AS fn',
      [V328_FUNCTIONS],
    );
    expect(rows.filter(r => !r.present).map(r => r.fn)).toEqual([]);

    const result = await dispatchToolCall(engine, 'recall', { entity: 'people/alice-example', limit: 5 },
      { remote: true, sourceId: 'default' });
    expect(result.isError ? result.content[0]?.text : null).toBeNull();
  });
});
