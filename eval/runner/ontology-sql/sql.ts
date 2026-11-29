/**
 * Read-only SQL for the ontology-sql agent arms: the `run_sql` tool and the catalog reads the page exporter uses.
 *
 * Every arm's `run_sql` runs one read-only statement and returns at most `RUN_SQL_MAX_ROWS` rows within
 * `RUN_SQL_TIMEOUT_MS` (preregistration, "Agent loop" and "Read-only data"):
 *
 *   - SQLite is opened `file:<path>?mode=ro&immutable=1` with SQLITE_OPEN_READONLY in a child process, which is killed
 *     at the deadline (bun:sqlite is synchronous, so an in-process query could not be stopped).
 *   - Postgres runs inside `BEGIN READ ONLY` with `statement_timeout` on the caller's read-only role, through a cursor
 *     so a huge result is never fetched past the row cap.
 *   - MySQL runs inside `START TRANSACTION READ ONLY` with `max_execution_time` and `sql_select_limit`.
 *
 * Before any of that, `checkReadOnlyStatement` admits exactly one statement that starts with SELECT, WITH, VALUES,
 * EXPLAIN, SHOW, DESCRIBE or DESC, or a SQLite PRAGMA that sets nothing. A read-only SQLite connection still lets
 * `VACUUM INTO '<file>'` write a new file and `ATTACH` open another one, so the allowlist is what keeps the tool from
 * touching anything but the dataset; the same rule applies to every arm and dialect.
 *
 * Postgres and MySQL go through Bun's built-in SQL client (Bun.SQL), so the category adds no database dependency.
 */
import { Database, constants } from 'bun:sqlite';
import type { Dialect, OsqlDatabase } from './types.ts';

export const RUN_SQL_MAX_ROWS = 100;
export const RUN_SQL_TIMEOUT_MS = 30_000;
/** A result serialized past this many characters loses rows from the end and says so. */
export const RUN_SQL_MAX_CHARS = 20_000;

export interface SqlResult {
  columns: string[];
  rows: unknown[][];
  /** True when the statement produced more than RUN_SQL_MAX_ROWS rows or the text cap cut rows. */
  truncated: boolean;
}

export type SqlOutcome = { ok: true; result: SqlResult } | { ok: false; error: string; timed_out?: boolean };

const READ_KEYWORDS = new Set(['SELECT', 'WITH', 'VALUES', 'EXPLAIN', 'SHOW', 'DESCRIBE', 'DESC']);

/** The statement with comments removed and string and identifier literals blanked, for keyword and separator checks. */
function skeleton(sql: string): string {
  let out = '';
  for (let i = 0; i < sql.length; i++) {
    const c = sql[i]!;
    if (c === '-' && sql[i + 1] === '-') { while (i < sql.length && sql[i] !== '\n') i++; out += ' '; continue; }
    if (c === '/' && sql[i + 1] === '*') { const end = sql.indexOf('*/', i + 2); i = end < 0 ? sql.length : end + 1; out += ' '; continue; }
    if (c === "'" || c === '"' || c === '`') {
      let j = i + 1;
      while (j < sql.length && !(sql[j] === c && sql[j + 1] !== c)) j += sql[j] === c ? 2 : 1;
      out += ' x '; i = j; continue;
    }
    out += c;
  }
  return out;
}

/** null when the statement may run; otherwise the refusal the model sees. */
export function checkReadOnlyStatement(sql: string, dialect: Dialect): string | null {
  const bare = skeleton(sql).trim().replace(/;\s*$/, '');
  if (!bare) return 'run_sql needs one SQL statement';
  if (bare.includes(';')) return 'run_sql runs one statement at a time; send each statement in its own call';
  const keyword = /^[A-Za-z]+/.exec(bare)?.[0]?.toUpperCase() ?? '';
  if (READ_KEYWORDS.has(keyword)) return null;
  if (keyword === 'PRAGMA' && dialect === 'sqlite' && !bare.includes('=')) return null;
  return 'run_sql runs read-only queries only (SELECT, WITH, VALUES, EXPLAIN, SHOW, DESCRIBE, or a PRAGMA that sets nothing)';
}

const cell = (v: unknown): unknown => typeof v === 'bigint' ? v.toString()
  : v instanceof Uint8Array ? `<blob ${v.byteLength} bytes>`
  : v instanceof Date ? v.toISOString()
  : v;

/** Rows capped at RUN_SQL_MAX_ROWS, then trimmed from the end until the JSON fits RUN_SQL_MAX_CHARS. */
export function capResult(columns: string[], rows: unknown[][], more: boolean): SqlResult {
  const kept = rows.slice(0, RUN_SQL_MAX_ROWS).map(r => r.map(cell));
  let truncated = more || rows.length > RUN_SQL_MAX_ROWS;
  while (kept.length && JSON.stringify({ columns, rows: kept }).length > RUN_SQL_MAX_CHARS) { kept.pop(); truncated = true; }
  return { columns, rows: kept, truncated };
}

/** The text the model gets back from run_sql. */
export function renderSqlOutcome(outcome: SqlOutcome): string {
  if (!outcome.ok) return JSON.stringify({ error: outcome.error });
  const { columns, rows, truncated } = outcome.result;
  return JSON.stringify({ columns, rows, row_count: rows.length, ...(truncated ? { note: `more rows exist; showing the first ${rows.length}` } : {}) });
}

/** The URI every SQLite read opens; the CLI child and the tests share it. */
export const sqliteReadOnlyUri = (path: string): string => `file:${encodeURI(path).replace(/\?/g, '%3F').replace(/#/g, '%23')}?mode=ro&immutable=1`;

