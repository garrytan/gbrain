/**
 * #6721: a Postgres search transaction applies every setting it needs in one
 * statement. Each separate settings statement (`SET LOCAL jit = off`, the
 * `statement_timeout` set_config, the relaxed arms' `SHOW enable_seqscan` /
 * set / restore, the vector settings' read / set / restore) was a round trip
 * in series with the query, about 30 ms each to a remote pooler.
 *
 * Contract: at the top level a search transaction sends one settings
 * statement and then its query (nothing read first, nothing restored after:
 * the settings end with the transaction); inside a caller's transaction it
 * reads the caller's values, sets its own and restores the caller's; the
 * vendored driver reads the `statement_timeout` it binds (#6543); a setting
 * name is never spliced from outside the code. Regression that fails it on
 * master: the strict keyword attempt sends three statements in its
 * transaction and the relaxed one six.
 *
 * Unit test over a recording postgres.js handle; the Postgres behavior
 * (settings in effect for the query, caller values restored) is pinned by
 * test/e2e/search-query-contract-postgres.test.ts and
 * test/e2e/jit-off-reads-postgres.test.ts.
 */
import { describe, expect, test } from 'bun:test';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import { isPipelinableSearchRead, searchSettingsStatement, withSearchSettings } from '../src/core/postgres-engine/search-settings.ts';
import { vectorScanSettings } from '../src/core/search/vector-settings.ts';

const { default: Connection } = await import(new URL('../vendor/postgres/src/connection.js', import.meta.url).href) as {
  default: { statementTimeoutChanges: (text: string, parameters?: unknown[]) => Array<{ kind: string; local?: boolean; ms?: number }> };
};

type Statement = { sql: string; params: unknown[] };

/** A transaction handle that records `unsafe` statements and answers a current_setting read with `current`. */
function recordingTx(current: Record<string, string | null> = {}) {
  const statements: Statement[] = [];
  const unsafe = async (sql: string, params: unknown[] = []) => {
    statements.push({ sql, params });
    return sql.startsWith('SELECT current_setting') ? [current] : [];
  };
  return { tx: { unsafe } as never, statements };
}

