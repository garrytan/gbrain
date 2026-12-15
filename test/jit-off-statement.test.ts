/**
 * LHF wave 2 item 1: `executeRaw({ jitOff })` reads the server's `jit` once
 * per pool and skips the envelope when it is off; inside a transaction it
 * reads the caller's value and restores it. Real Postgres behavior is pinned
 * by test/e2e/typed-search-jit-postgres.test.ts.
 */
import { describe, expect, test } from 'bun:test';
import { hnswScanSettings, needsJitOff, probeVectorIterativeScan, runJitOffStatement, runLocalSettingsStatement } from '../src/core/postgres-engine/jit-off-statement.ts';
import { ReadDeadlineError } from '../src/core/read-deadline.ts';

function fakeConn(jit: string | Error) {
  const sent: string[] = [];
  const query = (text: string, rows: unknown[]) => {
    sent.push(text);
    const result = jit instanceof Error && text.includes('current_setting') ? Promise.reject(jit) : Promise.resolve(rows);
    return Object.assign(result, { execute: () => result, simple: () => ({ execute: () => result }) });
  };
  const conn = { unsafe: (text: string) => query(text, text.includes("current_setting('jit')") ? [{ jit }] : [{ ok: 1 }]) };
  return { conn: conn as never, sent };
}

describe('jitOff envelope selection', () => {
  test('the server setting is read once per pool; off skips the envelope', async () => {
    const off = fakeConn('off');
    expect(await needsJitOff(off.conn, false)).toBe(false);
    expect(await needsJitOff(off.conn, false)).toBe(false);
    const on = fakeConn('on');
    expect(await needsJitOff(on.conn, false)).toBe(true);
    expect(await needsJitOff(on.conn, false)).toBe(true);
    expect(off.sent).toEqual(["SELECT current_setting('jit') AS jit"]);
    expect(on.sent).toEqual(["SELECT current_setting('jit') AS jit"]);
  });

  test('a failed read counts as on and is retried next time', async () => {
    const failing = fakeConn(new Error('boom'));
    expect(await needsJitOff(failing.conn, false)).toBe(true);
    await Promise.resolve();
    expect(await needsJitOff(failing.conn, false)).toBe(true);
    expect(failing.sent.length).toBe(2);
  });

  test('inside a transaction the caller value decides and is restored after the statement', async () => {
    const neverRun = () => { throw new Error('run is only for signalled statements'); };
    const on = fakeConn('on');
    expect(await runJitOffStatement(on.conn, true, 'SELECT 1', [], {}, neverRun as never, () => {})).toEqual([{ ok: 1 }]);
    expect(on.sent).toEqual(["SELECT current_setting('jit') AS jit", 'SET LOCAL jit = off', 'SELECT 1', "SELECT set_config('jit', $1, true)"]);
    const off = fakeConn('off');
    let ran = 0;
    await runJitOffStatement(off.conn, true, 'SELECT 1', [], {}, (async () => { ran++; return []; }) as never, () => {});
    expect(off.sent).toEqual(["SELECT current_setting('jit') AS jit"]);
    expect(ran).toBe(1);
  });
});

