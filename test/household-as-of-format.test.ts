import { afterAll, beforeAll, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { householdOperations } from '../src/core/ops/household.ts';

let engine: PGLiteEngine;
beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
}, 120_000);
afterAll(async () => { await engine.disconnect(); });

test('household filters accept calendar days and ISO times only', async () => {
  await engine.setConfig('brain.timezone', 'UTC');
  const ctx = { engine, remote: false, sourceId: 'default' } as unknown as OperationContext;
  for (const name of ['at_risk', 'household_due']) {
    const op = householdOperations.find(o => o.name === name)!;
    const read = async (as_of: string) => {
      try {
        return (await op.handler(ctx, { as_of }) as { as_of: string }).as_of;
      } catch (error) {
        return (error as { code: string }).code;
      }
    };
    expect(await read('2026-12-01')).toBe('2026-12-01');
    expect(await read('2026-12-02T01:00:00+02:00')).toBe('2026-12-01');
    expect(await read('Tue, 01 Dec 2026 00:00:00 GMT')).toBe('invalid_params');
    expect(await read('2026-02-30')).toBe('invalid_params');
  }
});