export function openSqliteReadOnly(path: string): Database {
  const db = new Database(sqliteReadOnlyUri(path), constants.SQLITE_OPEN_READONLY | constants.SQLITE_OPEN_URI);
  db.exec('PRAGMA query_only = 1');
  return db;
}

/** One SQLite read in this process; the child process below calls it. */
export function sqliteReadInProcess(path: string, sql: string): SqlOutcome {
  let db: Database | null = null;
  try {
    db = openSqliteReadOnly(path);
    const stmt = db.query(sql);
    const rows: unknown[][] = [];
    let more = false;
    for (const row of stmt.values() as unknown[][]) {
      if (rows.length === RUN_SQL_MAX_ROWS) { more = true; break; }
      rows.push(row);
    }
    return { ok: true, result: capResult(stmt.columnNames, rows, more) };
  } catch (error) {
    return { ok: false, error: (error as Error).message };
  } finally {
    db?.close();
  }
}

async function sqliteRead(path: string, sql: string, timeoutMs: number): Promise<SqlOutcome> {
  const child = Bun.spawn([process.execPath, import.meta.path, '--sqlite-child'], { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe', env: { PATH: process.env.PATH ?? '' } });
  child.stdin.write(JSON.stringify({ path, sql }));
  child.stdin.end();
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, timeoutMs);
  try {
    const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    if (timedOut) return { ok: false, error: `query timed out after ${timeoutMs / 1000} s`, timed_out: true };
    try { return JSON.parse(out) as SqlOutcome; }
    catch { return { ok: false, error: `sqlite reader failed: ${(err || out).slice(0, 300)}` }; }
  } finally {
    clearTimeout(timer);
  }
}

/**
 * A Bun.SQL client for a server DSN. A `allowPublicKeyRetrieval=true` query parameter (a local MySQL 8 without TLS
 * needs it for caching_sha2 logins) becomes the client option it names and leaves the URL.
 */
export function serverClient(dsn: string): InstanceType<typeof Bun.SQL> {
  const url = new URL(dsn);
  const retrieval = url.searchParams.get('allowPublicKeyRetrieval') === 'true';
  url.searchParams.delete('allowPublicKeyRetrieval');
  return new Bun.SQL({ url: url.toString(), max: 1, idleTimeout: 5, ...(retrieval ? { allowPublicKeyRetrieval: true } : {}) });
}

type Rows = unknown[][] & { columns?: Array<{ name: string }> | null };
const columnsOf = (rows: Rows): string[] => rows.columns?.map(c => c.name) ?? rows[0]?.map((_, i) => `column_${i + 1}`) ?? [];

/** Postgres or MySQL through Bun.SQL on one connection, inside a read-only transaction that is rolled back. */
async function serverRead(db: OsqlDatabase, sql: string, timeoutMs: number): Promise<SqlOutcome> {
  const client = serverClient(db.dsn);
  const statement = sql.trim().replace(/;\s*$/, '');
  const cursorable = /^(SELECT|WITH|VALUES)\b/i.test(skeleton(statement).trim());
  let deadline: ReturnType<typeof setTimeout> | undefined;
  const read = async (): Promise<SqlOutcome> => {
    if (db.dialect === 'postgres') {
      const rows = await client.begin('READ ONLY', async tx => {
        await tx.unsafe(`SET LOCAL statement_timeout = ${timeoutMs}`);
        if (!cursorable) return await tx.unsafe(statement).values() as Rows;
        await tx.unsafe(`DECLARE osql_run NO SCROLL CURSOR FOR ${statement}`);
        return await tx.unsafe(`FETCH ${RUN_SQL_MAX_ROWS + 1} FROM osql_run`).values() as Rows;
      }) as Rows;
      return { ok: true, result: capResult(columnsOf(rows), rows, false) };
    }
    const conn = await client.reserve();
    try {
      await conn.unsafe(`SET SESSION max_execution_time = ${timeoutMs}`);
      await conn.unsafe(`SET SESSION sql_select_limit = ${RUN_SQL_MAX_ROWS + 1}`);
      await conn.unsafe('START TRANSACTION READ ONLY');
      try {
        const rows = await conn.unsafe(statement).values() as Rows;
        return { ok: true, result: capResult(columnsOf(rows), rows, false) };
      } finally {
        await conn.unsafe('ROLLBACK');
      }
    } finally {
      conn.release();
    }
  };
  try {
    const timeout = new Promise<SqlOutcome>(done => { deadline = setTimeout(() => done({ ok: false, error: `query timed out after ${timeoutMs / 1000} s`, timed_out: true }), timeoutMs + 2_000); });
    return await Promise.race([read(), timeout]);
  } catch (error) {
    return { ok: false, error: (error as Error).message };
  } finally {
    clearTimeout(deadline);
    await client.close({ timeout: 1 }).catch(() => {});
  }
}

/** The run_sql tool: refuses anything but one read statement, then reads with the dialect's read-only guard. */
export async function runSql(db: OsqlDatabase, sql: string, timeoutMs = RUN_SQL_TIMEOUT_MS): Promise<SqlOutcome> {
  const refusal = checkReadOnlyStatement(sql, db.dialect);
  if (refusal) return { ok: false, error: refusal };
  return db.dialect === 'sqlite' ? sqliteRead(db.dsn, sql, timeoutMs) : serverRead(db, sql, timeoutMs);
}

if (import.meta.main && process.argv[2] === '--sqlite-child') {
  const { path, sql } = JSON.parse(await new Response(Bun.stdin.stream()).text()) as { path: string; sql: string };
  process.stdout.write(JSON.stringify(sqliteReadInProcess(path, sql)));
}