describe('hnswScanSettings, runLocalSettingsStatement, and probeVectorIterativeScan', () => {
  test('hnswScanSettings omits iterative GUCs when iterative=false and clamps maxScanTuples when true', () => {
    const nonIter = hnswScanSettings({ limit: 5, mode: 'relaxed_order', maxScanTuples: 999 }, false);
    expect(nonIter.sql).toEqual(['SET LOCAL hnsw.ef_search = 40']);
    expect(nonIter.map).toEqual({ 'hnsw.ef_search': '40' });

    const iterDefault = hnswScanSettings({ limit: 200 }, true);
    expect(iterDefault.sql).toEqual([
      'SET LOCAL hnsw.ef_search = 200',
      "SET LOCAL hnsw.iterative_scan = 'strict_order'",
      'SET LOCAL hnsw.max_scan_tuples = 20000',
    ]);
    expect(iterDefault.map).toEqual({
      'hnsw.ef_search': '200',
      'hnsw.iterative_scan': 'strict_order',
      'hnsw.max_scan_tuples': '20000',
    });

    const clampedHigh = hnswScanSettings({ limit: 5000, mode: 'relaxed_order', maxScanTuples: 9_999_999 }, true);
    expect(clampedHigh.map).toEqual({
      'hnsw.ef_search': '1000',
      'hnsw.iterative_scan': 'relaxed_order',
      'hnsw.max_scan_tuples': '1000000',
    });

    const clampedLow = hnswScanSettings({ limit: 1, maxScanTuples: 0 }, true);
    expect(clampedLow.map['hnsw.max_scan_tuples']).toBe('1');
  });

  test('runLocalSettingsStatement saves, applies, and restores NULL defaults and jitOff inside a nested tx', async () => {
    const calls: Array<{ text: string; params?: unknown[] }> = [];
    const conn = {
      unsafe: (text: string, params?: unknown[]) => {
        calls.push({ text, params });
        const rows = text.includes('current_setting')
          ? [
              { name: 'jit', value: null },
              { name: 'hnsw.ef_search', value: null },
              { name: 'hnsw.iterative_scan', value: 'off' },
              { name: 'hnsw.max_scan_tuples', value: null },
            ]
          : [{ id: 42 }];
        const p = Promise.resolve(rows);
        return Object.assign(p, { execute: () => p });
      },
    };
    const hnsw = hnswScanSettings({ limit: 200 }, true);
    const out = await runLocalSettingsStatement<{ id: number }>(
      conn as never,
      true,
      'SELECT 42 AS id',
      [],
      { jitOff: true },
      hnsw,
      (() => { throw new Error('run only used with signal'); }) as never,
      () => {},
    );
    expect(out).toEqual([{ id: 42 }]);
    expect(calls.length).toBe(4);
    expect(calls[1]!.params).toEqual([
      ['jit', 'hnsw.ef_search', 'hnsw.iterative_scan', 'hnsw.max_scan_tuples'],
      ['off', '200', 'strict_order', '20000'],
    ]);
    // NULL current_setting values fall back to VECTOR_SETTING_DEFAULTS / 'on' for jit
    expect(calls[3]!.params).toEqual([
      ['jit', 'hnsw.ef_search', 'hnsw.iterative_scan', 'hnsw.max_scan_tuples'],
      ['on', '40', 'off', '20000'],
    ]);
  });

  test('runLocalSettingsStatement chains restore after signalled read and propagates read rejection', async () => {
    const order: string[] = [];
    const conn = {
      unsafe: (text: string) => {
        const tag = text.includes('current_setting') ? 'read_prev' : text.includes('set_config') ? (order.includes('set') ? 'restore' : 'set') : 'query';
        order.push(tag);
        const rows = tag === 'read_prev' ? [{ name: 'hnsw.ef_search', value: '40' }] : [];
        const p = Promise.resolve(rows);
        return Object.assign(p, { execute: () => p });
      },
    };
    const ac = new AbortController();
    const hnsw = hnswScanSettings({ limit: 100 }, false);
    const res = await runLocalSettingsStatement<{ ok: number }>(
      conn as never,
      true,
      'SELECT 1',
      [],
      { signal: ac.signal },
      hnsw,
      (async () => {
        await Promise.resolve();
        order.push('signalled_read');
        return [{ ok: 1 }] as never;
      }) as never,
      () => {},
    );
    expect(res).toEqual([{ ok: 1 }]);
    expect(order).toEqual(['read_prev', 'set', 'signalled_read', 'restore']);

    // Read failure propagates instead of being masked
    const failConn = {
      unsafe: (text: string) => {
        if (text === 'SELECT boom') {
          const p = Promise.reject(new Error('boom'));
          return Object.assign(p, { execute: () => p });
        }
        const rows = text.includes('current_setting') ? [{ name: 'hnsw.ef_search', value: '40' }] : [];
        const p = Promise.resolve(rows);
        return Object.assign(p, { execute: () => p });
      },
    };
    await expect(runLocalSettingsStatement(
      failConn as never,
      true,
      'SELECT boom',
      [],
      {},
      hnsw,
      (() => Promise.resolve([])) as never,
      () => {},
    )).rejects.toThrow('boom');
  });

  test('probeVectorIterativeScan honors pre-aborted signal, expired deadline, timeoutMs, and caches once per root pool', async () => {
    let queries = 0;
    const fakePool = (versionOrErr: string | Error) => {
      let reservedCalls = 0;
      const exec = (text: string) => {
        if (text.includes('pg_extension')) queries++;
        const p = versionOrErr instanceof Error && text.includes('pg_extension')
          ? Promise.reject(versionOrErr)
          : Promise.resolve(text.includes('pg_extension') ? [{ extversion: versionOrErr }] : []);
        return Object.assign(p, { execute: () => p, simple: () => ({ execute: () => p }) });
      };
      const conn = {
        unsafe: exec,
        reserve: async () => {
          reservedCalls++;
          return { unsafe: exec, release: () => {}, discard: () => {} };
        },
      };
      return { conn: conn as never, reserved: () => reservedCalls };
    };

    // Pre-aborted signal rejects before touching the pool
    const ac = new AbortController();
    ac.abort();
    const p1 = fakePool('0.8.0');
    await expect(probeVectorIterativeScan(p1.conn, { signal: ac.signal }, () => {})).rejects.toMatchObject({ name: 'AbortError' });
    expect(queries).toBe(0);
    expect(p1.reserved()).toBe(0);

    // Expired deadline rejects before touching the pool
    const p2 = fakePool('0.8.0');
    await expect(probeVectorIterativeScan(p2.conn, { deadlineAt: Date.now() - 1 }, () => {})).rejects.toBeInstanceOf(ReadDeadlineError);
    expect(queries).toBe(0);

    // Bounded 57014 timeout propagates and is NOT cached as false
    const err57014 = Object.assign(new Error('statement timeout'), { code: '57014' });
    const p3 = fakePool(err57014);
    await expect(probeVectorIterativeScan(p3.conn, { timeoutMs: 50 }, () => {})).rejects.toMatchObject({ code: '57014' });
    expect(p3.reserved()).toBe(1);

    // Unbounded/bounded success caches once per pool object
    queries = 0;
    const p4 = fakePool('0.8.1');
    expect(await probeVectorIterativeScan(p4.conn, { timeoutMs: 200 }, () => {})).toBe(true);
    expect(await probeVectorIterativeScan(p4.conn, { timeoutMs: 200 }, () => {})).toBe(true);
    expect(await probeVectorIterativeScan(p4.conn, undefined, () => {})).toBe(true);
    expect(queries).toBe(1);
    expect(p4.reserved()).toBe(1);

    // Non-abort DB error returns false cleanly
    const p5 = fakePool(new Error('permission denied'));
    expect(await probeVectorIterativeScan(p5.conn, undefined, () => {})).toBe(false);
  });
});
