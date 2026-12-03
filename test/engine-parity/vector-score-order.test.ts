/**
 * BrainEngine parity — the exact float a vector score carries: `searchVector`'s score and `cosinesByChunkIds`'s
 * cosine are the cosine that pgvector computes in PGLite, to the last bit.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: PGLite's pgvector (`VectorCosineSimilarity`, a wasm build with no fused multiply-add) sums the dot
 *    product and the two squared lengths in float32, one element after another in index order, and divides in float64:
 *    `similarity = dot / sqrt(na * nb)`, clamped to [-1, 1]; `<=>` is `1 - similarity` and the score `1 - <=>`. The
 *    Rust engine replaces PGLite on a local brain, so it must give the same float: a score the CLI prints in `--json`
 *    is the full float64, and the six-place text the shared normalizer keeps changes when the last bits change.
 *    `pgReference` below is that computation in TypeScript (`Math.fround` after each float32 step).
 *  - Regression: the Rust store summed in float64 across 8 lanes, so a fresh brain's `gbrain query "oil my bike
 *    chain"` printed 0.261116 where PGLite and Postgres printed 0.261117 (the e2e fixture below, chunk
 *    `notes/bicycle`), and most raw scores differed from PGLite's in the last bits.
 *  - Why existing coverage misses it: every other vector parity case rounds scores to 4 places or compares slugs.
 *  - Postgres: the CI build of pgvector picks an FMA clone and sums 8 lanes, so its scores can differ from PGLite's and
 *    Rust's in about the 7th significant digit. That gap predates the Rust engine; this case pins it as a bound (1e-6)
 *    on the Postgres arm, and pins PGLite and Rust to the exact float.
 *  - Seam: none. Real engines, typed methods only.
 */
import { describe, expect } from 'bun:test';
import { parityArms, sorted } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { chunk, seedPage } from './chunk-fixtures.ts';

const BACKENDS = testBackends();
// The workflow step that runs this file with the service container sets this, so a run that would drop an arm fails
// instead (the Postgres arm pins the FMA gap; the harness already fails when the requested Rust addon is missing).
if (process.env.GBRAIN_TEST_REQUIRE_ALL_ENGINES === '1'
  && (!BACKENDS.includes('pglite') || !BACKENDS.includes('postgres') || process.env.GBRAIN_TEST_RUST_ARM !== '1')) {
  throw new Error(`GBRAIN_TEST_REQUIRE_ALL_ENGINES=1 needs the PGLite, Postgres and Rust arms; this run has ${BACKENDS.join(', ')}${process.env.GBRAIN_TEST_RUST_ARM === '1' ? ', rust' : ''}`);
}

const { parityTest } = parityArms(testBackends());

const DIMS = 1536;

/** The e2e fixture's embedder (test/rust-fresh-init-e2e.serial.test.ts): words hashed into 384 slots, length 1, then zero-padded. */
function fixedVector(text: string): Float32Array {
  const v = new Array<number>(384).fill(0);
  for (const word of text.toLowerCase().match(/[a-z0-9]+/g) ?? []) {
    let h = 2166136261;
    for (const c of word) h = Math.imul(h ^ c.charCodeAt(0), 16777619) >>> 0;
    v[h % 384] += 1;
  }
  const norm = Math.hypot(...v) || 1;
  const out = new Float32Array(DIMS);
  v.forEach((x, i) => { out[i] = x / norm; });
  return out;
}

/** A dense vector from a fixed seed (a 32-bit LCG), values in [-1, 1). */
function seededVector(seed: number): Float32Array {
  let s = seed >>> 0;
  const out = new Float32Array(DIMS);
  for (let i = 0; i < DIMS; i++) {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    out[i] = s / 2 ** 31 - 1;
  }
  return out;
}

/** pgvector's score in PGLite: float32 sums in index order, the similarity in float64, clamped; `1 - (1 - sim)`. */
function pgReference(a: Float32Array, b: Float32Array): number {
  const f = Math.fround;
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot = f(dot + f(a[i] * b[i]));
    na = f(na + f(a[i] * a[i]));
    nb = f(nb + f(b[i] * b[i]));
  }
  const similarity = Math.min(1, Math.max(-1, dot / Math.sqrt(na * nb)));
  return 1 - (1 - similarity);
}

const BICYCLE = 'Clean the bicycle chain with a rag, then oil each link. A dry chain wears the gears fast. Tip from [[people/alice-example]].';
const PAGES: Array<[slug: string, embedding: Float32Array]> = [
  ['notes/bicycle', fixedVector(BICYCLE)],
  ['notes/tides', fixedVector('High tide and low tide come twice a day. Check the tide table before you walk the beach.')],
  ['notes/sourdough', fixedVector('Feed the sourdough starter with flour and water every day. Keep the jar warm so the yeast stays active.')],
  ...Array.from({ length: 40 }, (_, i): [string, Float32Array] => [`notes/seeded-${String(i).padStart(2, '0')}`, seededVector(1000 + i)]),
];
const QUERIES: Array<[name: string, query: Float32Array]> = [
  ['oil my bike chain', fixedVector('oil my bike chain')],
  ['dense', seededVector(7)],
];

