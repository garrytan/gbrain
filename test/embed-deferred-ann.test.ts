/**
 * #11762: a bulk embed on a single-owner brain (PGLite) defers idx_chunks_embedding
 * when it will write more vectors than the index holds, records it in its own marker,
 * and builds it after the drain; an aborted drain leaves the marker for the next run.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import { annIndexValidity, canonicalChunkAnnIndex } from '../src/core/embedding-ann-build.ts';
import { EMBED_DEFERRED_ANN_KEY, withDeferredChunkAnnIndex } from '../src/core/embed-deferred-ann.ts';
import type { BrainEngine } from '../src/core/engine.ts';

const DIMS = 1536;
const PAGES = 30;
const INDEX = canonicalChunkAnnIndex().name;
let engine: PGLiteEngine;
const quiet = { log: () => {} };
const fill = (where = 'embedding IS NULL') =>
  engine.executeRaw(`UPDATE content_chunks SET embedding = array_fill(0.01::real, ARRAY[${DIMS}])::vector WHERE ${where}`);
const marker = async () => JSON.parse((await engine.getConfig(EMBED_DEFERRED_ANN_KEY)) ?? '[]') as Array<{ name: string }>;

beforeAll(async () => {
  resetGateway();
  configureGateway({ embedding_model: 'openai:text-embedding-3-small', embedding_dimensions: DIMS, env: {} });
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  for (let i = 0; i < PAGES; i++) {
    await importFromContent(engine, `notes/defer-${i}`, `---\ntitle: Defer ${i}\ntype: note\n---\nNote ${i} about the harbor ledger.\n`, { sourceId: 'default', noEmbed: true } as never);
  }
}, 120_000);

afterAll(async () => { await engine.disconnect(); resetGateway(); });

beforeEach(async () => {
  await engine.executeRaw('UPDATE content_chunks SET embedding = NULL');
  await engine.unsetConfig(EMBED_DEFERRED_ANN_KEY);
  if (await annIndexValidity(engine, INDEX) !== true) await engine.executeRaw(canonicalChunkAnnIndex().def);
});

describe('bulk embed defers the chunk ANN index', () => {
  test('a drain that writes more vectors than the index holds runs without it, then the index is built', async () => {
    expect(await annIndexValidity(engine, INDEX)).toBe(true);
    const out = await withDeferredChunkAnnIndex(engine, { ...quiet, minPending: 10 }, async () => {
      expect(await annIndexValidity(engine, INDEX)).toBeNull();
      expect((await marker()).map(m => m.name)).toEqual([INDEX]);
      await fill();
      return 'drained';
    });
    expect(out).toBe('drained');
    expect(await annIndexValidity(engine, INDEX)).toBe(true);
    expect(await engine.getConfig(EMBED_DEFERRED_ANN_KEY)).toBeNull();
  });

  test('the rebuilt index keeps the live definition, WITH parameters included', async () => {
    await engine.executeRaw(`DROP INDEX ${INDEX}`);
    await engine.executeRaw(`CREATE INDEX ${INDEX} ON content_chunks USING hnsw (embedding vector_cosine_ops) WITH (m = 8, ef_construction = 32)`);
    const def = async () => (await engine.executeRaw<{ d: string }>(`SELECT indexdef d FROM pg_indexes WHERE indexname = '${INDEX}'`))[0]?.d;
    const before = await def();
    await withDeferredChunkAnnIndex(engine, { ...quiet, minPending: 10 }, async () => {
      expect(await def()).toBeUndefined();
      await fill();
    });
    expect(await def()).toBe(before);
    expect(before).toContain("m='8'");
    await engine.executeRaw(`DROP INDEX ${INDEX}`);
  });

  test('a drain that writes fewer vectors than the index holds keeps it live', async () => {
    const chunks = Number((await engine.executeRaw<{ n: number }>('SELECT count(*)::int n FROM content_chunks'))[0]!.n);
    await fill(`id IN (SELECT id FROM content_chunks ORDER BY id LIMIT ${Math.ceil(chunks / 2) + 1})`);
    await withDeferredChunkAnnIndex(engine, { ...quiet, minPending: 1 }, async () => {
      expect(await annIndexValidity(engine, INDEX)).toBe(true);
      expect(await engine.getConfig(EMBED_DEFERRED_ANN_KEY)).toBeNull();
    });
  });

  test('below the minimum it keeps the index live', async () => {
    await withDeferredChunkAnnIndex(engine, quiet, async () => {
      expect(await annIndexValidity(engine, INDEX)).toBe(true);
    });
  });

  test('an aborted drain leaves the marker, and the next bulk embed builds the index before it starts', async () => {
    const abort = new AbortController();
    await withDeferredChunkAnnIndex(engine, { ...quiet, minPending: 10, signal: abort.signal }, async () => { abort.abort(); });
    expect(await annIndexValidity(engine, INDEX)).toBeNull();
    expect((await marker()).map(m => m.name)).toEqual([INDEX]);

    await withDeferredChunkAnnIndex(engine, { ...quiet, minPending: Number.MAX_SAFE_INTEGER }, async () => {
      expect(await annIndexValidity(engine, INDEX)).toBe(true);
    });
    expect(await engine.getConfig(EMBED_DEFERRED_ANN_KEY)).toBeNull();
  });

  test('a drain that fails without an abort still gets its index back', async () => {
    await expect(withDeferredChunkAnnIndex(engine, { ...quiet, minPending: 10 }, async () => { throw new Error('provider down'); }))
      .rejects.toThrow('provider down');
    expect(await annIndexValidity(engine, INDEX)).toBe(true);
    expect(await engine.getConfig(EMBED_DEFERRED_ANN_KEY)).toBeNull();
  });

  test('a dry run and a brain without a single owner keep the index live and issue no statement', async () => {
    const calls: string[] = [];
    const shared = new Proxy({ capabilities: new Set(['raw_sql']) } as unknown as BrainEngine, {
      get: (target, prop) => prop === 'capabilities' ? (target as unknown as { capabilities: Set<string> }).capabilities
        : (..._args: unknown[]) => { calls.push(String(prop)); throw new Error(`unexpected ${String(prop)}`); },
    });
    expect(await withDeferredChunkAnnIndex(shared, { ...quiet, minPending: 1 }, async () => 'shared')).toBe('shared');
    expect(await withDeferredChunkAnnIndex(engine, { ...quiet, minPending: 1, dryRun: true }, async () => {
      expect(await annIndexValidity(engine, INDEX)).toBe(true);
      return 'dry';
    })).toBe('dry');
    expect(calls).toEqual([]);
  });
});
