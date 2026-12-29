/**
 * What `gbrain engine copy` reads from a brain, without the engine it writes to.
 *
 * 1. Protects: every row of every table is copied, kept as it is, refused or named, and what only the owner may read is marked so.
 * 2. Fails when: a new table is in no list, a row that has no field in the copy is dropped, a private word is sent as an open one, or a brain with something the copy can't hold is copied without a word.
 * 3. Real database: PGLite here; test/e2e/brain-copy-postgres.test.ts runs the same on Postgres.
 */
import { afterAll, beforeAll, describe } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { brainCopyCases } from './helpers/brain-copy-cases.ts';

let engine: BrainEngine;
beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({ engine: 'pglite' } as never);
  await engine.initSchema();
}, 120_000);
afterAll(() => engine.disconnect());

describe('reading a brain for a copy (PGLite)', () => brainCopyCases(() => engine));
