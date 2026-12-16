/**
 * Statement-local `jitOff: true, readOnly: true` on hot search read paths:
 *  - src/core/mentions/siblings.ts (readIdentitySiblings, siblingCanonical when excludePrivate)
 *  - src/core/postgres-engine.ts (readOrTokenShares in searchKeyword's OR-fallback / orFill arm)
 *  - src/core/engine-sql/search-reads.ts + alias-fanout-reads.ts (rows() forwarding opts,
 *    private-filtered hot search reads passing { jitOff: true }, and
 *    postgresExecutor honoring it via BEGIN READ ONLY; SET LOCAL jit = off at top-level
 *    and SET LOCAL jit = off / set_config inside an open transaction / read-deadline connection).
 */
import { describe, expect, test } from 'bun:test';
import { readIdentitySiblings, siblingCanonical } from '../src/core/mentions/siblings.ts';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import { postgresExecutor } from '../src/core/engine-sql/dialect-postgres.ts';
import { unscopedExecutor } from '../src/core/engine-sql/brands.ts';
import * as searchReadsImpl from '../src/core/engine-sql/search-reads.ts';
import * as aliasFanoutReadsImpl from '../src/core/engine-sql/alias-fanout-reads.ts';
import { needsJitOff, runJitOffStatement } from '../src/core/postgres-engine/jit-off-statement.ts';
import { isPlainReadStatement, runBoundedStatement } from '../src/core/postgres-engine/bounded-statement.ts';
import { CheckoutGauge } from '../src/core/pool-gauge.ts';
import { makeFakeSql } from './helpers/fake-postgres-sql.ts';
import type { MentionPolicy } from '../src/core/mentions/policy.ts';

const POLICY: MentionPolicy = {
  enabled: true,
  disabledBy: null,
  typeAdds: [],
  typeRemoves: [],
  ignore: [],
  excludeSlugs: [],
  aliasDeny: [],
  multiwordAliases: true,
  siblingMerge: true,
};

