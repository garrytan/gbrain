/** Populated temporal member contracts. Real stores; no-op writers and typed stops must fail. */
import { expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { buildRelationshipStateWrite, type RelationshipKey } from '../../src/core/link-relationships.ts';
import { createSource, parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());
const page = (title: string) => ({ type: 'note' as const, title, compiled_truth: `${title} body`, timeline: '' });
// A success contract must not become a green generic capability stop in the parity harness.
async function served<T>(body: () => Promise<T>): Promise<T> {
  try { return await body(); } catch (cause) { throw new Error('temporal member success contract failed', { cause }); }
}
async function seed(engine: BrainEngine) {
  const from = await engine.putPage('from', page('From'));
  const to = await engine.putPage('to', page('To'));
  const spare = await engine.putPage('spare', page('Spare'));
  return { from, to, spare };
}
const rel = { from: 'from', to: 'to', linkType: 'works_at', sourceId: 'default' };
const dates = [{ kind: 'start' as const, occurred_on: '2020-01-02' }, { kind: 'end' as const, occurred_on: '2022-03-04' }];
const keySort = (rows: RelationshipKey[]) => rows.map(k => k.link_type).sort();

parityTest('T1 manual transitions dedup and remove only the named type/source/producer',
  { methods: ['writeManualLinkTransitions', 'removeManualLinkTransitions', 'linkRelationshipKeysForOrigin'] },
  async (engine, backend) => served(async () => {
    const { from, to } = await seed(engine);
    await createSource(engine, backend, 'other');
    await engine.putPage('from', page('Other from'), { sourceId: 'other' });
    await engine.putPage('to', page('Other to'), { sourceId: 'other' });
    const first = await engine.writeManualLinkTransitions(rel, dates);
    expect(first).toEqual({ inserted: 2, key: { from_page_id: from.id, to_page_id: to.id, link_type: 'works_at' } });
    expect((await engine.writeManualLinkTransitions(rel, dates)).inserted).toBe(0);
    expect((await engine.writeManualLinkTransitions({ ...rel, linkType: 'member_of' }, dates.slice(0, 1))).inserted).toBe(1);
    expect((await engine.writeManualLinkTransitions({ ...rel, sourceId: 'other' }, dates)).inserted).toBe(2);
    expect(await engine.writeManualLinkTransitions({ ...rel, to: 'missing' }, dates)).toEqual({ inserted: 0, key: null });
    // A derived row of the same relationship must survive the manual-only removal.
    await engine.applyLinkTemporalRows({ pageId: from.id, sourceId: 'default', tenseRows: [], explicitTargets: [],
      transitions: [{ from_slug: 'from', to_slug: 'to', link_type: 'works_at', kind: 'start', occurred_on: '2019-01-01',
        producer: 'timeline', date_precision: 'day', line_hash: 'derived-t1' },
        { from_slug: 'from', to_slug: 'to', link_type: 'works_at', kind: 'end', occurred_on: '2023-01-01',
          producer: 'manual', date_precision: 'day', line_hash: 'fenced-t1' }] });
    // Database-only manual rows have no origin_id; only the derived works_at row belongs to this origin.
    expect(keySort(await engine.linkRelationshipKeysForOrigin(from.id))).toEqual(['works_at']);
    expect(await engine.removeManualLinkTransitions({ ...rel, sourceId: 'missing', databaseOnly: true })).toEqual([]);
    const removed = await engine.removeManualLinkTransitions({ ...rel, databaseOnly: true });
    expect(removed).toHaveLength(2);
    expect(removed.every(k => k.from_page_id === from.id && k.to_page_id === to.id && k.link_type === 'works_at')).toBe(true);
    const evidence = await engine.readLinkRelationshipEvidence([first.key!]);
    expect(evidence.transitions.map(t => [t.producer, t.kind, String(t.occurred_on).slice(0, 10)]).sort()).toEqual(
      [['manual', 'end', '2023-01-01'], ['timeline', 'start', '2019-01-01']]);
    expect((await engine.writeManualLinkTransitions({ ...rel, sourceId: 'other' }, dates)).inserted).toBe(0);
    expect(await engine.removeManualLinkTransitions({ ...rel, databaseOnly: true })).toEqual([]);
    expect((await engine.removeManualLinkTransitions({ ...rel, linkType: undefined })).map(k => k.link_type).sort()).toEqual(['member_of', 'works_at']);
    expect((await engine.readLinkRelationshipEvidence([first.key!])).transitions.map(t => t.producer)).toEqual(['timeline']);
    return { keys: keySort(await engine.linkRelationshipKeysForOrigin(from.id)), remaining: evidence.transitions.map(t => t.producer) };
  }));

parityTest('T2 temporal application replaces derived evidence, sets tense and filters nonlive explicit targets',
  { methods: ['applyLinkTemporalRows', 'linkRelationshipKeysForOrigin'] },
  async (engine, backend) => served(async () => {
    const { from, to } = await seed(engine);
    await createSource(engine, backend, 'other');
    await engine.putPage('foreign', page('Foreign'), { sourceId: 'other' });
    await engine.putPage('gone', page('Gone'));
    await engine.softDeletePage('gone');
    await engine.addLink('from', 'to', '', 'works_at', 'manual');
    await engine.writeManualLinkTransitions(rel, dates.slice(0, 1));
    const input = { pageId: from.id, sourceId: 'default',
      tenseRows: [{ from_slug: 'from', to_slug: 'to', link_type: 'works_at', link_source: 'manual',
        from_source_id: 'default', to_source_id: 'default', tense: 'past' as const }],
      explicitTargets: ['to', 'missing', 'gone', 'foreign'],
      transitions: ['to', 'missing', 'gone', 'foreign'].map(to_slug => ({ from_slug: 'from', to_slug,
        link_type: 'works_at', kind: 'end' as const, occurred_on: '2024-02-03', date_precision: 'day', producer: 'explicit', line_hash: to_slug })) };
    const applied = await engine.applyLinkTemporalRows(input);
    const key = { from_page_id: from.id, to_page_id: to.id, link_type: 'works_at' };
    expect(applied.inserted).toEqual([key]);
    expect(applied.liveTargets).toEqual(['to']);
    expect(applied.keysAfter).toEqual([key]);
    expect(await engine.linkRelationshipKeysForOrigin(from.id)).toEqual([key]);
    const before = await engine.readLinkRelationshipEvidence([key]);
    expect(before.assertions.map(a => a.tense)).toEqual(['past']);
    expect(before.transitions.map(t => t.producer).sort()).toEqual(['explicit', 'manual']);
    const replaced = await engine.applyLinkTemporalRows({ ...input, transitions: [{ ...input.transitions[0]!, occurred_on: '2025-03-04' }] });
    expect(replaced.inserted).toEqual([key]);
    const after = await engine.readLinkRelationshipEvidence([key]);
    const transitions = after.transitions.map(t => [t.producer, t.kind, String(t.occurred_on).slice(0, 10)]).sort();
    expect(transitions).toEqual([['explicit', 'end', '2025-03-04'], ['manual', 'start', '2020-01-02']]);
    return { transitions, tense: after.assertions.map(a => a.tense), live: replaced.liveTargets };
  }));

parityTest('T3 state writer persists both scopes, preserves earliest recording and removes only exact scope',
  { methods: ['writeLinkRelationshipState'] }, async engine => served(async () => {
    const { from, to, spare } = await seed(engine);
    const key = { from_page_id: from.id, to_page_id: to.id, link_type: 'works_at' };
    const unrelated = { ...key, to_page_id: spare.id };
    await engine.writeManualLinkTransitions(rel, dates);
    await engine.writeManualLinkTransitions({ ...rel, to: 'spare' }, dates.slice(0, 1));
    const evidence = await engine.readLinkRelationshipEvidence([key, unrelated]);
    expect(evidence.transitions).toHaveLength(3);
    // Fix only fixture evidence times, retaining actual endpoints/kinds/dates/producer.
    const fixed = { ...evidence, existing: [], transitions: evidence.transitions.map(t => ({ ...t, created_at: '2020-01-01T00:00:00Z' })) };
    const write = buildRelationshipStateWrite([key, unrelated], fixed, new Date('2026-01-01T00:00:00Z'));
    expect(write.upserts).toHaveLength(4);
    expect(await engine.writeLinkRelationshipState(write)).toBe(4);
    const read = await engine.readLinkRelationshipEvidence([key, unrelated]);
    expect(read.existing).toHaveLength(4);
    for (const row of read.existing) {
      const expected = write.upserts.find(w => w.from_page_id === row.from_page_id && w.to_page_id === row.to_page_id && w.scope === row.scope)!;
      expect(row.evidence_hash).toBe(expected.evidence_hash);
      expect(new Date(String(row.recorded_at)).toISOString()).toBe('2020-01-01T00:00:00.000Z');
    }
    await engine.writeLinkRelationshipState({ upserts: write.upserts.map(w => ({ ...w, recorded_at: '2024-01-01T00:00:00Z', evidence_hash: 'replacement' })), removals: [], changed: 4 });
    expect((await engine.readLinkRelationshipEvidence([key])).existing.every(r => new Date(String(r.recorded_at)).getUTCFullYear() === 2020)).toBe(true);
    expect(await engine.writeLinkRelationshipState({ upserts: [], removals: [{ ...key, scope: 'world' }], changed: 0 })).toBe(1);
    const after = await engine.readLinkRelationshipEvidence([key, unrelated]);
    expect(after.existing.filter(r => r.to_page_id === to.id).map(r => r.scope)).toEqual(['all']);
    expect(after.existing.filter(r => r.to_page_id === spare.id).map(r => r.scope).sort()).toEqual(['all', 'world']);
    return after.existing.map(r => [r.to_page_id === to.id ? 'to' : 'spare', r.scope, r.evidence_hash]).sort();
  }));
