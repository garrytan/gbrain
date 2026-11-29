import { describe, expect, test } from 'bun:test';
import { DERIVATION_EDGE_LIMIT, recordDerivationInputs } from '../src/core/facts/derivation-inputs.ts';
import type { BrainEngine } from '../src/core/engine.ts';

describe('recordDerivationInputs with more inputs than one batch (#10662)', () => {
  test('records every input in batches instead of throwing', async () => {
    const batches: number[] = [];
    const tx = { executeRaw: async (_sql: string, params: unknown[]) => { batches.push(JSON.parse(params[3] as string).length); return []; } } as unknown as BrainEngine;
    const inputs = Array.from({ length: DERIVATION_EDGE_LIMIT + 5 }, (_, i) => ({ table: 'pages', id: i + 1 }));
    const outcome = await recordDerivationInputs(tx, { table: 'pages', id: 1 }, inputs).then(() => 'ok', (e: Error) => `${e.name}: ${e.message}`);
    expect(outcome).toBe('ok');
    expect(batches).toEqual([DERIVATION_EDGE_LIMIT, 5]);
  });
});
