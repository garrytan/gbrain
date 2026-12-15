/**
 * Engine parity: three reads that master changed while this branch moved them to typed engine members, read back on
 * every arm the same way.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  1. Contract: (forecast) `readForecastPredictions` never lists a take of an archived source, and with
 *     `excludePrivate` it lists only takes on pages the current caller may read; (tombstone) with the claims' `page`,
 *     `listPurgeTombstoneMatches` flags each claim that is not an outcome marker as purged, or as superseded when the
 *     page already holds the same extractor claim with the same entity and `valid_from`, superseded; (embed) the
 *     backfill sums also count the chunks they sum and the chunkless pages they would embed.
 *  2. Regression: (forecast) the journal and the Takes scorecard disagree once a source is archived, and a remote
 *     caller sees the predictions of private pages; (tombstone) a re-extraction publishes a claim again that a later
 *     row already superseded, so an undone supersede comes back; (embed) the consent preview cannot say how many text
 *     chunks and chunkless pages a backfill embeds.
 *  3. Why existing coverage misses it: part7b-76.test.ts and part7b-71a.test.ts pin the reads as they were before
 *     master's change, and no parity case reads sumEmbedBackfillChars (coverage.tsv lists it with 0 cases).
 *  4. Seam: none. Typed members only; the Rust arm seeds the purge tombstone through its store handle, as
 *     part7b-71a.test.ts does.
 */
