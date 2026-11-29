/**
 * run_sql's read-only guard (eval/runner/ontology-sql/sql.ts) on the CI slice's SQLite database: writes fail and the
 * database file hashes the same before and after, the row cap and the deadline hold, and the statement allowlist
 * stops the writes a read-only SQLite connection still allows (VACUUM INTO, ATTACH).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadCiSlice, sha256File } from '../../eval/runner/ontology-sql/datasets.ts';
import { checkReadOnlyStatement, runSql, RUN_SQL_MAX_ROWS } from '../../eval/runner/ontology-sql/sql.ts';
import type { OsqlDatabase } from '../../eval/runner/ontology-sql/types.ts';

let work: string;
let db: OsqlDatabase;
beforeAll(() => { work = mkdtempSync(join(tmpdir(), 'osql-sql-')); db = loadCiSlice(work).databases[0]!; });
afterAll(() => rmSync(work, { recursive: true, force: true }));

describe('run_sql is read-only', () => {
  test('every write fails and the database file is unchanged', async () => {
    const before = sha256File(db.dsn);
    const writes = [
      "INSERT INTO customers VALUES (9, 'x', 'y', 1)", 'DELETE FROM orders', 'UPDATE stock_items SET unit_price = 0', 'DROP TABLE customers', 'CREATE TABLE z (a)',
      `VACUUM INTO '${join(work, 'copy.db')}'`, `ATTACH DATABASE '${join(work, 'other.db')}' AS other`, 'PRAGMA query_only = 0', 'SELECT 1; DELETE FROM orders',
      "WITH x AS (SELECT 1) INSERT INTO customers SELECT 9, 'x', 'y', 1 FROM x",
    ];
    for (const sql of writes) {
      const outcome = await runSql(db, sql);
      expect(outcome.ok, sql).toBe(false);
    }
    expect(sha256File(db.dsn)).toBe(before);
    expect(existsSync(join(work, 'copy.db'))).toBe(false);
    expect(existsSync(join(work, 'other.db'))).toBe(false);
    const read = await runSql(db, "SELECT COUNT(*) AS n FROM customers WHERE city = 'Lisco'");
    expect(read).toEqual({ ok: true, result: { columns: ['n'], rows: [[2]], truncated: false } });
  });

  test('at most 100 rows come back, and the result says more exist', async () => {
    const outcome = await runSql(db, 'WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 500) SELECT x FROM c');
    expect(outcome.ok && outcome.result.rows.length).toBe(RUN_SQL_MAX_ROWS);
    expect(outcome.ok && outcome.result.truncated).toBe(true);
  });

  test('columns that share a name keep every value in place', async () => {
    expect(await runSql(db, 'SELECT 10 AS id, 20 AS id')).toEqual({ ok: true, result: { columns: ['id', 'id'], rows: [[10, 20]], truncated: false } });
  });

  test('a query past the deadline is killed and reported as timed out', async () => {
    const started = performance.now();
    const outcome = await runSql(db, 'WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c) SELECT COUNT(*) FROM c', 1_000);
    expect(outcome).toMatchObject({ ok: false, timed_out: true });
    expect(performance.now() - started).toBeLessThan(10_000);
  }, 20_000);

  test('the allowlist reads keywords outside strings and comments', () => {
    expect(checkReadOnlyStatement("SELECT ';' AS semi -- ; DROP TABLE x", 'sqlite')).toBeNull();
    expect(checkReadOnlyStatement('PRAGMA table_info(customers)', 'sqlite')).toBeNull();
    expect(checkReadOnlyStatement('PRAGMA table_info(customers)', 'postgres')).not.toBeNull();
    expect(checkReadOnlyStatement('SHOW TABLES', 'mysql')).toBeNull();
    expect(checkReadOnlyStatement('/* hi */ delete from t', 'sqlite')).not.toBeNull();
    expect(checkReadOnlyStatement('  ', 'sqlite')).not.toBeNull();
  });
});
