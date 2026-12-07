/**
 * The owned-content freshness reads (shared-skills/content-freshness.ts) on a Rust brain. A Rust brain keeps no writer
 * bindings, so it cannot run the persistence tables' query. The read therefore refuses before any raw SQL runs, naming
 * the shared-content step rather than returning a partial answer.
 *
 * Protects: both freshness reads stop with the named pre-write refusal on a Rust brain. Fails when one reaches raw SQL.
 * Seams: the real Rust store (the addon `bun run rust:build` writes); PGLite as the control for the SQL path.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { rmSync } from 'node:fs';
import { openRustBrain, type RustBrainDir } from './engine-parity/rust-arm.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { ownedContentFreshness, staleOwnedContent } from '../src/core/shared-skills/content-freshness.ts';

let brain: RustBrainDir;
let pglite: PGLiteEngine;
beforeAll(async () => {
  brain = await openRustBrain();
  pglite = new PGLiteEngine();
  await pglite.connect({});
  await pglite.initSchema();
});
afterAll(async () => {
  await brain.engine.disconnect();
  rmSync(brain.dir, { recursive: true, force: true });
  await pglite.disconnect();
});

describe('owned content on a Rust brain', () => {
  test('the freshness reads refuse before raw SQL', async () => {
    await expect(ownedContentFreshness(brain.engine)).rejects.toThrow('shared content freshness');
    await expect(staleOwnedContent(brain.engine)).rejects.toThrow('shared content freshness');
    await expect(staleOwnedContent(brain.engine, ['default'])).rejects.toThrow('shared content freshness');
  });

  test('the SQL path still answers an empty list on PGLite for a brain with no owned content', async () => {
    expect(await ownedContentFreshness(pglite)).toEqual([]);
  });
});
