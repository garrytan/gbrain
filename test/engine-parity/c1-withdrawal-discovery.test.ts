/**
 * C1 journal forget: withdrawal discovery (discoverWithdrawalTargets, src/core/facts/withdrawal-discovery.ts) finds
 * the pages that carry a withdrawn claim through typed members only: readWithdrawalDiscovery's `provenance_pages`,
 * `inline_fence_pages` and `segment_fence_rows` kinds and listWithdrawalChunks, which the Rust engine serves from its
 * store as PGLite and Postgres serve them from their SQL.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: `provenance_pages` answers the pages of the facts that carry a key's claim (its provenance page, else its
 *    entity page; a subject narrows to that entity or owned memory page); `inline_fence_pages` the inline pages with a
 *    facts marker whose truth or timeline, lowered, holds every pattern of a key of their subject, by id after a cursor;
 *    `segment_fence_rows` the live manifest rows of segmented pages one of whose whole facts slots holds every pattern,
 *    with each whole slot's text; listWithdrawalChunks the chunks whose lowered text holds every pattern. Discovery
 *    over all of them answers the same targets on every arm, in byte order of slug, and sends no statement of its own.
 *  - Regression: these four reads were raw statements in discoverWithdrawalTargets (`engine.executeRaw`), which the
 *    Rust engine refuses: a forget on Rust stopped in discovery (readWithdrawalDiscovery and the raw reads, raw_sql).
 *  - Why existing coverage misses it: withdrawal-discovery-reads.test.ts covers the kinds that were members already;
 *    the Rust arm refused them as raw_sql, and the four call-site reads ran on no engine arm.
 *  - Seam: none. Sources, pages, facts, chunks and segmented bodies come from typed members and the shared fixtures.
 *    Ids differ between arms, so pages are named by slug and occurrences by ordinal. A typed refusal is a failure.
 *
 * Named difference (row order): `sample_slugs` sorts slugs with `ORDER BY slug` (journal's statement; trunk adds
 * COLLATE "C"). On a Postgres database with a non-C collation (the test database is en_US.utf8) the sample in the
 * capacity refusal lists `notes/ab` before `notes/a-c`; PGLite and Rust list them in byte order. Discovery's targets
 * are sorted in TypeScript, so their order is the same on every arm.
 */
import { afterAll, describe, expect, spyOn } from 'bun:test';
import { createHash } from 'node:crypto';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { WithdrawalDiscoveryKey } from '../../src/core/engine-sql/withdrawal-discovery.ts';
import { discoverWithdrawalTargets } from '../../src/core/facts/withdrawal-discovery.ts';
import { renderFactsTable } from '../../src/core/facts-fence.ts';
import { parityArms, type ParityBackend } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { chunk } from './chunk-fixtures.ts';
import { flipInput, manifestRow, pageMeta, segmentText, stagingInput } from '../helpers/page-body-fixtures.ts';

const { parityTest, selected } = parityArms(testBackends());

const reached = new Set<string>();
const CASES = ['provenance_pages', 'inline_fence_pages', 'segment_fence_rows', 'listWithdrawalChunks', 'discovery', 'sample_order'] as const;
/** Runs one case; a typed refusal (engine_capability_missing) fails it instead of passing as a stop. */
async function strict<T>(backend: ParityBackend, name: typeof CASES[number], body: () => Promise<T>): Promise<T> {
  try { const result = await body(); reached.add(`${backend}:${name}`); return result; }
  catch (error) {
    if ((error as { code?: unknown } | null)?.code === 'engine_capability_missing') throw new Error(`${name}: typed refusal is a parity failure (${(error as Error).message})`);
    throw error;
  }
}
/** Every selected arm ran every case to its end. */
afterAll(() => { for (const backend of selected()) for (const name of CASES) expect(reached.has(`${backend}:${name}`), `${backend}:${name} not reached`).toBe(true); });

const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const note = (compiled_truth: string, timeline = '') => ({ type: 'note' as const, title: 'n', compiled_truth, timeline, frontmatter: {} });
const fence = (claim: string, visibility: 'world' | 'private' = 'world') =>
  renderFactsTable([{ rowNum: 1, claim, visibility, kind: 'fact', confidence: 1, notability: 'medium', active: true }]);
