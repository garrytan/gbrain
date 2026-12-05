/**
 * Read-only SQLite execution contract for bitter-lesson-memory Track A arms.
 *
 * Follows the killable child-process pattern of eval/runner/ontology-sql/sql.ts
 * (Bun.spawn + SIGKILL on timeout; never Bun.Worker.terminate()) with BLM-specific
 * limits:
 *   - RUN_SQL_MAX_ROWS = 200
 *   - RUN_SQL_TIMEOUT_MS = 5_000
 *   - RUN_SQL_MAX_CHARS = 32_000
 *   - SQLITE_OPEN_READONLY + file:<uri>?mode=ro&immutable=1 + PRAGMA query_only = 1
 *   - FTS5 enabled (MATCH queries over turns_fts)
 *   - Strict read-only statement whitelist blocking PRAGMA, ATTACH, DETACH, VACUUM,
 *     writes, DDL, load_extension, and multi-statement queries.
 */
import { Database, constants } from 'bun:sqlite';

export const RUN_SQL_MAX_ROWS = 200;
export const RUN_SQL_TIMEOUT_MS = 5_000;
export const RUN_SQL_MAX_CHARS = 32_000;

export interface BlmSqlResult {
  columns: string[];
  rows: unknown[][];
  truncated: boolean;
}

export type BlmSqlOutcome =
  | { ok: true; result: BlmSqlResult }
  | { ok: false; error: string; timed_out?: boolean };

const ALLOWED_LEAD_KEYWORDS = new Set(['SELECT', 'WITH', 'VALUES', 'EXPLAIN']);

/** Keywords refused anywhere outside comments and literals. */
/** Write/DDL/PRAGMA keywords refused anywhere outside comments and literals (excludes REPLACE/RELEASE/ANALYZE so SQLite replace() and common aliases remain usable in read-only SELECTs). */
const FORBIDDEN_KEYWORDS_RE = /\b(INSERT|UPDATE|DELETE|UPSERT|DROP|ALTER|CREATE|ATTACH|DETACH|VACUUM|REINDEX|PRAGMA|BEGIN|COMMIT|ROLLBACK|SAVEPOINT|TRIGGER|LOAD_EXTENSION)\b/i;

/** Strips SQL line/block comments and blanks string/identifier literals for safe AST keyword checks. */
export function sqlSkeleton(sql: string): string {
  let out = '';
  for (let i = 0; i < sql.length; i++) {
    const c = sql[i]!;
    if (c === '-' && sql[i + 1] === '-') {
      while (i < sql.length && sql[i] !== '\n') i++;
      out += ' ';
      continue;
    }
    if (c === '/' && sql[i + 1] === '*') {
      const end = sql.indexOf('*/', i + 2);
      i = end < 0 ? sql.length : end + 1;
      out += ' ';
      continue;
    }
    if (c === "'" || c === '"' || c === '`') {
      let j = i + 1;
      while (j < sql.length && !(sql[j] === c && sql[j + 1] !== c)) {
        j += sql[j] === c ? 2 : 1;
      }
      out += ' x ';
      i = j;
      continue;
    }
    out += c;
  }
  return out;
}

/** Returns null when the statement is a single admitted read-only query; otherwise returns the refusal message. */
export function checkBlmReadOnlySql(sql: string): string | null {
  if (typeof sql !== 'string' || !sql.trim()) return 'sql_query requires one non-empty SQL statement';
  const bare = sqlSkeleton(sql).trim().replace(/;\s*$/, '');
  if (!bare) return 'sql_query requires one non-empty SQL statement';
  if (bare.includes(';')) return 'sql_query runs one statement at a time; send each statement in its own call';
  const lead = /^[A-Za-z_]+/.exec(bare)?.[0]?.toUpperCase() ?? '';
  if (!ALLOWED_LEAD_KEYWORDS.has(lead)) {
    return 'sql_query runs read-only SELECT, WITH, VALUES, or EXPLAIN queries only (PRAGMA and write statements are disabled)';
  }
  const forbidden = FORBIDDEN_KEYWORDS_RE.exec(bare);
  if (forbidden) {
    return `sql_query refused forbidden keyword ${forbidden[1]!.toUpperCase()}; only read-only SELECT, WITH, VALUES, or EXPLAIN queries are permitted`;
  }
  if (lead === 'EXPLAIN') {
    const rest = bare.replace(/^EXPLAIN(?:\s+QUERY\s+PLAN)?\s+/i, '');
    const inner = /^[A-Za-z_]+/.exec(rest)?.[0]?.toUpperCase() ?? '';
    if (inner !== 'SELECT' && inner !== 'WITH' && inner !== 'VALUES') {
      return 'sql_query only permits EXPLAIN over SELECT, WITH, or VALUES statements';
    }
  }
  return null;
}

const formatCell = (v: unknown): unknown =>
  typeof v === 'bigint' ? v.toString()
  : v instanceof Uint8Array ? `<blob ${v.byteLength} bytes>`
  : v instanceof Date ? v.toISOString()
  : v;

export function capBlmSqlResult(
  columns: string[],
  rows: unknown[][],
  more: boolean,
  maxRows = RUN_SQL_MAX_ROWS,
  maxChars = RUN_SQL_MAX_CHARS,
): BlmSqlResult {
  const kept = rows.slice(0, maxRows).map(r => r.map(formatCell));
  let truncated = more || rows.length > maxRows;
  while (kept.length > 0 && JSON.stringify({ columns, rows: kept }).length > maxChars) {
    kept.pop();
    truncated = true;
  }
  return { columns, rows: kept, truncated };
}

