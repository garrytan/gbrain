/**
 * Parity for the two chunk reads of `get_page` (src/core/ops/get-page-body.ts): the chunk a `body: 'window'` read with
 * `around_chunk_id` centers on (`aroundChunk`), and the chunk and embedding counts of a `body: 'none'` read of an
 * unsegmented page (`noneResult`).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: on every engine arm (PGLite always; Postgres with DATABASE_URL; the Rust arm with GBRAIN_TEST_RUST_ARM=1),
 *    a live sealed inline chunk returns its text and stored span, an unrelated chunk is absent, and the page reports its
 *    live chunk count plus how many chunks have vectors. get_page composes these same typed reads for `body: 'window'`
 *    and `body: 'none'`.
 *  - Regression: both reads were raw SQL (`SELECT chunk_text, ... FROM content_chunks WHERE id = $1 AND page_id = $2`
 *    and `SELECT count(*) AS total, count(*) FILTER (WHERE embedded_at IS NOT NULL) ...`), which the Rust engine refuses
 *    (engine_capability_missing, raw_sql), so on a Rust brain every window read around a search hit and every
 *    `body: 'none'` read of an inline page failed (N14: native window reads 0/40 on Rust, 40/40 on PGLite and Postgres).
 *  - Why existing coverage misses it: the get_page body tests run PGLite and Postgres only.
 *  - Seam: none. The cases call the get_page operation as a local caller on a page seeded through typed members.
 */
import { describe, expect } from 'bun:test';
import type { WindowChunkRow } from '../../src/core/engine-sql/page-window-chunks.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { chunk, seedPage } from './chunk-fixtures.ts';

const { parityTest } = parityArms(testBackends());

const LINES = Array.from({ length: 30 }, (_, i) => `Line ${String(i + 1).padStart(2, '0')} of the window page talks about acme-example.`);
const BODY = LINES.join('\n');
const span = (line: number) => {
  const start = Buffer.byteLength(LINES.slice(0, line).map(l => l + '\n').join(''), 'utf8');
  return { projected_byte_start: start, projected_byte_end: start + Buffer.byteLength(LINES[line], 'utf8') };
};

/** A unit vector on its own axis, as the embedded chunk's stored vector. */
function unit(axis: number): Float32Array {
  const e = new Float32Array(1536);
  e[axis] = 1;
  return e;
}

/** Canonicalize Postgres bigint strings before comparing this cross-engine member result. */
function windowChunkView(row: WindowChunkRow | null) {
  if (!row) return null;
  return { ...row,
    occurrence_id: row.occurrence_id === null ? null : Number(row.occurrence_id),
    projected_byte_start: row.projected_byte_start === null ? null : Number(row.projected_byte_start),
    projected_byte_end: row.projected_byte_end === null ? null : Number(row.projected_byte_end) };
}

/** Seeds the window page: 3 chunks with stored spans (lines 5, 15 and 25), the middle one with a vector. */
async function seedWindowPage(engine: BrainEngine): Promise<number[]> {
  await seedPage(engine, {
    slug: 'notes/window-example',
    input: { type: 'note', title: 'Window Example', compiled_truth: BODY, timeline: '' },
    chunks: [
      chunk(0, LINES[4], span(4)),
      chunk(1, LINES[14], { ...span(14), embedding: unit(7) }),
      chunk(2, LINES[24], span(24)),
    ],
  });
  const chunks = await engine.getChunks('notes/window-example', { sourceId: 'default' });
  return chunks.sort((a, b) => a.chunk_index - b.chunk_index).map(c => Number(c.id));
}

describe('engine parity: the get_page chunk reads', () => {
  parityTest('the live window chunk returns its stored text and span, and a chunk outside its page is absent', {
    methods: ['sealChunks', 'getChunks', 'getPage', 'readWindowChunk'],
    timeout: 60_000,
  }, async (engine) => {
    const ids = await seedWindowPage(engine);
    const page = await engine.getPage('notes/window-example', { sourceId: 'default' });
    const around = await engine.readWindowChunk(ids[1]!, Number(page!.id));
    const missing = await engine.readWindowChunk(ids[2]! + 1000, Number(page!.id));
    const out = { around: windowChunkView(around), missing: windowChunkView(missing) };
    expect(out).toEqual({
      around: { chunk_text: LINES[14], chunk_source: 'compiled_truth', occurrence_id: null,
        projected_byte_start: span(14).projected_byte_start, projected_byte_end: span(14).projected_byte_end },
      missing: null,
    });
    return out;
  });

  parityTest('the live chunk count includes the embedded chunk of an unsegmented page', {
    methods: ['sealChunks', 'getPage', 'countPageChunks'],
    timeout: 60_000,
  }, async (engine) => {
    await seedWindowPage(engine);
    const page = await engine.getPage('notes/window-example', { sourceId: 'default' });
    const counts = await engine.countPageChunks(Number(page!.id));
    expect(counts).toEqual({ total: 3, embedded: 1 });
    return counts;
  });
});