const tokens = (norm: string) => norm.split(' ').filter(Boolean).map(t => `%${t.replace(/[\\%_]/g, '\\$&')}%`);
const key = (norm: string | null, subject = '*', visibility = 'world'): WithdrawalDiscoveryKey =>
  ({ visibility, fact_hash: sha(norm ?? ''), subject, norm, patterns: norm ? tokens(norm) : [] });
const bySlug = (rows: ReadonlyArray<{ slug: string }>) => rows.map(r => r.slug).sort();

/** Insert facts in a transaction whose write trust settings declare the operator tier. */
async function insert(engine: BrainEngine, rows: Array<{ fact: string; entity: string | null; page: string | null; visibility?: 'world' | 'private' }>) {
  await engine.transaction(async (tx) => {
    await tx.applyTransactionSettings(['gbrain.write_trust_tier', 'gbrain.write_trust_promotion', 'gbrain.write_origin'],
      ['operator_curated', 'operator_curated', JSON.stringify({ channel: 'operator_curated' })]);
    await tx.insertFacts(rows.map((r, i) => ({
      fact: r.fact, entity_slug: r.entity, source_markdown_slug: r.page, row_num: i + 1, kind: 'fact',
      visibility: r.visibility ?? 'world', source: 'fence', valid_from: new Date(Date.UTC(2026, 6, 1)),
    })) as never, { source_id: 'default' });
  });
}

/** A segmented page published at generation 1 whose segments carry the given facts slots. */
async function segmented(engine: BrainEngine, slug: string, segments: Array<{ text: string; slots: unknown[] }>) {
  const { id: pageId } = await engine.createSegmentedPageShell(slug, pageMeta(slug), { sourceId: 'default' });
  const texts = segments.map(s => segmentText(s.text));
  const occurrences = await engine.allocateBodyOccurrenceIds(texts.length);
  const staging = stagingInput({ slug, pageId, mode: 'create' });
  await engine.transaction(async (tx) => {
    await tx.openBodyStaging(staging);
    await tx.stageSegmentTexts('default', texts, { stagingId: staging.id });
    let byteStart = 0;
    await tx.stageManifestRows(texts.map((text, seq) => {
      const row = { ...manifestRow({ pageId, occurrenceId: occurrences[seq]!, genFrom: 1, seq, text, byteStart, stagingId: staging.id }), factsSlots: segments[seq]!.slots };
      byteStart += text.body.byteLength;
      return row;
    }));
  });
  await engine.transaction(async (tx) => {
    await tx.flipBodyGeneration(flipInput(pageId, 0, staging.id, texts));
    await tx.setBodyStagingState(staging.id, 'committed');
  });
  return { pageId, occurrences };
}

const pageId = async (engine: BrainEngine, slug: string) => Number((await engine.getPage(slug))!.id);

