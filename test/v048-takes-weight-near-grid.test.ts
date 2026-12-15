import { afterAll, beforeAll, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { v048 } from '../src/core/schema-migrations/v048-takes-weight-round-to-grid.ts';

let engine: PGLiteEngine;
beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
});
afterAll(async () => {
  await engine.disconnect();
});

test('v48 rounds near-grid deviations once and leaves stored grid points alone', async () => {
  await engine.executeRaw('CREATE TEMP TABLE takes (id int, weight real)');
  await engine.executeRaw('INSERT INTO takes VALUES (1, 0.5005), (2, 0.5), (3, 0.74), (4, 0.55)');
  const run = async () => {
    const rows = await engine.executeRaw<{ id: number }>(
      v048.sql.trim().replace(/;$/, ' RETURNING id'),
    );
    return rows.map(row => row.id).sort();
  };
  const changed = await run();
  const values = await engine.executeRaw<{ weight: number }>('SELECT weight FROM takes ORDER BY id');
  expect(values.map(row => Number(row.weight))).toEqual([0.5, 0.5, 0.75, 0.55]);
  expect(changed).toEqual([1, 3]);
  expect(await run()).toEqual([]);
});
