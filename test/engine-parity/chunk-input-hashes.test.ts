/**
 * BrainEngine parity: the contextual-mode proof's chunk members (readChunkInputHashes, clearChunkEmbeddingsByIds,
 * writeChunkInputHashes), page-state/contextual-proof.ts.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: readChunkInputHashes lists every stored chunk of the page with its recorded embedding input hash;
 *    writeChunkInputHashes records `hashes[i]` on the page's chunk `ids[i]` and leaves every other chunk and page alone;
 *    clearChunkEmbeddingsByIds clears the vector and its embedding record on the named chunks of that page only and marks
 *    them pending. The Rust arm answers each the same, and none of the three may be refused.
 *  - Regression: the proof sent these as raw statements, which the Rust engine refuses, so a Rust brain could never run it.
 *  - Why existing coverage misses it: no parity case wrote a chunk's recorded input hash after the chunk was stored.
 *  - Seam: none (typed methods only). Chunk ids are sequence-generated, so observables map them to the chunk index.
 */
import { describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { parityArms, rustArmTally } from './harness.ts';
import { rustArmRequested } from './rust-arm.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { chunk, installChunks } from './chunk-fixtures.ts';

const { parityTest } = parityArms(testBackends());

const NOTE = { type: 'note', title: 'Hashes', compiled_truth: 'Body.', timeline: '' } as const;
const vector = (seed: number): Float32Array => {
  const v = new Float32Array(1536);
  v[seed] = 1;
  return v;
};

async function seed(engine: BrainEngine, slug: string): Promise<{ pageId: number; ids: number[] }> {
  await engine.putPage(slug, NOTE);
  await installChunks(engine, slug, [0, 1, 2].map((i) => chunk(i, `chunk ${i} of ${slug}`, { embedding: vector(i), embedding_input_hash: `seed-${i}` })));
  const rows = (await engine.getChunks(slug)).sort((a, b) => a.chunk_index - b.chunk_index);
  return { pageId: Number(rows[0]!.page_id), ids: rows.map((r) => Number(r.id)) };
}

/** Each chunk of the page by index: its recorded input hash and whether it still holds a vector. */
async function view(engine: BrainEngine, slug: string, pageId: number) {
  const chunks = (await engine.getChunks(slug, { includeEmbedding: true })).sort((x, y) => x.chunk_index - y.chunk_index);
  const hashes = new Map((await engine.readChunkInputHashes(pageId)).map((r) => [Number(r.id), r.embedding_input_hash]));
  return chunks.map((c) => ({ index: c.chunk_index, hash: hashes.get(Number(c.id)) ?? null, embedded: c.embedding != null }));
}

describe('engine parity: chunk input hashes', () => {
  parityTest(
    'readChunkInputHashes lists every stored chunk of the page with its recorded hash, and no other page\'s',
    { methods: ['putPage', 'sealChunks', 'getChunks', 'readChunkInputHashes'] },
    async (engine) => {
      const a = await seed(engine, 'notes/hash-a');
      const b = await seed(engine, 'notes/hash-b');
      const order = new Map(a.ids.map((id, i) => [id, i]));
      const listed = (await engine.readChunkInputHashes(a.pageId)).map((r) => [order.get(Number(r.id)), r.embedding_input_hash] as const).sort((x, y) => x[0]! - y[0]!);
      const other = (await engine.readChunkInputHashes(b.pageId)).length;
      const missing = await engine.readChunkInputHashes(987_654);
      expect(listed).toEqual([[0, 'seed-0'], [1, 'seed-1'], [2, 'seed-2']]);
      expect(other).toBe(3);
      expect(missing).toEqual([]);
      return { listed, other, missing };
    },
  );

  parityTest(
    'writeChunkInputHashes records each named chunk\'s hash on its own page only, and an empty list writes nothing',
    { methods: ['putPage', 'sealChunks', 'getChunks', 'writeChunkInputHashes'] },
    async (engine) => {
      const a = await seed(engine, 'notes/hash-a');
      const b = await seed(engine, 'notes/hash-b');
      await engine.writeChunkInputHashes(a.pageId, [], []);
      const untouched = await view(engine, 'notes/hash-a', a.pageId);
      // b's chunk id named against a's page changes nothing: the write is scoped to the page.
      await engine.writeChunkInputHashes(a.pageId, [a.ids[0]!, a.ids[2]!, b.ids[1]!], ['proof-0', 'proof-2', 'stray']);
      const written = await view(engine, 'notes/hash-a', a.pageId);
      const other = await view(engine, 'notes/hash-b', b.pageId);
      expect(untouched.map((r) => r.hash)).toEqual(['seed-0', 'seed-1', 'seed-2']);
      expect(written.map((r) => r.hash)).toEqual(['proof-0', 'seed-1', 'proof-2']);
      expect(other.map((r) => r.hash)).toEqual(['seed-0', 'seed-1', 'seed-2']);
      return { untouched, written, other };
    },
  );

  parityTest(
    'clearChunkEmbeddingsByIds clears the vector and its record on the named chunks of the page and leaves the rest',
    { methods: ['putPage', 'sealChunks', 'getChunks', 'clearChunkEmbeddingsByIds'] },
    async (engine) => {
      const a = await seed(engine, 'notes/hash-a');
      const b = await seed(engine, 'notes/hash-b');
      const column = { name: 'embedding', dimensions: 1536 };
      const before = await view(engine, 'notes/hash-a', a.pageId);
      await engine.clearChunkEmbeddingsByIds(a.pageId, column, []);
      const none = await view(engine, 'notes/hash-a', a.pageId);
      await engine.clearChunkEmbeddingsByIds(a.pageId, column, [a.ids[1]!, b.ids[0]!]);
      const cleared = await view(engine, 'notes/hash-a', a.pageId);
      const other = await view(engine, 'notes/hash-b', b.pageId);
      expect(before.map((r) => r.embedded)).toEqual([true, true, true]);
      expect(none).toEqual(before);
      expect(cleared.map((r) => [r.hash, r.embedded])).toEqual([['seed-0', true], [null, false], ['seed-2', true]]);
      expect(other.map((r) => r.embedded)).toEqual([true, true, true]);
      return { before, none, cleared, other };
    },
  );
});

// The chunk input hash members must be served by the Rust store: a typed refusal on any of them fails here and in the cases.
test('the Rust arm compares every chunk input hash case, refusing none', () => {
  if (!rustArmRequested()) return;
  const tally = rustArmTally('test/engine-parity/chunk-input-hashes.test.ts');
  expect({ compared: tally.compared, refused: tally.refused, diverged: tally.diverged }).toEqual({ compared: 3, refused: 0, diverged: 0 });
});