describe('C1 journal: withdrawal discovery through typed members', () => {
  parityTest('provenance_pages answers the provenance, else entity, pages of the facts that carry a key\'s claim',
    { methods: ['putPage', 'getPage', 'transaction', 'applyTransactionSettings', 'insertFacts', 'readWithdrawalDiscovery'] },
    async (engine, backend) => strict(backend, 'provenance_pages', async () => {
      for (const slug of ['people/e-example', 'people/z-example', 'notes/open', 'notes/second', 'memory/members/alice-example', 'notes/bread']) await engine.putPage(slug, note('x'));
      await insert(engine, [
        { fact: 'Alice keeps bees', entity: 'people/e-example', page: null },
        { fact: 'Alice keeps bees!', entity: null, page: 'notes/open' },
        { fact: 'Alice keeps bees', entity: 'people/e-example', page: 'notes/second', visibility: 'private' },
        { fact: 'Alice keeps bees', entity: 'people/z-example', page: 'memory/members/alice-example' },
        { fact: 'Bob bakes bread', entity: 'people/e-example', page: 'notes/bread' },
      ]);
      const ids = new Map<number, string>();
      for (const slug of ['people/e-example', 'people/z-example', 'notes/open', 'notes/second', 'memory/members/alice-example', 'notes/bread']) ids.set(await pageId(engine, slug), slug);
      const pages = async (keys: WithdrawalDiscoveryKey[]) =>
        (await engine.readWithdrawalDiscovery({ kind: 'provenance_pages', sourceId: 'default', keys })).map(r => ids.get(r.id) ?? `id ${r.id}`).sort();
      const out = {
        any: await pages([key('alice keeps bees')]),
        entity: await pages([key('alice keeps bees', 'people/e-example')]),
        owned: await pages([key('alice keeps bees', 'memory/members/alice-example')]),
        private: await pages([key('alice keeps bees', '*', 'private')]),
        hashOnly: await pages([{ ...key(null), fact_hash: sha('bob bakes bread') }]),
        none: await pages([key('nobody keeps bees')]),
      };
      expect(out).toEqual({
        any: ['memory/members/alice-example', 'notes/open', 'people/e-example'],
        entity: ['people/e-example'],
        owned: ['memory/members/alice-example'],
        private: ['notes/second'],
        hashOnly: ['notes/bread'],
        none: [],
      });
      return out;
    }));

  parityTest('inline_fence_pages answers the inline pages with a facts fence whose lowered body holds every pattern, by id after a cursor',
    { methods: ['putPage', 'getPage', 'readWithdrawalDiscovery'] },
    async (engine, backend) => strict(backend, 'inline_fence_pages', async () => {
      await engine.putPage('notes/truth', note(`Intro\n\n${fence('Alice keeps BEES')}`));
      await engine.putPage('notes/timeline', note('Body', `${fence('alice keeps bees')}`));
      await engine.putPage('notes/no-fence', note('Alice keeps bees, says the prose.'));
      await engine.putPage('notes/other-claim', note(fence('Bob bakes bread')));
      const ids = new Map<number, string>();
      for (const slug of ['notes/truth', 'notes/timeline', 'notes/no-fence', 'notes/other-claim']) ids.set(await pageId(engine, slug), slug);
      const read = async (opts: { after?: number; limit?: number; subjects?: string[] | null; keys?: WithdrawalDiscoveryKey[] } = {}) =>
        (await engine.readWithdrawalDiscovery({ kind: 'inline_fence_pages', sourceId: 'default', keys: opts.keys ?? [key('alice keeps bees')],
          after: opts.after ?? 0, limit: opts.limit ?? 128, subjects: opts.subjects ?? null }))
          .map(r => ({ slug: ids.get(r.id) ?? `id ${r.id}`, same: r.slug === ids.get(r.id), truth: r.compiled_truth.includes('gbrain:facts:'), timeline: r.timeline.includes('gbrain:facts:') }));
      const all = await read();
      const out = {
        all,
        after: await read({ after: await pageId(engine, 'notes/truth') }),
        limited: await read({ limit: 1 }),
        subjects: await read({ subjects: ['notes/timeline'] }),
        subjectKey: await read({ keys: [key('alice keeps bees', 'notes/truth')] }),
        noPatterns: (await read({ keys: [key(null)] })).map(r => r.slug).sort(),
      };
      expect(out).toEqual({
        all: [{ slug: 'notes/truth', same: true, truth: true, timeline: false }, { slug: 'notes/timeline', same: true, truth: false, timeline: true }],
        after: [{ slug: 'notes/timeline', same: true, truth: false, timeline: true }],
        limited: [{ slug: 'notes/truth', same: true, truth: true, timeline: false }],
        subjects: [{ slug: 'notes/timeline', same: true, truth: false, timeline: true }],
        subjectKey: [{ slug: 'notes/truth', same: true, truth: true, timeline: false }],
        noPatterns: ['notes/other-claim', 'notes/timeline', 'notes/truth'],
      });
      return out;
    }));

  parityTest('segment_fence_rows answers the live segmented rows one of whose whole facts slots holds every pattern, with the whole slots\' text',
    { methods: ['transaction', 'createSegmentedPageShell', 'allocateBodyOccurrenceIds', 'openBodyStaging', 'stageSegmentTexts',
      'stageManifestRows', 'flipBodyGeneration', 'setBodyStagingState', 'readWithdrawalDiscovery'] },
    async (engine, backend) => strict(backend, 'segment_fence_rows', async () => {
      const lead = 'Intro line\n';
      const bees = fence('Alice keeps bees');
      const bread = fence('Bob bakes bread');
      const a = await segmented(engine, 'notes/seg-a', [
        { text: `${lead}${bees}`, slots: [{ start: Buffer.byteLength(lead), end: Buffer.byteLength(lead + bees) }] },
        { text: `${bread}`, slots: [{ start: 0, end: Buffer.byteLength(bread) }] },
        { text: `${bees}`, slots: [{ start: 0, end: 10, open_start: 0 }] },
      ]);
      const b = await segmented(engine, 'notes/seg-b', [{ text: `${bees}${bread}`, slots: [{ start: 0, end: Buffer.byteLength(bees) }, { start: Buffer.byteLength(bees), end: Buffer.byteLength(bees + bread) }] }]);
      const occ = new Map<string, string>([...a.occurrences.map((o, i) => [String(o), `a${i}`] as const), ...b.occurrences.map((o, i) => [String(o), `b${i}`] as const)]);
      const read = async (opts: { after?: [number, number]; limit?: number; subjects?: string[] | null } = {}) =>
        (await engine.readWithdrawalDiscovery({ kind: 'segment_fence_rows', sourceId: 'default', keys: [key('alice keeps bees')],
          after: opts.after ?? [0, 0], limit: opts.limit ?? 128, subjects: opts.subjects ?? null }))
          .map(r => ({ row: occ.get(r.occurrence_id) ?? r.occurrence_id, slug: r.slug, page: r.id === a.pageId ? 'a' : r.id === b.pageId ? 'b' : r.id,
            fences: r.fences.map(f => f === bees ? 'bees' : f === bread ? 'bread' : f) }));
      const out = {
        all: await read(),
        after: await read({ after: [a.pageId, Number(a.occurrences[0])] }),
        limited: await read({ limit: 1 }),
        subjects: await read({ subjects: ['notes/seg-b'] }),
      };
      const first = { row: 'a0', slug: 'notes/seg-a', page: 'a', fences: ['bees'] };
      const second = { row: 'b0', slug: 'notes/seg-b', page: 'b', fences: ['bees', 'bread'] };
      expect(out).toEqual({ all: [first, second], after: [second], limited: [first], subjects: [second] });
      return out;
    }));

  parityTest('listWithdrawalChunks answers the chunks whose lowered text holds every pattern of a key of their page, by id after a cursor',
    { methods: ['putPage', 'getPage', 'upsertChunks', 'listWithdrawalChunks'] },
    async (engine, backend) => strict(backend, 'listWithdrawalChunks', async () => {
      for (const slug of ['notes/c1', 'notes/c2']) await engine.putPage(slug, note('x'));
      await engine.upsertChunks('notes/c1', [chunk(0, 'Alice KEEPS bees in the yard'), chunk(1, 'nothing to see')]);
      await engine.upsertChunks('notes/c2', [chunk(0, '| 1 | alice keeps bees | fact | 1.0 | world |')]);
      const pages = new Map<number, string>([[await pageId(engine, 'notes/c1'), 'notes/c1'], [await pageId(engine, 'notes/c2'), 'notes/c2']]);
      const read = async (opts: { after?: number; limit?: number; subjects?: string[] | null; keys?: WithdrawalDiscoveryKey[] } = {}) =>
        (await engine.listWithdrawalChunks('default', opts.keys ?? [key('alice keeps bees')], { after: opts.after ?? 0, limit: opts.limit ?? 128, subjects: opts.subjects ?? null }))
          .map(r => ({ id: r.id, page: pages.get(r.page_id), slug: r.slug, text: r.chunk_text }));
      const all = await read();
      const out = {
        all: all.map(({ id: _id, ...r }) => r),
        ascending: all.every((r, i) => i === 0 || r.id > all[i - 1]!.id),
        after: (await read({ after: all[0]!.id })).map(r => r.slug),
        limited: (await read({ limit: 1 })).map(r => r.slug),
        subjects: (await read({ subjects: ['notes/c2'] })).map(r => r.slug),
        subjectKey: (await read({ keys: [key('alice keeps bees', 'notes/c1')] })).map(r => r.slug),
      };
      expect(out).toEqual({
        all: [{ page: 'notes/c1', slug: 'notes/c1', text: 'Alice KEEPS bees in the yard' }, { page: 'notes/c2', slug: 'notes/c2', text: '| 1 | alice keeps bees | fact | 1.0 | world |' }],
        ascending: true, after: ['notes/c2'], limited: ['notes/c1'], subjects: ['notes/c2'], subjectKey: ['notes/c1'],
      });
      return out;
    }));

  parityTest('discovery finds every page that carries the claim through the members, in byte order of slug, and sends no statement of its own',
    { methods: ['putPage', 'upsertChunks', 'transaction', 'applyTransactionSettings', 'insertFacts', 'readWithdrawalDiscovery', 'listWithdrawalChunks',
      'createSegmentedPageShell', 'allocateBodyOccurrenceIds', 'openBodyStaging', 'stageSegmentTexts', 'stageManifestRows', 'flipBodyGeneration', 'setBodyStagingState'] },
    async (engine, backend) => strict(backend, 'discovery', async () => {
      // Slugs whose byte order and en_US order differ, so an order the engine chose would show.
      await engine.putPage('people/e-example', note('x'));
      await engine.putPage('notes/ab', note(fence('Alice keeps bees')));
      await engine.putPage('notes/a-c', note('Chunked page'));
      await engine.upsertChunks('notes/a-c', [chunk(0, 'Alice keeps bees')]);
      await engine.putPage('notes/unrelated', note(fence('Bob bakes bread')));
      await segmented(engine, 'notes/seg', [{ text: fence('alice keeps bees'), slots: [{ start: 0, end: Buffer.byteLength(fence('alice keeps bees')) }] }]);
      await insert(engine, [{ fact: 'Alice keeps bees', entity: 'people/e-example', page: null }]);
      const sent: string[] = [];
      const real = engine.executeRaw;
      const raw = spyOn(engine, 'executeRaw').mockImplementation(function (this: BrainEngine, ...args: Parameters<BrainEngine['executeRaw']>) {
        if ((new Error().stack ?? '').includes('/src/core/facts/withdrawal-discovery.ts:')) sent.push(String(args[0]).slice(0, 40));
        return real.apply(this, args);
      } as BrainEngine['executeRaw']);
      let targets;
      try { targets = await discoverWithdrawalTargets(engine, 'default', [{ visibility: 'world', fact_hash: sha('alice keeps bees'), subject: '*', claim: 'Alice keeps bees' }]); }
      finally { raw.mockRestore(); }
      const out = { slugs: targets.map(t => t.slug), revisions: targets.every(t => typeof t.revision === 'string' && t.revision.length === 36), sent };
      expect(out).toEqual({ slugs: ['notes/a-c', 'notes/ab', 'notes/seg', 'people/e-example'], revisions: true, sent: [] });
      return out;
    }));

  parityTest('sample_slugs lists the matched slugs in the engine\'s order: bytes on PGLite and Rust, the database collation on Postgres (named difference)',
    { methods: ['putPage', 'getPage', 'readWithdrawalDiscovery'] },
    async (engine, backend) => strict(backend, 'sample_order', async () => {
      for (const slug of ['notes/ab', 'notes/a-c']) await engine.putPage(slug, note('x'));
      const ids = [await pageId(engine, 'notes/ab'), await pageId(engine, 'notes/a-c')];
      const sample = (await engine.readWithdrawalDiscovery({ kind: 'sample_slugs', sourceId: 'default', ids })).map(r => r.slug);
      const collation = backend === 'postgres'
        ? (await engine.executeRaw<{ c: string }>('SELECT datcollate AS c FROM pg_database WHERE datname=current_database()'))[0]!.c : 'C';
      const bytes = ['C', 'POSIX'].includes(collation);
      expect(sample).toEqual(bytes ? ['notes/a-c', 'notes/ab'] : ['notes/ab', 'notes/a-c']);
      // The arms are compared on what they share; the order each engine chose is checked above (Rust as bytes).
      return { slugs: bySlug(sample.map(slug => ({ slug }))), engineOrder: true };
    }));
});
