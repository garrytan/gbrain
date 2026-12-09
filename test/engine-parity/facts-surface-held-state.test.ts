/** Part 7.1 held-fact planning reads use populated state and real engines. */
import { describe, expect } from 'bun:test';
import { testBackends } from '../helpers/test-backends.ts';
import { parityArms } from './harness.ts';

const { parityTest } = parityArms(testBackends());
const HOLD = 'memory/unattributed';
const ENTITY = 'people/alice-example';
const note = (title: string) => ({ type: 'note' as const, title, compiled_truth: 'Example.', timeline: '' });

describe('engine parity: part 7.1 held surface state', () => {
  parityTest('held state distinguishes live, absent and deleted pages and reads saved settings', {
    methods: ['heldEntityPageDeleted', 'heldTargetPageLive', 'readHeldAccessState', 'readHeldRowVisibility',
      'readHeldConfigValue', 'readHeldPageLocation', 'readHeldVersionsEdited', 'lockAgentWritebackSetting'],
  }, async engine => {
    await engine.putPage(ENTITY, { ...note('Alice Example'), type: 'person' });
    expect(await engine.heldEntityPageDeleted('default', ENTITY)).toBe(false);
    expect(await engine.heldTargetPageLive('default', ENTITY)).toBe(true);
    expect(await engine.heldTargetPageLive('another-source', ENTITY)).toBe(false);
    expect(await engine.readHeldAccessState('default', ENTITY)).toEqual([{ unreadable: false, page_rule: false, restricted: false }]);
    expect(await engine.readHeldRowVisibility('default', ENTITY)).toEqual({ visible: true });
    expect(await engine.readHeldRowVisibility('default', 'people/missing-example')).toBeNull();
    expect(await engine.readHeldPageLocation('default', ENTITY)).toEqual({ source_path: null, source_uri: null });
    expect(await engine.readHeldPageLocation('another-source', ENTITY)).toBeNull();
    await engine.setConfig('surface.held.example', 'saved-example');
    expect(await engine.readHeldConfigValue('surface.held.example')).toBe('saved-example');
    expect(await engine.readHeldConfigValue('surface.held.missing')).toBeNull();
    expect(await engine.readHeldVersionsEdited('b0000000-0000-4000-8000-0000000000f1')).toBe(0);
    await engine.transaction(async tx => { await tx.lockAgentWritebackSetting('surface-example-lock'); });
    await engine.softDeletePage(ENTITY, { sourceId: 'default' });
    expect(await engine.heldEntityPageDeleted('default', ENTITY)).toBe(true);
    expect(await engine.heldTargetPageLive('default', ENTITY)).toBe(false);
    expect(await engine.readHeldRowVisibility('default', ENTITY)).toBeNull();
    expect(await engine.readHeldPageLocation('default', ENTITY)).toBeNull();
    return { deleted: true, saved: await engine.readHeldConfigValue('surface.held.example') };
  });

  parityTest('live held rows become struck rows after expiry without leaking another source', {
    methods: ['listHeldMoveRows', 'listStruckHeldRows', 'heldMoveDue', 'expireFactsOfGonePages'],
  }, async engine => {
    await engine.putPage(HOLD, note('Held facts'));
    await engine.putPage(ENTITY, { ...note('Alice Example'), type: 'person' });
    const inserted = await engine.insertFacts([{ fact: 'Alice Example leads platform.', kind: 'fact', visibility: 'world',
      entity_slug: ENTITY, source_markdown_slug: HOLD, row_num: 1, source: 'chat' }], { source_id: 'default' });
    const live = await engine.listHeldMoveRows('default');
    expect(live).toHaveLength(1);
    expect(live[0]).toMatchObject({ from_slug: HOLD, entity_slug: ENTITY, fact: 'Alice Example leads platform.' });
    expect(await engine.listHeldMoveRows('another-source')).toEqual([]);
    expect(await engine.listStruckHeldRows('default')).toEqual([]);
    expect(await engine.heldMoveDue('default')).toBe(false);
    await engine.expireFactSuperseded(inserted.ids[0]!, null);
    await engine.transaction(async tx => { await tx.expireFactsOfGonePages(['another-source'], [HOLD]); });
    expect(await engine.listHeldMoveRows('default')).toEqual([]);
    const struck = await engine.listStruckHeldRows('default');
    expect(struck).toEqual([{ from_slug: HOLD, entity_slug: ENTITY, row_num: 1, fact: 'Alice Example leads platform.' }]);
    expect(await engine.listStruckHeldRows('another-source')).toEqual([]);
    return struck;
  });
  parityTest('gone-page expiry removes only the paired source page fence', {
    methods: ['expireFactsOfGonePages', 'readFactForForget'],
  }, async engine => {
    await engine.putPage('notes/gone-example', note('Gone example'));
    const rows = await engine.insertFacts([{ fact: 'A filed example.', kind: 'fact', visibility: 'world',
      source_markdown_slug: 'notes/gone-example', row_num: 1, source: 'chat' }], { source_id: 'default' });
    const id = rows.ids[0]!;
    await engine.transaction(async tx => { await tx.expireFactsOfGonePages(['another-source'], ['notes/gone-example']); });
    expect((await engine.readFactForForget(id))?.expired_at).toBeNull();
    await engine.transaction(async tx => { await tx.expireFactsOfGonePages(['default'], ['notes/gone-example']); });
    const after = await engine.readFactForForget(id);
    expect(after?.expired_at).not.toBeNull();
    expect(after?.row_num).toBeNull();
    return { expired: after?.expired_at != null, row: after?.row_num };
  });

});
