/**
 * BrainEngine parity — writers of different pages never wait on one another: two transactions that write different
 * pages at the same time each run their callback once and both commit, with nothing lost.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: two open transactions that each write a different page (a new page with chunk vectors, or an edit that
 *    removes the page's terms) both commit on their first run, on every arm; afterwards both pages, their bodies and
 *    their vectors are there. Where the engine runs the two transactions at once (Postgres, and the Rust arm in
 *    multi-user mode, in process or served), both callbacks finish their writes before either commits, so the two
 *    commits overlap; elsewhere (PGLite's one connection, the single-writer Rust store's writer gate) they run one
 *    after the other and the case pins the same outcome.
 *  - Regression: a multi-user Rust store whose page writes share a read of one store-wide counter, so the second of
 *    two overlapping commits on different pages is refused `write_conflict` and its callback runs again: the vector
 *    generation (`B 'g'`, raised by every vector write) and the keyword pending count (`R 0x09`, read when an edit
 *    drops a page's pending postings). Under load those refusals and the retries' key locks serialize every writer.
 *  - Why existing coverage misses it: the multi-writer suite (multi-writer-conformance.test.ts) proves no lost update
 *    and no busy error, and a rerun of the callback satisfies both; C13 writes one page with no vectors, so neither
 *    counter is touched. Nothing counts callback runs for writers of different pages.
 *  - Seam: none. Real engines, typed members only (no executeRaw: D18). The overlap is a barrier in the callbacks,
 *    never a sleep; the case returns run counts, bodies and vector presence, never timings.
 */
import { describe, expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { PageInput } from '../../src/core/types.ts';
import { basisEmbedding, parityArms, type ParityBackend } from './harness.ts';
import { chunk } from './chunk-fixtures.ts';
import { resolvedMultiuser } from './rust-arm.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

const NOTE = (title: string, body: string): PageInput => ({ type: 'note', title, compiled_truth: body, timeline: '' });

/** True when the arm runs two open transactions at once: Postgres, or a Rust store in multi-user mode. */
const overlaps = (engine: BrainEngine, backend: ParityBackend): boolean => backend === 'postgres' || (backend === 'rust' && resolvedMultiuser(engine) === true);

/** Fails when `work` does not finish within `ms`: a writer that waits on the other must fail, not hang. */
async function within<T>(ms: number, what: string, work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`${what} did not finish within ${ms} ms`)), ms); });
  try { return await Promise.race([work, late]); } finally { clearTimeout(timer); }
}

/**
 * Runs one transaction per writer. Where the arm overlaps them, each callback waits after its writes until every
 * callback has written, so every commit overlaps the others; a rerun finds the barrier open. When a writer fails or
 * the wait times out, the barrier fails too, so every other callback ends and its transaction rolls back before the
 * case fails. Returns each writer's callback run count.
 */
async function writeTogether(engine: BrainEngine, backend: ParityBackend, writers: Array<(tx: BrainEngine) => Promise<void>>): Promise<number[]> {
  const runs = writers.map(() => 0);
  const together = overlaps(engine, backend);
  let written = 0;
  const allWritten = Promise.withResolvers<void>();
  allWritten.promise.catch(() => {});
  const one = (i: number) => engine.transaction(async (tx) => {
    runs[i]! += 1;
    await writers[i]!(tx);
    if (runs[i] === 1 && ++written === writers.length) allWritten.resolve();
    if (together) await allWritten.promise;
  });
  if (together) {
    const txns = writers.map((_, i) => one(i));
    try {
      await within(20_000, 'two transactions on different pages', Promise.all(txns));
    } catch (e) {
      allWritten.reject(e);
      await within(10_000, 'the other transactions to roll back', Promise.allSettled(txns)).catch(() => {});
      throw e;
    }
  } else for (let i = 0; i < writers.length; i++) await one(i);
  return runs;
}

/** Whether every chunk of the page carries a vector, and how many chunks it has. */
async function vectors(engine: BrainEngine, slug: string): Promise<{ chunks: number; allEmbedded: boolean }> {
  const rows = await engine.getChunks(slug);
  return { chunks: rows.length, allEmbedded: rows.length > 0 && rows.every((c) => !c.embedding_is_null) };
}

const body = async (engine: BrainEngine, slug: string) => (await engine.getPage(slug))?.compiled_truth ?? null;

describe('engine parity: writers of different pages', () => {
  parityTest('two transactions writing new pages with vectors each run once and both commit', {
    methods: ['transaction', 'putPage', 'sealChunks', 'getPage', 'getChunks'],
    // Every arm, its resets and a failed writer's bounded rollback (writeTogether: 20 s, then 10 s) fit in it.
    timeout: 120_000,
  }, async (engine, backend) => {
    const slugs = ['notes/writer-a', 'notes/writer-b'];
    const runs = await writeTogether(engine, backend, slugs.map((slug, i) => async (tx) => {
      const text = `writer ${i} keeps its own words here.`;
      await tx.putPage(slug, NOTE(`Writer ${i}`, text));
      await tx.sealChunks(slug, [chunk(0, text, { embedding: basisEmbedding(i + 1), token_count: 7 })]);
    }));
    expect(runs, 'a transaction on its own page ran its callback again (a commit was refused)').toEqual([1, 1]);
    const pages = await Promise.all(slugs.map(async (slug) => ({ slug, body: await body(engine, slug), ...(await vectors(engine, slug)) })));
    for (const p of pages) {
      expect(p.body, `${p.slug} was lost`).not.toBeNull();
      expect(p.allEmbedded, `${p.slug} lost its vector`).toBe(true);
    }
    return { runs, pages };
  });

  parityTest('two transactions editing different pages each run once and both commit', {
    methods: ['transaction', 'putPage', 'getPage'],
    // Every arm, its resets and a failed writer's bounded rollback (writeTogether: 20 s, then 10 s) fit in it.
    timeout: 120_000,
  }, async (engine, backend) => {
    // An edit reaches the Rust store's pending-count drop only when the page has folded postings and a pending record:
    // 64 writes fold every pending record into the postings (keyword/pending.rs FOLD_AT), then a write that only adds
    // terms (its title keeps every word and gains one) stages a pending record for each edited page, and the edit that removes terms writes the postings and drops it.
    const slugs = Array.from({ length: 64 }, (_, i) => `notes/edit-${String(i).padStart(2, '0')}`);
    const words = (i: number) => `alpha bravo charlie delta page ${i}`;
    for (const [i, slug] of slugs.entries()) await engine.putPage(slug, NOTE(`Alpha bravo ${i}`, words(i)));
    const edits = slugs.slice(0, 2);
    for (const [i, slug] of edits.entries()) await engine.putPage(slug, NOTE(`Alpha bravo ${i} added`, `${words(i)} added`));
    // Each edit removes every term the page had, title and body.
    const edited = (i: number) => `echo foxtrot golf hotel edited ${i}`;
    const runs = await writeTogether(engine, backend, edits.map((slug, i) => async (tx) => {
      await tx.putPage(slug, NOTE(`Echo foxtrot ${i}`, edited(i)));
    }));
    expect(runs, 'an edit of its own page ran its callback again (a commit was refused)').toEqual([1, 1]);
    const bodies = await Promise.all([...edits, slugs[2]!].map((slug) => body(engine, slug)));
    expect(bodies).toEqual([edited(0), edited(1), words(2)]);
    return { runs, bodies };
  });
});
