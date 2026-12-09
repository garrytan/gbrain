/**
 * A2 entity-reader contracts: populated source/private/deleted/name-variant fixtures,
 * real typed members on every parity arm. No production, native or fixture-hook changes.
 * Regression: candidates leak another source, retain deleted rows, ignore privacy,
 * lose request ordering/duplicates, or change ranking, caps and bounded card fields.
 * Existing entity-card timeline coverage does not call these seven members directly.
 * Seam: unchanged createSource harness; every page, link and chunk uses typed writes.
 */
import { describe, expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { EntityCardRow, NameVariantCandidateQuery } from '../../src/core/engine-sql/entity-reads.ts';
import { createSource, parityArms, type ParityBackend } from './harness.ts';
import { chunk, installChunks } from './chunk-fixtures.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());
const A = 'people/alice-a';
const B = 'people/alice-b';
const PRIVATE = 'people/alice-private';
const GONE = 'people/alice-gone';
const ONE = 'people/one-hit';
const NOTE = 'notes/variant';
const ALL = [A, B, PRIVATE, ONE, NOTE];
const VISIBLE = [A, B, ONE, NOTE];
const LONG_BODY = 'a'.repeat(65_536) + 'MUST NOT BE IN CARD';
const QUERY: NameVariantCandidateQuery = {
  types: ['person'], slugPatterns: ['notes/variant'], probes: ['%ALICE%', '%example%'], limit: 20,
};

async function put(engine: BrainEngine, slug: string, title: string, extra: {
  sourceId?: string; type?: string; frontmatter?: Record<string, unknown>; body?: string;
} = {}) {
  return engine.putPage(slug, {
    type: extra.type ?? 'person', title, compiled_truth: extra.body ?? `${title} body`, timeline: '',
    frontmatter: extra.frontmatter ?? {},
  }, { sourceId: extra.sourceId ?? 'default' });
}

async function seed(engine: BrainEngine, backend: ParityBackend) {
  await createSource(engine, backend, 'other');
  await put(engine, A, 'Alice Example', { body: LONG_BODY, frontmatter: { role: 'founder' } });
  await put(engine, B, 'Alice Example');
  await put(engine, PRIVATE, 'Alice Example Secret', { frontmatter: { visibility: 'private' } });
  await put(engine, ONE, 'Example');
  await put(engine, NOTE, 'Alice Memo', { type: 'note' });
  await put(engine, 'notes/wrong-type', 'Alice Example', { type: 'note' });
  await put(engine, GONE, 'Alice Example');
  await engine.softDeletePage(GONE, { sourceId: 'default' });
  await put(engine, A, 'Other Alice Example', { sourceId: 'other' });
  await put(engine, 'people/other-only', 'Alice Example', { sourceId: 'other' });
}

// Card timestamps are write-clock values, not cross-engine stable values. Validate
// their shape first; normalize only that clock after checking all other fields.
function card(row: EntityCardRow) {
  expect(row.updated_at).not.toBeNull();
  expect(Number.isNaN(new Date(row.updated_at!).getTime())).toBe(false);
  expect(row.last_retrieved_at).toBeNull();
  return { ...row, updated_at: 'valid-write-time' };
}

function checkVariantRows(rows: Array<{ slug: string; title: string | null; type: string | null;
  frontmatter: Record<string, unknown> | null; probe_hits: number }>, slugs: string[]) {
  expect(rows.map(r => r.slug)).toEqual(slugs);
  expect(rows.map(r => r.probe_hits)).toEqual(slugs.map(s => s === ONE || s === NOTE ? 1 : 2));
  expect(rows.find(r => r.slug === A)?.frontmatter).toEqual({ role: 'founder' });
}

describe('engine parity: A2 entity-reader contracts', () => {
  parityTest('readEntityCardRows combines name selectors and scoped hydration under privacy',
    { methods: ['readEntityCardRows'] }, async (engine, backend) => {
      await seed(engine, backend);
      const match = { titleLc: 'alice example', slugs: [PRIVATE, GONE], slugLike: 'notes/variant' };
      const all = (await engine.readEntityCardRows('default', match)).map(card).sort((a, b) => a.slug.localeCompare(b.slug));
      const visible = (await engine.readEntityCardRows('default', match, { excludePrivate: true })).map(card)
        .sort((a, b) => a.slug.localeCompare(b.slug));
      const hydrated = (await engine.readEntityCardRows('other', { slugs: [A, B, GONE] })).map(card);
      expect(all.map(r => r.slug)).toEqual([NOTE, A, B, PRIVATE, 'notes/wrong-type'].sort((a, b) => a.localeCompare(b)));
      expect(visible.map(r => r.slug)).toEqual([NOTE, A, B, 'notes/wrong-type'].sort((a, b) => a.localeCompare(b)));
      expect(all.every(r => r.source_id === 'default')).toBe(true);
      const alice = all.find(r => r.slug === A)!;
      expect(alice).toEqual({ slug: A, source_id: 'default', title: 'Alice Example', type: 'person',
        frontmatter: { role: 'founder' }, compiled_truth: 'a'.repeat(65_536),
        updated_at: 'valid-write-time', last_retrieved_at: null });
      expect(hydrated.map(r => [r.slug, r.title, r.source_id])).toEqual([[A, 'Other Alice Example', 'other']]);
      return { all, visible, hydrated };
    });

  parityTest('listNameVariantCandidates orders probe hits then title length then slug and clamps limits',
    { methods: ['listNameVariantCandidates'] }, async (engine, backend) => {
      await seed(engine, backend);
      const rows = await engine.listNameVariantCandidates('default', QUERY);
      const capped = await engine.listNameVariantCandidates('default', { ...QUERY, limit: 2.9 });
      const negative = await engine.listNameVariantCandidates('default', { ...QUERY, limit: -1 });
      const other = await engine.listNameVariantCandidates('other', QUERY);
      checkVariantRows(rows, ALL);
      expect(capped).toEqual(rows.slice(0, 2));
      expect(negative).toEqual([]);
      expect(other.map(r => r.slug)).toEqual(['people/other-only', A]);
      return { rows, capped, negative, other };
    });

  parityTest('listVisibleNameVariantCandidates applies private filtering before its cap',
    { methods: ['listVisibleNameVariantCandidates'] }, async (engine, backend) => {
      await seed(engine, backend);
      const all = await engine.listVisibleNameVariantCandidates('default', QUERY);
      const visible = await engine.listVisibleNameVariantCandidates('default', QUERY, { excludePrivate: true });
      const capped = await engine.listVisibleNameVariantCandidates('default', { ...QUERY, limit: 3 }, { excludePrivate: true });
      checkVariantRows(all, ALL);
      checkVariantRows(visible, VISIBLE);
      expect(capped).toEqual(visible.slice(0, 3));
      return { all, visible, capped };
    });

  parityTest('readVisibleVariantPages preserves input order and repeated slugs while skipping hidden and missing pages',
    { methods: ['readVisibleVariantPages'] }, async (engine, backend) => {
      await seed(engine, backend);
      const wanted = [B, PRIVATE, 'people/missing', GONE, A, B];
      const all = await engine.readVisibleVariantPages('default', wanted);
      const visible = await engine.readVisibleVariantPages('default', wanted, { excludePrivate: true });
      const other = await engine.readVisibleVariantPages('other', wanted, { excludePrivate: true });
      expect(all.map(r => r.slug)).toEqual([B, PRIVATE, A, B]);
      expect(visible.map(r => r.slug)).toEqual([B, A, B]);
      expect(other.map(r => [r.slug, r.title])).toEqual([[A, 'Other Alice Example']]);
      expect(visible[1]).toEqual({ slug: A, title: 'Alice Example', type: 'person', frontmatter: { role: 'founder' } });
      return { all, visible, other };
    });

  parityTest('listNameVariantCardCandidates returns ranked bounded card fields with visible filtering',
    { methods: ['listNameVariantCardCandidates'] }, async (engine, backend) => {
      await seed(engine, backend);
      const all = (await engine.listNameVariantCardCandidates('default', QUERY)).map(r => ({ ...card(r), probe_hits: r.probe_hits }));
      const visible = (await engine.listNameVariantCardCandidates('default', QUERY, { excludePrivate: true }))
        .map(r => ({ ...card(r), probe_hits: r.probe_hits }));
      const capped = (await engine.listNameVariantCardCandidates('default', { ...QUERY, limit: 3 }, { excludePrivate: true }))
        .map(r => ({ ...card(r), probe_hits: r.probe_hits }));
      checkVariantRows(all, ALL);
      checkVariantRows(visible, VISIBLE);
      expect(capped).toEqual(visible.slice(0, 3));
      expect(all.every(r => r.source_id === 'default')).toBe(true);
      expect(all[0]!.compiled_truth).toBe('a'.repeat(65_536));
      expect(all[1]!.compiled_truth).toBe('Alice Example body');
      return { all, visible, capped };
    });

  parityTest('readPrefixCandidates ranks links and chunks, excludes retired and deleted pages and honors both caps',
    { methods: ['readPrefixCandidates'] }, async (engine, backend) => {
      await createSource(engine, backend, 'other');
      const slugs = Array.from({ length: 12 }, (_, i) => `prefix/p${String(i).padStart(2, '0')}`);
      for (const slug of slugs) await put(engine, slug, slug);
      await put(engine, 'prefix/retired', 'Retired', { frontmatter: { superseded_by: slugs[0] } });
      await put(engine, 'prefix/deleted', 'Deleted');
      await engine.softDeletePage('prefix/deleted', { sourceId: 'default' });
      await put(engine, slugs[9]!, 'Other', { sourceId: 'other' });
      await put(engine, 'notes/origin', 'Origin', { type: 'note' });
      await engine.addLink('notes/origin', slugs[9]!, '', 'cites', 'manual');
      await engine.addLink('notes/origin', slugs[9]!, '', 'related', 'manual');
      await engine.addLink(slugs[9]!, 'notes/origin', '', 'cites', 'manual');
      await engine.addLink(slugs[0]!, 'notes/origin', '', 'amends', 'manual');
      await installChunks(engine, slugs[8]!, [chunk(0, 'indexed text')]);
      const multiple = await engine.readPrefixCandidates('default', { patterns: ['prefix/%', 'no-match/%'] });
      const single = await engine.readPrefixCandidates('default', { pattern: 'prefix/%' });
      const other = await engine.readPrefixCandidates('other', { patterns: ['prefix/%'] });
      const expected = [slugs[9]!, slugs[8]!, ...slugs.filter(s => s !== slugs[9] && s !== slugs[8])];
      expect(multiple).toEqual(expected.slice(0, 10).map((slug, i) => ({ slug, connection_count: i === 0 ? 3 : i === 1 ? 1 : 0 })));
      expect(single).toEqual(multiple.slice(0, 5));
      expect(other).toEqual([{ slug: slugs[9]!, connection_count: 0 }]);
      return { multiple, single, other };
    });

  parityTest('readTrigramCandidates serves same-name near and scored fuzzy arms with source retirement and privacy boundaries',
    { methods: ['readTrigramCandidates'] }, async (engine, backend) => {
      await createSource(engine, backend, 'other');
      const slugs = Array.from({ length: 7 }, (_, i) => `people/trigram-${i}`);
      for (const slug of slugs) await put(engine, slug, 'Alice Example');
      await put(engine, 'people/trigram-private', 'Alice Example', { frontmatter: { visibility: 'private' } });
      await put(engine, 'people/trigram-retired', 'Alice Example', { frontmatter: { canonical: false } });
      await put(engine, 'people/trigram-deleted', 'Alice Example');
      await engine.softDeletePage('people/trigram-deleted', { sourceId: 'default' });
      await put(engine, slugs[0]!, 'Other Person', { sourceId: 'other' });
      const q = { titleLc: 'alice example', slugFragment: 'trigram' };
      const same = await engine.readTrigramCandidates('default', { ...q, arm: 'same_name', privacy: 'caller' });
      const near = await engine.readTrigramCandidates('default', { ...q, arm: 'near', privacy: 'floor' });
      const all = await engine.readTrigramCandidates('default', { ...q, arm: 'near', privacy: 'none' });
      const fuzzy = await engine.readTrigramCandidates('default', { ...q, arm: 'fuzzy' });
      const other = await engine.readTrigramCandidates('other', { ...q, arm: 'near', privacy: 'none' });
      expect(same.map(r => r.slug)).toEqual(slugs.slice(0, 5));
      expect(near.map(r => r.slug)).toEqual(slugs);
      expect(all.map(r => r.slug)).toEqual([...slugs, 'people/trigram-private']);
      expect(fuzzy).toEqual(slugs.slice(0, 5).map(slug => ({ slug, title: 'Alice Example', type: 'person', score: 1 })));
      expect(other.map(r => r.slug)).toEqual([slugs[0]!]);
      return { same, near, all, fuzzy, other };
    });
});
