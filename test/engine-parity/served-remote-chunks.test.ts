/**
 * BrainEngine parity: the chunk reads a remote caller's operations reach, over the served wire: a page's chunks
 * (getChunks), one window of them (getChunkPage), and the chunkless-page safety net (countChunklessPagesWithContent,
 * listChunklessPagesWithContent).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: on every arm (PGLite; Postgres with DATABASE_URL; the Rust arm, embedded or served) each read, called by a
 *    remote caller with no identity and by the remote member alice-example, answers what PGLite answers in process for the
 *    same caller, for open, private, readers-only, other-source and soft-deleted pages, with and without the privacy flag
 *    and the source scopes the read takes.
 *  - Regression: a served answer that differs from the in-process one (a chunk missing or added, a wrong total or window,
 *    a chunkless page missed or counted twice) fails the harness comparison; a refusal fails the case.
 *  - Why existing coverage misses it: chunks, chunk-page-segmented and segmented-body call these members on the arm's own
 *    engine, and no served case calls them with a remote caller (internal/docs/research/served-remote-proof-inventory.tsv).
 *  - Seam: none. Pages and chunks are written with typed members (putPage, sealChunks, softDeletePage); the reads run
 *    inside withRemoteCaller. Ids and times are per arm, so answers leave them out.
 */
import { expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { withRemoteCaller } from '../../src/core/remote-caller.ts';
import { withCallerAccess } from '../../src/core/search/private-visibility.ts';
import type { Chunk } from '../../src/core/types.ts';
import { seedEntityBrain } from '../helpers/served-remote-brain.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { chunk } from './chunk-fixtures.ts';
import { createSource, parityArms, sorted } from './harness.ts';

const { parityTest } = parityArms(testBackends());

/** A remote caller with no identity, and the member alice-example (a named reader of the `readable_by` pages); privacy on for both. */
const asWorld = <T>(fn: () => Promise<T>) => withRemoteCaller(true, () => withCallerAccess({ identity: [], hidePrivate: true }, fn));
const asAlice = <T>(fn: () => Promise<T>) => withRemoteCaller(true, () => withCallerAccess({ identity: ['member:alice-example'], hidePrivate: true }, fn));
type As = typeof asWorld;

const PRIVATE = { visibility: 'private' };
const READERS = { readable_by: ['alice-example'] };

async function put(engine: BrainEngine, slug: string, body: string, frontmatter: Record<string, unknown> = {}, sourceId?: string) {
  return engine.putPage(slug, { type: 'note', title: slug, compiled_truth: body, timeline: '', frontmatter }, sourceId ? { sourceId } : undefined);
}

/** A chunk without the per-arm fields (ids, times). */
const view = (c: Chunk) => {
  const { id: _id, page_id: _page, embedded_at: _at, ...rest } = c as Chunk & Record<string, unknown>;
  return rest;
};

parityTest('a remote caller reads the chunks and chunk windows of open, private, readers-only and other-source pages as the in-process read does', {
  methods: ['putPage', 'sealChunks', 'setPageAliases', 'addLink', 'setConfig', 'softDeletePage', 'getChunks', 'getChunkPage'],
  timeout: 240_000,
}, async (engine: BrainEngine, backend) => {
  await seedEntityBrain(engine);
  await createSource(engine, backend, 'second');
  const three = (slug: string) => [0, 1, 2].map(i => chunk(i, `${slug} part ${i}.`));
  for (const [slug, fm] of [['notes/long-open', {}], ['notes/long-zqprivmark', PRIVATE], ['notes/long-zqreadersmark', READERS]] as const) {
    await put(engine, slug, `${slug} body.`, fm);
    await engine.sealChunks(slug, three(slug));
  }
  await put(engine, 'notes/long-open', 'Second-source twin.', {}, 'second');
  await engine.sealChunks('notes/long-open', [chunk(0, 'twin part 0.'), chunk(1, 'twin part 1.')], { sourceId: 'second' });
  await put(engine, 'notes/unsealed', 'Unsealed body.');
  await put(engine, 'notes/gone', 'Gone body.');
  await engine.sealChunks('notes/gone', [chunk(0, 'gone part 0.')]);
  await engine.softDeletePage('notes/gone');
  const slugs = ['notes/long-open', 'notes/long-zqprivmark', 'notes/long-zqreadersmark', 'people/jane-doe', 'notes/unsealed', 'notes/gone', 'notes/none'];
  const read = async (as: As) => {
    const chunks = async (slug: string, opts?: Parameters<BrainEngine['getChunks']>[1]) => (await as(() => engine.getChunks(slug, opts))).map(view);
    const window = async (slug: string, opts: Parameters<BrainEngine['getChunkPage']>[1]) => {
      const w = await as(() => engine.getChunkPage(slug, opts));
      return { ...w, chunks: w.chunks.map(view) };
    };
    const out: Record<string, unknown> = {};
    for (const slug of slugs) {
      out[slug] = {
        plain: await chunks(slug),
        privacy: await chunks(slug, { excludePrivate: true }),
        safe: await chunks(slug, { excludePrivate: true, requireSafeChunks: true }),
        unsealed: await chunks(slug, { includeUnsealed: true }),
        window: await window(slug, { fromIndex: 1, limit: 2 }),
        windowPrivacy: await window(slug, { fromIndex: 0, limit: 2, excludePrivate: true }),
      };
    }
    out.second = {
      plain: await chunks('notes/long-open', { sourceId: 'second' }),
      federated: sorted(await chunks('notes/long-open', { sourceIds: ['default', 'second'] }), c => JSON.stringify(c)),
      window: await window('notes/long-open', { sourceIds: ['default', 'second'], fromIndex: 0, limit: 10, excludePrivate: true }),
      none: await chunks('notes/long-open', { sourceIds: [] }),
    };
    return out;
  };
  const answer = { world: await read(asWorld), alice: await read(asAlice) };
  const open = answer.world['notes/long-open'] as { plain: unknown[]; window: { total_chunks: number } };
  expect(open.plain).toHaveLength(3);
  expect(open.window.total_chunks).toBe(3);
  expect((answer.world.second as { plain: unknown[] }).plain).toHaveLength(2);
  return answer;
});

parityTest('a remote caller counts and lists the chunkless pages with content as the in-process read does', {
  methods: ['putPage', 'sealChunks', 'setPageAliases', 'addLink', 'setConfig', 'softDeletePage', 'countChunklessPagesWithContent',
    'listChunklessPagesWithContent'],
  timeout: 240_000,
}, async (engine: BrainEngine, backend) => {
  await seedEntityBrain(engine);
  await createSource(engine, backend, 'second');
  // A page written with putPage and no sealChunks has content and no chunks: the safety net heals it.
  await put(engine, 'notes/chunkless-open', 'Open chunkless body.');
  await put(engine, 'notes/chunkless-zqprivmark', 'Private chunkless body. zqprivmark.', PRIVATE);
  await put(engine, 'notes/chunkless-zqreadersmark', 'Readers chunkless body. zqreadersmark.', READERS);
  await put(engine, 'notes/chunkless-second', 'Second chunkless body.', {}, 'second');
  await put(engine, 'notes/chunkless-gone', 'Gone chunkless body.');
  await engine.softDeletePage('notes/chunkless-gone');
  await put(engine, 'notes/empty', '');
  const rows = async (as: As, opts?: Parameters<BrainEngine['listChunklessPagesWithContent']>[0]) =>
    (await as(() => engine.listChunklessPagesWithContent(opts))).map(({ id: _id, ...rest }) => rest);
  const read = async (as: As) => ({
    count: await as(() => engine.countChunklessPagesWithContent()),
    countDefault: await as(() => engine.countChunklessPagesWithContent({ sourceId: 'default' })),
    countSecond: await as(() => engine.countChunklessPagesWithContent({ sourceId: 'second' })),
    list: await rows(as),
    listSecond: await rows(as, { sourceId: 'second' }),
    batch: await rows(as, { batchSize: 2 }),
  });
  const answer = { world: await read(asWorld), alice: await read(asAlice) };
  expect(answer.world.list.map(r => r.slug)).toContain('notes/chunkless-open');
  expect(answer.world.listSecond.map(r => r.slug)).toEqual(['notes/chunkless-second']);
  expect(answer.world.batch).toHaveLength(2);
  return answer;
});