describe('engine parity: vector score floats', () => {
  parityTest(
    'searchVector scores and cosinesByChunkIds cosines are the float PGLite pgvector computes',
    { methods: ['putPage', 'sealChunks', 'getChunks', 'searchVector', 'cosinesByChunkIds'] },
    async (engine, backend) => {
      const vectors = new Map(PAGES);
      for (const [slug, embedding] of PAGES) {
        await seedPage(engine, { slug, input: { type: 'note', title: slug, compiled_truth: slug, timeline: '' }, chunks: [chunk(0, slug, { embedding })] });
      }
      const chunkSlug = new Map<number, string>();
      for (const [slug] of PAGES) for (const c of await engine.getChunks(slug)) chunkSlug.set(Number(c.id), slug);
      const exact = backend !== 'postgres';
      const seen: Record<string, string[]> = {};
      let compared = 0;
      let equal = 0;
      for (const [name, query] of QUERIES) {
        const rows = await engine.searchVector(query, { limit: PAGES.length });
        const cosines = await engine.cosinesByChunkIds([...chunkSlug.keys()], 'embedding', query);
        // Every page answers both reads, so no arm can pass by leaving a row out.
        expect(sorted(rows.map((r) => `${name}: ${r.slug}`))).toEqual(sorted(PAGES.map(([slug]) => `${name}: ${slug}`)));
        expect(sorted([...cosines.keys()].map((id) => `${name}: ${chunkSlug.get(id)}`))).toEqual(sorted(PAGES.map(([slug]) => `${name}: ${slug}`)));
        const got: Array<[string, number, number]> = [
          ...rows.map((r): [string, number, number] => [`search ${r.slug}`, r.score, pgReference(query, vectors.get(r.slug)!)]),
          ...[...cosines].map(([id, cos]): [string, number, number] => [`cosine ${chunkSlug.get(id)}`, cos, pgReference(query, vectors.get(chunkSlug.get(id)!)!)]),
        ];
        for (const [what, value, reference] of got) {
          compared++;
          if (Object.is(value, reference)) equal++;
          expect(`${name}: ${what} ${typeof value}`).toBe(`${name}: ${what} number`);
          // The text names the query and row in a failure; Object.is also tells -0 from 0.
          if (exact) expect([`${name}: ${what} ${value}`, Object.is(value, reference)]).toEqual([`${name}: ${what} ${reference}`, true]);
          else expect(Math.abs(value - reference)).toBeLessThanOrEqual(1e-6);
        }
        seen[name] = sorted(got.map(([what]) => what));
      }
      if (exact) {
        const bicycle = (await engine.searchVector(QUERIES[0][1], { limit: 1 }))[0];
        expect([bicycle.slug, bicycle.score.toFixed(6)]).toEqual(['notes/bicycle', '0.261117']);
      }
      expect(compared).toBe(2 * QUERIES.length * PAGES.length);
      // The CI log records how far this host's pgvector build is from PGLite's float (the FMA gap).
      if (!exact) console.log(`[vector-score-order] ${backend}: ${equal} of ${compared} scores equal PGLite's float`);
      return seen;
    },
  );

  // cosinesByChunkIds scores 0 only for a true zero vector (`vector_norm(v) = 0` sums in float64). A vector whose
  // elements are all 1e-30 is not zero, but its float32 squares add to 0, so `<=>` divides by 0: 1 against a normal
  // vector, NaN against itself. Every engine gives these exact values, Postgres's FMA build included.
  parityTest(
    'cosinesByChunkIds scores 0 for a zero vector and 1 or NaN for one whose float32 squares add to 0',
    { methods: ['putPage', 'sealChunks', 'getChunks', 'cosinesByChunkIds'] },
    async (engine) => {
      const zero = new Float32Array(DIMS);
      const tiny = new Float32Array(DIMS).fill(1e-30);
      const normal = fixedVector(BICYCLE);
      const stored: Array<[string, Float32Array]> = [['notes/zero', zero], ['notes/tiny', tiny], ['notes/normal', normal]];
      for (const [slug, embedding] of stored) {
        await seedPage(engine, { slug, input: { type: 'note', title: slug, compiled_truth: slug, timeline: '' }, chunks: [chunk(0, slug, { embedding })] });
      }
      const chunkSlug = new Map<number, string>();
      for (const [slug] of stored) for (const c of await engine.getChunks(slug)) chunkSlug.set(Number(c.id), slug);
      const got: Record<string, string> = {};
      for (const [name, query] of [['zero', zero], ['tiny', tiny], ['normal', normal]] as const) {
        const cosines = await engine.cosinesByChunkIds([...chunkSlug.keys()], 'embedding', query);
        for (const [id, cos] of cosines) got[`${name} query, ${chunkSlug.get(id)}`] = `${typeof cos} ${Object.is(cos, -0) ? '-0' : cos}`;
      }
      expect(got).toEqual({
        'zero query, notes/zero': 'number 0', 'zero query, notes/tiny': 'number 0', 'zero query, notes/normal': 'number 0',
        'tiny query, notes/zero': 'number 0', 'tiny query, notes/tiny': 'number NaN', 'tiny query, notes/normal': 'number 1',
        'normal query, notes/zero': 'number 0', 'normal query, notes/tiny': 'number 1', 'normal query, notes/normal': 'number 1',
      });
      return got;
    },
  );
});
