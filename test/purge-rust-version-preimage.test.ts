/** A fact purge versions the page it read before replacing its body, so the Rust member must accept that snapshot. */
import { afterAll, describe, expect, test } from 'bun:test';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { openRustBrain, removeBrainDir, rustArmRequested, type RustBrainDir } from './engine-parity/rust-arm.ts';

const rustTest = test.skipIf(!rustArmRequested());
let brain: RustBrainDir;

afterAll(async () => {
  if (!brain) return;
  await disposePersistenceConsumer(brain.engine).catch(() => undefined);
  await brain.engine.disconnect().catch(() => undefined);
  removeBrainDir(brain.dir);
});

describe('a Rust fact purge page rewrite', () => {
  rustTest('createVersion accepts the page snapshot read before a purge rewrite', async () => {
    brain = await openRustBrain();
    const engine = brain.engine;
    const slug = 'notes/purge-preimage';
    await engine.putPage(slug, { type: 'note', title: 'Before', compiled_truth: 'claim to purge', timeline: 'old timeline', frontmatter: { a: 1 } });
    const preimage = await engine.readPageSnapshot(slug, { sourceId: 'default', includeDeleted: true });
    expect(preimage).not.toBeNull();
    if (!preimage) throw new Error('the page snapshot was not stored');
    await engine.updatePageBodyForPurge('default', Number(preimage.page.id), 'claim removed', 'new timeline', 'changed');
    await engine.createVersion(slug, { sourceId: 'default', preimage });
    const [version] = await engine.getVersions(slug, { sourceId: 'default', includeBody: true });
    expect(version!.compiled_truth).toBe('claim to purge');
    expect(version!.timeline).toBe('old timeline');
    expect(version!.title).toBe('Before');
  }, 120_000);
});
