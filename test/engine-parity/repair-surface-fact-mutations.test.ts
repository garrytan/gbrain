/** Guarded mutation witnesses for the part 7.4 strict surface audit. */
import { describe, expect } from 'bun:test';
import { testBackends } from '../helpers/test-backends.ts';
import { parityArms } from './harness.ts';

const { parityTest } = parityArms(testBackends());
const PAGE = 'notes/repair-mutation';
const ENTITY = 'people/alice-example';
const note = { type: 'note' as const, title: 'Repair example', compiled_truth: 'Body.', timeline: '' };

describe('engine parity: repair fact surface mutations', () => {
  parityTest('duplicate supersession and struck linking change only approved matching rows', {
    methods: ['listLiveDuplicateRows', 'supersedeDuplicateFacts', 'linkStruckDuplicateFacts', 'expireFactWithNote'],
  }, async engine => {
    const kept = await engine.insertFact({ fact: 'A repeated example.', source: 'chat', entity_slug: ENTITY, visibility: 'world' }, { source_id: 'default' });
    const copy = await engine.insertFact({ fact: 'A repeated example.', source: 'chat', entity_slug: ENTITY, visibility: 'world' }, { source_id: 'default' });
    const struck = await engine.insertFact({ fact: 'A struck example.', source: 'chat', entity_slug: ENTITY, visibility: 'world' }, { source_id: 'default' });
    const [fingerprint] = await engine.computeFactFingerprints(['A repeated example.']);
    const ids = [kept.id, copy.id, struck.id];
    expect((await engine.listLiveDuplicateRows('default', ids, 'world', fingerprint!)).map(row => row.id).sort((a, b) => a - b)).toEqual([kept.id, copy.id]);
    expect(await engine.supersedeDuplicateFacts('another-source', [copy.id], kept.id, 'world', fingerprint!)).toEqual([]);
    expect(await engine.supersedeDuplicateFacts('default', [copy.id], kept.id, 'private', fingerprint!)).toEqual([]);
    expect(await engine.supersedeDuplicateFacts('default', [copy.id], kept.id, 'world', fingerprint!)).toEqual([copy.id]);
    expect(await engine.expireFactWithNote('another-source', struck.id, 'struck-note')).toBe(false);
    expect(await engine.expireFactWithNote('default', struck.id, 'struck-note')).toBe(true);
    expect(await engine.expireFactWithNote('default', struck.id, 'second-note')).toBe(false);
    expect(await engine.linkStruckDuplicateFacts('default', [struck.id, kept.id], kept.id)).toEqual([struck.id]);
    const rows = await engine.readFactSnapshots('default', [copy.id, struck.id], false);
    expect(rows.every(row => Number(row.value.superseded_by) === kept.id)).toBe(true);
    expect(rows.find(row => Number(row.id) === struck.id)!.value.context).toContain('struck-note');
    return { superseded: 2, keptActive: (await engine.readFactForForget(kept.id))!.expired_at === null };
  });

  parityTest('reattribution and date moves preserve source and preview guards', {
    methods: ['reattributeSessionFacts', 'listSettledSessionFacts', 'moveFactClaimDates', 'readEntityRehomeState'],
  }, async engine => {
    await engine.putPage(ENTITY, { ...note, type: 'person' });
    const inserted = await engine.insertFact({ fact: 'An attribution example.', source: 'hook:writeback', entity_slug: ENTITY,
      attributed_to: 'user', context: 'before', valid_from: new Date('2026-01-02T12:00:00Z') }, { source_id: 'default' });
    const id = inserted.id;
    const state = await engine.readEntityRehomeState('default', ENTITY, 'people/missing-example');
    expect(state).toMatchObject({ from_live: true, to_live: false });
    expect(state!.ids!.map(Number)).toEqual([id]);
    expect(await engine.reattributeSessionFacts('another-source', [{ id, note: 'attribution-note' }], ' | ')).toEqual([]);
    expect((await engine.reattributeSessionFacts('default', [{ id, note: 'attribution-note' }], ' | ')).map(row => Number(row.id))).toEqual([id]);
    expect(await engine.reattributeSessionFacts('default', [{ id, note: 'again-note' }], ' | ')).toEqual([]);
    const settled = await engine.listSettledSessionFacts('default', [id]);
    expect(settled).toHaveLength(1);
    expect(settled[0]!.context).toBe('before | attribution-note');
    expect(await engine.listSettledSessionFacts('another-source', [id])).toEqual([]);
    const move = { id, valid_from: '2026-01-02T12:00:00Z', date: '2026-01-03' };
    expect(await engine.moveFactClaimDates('another-source', [move])).toEqual([]);
    expect(await engine.moveFactClaimDates('default', [{ ...move, valid_from: '2025-01-02T12:00:00Z' }])).toEqual([]);
    expect(await engine.moveFactClaimDates('default', [move])).toEqual([id]);
    expect(await engine.moveFactClaimDates('default', [move])).toEqual([]);
    expect((await engine.readFactWrittenDates([id]))[0]!.d).toBe('2026-01-03');
    return { context: settled[0]!.context, movedDay: '2026-01-03', rehome: { from: state!.from_live, to: state!.to_live } };
  });

  parityTest('fence detachment and page-source expiry preserve unrelated rows', {
    methods: ['detachFenceRowFacts', 'expirePageFactsBySource'],
  }, async engine => {
    await engine.putPage(PAGE, note);
    const { ids } = await engine.insertFacts([
      { fact: 'Detach this example.', source: 'lane-a', source_markdown_slug: PAGE, row_num: 1 },
      { fact: 'Expire this example.', source: 'lane-b', source_markdown_slug: PAGE, row_num: 2 },
    ], { source_id: 'default' });
    expect(await engine.detachFenceRowFacts('another-source', PAGE, 1)).toEqual([]);
    expect(await engine.detachFenceRowFacts('default', PAGE, 1)).toEqual([ids[0]!]);
    const detached = await engine.readFactForForget(ids[0]!);
    expect(detached).toMatchObject({ row_num: null, source_markdown_slug: null, expired_at: null });
    expect(await engine.expirePageFactsBySource('default', PAGE, ['lane-a'])).toBe(0);
    expect(await engine.expirePageFactsBySource('another-source', PAGE, ['lane-b'])).toBe(0);
    expect(await engine.expirePageFactsBySource('default', PAGE, ['lane-b'])).toBe(1);
    expect(await engine.expirePageFactsBySource('default', PAGE, ['lane-b'])).toBe(0);
    expect((await engine.readFactForForget(ids[1]!))!.expired_at).not.toBeNull();
    return { detached: true, expired: 1 };
  });
});
