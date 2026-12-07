/** Terminalizing an actual pending write after a page purge must compact its plaintext intent on Rust. */
import { afterAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { contentHash } from '../src/core/utils.ts';
import { parseMarkdown } from '../src/core/markdown.ts';
import { completeWrite } from '../src/core/persistence/journal.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { openRustBrain, removeBrainDir, rustArmRequested, type RustBrainDir } from './engine-parity/rust-arm.ts';

const rustTest = test.skipIf(!rustArmRequested());
let brain: RustBrainDir;
afterAll(async () => { if (brain) { await disposePersistenceConsumer(brain.engine).catch(() => undefined); await brain.engine.disconnect().catch(() => undefined); removeBrainDir(brain.dir); } });

describe('Rust terminal page-purge intent redaction', () => {
  rustTest('redacts a pending request body after its matching page purge before completion', async () => {
    brain = await openRustBrain();
    const engine = brain.engine;
    const content = '# Purged terminal body\n\nPlaintext that must not remain.\n';
    const source = (await engine.readSourceMembership('default'))!;
    const row = await engine.transaction(async tx => {
      await tx.lockPersistenceCounters(['brain', 'principal:local_cli:purge-terminal']);
      return tx.insertWriteRequest({
      principalKind: 'local_cli', principalId: 'purge-terminal', requestId: randomUUID(), operation: 'put_page', sourceId: 'default', sourceIncarnation: source.incarnation,
      pageId: null, slug: 'notes/purged-terminal', worktreeId: null, topologyGeneration: null, digest: 'purge-terminal', intent: { content }, authority: {},
      intentBytes: Buffer.byteLength(content), terminalReservation: 8192, targetKind: 'page', protocolVersion: 1, admitterVersion: 'test', admitterHostId: null,
      counterKeys: ['brain', 'principal:local_cli:purge-terminal'], clientRequestId: null, state: 'queued', deferredRefreshId: null,
      });
    });
    await engine.upsertPagePurges({ sourceId: 'default', contentHashes: [contentHash(parseMarkdown(content, 'notes/purged-terminal.md'))], slug: 'notes/purged-terminal', requestId: null });
    await engine.transaction(tx => completeWrite(tx, row, 'failed', {}, { code: 'unrelated_failure', message: 'Terminalized after the purge.' }));
    const terminal = await engine.readWriteRequestById(row.id);
    expect(terminal?.intent).toBeNull();
    expect(JSON.stringify(terminal)).not.toContain('Plaintext that must not remain.');
  }, 120_000);
});
