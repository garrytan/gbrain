/**
 * Contract: A2's entity-card referrer hydration retains populated rows, privacy, source scope and caps across arms;
 * the held-page reader retains only current-incarnation holds for the exact requested page ids.
 * Regression: empty/constant results, pre-filter caps or cross-source leakage must fail these exact expectations.
 * Why new: handler-level timeline cases do not declare these newly exposed member contracts.
 * Seam: real engines and existing typed fixture writers; no mocked engine or raw SQL on Rust.
 */
import { expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { createSource, parityArms, type ParityBackend } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
const { parityTest } = parityArms(testBackends());
const SOURCE = 'a2-records';
const OTHER = 'a2-other';
async function seed(engine: BrainEngine, backend: ParityBackend) {
  await createSource(engine, backend, SOURCE);
  await createSource(engine, backend, OTHER);
  const ids = new Map<number, string>();
  for (const [sourceId, slug, type, date, privatePage] of [
    [SOURCE, 'people/target', 'person', '2020-01-01', false],
    [SOURCE, 'notes/older', 'note', '2020-01-02', false],
    [SOURCE, 'notes/newer', 'note', '2020-01-03', false],
    [SOURCE, 'notes/private', 'note', '2020-01-04', true],
    [SOURCE, 'notes/deleted', 'note', '2020-01-05', false],
    [OTHER, 'notes/foreign', 'note', '2020-01-06', false],
  ] as const) {
    const page = await engine.putPage(slug, { type, title: slug, compiled_truth: 'fixture ' + slug,
      effective_date: new Date(date + 'T00:00:00.000Z'), effective_date_source: 'date',
      frontmatter: privatePage ? { visibility: 'private' } : {} }, { sourceId });
    ids.set(page.id, sourceId + ':' + slug);
  }
  for (const [sourceId, slug] of [[SOURCE, 'notes/older'], [SOURCE, 'notes/newer'], [SOURCE, 'notes/private'],
    [SOURCE, 'notes/deleted'], [OTHER, 'notes/foreign']] as const) {
    await engine.addLink(slug, 'people/target', 'referrer fixture', 'related', 'manual', undefined, undefined,
      { fromSourceId: sourceId, toSourceId: SOURCE });
  }
  await engine.softDeletePage('notes/deleted', { sourceId: SOURCE });
  return ids;
}
parityTest('A2 referrer group, target totals and record hydration enforce privacy and source filters before caps', {
  methods: ['readReferrerGroupRows', 'readReferrerTargetCounts', 'readReferrerRecordCandidates', 'readReferrerRecordPages'],
}, async (engine, backend) => {
  const ids = await seed(engine, backend);
  const target = { sources: [SOURCE], slugs: ['people/target'] };
  const countTarget = { ...target, indexes: [7] };
  const scope = { referrerSources: [SOURCE], storedTypes: [] as string[], canonicalTypes: [] as string[], excludePrivate: true };
  const groups = await engine.readReferrerGroupRows(target, { ...scope, perGroup: 1 });
  expect(groups.map(r => ({ slug: r.slug, source: r.source_id, total: r.gtotal }))).toEqual([
    { slug: 'notes/newer', source: SOURCE, total: 2 },
  ]);
  const local = await engine.readReferrerGroupRows(target, { ...scope, excludePrivate: false, perGroup: 10 });
  expect(local.map(r => r.slug)).toEqual(['notes/private', 'notes/newer', 'notes/older']);
  const foreign = await engine.readReferrerGroupRows(target, { ...scope, referrerSources: [OTHER], perGroup: 10 });
  expect(foreign.map(r => r.slug)).toEqual(['notes/foreign']);
  const countScope = { ...scope, recordTypes: ['note'] };
  const counts = (await engine.readReferrerTargetCounts(countTarget, countScope))
    .sort((a, b) => String(a.canonical_type).localeCompare(String(b.canonical_type)));
  expect(counts).toEqual([{ i: 7, canonical_type: 'note', n: 2 }, { i: 7, canonical_type: null, n: 2 }]
    .sort((a, b) => String(a.canonical_type).localeCompare(String(b.canonical_type))));
  const candidates = await engine.readReferrerRecordCandidates(countTarget, { ...countScope, perTarget: 1 });
  expect(candidates.map(r => [r.i, r.source_id, r.slug, r.canonical_type])).toEqual([[7, SOURCE, 'notes/newer', 'note']]);
  const pages = await engine.readReferrerRecordPages([...candidates.map(r => r.id), Math.max(...ids.keys()) + 10000]);
  expect(pages.map(r => ({ title: r.title, date_source: r.date_source }))).toEqual([{ title: 'notes/newer', date_source: 'date' }]);
  expect(await engine.readReferrerRecordPages([])).toEqual([]);
  expect(await engine.readReferrerGroupRows({ sources: [OTHER], slugs: ['people/target'] }, { ...scope, perGroup: 10 })).toEqual([]);
  return { groups: groups.map(({ id, d, ...r }) => r), local: local.map(r => r.slug), foreign: foreign.map(r => r.slug),
    counts, candidates: candidates.map(({ id, d, ...r }) => r), pages: pages.map(r => ({ ref: ids.get(r.id), title: r.title, date_source: r.date_source })) };
});
parityTest('A2 held-page rows keep exact ids and source incarnations, including deleted requested pages', {
  methods: ['readHeldPageRows'],
}, async (engine, backend) => {
  await createSource(engine, backend, SOURCE); await createSource(engine, backend, OTHER);
  const first = await engine.putPage('notes/same', { type: 'note', title: 'First', compiled_truth: 'first' }, { sourceId: SOURCE });
  const second = await engine.putPage('notes/same', { type: 'note', title: 'Second', compiled_truth: 'second' }, { sourceId: OTHER });
  const incarnation = String((await engine.readSourceIncarnation(SOURCE))!.incarnation);
  const otherIncarnation = String((await engine.readSourceIncarnation(OTHER))!.incarnation);
  const record = { source_id: SOURCE, incarnation, page_id: first.id, path: 'notes/a.md', slug: 'notes/same', code: 'invalid_frontmatter' };
  await engine.writeGitHoldRow(SOURCE, incarnation, 'notes/a.md', record);
  await engine.writeGitHoldRow(SOURCE, incarnation, 'notes/stale.md', { ...record, incarnation: 'not-current', path: 'notes/stale.md' });
  await engine.writeGitHoldRow(OTHER, otherIncarnation, 'notes/b.md', { ...record, source_id: OTHER, incarnation: otherIncarnation,
    page_id: second.id, path: 'notes/b.md' });
  await engine.softDeletePage('notes/same', { sourceId: SOURCE });
  const rows = await engine.readHeldPageRows<typeof record>([String(first.id), String(Math.max(first.id, second.id) + 10000)]);
  expect(rows).toHaveLength(1); expect(rows[0].record).toEqual(record);
  expect(rows[0].revision).toBeString(); expect(await engine.readHeldPageRows([])).toEqual([]);
  const other = await engine.readHeldPageRows<{ source_id: string; page_id: number }>([String(second.id)]);
  expect(other).toHaveLength(1); expect(other[0].record.source_id).toBe(OTHER); expect(other[0].record.page_id).toBe(second.id);
  return { rows: rows.map(r => ({ source: r.record.source_id, path: r.record.path, slug: r.record.slug,
    revisionPresent: typeof r.revision === 'string' && r.revision.length > 0 })), other: other.map(r => r.record.source_id) };
});
parityTest('A2 entity inbound readers retain ordinary edges and exclude private, deleted and foreign referrers', {
  methods: ['countInboundLinks', 'readEntityInboundEdges'],
}, async (engine, backend) => {
  await seed(engine, backend);
  const opts = { excludePrivate: true, originSameSource: true };
  const count = await engine.countInboundLinks('people/target', SOURCE, opts);
  const edges = await engine.readEntityInboundEdges('people/target', SOURCE, opts);
  expect(count).toBe(2); expect(edges.map(r => r.from_slug)).toEqual(['notes/older', 'notes/newer']);
  expect(await engine.countInboundLinks('people/target', SOURCE, { ...opts, excludePrivate: false })).toBe(3);
  expect(await engine.countInboundLinks('people/target', OTHER, opts)).toBe(0);
  expect(await engine.readEntityInboundEdges('people/missing', SOURCE, opts)).toEqual([]);
  expect(edges.every(r => r.context === 'referrer fixture' && r.link_type === 'related')).toBe(true);
  return { count, edges };
});
parityTest('A2 entity-card world fact count filters source, subject, expiration and visibility without truncation', {
  methods: ['countWorldFacts'],
}, async (engine, backend) => {
  await createSource(engine, backend, SOURCE); await createSource(engine, backend, OTHER);
  for (const sourceId of [SOURCE, OTHER]) await engine.putPage('people/target', {
    type: 'person', title: 'Target', compiled_truth: 'Public target', frontmatter: { visibility: 'world' },
  }, { sourceId });
  for (const [sourceId, entity, fact, visibility] of [
    [SOURCE, 'people/target', 'Public fact', 'world'], [SOURCE, 'people/target', 'Private fact', 'private'],
    [SOURCE, 'people/target', 'Expired fact', 'world'], [SOURCE, 'people/other', 'Other subject', 'world'],
    [OTHER, 'people/target', 'Foreign source fact', 'world'],
  ] as const) {
    const row = await engine.insertFact({ fact, entity_slug: entity, source: 'mcp:remember', visibility }, { source_id: sourceId });
    expect(row.status).toBe('inserted');
    if (fact === 'Expired fact') await engine.expireFact(row.id);
  }
  const opts = { sourceId: SOURCE, entitySlugs: ['people/target'], worldOnly: true, excludePrivate: false };
  const world = await engine.countWorldFacts(opts);
  const local = await engine.countWorldFacts({ ...opts, worldOnly: false });
  expect(world).toBe(1); expect(local).toBe(2);
  const missing = await engine.countWorldFacts({ ...opts, entitySlugs: ['people/missing'] });
  const foreign = await engine.countWorldFacts({ ...opts, sourceId: OTHER });
  expect(missing).toBe(0); expect(foreign).toBe(1);
  return { world, local, missing, foreign };
});
