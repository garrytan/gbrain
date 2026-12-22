import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { householdOperations } from '../src/core/ops/household.ts';

let engine: PGLiteEngine;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
}, 120_000);

afterAll(async () => {
  await engine.disconnect();
});

describe('#11986: household brainDay requires strict ISO as_of', () => {
  test('accepts strict YYYY-MM-DD and ISO 8601 timestamps and rejects loose non-ISO date strings', async () => {
    await engine.setConfig('brain.timezone', 'UTC');
    const ctx = { engine, remote: false, sourceId: 'default' } as unknown as OperationContext;
    for (const opName of ['household_due', 'at_risk']) {
      const op = householdOperations.find(o => o.name === opName)!;
      const run = async (as_of: string) => {
        try {
          return (await op.handler(ctx, { as_of }) as { as_of: string }).as_of;
        } catch (err) {
          return (err as { code?: string }).code;
        }
      };
      expect(await run('2026-12-01')).toBe('2026-12-01');
      expect(await run('2026-12-02T01:00:00+02:00')).toBe('2026-12-01');
      expect(await run('Tue, 01 Dec 2026 00:00:00 GMT')).toBe('invalid_params');
      expect(await run('December 1, 2026')).toBe('invalid_params');
      expect(await run('2026-02-30')).toBe('invalid_params');
    }
  });
});
