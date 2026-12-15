/**
 * C1 carry parity: the maintenance sweep's page reads (core/sweep.ts and link-reconciliation.ts lookupRefsForSlugs), on
 * every arm (PGLite always; Postgres with DATABASE_URL; Rust through test/engine-parity/harness.ts).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: after an import of a markdown brain, repeated sweeps until nothing is left extract the same links and
 *    timeline entries on every arm and skip no pass with an error reason. The four typed reads behind the sweep give
 *    the same rows on every arm: listFactsFencePages (the facts-fence pass's pages), listSweepStalePages (the links
 *    and timeline pass's pages, with the config kind of their source), listSweepDeferredPages (the deferred pages still
 *    stale) and listPageRefsForSlugs (the live pages of any source with a named slug, 200 slugs to a statement).
 *  - Regression: the four reads ran through `executeRaw`, which the Rust engine refuses, so `gbrain sweep --once` and the
 *    serve startup sweep on a Rust brain skipped both passes (`facts_fence_error`, `links_timeline_error`) and reported
 *    success: a page whose links were not extracted when it was written never gained them.
 *  - 3e: the facts-fence pass also asks readOnlyCheckout (persistence/mirror-read-only.ts) whether the source's checkout
 *    is never written. That read ran through `executeRaw` too, so a Rust sweep that found a fenced page skipped the pass
 *    (`facts_fence_error`) and indexed none of its claims. A sweep over a fenced page in a plain source and in a
 *    read-only mirror must index the same claims on every arm, and readOnlyCheckout must name the same sources. The
 *    fence reconcile then reads the page's trust tier (trust/taint.ts readTaintInputs), which also ran through
 *    `executeRaw`; it now goes through listPageTrustTiersByKey, the same statement.
 *  - Why existing coverage misses it: test/sweep.test.ts runs the SQL engines only, and no parity case ran the sweep.
 *  - Seam: none. Real engines, typed members, the real runMaintenanceSweep. The fixture brain
 *    test/fixtures/rust-cli-parity-brain goes in through importFromContent (the `gbrain import` path) with no inline
 *    link extraction, so the sweep owes every page.
 *
 * Strict: a typed `engine_capability_missing` from any member in a case is rethrown as a plain error (never an expected
 * refusal stop) and recorded, so the case fails; the completion check below
 * proves every selected arm reached all four members.
 */
import { afterAll, describe, expect } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { BrainEngine } from '../../src/core/engine.ts';
import { importFromContent } from '../../src/core/import-file.ts';
import { runMaintenanceSweep } from '../../src/core/sweep.ts';
import { lookupRefsForSlugs } from '../../src/core/link-reconciliation.ts';
import { readOnlyCheckout } from '../../src/core/persistence/mirror-read-only.ts';
import { dateFromIso, shortRunId } from '../../src/core/extract/receipt-writer.ts';
import { createSource, parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest, selected } = parityArms(testBackends());
const reached = new Set<string>();
const MEMBERS = ['listFactsFencePages', 'listSweepStalePages', 'listSweepDeferredPages', 'listPageRefsForSlugs'] as const;

/** The engine, with each call recorded as reached on success and a typed refusal kept (transactions included). */
function strict(engine: BrainEngine, backend: string, refusals: string[]): BrainEngine {
  const wrap = (target: BrainEngine): BrainEngine => new Proxy(target, {
    get(next, prop, receiver) {
      const value = Reflect.get(next, prop, receiver);
      if (typeof value !== 'function' || typeof prop !== 'string') return value;
      return (...args: unknown[]) => {
        if ((prop === 'transaction' || prop === 'transactionDirect') && typeof args[0] === 'function') {
          const run = args[0] as (tx: BrainEngine) => unknown;
          args = [(tx: BrainEngine) => run(wrap(tx)), ...args.slice(1)];
        }
        const result = (value as (...a: unknown[]) => unknown).apply(target, args);
        if (!(result instanceof Promise)) return result;
        return result.then(done => { reached.add(`${backend}:${prop}`); return done; }, (error: unknown) => {
          if ((error as { code?: unknown } | null)?.code !== 'engine_capability_missing') throw error;
          // A typed refusal becomes a plain failure here, so the harness cannot accept it as an expected stop: the
          // case fails even where a caller (the sweep) catches it and only the refusal list remembers it.
          refusals.push(`${prop}: ${(error as Error).message}`);
          throw new Error(`unexpected typed refusal from ${prop}: ${(error as Error).message}`);
        });
      };
    },
  });
  return wrap(engine);
}