describe('withSearchSettings', () => {
  test('top level: one statement, every value bound, nothing read or restored', async () => {
    const { tx, statements } = recordingTx();
    const result = await withSearchSettings(tx, false, { jit: 'off', statement_timeout: '8000ms', enable_seqscan: 'off' }, async () => 'rows');
    expect(result).toBe('rows');
    expect(statements).toEqual([{
      sql: "SELECT set_config('jit', $1, true), set_config('statement_timeout', $2, true), set_config('enable_seqscan', $3, true)",
      params: ['off', '8000ms', 'off'],
    }]);
    // The driver budgets the next statement by the timeout this one binds (#6543).
    expect(Connection.statementTimeoutChanges(statements[0]!.sql, statements[0]!.params)).toEqual([{ kind: 'set', local: true, ms: 8000 }]);
  });

  test('top level: the read is sent behind the settings statement without waiting for its answer', async () => {
    const sent: string[] = [];
    let answer!: () => void;
    const tx = { unsafe: (sql: string) => { sent.push(sql); return new Promise<unknown[]>(resolve => { answer = () => resolve([]); }); } } as never;
    let readStarted = false;
    const pending = withSearchSettings(tx, false, { jit: 'off' }, async () => { readStarted = true; return 'rows'; });
    await Promise.resolve();
    expect(readStarted).toBe(true);
    expect(sent).toEqual(["SELECT set_config('jit', $1, true)"]);
    answer();
    expect(await pending).toBe('rows');
  });

  test('top level: a refused settings statement is the error raised, ahead of the read that failed behind it', async () => {
    const tx = { unsafe: async () => { throw new Error('settings sentinel'); } } as never;
    await expect(withSearchSettings(tx, false, { jit: 'off' }, async () => { throw new Error('current transaction is aborted'); })).rejects.toThrow('settings sentinel');
    await expect(withSearchSettings(tx, false, { jit: 'off' }, async () => 'rows')).rejects.toThrow('settings sentinel');
  });

  test("nested: reads the caller's values, sets its own, restores the caller's (fallback for an unloaded extension setting)", async () => {
    const { tx, statements } = recordingTx({ jit: 'on', 'hnsw.ef_search': null });
    let during = -1;
    await withSearchSettings(tx, true, { jit: 'off', 'hnsw.ef_search': '120' }, async () => { during = statements.length; }, { 'hnsw.ef_search': '40' });
    expect(during).toBe(2);
    expect(statements).toEqual([
      { sql: `SELECT current_setting('jit', true) AS "jit", current_setting('hnsw.ef_search', true) AS "hnsw.ef_search"`, params: [] },
      { sql: "SELECT set_config('jit', $1, true), set_config('hnsw.ef_search', $2, true)", params: ['off', '120'] },
      { sql: "SELECT set_config('jit', $1, true), set_config('hnsw.ef_search', $2, true)", params: ['on', '40'] },
    ]);
  });

  test('a failed read propagates its own error and sends no restore (the savepoint rollback reverts the settings)', async () => {
    const { tx, statements } = recordingTx({ jit: 'on' });
    await expect(withSearchSettings(tx, true, { jit: 'off' }, async () => { throw new Error('read sentinel'); })).rejects.toThrow('read sentinel');
    expect(statements.map(s => s.sql.slice(0, 22))).toEqual(['SELECT current_setting', 'SELECT set_config(\'jit']);
  });

  test('no settings: no statement', async () => {
    const { tx, statements } = recordingTx();
    expect(await withSearchSettings(tx, true, {}, async () => 1)).toBe(1);
    expect(statements).toEqual([]);
  });

  test('a setting name outside [a-z0-9_.] is refused before anything is sent', async () => {
    const { tx, statements } = recordingTx();
    await expect(withSearchSettings(tx, false, { "jit', 'on', true); DROP TABLE pages; --": 'off' }, async () => 1)).rejects.toThrow('search setting name not allowed');
    expect(() => searchSettingsStatement({ 'Upper.Case': 'x' })).toThrow('search setting name not allowed');
    expect(statements).toEqual([]);
  });

  test('the vector scan settings carry the attempt deadline as a timeout the driver reads', () => {
    const settings = vectorScanSettings(true, 100, 20_000, performance.now() + 5_000);
    const { sql, params } = searchSettingsStatement({ jit: 'off', ...settings });
    const [change] = Connection.statementTimeoutChanges(sql, params);
    expect(change).toMatchObject({ kind: 'set', local: true });
    expect(change!.ms).toBeGreaterThan(4_000);
    expect(change!.ms).toBeLessThanOrEqual(5_000);
  });
});

