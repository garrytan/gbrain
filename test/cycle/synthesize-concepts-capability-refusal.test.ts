// Astra 6.3 P8-G1-4: concept discovery reads the atom pages through
// listDreamAtomPages, which the Rust engine can refuse with the typed
// engine_capability_missing code. A refused discovery is not "no atoms": the
// phase must surface the refusal (as extract_atoms does) instead of reporting
// skipped / no_atoms. An ordinary read failure still no-ops cleanly.

import { describe, test, expect } from 'bun:test';
import { runPhaseSynthesizeConcepts } from '../../src/core/cycle/synthesize-concepts.ts';
import type { BrainEngine } from '../../src/core/engine.ts';

function engineWhoseAtomReadThrows(err: unknown): BrainEngine {
  return new Proxy({}, {
    get(_t, prop) {
      if (prop === 'listDreamAtomPages') return async () => { throw err; };
      if (prop === 'then') return undefined;
      return () => { throw new Error(`unexpected engine member ${String(prop)}`); };
    },
  }) as unknown as BrainEngine;
}

describe('synthesize_concepts atom discovery', () => {
  test('rethrows an engine_capability_missing refusal instead of reporting no_atoms', async () => {
    const refusal = Object.assign(new Error('listDreamAtomPages: engine_capability_missing'), { code: 'engine_capability_missing' });
    await expect(runPhaseSynthesizeConcepts(engineWhoseAtomReadThrows(refusal), {})).rejects.toMatchObject({ code: 'engine_capability_missing' });
  });

  test('rethrows a refusal carried on the operator envelope', async () => {
    const refusal = Object.assign(new Error('refused'), { envelope: { code: 'engine_capability_missing' } });
    await expect(runPhaseSynthesizeConcepts(engineWhoseAtomReadThrows(refusal), {})).rejects.toBe(refusal);
  });

  test('an ordinary read failure still no-ops as no_atoms', async () => {
    const result = await runPhaseSynthesizeConcepts(engineWhoseAtomReadThrows(new Error('relation "pages" does not exist')), {});
    expect(result.status).toBe('skipped');
    expect(result.details).toMatchObject({ reason: 'no_atoms' });
  });
});
