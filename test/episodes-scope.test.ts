import { test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { episodeReaderContract } from './helpers/episode-reader-contract.ts';

test('PGLite scoped episode reads through real MCP dispatch', async () => {
  const engine = new PGLiteEngine();
  try {
    await engine.connect({});
    await engine.initSchema();
    await episodeReaderContract(engine);
  } finally { await engine.disconnect(); }
}, 90000);
