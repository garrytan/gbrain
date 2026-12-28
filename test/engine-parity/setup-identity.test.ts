/**
 * BrainEngine parity: fresh setup and embedding identity (the reads `gbrain init`, doctor and the embedding commands make).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: `readChunkVectorColumn`, `readEmbeddingIdentity`, `listEmbeddingStores`, `hasStoredVectors`,
 *    `readFreshContentDatabase` and `readContentSetupSource` answer the same on PGLite, Postgres and the Rust engine for
 *    seeded rows, and the callers that used raw SQL for them (init's identity guard, keptEmbeddingIdentity, the
 *    embedding_plane_disagreement doctor check, setupSharedBrainContent) print the same receipt on every arm.
 *  - Regression: those callers ran `executeRaw` against Postgres catalogs, so a Rust brain could not run them at all:
 *    they refused with the sql capability instead of reading the stored identity.
 *  - Why existing coverage misses it: the callers' unit tests stub `executeRaw`, and no parity case read a brain's vector
 *    identity or its content-setup source.
 *  - Seam: none for the members and the callers. The fresh-database case needs a database before its schema exists: a
 *    second PGLite or Rust engine that is connected but not initSchema'd, and an empty database on Postgres
 *    (test/helpers/persistence-postgres.ts `encodedPostgres`).
 */