afterAll(() => {
  for (const backend of selected()) for (const member of MEMBERS) expect(reached.has(`${backend}:${member}`), `${backend}:${member} not reached`).toBe(true);
});

const FIXTURE = resolve(import.meta.dir, '..', 'fixtures', 'rust-cli-parity-brain');
const SINCE = '2000-01-01T00:00:00Z';
const FACT_HEADER = '| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |\n'
  + '|---|-------|------|------------|------------|------------|------------|-------------|--------|---------|\n';
const FENCED = `# Fence Example\n\n<!--- gbrain:facts:begin -->\n${FACT_HEADER}`
  + '| 1 | Prefers email | preference | 1.0 | world | medium | 2026-01-01 |  | chat |  |\n'
  + '| 2 | Rides a bike | preference | 1.0 | private | medium | 2026-01-01 |  | chat |  |\n<!--- gbrain:facts:end -->\n';
const page = (body: string) => ({ type: 'note', title: 'Note', compiled_truth: body, timeline: '', frontmatter: {} });

function fixturePages(): Array<{ slug: string; content: string }> {
  const pages: Array<{ slug: string; content: string }> = [];
  for (const dir of readdirSync(FIXTURE).sort()) {
    for (const file of readdirSync(join(FIXTURE, dir)).sort()) {
      if (!file.endsWith('.md')) continue;
      pages.push({ slug: `${dir}/${file.slice(0, -3)}`, content: readFileSync(join(FIXTURE, dir, file), 'utf8') });
    }
  }
  return pages;
}

