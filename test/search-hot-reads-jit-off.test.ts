/**
 * Statement-local `jitOff: true` on hot search read paths:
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
import { runBoundedStatement } from '../src/core/postgres-engine/bounded-statement.ts';
import { CheckoutGauge } from '../src/core/pool-gauge.ts';
import { withRequestSignal } from '../src/core/request-signal.ts';
import { holdSearchConnection, SEARCH_CONNECTION_LIMIT, withSearchConnectionBudget } from '../src/core/search/connection-budget.ts';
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

  test('PostgresEngine.searchKeyword passes { jitOff: true } to executeRaw for readOrTokenShares on excludePrivate reads only', async () => {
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

    await (engine as unknown as PostgresEngine).searchKeyword('quarterly widget roadmap', { orFallback: true, orFill: true, excludePrivate: true });
    await (engine as unknown as PostgresEngine).searchKeyword('quarterly widget roadmap', { orFallback: true, orFill: true });
    const tokenShareCalls = rawCalls.filter(c => c.sql.includes('most_common_elems'));
    expect(tokenShareCalls.length).toBe(2);
    expect(tokenShareCalls[0]!.opts).toEqual({ jitOff: true });
    expect(tokenShareCalls[1]!.opts).toBeUndefined();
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

  test('postgresExecutor honors jitOff with BEGIN READ ONLY at top-level (primary and localized hot standby), when jit=off, and inside transactions', async () => {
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

  test('runJitOffStatement nested path forwards signal to run(), skips SET LOCAL on probe abort/rejection, and succeeds when un-aborted', async () => {
    const ac1 = new AbortController();
    const seenOpts1: unknown[] = [];
    const sent1: string[] = [];
    const txConn1 = {
      unsafe: (q: string) => {
        sent1.push('unsafe:' + q);
        const p = Promise.resolve([{ jit: 'on' }]);
        return Object.assign(p, { execute: () => p });
      },
    };
    const run1 = async (_c: unknown, q: string, _p: unknown, o: unknown) => {
      sent1.push('run:' + q);
      seenOpts1.push(o);
      ac1.abort();
      return [{ jit: 'on' }];
    };
    await expect(runJitOffStatement(txConn1 as never, true, 'SELECT 1', [], { signal: ac1.signal }, run1 as never, () => {}))
      .rejects.toMatchObject({ name: 'AbortError' });
    expect(sent1).toEqual(["run:SELECT current_setting('jit') AS jit"]);
    expect(seenOpts1).toEqual([{ signal: ac1.signal }]);

    // Mid-probe rejection skips SET LOCAL
    const ac2 = new AbortController();
    const sent2: string[] = [];
    const txConn2 = {
      unsafe: (q: string) => {
        sent2.push('unsafe:' + q);
        const p = Promise.resolve([{ jit: 'on' }]);
        return Object.assign(p, { execute: () => p });
      },
    };
    const run2 = async (_c: unknown, q: string, _p: unknown, o: unknown) => {
      sent2.push('run:' + q);
      expect(o).toEqual({ signal: ac2.signal });
      throw new DOMException('aborted', 'AbortError');
    };
    await expect(runJitOffStatement(txConn2 as never, true, 'SELECT 1', [], { signal: ac2.signal }, run2 as never, () => {}))
      .rejects.toMatchObject({ name: 'AbortError' });
    expect(sent2).toEqual(["run:SELECT current_setting('jit') AS jit"]);

    // Non-aborted signalled nested flow runs probe, SET LOCAL, read via run(), and restore
    const ac3 = new AbortController();
    const sent3: string[] = [];
    const txConn3 = {
      unsafe: (q: string) => {
        sent3.push('unsafe:' + q);
        const p = Promise.resolve([]);
        return Object.assign(p, { execute: () => p });
      },
    };
    const run3 = async (_c: unknown, q: string, _p: unknown, o: unknown) => {
      sent3.push('run:' + q);
      expect((o as { signal?: AbortSignal }).signal).toBe(ac3.signal);
      return q.includes("current_setting('jit')") ? [{ jit: 'on' }] : [{ ok: 7 }];
    };
    expect(await runJitOffStatement(txConn3 as never, true, 'SELECT 7', [], { signal: ac3.signal }, run3 as never, () => {}))
      .toEqual([{ ok: 7 }]);
    expect(sent3).toEqual([
      "run:SELECT current_setting('jit') AS jit",
      'unsafe:SET LOCAL jit = off',
      'run:SELECT 7',
      "unsafe:SELECT set_config('jit', $1, true)",
    ]);
  });

  test('needsJitOff evicts stalled probes without unfenced cancel (#5466), supports partial multi-waiter abort, and caches late valid answers', async () => {
    // 1. Stalled probe evicted on last waiter abort without calling unfenced cancel(), so next caller succeeds on a fresh probe
    let calls = 0;
    let cancelled = 0;
    const pool = {
      unsafe: () => {
        calls++;
        if (calls === 1) {
          const p = new Promise<Array<{ jit: string }>>(() => {});
          return Object.assign(p, { cancel: () => { cancelled++; return Promise.resolve(); } });
        }
        return Promise.resolve([{ jit: 'off' }]);
      },
    };
    const ac = new AbortController();
    const pending = needsJitOff(pool as never, false, ac.signal);
    ac.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(cancelled).toBe(0);
    expect(await needsJitOff(pool as never, false)).toBe(false);
    expect(calls).toBe(2);
    // Settled result is cached (no 3rd probe)
    expect(await needsJitOff(pool as never, false)).toBe(false);
    expect(calls).toBe(2);

    // 2. Unsignalled caller on slow probe times out fail-safe to true without unfenced cancel(); late valid response populates cache
    let calls2 = 0;
    let cancelled2 = 0;
    let resolveSlow!: (rows: Array<{ jit: string }>) => void;
    const pool2 = {
      unsafe: () => {
        calls2++;
        const p = new Promise<Array<{ jit: string }>>((resolve) => { resolveSlow = resolve; });
        return Object.assign(p, { cancel: () => { cancelled2++; return Promise.resolve(); } });
      },
    };
    expect(await needsJitOff(pool2 as never, false, undefined, 25)).toBe(true);
    expect(cancelled2).toBe(0);
    resolveSlow([{ jit: 'off' }]);
    await Promise.resolve();
    expect(await needsJitOff(pool2 as never, false)).toBe(false);
    expect(calls2).toBe(1);

    // 3. Multi-waiter partial abort keeps probe alive for remaining waiter and caches its settled result
    let calls3 = 0;
    let resolveShared!: (rows: Array<{ jit: string }>) => void;
    const pool3 = {
      unsafe: () => {
        calls3++;
        return new Promise<Array<{ jit: string }>>((resolve) => { resolveShared = resolve; });
      },
    };
    const acW1 = new AbortController();
    const w1 = needsJitOff(pool3 as never, false, acW1.signal);
    const w2 = needsJitOff(pool3 as never, false);
    acW1.abort();
    await expect(w1).rejects.toMatchObject({ name: 'AbortError' });
    resolveShared([{ jit: 'off' }]);
    expect(await w2).toBe(false);
    expect(await needsJitOff(pool3 as never, false)).toBe(false);
    expect(calls3).toBe(1);

    // 4. Rejected probe evicts without poisoning cache
    let calls4 = 0;
    const pool4 = {
      unsafe: () => {
        calls4++;
        if (calls4 === 1) return Promise.reject(new Error('transient'));
        return Promise.resolve([{ jit: 'off' }]);
      },
    };
    expect(await needsJitOff(pool4 as never, false)).toBe(true);
    expect(await needsJitOff(pool4 as never, false)).toBe(false);
    expect(calls4).toBe(2);
  });

  test('executeRaw forwards opts.signal and ambient requestSignal() through budget, JIT probe, and pool reservation', async () => {
    // 1. postgresExecutor.executeRaw aborts stalled JIT probe via explicit opts.signal
    let stalledCancel = 0;
    const poolProbe = {
      unsafe: () => Object.assign(new Promise(() => {}), { cancel: () => { stalledCancel++; return Promise.resolve(); } }),
      reserve: async () => { throw new Error('must not reserve'); },
    };
    const execProbe = postgresExecutor(poolProbe as never, {
      runUnsafe: (async () => { throw new Error('must not runUnsafe'); }) as never,
      gauge: new CheckoutGauge(),
    });
    const acProbe = new AbortController();
    const pProbe = execProbe.executeRaw('SELECT 1', [], { jitOff: true, signal: acProbe.signal });
    acProbe.abort();
    await expect(pProbe).rejects.toMatchObject({ name: 'AbortError' });
    expect(stalledCancel).toBe(0);

    // 2. PostgresEngine.executeRaw aborts stalled JIT probe via explicit opts.signal
    const pgProbe = new PostgresEngine() as unknown as Record<string, unknown>;
    pgProbe._sql = {
      unsafe: () => Object.assign(new Promise(() => {}), { cancel: () => Promise.resolve() }),
      reserve: async () => { throw new Error('must not reserve'); },
    };
    const acPgProbe = new AbortController();
    const pPgProbe = (pgProbe as unknown as PostgresEngine).executeRaw('SELECT 1', [], { jitOff: true, signal: acPgProbe.signal });
    acPgProbe.abort();
    await expect(pPgProbe).rejects.toMatchObject({ name: 'AbortError' });

    // 3. Ambient requestSignal() cancels blocked reserve() for both postgresExecutor and PostgresEngine (zero SQL sent after abort)
    for (const kind of ['executor', 'engine'] as const) {
      let releaseReserve!: () => void;
      let markReserveEntered!: () => void;
      const reserveEntered = new Promise<void>((r) => { markReserveEntered = r; });
      let markReleasedLate!: () => void;
      const lateReleased = new Promise<void>((r) => { markReleasedLate = r; });
      let releasedLate = 0;
      const sent: string[] = [];
      const pool = {
        unsafe: () => Promise.resolve([{ jit: 'on' }]),
        reserve: () => new Promise((resolve) => {
          markReserveEntered();
          releaseReserve = () => resolve({
            unsafe: (q: string) => {
              sent.push(q);
              const p = Promise.resolve([{ ok: 1 }]);
              return Object.assign(p, { execute: () => p, simple: () => ({ execute: () => p }) });
            },
            release: () => { releasedLate++; markReleasedLate(); },
            discard: () => {},
          });
        }),
      };
      // Warm serverJit cache to 'on'
      expect(await needsJitOff(pool as never, false)).toBe(true);
      const ac = new AbortController();
      let pending: Promise<unknown[]>;
      if (kind === 'executor') {
        const exec = postgresExecutor(pool as never, { runUnsafe: (async () => [{ ok: 1 }]) as never, gauge: new CheckoutGauge() });
        pending = withRequestSignal(ac.signal, () => exec.executeRaw('SELECT 1', [], { jitOff: true }));
      } else {
        const eng = new PostgresEngine() as unknown as Record<string, unknown>;
        eng._sql = pool;
        pending = withRequestSignal(ac.signal, () => (eng as unknown as PostgresEngine).executeRaw('SELECT 1', [], { jitOff: true }));
      }
      await reserveEntered;
      ac.abort();
      await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
      releaseReserve();
      await lateReleased;
      expect(sent).toEqual([]);
      expect(releasedLate).toBe(1);
    }

    // 4. Ambient requestSignal() cancels queued holdSearchConnection budget wait
    const budgetPool = {
      unsafe: () => Promise.resolve([{ jit: 'off' }]),
      reserve: async () => { throw new Error('must not reserve'); },
    };
    const budgetExec = postgresExecutor(budgetPool as never, {
      runUnsafe: (async () => [{ ok: 1 }]) as never,
      gauge: new CheckoutGauge(),
    });
    const releasers: Array<() => void> = [];
    await withSearchConnectionBudget(async () => {
      const holders = Array.from({ length: SEARCH_CONNECTION_LIMIT }, () =>
        holdSearchConnection(() => new Promise<void>((r) => { releasers.push(r); })),
      );
      const acBudget = new AbortController();
      const queued = withRequestSignal(acBudget.signal, () => budgetExec.executeRaw('SELECT 1', [], { jitOff: true }));
      await Promise.resolve();
      acBudget.abort();
      await expect(queued).rejects.toMatchObject({ name: 'AbortError' });
      for (const r of releasers) r();
      await Promise.all(holders);
    });

    // 5. Ambient requestSignal() preserves 1-RTT pipelining (does NOT route through runUnsafe cancelFence), and discards reserved connection on mid-flight abort
    const pipeSent: string[] = [];
    let runUnsafeCalls = 0;
    const pipePool = {
      unsafe: () => Promise.resolve([{ jit: 'on' }]),
      reserve: async () => ({
        unsafe: (q: string) => {
          pipeSent.push(q);
          const p = Promise.resolve([{ ok: 9 }]);
          return Object.assign(p, { execute: () => p, simple: () => ({ execute: () => p }) });
        },
        release: () => {},
        discard: () => {},
      }),
    };
    const pipeExec = postgresExecutor(pipePool as never, {
      runUnsafe: (async () => { runUnsafeCalls++; return [{ ok: 9 }]; }) as never,
      gauge: new CheckoutGauge(),
    });
    const liveReq = new AbortController();
    expect(await withRequestSignal(liveReq.signal, () => pipeExec.executeRaw('SELECT 9', [], { jitOff: true }))).toEqual([{ ok: 9 }]);
    expect(runUnsafeCalls).toBe(0);
    expect(pipeSent).toEqual(['BEGIN READ ONLY; SET LOCAL jit = off', 'SELECT 9', 'COMMIT']);

    // Mid-flight ambient abort retires reserved connection synchronously without hanging
    let midDiscarded = 0;
    let midReadCancelled = 0;
    let markReadSent!: () => void;
    const readSent = new Promise<void>((r) => { markReadSent = r; });
    const midPool = {
      unsafe: () => Promise.resolve([{ jit: 'on' }]),
      reserve: async () => ({
        unsafe: (q: string) => {
          if (q === 'SELECT pg_sleep(5)') {
            markReadSent();
            const never = new Promise(() => {});
            return Object.assign(never, { execute: () => Object.assign(never, { cancel: () => { midReadCancelled++; return Promise.resolve(); } }) });
          }
          const p = Promise.resolve([]);
          return Object.assign(p, { execute: () => p, simple: () => ({ execute: () => p }) });
        },
        release: () => {},
        discard: () => { midDiscarded++; },
      }),
    };
    const midExec = postgresExecutor(midPool as never, {
      runUnsafe: (async () => { throw new Error('ambient path must pipeline'); }) as never,
      gauge: new CheckoutGauge(),
    });
    const midAc = new AbortController();
    const midPending = withRequestSignal(midAc.signal, () => midExec.executeRaw('SELECT pg_sleep(5)', [], { jitOff: true }));
    await readSent;
    midAc.abort();
    await expect(midPending).rejects.toMatchObject({ name: 'AbortError' });
    expect(midReadCancelled).toBe(1);
    expect(midDiscarded).toBe(1);
  });

  test('runBoundedStatement discards a stalled open/COMMIT connection on cancellable abort and retries 25006 under BEGIN READ WRITE', async () => {
    // 1. Stalled open on cancellable jitOff read discards reserved connection past settleMs instead of hanging
    let discarded = 0;
    const stalledPool = {
      reserve: async () => ({
        unsafe: (q: string) => {
          if (q.startsWith('BEGIN')) {
            const never = new Promise(() => {});
            return Object.assign(never, { execute: () => never, simple: () => ({ execute: () => never }) });
          }
          const p = Promise.resolve([]);
          return Object.assign(p, { execute: () => p });
        },
        release: () => {},
        discard: () => { discarded++; },
      }),
    };
    const ac = new AbortController();
    const runStub = async () => {
      ac.abort();
      throw new DOMException('aborted', 'AbortError');
    };
    await expect(runBoundedStatement(stalledPool as never, 'SELECT 1', [], { jitOff: true, signal: ac.signal }, () => {}, runStub as never, 25))
      .rejects.toMatchObject({ name: 'AbortError' });
    expect(discarded).toBe(1);

    // 2. Mutating UDF invoked via SELECT rejects 25006 in BEGIN READ ONLY and retries once in BEGIN READ WRITE
    const retrySent: string[] = [];
    let attempt = 0;
    const retryPool = {
      reserve: async () => ({
        unsafe: (q: string) => {
          retrySent.push(q);
          if (q === 'SELECT app.refresh_cache()') {
            attempt++;
            const p = attempt === 1
              ? Promise.reject(Object.assign(new Error('cannot execute UPDATE in a read-only transaction'), { code: '25006' }))
              : Promise.resolve([{ refreshed: true }]);
            return Object.assign(p, { execute: () => p });
          }
          const p = Promise.resolve([]);
          return Object.assign(p, { execute: () => p, simple: () => ({ execute: () => p }) });
        },
        release: () => {},
        discard: () => {},
      }),
    };
    expect(await runBoundedStatement(retryPool as never, 'SELECT app.refresh_cache()', [], { jitOff: true }, () => {}))
      .toEqual([{ refreshed: true }]);
    expect(retrySent.filter(s => s.startsWith('BEGIN'))).toEqual([
      'BEGIN READ ONLY; SET LOCAL jit = off',
      'BEGIN READ WRITE; SET LOCAL jit = off',
    ]);

    // 3. Hot standby: 25006 retry rejects BEGIN READ WRITE with 0A000 -> rethrows original 25006 without running sql a second time
    const standbySent: string[] = [];
    const standbyPool = {
      reserve: async () => ({
        unsafe: (q: string) => {
          standbySent.push(q);
          if (q.startsWith('BEGIN READ WRITE')) {
            const p = Promise.reject(Object.assign(new Error('cannot set transaction read-write mode during recovery'), { code: '0A000' }));
            return Object.assign(p, { execute: () => p, simple: () => ({ execute: () => p }) });
          }
          if (q === 'SELECT app.refresh_cache()') {
            const p = Promise.reject(Object.assign(new Error('cannot execute UPDATE in a read-only transaction'), { code: '25006' }));
            return Object.assign(p, { execute: () => p });
          }
          const p = Promise.resolve([]);
          return Object.assign(p, { execute: () => p, simple: () => ({ execute: () => p }) });
        },
        release: () => {},
        discard: () => {},
      }),
    };
    await expect(runBoundedStatement(standbyPool as never, 'SELECT app.refresh_cache()', [], { jitOff: true }, () => {}))
      .rejects.toMatchObject({ code: '25006' });
    expect(standbySent).toEqual([
      'BEGIN READ ONLY; SET LOCAL jit = off',
      'SELECT app.refresh_cache()',
      'COMMIT',
      'BEGIN READ WRITE; SET LOCAL jit = off',
    ]);
  });

  test('runBoundedStatement selects BEGIN READ ONLY for plain reads and fails closed to BEGIN READ WRITE for writes, CTE DML, locking, lexer traps, and timeoutMs', async () => {
    const captureBegin = async (sql: string, opts: { jitOff?: boolean; timeoutMs?: number } = { jitOff: true }) => {
      let begin = '';
      const pool = {
        reserve: async () => ({
          unsafe: (q: string) => {
            if (q.startsWith('BEGIN')) begin = q;
            const p = Promise.resolve([{ ok: 1 }]);
            return Object.assign(p, { execute: () => p, simple: () => ({ execute: () => p }) });
          },
          release: () => {},
          discard: () => {},
        }),
      };
      await runBoundedStatement(pool as never, sql, [], opts, () => {});
      return begin;
    };

    const plainReads = [
      'SELECT 1',
      'SELECT 1;',
      'SELECT col$x$ FROM pages',
      'SELECT "comment", "set", "lock", "security" FROM pages',
      'WITH s AS (SELECT 1 AS n) SELECT * FROM s',
      "SELECT slug FROM pages WHERE title = 'plan for update; delete from pages'",
      '/* for update */ SELECT slug FROM pages -- delete from pages\nWHERE id = $1',
      'SELECT slug FROM pages WHERE body = $q$insert into t; for share$q$',
      "SELECT E'it\\'s for update' AS s",
      `SELECT /* outer /* inner for update */ still comment */ "col's" FROM pages`,
    ];
    for (const q of plainReads) {
      expect(await captureBegin(q)).toBe('BEGIN READ ONLY; SET LOCAL jit = off');
    }

    const nonPlain = [
      'WITH s AS (SELECT id FROM pages) UPDATE pages SET title = $1 FROM s WHERE pages.id = s.id',
      'WITH s AS (SELECT id FROM pages) DELETE FROM pages USING s WHERE pages.id = s.id',
      'WITH s AS (SELECT 1 AS x) INSERT INTO t(x) SELECT x FROM s',
      'WITH d AS (/* note */ DELETE FROM pages RETURNING id) SELECT * FROM d',
      'SELECT * INTO temp_copy FROM pages',
      '/* diag */ EXPLAIN ANALYZE DELETE FROM pages',
      'EXPLAIN SELECT 1',
      'SELECT 1; DELETE FROM pages WHERE id = 1',
      'SELECT a$x$ FROM t; DELETE FROM t WHERE c = a$x$',
      'WITH d AS (SELECT a$x$ FROM t), u AS (UPDATE t SET c = a$x$) SELECT * FROM u',
      'SELECT 1 FROM pages -- note\rFOR UPDATE',
      'WITH a AS (SELECT 1) -- note\r, b AS (INSERT INTO t VALUES (1) RETURNING id) SELECT * FROM b',
      "SELECT E'a'\n'\\'' AS v",
      "SELECT E'a' /* c */\n'\\'' AS v",
      "SELECT \u00e9e'\\' || '' FROM t FOR UPDATE -- '",
      'SELECT U&"nextv\\0061l"(\'s\')',
      'SELECT "nextval"(\'pages_id_seq\')',
      "SELECT nextval('pages_id_seq')",
      'SELECT 1 FROM pages FOR UPDATE',
      'SELECT 1 FROM pages FOR SHARE',
      'SELECT 1 FROM pages FOR /* c */ NO KEY UPDATE',
      'SELECT /* unterminated',
      "SELECT 'unterminated",
      'SELECT $tag$unterminated',
    ];
    for (const q of nonPlain) {
      expect(await captureBegin(q)).toBe('BEGIN READ WRITE; SET LOCAL jit = off');
    }

    expect(await captureBegin('SELECT 1', { jitOff: true, timeoutMs: 5_000 }))
      .toBe('BEGIN READ WRITE; SET LOCAL jit = off; SET LOCAL statement_timeout = 5000');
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

  test('concurrent nested runJitOffStatement calls on one transaction serialize without interleaving SET LOCAL and restore', async () => {
    const events: string[] = [];
    let releaseFirst!: () => void;
    let markFirstEntered!: () => void;
    const firstEntered = new Promise<void>((r) => { markFirstEntered = r; });
    const txConn = {
      unsafe: (q: string) => {
        events.push('unsafe:' + q);
        const p = Promise.resolve([{ jit: 'on' }]);
        return Object.assign(p, { execute: () => p });
      },
    };
    const ac = new AbortController();
    const run = async (_c: unknown, q: string) => {
      events.push('run:' + q);
      if (q === 'SELECT 1') await new Promise<void>((r) => { releaseFirst = r; markFirstEntered(); });
      if (q.includes("current_setting('jit')")) return [{ jit: 'on' }];
      return [{ q }];
    };
    const p1 = runJitOffStatement(txConn as never, true, 'SELECT 1', [], { signal: ac.signal }, run as never, () => {});
    const p2 = runJitOffStatement(txConn as never, true, 'SELECT 2', [], { signal: ac.signal }, run as never, () => {});
    const p3 = runJitOffStatement(txConn as never, true, 'SELECT 3', [], { signal: ac.signal }, run as never, () => {});
    await firstEntered;
    releaseFirst();
    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
    expect(r1).toEqual([{ q: 'SELECT 1' }]);
    expect(r2).toEqual([{ q: 'SELECT 2' }]);
    expect(r3).toEqual([{ q: 'SELECT 3' }]);
    expect(events).toEqual([
      "run:SELECT current_setting('jit') AS jit",
      'unsafe:SET LOCAL jit = off',
      'run:SELECT 1',
      "unsafe:SELECT set_config('jit', $1, true)",
      "run:SELECT current_setting('jit') AS jit",
      'unsafe:SET LOCAL jit = off',
      'run:SELECT 2',
      "unsafe:SELECT set_config('jit', $1, true)",
      "run:SELECT current_setting('jit') AS jit",
      'unsafe:SET LOCAL jit = off',
      'run:SELECT 3',
      "unsafe:SELECT set_config('jit', $1, true)",
    ]);
  });

  test('nested runJitOffStatement aborts queued waiter on nestedTurn without sending SQL and discards stalled SET LOCAL/set_config past settleMs', async () => {
    // 1. Queued waiter aborts while blocked on nestedTurn -> rejects AbortError and never sends SQL
    let releaseFirst!: () => void;
    let markFirstEntered!: () => void;
    const firstEntered = new Promise<void>((r) => { markFirstEntered = r; });
    const sent: string[] = [];
    const txConn = {
      unsafe: (q: string) => {
        sent.push(q);
        const p = Promise.resolve([{ jit: 'on' }]);
        return Object.assign(p, { execute: () => p });
      },
    };
    const ac1 = new AbortController();
    const ac2 = new AbortController();
    const run = async (_c: unknown, q: string) => {
      sent.push('run:' + q);
      if (q === 'SELECT 1') await new Promise<void>((r) => { releaseFirst = r; markFirstEntered(); });
      if (q.includes("current_setting('jit')")) return [{ jit: 'on' }];
      return [{ q }];
    };
    const p1 = runJitOffStatement(txConn as never, true, 'SELECT 1', [], { signal: ac1.signal }, run as never, () => {});
    const p2 = runJitOffStatement(txConn as never, true, 'SELECT 2', [], { signal: ac2.signal }, run as never, () => {});
    await firstEntered;
    ac2.abort();
    await expect(p2).rejects.toMatchObject({ name: 'AbortError' });
    releaseFirst();
    expect(await p1).toEqual([{ q: 'SELECT 1' }]);
    expect(sent.filter(s => s.includes('SELECT 2'))).toEqual([]);

    // 2. Stalled nested set_config after abort triggers conn.discard() and rejects AbortError past settleMs
    let discarded = 0;
    const stalledTx = {
      unsafe: (q: string) => {
        if (q.includes('set_config')) {
          const never = new Promise(() => {});
          return Object.assign(never, { execute: () => never });
        }
        const p = Promise.resolve([]);
        return Object.assign(p, { execute: () => p });
      },
      discard: () => { discarded++; },
    };
    const acStall = new AbortController();
    const runStall = async (_c: unknown, q: string) => {
      if (q.includes("current_setting('jit')")) return [{ jit: 'on' }];
      acStall.abort();
      throw new DOMException('aborted', 'AbortError');
    };
    await expect(runJitOffStatement(stalledTx as never, true, 'SELECT 9', [], { signal: acStall.signal }, runStall as never, () => {}, 25))
      .rejects.toMatchObject({ name: 'AbortError' });
    expect(discarded).toBe(1);
  });
});
