/** Populated part 7.2 home, fence and supersession reads. */
import { describe, expect } from 'bun:test';
import { testBackends } from '../helpers/test-backends.ts';
import { parityArms } from './harness.ts';

const { parityTest } = parityArms(testBackends());
const ENTITY = 'people/alice-example';
const HOLD = 'memory/unattributed';
const PAGE = 'notes/surface-home';
const note = (title: string) => ({ type: 'note' as const, title, compiled_truth: 'Example.', timeline: '' });

describe('engine parity: part 7.2 fact home surface', () => {
  parityTest('home and holding scans distinguish unfenced, held and orphaned live facts', {
    methods: ['listFactsHomeCandidates', 'listHeldHomeRows', 'listOrphanedFenceRows', 'listLivePersonTitles'],
  }, async engine => {
    await engine.putPage(ENTITY, { ...note('Alice Example'), type: 'person' });
    await engine.putPage(HOLD, note('Holding page'));
    await engine.putPage(PAGE, note('Ordinary note'));
    const unfenced = await engine.insertFact({ fact: 'An unfenced example.', entity_slug: ENTITY, source: 'chat' }, { source_id: 'default' });
    await engine.insertFacts([{ fact: 'A held example.', entity_slug: ENTITY, source_markdown_slug: HOLD, row_num: 1, source: 'chat' }], { source_id: 'default' });
    const home = await engine.listFactsHomeCandidates('default');
    expect(home).toHaveLength(1);
    expect(Number(home[0]!.id)).toBe(unfenced.id);
    expect(home[0]).toMatchObject({ entity_slug: ENTITY, page_exists: true, page_deleted: false });
    const held = await engine.listHeldHomeRows('default', 10000);
    expect(held).toHaveLength(1);
    expect(held[0]).toMatchObject({ fact: 'A held example.', from_slug: HOLD, page_exists: true, old: false });
    expect(await engine.listFactsHomeCandidates('another-source')).toEqual([]);
    expect(await engine.listHeldHomeRows('another-source', 0)).toEqual([]);
    expect(await engine.listOrphanedFenceRows('default')).toEqual([]);
    expect(await engine.listLivePersonTitles('default', [ENTITY, PAGE, 'people/missing-example'])).toEqual([{ slug: ENTITY, title: 'Alice Example' }]);
    await engine.softDeletePage(HOLD, { sourceId: 'default' });
    const orphaned = await engine.listOrphanedFenceRows('default');
    expect(orphaned).toHaveLength(1);
    expect(orphaned[0]!.slug).toBe(HOLD);
    return { home: home.map(row => ({ fact: row.fact, exists: row.page_exists })), held: held.map(row => ({ fact: row.fact, old: row.old })), orphaned: orphaned.map(row => row.slug) };
  });

  parityTest('fence row reads enforce text, visibility and live-state matching; supersession links persist', {
    methods: ['hasActiveFactText', 'readFactTrustTier', 'listFenceFactRowNums', 'readLiveFactRowTier',
      'linkSupersededFact', 'readSupersessionReplacement', 'readReviewAcceptedMark'],
  }, async engine => {
    await engine.putPage(PAGE, note('Fact rows'));
    const inserted = await engine.insertFacts([
      { fact: 'Earlier example.', source: 'chat', source_markdown_slug: PAGE, row_num: 2, visibility: 'world', context: 'accepted-example-mark' },
      { fact: 'Replacement example.', source: 'chat', source_markdown_slug: PAGE, row_num: 4, visibility: 'world' },
    ], { source_id: 'default' });
    const [oldId, newId] = inserted.ids as [number, number];
    expect(await engine.hasActiveFactText('default', PAGE, 'Earlier example.', 'world')).toBe(true);
    expect(await engine.hasActiveFactText('default', PAGE, 'Earlier example.', 'private')).toBe(false);
    expect(await engine.hasActiveFactText('another-source', PAGE, 'Earlier example.', 'world')).toBe(false);
    expect(await engine.listFenceFactRowNums('default', PAGE)).toEqual([2, 4]);
    const tier = await engine.readFactTrustTier(oldId);
    expect(tier).not.toBeNull();
    expect(await engine.readFactTrustTier(-1)).toBeNull();
    expect(await engine.readLiveFactRowTier('default', PAGE, 2, 'Earlier example.')).toEqual({ id: oldId, trust_tier: tier });
    expect(await engine.readLiveFactRowTier('default', PAGE, 4, 'Earlier example.')).toBeNull();
    const replacement = await engine.readSupersessionReplacement(newId, oldId);
    expect(replacement).toMatchObject({ row_num: 4, same_page: true });
    expect(await engine.readSupersessionReplacement(-1, oldId)).toBeNull();
    await engine.transaction(async tx => { await tx.linkSupersededFact(oldId, newId); });
    const snapshots = await engine.readFactSnapshots('default', [oldId], false);
    expect(Number(snapshots[0]!.value.superseded_by)).toBe(newId);
    expect(await engine.readReviewAcceptedMark(oldId, 'default', 'accepted-example-mark')).toBeNull();
    await engine.expireFactSuperseded(oldId, null);
    expect(Number((await engine.readReviewAcceptedMark(oldId, 'default', 'accepted-example-mark'))!.id)).toBe(oldId);
    expect(await engine.readReviewAcceptedMark(oldId, 'default', 'absent-mark')).toBeNull();
    expect(await engine.hasActiveFactText('default', PAGE, 'Earlier example.', 'world')).toBe(false);
    expect(await engine.readLiveFactRowTier('default', PAGE, 2, 'Earlier example.')).toBeNull();
    return { tier, replacementRow: replacement!.row_num, samePage: replacement!.same_page, linked: true, expired: true };
  });
});