import { describe, expect } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { GBrainConfig } from '../../src/core/config.ts';
import type { OperationContext } from '../../src/core/ops/contract.ts';
import { embeddingPlaneDisagreementCheck } from '../../src/commands/doctor/checks/embedding-plane.ts';
import { keptEmbeddingIdentity } from '../../src/commands/init-embedding-plane.ts';
import { readStoredEmbeddingIdentity } from '../../src/core/stored-embedding-identity.ts';
import { readContentChunksColumnDim } from '../../src/core/embedding-dim-check.ts';
import { isNewContentDatabase, setupSharedBrainContent } from '../../src/core/shared-skills/setup.ts';
import { archiveSource, basisEmbedding, createSource, parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { encodedPostgres } from '../helpers/persistence-postgres.ts';
import { withEnv } from '../helpers/with-env.ts';
import { chunk } from './chunk-fixtures.ts';

const { parityTest } = parityArms(testBackends());

const MODEL = 'alice-example-embed';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const PAGE = (title: string, body: string) => ({ type: 'note' as const, title, compiled_truth: body, timeline: '' });

/** The config a brain has once its embedding plane is set up (the harness reset empties config, and the Rust store takes its width from it). */
async function seedEmbeddingConfig(engine: BrainEngine): Promise<void> {
  await engine.setConfig('embedding_dimensions', '1536');
  await engine.setConfig('embedding_model', MODEL);
}

async function storeVectors(engine: BrainEngine) {
  const out: Record<string, boolean> = {};
  for (const store of await engine.listEmbeddingStores()) out[store] = await engine.hasStoredVectors(store);
  return out;
}

describe('engine parity: fresh setup and embedding identity', () => {
  parityTest(
    'readChunkVectorColumn reads the embedding width and the fixed image and multimodal widths',
    { methods: ['setConfig', 'readChunkVectorColumn'], timeout: 60_000 },
    async (engine) => {
      await seedEmbeddingConfig(engine);
      const embedding = await engine.readChunkVectorColumn('embedding');
      const image = await engine.readChunkVectorColumn('embedding_image');
      const multimodal = await engine.readChunkVectorColumn('embedding_multimodal');
      const missing = await engine.readChunkVectorColumn('embedding_not_a_column');
      expect(embedding).toEqual({ exists: true, dims: 1536 });
      expect(image).toEqual({ exists: true, dims: 1024 });
      expect(multimodal).toEqual({ exists: true, dims: 1024 });
      expect(missing).toEqual({ exists: false, dims: null });
      // The caller `init` and the embedding commands use reads the same answer through its own helper.
      expect(await readContentChunksColumnDim(engine, 'embedding')).toEqual(embedding);
      return { embedding, image, multimodal, missing };
    },
  );

  parityTest(
    'readEmbeddingIdentity reads the configured model with the stored width, before and after a vector is stored',
    { methods: ['setConfig', 'putPage', 'upsertChunks', 'readEmbeddingIdentity'], timeout: 60_000 },
    async (engine) => {
      await seedEmbeddingConfig(engine);
      const configured = await engine.readEmbeddingIdentity();
      await engine.putPage('notes/identity', PAGE('Identity', 'alice-example keeps one embedding model per brain.'));
      await engine.upsertChunks('notes/identity', [chunk(0, 'alice-example keeps one embedding model per brain.', { embedding: basisEmbedding(3), model: MODEL })]);
      const stored = await engine.readEmbeddingIdentity();
      expect(configured).toEqual({ model: MODEL, dimensions: 1536 });
      expect(stored).toEqual({ model: MODEL, dimensions: 1536 });
      // The init guard's helper returns the member's answer unchanged.
      expect(await readStoredEmbeddingIdentity(engine)).toEqual(stored);
      return { configured, stored };
    },
  );

  parityTest(
    'listEmbeddingStores names the four tables that carry an embedding column in the order the embedding commands visit them',
    { methods: ['listEmbeddingStores'], timeout: 60_000 },
    async (engine) => {
      const stores = await engine.listEmbeddingStores();
      expect(stores).toEqual(['content_chunks', 'facts', 'query_cache', 'takes']);
      return stores;
    },
  );

  parityTest(
    'hasStoredVectors is false for empty stores and true once a chunk, a fact or a take holds a vector',
    { methods: ['setConfig', 'putPage', 'upsertChunks', 'insertFact', 'addTakesBatch', 'updateTakeEmbeddings', 'listEmbeddingStores', 'hasStoredVectors'], timeout: 60_000 },
    async (engine) => {
      await seedEmbeddingConfig(engine);
      const empty = await storeVectors(engine);
      const page = await engine.putPage('notes/vectors', PAGE('Vectors', 'alice-example works at acme-example.'));
      await engine.upsertChunks('notes/vectors', [chunk(0, 'alice-example works at acme-example.')]);
      const chunkWithoutVector = await storeVectors(engine);
      await engine.upsertChunks('notes/vectors', [chunk(0, 'alice-example works at acme-example.', { embedding: basisEmbedding(1), model: MODEL })]);
      const withChunk = await storeVectors(engine);
      await engine.insertFact({ fact: 'alice-example works at acme-example', source: 'fixture', entity_slug: 'notes/vectors', embedding: basisEmbedding(2) }, { source_id: 'default' });
      const withFact = await storeVectors(engine);
      await engine.addTakesBatch([{ page_id: page.id, row_num: 1, claim: 'alice-example will stay', kind: 'belief', holder: 'alice-example', weight: 0.6 }]);
      const [take] = await engine.listTakes({ page_id: page.id });
      // A vector computed for an earlier claim is discarded: a take's vector counts only at its current claim.
      await engine.updateTakeEmbeddings([{ take_id: take!.id, embedding: basisEmbedding(4), claim: 'alice-example will leave', model: MODEL }]);
      const staleTakeVector = await storeVectors(engine);
      await engine.updateTakeEmbeddings([{ take_id: take!.id, embedding: basisEmbedding(4), claim: 'alice-example will stay', model: MODEL }]);
      const withTake = await storeVectors(engine);
      expect(empty).toEqual({ content_chunks: false, facts: false, query_cache: false, takes: false });
      expect(chunkWithoutVector.content_chunks).toBe(false);
      expect(withChunk).toEqual({ content_chunks: true, facts: false, query_cache: false, takes: false });
      expect(withFact).toEqual({ content_chunks: true, facts: true, query_cache: false, takes: false });
      expect(staleTakeVector.takes).toBe(false);
      expect(withTake).toEqual({ content_chunks: true, facts: true, query_cache: false, takes: true });
      return { empty, chunkWithoutVector, withChunk, withFact, staleTakeVector, withTake };
    },
  );

  parityTest(
    'readContentSetupSource reads a registered source and nothing for an archived or unknown one',
    { methods: ['readContentSetupSource'], timeout: 60_000 },
    async (engine, backend) => {
      await createSource(engine, backend, 'setup-two', {}, '/srv/acme-example/content');
      await createSource(engine, backend, 'setup-gone');
      await archiveSource(engine, backend, 'setup-gone');
      const shape = (row: Awaited<ReturnType<BrainEngine['readContentSetupSource']>>) =>
        row && { id: row.id, incarnation: UUID.test(row.incarnation), local_path: row.local_path };
      const result = {
        main: shape(await engine.readContentSetupSource('default')),
        second: shape(await engine.readContentSetupSource('setup-two')),
        archived: shape(await engine.readContentSetupSource('setup-gone')),
        unknown: shape(await engine.readContentSetupSource('setup-never')),
      };
      expect(result).toEqual({
        main: { id: 'default', incarnation: true, local_path: null },
        second: { id: 'setup-two', incarnation: true, local_path: '/srv/acme-example/content' },
        archived: null,
        unknown: null,
      });
      return result;
    },
  );

  parityTest(
    'readFreshContentDatabase is true until the schema exists and false after initSchema',
    { methods: ['setConfig', 'readFreshContentDatabase', 'initSchema'], timeout: 60_000 },
    async (engine, backend, ctx) => {
      let before: boolean;
      if (backend === 'postgres') {
        // The arm's second engine points at the initialised database; a database before its schema is a new one.
        const empty = await encodedPostgres(process.env.DATABASE_URL!, 'UTF8');
        try {
          before = await empty.engine.readFreshContentDatabase();
          expect(await empty.engine.listEmbeddingStores()).toEqual([]);
        } finally { await empty.close(); }
      } else {
        const second = ctx.unconnectedEngine();
        // This fixture must start without schema even when the parent arm uses a prepared snapshot.
        await withEnv({ GBRAIN_PGLITE_SNAPSHOT: undefined }, () => second.engine.connect(second.config));
        before = await isNewContentDatabase(second.engine);
        expect(await second.engine.listEmbeddingStores()).toEqual([]);
        await second.engine.initSchema();
        expect(await second.engine.readFreshContentDatabase()).toBe(false);
        expect(await second.engine.listEmbeddingStores()).toEqual(['content_chunks', 'facts', 'query_cache', 'takes']);
      }
      // The harness reset emptied the identity config an initialised brain keeps; initSchema refuses a brain without it.
      await seedEmbeddingConfig(engine);
      await engine.initSchema();
      const after = await engine.readFreshContentDatabase();
      expect({ before, after }).toEqual({ before: true, after: false });
      return { before, after };
    },
  );

  parityTest(
    'keptEmbeddingIdentity and the embedding_plane_disagreement check read the stored identity the same way',
    { methods: ['setConfig', 'getConfig', 'putPage', 'upsertChunks', 'listEmbeddingStores', 'hasStoredVectors', 'readEmbeddingIdentity'], timeout: 60_000 },
    async (engine) => {
      const keyless = { noEmbedding: true, implicitKeyless: true };
      const file = { engine: 'pglite', embedding_disabled: true } as GBrainConfig;
      await seedEmbeddingConfig(engine);
      const noVectors = {
        kept: await keptEmbeddingIdentity(engine, keyless, false),
        check: await embeddingPlaneDisagreementCheck(engine, file),
      };
      await engine.putPage('notes/kept', PAGE('Kept', 'alice-example keeps the brain model.'));
      await engine.upsertChunks('notes/kept', [chunk(0, 'alice-example keeps the brain model.', { embedding: basisEmbedding(7), model: MODEL })]);
      const withVectors = {
        kept: await keptEmbeddingIdentity(engine, keyless, false),
        fresh: await keptEmbeddingIdentity(engine, keyless, true),
        check: await embeddingPlaneDisagreementCheck(engine, file),
      };
      expect(noVectors.kept).toBeNull();
      expect(noVectors.check.status).toBe('ok');
      expect(withVectors.kept).toEqual({ model: MODEL, dimensions: 1536 });
      expect(withVectors.fresh).toBeNull();
      expect(withVectors.check.status).toBe('warn');
      expect(withVectors.check.message).toContain(`vectors (content_chunks) from ${MODEL} (1536d)`);
      return { noVectors, withVectors: { ...withVectors, check: { name: withVectors.check.name, status: withVectors.check.status, message: withVectors.check.message } } };
    },
  );

  parityTest(
    'initialized embedding schema identity remains visible inside a transaction',
    { methods: ['setConfig', 'initSchema', 'transaction'], timeout: 60_000 },
    async (engine) => {
      await seedEmbeddingConfig(engine);
      await engine.initSchema();
      const result = await engine.transaction(async tx => ({
        stores: await tx.listEmbeddingStores(),
        fresh: await tx.readFreshContentDatabase(),
      }));
      expect(result).toEqual({ stores: ['content_chunks', 'facts', 'query_cache', 'takes'], fresh: false });
      return result;
    },
  );

  parityTest(
    'reopened brains retain embedding stores and warn about disabled file settings over stored vectors',
    { methods: ['initSchema', 'setConfig', 'putPage', 'upsertChunks', 'listEmbeddingStores', 'getConfig', 'hasStoredVectors', 'readEmbeddingIdentity'], timeout: 60_000 },
    async (_engine, backend, ctx) => {
      const { engine, config } = ctx.unconnectedEngine();
      const dir = backend === 'pglite' ? mkdtempSync(join(tmpdir(), 'gbrain-reopened-')) : null;
      if (dir) config.database_path = join(dir, 'brain');
      try {
        await engine.connect(config);
        if (backend === 'postgres') await seedEmbeddingConfig(engine);
        await engine.initSchema();
        await seedEmbeddingConfig(engine);
        await engine.putPage('notes/reopened', PAGE('Reopened', 'Stored vectors survive a reopened brain.'));
        await engine.upsertChunks('notes/reopened', [chunk(0, 'Stored vectors survive a reopened brain.', { embedding: basisEmbedding(7), model: MODEL })]);
        await engine.disconnect();
        await engine.connect(config);
        const stores = await engine.listEmbeddingStores();
        const check = await embeddingPlaneDisagreementCheck(engine, { engine: 'pglite', embedding_disabled: true } as GBrainConfig);
        expect(stores).toEqual(['content_chunks', 'facts', 'query_cache', 'takes']);
        expect(check.status).toBe('warn');
        expect(check.message).toContain(`vectors (content_chunks) from ${MODEL} (1536d)`);
        return { stores, status: check.status };
      } finally {
        await engine.disconnect();
        if (dir) rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  parityTest(
    'setupSharedBrainContent refuses an archived or unregistered source from the engine read before it touches anything else',
    { methods: ['readContentSetupSource'], timeout: 60_000 },
    async (engine, backend) => {
      await createSource(engine, backend, 'setup-gone');
      await archiveSource(engine, backend, 'setup-gone');
      const home = mkdtempSync(join(tmpdir(), 'gbrain-setup-identity-'));
      const ctx = (sourceId: string): OperationContext => ({ engine, sourceId, config: { engine: 'pglite' }, remote: false, dryRun: true, logger: { info() {}, warn() {}, error() {} } });
      const refusal = (sourceId: string) => setupSharedBrainContent(ctx(sourceId), { fresh: true, dryRun: true })
        .then(() => null, (e: { code?: string; message?: string }) => ({ code: e.code ?? null, message: e.message ?? null }));
      try {
        return await withEnv({ GBRAIN_HOME: home, DATABASE_URL: undefined }, async () => {
          const result = { archived: await refusal('setup-gone'), unknown: await refusal('setup-never') };
          const refused = { code: 'source_changed', message: 'Content setup requires an active selected source.' };
          expect(result).toEqual({ archived: refused, unknown: refused });
          return result;
        });
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    },
  );

  parityTest(
    'setupSharedBrainContent reads the source and the existing pages through the engine and prints the same receipt (the Rust engine stops at the source policy read, which is not one of these members)',
    { methods: ['readContentSetupSource', 'putPage'], timeout: 60_000 },
    async (engine) => {
      const home = mkdtempSync(join(tmpdir(), 'gbrain-setup-identity-'));
      const ctx: OperationContext = { engine, sourceId: 'default', config: { engine: 'pglite' }, remote: false, dryRun: false, logger: { info() {}, warn() {}, error() {} } };
      const shape = (receipt: Awaited<ReturnType<typeof setupSharedBrainContent>>) => ({
        ...receipt,
        brain_id: UUID.test(receipt.brain_id ?? ''),
        source_incarnation: UUID.test(receipt.source_incarnation ?? ''),
      });
      try {
        return await withEnv({ GBRAIN_HOME: home, DATABASE_URL: undefined }, async () => {
          const explicit = shape(await setupSharedBrainContent(ctx, { dbOnly: true, fresh: true, dryRun: true }));
          await engine.putPage('notes/existing', PAGE('Existing', 'alice-example already has pages at acme-example.'));
          const withPages = shape(await setupSharedBrainContent(ctx, { fresh: true, root: join(home, 'export'), dryRun: true }));
          expect(explicit.repository_kind).toBe('db_only');
          expect(withPages.pending_actions.join()).toContain('round trip');
          return { explicit, withPages };
        });
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    },
  );
});
