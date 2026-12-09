/**
 * Part6 A1 cut: SQL engines retain their CJK keyword result while the Rust adapter stops on the exact typed refusal.
 * The ASCII control also proves the retained adapter still applies source and private-page boundaries on all three arms.
 */
import { existsSync } from 'node:fs';
import { test, expect } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { namedRefusalOf } from '../src/core/rust-engine/errors.ts';
import { openRustBrain, removeBrainDir, rustArmAddonPath } from './engine-parity/rust-arm.ts';
import { chunk, seedPage } from './engine-parity/chunk-fixtures.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';

const databaseUrl = process.env.DATABASE_URL;
const haveRustAddon = existsSync(rustArmAddonPath());
if (!haveRustAddon && process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1') {
  throw new Error(`GBRAIN_TEST_RUST_ADDON_REQUIRED=1 but ${rustArmAddonPath()} does not exist; run bun run rust:build`);
}

async function seed(engine: BrainEngine): Promise<void> {
  await engine.insertSource({ id: 'work', name: 'Work', local_path: null, config: {} });
  await seedPage(engine, {
    slug: 'notes/tokyo',
    input: { type: 'note', title: 'Tokyo', compiled_truth: '東京の記録', timeline: '' },
    chunks: [chunk(0, '東京の記録')],
  });
  await seedPage(engine, {
    slug: 'notes/private-default',
    input: { type: 'note', title: 'Private default', compiled_truth: 'lantern ledger', timeline: '', frontmatter: { visibility: 'private' } },
    chunks: [chunk(0, 'lantern ledger')],
  });
  await seedPage(engine, {
    slug: 'notes/visible-work',
    input: { type: 'note', title: 'Visible work', compiled_truth: 'lantern ledger', timeline: '' },
    chunks: [chunk(0, 'lantern ledger')],
  }, { sourceId: 'work' });
}

const scopedAscii = async (engine: BrainEngine) =>
  (await engine.searchKeyword('lantern ledger', { sourceId: 'work', excludePrivate: true, limit: 10 }))
    .map(({ source_id, slug }) => `${source_id}:${slug}`);

async function populatedRustState(engine: BrainEngine) {
  const page = await engine.getPage('notes/tokyo');
  return {
    page: page === null ? null : {
      source_id: page.source_id,
      slug: page.slug,
      type: page.type,
      title: page.title,
      compiled_truth: page.compiled_truth,
      frontmatter: page.frontmatter,
    },
    chunks: (await engine.getChunks('notes/tokyo')).map(({ chunk_index, chunk_text, chunk_source }) => ({ chunk_index, chunk_text, chunk_source })),
  };
}

test.skipIf(!databaseUrl || !haveRustAddon)(
  'SQL engines retain populated CJK results while Rust stops by the named CJK capability refusal without changing ASCII privacy or source scope',
  async () => {
    const pglite = new PGLiteEngine();
    await pglite.connect({ engine: 'pglite' } as never);
    await pglite.initSchema();
    const postgres = await isolatedPersistencePostgres(databaseUrl!);
    const rust = await openRustBrain();
    try {
      const rustEngine = rust.engine as unknown as BrainEngine;
      await Promise.all([seed(pglite), seed(postgres.engine), seed(rustEngine)]);

      for (const engine of [pglite, postgres.engine]) {
        expect((await engine.searchKeyword('東京', { sourceId: 'default', excludePrivate: true, limit: 10 }))
          .map(({ source_id, slug }) => `${source_id}:${slug}`)).toEqual(['default:notes/tokyo']);
      }

      const beforeRefusal = await populatedRustState(rustEngine);
      const refusal = await rustEngine.searchKeyword('東京', { sourceId: 'default', excludePrivate: true, limit: 10 })
        .then(() => null, (error: unknown) => error as { code?: string; message?: string; reason?: string; detail?: string });
      expect({
        code: refusal?.code,
        message: refusal?.message,
        reason: refusal?.reason,
        detail: refusal?.detail,
        named: namedRefusalOf(refusal),
      }).toEqual({
        code: 'engine_capability_missing',
        message: 'This brain\'s engine does not support searchKeyword (a CJK query (follow-up keyword-cjk)) yet (it needs the keyword_search capability), so nothing ran.',
        reason: 'keyword_search',
        detail: 'member=searchKeyword (a CJK query (follow-up keyword-cjk)) capability=keyword_search outcome=none written=nothing',
        named: undefined,
      });
      expect(await populatedRustState(rustEngine)).toEqual(beforeRefusal);

      expect(await scopedAscii(pglite)).toEqual(['work:notes/visible-work']);
      expect(await scopedAscii(postgres.engine)).toEqual(['work:notes/visible-work']);
      expect(await scopedAscii(rustEngine)).toEqual(['work:notes/visible-work']);
    } finally {
      await pglite.disconnect();
      await postgres.close();
      await rust.engine.disconnect();
      removeBrainDir(rust.dir);
    }
  },
  120_000,
);
