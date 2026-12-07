import { afterAll, describe, expect, test } from 'bun:test';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { openRustBrain, removeBrainDir, rustArmRequested, type RustBrainDir } from './engine-parity/rust-arm.ts';
const rustTest = test.skipIf(!rustArmRequested());
let brain: RustBrainDir;
afterAll(async () => { if (brain) { await disposePersistenceConsumer(brain.engine).catch(() => undefined); await brain.engine.disconnect().catch(() => undefined); removeBrainDir(brain.dir); } });
describe('Rust purge replay schema', () => {
  rustTest('leaves an unavailable replay store out of the schema', async () => {
    brain = await openRustBrain();
    const schema = await brain.engine.readPurgeReplaySchema(['files', 'missing_replay_store']);
    expect(schema.stores).toEqual(['files']);
  });
});
