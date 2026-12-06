/**
 * BrainEngine parity: the embedding reads a remote caller's operations reach, over the served wire: the stale-chunk
 * queue (countStaleChunks, listStaleChunks), a page's chunks with vectors (getChunksWithEmbeddings), stored vectors by
 * chunk id (getEmbeddingsByChunkIds), and the embedding-state report (readEmbeddingStateCounts, listEmbeddingStateRows).
 *
 * getChunksWithEmbeddings is read with a source id, as its production caller (engine-swap/failback-read.ts) reads it: a bare
 * slug held by two sources is a typed refusal on the Rust arm (store-members/embeddings.ts), because PGLite's order of the
 * two pages' chunks is the database's.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: on every arm (PGLite; Postgres with DATABASE_URL; the Rust arm, embedded or served) each read, called by a
 *    remote caller with no identity and by the remote member alice-example, answers what PGLite answers in process for the
 *    same caller, over embedded, pending, chunkless, private, readers-only, other-source and soft-deleted pages, with the
 *    source scopes and options the read takes.
 *  - Regression: a served answer that differs from the in-process one (a stale chunk missing or added, a vector on the
 *    wrong chunk, a wrong state count or row) fails the harness comparison; a refusal fails the case.
 *  - Why existing coverage misses it: embed-stale-work, repair-secret-spans, search, segment-pending-stamp and
 *    collate-engine-sql call these members on the arm's own engine, and no served case calls them with a remote caller
 *    (internal/docs/research/served-remote-proof-inventory.tsv).
 *  - Seam: none. Pages, chunks and vectors are written with typed members (putPage, sealChunks, softDeletePage); the reads
 *    run inside withRemoteCaller. Ids and times are per arm, so answers leave them out and name chunks by slug and index.
 */
import { expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { withRemoteCaller } from '../../src/core/remote-caller.ts';
import { withCallerAccess } from '../../src/core/search/private-visibility.ts';
import type { Chunk, StaleChunkRow } from '../../src/core/types.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { chunk } from './chunk-fixtures.ts';
import { basisEmbedding, createSource, parityArms, sorted } from './harness.ts';

const { parityTest } = parityArms(testBackends());

/** A remote caller with no identity, and the member alice-example (a named reader of the `readable_by` pages); privacy on for both. */
const asWorld = <T>(fn: () => Promise<T>) => withRemoteCaller(true, () => withCallerAccess({ identity: [], hidePrivate: true }, fn));
const asAlice = <T>(fn: () => Promise<T>) => withRemoteCaller(true, () => withCallerAccess({ identity: ['member:alice-example'], hidePrivate: true }, fn));
type As = typeof asWorld;

const PRIVATE = { visibility: 'private' };
const READERS = { readable_by: ['alice-example'] };
const STATES = ['embedded', 'pending', 'keyword_only', 'quarantined', 'empty', 'deleted_page_chunks', 'chunkless_healable'] as const;

async function put(engine: BrainEngine, slug: string, body: string, frontmatter: Record<string, unknown> = {}, sourceId?: string) {
  return engine.putPage(slug, { type: 'note', title: slug, compiled_truth: body, timeline: '', frontmatter }, sourceId ? { sourceId } : undefined);
}

/**
 * Embedded, half-embedded (one stale chunk) and stale pages, open, private and readers-only; a twin in `second`; a
 * chunkless page; a soft-deleted page with chunks.
 */
async function seed(engine: BrainEngine, backend: Parameters<typeof createSource>[1]) {
  await createSource(engine, backend, 'second');
  let axis = 1;
  const pages: Array<[string, Record<string, unknown>]> = [
    ['notes/vec-open', {}], ['notes/vec-zqprivmark', PRIVATE], ['notes/vec-zqreadersmark', READERS],
  ];
  for (const [slug, fm] of pages) {
    await put(engine, slug, `${slug} body.`, fm);
    await engine.sealChunks(slug, [chunk(0, `${slug} zero.`, { embedding: basisEmbedding(axis++) }), chunk(1, `${slug} one.`)]);
  }
  for (const [slug, fm] of [['notes/stale-open', {}], ['notes/stale-zqprivmark', PRIVATE], ['notes/stale-zqreadersmark', READERS]] as const) {
    await put(engine, slug, `${slug} body.`, fm);
    await engine.sealChunks(slug, [chunk(0, `${slug} zero.`), chunk(1, `${slug} one.`)]);
  }
  await put(engine, 'notes/vec-open', 'Second-source twin.', {}, 'second');
  await engine.sealChunks('notes/vec-open', [chunk(0, 'twin zero.', { embedding: basisEmbedding(40) }), chunk(1, 'twin one.')], { sourceId: 'second' });
  await put(engine, 'notes/chunkless', 'Chunkless body.');
  await put(engine, 'notes/gone', 'Gone body.');
  await engine.sealChunks('notes/gone', [chunk(0, 'gone zero.', { embedding: basisEmbedding(50) })]);
  await engine.softDeletePage('notes/gone');
}

/** A chunk without the per-arm fields, its vector as the hot axis. */
const view = (c: Chunk) => {
  const { id: _id, page_id: _page, embedded_at: _at, embedding, ...rest } = c as Chunk & Record<string, unknown>;
  return { ...rest, axis: embedding instanceof Float32Array ? embedding.findIndex(x => x === 1) : embedding ?? null };
};

parityTest('a remote caller reads the stale-chunk queue and the chunks with vectors as the in-process read does', {
  methods: ['putPage', 'sealChunks', 'softDeletePage', 'getChunks', 'countStaleChunks', 'listStaleChunks', 'getChunksWithEmbeddings',
    'getEmbeddingsByChunkIds'],
  timeout: 240_000,
}, async (engine: BrainEngine, backend) => {
  await seed(engine, backend);
  // Chunk ids are per arm: read them in process, then name each by source, slug and index.
  const named = new Map<number, string>();
  for (const [slug, sourceId] of [['notes/vec-open', 'default'], ['notes/vec-zqprivmark', 'default'], ['notes/vec-zqreadersmark', 'default'],
    ['notes/stale-open', 'default'], ['notes/vec-open', 'second']] as const) {
    for (const c of await engine.getChunks(slug, { sourceId })) named.set(Number(c.id), `${sourceId}:${slug}#${c.chunk_index}`);
  }
  const ids = [...named.keys()];
  const stale = (rows: Awaited<ReturnType<BrainEngine['listStaleChunks']>>) =>
    // The updated_desc order adds the page's updated_at (per arm) to each row.
    sorted(rows.map(({ page_id: _page, updated_at: _at, ...rest }: StaleChunkRow & { updated_at?: unknown }) => rest), r => `${r.source_id}:${r.slug}#${r.chunk_index}`);
  const read = async (as: As) => ({
    count: await as(() => engine.countStaleChunks()),
    countSecond: await as(() => engine.countStaleChunks({ sourceId: 'second' })),
    countSigned: await as(() => engine.countStaleChunks({ signature: 'openai:text-embedding-3-large:1536', includeNullSignature: true })),
    list: stale(await as(() => engine.listStaleChunks())),
    listSecond: stale(await as(() => engine.listStaleChunks({ sourceId: 'second' }))),
    listBatch: (await as(() => engine.listStaleChunks({ batchSize: 3 }))).length,
    listUpdated: stale(await as(() => engine.listStaleChunks({ orderBy: 'updated_desc' }))),
    withVectors: Object.fromEntries(await Promise.all(['notes/vec-open', 'notes/vec-zqprivmark', 'notes/vec-zqreadersmark', 'notes/stale-open', 'notes/gone', 'notes/none']
      .map(async slug => [slug, (await as(() => engine.getChunksWithEmbeddings(slug, { sourceId: 'default' }))).map(view)] as const))),
    withVectorsSecond: (await as(() => engine.getChunksWithEmbeddings('notes/vec-open', { sourceId: 'second' }))).map(view),
    withVectorsUnsealed: (await as(() => engine.getChunksWithEmbeddings('notes/vec-open', { sourceId: 'default', includeUnsealed: true }))).map(view),
    vectors: sorted([...(await as(() => engine.getEmbeddingsByChunkIds(ids)))].map(([id, v]) => `${named.get(Number(id))}:${v.findIndex(x => x === 1)}:${v.length}`)),
    vectorsNamed: (await as(() => engine.getEmbeddingsByChunkIds(ids, 'embedding'))).size,
    vectorsEmpty: (await as(() => engine.getEmbeddingsByChunkIds([]))).size,
  });
  const answer = { world: await read(asWorld), alice: await read(asAlice) };
  expect(answer.world.count).toBeGreaterThan(0);
  expect(answer.world.listSecond.map(r => `${r.slug}#${r.chunk_index}`)).toEqual(['notes/vec-open#1']);
  expect(answer.world.vectors.length).toBeGreaterThan(0);
  return answer;
});

parityTest('a remote caller reads the embedding-state counts and rows as the in-process read does', {
  methods: ['putPage', 'sealChunks', 'softDeletePage', 'readEmbeddingStateCounts', 'listEmbeddingStateRows'],
  timeout: 240_000,
}, async (engine: BrainEngine, backend) => {
  await seed(engine, backend);
  // ops mode's `embedded` is the planner's row estimate (chunks.test.ts leaves it out too), so it is not compared.
  const opsView = (c: Awaited<ReturnType<BrainEngine['readEmbeddingStateCounts']>>) => {
    const { embedded: _estimated, ...counts } = c.counts;
    return { ...c, counts };
  };
  const rows = (list: Awaited<ReturnType<BrainEngine['listEmbeddingStateRows']>>) =>
    list.map(({ deleted_at, ...rest }) => ({ ...rest, deleted: deleted_at != null }));
  const read = async (as: As) => ({
    ops: opsView(await as(() => engine.readEmbeddingStateCounts({ mode: 'ops', purgeWindowHours: 72 }))),
    full: await as(() => engine.readEmbeddingStateCounts({ mode: 'full', purgeWindowHours: 72 })),
    fullSecond: await as(() => engine.readEmbeddingStateCounts({ mode: 'full', sourceIds: ['second'], purgeWindowHours: 72 })),
    rows: rows(await as(() => engine.listEmbeddingStateRows({ states: STATES, limit: 100, purgeWindowHours: 72 }))),
    rowsPending: rows(await as(() => engine.listEmbeddingStateRows({ states: ['pending'], limit: 100, purgeWindowHours: 72 }))),
    rowsSlugs: rows(await as(() => engine.listEmbeddingStateRows({ slugs: ['notes/vec-open', 'notes/chunkless', 'notes/gone'], states: STATES, limit: 100,
      purgeWindowHours: 72 }))),
    rowsSecond: rows(await as(() => engine.listEmbeddingStateRows({ sourceIds: ['second'], states: STATES, limit: 100, purgeWindowHours: 72 }))),
    rowsLimit: rows(await as(() => engine.listEmbeddingStateRows({ states: STATES, limit: 2, purgeWindowHours: 72 }))),
  });
  const answer = { world: await read(asWorld), alice: await read(asAlice) };
  expect(answer.world.rows.length).toBeGreaterThan(3);
  expect(answer.world.rowsSecond.map(r => r.slug)).toContain('notes/vec-open');
  expect(answer.world.rowsLimit).toHaveLength(2);
  return answer;
});
