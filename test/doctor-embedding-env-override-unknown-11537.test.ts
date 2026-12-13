/**
 * #11537: embedding_env_override compared an env override with the database only when both values existed, then read
 * "no mismatch" as agreement: with the embedding_dimensions (or embedding_model) row missing, it answered ok with
 * "env vars agree with DB config" although nothing was compared.
 *
 * 1. Protects: an env override whose database value is missing warns that the comparison is unknown, naming the key.
 * 2. Fails when: a missing database value reads as agreement again.
 * 3. Real seam: checkEmbeddingEnvOverride on PGLite, config rows removed by SQL; env via withEnv. Synthetic data only.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { checkEmbeddingEnvOverride } from '../src/commands/doctor/checks/search-eval.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { withEnv } from './helpers/with-env.ts';

let engine: PGLiteEngine;
beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
}, 60_000);
afterAll(async () => { await engine.disconnect(); });
beforeEach(async () => { await resetPgliteState(engine); });

describe('embedding_env_override with a missing database value', () => {
  test('a dimensions override with no embedding_dimensions row warns unknown and names the key', async () => {
    await engine.executeRaw("DELETE FROM config WHERE key = 'embedding_dimensions'");
    const check = await withEnv({ GBRAIN_EMBEDDING_MODEL: undefined, GBRAIN_EMBEDDING_DIMENSIONS: '1536' }, () => checkEmbeddingEnvOverride(engine));
    expect(check.status).toBe('warn');
    expect(check.message).not.toContain('agree');
    expect(check.message).toContain('embedding_dimensions');
    expect((check.details as { unknown?: string[] } | undefined)?.unknown).toEqual(['embedding_dimensions']);
  });

  test('a model override with no embedding_model row warns the same way', async () => {
    await engine.executeRaw("DELETE FROM config WHERE key = 'embedding_model'");
    const check = await withEnv({ GBRAIN_EMBEDDING_MODEL: 'example-embed-1', GBRAIN_EMBEDDING_DIMENSIONS: undefined }, () => checkEmbeddingEnvOverride(engine));
    expect(check.status).toBe('warn');
    expect((check.details as { unknown?: string[] } | undefined)?.unknown).toEqual(['embedding_model']);
  });

  test('a stored 1536 with the same override still passes', async () => {
    await engine.setConfig('embedding_dimensions', '1536');
    const check = await withEnv({ GBRAIN_EMBEDDING_MODEL: undefined, GBRAIN_EMBEDDING_DIMENSIONS: '1536' }, () => checkEmbeddingEnvOverride(engine));
    expect(check.status).toBe('ok');
  });
});