import { describe, expect } from 'bun:test';
import { createHash } from 'node:crypto';
import type { BrainEngine, NewFact } from '../../src/core/engine.ts';
import type { RustEngine } from '../../src/core/rust-engine.ts';
import type { PredictionQuery } from '../../src/core/engine-members/part7b-76.ts';
import type { PurgeTombstoneMatch } from '../../src/core/engine-members/part7b-71a.ts';
import { normalizeLoweredClaim } from '../../src/core/facts/withdrawal-schema.ts';
import { withCallerAccess } from '../../src/core/search/private-visibility.ts';
import { archiveSource, basisEmbedding, createSource, parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

const none: PredictionQuery = { sourceIds: null, holders: null, about: null, since: null, until: null };

describe('engine parity: reads master changed during the part 8 merge', () => {
  parityTest('forecast predictions hide an archived source, and excludePrivate keeps only pages the caller may read', {
    methods: ['readForecastPredictions', 'putPage', 'addTakesBatch'],
  }, async (engine, backend) => {
    await createSource(engine, backend, 'old');
    const pages: Array<[slug: string, frontmatter: Record<string, unknown>, sourceId?: string]> = [
      ['notes/fc-open', {}],
      ['notes/fc-private', { visibility: 'private' }],
      ['notes/fc-readers', { readable_by: ['alice-example'] }],
      ['notes/fc-old', {}, 'old'],
    ];
    for (const [slug, frontmatter, sourceId] of pages) {
      const page = await engine.putPage(slug, { type: 'note', title: slug, compiled_truth: `About ${slug}.`, timeline: '', frontmatter }, sourceId ? { sourceId } : undefined);
      await engine.addTakesBatch([{ page_id: Number(page.id), row_num: 1, claim: `${slug} bet`, kind: 'bet', holder: 'alice', weight: 0.7 }]);
    }
    const claims = async (q: Partial<PredictionQuery>) => (await engine.readForecastPredictions({ ...none, ...q })).map(r => r.claim);
    const beforeArchive = await claims({});
    await archiveSource(engine, backend, 'old');
    const archived = { beforeArchive, all: await claims({}), oldOnly: await claims({ sourceIds: ['old'] }), privateOff: await claims({ excludePrivate: false }) };
    expect(archived.beforeArchive).toEqual(['notes/fc-open bet', 'notes/fc-private bet', 'notes/fc-readers bet', 'notes/fc-old bet']);
    expect(archived.all).toEqual(['notes/fc-open bet', 'notes/fc-private bet', 'notes/fc-readers bet']);
    expect(archived.oldOnly).toEqual([]);
    expect(archived.privateOff).toEqual(archived.all);
    const caller = {
      stranger: await withCallerAccess({ identity: ['member:bob-example'], hidePrivate: true }, () => claims({ excludePrivate: true })),
      reader: await withCallerAccess({ identity: ['member:alice-example'], hidePrivate: true }, () => claims({ excludePrivate: true })),
    };
    expect(caller.stranger).toEqual(['notes/fc-open bet']);
    expect(caller.reader).toEqual(['notes/fc-open bet', 'notes/fc-readers bet']);
    return { ...archived, ...caller };
  });

  parityTest('purge tombstone matches with the page flag a claim the page already superseded, and a purge wins', {
    methods: ['listPurgeTombstoneMatches', 'insertFacts', 'setFactSupersededBy'],
  }, async (engine, backend) => {
    const slug = 'conversations/p8m-supersede';
    const at = '2026-03-04T05:06:07.000Z';
    const fact = (text: string, n: number, extra: Partial<NewFact> & { source_markdown_slug?: string } = {}) =>
      ({ fact: text, entity_slug: 'people/p8m-subject', source: CONV, kind: 'fact', visibility: 'world', attributed_to: 'user', row_num: n,
        source_markdown_slug: slug, valid_from: new Date(at), ...extra }) as NewFact & { row_num: number; source_markdown_slug: string };
    const ids = (await engine.insertFacts([
      fact('p8m dated claim', 1),
      fact('p8m undated claim', 2, { valid_from: null }),
      fact('p8m live claim', 3),
      fact('p8m other page claim', 1, { source_markdown_slug: 'conversations/p8m-elsewhere' }),
      fact('p8m foreign claim', 4, { source: 'mcp:put_page' }),
      fact('p8m purged claim', 5),
      fact('p8m keeper', 6),
    ], { source_id: 'default' })).ids.map(Number);
    const keeper = ids[6]!;
    for (const i of [0, 1, 3, 4, 5]) await engine.setFactSupersededBy('default', ids[i]!, keeper);
    const tombstone = { sourceId: 'default', visibility: 'private', subject: 'people/p8m-subject', factHash: fingerprint('p8m purged claim'), requestId: null, actor: 'p8m', reason: null };
    if (backend === 'rust') await (engine as RustEngine).openStore('insertFactPurge').brain.insertFactPurge(tombstone); else await engine.insertFactPurge(tombstone);
    // One claim per row: [fact, entity, valid_from]; every claim is private, a replay of the world rows above.
    const claims: Array<[string, string | null, string | null, string?]> = [
      ['p8m dated claim', 'people/p8m-subject', at],
      ['  P8M Dated   Claim ', 'people/p8m-subject', at],
      ['p8m dated claim', 'people/p8m-subject', '2026-03-05T05:06:07.000Z'],
      ['p8m dated claim', 'people/p8m-other', at],
      ['p8m dated claim', 'people/p8m-subject', null],
      ['p8m undated claim', 'people/p8m-subject', null],
      ['p8m live claim', 'people/p8m-subject', at],
      ['p8m other page claim', 'people/p8m-subject', at],
      ['p8m foreign claim', 'people/p8m-subject', at],
      ['p8m purged claim', 'people/p8m-subject', at],
      ['EXTRACTION_COMPLETE', null, null, TERMINAL],
    ];
    const read = async (page: boolean) => {
      const rows = await engine.listPurgeTombstoneMatches('default', {
        facts: claims.map(c => c[0]), visibilities: claims.map(() => 'private'), entitySlugs: claims.map(c => c[1]), sources: claims.map(c => c[3] ?? CONV),
        ...(page ? { page: { slug, validFroms: claims.map(c => c[2]) } } : {}),
      });
      return rows.map(view).sort((a, b) => a.ord - b.ord);
    };
    const answers = { withPage: await read(true), withoutPage: await read(false) };
    const flagged = (want: 'purged' | 'superseded') => answers.withPage.filter(r => r[want]).map(r => r.ord);
    expect(answers.withPage.map(r => r.ord)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(flagged('superseded')).toEqual([1, 2, 6, 10]);
    expect(flagged('purged')).toEqual([10]);
    expect(answers.withoutPage).toEqual([{ ord: 10, purged: null, superseded: null }]);
    return answers;
  });

  parityTest('embed backfill sums count the chunks they sum and the chunkless pages they would embed', {
    methods: ['putPage', 'upsertChunks', 'softDeletePage', 'sumEmbedBackfillChars'],
  }, async (engine, backend) => {
    await createSource(engine, backend, 'emb-b');
    const page = (slug: string, compiled_truth: string, timeline: string, sourceId?: string) =>
      engine.putPage(slug, { type: 'note', title: slug, compiled_truth, timeline }, sourceId ? { sourceId } : undefined);
    await page('notes/emb-chunked', 'Chunked body.', '');
    await page('notes/emb-bare', 'Bare body.', 'Bare line.');
    await page('notes/emb-empty', '', '');
    await page('notes/emb-gone', 'Gone body.', '');
    await page('notes/emb-other', 'Other body.', '', 'emb-b');
    await page('notes/emb-other-bare', 'Other bare.', '', 'emb-b');
    await engine.upsertChunks('notes/emb-chunked', [
      { chunk_index: 0, chunk_text: 'Alpha zero.', chunk_source: 'compiled_truth' },
      { chunk_index: 1, chunk_text: 'Alpha one.', chunk_source: 'compiled_truth', embedding: basisEmbedding(1) },
      { chunk_index: 2, chunk_text: 'x = 1', chunk_source: 'fenced_code' },
    ]);
    await engine.upsertChunks('notes/emb-gone', [{ chunk_index: 0, chunk_text: 'Gone zero.', chunk_source: 'compiled_truth' }]);
    await engine.upsertChunks('notes/emb-other', [{ chunk_index: 0, chunk_text: 'Other zero.', chunk_source: 'compiled_truth' }], { sourceId: 'emb-b' });
    await engine.softDeletePage('notes/emb-gone');
    const sums = async (sourceId: string | null, all: boolean) => {
      const s = await engine.sumEmbedBackfillChars(sourceId, all);
      return { chunk_chars: s.chunk_chars, chunks: s.chunks, chunkless_chars: s.chunkless_chars, chunkless_pages: s.chunkless_pages, wrapper_pages: s.wrapper_pages };
    };
    const answers = {
      stale: await sums(null, false),
      all: await sums(null, true),
      defaultStale: await sums('default', false),
      otherStale: await sums('emb-b', false),
      nowhere: await sums('emb-nowhere', false),
    };
    const counts = (k: keyof typeof answers) => ({ chunks: answers[k].chunks, chunkless_pages: answers[k].chunkless_pages });
    expect(counts('stale')).toEqual({ chunks: 3, chunkless_pages: 3 });
    expect(counts('all')).toEqual({ chunks: 4, chunkless_pages: 0 });
    expect(counts('defaultStale')).toEqual({ chunks: 2, chunkless_pages: 2 });
    expect(counts('otherStale')).toEqual({ chunks: 1, chunkless_pages: 1 });
    expect(counts('nowhere')).toEqual({ chunks: 0, chunkless_pages: 0 });
    expect(answers.stale.chunk_chars).toBe('Alpha zero.'.length + 'x = 1'.length + 'Other zero.'.length);
    return answers;
  });
});

const CONV = 'cli:extract-conversation-facts';
const TERMINAL = 'cli:extract-conversation-facts:terminal:v2';
const fingerprint = (claim: string) => createHash('sha256').update(normalizeLoweredClaim(claim.trim().toLowerCase().replace(/\s+/g, ' '))).digest('hex');
const flag = (v: unknown) => (v === undefined ? null : v === true || v === 't');
const view = (r: PurgeTombstoneMatch) => ({ ord: Number(r.ord), purged: flag(r.is_purged), superseded: flag(r.is_superseded) });
