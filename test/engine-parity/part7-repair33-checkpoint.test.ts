/**
 * Track 2 repair writes parity.
 *
 * Each case names exactly one migrated member. The `served` boundary is
 * intentional: a native capability refusal is turned into an ordinary test
 * failure before the harness can classify it as a harmless stopped case.
 */
import { afterAll, expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { RustEngine } from '../../src/core/rust-engine.ts';
import { archiveSource, parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';

// The completion checks below expect exactly the arms this file registered (the census lane has no Postgres arm,
// a Postgres-only selection no PGLite arm); every registered arm must still reach every named member.
const { parityTest, selected } = parityArms(testBackends());
const request = '00000000-0000-4000-8000-000000000001';
const reached = new Set<string>();

async function served<T>(name: string, call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code === 'engine_capability_missing') {
      throw new Error(`${name}: native capability refusal is a parity failure, not a stopped case: ${(error as Error).message}`);
    }
    throw error;
  }
}

async function strict<T>(backend: string, name: string, body: () => Promise<T>): Promise<T> {
  const result = await served(name, body);
  reached.add(`${backend}:${name}`);
  return result;
}

afterAll(() => { for (const backend of selected()) expect(reached.has(`${backend}:replaceOpCheckpointAtVersion`), `${backend}:replaceOpCheckpointAtVersion not reached`).toBe(true); });
const nativeFixtureBrain = (engine: BrainEngine) =>
  (engine as unknown as RustEngine).openStore('part7Repair33Fixture').brain;

parityTest('replaceOpCheckpointAtVersion replaces only a matching existing checkpoint version', {
  methods: ['replaceOpCheckpointAtVersion'],
}, async (engine, backend) => strict(backend, 'replaceOpCheckpointAtVersion', async () => {
  const op = 'repair33';
  const fingerprint = 'versioned-fixture';
  if (backend === 'rust') {
    await nativeFixtureBrain(engine).writeOpCheckpointRecords(op, [{ fingerprint, record: { v: 1, keys: ['old'] } }]);
  } else {
    // SQL engines have no generic typed checkpoint writer; migrated calls/reads below stay typed.
    await engine.executeRaw('INSERT INTO op_checkpoints(op,fingerprint,completed_keys) VALUES($1,$2,$3::text::jsonb)', [op, fingerprint, JSON.stringify([{ v: 1, keys: ['old'] }])]);
  }
  const replaced = await engine.replaceOpCheckpointAtVersion(op, fingerprint, [{ v: 2, keys: ['new'] }], 1);
  expect(replaced).toBe(true);
  const readCheckpoint = () => backend === 'rust'
    ? nativeFixtureBrain(engine).readOpCheckpointKeys(op, fingerprint)
    : engine.readOpCheckpointKeys(op, fingerprint);
  expect(await readCheckpoint()).toEqual({ keys: ['{"v": 2, "keys": ["new"]}'], corruptParent: false });
  const mismatched = await engine.replaceOpCheckpointAtVersion(op, fingerprint, [{ v: 3, keys: ['wrong'] }], 1);
  expect(mismatched).toBe(false);
  const afterMismatch = await readCheckpoint();
  expect(afterMismatch).toEqual({ keys: ['{"v": 2, "keys": ["new"]}'], corruptParent: false });
  return { replaced, keys: afterMismatch.keys, mismatched };
}));

