/**
 * C1 carry parity: the safe-chunk re-seal members (page-state/projections.ts resealSafeChunks -> installPageProjection),
 * on every arm (PGLite always; Postgres with DATABASE_URL; Rust through test/engine-parity/harness.ts).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: readPageIndexingState answers a page's stored chunker version, corpus generation and kind (a tombstone
 *    too), or null for no page; readChunkKeepState lists each chunk of the page with its recorded embedding input and
 *    whether its vector is current for the model (the exact label, or its bare name at the column's width);
 *    clearUnkeptChunkVectors clears the vector and its record on each chunk of that page that is not current or not
 *    named, and marks it pending; setProjectionChunkerVersion stamps the version on the one page of that source and slug;
 *    countPendingTextChunks counts the page's text chunks with no vector; deleteProjectionJob removes the one queued row of
 *    that key (source incarnation, slug, revision).
 *    An extract receipt (extract/receipt-writer.ts writeReceipt) is written and sealed at the safe-chunk fence through
 *    these members, and a re-write of the same run and round re-seals it, the same on every arm.
 *  - Regression: no Rust store member served these six, so every extract receipt write on a Rust brain stopped at
 *    readPageIndexingState (then readChunkKeepState, clearUnkeptChunkVectors, setProjectionChunkerVersion,
 *    deleteProjectionJob, countPendingTextChunks) and rolled back: `gbrain sweep` indexed a fenced page's claims but
 *    wrote no facts.fence receipt. The credential re-seal (page-state/credential-reseal.ts resealCredentialProjections) also calls
 *    resealSafeChunks, but on Rust it stops before it at its own raw page scan (credential-reseal.ts:116), so it is
 *    not reached there; see the C1 handoff notes.
 *  - Why existing coverage misses it: no parity case wrote a receipt or called these members.
 *  - Seam: none (typed methods and the real writeReceipt). Chunk ids are sequence-generated, so observables map them
 *    to the chunk index.
 */
import { describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { writeReceipt, type ExtractReceiptInput } from '../../src/core/extract/receipt-writer.ts';
import { SAFE_FENCE_CHUNKER_VERSION } from '../../src/core/search/safe-chunks.ts';
import { createSource, parityArms, rustArmTally } from './harness.ts';
import { rustArmRequested } from './rust-arm.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { chunk, installChunks } from './chunk-fixtures.ts';

const { parityTest } = parityArms(testBackends());

const NOTE = { type: 'note', title: 'Keep', compiled_truth: 'Body.', timeline: '' } as const;
const COLUMN = { name: 'embedding', dimensions: 1536 };
const vector = (seed: number): Float32Array => {
  const v = new Float32Array(1536);
  v[seed] = 1;
  return v;
};

/** Chunks 0 and 1 hold a vector labelled `m-a`; chunk 2 holds none. */
async function seed(engine: BrainEngine, slug: string): Promise<{ pageId: number; ids: number[] }> {
  await engine.putPage(slug, NOTE);
  await installChunks(engine, slug, [0, 1].map((i) => chunk(i, `chunk ${i} of ${slug}`, { embedding: vector(i), embedding_input_hash: `seed-${i}`, model: 'm-a' }))
    .concat([chunk(2, `chunk 2 of ${slug}`)]));
  const rows = (await engine.getChunks(slug)).sort((a, b) => a.chunk_index - b.chunk_index);
  return { pageId: Number(rows[0]!.page_id), ids: rows.map((r) => Number(r.id)) };
}

/** Each chunk of the page by index: its recorded input hash and whether it still holds a vector. */
async function view(engine: BrainEngine, slug: string, pageId: number) {
  const hashes = new Map((await engine.readChunkInputHashes(pageId)).map((r) => [Number(r.id), r.embedding_input_hash]));
  return (await engine.getChunks(slug, { includeEmbedding: true })).sort((x, y) => x.chunk_index - y.chunk_index)
    .map((c) => ({ index: c.chunk_index, hash: hashes.get(Number(c.id)) ?? null, embedded: c.embedding != null }));
}

const RECEIPT: ExtractReceiptInput = { kind: 'facts.fence', source_id: 'default', run_id: 'run-c1-reseal-0001', round: 'single',
  extracted_at: '2026-12-15T01:02:03.000Z', total_rows: 2, cost_usd: 0, summary: 'Reconciled 2 facts across 1 page.' };

describe('C1 carry: the safe-chunk re-seal members', () => {
  parityTest(
    'readPageIndexingState answers the version, generation and kind of a live page and a tombstone, and null for none',
    { methods: ['putPage', 'getPage', 'softDeletePage', 'setProjectionChunkerVersion', 'readPageIndexingState'] },
    async (engine) => {
      await engine.putPage('notes/state', NOTE);
      const id = Number((await engine.getPage('notes/state'))!.id);
      const fresh = await engine.readPageIndexingState(id);
      await engine.setProjectionChunkerVersion('default', 'notes/state', 7);
      const stamped = await engine.readPageIndexingState(id);
      await engine.softDeletePage('notes/state');
      const tombstone = await engine.readPageIndexingState(id);
      const missing = await engine.readPageIndexingState(987_654);
      expect(stamped).toEqual({ ...fresh!, chunker_version: 7 });
      expect(tombstone).toEqual(stamped);
      expect(missing).toBeNull();
      return { fresh, stamped, tombstone, missing };
    },
  );

  parityTest(
    'readChunkKeepState marks a chunk movable only for its exact model, or its bare name at the column width',
    { methods: ['putPage', 'sealChunks', 'getChunks', 'readChunkKeepState'] },
    async (engine) => {
      const a = await seed(engine, 'notes/keep-a');
      await seed(engine, 'notes/keep-b');
      const order = new Map(a.ids.map((id, i) => [id, i]));
      const keep = async (model: string | null, dimensions = 1536) => (await engine.readChunkKeepState(a.pageId, model, { name: 'embedding', dimensions }))
        .map((r) => [order.get(Number(r.id)), r.embedding_input_hash, r.movable] as const).sort((x, y) => x[0]! - y[0]!);
      const out = { exact: await keep('m-a'), other: await keep('m-b'), bare: await keep('prov:m-a'), narrow: await keep('prov:m-a', 768),
        none: await keep(null), missing: await engine.readChunkKeepState(987_654, 'm-a', COLUMN) };
      expect(out.exact).toEqual([[0, 'seed-0', true], [1, 'seed-1', true], [2, null, false]]);
      expect(out.other.map((r) => r[2])).toEqual([false, false, false]);
      expect(out.bare).toEqual(out.exact);
      expect(out.narrow.map((r) => r[2])).toEqual([false, false, false]);
      expect(out.none.map((r) => r[2])).toEqual([false, false, false]);
      expect(out.missing).toEqual([]);
      return out;
    },
  );

  parityTest(
    'clearUnkeptChunkVectors clears the chunks of the page that are not current or not named, and no other page',
    { methods: ['putPage', 'sealChunks', 'getChunks', 'readChunkInputHashes', 'clearUnkeptChunkVectors'] },
    async (engine) => {
      const a = await seed(engine, 'notes/keep-a');
      const b = await seed(engine, 'notes/keep-b');
      await engine.clearUnkeptChunkVectors(a.pageId, 'm-a', COLUMN, [...a.ids, b.ids[0]!]);
      const allNamed = await view(engine, 'notes/keep-a', a.pageId);
      await engine.clearUnkeptChunkVectors(a.pageId, 'm-a', COLUMN, [a.ids[0]!, b.ids[1]!]);
      const oneNamed = await view(engine, 'notes/keep-a', a.pageId);
      await engine.clearUnkeptChunkVectors(b.pageId, 'm-b', COLUMN, b.ids);
      const otherModel = await view(engine, 'notes/keep-b', b.pageId);
      expect(allNamed.map((r) => [r.hash, r.embedded])).toEqual([['seed-0', true], ['seed-1', true], [null, false]]);
      expect(oneNamed.map((r) => [r.hash, r.embedded])).toEqual([['seed-0', true], [null, false], [null, false]]);
      expect(otherModel.map((r) => [r.hash, r.embedded])).toEqual([[null, false], [null, false], [null, false]]);
      return { allNamed, oneNamed, otherModel };
    },
  );

  parityTest(
    'setProjectionChunkerVersion stamps the one page of that source and slug, and nothing for an unknown page',
    { methods: ['putPage', 'getPage', 'setProjectionChunkerVersion', 'readPageIndexingState'] },
    async (engine, backend) => {
      await createSource(engine, backend, 'other');
      await engine.putPage('notes/stamp', NOTE);
      await engine.putPage('notes/stamp', NOTE, { sourceId: 'other' });
      await engine.putPage('notes/other', NOTE);
      const id = async (slug: string, sourceId: string) => Number((await engine.getPage(slug, { sourceId }))!.id);
      const ids = { mine: await id('notes/stamp', 'default'), theirs: await id('notes/stamp', 'other'), sibling: await id('notes/other', 'default') };
      const versions = async () => Object.fromEntries(await Promise.all(Object.entries(ids)
        .map(async ([k, v]) => [k, (await engine.readPageIndexingState(v))!.chunker_version] as const)));
      const before = await versions();
      await engine.setProjectionChunkerVersion('other', 'notes/stamp', 5);
      const theirs = await versions();
      await engine.setProjectionChunkerVersion('default', 'notes/stamp', 3);
      await engine.setProjectionChunkerVersion('default', 'notes/missing', 9);
      await engine.setProjectionChunkerVersion('absent', 'notes/other', 9);
      const mine = await versions();
      expect(theirs).toEqual({ ...before, theirs: 5 });
      expect(mine).toEqual({ ...before, mine: 3, theirs: 5 });
      return { before, theirs, mine };
    },
  );

  parityTest(
    'countPendingTextChunks counts the text chunks of the page with no vector, and their characters',
    { methods: ['putPage', 'sealChunks', 'getChunks', 'clearUnkeptChunkVectors', 'countPendingTextChunks'] },
    async (engine) => {
      const a = await seed(engine, 'notes/keep-a');
      const b = await seed(engine, 'notes/keep-b');
      const one = await engine.countPendingTextChunks(a.pageId, COLUMN);
      await engine.clearUnkeptChunkVectors(a.pageId, 'm-b', COLUMN, a.ids);
      const all = await engine.countPendingTextChunks(a.pageId, COLUMN);
      const other = await engine.countPendingTextChunks(b.pageId, COLUMN);
      const missing = await engine.countPendingTextChunks(987_654, COLUMN);
      expect(one).toEqual({ chunks: 1, chars: 'chunk 2 of notes/keep-a'.length });
      expect(all).toEqual({ chunks: 3, chars: 3 * 'chunk 0 of notes/keep-a'.length });
      expect(other).toEqual(one);
      expect(missing).toEqual({ chunks: 0, chars: 0 });
      return { one, all, other, missing };
    },
  );

  parityTest(
    'deleteProjectionJob removes the queued row of that key, and keeps it for a stale revision or another slug',
    { methods: ['putPage', 'selectProjectionWindowJobs', 'deleteProjectionJob'] },
    async (engine) => {
      // putPage queues a projection job for the page; the window's key-ordered lane lists each queued row once.
      const queued = async () => ((await engine.selectProjectionWindowJobs(
        { after: { source_incarnation: '00000000-0000-0000-0000-000000000000', slug: '' }, highWater: null }, false)) as Array<{
        lane: string | null; source_incarnation: string | null; slug: string | null; revision: string | null }>)
        .filter((r) => r.lane === 'window').map((r) => ({ sourceIncarnation: r.source_incarnation!, slug: r.slug!, revision: r.revision! }));
      await engine.putPage('notes/queued-a', NOTE);
      await engine.putPage('notes/queued-b', NOTE);
      const before = await queued();
      const a = before.find((k) => k.slug === 'notes/queued-a')!;
      await engine.deleteProjectionJob({ ...a, revision: '00000000-0000-4000-8000-000000000001' });
      await engine.deleteProjectionJob({ ...a, slug: 'notes/missing' });
      const kept = (await queued()).map((k) => k.slug);
      await engine.deleteProjectionJob(a);
      const after = (await queued()).map((k) => k.slug);
      expect(before.map((k) => k.slug)).toEqual(['notes/queued-a', 'notes/queued-b']);
      expect({ kept, after }).toEqual({ kept: ['notes/queued-a', 'notes/queued-b'], after: ['notes/queued-b'] });
      return { kept, after };
    },
  );

  // The receipt write runs resealSafeChunks inside its transaction: all four members, then readExtractReceiptSeal.
  parityTest(
    'writeReceipt writes and seals an extract receipt at the safe-chunk fence, and a re-write of the same round re-seals it',
    { methods: ['putPage', 'getPage', 'getChunks', 'readPageIndexingState', 'readChunkKeepState', 'clearUnkeptChunkVectors',
      'setProjectionChunkerVersion', 'deleteProjectionJob', 'countPendingTextChunks', 'readExtractReceiptSeal'] },
    async (engine) => {
      const read = async (slug: string) => {
        const got = (await engine.getPage(slug))!;
        const state = await engine.readPageIndexingState(Number(got.id));
        const chunks = (await engine.getChunks(slug)).sort((x, y) => x.chunk_index - y.chunk_index).map((c) => [c.chunk_index, c.chunk_source, c.chunk_text]);
        return { type: got.type, title: got.title, frontmatter: JSON.stringify(got.frontmatter), body: got.compiled_truth, state, chunks,
          sealed: await engine.readExtractReceiptSeal('default', slug, SAFE_FENCE_CHUNKER_VERSION) };
      };
      const first = await writeReceipt(engine, RECEIPT);
      const written = await read(first.slug);
      const second = await writeReceipt(engine, { ...RECEIPT, total_rows: 3 });
      const rewritten = await read(second.slug);
      expect(second.slug).toBe(first.slug);
      expect(written.sealed).toBe(true);
      expect(rewritten.sealed).toBe(true);
      expect(written.state?.chunker_version).toBeGreaterThanOrEqual(SAFE_FENCE_CHUNKER_VERSION);
      expect(rewritten.body).not.toBe(written.body);
      expect(written.chunks.length).toBeGreaterThan(0);
      return { slug: first.slug, written, rewritten };
    },
  );
});

// The re-seal members must be served by the Rust store: a typed refusal on any of them fails here and in the cases.
test('the Rust arm compares every re-seal case, refusing none', () => {
  if (!rustArmRequested()) return;
  const tally = rustArmTally('test/engine-parity/c1-carry-reseal.test.ts');
  expect({ compared: tally.compared, refused: tally.refused, diverged: tally.diverged }).toEqual({ compared: 7, refused: 0, diverged: 0 });
});
