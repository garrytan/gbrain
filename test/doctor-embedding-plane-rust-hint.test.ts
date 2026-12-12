/**
 * NO-EMBED-HINT family: doctor embedding_plane_disagreement on a Rust brain names no PGLite-style command.
 *
 * 1. Protects: the warning's message and fix for a config file that says `engine: rust` do not suggest
 *    `gbrain init --force --embedding-model ... --path ...`, which a Rust brain refuses (init refuses an embedding
 *    upgrade of an existing Rust brain, test/rust-init-embed-upgrade.test.ts); it says so, as init, embed and
 *    the readiness fix do (`embeddingEnablement`).
 * 2. Fails when: the check builds the command with `enableArgv` directly for every engine.
 * 3. Existing coverage: test/doctor-embedding-plane-disagreement.test.ts covers the PGLite command only.
 * 4. Seam: the check reads the file config's engine and the database's vectors; a PGLite brain with vectors stands in for the
 *    database, and the file config carries the engine under test.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { embeddingPlaneDisagreementCheck } from '../src/commands/doctor/checks/embedding-plane.ts';
import { readStoredEmbeddingIdentity } from '../src/core/stored-embedding-identity.ts';
import { RUST_EMBEDDING_UPGRADE_UNAVAILABLE } from '../src/core/readiness.ts';

let engine: PGLiteEngine;
beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  const stored = (await readStoredEmbeddingIdentity(engine))!;
  await engine.putPage('notes/embedded', { type: 'note', title: 'Embedded', compiled_truth: 'A page with a vector.', timeline: '' });
  await engine.upsertChunks('notes/embedded', [{ chunk_index: 0, chunk_text: 'A page with a vector.', chunk_source: 'compiled_truth', embedding: new Float32Array(stored.dimensions).fill(0.01) }]);
}, 60_000);
afterAll(async () => { await engine.disconnect(); });

describe('embedding_plane_disagreement on a Rust brain', () => {
  test('names no command that a Rust brain refuses', async () => {
    const check = await embeddingPlaneDisagreementCheck(engine, { engine: 'rust', embedding_disabled: true } as never);
    expect(check.status).toBe('warn');
    expect(check.message).toContain(RUST_EMBEDDING_UPGRADE_UNAVAILABLE);
    expect(check.message).not.toContain('init --force');
    expect(JSON.stringify(check.fix)).not.toContain('init');
    expect(check.fix && 'argv' in check.fix ? check.fix.argv : undefined).toBeUndefined();
  });

  test('control: a PGLite config still names the in-place enable command', async () => {
    const check = await embeddingPlaneDisagreementCheck(engine, { engine: 'pglite', database_path: '/tmp/example-brain.pglite', embedding_disabled: true } as never);
    expect(check.message).toContain('gbrain init --force --embedding-model');
    expect(check.fix).toMatchObject({ argv: expect.arrayContaining(['init', '--force']) });
  });
});
