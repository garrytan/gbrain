/**
 * A2 remaining reader contracts: populated direct members on all three arms.
 * Boundaries: source isolation, private/deleted/missing pages, chunk page binding,
 * manifest generation/staging and conversation slot policy. Typed writers only.
 * IDs are checked by relation then normalized; write clocks by shape then removed.
 * Guest marks deliberately omitted: publication only has a raw-SQL guest writer.
 */
import { describe, expect } from 'bun:test';
import type { BrainEngine, NewFact } from '../../src/core/engine.ts';
import { valueHash } from '../../src/core/chronicle/ontology.ts';
import type { RelationshipStateRow } from '../../src/core/link-relationships.ts';
import { basisEmbedding, createSource, parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { chunk, installChunks } from './chunk-fixtures.ts';
import { chunk as segmentChunk, flipInput, manifestRow, pageMeta, segmentText, stagingInput } from '../helpers/page-body-fixtures.ts';

const { parityTest } = parityArms(testBackends());
const A = 'notes/a', B = 'notes/b', SECRET = 'notes/private', GONE = 'notes/gone';
const sort = <T extends { slug: string }>(rows: T[]) => rows.sort((a, b) => a.slug.localeCompare(b.slug));
async function put(engine: BrainEngine, slug: string, extra: { sourceId?: string; frontmatter?: Record<string, unknown>; source_path?: string | null; type?: string } = {}) {
  return engine.putPage(slug, { type: extra.type ?? 'note', title: slug, compiled_truth: `Body ${slug}`, timeline: '',
    frontmatter: extra.frontmatter ?? {}, source_path: extra.source_path,
    effective_date: new Date('2026-01-02T00:00:00Z'), effective_date_source: 'date' },
  { sourceId: extra.sourceId ?? 'default' });
}

async function pages(engine: BrainEngine) {
  await put(engine, A);
  await put(engine, B, { source_path: 'notes/b.md', type: 'person' });
  await put(engine, SECRET, { frontmatter: { visibility: 'private' } });
  await put(engine, GONE);
  await engine.softDeletePage(GONE);
}

describe('engine parity: A2 remaining reader contracts', () => {
  parityTest('countPageChunks and readWindowChunk bind chunks to the requested page',
    { methods: ['countPageChunks', 'readWindowChunk'] }, async (engine, backend) => {
      await createSource(engine, backend, 'other');
      const a = await put(engine, A);
      const b = await put(engine, B);
      const other = await put(engine, A, { sourceId: 'other' });
      await installChunks(engine, A, [chunk(0, 'alpha', { embedding: basisEmbedding(0) }), chunk(1, 'beta')]);
      await installChunks(engine, A, [chunk(0, 'other text')], { sourceId: 'other' });
      const chunks = await engine.getChunks(A);
      expect(chunks).toHaveLength(2);
      const counts = await engine.countPageChunks(a.id);
      expect(counts).toEqual({ total: 2, embedded: 1 });
      expect(await engine.countPageChunks(b.id)).toEqual({ total: 0, embedded: 0 });
      expect(await engine.countPageChunks(other.id)).toEqual({ total: 1, embedded: 0 });
      expect(await engine.countPageChunks(-1)).toEqual({ total: 0, embedded: 0 });
      const rows = await Promise.all(chunks.map(c => engine.readWindowChunk(c.id, a.id)));
      expect(rows).toEqual(['alpha', 'beta'].map(chunk_text => ({ chunk_text, chunk_source: 'compiled_truth',
        occurrence_id: null, projected_byte_start: null, projected_byte_end: null })));
      expect(await engine.readWindowChunk(chunks[0]!.id, b.id)).toBeNull();
      expect(await engine.readWindowChunk(chunks[0]!.id, other.id)).toBeNull();
      expect(await engine.readWindowChunk(-1, a.id)).toBeNull();
      return { counts, rows };
    });

  parityTest('readBodyManifestOutline reads published selected occurrences at the requested generation',
    { methods: ['readBodyManifestOutline', 'countPageChunks', 'readWindowChunk'] }, async engine => {
      const slug = 'notes/segmented';
      const { id: pageId } = await engine.createSegmentedPageShell(slug, pageMeta(), { sourceId: 'default' });
      const texts = [segmentText('# One\nfirst\n'), segmentText('## Two\nsecond\n')];
      const occurrences = await engine.allocateBodyOccurrenceIds(3);
      const staging = stagingInput({ slug, pageId, mode: 'create' });
      await engine.openBodyStaging(staging);
      await engine.stageSegmentTexts('default', texts, { stagingId: staging.id });
      await engine.stageManifestRows(texts.map((text, seq) => ({ ...manifestRow({ pageId, occurrenceId: occurrences[seq]!,
        genFrom: 1, seq, text, byteStart: seq === 0 ? 0 : texts[0]!.body.byteLength, stagingId: staging.id }),
        factsSlots: [{ slot: seq, value: `v${seq}` }], outline: [{ level: seq + 1, text: `Heading ${seq}`, byte: 0 }] })));
      await engine.stageSegmentChunks(pageId, 1, texts.map((text, i) => ({ ...segmentChunk(occurrences[i]!, 0, new TextDecoder().decode(text.body)), projected_byte_start: 0, projected_byte_end: text.body.byteLength })));
      expect(await engine.countPageChunks(pageId)).toEqual({ total: 0, embedded: 0 });
      expect(await engine.readBodyManifestOutline(pageId, occurrences, 1)).toEqual([]);
      await engine.flipBodyGeneration(flipInput(pageId, 0, staging.id, texts));
      await engine.setBodyStagingState(staging.id, 'committed');
      await engine.sealSegmentedPage(pageId);
      const chunks = await engine.getChunks(slug);
      expect(chunks).toHaveLength(2);
      const window = await engine.readWindowChunk(chunks[0]!.id, pageId);
      expect(window?.chunk_text).toBe('# One\nfirst\n');
      expect(Number(window?.occurrence_id)).toBe(occurrences[0]!);
      expect(Number(window?.projected_byte_start)).toBe(0);
      expect(Number(window?.projected_byte_end)).toBe(texts[0]!.body.byteLength);
      expect(await engine.countPageChunks(pageId)).toEqual({ total: 2, embedded: 0 });
      const pending = stagingInput({ slug, pageId, mode: 'replace', baseGeneration: 1 });
      await engine.openBodyStaging(pending);
      await engine.stageManifestRows([{ ...manifestRow({ pageId, occurrenceId: occurrences[2]!, genFrom: 2, seq: 2,
        text: texts[0]!, byteStart: 0, stagingId: pending.id }), outline: [{ text: 'DRAFT MUST STAY HIDDEN' }] }]);
      await engine.stageSegmentChunks(pageId, 2, [segmentChunk(occurrences[2]!, 0, 'DRAFT CHUNK')]);
      expect(await engine.countPageChunks(pageId)).toEqual({ total: 2, embedded: 0 });
      const normalize = (rows: Awaited<ReturnType<BrainEngine['readBodyManifestOutline']>>) => rows.map(r => ({
        ...r, occurrence_id: occurrences.indexOf(Number(r.occurrence_id)),
      })).sort((a, b) => a.occurrence_id - b.occurrence_id);
      const rows = normalize(await engine.readBodyManifestOutline(pageId, occurrences, 1));
      expect(rows).toEqual(texts.map((_, seq) => ({ occurrence_id: seq, facts_slots: [{ slot: seq, value: `v${seq}` }],
        outline: [{ level: seq + 1, text: `Heading ${seq}`, byte: 0 }] })));
      expect(normalize(await engine.readBodyManifestOutline(pageId, [occurrences[1]!], 1))).toEqual([rows[1]!]);
      expect(await engine.readBodyManifestOutline(pageId, occurrences, 0)).toEqual([]);
      expect(await engine.readBodyManifestOutline(-1, occurrences, 1)).toEqual([]);
      expect(await engine.readBodyManifestOutline(pageId, [], 1)).toEqual([]);
      expect(normalize(await engine.readBodyManifestOutline(pageId, occurrences, 2))).toEqual(rows);
      return rows;
    });

  parityTest('readFenceHoldFiles reports live file state without inventing a privacy filter',
    { methods: ['readFenceHoldFiles'] }, async (engine, backend) => {
      await createSource(engine, backend, 'other');
      await pages(engine);
      await put(engine, A, { sourceId: 'other', source_path: 'other/a.md' });
      await put(engine, 'notes/blank', { source_path: '  ' });
      const slugs = [A, B, SECRET, GONE, 'notes/blank', 'missing'];
      const rows = sort(await engine.readFenceHoldFiles(['default'], slugs));
      expect(rows).toEqual(sort([
        { source_id: 'default', slug: A, database_only: true },
        { source_id: 'default', slug: B, database_only: false },
        { source_id: 'default', slug: SECRET, database_only: true },
        { source_id: 'default', slug: 'notes/blank', database_only: true },
      ]));
      const other = await engine.readFenceHoldFiles(['other'], slugs);
      expect(other).toEqual([{ source_id: 'other', slug: A, database_only: false }]);
      expect(await engine.readFenceHoldFiles([], slugs)).toEqual([]);
      expect(await engine.readFenceHoldFiles(['default'], [])).toEqual([]);
      return { rows, other };
    });

  parityTest('readLivePageTypes applies source live-row and floor-privacy boundaries',
    { methods: ['readLivePageTypes'] }, async (engine, backend) => {
      await createSource(engine, backend, 'other');
      await pages(engine);
      await put(engine, A, { sourceId: 'other', type: 'company' });
      const slugs = [A, A, B, SECRET, GONE, 'missing'];
      const rows = sort(await engine.readLivePageTypes('default', slugs, 'none'));
      const visible = sort(await engine.readLivePageTypes('default', slugs, 'floor'));
      expect(rows).toEqual(sort([{ slug: A, type: 'note' }, { slug: B, type: 'person' }, { slug: SECRET, type: 'note' }]));
      expect(visible).toEqual(sort([{ slug: A, type: 'note' }, { slug: B, type: 'person' }]));
      expect(await engine.readLivePageTypes('other', slugs, 'none')).toEqual([{ slug: A, type: 'company' }]);
      expect(await engine.readLivePageTypes('missing', slugs, 'none')).toEqual([]);
      expect(await engine.readLivePageTypes('default', [], 'floor')).toEqual([]);
      return { rows, visible };
    });

  parityTest('readRetirementHop interprets redirect fields and preserves source and privacy boundaries',
    { methods: ['readRetirementHop'] }, async (engine, backend) => {
      await createSource(engine, backend, 'other');
      await pages(engine);
      await put(engine, A, { frontmatter: { superseded_by: '  notes/target  ', merged_into: 'ignored' } });
      await put(engine, B, { frontmatter: { superseded_by: '  ', merged_into: ' notes/merged ' } });
      await put(engine, 'notes/status', { frontmatter: { status: 'retired' } });
      await put(engine, 'notes/alias', { frontmatter: { status: 'redirected' } });
      await put(engine, A, { sourceId: 'other', type: 'company' });
      const rows = await Promise.all([A, B, 'notes/status', 'notes/alias', SECRET].map(s => engine.readRetirementHop('default', s, 'none')));
      expect(rows).toEqual([
        { slug: A, type: 'note', retired: true, target: 'notes/target' },
        { slug: B, type: 'note', retired: true, target: 'notes/merged' },
        { slug: 'notes/status', type: 'note', retired: false, target: null },
        { slug: 'notes/alias', type: 'note', retired: true, target: null },
        { slug: SECRET, type: 'note', retired: false, target: null },
      ]);
      expect(await engine.readRetirementHop('default', SECRET, 'floor')).toBeNull();
      expect(await engine.readRetirementHop('default', GONE, 'none')).toBeNull();
      expect(await engine.readRetirementHop('default', 'missing', 'none')).toBeNull();
      expect(await engine.readRetirementHop('other', A, 'none')).toEqual({ slug: A, type: 'company', retired: false, target: null });
      return rows;
    });

  parityTest('readTextMentionPages returns live scoped metadata including intentionally unfiltered private rows',
    { methods: ['readTextMentionPages'] }, async (engine, backend) => {
      await createSource(engine, backend, 'other');
      await pages(engine);
      await put(engine, A, { sourceId: 'other', type: 'company' });
      const slugs = [A, A, B, SECRET, GONE, 'missing'];
      const normalize = (rows: Awaited<ReturnType<BrainEngine['readTextMentionPages']>>) => rows.map(row => {
        expect(new Date(row.date!).toISOString()).toBe('2026-01-02T00:00:00.000Z');
        return { ...row, date: new Date(row.date!).toISOString() };
      }).sort((a, b) => `${a.source_id}/${a.slug}`.localeCompare(`${b.source_id}/${b.slug}`));
      const rows = normalize(await engine.readTextMentionPages(['default'], slugs));
      expect(rows.map(r => r.slug)).toEqual([A, B, SECRET]);
      expect(rows[2]!.frontmatter).toEqual({ visibility: 'private' });
      const other = normalize(await engine.readTextMentionPages(['other'], slugs));
      expect(other).toEqual([{ slug: A, source_id: 'other', title: A, type: 'company', frontmatter: {}, date: '2026-01-02T00:00:00.000Z' }]);
      expect(await engine.readTextMentionPages([], slugs)).toEqual([]);
      expect(await engine.readTextMentionPages(['default'], [])).toEqual([]);
      return { rows, other };
    });

  parityTest('listRelationshipNoteRows reads only state relations and live scoped targets under privacy',
    { methods: ['listRelationshipNoteRows', 'writeLinkRelationshipState'] }, async (engine, backend) => {
      await createSource(engine, backend, 'other');
      const from = await put(engine, A);
      const targets = await Promise.all([B, SECRET, GONE, 'notes/event'].map(s => put(engine, s,
        { frontmatter: s === SECRET ? { visibility: 'private' } : {} })));
      const upserts: RelationshipStateRow[] = [];
      for (const target of targets) {
        const link_type = target.slug === 'notes/event' ? 'founded' : 'works_at';
        await engine.addLink(A, target.slug, 'contract', link_type);
        for (const scope of ['all', 'world'] as const) upserts.push({ from_page_id: from.id, to_page_id: target.id,
          link_type, scope, source_id: 'default', semantics: target.slug === 'notes/event' ? 'event' : 'state',
          valid_ranges: '{[2026-01-01,)}', status_now: 'live', first_start: '2026-01-01', last_start: '2026-01-01',
          last_end: null, undated_present: 0, undated_past: 0, disputed: false, recorded_at: '2026-01-01T00:00:00Z',
          retired_at: null, evidence_hash: 'a'.repeat(64) });
      }
      expect(await engine.writeLinkRelationshipState({ upserts, removals: [], changed: upserts.length })).toBe(8);
      await engine.softDeletePage(GONE);
      const subjects = [{ slug: A, source_id: 'default' }];
      const rows = (await engine.listRelationshipNoteRows(subjects, { excludePrivate: false })).sort((a, b) => a.to_slug.localeCompare(b.to_slug));
      const visible = await engine.listRelationshipNoteRows(subjects, { excludePrivate: true });
      expect(rows.map(r => r.to_slug)).toEqual([B, SECRET]);
      expect(rows.every(r => r.temporal_semantics === 'state')).toBe(true);
      expect(visible.map(r => r.to_slug)).toEqual([B]);
      expect(await engine.listRelationshipNoteRows([{ slug: A, source_id: 'other' }], { excludePrivate: false })).toEqual([]);
      expect(await engine.listRelationshipNoteRows([], { excludePrivate: false })).toEqual([]);
      const normalize = (list: typeof rows) => list.map(r => ({ ...r,
        temporal_recorded_at: new Date(r.temporal_recorded_at as string).toISOString(),
        temporal_retired_at: r.temporal_retired_at == null ? null : new Date(r.temporal_retired_at as string).toISOString(),
      }));
      for (const row of [...rows, ...visible]) expect(new Date(row.temporal_recorded_at as string).toISOString()).toBe('2026-01-01T00:00:00.000Z');
      return { rows: normalize(rows), visible: normalize(visible) };
    });

  parityTest('listSlotRows respects conversation slots scoped dimensions and fact visibility',
    { methods: ['listSlotRows'] }, async (engine, backend) => {
      await createSource(engine, backend, 'other');
      await pages(engine);
      const mk = (fact: string, dimension: string, extra: Partial<NewFact> = {}) => ({ fact, dimension, value: fact,
        entity_slug: A, visibility: 'world' as const, source: 'cli:extract-conversation-facts:v2',
        valid_from: new Date('2026-01-02T00:00:00Z'), ...extra });
      const facts = [mk('lead base', 'lead'), mk('lead scoped', 'lead:project'), mk('secret', 'lead', { visibility: 'private' }),
        mk('not conversation', 'lead', { source: 'fence' }), mk('expired', 'lead', { expired_at: new Date('2026-01-03T00:00:00Z') }),
        mk('different dimension', 'vendor'), mk('private provenance', 'lead'),
        mk('vendor scoped', 'vendor:cloud'), mk('private scoped', 'lead:secret', { visibility: 'private' }),
        mk('scoped private provenance', 'lead:hidden')];
      const seeded = await engine.insertFacts(facts.map((r, i) => ({ ...r, row_num: i + 1,
        source_markdown_slug: r.fact.includes('private provenance') ? SECRET : A })), { source_id: 'default' });
      expect(seeded.inserted).toBe(facts.length);
      await engine.insertFacts(['lead', 'lead:other', 'vendor:cloud'].map((dimension, i) =>
        ({ ...mk(`other source ${dimension}`, dimension), row_num: i + 1, source_markdown_slug: A })), { source_id: 'other' });
      const scope = { sourceId: 'default', worldOnly: true, excludePrivate: true };
      const slots = [{ source_id: 'default', entity_slug: A, dimension: 'lead' }];
      const shape = (rows: Awaited<ReturnType<BrainEngine['listSlotRows']>>) => rows.map(r => {
        expect(Number(r.id)).toBeGreaterThan(0);
        expect(r.created_at).not.toBeNull();
        if (r.created_at == null) throw new Error('populated slot row has no creation timestamp');
        expect(new Date(r.created_at).getTime()).not.toBeNaN();
        expect(new Date(r.valid_from!).toISOString()).toBe('2026-01-02T00:00:00.000Z');
        expect(r.value_hash).toBe(valueHash(r.fact));
        return { fact: r.fact, dimension: r.dimension, source_id: r.source_id, entity_slug: r.entity_slug, visibility: r.visibility };
      });
      const exact = shape(await engine.listSlotRows(scope, slots));
      const scoped = shape(await engine.listSlotRows(scope, [{ ...slots[0]!, dimension: 'lead:project' }]));
      expect(exact.map(r => r.fact)).toEqual(['lead base']);
      expect(scoped.map(r => r.fact)).toEqual(['lead scoped']);
      const local = shape(await engine.listSlotRows({ ...scope, worldOnly: false, excludePrivate: false }, slots));
      expect(local.map(r => r.fact)).toEqual(['lead base', 'secret', 'private provenance']);
      expect(await engine.listSlotRows(scope, [{ ...slots[0]!, source_id: 'other' }])).toEqual([]);
      expect(await engine.listSlotRows(scope, [])).toEqual([]);
      const expanded = shape(await engine.listSlotRows(scope, slots, { includeScoped: true }));
      expect(expanded.map(r => r.fact)).toEqual(['lead base', 'lead scoped']);
      expect(shape(await engine.listSlotRows(scope, slots, { includeScoped: false }))).toEqual(exact);
      expect(shape(await engine.listSlotRows(scope, [{ ...slots[0]!, dimension: 'vendor' }], { includeScoped: true }))
        .map(r => r.fact)).toEqual(['different dimension', 'vendor scoped']);
      expect(shape(await engine.listSlotRows(scope, [{ ...slots[0]!, dimension: 'lead:project' }], { includeScoped: true }))).toEqual(scoped);
      const localExpanded = shape(await engine.listSlotRows({ ...scope, worldOnly: false, excludePrivate: false }, slots, { includeScoped: true }));
      expect(localExpanded.map(r => r.fact)).toEqual(['lead base', 'lead scoped', 'secret', 'private provenance', 'private scoped', 'scoped private provenance']);
      expect(await engine.listSlotRows(scope, [{ ...slots[0]!, source_id: 'other' }], { includeScoped: true })).toEqual([]);
      expect(await engine.listSlotRows(scope, [{ ...slots[0]!, dimension: 'manager' }], { includeScoped: true })).toEqual([]);
      expect(await engine.listSlotRows(scope, [], { includeScoped: true })).toEqual([]);
      return { exact, scoped, local, expanded, localExpanded };
    });
});

// Bounded B1/B2 regression: preserve the original red assertion.
parityTest('listSlotRows includeScoped must include a persisted lead subdimension', { methods: ['listSlotRows'] }, async engine => {
  await engine.putPage('notes/slot', { type: 'note', title: 'Slot', compiled_truth: 'slot body' });
  const seeded = await engine.insertFacts(['lead', 'lead:ops'].map((dimension, i) => ({
    fact: dimension, dimension, value: dimension, entity_slug: 'notes/slot', visibility: 'world' as const,
    source: 'cli:extract-conversation-facts:v2', valid_from: new Date('2026-01-02T00:00:00Z'),
    row_num: i + 1, source_markdown_slug: 'notes/slot',
  })), { source_id: 'default' });
  expect(seeded.inserted).toBe(2);
  const scope = { sourceId: 'default', worldOnly: true, excludePrivate: true };
  const slot = { source_id: 'default', entity_slug: 'notes/slot', dimension: 'lead' };
  const stored = await engine.listSlotRows(scope, [{ ...slot, dimension: 'lead:ops' }]);
  expect(stored.map(r => r.fact)).toEqual(['lead:ops']);
  const expanded = await engine.listSlotRows(scope, [slot], { includeScoped: true });
  expect(expanded.map(r => r.fact)).toEqual(['lead', 'lead:ops']);
  return expanded.map(r => r.fact);
});