describe('PostgresEngine.searchKeyword: statements per search transaction', () => {
  /** An engine over a fake pool whose transactions record their statements; every query returns no rows. */
  function recordingEngine() {
    const transactions: Statement[][] = [];
    const options: unknown[] = [];
    const handle = (into: () => Statement[]) => Object.assign(
      async (strings: TemplateStringsArray, ...params: unknown[]) => { into().push({ sql: strings.join('$'), params }); return []; },
      { unsafe: async (sql: string, params: unknown[] = []) => { into().push({ sql, params }); return []; } },
    );
    const pool: Statement[] = [];
    const sql = Object.assign(handle(() => pool), {
      begin: async (first: unknown, second?: (tx: unknown) => Promise<unknown>) => {
        const fn = (second ?? first) as (tx: unknown) => Promise<unknown>;
        options.push(second ? first : undefined);
        const statements: Statement[] = [];
        transactions.push(statements);
        return fn(Object.assign(handle(() => statements), { savepoint: (inner: (tx: unknown) => Promise<unknown>) => inner(handle(() => statements)) }));
      },
    });
    const engine = new PostgresEngine();
    const priv = engine as unknown as { _sql: unknown; _connectionStyle: string; _savedConfig: unknown; registerBeforeDisconnect: () => () => void };
    priv._sql = sql;
    priv._connectionStyle = 'instance';
    priv._savedConfig = { keyword_statement_timeout_ms: 8000 };
    priv.registerBeforeDisconnect = () => () => {};
    return { engine, transactions, options };
  }

  test('strict attempt and OR fallback (with rarity probe sharing the relaxed transaction): settings then query with enable_seqscan off for chunk-driven reads; page-filtered strict omits enable_seqscan (GBRA-156, #7082)', async () => {
    const { engine, transactions } = recordingEngine();
    expect(await engine.searchKeyword('alpha beta', { orFallback: true })).toEqual([]);
    expect(transactions).toHaveLength(2);
    const [strict, relaxed] = transactions.map(statements => statements.map(s => s.sql.trim().split('\n')[0]!.slice(0, 60)));
    expect(strict).toEqual(["SELECT set_config('jit', $1, true), set_config('statement_ti", 'WITH ranked_chunks AS (']);
    expect(relaxed).toEqual(["SELECT set_config('jit', $1, true), set_config('statement_ti", 'WITH ranked_chunks AS (', "SELECT u.term, m.chunks, COALESCE(m.page_ids, '{}') AS page_"]);
    const chunkDrivenSettings = "SELECT set_config('jit', $1, true), set_config('statement_timeout', $2, true), set_config('enable_seqscan', $3, true), set_config('work_mem', $4, true)";
    for (const tx of [transactions[0]!, transactions[1]!]) {
      expect(tx[0]!.sql).toBe(chunkDrivenSettings);
      expect(tx[0]!.params).toEqual(['off', '8000ms', 'off', '32MB']);
    }

    const filtered = recordingEngine();
    expect(await filtered.engine.searchKeyword('alpha beta', { types: ['note'] })).toEqual([]);
    expect(filtered.transactions).toHaveLength(1);
    expect(filtered.transactions[0]![0]!.sql).toBe("SELECT set_config('jit', $1, true), set_config('statement_timeout', $2, true), set_config('work_mem', $3, true)");
    expect(filtered.transactions[0]![0]!.params).toEqual(['off', '8000ms', '32MB']);
  });

  test('GBRA-156: every search read transaction sends its settings and its read behind BEGIN, before BEGIN\'s answer', async () => {
    const { engine, transactions, options } = recordingEngine();
    await engine.searchKeyword('alpha beta', { orFallback: true });
    await engine.searchTitles('alpha beta', { requireSafeChunks: true, excludePrivate: true });
    expect(transactions.length).toBeGreaterThanOrEqual(4);
    for (const [i, statements] of transactions.entries()) {
      const early = (options[i] as { early?: (statement: string) => boolean } | undefined)?.early;
      expect(early).toBe(isPipelinableSearchRead);
      expect(statements.map(s => ({ head: s.sql.trim().slice(0, 40), sent: early!(s.sql) })))
        .toEqual(statements.map(s => ({ head: s.sql.trim().slice(0, 40), sent: true })));
    }
  });

  test('rarity probe failure inside the shared relaxed transaction returns relaxed rows without poisoning the keyword timeout cache (#7082)', async () => {
    const transactions: Statement[][] = [];
    const relaxedRow = { slug: 'notes/a', page_id: 1, title: 'A', type: 'note', source_id: 'default', effective_date: null, effective_date_source: null, message_id: null, thread_id: null, source_subject: null, chunk_id: 10, chunk_index: 0, chunk_text: 'alpha', chunk_source: 'compiled_truth', score: 0.5, bounded_rows: 1, stale: false };
    const timeoutErr = Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' });
    const handle = (into: () => Statement[]) => Object.assign(
      async (strings: TemplateStringsArray, ...params: unknown[]) => { into().push({ sql: strings.join('$'), params }); return []; },
      {
        unsafe: async (sql: string, params: unknown[] = []) => {
          into().push({ sql, params });
          if (sql.includes('unnest($1::text[]) WITH ORDINALITY AS u(term, ord)')) throw timeoutErr;
          if (sql.includes('WITH ranked_chunks') && typeof params[0] === 'string' && params[0].includes(' OR ')) return [relaxedRow];
          return [];
        },
      },
    );
    const pool: Statement[] = [];
    const sql = Object.assign(handle(() => pool), {
      begin: async (first: unknown, second?: (tx: unknown) => Promise<unknown>) => {
        const fn = (second ?? first) as (tx: unknown) => Promise<unknown>;
        const statements: Statement[] = [];
        transactions.push(statements);
        return fn(Object.assign(handle(() => statements), { savepoint: (inner: (tx: unknown) => Promise<unknown>) => inner(handle(() => statements)) }));
      },
    });
    const engine = new PostgresEngine();
    const priv = engine as unknown as { _sql: unknown; _connectionStyle: string; _savedConfig: unknown; registerBeforeDisconnect: () => () => void };
    priv._sql = sql;
    priv._connectionStyle = 'instance';
    priv._savedConfig = { keyword_statement_timeout_ms: 8000 };
    priv.registerBeforeDisconnect = () => () => {};

    const first = await engine.searchKeyword('alpha beta', { orFallback: true, keywordTimeoutCache: true });
    expect(first.map(r => r.slug)).toEqual(['notes/a']);
    // Second call must still run (relaxed query was not cached as timed out).
    const second = await engine.searchKeyword('alpha beta', { orFallback: true, keywordTimeoutCache: true });
    expect(second.map(r => r.slug)).toEqual(['notes/a']);
    expect(transactions).toHaveLength(4);
  });
});