describe('statement-local jitOff on hot search reads', () => {
  test('readIdentitySiblings passes { jitOff: true } on the pages lookup', async () => {
    const calls: Array<{ sql: string; params?: unknown[]; opts?: Record<string, unknown> }> = [];
    const engine = {
      executeRaw: async (sql: string, params?: unknown[], opts?: Record<string, unknown>) => {
        calls.push({ sql, params, opts });
        return [
          { slug: 'accounts/widget-co', title: 'Account sheet: Widget Co', type: 'company', identity: null },
          { slug: 'crm/widget-co', title: 'CRM record: Widget Co', type: 'company', identity: null },
        ];
      },
    };

    const remoteRes = await readIdentitySiblings(
      engine as never,
      'default',
      { slug: 'accounts/widget-co', title: 'Account sheet: Widget Co' },
      { excludePrivate: true, policy: POLICY, pack: null },
    );
    expect(remoteRes.pages.map(p => p.slug)).toEqual(['crm/widget-co']);

    const localRes = await readIdentitySiblings(
      engine as never,
      'default',
      { slug: 'accounts/widget-co', title: 'Account sheet: Widget Co' },
      { excludePrivate: false, policy: POLICY, pack: null },
    );
    expect(localRes.pages.map(p => p.slug)).toEqual(['crm/widget-co']);

    expect(calls.length).toBe(2);
    expect(calls[0]!.sql).toContain('FROM pages');
    expect(calls[0]!.opts).toEqual({ jitOff: true });
    expect(calls[1]!.opts).toEqual({ jitOff: true });
  });

  test('siblingCanonical passes { jitOff: true } when excludePrivate is true and omits it otherwise', async () => {
    const calls: Array<{ sql: string; opts?: Record<string, unknown> }> = [];
    const engine = {
      getConfigValues: async () => [],
      getConfig: async () => null,
      getSource: async () => null,
      executeRaw: async (sql: string, _params?: unknown[], opts?: Record<string, unknown>) => {
        calls.push({ sql, opts });
        return [
          { slug: 'accounts/widget-co', title: 'Account sheet: Widget Co', type: 'company', identity: null },
          { slug: 'crm/widget-co', title: 'CRM record: Widget Co', type: 'company', identity: null },
        ];
      },
    };

    const remoteCanon = await siblingCanonical(engine as never, 'default', ['crm/widget-co', 'accounts/widget-co'], { excludePrivate: true });
    const localCanon = await siblingCanonical(engine as never, 'default', ['crm/widget-co', 'accounts/widget-co'], { excludePrivate: false });
    expect(remoteCanon).toBe('accounts/widget-co');
    expect(localCanon).toBe('accounts/widget-co');

    const pagesCalls = calls.filter(c => c.sql.includes('FROM pages'));
    expect(pagesCalls.length).toBe(2);
    expect(pagesCalls[0]!.opts).toEqual({ jitOff: true });
    expect(pagesCalls[1]!.opts).toBeUndefined();
  });

  test('PostgresEngine.searchKeyword passes { jitOff: true } to executeRaw for readOrTokenShares', async () => {
    const fake = makeFakeSql(() => []);
    const engine = new PostgresEngine() as unknown as Record<string, unknown>;
    engine._sql = fake.sql;
    engine._connectionStyle = 'instance';
    engine.keywordStatementTimeout = '8s';

    const rawCalls: Array<{ sql: string; opts?: Record<string, unknown> }> = [];
    engine.executeRaw = async (sql: string, _params?: unknown[], opts?: Record<string, unknown>) => {
      rawCalls.push({ sql, opts });
      return [];
    };

    await (engine as unknown as PostgresEngine).searchKeyword('quarterly widget roadmap', { orFallback: true, orFill: true });
    const tokenShareCalls = rawCalls.filter(c => c.sql.includes('most_common_elems'));
    expect(tokenShareCalls.length).toBe(1);
    expect(tokenShareCalls[0]!.opts).toEqual({ jitOff: true });
  });

  test('search-reads and alias-fanout-reads pass { jitOff: true } on private-filtered hot search reads only', async () => {
    const calls: Array<{ sql: string; opts?: Record<string, unknown> }> = [];
    const exec = unscopedExecutor({
      dialect: 'postgres',
      capabilities: { maxBindParamsPerStatement: 65_533, transactionAdvisoryLocks: true, probesEmbeddingCast: true },
      query: async () => ({ rows: [], affectedRows: 0 }),
      run: async () => ({ rows: [], affectedRows: 0 }),
      executeRaw: async (sql: string, _params?: unknown[], opts?: Record<string, unknown>) => {
        calls.push({ sql, opts });
        return [];
      },
      unsafe: async () => ({ rows: [], affectedRows: 0 }),
      transaction: async () => { throw new Error('unexpected tx'); },
    }, 'test');

    await aliasFanoutReadsImpl.findPagesByTitles(exec, ['widget co'], ['default'], ['company'], { excludePrivate: true });
    await aliasFanoutReadsImpl.findPagesByTitles(exec, ['widget co'], ['default'], ['company'], { excludePrivate: false });
    await searchReadsImpl.supersedingPageSlugs(exec, [1, 2], { excludePrivate: true });
    await searchReadsImpl.supersedingPageSlugs(exec, [1, 2], { excludePrivate: false });
    await searchReadsImpl.aliasCanonicalRefs(exec, [{ source_id: 'default', slug: 'notes/a' }], { excludePrivate: true });
    await searchReadsImpl.aliasCanonicalRefs(exec, [{ source_id: 'default', slug: 'notes/a' }], { excludePrivate: false });
    await searchReadsImpl.readPageTwinCandidates(exec, 'notes/a', { excludePrivate: true });
    await searchReadsImpl.readPageTwinCandidates(exec, 'notes/a', { excludePrivate: false });
    await searchReadsImpl.pageCollapseFacts(exec, [1, 2], [1]);

    expect(calls.map(c => c.opts)).toEqual([
      { jitOff: true },
      undefined,
      { jitOff: true },
      undefined,
      { jitOff: true },
      undefined,
      { jitOff: true },
      undefined,
      undefined,
    ]);
  });

  test('postgresExecutor honors jitOff + readOnly at top-level (primary and localized hot standby), when jit=off, and inside transactions', async () => {
    // 1. readOnly: true opens BEGIN READ ONLY; SET LOCAL jit = off in one pipelined RTT (works on localized hot standbys with zero retries)
    const sentRo: string[] = [];
    let roReserved = 0;
    const localizedStandbyErr = Object.assign(
      new Error('Transaktionsmodus read-write kann waehrend der Wiederherstellung nicht gesetzt werden'),
      { code: '0A000' },
    );
    const makeStandbyQuery = (text: string, rows: unknown[], log: string[]) => {
      log.push(text);
      const run = () => text.startsWith('BEGIN READ WRITE') ? Promise.reject(localizedStandbyErr) : Promise.resolve(rows);
      return Object.assign(run(), { execute: run, simple: () => ({ execute: run }) });
    };
    const standbyPool = {
      unsafe: (text: string) => makeStandbyQuery(text, text.includes("current_setting('jit')") ? [{ jit: 'on' }] : [{ ok: 1 }], sentRo),
      reserve: async () => {
        roReserved++;
        return {
          unsafe: (text: string) => makeStandbyQuery(text, [{ ok: 1 }], sentRo),
          release: () => {},
          discard: () => {},
        };
      },
    };
    const execRo = postgresExecutor(standbyPool as never, {
      runUnsafe: (async () => { throw new Error('should run inside jitOff envelope when jit=on'); }) as never,
      gauge: new CheckoutGauge(),
    });
    expect(await execRo.executeRaw('SELECT 1', [], { jitOff: true })).toEqual([{ ok: 1 }]);
    expect(roReserved).toBe(1);
    expect(sentRo).toEqual([
      "SELECT current_setting('jit') AS jit",
      'BEGIN READ ONLY; SET LOCAL jit = off',
      'SELECT 1',
      'COMMIT',
    ]);

    // 2. Writes and locking SELECTs with jitOff keep BEGIN READ WRITE; SET LOCAL jit = off
    const sentRw: string[] = [];
    const poolRw = {
      unsafe: (text: string) => {
        sentRw.push(text);
        const p = Promise.resolve(text.includes("current_setting('jit')") ? [{ jit: 'on' }] : [{ ok: 1 }]);
        return Object.assign(p, { execute: () => p, simple: () => ({ execute: () => p }) });
      },
      reserve: async () => ({
        unsafe: (text: string) => {
          sentRw.push(text);
          const p = Promise.resolve([{ ok: 1 }]);
          return Object.assign(p, { execute: () => p, simple: () => ({ execute: () => p }) });
        },
        release: () => {},
        discard: () => {},
      }),
    };
    const execRw = postgresExecutor(poolRw as never, {
      runUnsafe: (async () => { throw new Error('should run inside jitOff envelope when jit=on'); }) as never,
      gauge: new CheckoutGauge(),
    });
    expect(await execRw.executeRaw('SELECT 1 FOR UPDATE', [], { jitOff: true })).toEqual([{ ok: 1 }]);
    expect(await execRw.executeRaw('INSERT INTO pages VALUES (1)', [], { jitOff: true })).toEqual([{ ok: 1 }]);
    expect(sentRw).toEqual([
      "SELECT current_setting('jit') AS jit",
      'BEGIN READ WRITE; SET LOCAL jit = off',
      'SELECT 1 FOR UPDATE',
      'COMMIT',
      'BEGIN READ WRITE; SET LOCAL jit = off',
      'INSERT INTO pages VALUES (1)',
      'COMMIT',
    ]);

    // 3. Server jit = off at top-level -> skips reservation and calls runUnsafe directly
    const sentOff: string[] = [];
    let runUnsafeCount = 0;
    const poolOff = {
      unsafe: (text: string) => {
        sentOff.push(text);
        const p = Promise.resolve([{ jit: 'off' }]);
        return Object.assign(p, { execute: () => p });
      },
      reserve: async () => { throw new Error('must not reserve when server jit=off'); },
    };
    const execOff = postgresExecutor(poolOff as never, {
      runUnsafe: (async () => { runUnsafeCount++; return [{ ok: 2 }]; }) as never,
      gauge: new CheckoutGauge(),
    });
    expect(await execOff.executeRaw('SELECT 2', [], { jitOff: true })).toEqual([{ ok: 2 }]);
    expect(await execOff.executeRaw('SELECT 3', [], { jitOff: true })).toEqual([{ ok: 2 }]);
    expect(sentOff).toEqual(["SELECT current_setting('jit') AS jit"]);
    expect(runUnsafeCount).toBe(2);

    // 4. Inside an open transaction: inTransaction: true prevents reserve() even on a handle that exposes reserve(),
    //    and a handle lacking reserve() also takes the nested path as defense-in-depth.
    for (const inTransaction of [true, undefined] as const) {
      const sentNested: string[] = [];
      const txConn = {
        unsafe: (text: string) => {
          sentNested.push(text);
          const p = Promise.resolve(text.includes("current_setting('jit')") ? [{ jit: 'on' }] : [{ ok: 3 }]);
          return Object.assign(p, { execute: () => p });
        },
        ...(inTransaction ? { reserve: async () => { throw new Error('must not reserve when inTransaction is true'); } } : {}),
      };
      const execNested = postgresExecutor(txConn as never, {
        runUnsafe: (async () => { throw new Error('nested jit=on pipelines directly'); }) as never,
        gauge: new CheckoutGauge(),
        ...(inTransaction ? { inTransaction } : {}),
      });
      expect(await execNested.executeRaw('SELECT 3', [], { jitOff: true })).toEqual([{ ok: 3 }]);
      expect(sentNested).toEqual([
        "SELECT current_setting('jit') AS jit",
        'SET LOCAL jit = off',
        'SELECT 3',
        "SELECT set_config('jit', $1, true)",
      ]);
    }
  });

  test('postgresExecutor.executeRaw and PostgresEngine.executeRaw reject pre-aborted signal before sending SQL', async () => {
    const ac = new AbortController();
    ac.abort();
    for (const inTransaction of [false, true]) {
      const sent: string[] = [];
      const conn = {
        unsafe: (q: string) => {
          sent.push(q);
          const p = Promise.resolve([{ jit: 'on' }]);
          return Object.assign(p, { execute: () => p });
        },
        reserve: async () => { throw new Error('must not reserve'); },
      };
      const exec = postgresExecutor(conn as never, {
        runUnsafe: (async () => { throw new Error('must not runUnsafe'); }) as never,
        gauge: new CheckoutGauge(),
        inTransaction,
      });
      await expect(exec.executeRaw('SELECT 1', [], { jitOff: true, signal: ac.signal })).rejects.toMatchObject({ name: 'AbortError' });
      expect(sent).toEqual([]);
    }

    const pgSent: string[] = [];
    const pgEngine = new PostgresEngine() as unknown as Record<string, unknown>;
    pgEngine._sql = {
      unsafe: (q: string) => { pgSent.push(q); return Promise.resolve([{ jit: 'on' }]); },
      reserve: async () => { throw new Error('must not reserve'); },
    };
    await expect((pgEngine as unknown as PostgresEngine).executeRaw('SELECT 1', [], { jitOff: true, signal: ac.signal })).rejects.toMatchObject({ name: 'AbortError' });
    expect(pgSent).toEqual([]);
  });

  test('runJitOffStatement nested path routes signalled current_setting probe through run() and aborts before SET LOCAL', async () => {
    const ac = new AbortController();
    const sent: string[] = [];
    const txConn = {
      unsafe: (q: string) => {
        sent.push('unsafe:' + q);
        const p = Promise.resolve([{ jit: 'on' }]);
        return Object.assign(p, { execute: () => p });
      },
    };
    const run = async (_c: unknown, q: string) => {
      sent.push('run:' + q);
      ac.abort();
      return [{ jit: 'on' }];
    };
    await expect(runJitOffStatement(txConn as never, true, 'SELECT 1', [], { signal: ac.signal }, run as never, () => {}))
      .rejects.toMatchObject({ name: 'AbortError' });
    expect(sent).toEqual(["run:SELECT current_setting('jit') AS jit"]);
  });

  test('needsJitOff races a stalled server jit probe against AbortSignal without poisoning the cache', async () => {
    let resolveProbe!: (rows: Array<{ jit: string }>) => void;
    const pool = {
      unsafe: () => new Promise<Array<{ jit: string }>>((resolve) => { resolveProbe = resolve; }),
    };
    const ac = new AbortController();
    const pending = needsJitOff(pool as never, false, ac.signal);
    ac.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    resolveProbe([{ jit: 'off' }]);
    expect(await needsJitOff(pool as never, false)).toBe(false);
  });

  test('isPlainReadStatement and runBoundedStatement fail closed to BEGIN READ WRITE for writes, CTE DML, locking, and timeoutMs', async () => {
    // Plain reads (including WITH CTEs and literals/comments containing write/locking tokens) -> true
    const plainReads = [
      'SELECT 1',
      'WITH s AS (SELECT 1 AS n) SELECT * FROM s',
      "SELECT slug FROM pages WHERE title = 'plan for update; delete from pages'",
      '/* for update */ SELECT slug FROM pages -- delete from pages\nWHERE id = $1',
      'SELECT slug FROM pages WHERE body = $q$insert into t; for share$q$',
      "SELECT E'it\\'s for update' AS s",
      `SELECT /* outer /* inner for update */ still comment */ "col's" FROM pages`,
    ];
    for (const q of plainReads) expect(isPlainReadStatement(q)).toBe(true);

    // Every mutating, CTE-DML, locking, multi-statement, EXPLAIN, or sequence-advancing query -> false
    const nonPlain = [
      'WITH s AS (SELECT id FROM pages) UPDATE pages SET title = $1 FROM s WHERE pages.id = s.id',
      'WITH s AS (SELECT id FROM pages) DELETE FROM pages USING s WHERE pages.id = s.id',
      'WITH s AS (SELECT 1 AS x) INSERT INTO t(x) SELECT x FROM s',
      'WITH d AS (/* note */ DELETE FROM pages RETURNING id) SELECT * FROM d',
      'SELECT * INTO temp_copy FROM pages',
      '/* diag */ EXPLAIN ANALYZE DELETE FROM pages',
      'EXPLAIN SELECT 1',
      'SELECT 1; DELETE FROM pages WHERE id = 1',
      "SELECT nextval('pages_id_seq')",
      'SELECT 1 FROM pages FOR UPDATE',
      'SELECT 1 FROM pages FOR SHARE',
      'SELECT 1 FROM pages FOR /* c */ NO KEY UPDATE',
      'SELECT /* unterminated',
      "SELECT 'unterminated",
      'SELECT $tag$unterminated',
    ];
    for (const q of nonPlain) expect(isPlainReadStatement(q)).toBe(false);

    // Verify runBoundedStatement envelopes directly: WITH CTE read -> BEGIN READ ONLY; modifying WITH CTE, FOR SHARE, and timeoutMs+jitOff -> BEGIN READ WRITE
    const sent: string[] = [];
    const pool = {
      reserve: async () => ({
        unsafe: (q: string) => {
          sent.push(q);
          const p = Promise.resolve([{ ok: 1 }]);
          return Object.assign(p, { execute: () => p, simple: () => ({ execute: () => p }) });
        },
        release: () => {},
        discard: () => {},
      }),
    };
    await runBoundedStatement(pool as never, 'WITH s AS (SELECT 1) SELECT * FROM s', [], { jitOff: true }, () => {});
    await runBoundedStatement(pool as never, 'WITH d AS (DELETE FROM pages RETURNING id) SELECT * FROM d', [], { jitOff: true }, () => {});
    await runBoundedStatement(pool as never, 'SELECT 1 FROM pages FOR SHARE', [], { jitOff: true }, () => {});
    await runBoundedStatement(pool as never, 'SELECT 1', [], { jitOff: true, timeoutMs: 5_000 }, () => {});
    expect(sent.filter(s => s.startsWith('BEGIN'))).toEqual([
      'BEGIN READ ONLY; SET LOCAL jit = off',
      'BEGIN READ WRITE; SET LOCAL jit = off',
      'BEGIN READ WRITE; SET LOCAL jit = off',
      'BEGIN READ WRITE; SET LOCAL jit = off; SET LOCAL statement_timeout = 5000',
    ]);
  });

  test('postgresExecutor.transaction propagates inTransaction: true even when txConn exposes reserve()', async () => {
    const sent: string[] = [];
    const txConn = {
      unsafe: (q: string) => {
        sent.push(q);
        const p = Promise.resolve(q.includes("current_setting('jit')") ? [{ jit: 'on' }] : [{ ok: 1 }]);
        return Object.assign(p, { execute: () => p });
      },
      reserve: async () => { throw new Error('must not reserve when transaction propagated inTransaction: true'); },
    };
    const pool = {
      begin: (_mode: unknown, fn: (tx: unknown) => Promise<unknown>) => fn(txConn),
      reserve: async () => { throw new Error('must not reserve inside transaction'); },
    };
    const exec = postgresExecutor(pool as never, {
      runUnsafe: (async () => { throw new Error('unexpected'); }) as never,
      gauge: new CheckoutGauge(),
    });
    expect(await exec.transaction((tx) => tx.executeRaw('SELECT 1', [], { jitOff: true }))).toEqual([{ ok: 1 }]);
    expect(sent).toEqual([
      "SELECT current_setting('jit') AS jit",
      'SET LOCAL jit = off',
      'SELECT 1',
      "SELECT set_config('jit', $1, true)",
    ]);
  });
});
