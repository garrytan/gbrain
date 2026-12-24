import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { _resetEmbedQuarantineForTest } from '../src/commands/embed.ts';
import { __setEmbedTransportForTests, configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { deferredEmbedDecisions, maybeDrainDeferredEmbeds, scheduleDeferredSyncEmbeds } from '../src/core/serve-sync-runner.ts';
import { installFixtureChunks } from './helpers/page-projection.ts';
import { withEnv } from './helpers/with-env.ts';

const model = 'openai:text-embedding-3-small';
const key = 'synthetic-outage-test';
let engine: PGLiteEngine;
let home: string;
const fixtureEnv = () => ({
  GBRAIN_HOME: home, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined,
  GBRAIN_EMBED_CONCURRENCY: '1', GBRAIN_EMBED_QUARANTINE_AFTER: '3',
  GBRAIN_EMBEDDING_MODEL: undefined, GBRAIN_EMBEDDING_DIMENSIONS: undefined,
  GBRAIN_DEFERRED_EMBED_RETRY_MS: '60000',
});

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), 'gbrain-embed-outage-'));
  mkdirSync(join(home, '.gbrain'));
  writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({
    engine: 'pglite', embedding_model: model, embedding_dimensions: 1536, openai_api_key: key,
  }));
  engine = new PGLiteEngine();
  await withEnv(fixtureEnv(), async () => {
    await engine.connect({ database_path: join(home, 'brain') });
    await engine.initSchema();
  });
});

afterAll(async () => {
  await engine.disconnect();
  __setEmbedTransportForTests(null);
  resetGateway();
  _resetEmbedQuarantineForTest();
  rmSync(home, { recursive: true, force: true });
});

test('serve retries a source through a provider outage and still quarantines a rejected input', async () => {
  await withEnv(fixtureEnv(), async () => {
    const sourceId = 'default';
    for (const text of ['recoverable', 'rejected']) {
      const slug = `notes/${text}`;
      await engine.putPage(slug, { type: 'note', title: text, compiled_truth: text }, { sourceId });
      await installFixtureChunks(engine, slug, [{ chunk_index: 0, chunk_source: 'compiled_truth', chunk_text: text, token_count: 1 }], { sourceId });
    }
    let pass = 0;
    let rejectedCalls = 0;
    configureGateway({ embedding_model: model, embedding_dimensions: 1536, env: { OPENAI_API_KEY: key } });
    __setEmbedTransportForTests(async ({ values }) => {
      if (pass < 3) throw Object.assign(new Error('Connection refused'), { code: 'ECONNREFUSED' });
      if (pass < 5) throw Object.assign(new Error('Key expired'), { statusCode: 401 });
      if (values.some(value => value.includes('rejected'))) {
        rejectedCalls++;
        throw Object.assign(new Error('Input rejected'), { statusCode: 400 });
      }
      return { embeddings: values.map(() => new Array(1536).fill(0.01)), usage: { tokens: values.length } } as never;
    });
    scheduleDeferredSyncEmbeds(engine, sourceId);
    for (; pass < 5; pass++) {
      await maybeDrainDeferredEmbeds(engine);
      expect(deferredEmbedDecisions.at(-1)?.decision).toBe('retry');
    }
    for (let i = 0; i < 4; i++) await maybeDrainDeferredEmbeds(engine);
    expect((await engine.getChunks('notes/recoverable', { sourceId }))[0]?.embedding_is_null).toBe(false);
    expect((await engine.getChunks('notes/rejected', { sourceId }))[0]?.embedding_is_null).toBe(true);
    expect(rejectedCalls).toBe(3);
    expect(deferredEmbedDecisions.at(-1)?.decision).toBe('drained');
  });
});
