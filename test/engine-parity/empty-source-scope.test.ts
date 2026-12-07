/**
 * BrainEngine parity: an explicit empty `sourceIds` names no source, so a read that takes it matches no row.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: `searchKeyword`, `searchVector`, `listTakes` and `listProposeTakesCandidatePages` called with
 *    `sourceIds: []` on a brain that holds readable pages, chunks, vectors, takes and proposal candidates in two
 *    sources return nothing, even when `sourceId` is also given. A non-empty `sourceIds` narrows to those sources and
 *    beats `sourceId`; with neither option the read is unscoped. Every engine arm gives the same rows.
 *  - Regression: an engine that reads `[]` as "no scope" widens a read whose caller named no readable source to every
 *    source in the brain (the other empty-scope reads, calibration profiles, trust-tier reads and shared skills,
 *    already match nothing).
 *  - Why existing coverage misses it: every case passes a non-empty `sourceIds` or none.
 *  - Seam: none. Real engines, typed methods only.
 */
import { describe, expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { basisEmbedding, createSource, parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { chunk, seedPage } from './chunk-fixtures.ts';

const { parityTest } = parityArms(testBackends());

const note = (title: string, text: string) => ({ type: 'note' as const, title, compiled_truth: text, timeline: '', frontmatter: {} });

/** One page with a keyword, a vector, a take and a proposal candidate in each of two sources. */
async function fullBrain(engine: BrainEngine, backend: Parameters<typeof createSource>[1]): Promise<void> {
  await createSource(engine, backend, 'other');
  for (const [i, sourceId] of ['default', 'other'].entries()) {
    const slug = `notes/scope-${sourceId}`;
    const text = `zebrafish scope page in ${sourceId}`;
    await seedPage(engine, { slug, input: note(`Scope ${sourceId}`, text), chunks: [chunk(0, text, { embedding: basisEmbedding(30 + i) })] }, { sourceId });
    const pageId = await engine.readPageIdInSource(slug, sourceId);
    expect(pageId).not.toBeNull();
    await engine.addTakesBatch([{ page_id: pageId!, row_num: 1, claim: `A claim on ${sourceId}`, kind: 'take', holder: 'brain', weight: 0.5, since_date: '2026-01-01' } as never]);
  }
}

describe('engine parity: an empty sourceIds matches no row', () => {
  parityTest('searchKeyword, searchVector, listTakes and listProposeTakesCandidatePages give [] for sourceIds: []', {
    methods: ['putPage', 'sealChunks', 'readPageIdInSource', 'addTakesBatch', 'searchKeyword', 'searchVector', 'listTakes', 'listProposeTakesCandidatePages'],
  }, async (engine, backend) => {
    await fullBrain(engine, backend);
    const query = basisEmbedding(30);
    const slugs = (rows: Array<{ slug: string }>) => rows.map(r => r.slug).sort();
    const claims = (rows: Array<{ claim: string }>) => rows.map(r => r.claim).sort();
    const candidates = (scope: Record<string, unknown>) => engine.listProposeTakesCandidatePages({ types: null, limit: 10, ...scope });
    const out = {
      keywordNone: slugs(await engine.searchKeyword('zebrafish', { limit: 10, sourceIds: [] })),
      keywordNoneWithSource: slugs(await engine.searchKeyword('zebrafish', { limit: 10, sourceIds: [], sourceId: 'default' })),
      keywordAll: slugs(await engine.searchKeyword('zebrafish', { limit: 10 })),
      keywordOne: slugs(await engine.searchKeyword('zebrafish', { limit: 10, sourceIds: ['other'], sourceId: 'default' })),
      vectorNone: slugs(await engine.searchVector(query, { limit: 10, sourceIds: [] })),
      vectorNoneWithSource: slugs(await engine.searchVector(query, { limit: 10, sourceIds: [], sourceId: 'default' })),
      vectorAll: slugs(await engine.searchVector(query, { limit: 10 })),
      vectorOne: slugs(await engine.searchVector(query, { limit: 10, sourceIds: ['other'], sourceId: 'default' })),
      takesNone: claims(await engine.listTakes({ sourceIds: [] })),
      takesNoneWithSource: claims(await engine.listTakes({ sourceIds: [], sourceId: 'default' })),
      takesAll: claims(await engine.listTakes({})),
      takesOne: claims(await engine.listTakes({ sourceIds: ['other'], sourceId: 'default' })),
      candidatesNone: slugs(await candidates({ sourceIds: [] })),
      candidatesNoneWithSource: slugs(await candidates({ sourceIds: [], sourceId: 'default' })),
      candidatesAll: slugs(await candidates({})),
      candidatesOne: slugs(await candidates({ sourceIds: ['other'], sourceId: 'default' })),
    };
    expect(out).toEqual({
      keywordNone: [], keywordNoneWithSource: [], keywordAll: ['notes/scope-default', 'notes/scope-other'], keywordOne: ['notes/scope-other'],
      vectorNone: [], vectorNoneWithSource: [], vectorAll: ['notes/scope-default', 'notes/scope-other'], vectorOne: ['notes/scope-other'],
      takesNone: [], takesNoneWithSource: [], takesAll: ['A claim on default', 'A claim on other'], takesOne: ['A claim on other'],
      candidatesNone: [], candidatesNoneWithSource: [], candidatesAll: ['notes/scope-default', 'notes/scope-other'], candidatesOne: ['notes/scope-other'],
    });
    return out;
  });
});
