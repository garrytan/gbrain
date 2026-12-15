/**
 * C1 journal forget: a fact withdrawal (recordFactWithdrawal, src/core/facts/withdrawal.ts) changes the pages that
 * carry the withdrawn claim through typed members only, as trunk does: listSegmentedPages, invalidateWithdrawnPages,
 * deleteChunksForPages and readWithdrawalDiscovery's `target_pages`. The Rust engine serves them from its store as
 * PGLite and Postgres serve them from their SQL.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: listSegmentedPages answers the segmented pages among the slugs in the source; invalidateWithdrawnPages
 *    gives every other page among them a new knowledge revision and answers id, slug and that revision;
 *    deleteChunksForPages deletes every chunk of the named pages and no other. A withdrawal of a claim on an inline
 *    page and a segmented page commits both pages at their new revisions, drops the inline page's chunks, keeps a
 *    bystander's, asks each member with the arguments trunk passes and sends none of its former raw page statements.
 *  - Regression: the withdrawal sent these four page statements itself (`tx.executeRaw`), which the Rust engine
 *    refuses: a forget of a claim that a page carries stopped at the page block (raw_sql).
 *  - Why existing coverage misses it: withdrawal-pages-sql-pin.test.ts pins the SQL text on a fake, and the members
 *    were refused as raw_sql on the Rust arm; the withdrawal's page block ran on no Rust arm.
 *  - Seam: none. Pages, chunks, facts and segmented bodies come from typed members and the shared fixtures. Ids
 *    differ between arms, so pages are named by slug. A typed refusal in a member case is a failure.
 *
 * Named stop (Rust, journal): the withdrawal reads the segmented pages (listSegmentedPages), then stops at the segmented
 * page's rewrite read (page-body/segment-rewrite.ts:174, raw_sql; trunk reads readSegmentedRewritePage). The transaction
 * rolls back, so nothing is written. A withdrawal whose pages are all inline commits on Rust (c1-forget-k4.test.ts).
 */
import { afterAll, describe, expect, spyOn, test } from 'bun:test';
import { basename } from 'node:path';
import type { BrainEngine } from '../../src/core/engine.ts';
import { recordFactWithdrawal } from '../../src/core/facts/withdrawal.ts';
import { maintenanceTransaction } from '../../src/core/persistence/attribution.ts';
import { disposePersistenceConsumer } from '../../src/core/persistence/service.ts';
import { renderFactsTable } from '../../src/core/facts-fence.ts';
import { parityArms, type ParityBackend } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { chunk, installChunks } from './chunk-fixtures.ts';
import { flipInput, manifestRow, pageMeta, segmentText, stagingInput } from '../helpers/page-body-fixtures.ts';

const { parityTest, selected, arms, resetArm } = parityArms(testBackends());
const SELF = basename(import.meta.path);
const BACKENDS = [...testBackends(), ...(process.env.GBRAIN_TEST_RUST_ARM === '1' ? ['rust' as const] : [])];

const reached = new Set<string>();
const CASES = ['listSegmentedPages', 'invalidateWithdrawnPages', 'deleteChunksForPages'] as const;
/** Runs one member case; a typed refusal (engine_capability_missing) fails it instead of passing as a stop. */
async function strict<T>(backend: ParityBackend, name: typeof CASES[number], body: () => Promise<T>): Promise<T> {
  try { const result = await body(); reached.add(`${backend}:${name}`); return result; }
  catch (error) {
    if ((error as { code?: unknown } | null)?.code === 'engine_capability_missing') throw new Error(`${name}: typed refusal is a parity failure (${(error as Error).message})`);
    throw error;
  }
}
/** Every selected arm ran every member case to its end. */
afterAll(() => { for (const backend of selected()) for (const name of CASES) expect(reached.has(`${backend}:${name}`), `${backend}:${name} not reached`).toBe(true); });

const note = (compiled_truth: string) => ({ type: 'note' as const, title: 'n', compiled_truth, timeline: '', frontmatter: {} });
const fence = (claim: string) =>
  renderFactsTable([{ rowNum: 1, claim, visibility: 'world', kind: 'fact', confidence: 1, notability: 'medium', active: true }]);
