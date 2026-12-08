/**
 * Long-hold permit math (src/core/pool-budget.ts). Long holds leave one
 * connection free for reads and control work; a self-contained holder (one
 * that uses only its reserved connection, like a transaction) may take the
 * only connection of a one-connection pool, so GBRAIN_POOL_SIZE=1 can run
 * `transaction: false` migrations.
 */
import { describe, expect, test } from 'bun:test';
import { poolLongHoldCapacity, tryAcquirePoolLongHold } from '../src/core/pool-budget.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { tryAcquirePublicationCapacity } from '../src/core/persistence/pool-capacity.ts';
import { holdFacade, rootHoldOf } from '../src/shadow/statement-hold.ts';

const pool = (max?: number) => ({ options: max === undefined ? {} : { max } });

describe('poolLongHoldCapacity', () => {
  test('ordinary long holds keep one connection free', () => {
    expect(poolLongHoldCapacity(pool(1))).toBe(0);
    expect(poolLongHoldCapacity(pool(2))).toBe(1);
    expect(poolLongHoldCapacity(pool(10))).toBe(9);
    expect(poolLongHoldCapacity(pool())).toBe(9);
  });

  test('a self-contained holder may use the only connection of a one-connection pool', () => {
    expect(poolLongHoldCapacity(pool(1), undefined, { selfContained: true })).toBe(1);
    expect(poolLongHoldCapacity(pool(2), undefined, { selfContained: true })).toBe(1);
    expect(poolLongHoldCapacity(pool(10), undefined, { selfContained: true })).toBe(9);
  });

  test('the direct-route fallback still caps the pool size', () => {
    expect(poolLongHoldCapacity(pool(10), 1)).toBe(0);
    expect(poolLongHoldCapacity(pool(10), 3)).toBe(2);
    expect(poolLongHoldCapacity(pool(), 1, { selfContained: true })).toBe(1);
  });

  test('invalid pool sizes grant nothing', () => {
    for (const max of [0, -1, Number.NaN, 1.5]) {
      expect(poolLongHoldCapacity(pool(max))).toBe(0);
      expect(poolLongHoldCapacity(pool(max), undefined, { selfContained: true })).toBe(0);
    }
  });
});

describe('tryAcquirePoolLongHold', () => {
  test('one-connection pool: refuses ordinary holders, grants one self-contained holder at a time', () => {
    const single = pool(1);
    expect(tryAcquirePoolLongHold(single)).toBeNull();
    const release = tryAcquirePoolLongHold(single, undefined, { selfContained: true });
    expect(release).not.toBeNull();
    expect(tryAcquirePoolLongHold(single, undefined, { selfContained: true })).toBeNull();
    expect(tryAcquirePoolLongHold(single)).toBeNull();
    release!();
    release!();
    const again = tryAcquirePoolLongHold(single, undefined, { selfContained: true });
    expect(again).not.toBeNull();
    again!();
  });

  test('a self-contained holder shares the budget with ordinary holders on larger pools', () => {
    const shared = pool(2);
    const ordinary = tryAcquirePoolLongHold(shared);
    expect(ordinary).not.toBeNull();
    expect(tryAcquirePoolLongHold(shared, undefined, { selfContained: true })).toBeNull();
    ordinary!();
    const contained = tryAcquirePoolLongHold(shared, undefined, { selfContained: true });
    expect(contained).not.toBeNull();
    expect(tryAcquirePoolLongHold(shared)).toBeNull();
    contained!();
  });
});

describe('a held driver view shares its physical pool budget (shadow write sampling, outside-voice p14 finding 3)', () => {
  // wrapShadowEngine builds a root facade of the engine per wrapped engine; each returns a held view of `sql`, and the views are distinct objects.
  test('one two-connection pool grants one long hold, whichever view of it asks', () => {
    const sql = Object.assign(function sql() {}, { options: { max: 2 } });
    const raw = { kind: 'postgres', sql } as unknown as object;
    const f1 = holdFacade(raw, rootHoldOf(raw), true) as unknown as { sql: object };
    const f2 = holdFacade(raw, rootHoldOf(raw), true) as unknown as { sql: object };
    expect(f1.sql).not.toBe(sql); // the views really are other objects, so identity alone would split the budget
    const grants = [tryAcquirePoolLongHold(sql), tryAcquirePoolLongHold(f1.sql), tryAcquirePoolLongHold(f2.sql)];
    expect(grants.filter(Boolean).length).toBe(1);
    grants.forEach((release) => release?.());
    expect(tryAcquirePoolLongHold(f2.sql)).not.toBeNull(); // released through the raw pool's budget
  });

  test('publication capacity counts a facade engine against the same pool', () => {
    const sql = Object.assign(function sql() {}, { options: { max: 3 } });
    const raw = { kind: 'postgres', sql } as unknown as BrainEngine;
    const views = [raw, holdFacade(raw, rootHoldOf(raw), true), holdFacade(raw, rootHoldOf(raw), true)];
    const grants = views.map((e) => tryAcquirePublicationCapacity(e));
    expect(grants.filter(Boolean).length).toBe(2); // min(2, max - 1)
    grants.forEach((release) => release?.());
  });
});
