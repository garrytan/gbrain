/** The brain shared by test/embedding-recovery.serial.test.ts and test/embedding-recovery-archived.serial.test.ts. */
import { afterAll, beforeAll, beforeEach } from 'bun:test';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { setupDB, teardownDB } from '../e2e/helpers.ts';
import type { TestBackend } from './test-backends.ts';
import { resetPgliteState, truncateCascade } from './reset-pglite.ts';
import { configureGateway, resetGateway, __setEmbedTransportForTests } from '../../src/core/ai/gateway.ts';
import { runSchemaTransition } from '../../src/core/embedding-migration.ts';
import { readContentChunksEmbeddingDim } from '../../src/core/embedding-dim-check.ts';
import { planMigrationFlow, executeMigrationFlow } from '../../src/commands/migrate-embeddings.ts';
import { withEnv } from './with-env.ts';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const model = 'openai:text-embedding-3-small';
export const dimensions = 8;

/** Registers the suite's hooks in the calling describe: one brain of 8-dimension vectors, reset before each test, embeddings answered in process. */
export function embeddingRecoveryBrain(kind: TestBackend) {
  let engine: BrainEngine;
  let originalDimensions: number;
  let originalIdentity: Array<{ key: string; value: string }>;
  async function flow(maxCostUsd = 1, to = model, targetDimensions = dimensions, retarget = false) {
    const home = mkdtempSync(join(tmpdir(), 'migration-recovery-'));
    mkdirSync(join(home, '.gbrain'));
    writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: kind, embedding_model: model, embedding_dimensions: dimensions, openai_api_key: 'synthetic-only' }));
    try {
      return await withEnv({ GBRAIN_HOME: home, GBRAIN_EMBEDDING_MODEL: undefined, GBRAIN_EMBEDDING_DIMENSIONS: undefined }, async () => {
        const options = { to, dim: targetDimensions, reranker: 'off', maxCostUsd, quiet: true, retarget };
        return executeMigrationFlow(engine, await planMigrationFlow(engine, options), options);
      });
    } finally { rmSync(home, { recursive: true, force: true }); }
  }
  beforeAll(async () => {
    if (kind === 'postgres') engine = await setupDB();
    else { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); }
    originalDimensions = (await readContentChunksEmbeddingDim(engine)).dims!;
    originalIdentity = await engine.executeRaw("SELECT key,value FROM config WHERE key IN ('embedding_model','embedding_dimensions')");
    await runSchemaTransition(engine, dimensions);
  }, 60_000);
  beforeEach(async () => {
    if (kind === 'pglite') await resetPgliteState(engine as PGLiteEngine);
    else {
      await truncateCascade(engine, ['facts', 'pages', 'fact_withdrawals', 'page_projection_jobs']);
      await engine.executeRaw("DELETE FROM config WHERE key LIKE 'embedding_migration.%'");
    }
    await engine.setConfig('embedding_model', model);
    await engine.setConfig('embedding_dimensions', String(dimensions));
    resetGateway();
    configureGateway({ embedding_model: model, embedding_dimensions: dimensions, env: { OPENAI_API_KEY: 'synthetic-only' } });
    __setEmbedTransportForTests(async ({ values }: { values: string[] }) => ({
      embeddings: values.map(() => Array.from({ length: dimensions }, (_, i) => (i+1)/10)), usage: { tokens: values.length * 8 },
    }) as never);
  });
  afterAll(async () => {
    __setEmbedTransportForTests(null); resetGateway();
    await runSchemaTransition(engine, originalDimensions);
    await engine.executeRaw("DELETE FROM config WHERE key IN ('embedding_model','embedding_dimensions')");
    for (const row of originalIdentity) await engine.setConfig(row.key, row.value);
    if (kind === 'postgres') {
      await engine.executeRaw("DELETE FROM config WHERE key LIKE 'embedding_migration.%'");
      await teardownDB();
    } else await engine.disconnect();
  });
  return { get engine() { return engine; }, flow };
}
