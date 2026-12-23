/** Saving with and without `secrets.on_write`, Postgres arm. Cases: test/helpers/save-as-given-cases.ts. PGLite arm: test/save-as-given.test.ts. */
import { afterAll, beforeAll, describe } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { defineSaveAsGivenCases } from '../helpers/save-as-given-cases.ts';
import { hasDatabase, setupDB, teardownDB } from './helpers.ts';

(hasDatabase() ? describe : describe.skip)('saving as given [postgres]', () => {
  let engine: BrainEngine;
  beforeAll(async () => { engine = await setupDB(); }, 120_000);
  afterAll(async () => { await teardownDB(); }, 120_000);
  defineSaveAsGivenCases(() => engine, async () => { engine = await setupDB(); });
});
