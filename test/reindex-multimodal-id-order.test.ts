/**
 * #12181: `gbrain reindex --multimodal` walks chunks past a numeric id cursor, so a batch must come in id order. Ordered by the
 * text alias `id::text AS id`, a batch ended on "37" with 4 to 9 unread, and the cursor passed them for the rest of the run.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runReindexMultimodal } from '../src/commands/reindex-multimodal.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { freshBrainFactory } from './helpers/persistence-request-fixture.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

for (const kind of testBackends()) describe(`multimodal reindex batches [${kind}]`, () => {
  let factory: Awaited<ReturnType<typeof freshBrainFactory>>;
  let home: string;
  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), 'gbrain-reindex-order-'));
    factory = await freshBrainFactory(kind, process.env.DATABASE_URL);
  }, 120_000);
  afterAll(async () => {
    await factory?.dispose();
    if (home) rmSync(home, { recursive: true, force: true });
  });

  test('every pending chunk is read once, in id order', async () => {
    const engine = await factory.fresh();
    await engine.executeRaw("INSERT INTO pages (source_id, slug, type, title, compiled_truth) VALUES ('default', 'notes/example', 'note', 'Example', 'Example')");
    await engine.executeRaw(`INSERT INTO content_chunks (id, page_id, chunk_index, chunk_text)
      SELECT g, (SELECT id FROM pages WHERE slug='notes/example'), g, 'Example ' || g FROM generate_series(1, 40) g`);
    const read: number[] = [];
    const recording = new Proxy(engine, { get(target, prop) {
      const value = Reflect.get(target, prop, target);
      if (prop === 'executeRaw') return async (...args: Parameters<BrainEngine['executeRaw']>) => {
        const rows = await target.executeRaw<Record<string, unknown>>(...args);
        if (/id::text AS id, chunk_text/.test(args[0])) read.push(...rows.map(row => Number(row.id)));
        return rows;
      };
      return typeof value === 'function' ? value.bind(target) : value;
    } });
    await withEnv({ GBRAIN_HOME: home }, () => runReindexMultimodal(recording, { yes: true, noEmbed: true }));
    expect(read).toEqual(Array.from({ length: 40 }, (_, i) => i + 1));
  }, 120_000);
});