describe('C1 carry: the maintenance sweep reads', () => {
  // The links and timeline pass: no page holds a facts fence, so pass 1 reads its scan and stops. Every arm must
  // extract the same links and timeline entries and skip nothing with an error reason.
  parityTest(
    'sweep --once after import extracts every link and timeline entry, with no error skip and no refusal',
    { methods: ['listFactsFencePages', 'listSweepStalePages', 'listPageRefsForSlugs', 'getLinks', 'getTimeline'], timeout: 120_000 },
    async (raw, backend) => {
      const refusals: string[] = [];
      const engine = strict(raw, backend, refusals);
      const pages = fixturePages();
      for (const { slug, content } of pages) {
        await importFromContent(raw, slug, content, { noEmbed: true, filename: slug.split('/').pop() });
      }
      const skipped = new Map<string, number>();
      let links = 0, timeline = 0, sweeps = 0;
      for (; sweeps < 10; sweeps++) {
        const report = await runMaintenanceSweep(engine, { budgetMs: 60_000, batchLimit: 8 });
        for (const s of report.skipped) skipped.set(s.reason, (skipped.get(s.reason) ?? 0) + s.count);
        links += report.linksExtracted; timeline += report.timelineExtracted;
        if (report.linksExtracted === 0 && report.timelineExtracted === 0) break;
      }
      expect(refusals).toEqual([]);
      expect([...skipped.keys()].filter(reason => reason.endsWith('_error')).sort()).toEqual([]);
      const stored: Record<string, { links: string[]; timeline: string[] }> = {};
      for (const { slug } of pages) {
        const outbound = (await raw.getLinks(slug)).map(l => `${l.to_slug}|${l.link_type}`).sort();
        const entries = (await raw.getTimeline(slug)).map(t => `${String(t.date).slice(0, 10)}|${t.summary}`).sort();
        if (outbound.length > 0 || entries.length > 0) stored[slug] = { links: outbound, timeline: entries };
      }
      const linkTotal = Object.values(stored).reduce((n, s) => n + s.links.length, 0);
      const timelineTotal = Object.values(stored).reduce((n, s) => n + s.timeline.length, 0);
      expect(links).toBeGreaterThan(0);
      expect(linkTotal).toBeGreaterThan(0);
      expect(timelineTotal).toBeGreaterThan(0);
      return { links, timeline, linkTotal, timelineTotal, sweeps, stored };
    },
  );

  parityTest(
    'listFactsFencePages reads the newest fenced pages of the source within the scan cap and the limit',
    { methods: ['putPage', 'listFactsFencePages'] },
    async (raw, backend) => {
      const refusals: string[] = [];
      const engine = strict(raw, backend, refusals);
      await createSource(raw, backend, 'other');
      const fence = 'Body.\n\n<!--- gbrain:facts:begin -->\n| # | claim |\n|---|---|\n<!--- gbrain:facts:end -->\n';
      await raw.putPage('notes/fenced-old', page(fence));
      await raw.putPage('notes/plain', page('No fence here.'));
      await raw.putPage('notes/fenced-new', page(fence));
      await raw.putPage('notes/fenced-other', page(fence), { sourceId: 'other' });
      const all = await engine.listFactsFencePages({ sourceId: 'default', since: SINCE, scanCap: 100, limit: 8 });
      const limited = await engine.listFactsFencePages({ sourceId: 'default', since: SINCE, scanCap: 100, limit: 1 });
      const capped = await engine.listFactsFencePages({ sourceId: 'default', since: SINCE, scanCap: 1, limit: 8 });
      const future = await engine.listFactsFencePages({ sourceId: 'default', since: '2999-01-01T00:00:00Z', scanCap: 100, limit: 8 });
      expect(refusals).toEqual([]);
      expect(all).toEqual(['notes/fenced-new', 'notes/fenced-old']);
      expect(limited).toEqual(['notes/fenced-new']);
      expect(capped).toEqual(['notes/fenced-new']);
      expect(future).toEqual([]);
      return { all, limited, capped, future };
    },
  );

  parityTest(
    'listSweepStalePages reads the link-stale pages newest first, less the excluded slugs, with the kind of their source',
    { methods: ['putPage', 'listSweepStalePages'] },
    async (raw, backend) => {
      const refusals: string[] = [];
      const engine = strict(raw, backend, refusals);
      await createSource(raw, backend, 'works', { kind: 'published-works' });
      await createSource(raw, backend, 'numbered', { kind: 7 });
      await createSource(raw, backend, 'plain', { federated: true });
      await createSource(raw, backend, 'listed', { kind: [1, 'two', null] });
      await createSource(raw, backend, 'shaped', { kind: { bb: 1, a: [true, 2.5] } });
      const kinds: Record<string, unknown> = {};
      for (const id of ['works', 'numbered', 'plain', 'listed', 'shaped']) {
        await raw.putPage('notes/a', page('a body'), { sourceId: id });
        const rows = await engine.listSweepStalePages({ sourceId: id, since: SINCE, limit: 8, exclude: [] });
        expect(rows.map(r => r.slug)).toEqual(['notes/a']);
        kinds[id] = rows[0]!.source_kind;
      }
      await raw.putPage('notes/one', page('one'));
      await raw.putPage('notes/two', page('two'));
      await raw.putPage('notes/three', page('three'));
      const rows = await engine.listSweepStalePages({ sourceId: 'default', since: SINCE, limit: 8, exclude: [] });
      const excluded = await engine.listSweepStalePages({ sourceId: 'default', since: SINCE, limit: 8, exclude: ['notes/three'] });
      const limited = await engine.listSweepStalePages({ sourceId: 'default', since: SINCE, limit: 1, exclude: [] });
      const shape = rows.map(r => ({ slug: r.slug, body_storage: r.body_storage, body_bytes: r.body_bytes, source_kind: r.source_kind,
        stamps: /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/.test(r.updated_at_iso) && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/.test(r.read_at) }));
      expect(refusals).toEqual([]);
      // `config->>'kind'` prints a non-string kind as jsonb text: ", " and ": " separators, keys by length then bytes.
      expect(kinds).toEqual({ works: 'published-works', numbered: '7', plain: null, listed: '[1, "two", null]', shaped: '{"a": [true, 2.5], "bb": 1}' });
      expect(rows.map(r => r.slug)).toEqual(['notes/three', 'notes/two', 'notes/one']);
      expect(excluded.map(r => r.slug)).toEqual(['notes/two', 'notes/one']);
      expect(limited.map(r => r.slug)).toEqual(['notes/three']);
      return { kinds, shape, excluded: excluded.map(r => r.slug), limited: limited.map(r => r.slug) };
    },
  );

  parityTest(
    'listSweepDeferredPages reads the named pages still link-stale, and nothing for no slugs',
    { methods: ['putPage', 'listSweepDeferredPages'] },
    async (raw, backend) => {
      const refusals: string[] = [];
      const engine = strict(raw, backend, refusals);
      await raw.putPage('notes/a', page('a body'));
      await raw.putPage('notes/b', page('b body'));
      const named = (await engine.listSweepDeferredPages({ sourceId: 'default', since: SINCE, slugs: ['notes/a', 'notes/missing'] }))
        .map(r => ({ slug: r.slug, stamp: /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/.test(r.updated_at_iso) }));
      const none = await engine.listSweepDeferredPages({ sourceId: 'default', since: SINCE, slugs: [] });
      const otherSource = await engine.listSweepDeferredPages({ sourceId: 'absent', since: SINCE, slugs: ['notes/a'] });
      expect(refusals).toEqual([]);
      expect(named).toEqual([{ slug: 'notes/a', stamp: true }]);
      expect(none).toEqual([]);
      expect(otherSource).toEqual([]);
      return { named, none, otherSource };
    },
  );

  // 3e: the facts-fence pass asks readOnlyCheckout whether the source's checkout is never written. That read ran through
  // `executeRaw`, which the Rust engine refuses, so every Rust sweep that found a fenced page skipped the pass
  // (`facts_fence_error`) and indexed none of its claims.
  parityTest(
    'sweep --once indexes the claims of a fenced page, in a plain source and a read-only mirror, with no error skip',
    // The run's receipt page (extract-facts.ts writeReceipt -> resealSafeChunks) goes through the four re-seal members
    // (c1-carry-reseal.test.ts); writeReceipt catches and logs a failure, so the receipts are compared here.
    { methods: ['putPage', 'listFactsFencePages', 'readSourceCloneRow', 'listPageTrustTiersByKey', 'listFactsForPage', 'listPages',
      'readPageIndexingState', 'readChunkKeepState', 'clearUnkeptChunkVectors', 'setProjectionChunkerVersion'], timeout: 60_000 },
    async (raw, backend) => {
      const refusals: string[] = [];
      const engine = strict(raw, backend, refusals);
      await createSource(raw, backend, 'mirror', { mirror_read_only: true });
      const out: Record<string, unknown> = {};
      for (const sourceId of ['default', 'mirror']) {
        await raw.putPage('people/fence-example', { type: 'person', title: 'Fence Example', compiled_truth: FENCED, timeline: '', frontmatter: {} }, { sourceId });
        const report = await runMaintenanceSweep(engine, { sourceId, budgetMs: 60_000, batchLimit: 8 });
        const facts = (await raw.listFactsForPage(sourceId, 'people/fence-example'))
          .map(f => ({ row: Number(f.row_num), fact: f.fact, visibility: f.visibility })).sort((a, b) => a.row - b.row);
        // The run's receipt page, byte for byte apart from its run id and time (the date sits in its slug).
        const receipts = (await raw.listPages({ sourceId, limit: 100 })).filter(p => p.slug.startsWith('extracts/')).map(p => {
          const run = String(p.frontmatter.run_id);
          const stamp = (text: string) => text.split(run).join('RUN').split(String(p.frontmatter.extracted_at)).join('TS');
          return { slug: stamp(p.slug).replace(`/${dateFromIso(String(p.frontmatter.extracted_at))}/`, '/DAY/').replace(`/${shortRunId(run)}/`, '/RUN8/'), type: p.type, title: p.title,
            frontmatter: stamp(JSON.stringify(p.frontmatter)), body: stamp(p.compiled_truth) };
        });
        out[sourceId] = { reconciled: report.factsReconciled, skipped: report.skipped.map(s => s.reason).sort(), facts, receipts };
      }
      // The fence outcome first, so a refused pass shows as claims not indexed; then the refusal list.
      expect(out).toEqual(Object.fromEntries(['default', 'mirror'].map(id => [id, { reconciled: 2, skipped: [],
        facts: [{ row: 1, fact: 'Prefers email', visibility: 'world' }, { row: 2, fact: 'Rides a bike', visibility: 'private' }],
        receipts: [expect.objectContaining({ slug: `extracts/DAY/facts.fence/${id}/RUN8/round-single`, type: 'extract_receipt', title: `facts.fence — single — ${id}` })] }])));
      if (refusals.length > 0) throw new Error(`typed refusals: ${refusals.join(' | ')}`);
      return out;
    },
  );

  // readOnlyCheckout's flag test as master's code reads it (`String(config.mirror_read_only) === 'true'`), and a clone
  // gbrain owns on an unmanaged brain, on every arm.
  parityTest(
    'readOnlyCheckout names a read-only mirror by its flag, an owned clone, and nothing for a plain or unknown source',
    { methods: ['readSourceCloneRow'] },
    async (raw, backend) => {
      const refusals: string[] = [];
      const engine = strict(raw, backend, refusals);
      await createSource(raw, backend, 'flag-true', { mirror_read_only: true });
      await createSource(raw, backend, 'flag-string', { mirror_read_only: 'true' });
      await createSource(raw, backend, 'flag-array', { mirror_read_only: ['true'] });
      await createSource(raw, backend, 'flag-false', { mirror_read_only: false });
      await createSource(raw, backend, 'plain', { federated: true });
      await createSource(raw, backend, 'owned', { managed_clone: true }, '/var/tmp/gbrain-parity-owned-clone');
      const out: Record<string, unknown> = {};
      for (const id of ['flag-true', 'flag-string', 'flag-array', 'flag-false', 'plain', 'owned', 'unknown']) out[id] = await readOnlyCheckout(engine, id);
      expect(refusals).toEqual([]);
      expect(out).toEqual({ 'flag-true': 'mirror_read_only', 'flag-string': 'mirror_read_only', 'flag-array': 'mirror_read_only',
        'flag-false': null, plain: null, owned: 'url_clone', unknown: null });
      return out;
    },
  );

  // The links pass's page refs read every source and skip a soft-deleted page, 200 slugs to a statement: a slug named in
  // two chunks reads its pages once per chunk, as the chunked statement does. The caller builds sets and maps from
  // unique slugs, so the order is no contract.
  parityTest(
    'listPageRefsForSlugs reads the live pages of every source for the named slugs, per 200-slug chunk, and nothing for none',
    { methods: ['putPage', 'softDeletePage', 'getPage', 'listPageRefsForSlugs'] },
    async (raw, backend) => {
      const refusals: string[] = [];
      const engine = strict(raw, backend, refusals);
      await createSource(raw, backend, 'other');
      const put = (slug: string, sourceId: string, type: string) => raw.putPage(slug,
        { type, title: slug, compiled_truth: `${slug} body`, timeline: '', frontmatter: {} }, { sourceId });
      await put('people/a-example', 'default', 'person');
      await put('people/a-example', 'other', 'person');
      await put('companies/widget-co', 'default', 'company');
      await put('notes/late', 'default', 'note');
      await put('notes/gone', 'default', 'note');
      await raw.softDeletePage('notes/gone');
      // The revision is a fresh id on each arm: compare it to the page's own, not across arms.
      const refs = async (slugs: string[]) => {
        const out: string[] = [];
        for (const r of await engine.listPageRefsForSlugs(slugs)) {
          const got = await raw.getPage(r.slug, { sourceId: r.source_id });
          out.push(`${r.source_id}|${r.slug}|${r.type}|${r.knowledge_revision === got?.knowledge_revision}`);
        }
        return out.sort();
      };
      const filler = Array.from({ length: 220 }, (_, i) => `missing/x-${i}`);
      // Unique slugs past slug 200: `notes/late` sits in the second chunk.
      const unique = await refs(['people/a-example', 'companies/widget-co', 'notes/gone', ...filler.slice(0, 197), 'notes/late', ...filler.slice(197)]);
      // `people/a-example` named on each side of slug 200 reads its two pages in each chunk.
      const twice = await refs(['people/a-example', ...filler.slice(0, 199), 'people/a-example']);
      const empty = await engine.listPageRefsForSlugs([]);
      const lookup = await lookupRefsForSlugs(engine, ['people/a-example', 'notes/late', 'notes/gone']);
      expect(refusals).toEqual([]);
      expect(unique).toEqual(['default|companies/widget-co|company|true', 'default|notes/late|note|true',
        'default|people/a-example|person|true', 'other|people/a-example|person|true']);
      expect(twice).toEqual(['default|people/a-example|person|true', 'default|people/a-example|person|true',
        'other|people/a-example|person|true', 'other|people/a-example|person|true']);
      expect(empty).toEqual([]);
      const sources = Object.fromEntries([...lookup.slugToSources].map(([slug, ids]) => [slug, [...ids].sort()]));
      expect(sources).toEqual({ 'people/a-example': ['default', 'other'], 'notes/late': ['default'] });
      return { unique, twice, empty, all: [...lookup.allSlugs].sort(), sources };
    },
  );
});
