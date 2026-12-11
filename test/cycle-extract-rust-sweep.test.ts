/** D1 (EMBER-p7b-autoplan-1): the extract phase's stale-relationship sweep needs SQL; on a Rust brain the step reports it unavailable instead of throwing. */
import { expect, test } from 'bun:test';
import { __testing } from '../src/core/cycle.ts';
import type { BrainEngine } from '../src/core/engine.ts';

function rustKindEngine() {
  const calls = { raw: 0, config: 0 };
  const engine = { kind: 'rust', executeRaw: async () => { calls.raw++; throw new Error('must not run'); }, getConfig: async () => { calls.config++; return null; } } as unknown as BrainEngine;
  return { engine, calls };
}

test('the extract phase sweep step on a Rust brain reports the sweep unavailable and runs no SQL', async () => {
  const { engine, calls } = rustKindEngine();
  expect(await __testing.sweepRelationshipsStep(engine)).toEqual({ relationship_sweep_unavailable: 'raw_sql' });
  expect(calls).toEqual({ raw: 0, config: 0 });
});

test('the sweep step on a pglite brain still runs the sweep', async () => {
  const { PGLiteEngine } = await import('../src/core/pglite-engine.ts');
  const engine = new PGLiteEngine();
  await engine.connect({ engine: 'pglite' } as never);
  try {
    await engine.initSchema();
    const details = await __testing.sweepRelationshipsStep(engine);
    expect(details).not.toHaveProperty('relationship_sweep_unavailable');
    expect(details).not.toHaveProperty('relationship_sweep_error');
  } finally { await engine.disconnect(); }
});
