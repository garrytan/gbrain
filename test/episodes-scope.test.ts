import { test } from 'bun:test';
import { episodeEngine } from './helpers/episode-engine.ts';
import { episodeReaderContract } from './helpers/episode-reader-contract.ts';

const current = episodeEngine();

test('PGLite scoped episode reads through real MCP dispatch', async () => {
  await episodeReaderContract(current());
}, 90000);
