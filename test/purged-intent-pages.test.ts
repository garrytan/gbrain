/** A terminal write must discard an intent whose page body hash has a page-purge tombstone, including on Rust. */
import { afterAll, describe, expect, test } from 'bun:test';
import { contentHash } from '../src/core/utils.ts';
import { parseMarkdown } from '../src/core/markdown.ts';
import { intentCarriesPurgedContent } from '../src/core/persistence/purged-intent.ts';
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

describe('the Rust terminal-write purge probe', () => {
  rustTest('finds a page purge tombstone without raw SQL', async () => {
    brain = await openRustBrain();
    const content = '# Purged page\n\nBody to remove.\n';
    await brain.engine.upsertPagePurges({ sourceId: 'default', contentHashes: [contentHash(parseMarkdown(content, 'notes/purged.md'))], slug: 'notes/purged', requestId: null });
    await expect(intentCarriesPurgedContent(brain.engine, { source_id: 'default', slug: 'notes/purged', intent: { content } } as never,
      { facts: false, pages: true })).resolves.toBe(true);
  }, 120_000);
});