const pageId = async (engine: BrainEngine, slug: string) => Number((await engine.getPage(slug))!.id);
/** The knowledge revision of each page, by slug, through the typed `target_pages` read. */
async function revisions(engine: BrainEngine, slugs: string[]): Promise<Record<string, string>> {
  const ids = await Promise.all(slugs.map(slug => pageId(engine, slug)));
  const rows = await engine.readWithdrawalDiscovery({ kind: 'target_pages', sourceId: 'default', ids });
  return Object.fromEntries(rows.map(r => [r.slug, r.revision]));
}

/** A segmented page published at generation 1 whose one segment carries `text` with its facts slot. */
async function segmented(engine: BrainEngine, slug: string, text: string) {
  const { id } = await engine.createSegmentedPageShell(slug, pageMeta(slug), { sourceId: 'default' });
  const texts = [segmentText(text)];
  const occurrences = await engine.allocateBodyOccurrenceIds(1);
  const staging = stagingInput({ slug, pageId: id, mode: 'create' });
  await engine.transaction(async (tx) => {
    await tx.openBodyStaging(staging);
    await tx.stageSegmentTexts('default', texts, { stagingId: staging.id });
    await tx.stageManifestRows([{ ...manifestRow({ pageId: id, occurrenceId: occurrences[0]!, genFrom: 1, seq: 0, text: texts[0]!, byteStart: 0, stagingId: staging.id }),
      factsSlots: [{ start: 0, end: Buffer.byteLength(text) }] }]);
  });
  await engine.transaction(async (tx) => {
    await tx.flipBodyGeneration(flipInput(id, 0, staging.id, texts));
    await tx.setBodyStagingState(staging.id, 'committed');
  });
  return id;
}

describe('C1 journal: a withdrawal\'s page members', () => {
  parityTest('listSegmentedPages answers the segmented pages among the slugs in the source',
    { methods: ['putPage', 'createSegmentedPageShell', 'listSegmentedPages'] },
    async (engine, backend) => strict(backend, 'listSegmentedPages', async () => {
      await engine.putPage('notes/inline', note('x'));
      const seg = await segmented(engine, 'notes/seg', 'plain text');
      const rows = await engine.listSegmentedPages('default', ['notes/inline', 'notes/seg', 'notes/missing']);
      const out = { rows: rows.map(r => ({ slug: r.slug, same: r.id === seg, numeric: typeof r.id === 'number' })),
        none: await engine.listSegmentedPages('default', ['notes/inline']), empty: await engine.listSegmentedPages('default', []) };
      expect(out).toEqual({ rows: [{ slug: 'notes/seg', same: true, numeric: true }], none: [], empty: [] });
      return out;
    }));

  parityTest('invalidateWithdrawnPages gives the inline pages among the slugs a new revision and answers id, slug and that revision',
    { methods: ['putPage', 'getPage', 'createSegmentedPageShell', 'readWithdrawalDiscovery', 'invalidateWithdrawnPages'] },
    async (engine, backend) => strict(backend, 'invalidateWithdrawnPages', async () => {
      for (const slug of ['notes/a', 'notes/b', 'notes/bystander']) await engine.putPage(slug, note('x'));
      await segmented(engine, 'notes/seg', 'plain text');
      const all = ['notes/a', 'notes/b', 'notes/bystander', 'notes/seg'];
      const before = await revisions(engine, all);
      const ids = { 'notes/a': await pageId(engine, 'notes/a'), 'notes/b': await pageId(engine, 'notes/b') } as Record<string, number>;
      const rows = await engine.invalidateWithdrawnPages('default', ['notes/b', 'notes/seg', 'notes/a', 'notes/missing']);
      const after = await revisions(engine, all);
      const out = {
        rows: rows.map(r => ({ slug: r.slug, same: r.id === ids[r.slug], current: r.knowledge_revision === after[r.slug] })).sort((x, y) => x.slug < y.slug ? -1 : 1),
        changed: all.filter(slug => before[slug] !== after[slug]),
        empty: await engine.invalidateWithdrawnPages('default', []),
      };
      expect(out).toEqual({ rows: [{ slug: 'notes/a', same: true, current: true }, { slug: 'notes/b', same: true, current: true }], changed: ['notes/a', 'notes/b'], empty: [] });
      return out;
    }));

  parityTest('deleteChunksForPages deletes every chunk of the named pages and no other',
    { methods: ['putPage', 'getPage', 'sealChunks', 'getChunks', 'deleteChunksForPages'] },
    async (engine, backend) => strict(backend, 'deleteChunksForPages', async () => {
      for (const slug of ['notes/a', 'notes/b', 'notes/c']) await engine.putPage(slug, note('x'));
      await installChunks(engine, 'notes/a', [chunk(0, 'one'), chunk(1, 'two')]);
      await installChunks(engine, 'notes/b', [chunk(0, 'three')]);
      await installChunks(engine, 'notes/c', [chunk(0, 'four')]);
      await engine.deleteChunksForPages([await pageId(engine, 'notes/a'), await pageId(engine, 'notes/c'), 999_999]);
      await engine.deleteChunksForPages([]);
      const out = Object.fromEntries(await Promise.all(['notes/a', 'notes/b', 'notes/c'].map(async slug => [slug, (await engine.getChunks(slug)).map(c => c.chunk_text)])));
      expect(out).toEqual({ 'notes/a': [], 'notes/b': ['three'], 'notes/c': [] });
      return out;
    }));
});

