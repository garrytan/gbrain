/**
 * Statement-local `jitOff: true` on hot search read paths:
 *  - src/core/mentions/siblings.ts (readIdentitySiblings, siblingCanonical when excludePrivate)
 *  - src/core/postgres-engine.ts (readOrTokenShares in searchKeyword's OR-fallback / orFill arm)
 *  - src/core/engine-sql/search-reads.ts + alias-fanout-reads.ts (rows() forwarding opts,
 *    private-filtered hot search reads passing { jitOff: true }, and postgresExecutor honoring it
 *    both at top-level and inside an open transaction / read-deadline connection).
 */
import { describe, expect, test } from 'bun:test';
import { readIdentitySiblings, siblingCanonical } from '../src/core/mentions/siblings.ts';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import { postgresExecutor } from '../src/core/engine-sql/dialect-postgres.ts';
import { unscopedExecutor } from '../src/core/engine-sql/brands.ts';
import * as searchReadsImpl from '../src/core/engine-sql/search-reads.ts';
import * as aliasFanoutReadsImpl from '../src/core/engine-sql/alias-fanout-reads.ts';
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

  test('postgresExecutor honors jitOff: true at top-level (jit=on vs jit=off) and inside an open transaction', async () => {
    // 1. Server jit = on at top-level -> reserves connection, runs BEGIN READ WRITE; SET LOCAL jit = off, query, COMMIT
    const sentOn: string[] = [];
    let reservedCount = 0;
    const makeQuery = (text: string, rows: unknown[]) => {
      sentOn.push(text);
      const p = Promise.resolve(rows);
      return Object.assign(p, { execute: () => p, simple: () => ({ execute: () => p }) });
    };
    const poolOn = {
      unsafe: (text: string) => makeQuery(text, text.includes("current_setting('jit')") ? [{ jit: 'on' }] : [{ ok: 1 }]),
      reserve: async () => {
        reservedCount++;
        return {
          unsafe: (text: string) => makeQuery(text, [{ ok: 1 }]),
          release: () => {},
          discard: () => {},
        };
      },
    };
    const execOn = postgresExecutor(poolOn as never, {
      runUnsafe: (async () => { throw new Error('should run inside jitOff envelope when jit=on'); }) as never,
      gauge: new CheckoutGauge(),
    });
    expect(await execOn.executeRaw('SELECT 1', [], { jitOff: true })).toEqual([{ ok: 1 }]);
    expect(reservedCount).toBe(1);
    expect(sentOn).toEqual([
      "SELECT current_setting('jit') AS jit",
      'BEGIN READ WRITE; SET LOCAL jit = off',
      'SELECT 1',
      'COMMIT',
    ]);

    // 2. Server jit = off at top-level -> skips reservation and calls runUnsafe directly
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

    // 3. Inside an open transaction (inTransaction: true) -> never calls reserve(), sets & restores jit locally
    const sentNested: string[] = [];
    const txConn = {
      unsafe: (text: string) => {
        sentNested.push(text);
        const p = Promise.resolve(text.includes("current_setting('jit')") ? [{ jit: 'on' }] : [{ ok: 3 }]);
        return Object.assign(p, { execute: () => p });
      },
    };
    const execNested = postgresExecutor(txConn as never, {
      runUnsafe: (async () => { throw new Error('nested jit=on pipelines directly'); }) as never,
      gauge: new CheckoutGauge(),
      inTransaction: true,
    });
    expect(await execNested.executeRaw('SELECT 3', [], { jitOff: true })).toEqual([{ ok: 3 }]);
    expect(sentNested).toEqual([
      "SELECT current_setting('jit') AS jit",
      'SET LOCAL jit = off',
      'SELECT 3',
      "SELECT set_config('jit', $1, true)",
    ]);
  });

  test('postgresExecutor.executeRaw with jitOff rejects pre-aborted signal before sending SQL', async () => {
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
  });

  test('postgresExecutor.transaction propagates inTransaction: true to executeRaw({ jitOff: true })', async () => {
    const sent: string[] = [];
    const txConn = {
      unsafe: (q: string) => {
        sent.push(q);
        const p = Promise.resolve(q.includes("current_setting('jit')") ? [{ jit: 'on' }] : [{ ok: 1 }]);
        return Object.assign(p, { execute: () => p });
      },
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

  test('postgresExecutor.executeRaw({ jitOff: true }) falls back to BEGIN on hot-standby 0A000 and caches per pool', async () => {
    const sent: string[] = [];
    let standby = true;
    const standbyErr = Object.assign(new Error('cannot set transaction read-write mode during recovery'), { code: '0A000' });
    const roErr = Object.assign(new Error('cannot execute INSERT in a read-only transaction'), { code: '25006' });
    let failWritesInPlainBegin = false;
    let inReadWrite = false;
    const pool = {
      unsafe: (q: string) => {
        sent.push(q);
        const p = Promise.resolve([{ jit: 'on' }]);
        return Object.assign(p, { execute: () => p });
      },
      reserve: async () => ({
        unsafe: (q: string) => {
          sent.push(q);
          const run = () => {
            if (q.startsWith('BEGIN READ WRITE')) {
              inReadWrite = !standby;
              return standby ? Promise.reject(standbyErr) : Promise.resolve([]);
            }
            if (q.startsWith('BEGIN')) {
              inReadWrite = false;
              return Promise.resolve([]);
            }
            if (q.startsWith('INSERT') && (standby || (failWritesInPlainBegin && !inReadWrite))) return Promise.reject(roErr);
            return Promise.resolve([{ ok: 1 }]);
          };
          const query = {
            simple: () => ({ execute: run }),
            execute: run,
          };
          return query;
        },
        release: () => {},
        discard: () => {},
      }),
    };
    const exec = postgresExecutor(pool as never, {
      runUnsafe: (async () => { throw new Error('unexpected'); }) as never,
      gauge: new CheckoutGauge(),
    });

    // Call 1 on hot standby: BEGIN READ WRITE fails 0A000 -> retries inside BEGIN; SET LOCAL jit = off
    expect(await exec.executeRaw('SELECT 1', [], { jitOff: true })).toEqual([{ ok: 1 }]);
    expect(sent).toEqual([
      "SELECT current_setting('jit') AS jit",
      'BEGIN READ WRITE; SET LOCAL jit = off',
      'SELECT 1',
      'COMMIT',
      'BEGIN; SET LOCAL jit = off',
      'SELECT 1',
      'COMMIT',
    ]);

    // Call 2 on same hot-standby pool: skips BEGIN READ WRITE directly
    sent.length = 0;
    expect(await exec.executeRaw('SELECT 2', [], { jitOff: true })).toEqual([{ ok: 1 }]);
    expect(sent).toEqual([
      'BEGIN; SET LOCAL jit = off',
      'SELECT 2',
      'COMMIT',
    ]);

    // Write on hot standby still reports 25006 (not 0A000) and keeps pool marked standby
    sent.length = 0;
    await expect(exec.executeRaw('INSERT INTO pages VALUES (1)', [], { jitOff: true })).rejects.toMatchObject({ code: '25006' });
    sent.length = 0;
    expect(await exec.executeRaw('SELECT 3', [], { jitOff: true })).toEqual([{ ok: 1 }]);
    expect(sent[0]).toBe('BEGIN; SET LOCAL jit = off');

    // After promotion to primary with inherited default_transaction_read_only = on, 25006 self-heals back to BEGIN READ WRITE
    standby = false;
    failWritesInPlainBegin = true;
    sent.length = 0;
    expect(await exec.executeRaw('INSERT INTO pages VALUES (2)', [], { jitOff: true })).toEqual([{ ok: 1 }]);
    expect(sent[0]).toBe('BEGIN; SET LOCAL jit = off');
    expect(sent).toContain('BEGIN READ WRITE; SET LOCAL jit = off');
    sent.length = 0;
    expect(await exec.executeRaw('SELECT 4', [], { jitOff: true })).toEqual([{ ok: 1 }]);
    expect(sent[0]).toBe('BEGIN READ WRITE; SET LOCAL jit = off');
  });
});