export function formatBlmSqlResult(result: BlmSqlResult): string {
  return JSON.stringify({
    columns: result.columns,
    row_count: result.rows.length,
    truncated: result.truncated,
    rows: result.rows,
  });
}

export const blmSqliteReadOnlyUri = (dbPath: string): string =>
  `file:${encodeURI(dbPath).replace(/\?/g, '%3F').replace(/#/g, '%23')}?mode=ro&immutable=1`;

export function openBlmSqliteReadOnly(dbPath: string): Database {
  const db = new Database(blmSqliteReadOnlyUri(dbPath), constants.SQLITE_OPEN_READONLY | constants.SQLITE_OPEN_URI);
  db.exec('PRAGMA query_only = 1');
  return db;
}

export function disambiguateSqlColumns(rawCols: readonly string[]): string[] {
  const originals = new Set(rawCols);
  const seen = new Map<string, number>();
  const assigned = new Set<string>();
  return rawCols.map(name => {
    const count = (seen.get(name) ?? 0) + 1;
    seen.set(name, count);
    if (count === 1 && !assigned.has(name)) {
      assigned.add(name);
      return name;
    }
    let suffix = count;
    let candidate = `${name}_${suffix}`;
    while (assigned.has(candidate) || originals.has(candidate)) {
      suffix++;
      candidate = `${name}_${suffix}`;
    }
    assigned.add(candidate);
    return candidate;
  });
}

function boundedSqlRows(db: Database, stmt: ReturnType<Database['query']>, sql: string, limit: number): unknown[][] {
  if (/^\s*EXPLAIN\b/i.test(sqlSkeleton(sql))) return stmt.values() as unknown[][];
  try {
    return db.query(`SELECT * FROM (\n${sql.trim().replace(/;\s*$/, '')}\n) LIMIT ${limit}`).values() as unknown[][];
  } catch {
    const rows: unknown[][] = [];
    for (const obj of stmt.iterate() as Iterable<Record<string, unknown>>) {
      rows.push(Object.values(obj));
      if (rows.length >= limit) break;
    }
    return rows;
  }
}

export function runBlmSqlInProcess(
  dbPath: string,
  sql: string,
  maxRows = RUN_SQL_MAX_ROWS,
  maxChars = RUN_SQL_MAX_CHARS,
): BlmSqlOutcome {
  const refusal = checkBlmReadOnlySql(sql);
  if (refusal) return { ok: false, error: refusal };
  let db: Database | null = null;
  try {
    db = openBlmSqliteReadOnly(dbPath);
    const stmt = db.query(sql);
    const cols = disambiguateSqlColumns(stmt.columnNames);
    const allRows = boundedSqlRows(db, stmt, sql, maxRows + 1);
    const more = allRows.length > maxRows;
    const rows = more ? allRows.slice(0, maxRows) : allRows;
    return { ok: true, result: capBlmSqlResult(cols, rows, more, maxRows, maxChars) };
  } catch (error) {
    return { ok: false, error: (error as Error).message };
  } finally {
    db?.close();
  }
}

/**
 * Executes a single read-only SQLite statement inside a killable Bun child process.
 * On deadline expiry the child is killed with SIGKILL so infinite recursive CTEs
 * cannot block or outlive the tool call.
 */
export async function runBlmSql(
  dbPath: string,
  sql: string,
  opts: { timeoutMs?: number; maxRows?: number; maxChars?: number } = {},
): Promise<BlmSqlOutcome> {
  const refusal = checkBlmReadOnlySql(sql);
  if (refusal) return { ok: false, error: refusal };
  const timeoutMs = opts.timeoutMs ?? RUN_SQL_TIMEOUT_MS;
  const maxRows = opts.maxRows ?? RUN_SQL_MAX_ROWS;
  const maxChars = opts.maxChars ?? RUN_SQL_MAX_CHARS;
  const child = Bun.spawn([process.execPath, import.meta.path, '--sqlite-child'], {
    stdin: 'pipe',
    stdout: 'pipe',
    stderr: 'pipe',
    env: { PATH: process.env.PATH ?? '' },
  });
  child.stdin.write(JSON.stringify({ dbPath, sql, maxRows, maxChars }));
  child.stdin.end();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try { child.kill('SIGKILL'); } catch {}
  }, timeoutMs);
  try {
    const [out, err] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    if (timedOut) {
      return { ok: false, error: `sql_query timed out after ${timeoutMs} ms`, timed_out: true };
    }
    try {
      return JSON.parse(out) as BlmSqlOutcome;
    } catch {
      return { ok: false, error: `sqlite child failed: ${(err || out).slice(0, 300)}` };
    }
  } finally {
    clearTimeout(timer);
  }
}

if (import.meta.main && process.argv[2] === '--sqlite-child') {
  const payload = JSON.parse(await new Response(Bun.stdin.stream()).text()) as {
    dbPath: string;
    sql: string;
    maxRows?: number;
    maxChars?: number;
  };
  process.stdout.write(JSON.stringify(runBlmSqlInProcess(
    payload.dbPath,
    payload.sql,
    payload.maxRows ?? RUN_SQL_MAX_ROWS,
    payload.maxChars ?? RUN_SQL_MAX_CHARS,
  )));
}