/** The leading text of each page statement the withdrawal sent through executeRaw before it used the members. */
const RAW = ["SELECT id,slug FROM pages\n        WHERE source_id=$1 AND slug=ANY($2::text[]) AND body_storage='segmented'",
  'UPDATE pages SET knowledge_revision=gen_random_uuid()', 'DELETE FROM content_chunks WHERE page_id=ANY(', 'SELECT id,slug,knowledge_revision FROM pages WHERE id=ANY('];
const MEMBERS = ['listSegmentedPages', 'invalidateWithdrawnPages', 'deleteChunksForPages', 'readWithdrawalDiscovery'] as const;
const CLAIM = 'Alice-example keeps bees in the yard';

for (const backend of BACKENDS) {
  test(`withdrawal ${backend}: the page block runs through the typed members${backend === 'rust' ? ', up to the named stop' : ''}`, async () => {
    const arm = arms().find(a => a.backend === backend)!;
    await resetArm(arm);
    const engine = arm.engine;
    await engine.putPage('notes/inline', note(`Intro\n\n${fence(CLAIM)}`));
    await installChunks(engine, 'notes/inline', [chunk(0, 'Intro'), chunk(1, 'a fence row')]);
    await engine.putPage('notes/bystander', note('Nothing here'));
    await installChunks(engine, 'notes/bystander', [chunk(0, 'kept')]);
    await segmented(engine, 'notes/seg', fence(CLAIM));
    // A subjectless fact withdraws its claim source-wide, so discovery finds both pages through their fences.
    const factId = await engine.transaction(async (tx) => {
      await tx.applyTransactionSettings(['gbrain.write_trust_tier', 'gbrain.write_trust_promotion', 'gbrain.write_origin'],
        ['operator_curated', 'operator_curated', JSON.stringify({ channel: 'operator_curated' })]);
      const { ids: [id] } = await tx.insertFacts([{ fact: CLAIM, entity_slug: null, source_markdown_slug: null, row_num: 1, kind: 'fact', visibility: 'world', source: 'fence',
        valid_from: new Date(Date.UTC(2026, 6, 1)) }] as never, { source_id: 'default' });
      return id!;
    });
    const slugs = ['notes/bystander', 'notes/inline', 'notes/seg'];
    const ids = Object.fromEntries(await Promise.all(slugs.map(async slug => [await pageId(engine, slug), slug])));
    const before = await revisions(engine, slugs);
    const sent: string[] = [];
    const calls: Array<[string, unknown[]]> = [];
    const real = engine.executeRaw;
    const raw = spyOn(engine, 'executeRaw').mockImplementation(function (this: BrainEngine, ...args: Parameters<BrainEngine['executeRaw']>) {
      // Sent by the withdrawal itself: its direct caller (the first frame with a file outside this test) is withdrawal.ts, not an engine module.
      const caller = (new Error().stack ?? '').split('\n').slice(1).find(line => line.includes('(/') && !line.includes(SELF) && !line.includes('/src/core/page-state/transactions.ts:'));
      if (caller?.includes('/src/core/facts/withdrawal.ts:') && RAW.some(head => String(args[0]).includes(head))) sent.push(String(args[0]).slice(0, 40));
      return real.apply(this, args);
    } as BrainEngine['executeRaw']);
    const spies = MEMBERS.map(name => {
      const own = (engine as unknown as Record<string, (...a: unknown[]) => unknown>)[name]!;
      return spyOn(engine as unknown as Record<string, (...a: unknown[]) => unknown>, name).mockImplementation(function (this: unknown, ...a: unknown[]) {
        // Only the withdrawal's own calls: its direct caller (the first frame with a file outside this test) is withdrawal.ts.
        const caller = (new Error().stack ?? '').split('\n').slice(1).find(line => line.includes('(/') && !line.includes(SELF));
        if (caller?.includes('/src/core/facts/withdrawal.ts:')) calls.push([name, a]);
        return own.apply(this, a);
      });
    });
    let outcome: unknown;
    try {
      outcome = await maintenanceTransaction(engine, tx => recordFactWithdrawal(tx, factId, 'default', false))
        .then(r => ({ withdrawn: r.withdrawn, pages: r.pages.map(p => ({ slug: p.slug, revision: p.revision })).sort((a, b) => a.slug < b.slug ? -1 : 1) }),
          (e: { code?: string; message?: string }) => ({ error: { code: e?.code ?? 'no code', message: e?.message ?? String(e) } }));
    } finally {
      raw.mockRestore();
      for (const spy of spies) spy.mockRestore();
      await disposePersistenceConsumer(engine).catch(() => {});
    }
    const after = await revisions(engine, slugs);
    const named = (v: unknown): unknown => typeof v === 'number' && ids[v] ? ids[v] : Array.isArray(v) ? v.map(named)
      : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, named(x)])) : v;
    const result = {
      outcome: (outcome as { pages?: Array<{ slug: string; revision: string }> }).pages
        ? { ...(outcome as object), pages: (outcome as { pages: Array<{ slug: string; revision: string }> }).pages.map(p => ({ slug: p.slug, current: p.revision === after[p.slug] })) }
        : outcome,
      changed: slugs.filter(slug => before[slug] !== after[slug]),
      chunks: Object.fromEntries(await Promise.all(['notes/inline', 'notes/bystander'].map(async slug => [slug, (await engine.getChunks(slug)).length]))),
      sent, calls: calls.map(([name, args]) => [name, named(args)]),
    };
    if (backend !== 'rust') {
      expect(result).toEqual({
        outcome: { withdrawn: true, pages: [{ slug: 'notes/inline', current: true }, { slug: 'notes/seg', current: true }] },
        // Only the inline page gets a new revision; the segmented page is committed at the revision read after its rewrite.
        changed: ['notes/inline'],
        chunks: { 'notes/inline': 0, 'notes/bystander': 1 },
        sent: [],
        calls: [
          ['listSegmentedPages', ['default', ['notes/inline', 'notes/seg']]],
          ['invalidateWithdrawnPages', ['default', ['notes/inline', 'notes/seg']]],
          ['deleteChunksForPages', [['notes/inline']]],
          ['readWithdrawalDiscovery', [{ kind: 'target_pages', sourceId: 'default', ids: ['notes/seg'] }]],
        ],
      });
      return;
    }
    expect(result).toEqual({
      outcome: { error: { code: 'engine_capability_missing', message: "This brain's engine does not support executeRaw yet (it needs the raw_sql capability), so nothing ran." } },
      changed: [], chunks: { 'notes/inline': 2, 'notes/bystander': 1 }, sent: [], calls: [['listSegmentedPages', ['default', ['notes/inline', 'notes/seg']]]],
    });
  }, 120_000);
}