describe('isPipelinableSearchRead', () => {
  test('accepts the settings statement and single reads', () => {
    expect(isPipelinableSearchRead(searchSettingsStatement({ jit: 'off', statement_timeout: '8000ms', 'app.scopes': 'a,b', work_mem: '32MB' }).sql)).toBe(true);
    expect(isPipelinableSearchRead('WITH top_pages AS (SELECT p.updated_at, p.deleted_at FROM pages p) SELECT * FROM top_pages')).toBe(true);
    expect(isPipelinableSearchRead('  select 1')).toBe(true);
  });

  test('refuses writes, locks, sequences, session settings, notifications and more than one statement', () => {
    for (const statement of [
      'INSERT INTO page_retrievals VALUES (1)',
      'UPDATE pages SET title = $1',
      'WITH gone AS (DELETE FROM pages RETURNING id) SELECT * FROM gone',
      'WITH m AS (MERGE INTO pages p USING x ON true WHEN MATCHED THEN DELETE) SELECT 1',
      'SELECT 1 FROM pages FOR UPDATE',
      'SELECT 1 FROM pages FOR NO KEY UPDATE',
      'SELECT 1 FROM pages FOR SHARE',
      'SELECT 1 FROM pages FOR KEY SHARE',
      "SELECT nextval('page_generation_clock_seq')",
      'SELECT pg_advisory_xact_lock(1)',
      'SELECT pg_try_advisory_lock(1)',
      "SELECT pg_notify('x', 'y')",
      "SELECT set_config('jit', $1, false)",
      "SELECT set_config('jit', 'off', true)",
      'SELECT txid_current()',
      'SELECT 1; SELECT 2',
      'COMMIT',
      'SAVEPOINT s0',
      'TRUNCATE pages',
      'LOCK TABLE pages',
      'CALL do_something()',
    ]) expect({ statement, accepted: isPipelinableSearchRead(statement) }).toEqual({ statement, accepted: false });
  });
});
