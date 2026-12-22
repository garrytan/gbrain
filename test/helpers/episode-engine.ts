import { afterAll, beforeAll, beforeEach } from 'bun:test';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { resetPgliteState } from './reset-pglite.ts';

export function episodeEngine() {
  let engine: PGLiteEngine;
  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
  }, 60000);
  beforeEach(async () => { await resetPgliteState(engine); });
  afterAll(async () => { await engine.disconnect(); });
  return () => engine;
}
