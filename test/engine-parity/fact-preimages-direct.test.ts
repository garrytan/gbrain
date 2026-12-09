/** Contract: fact before-state restore checks source, claim and visibility and prefix reads reject wildcard input. */
import { expect } from 'bun:test';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
const { parityTest } = parityArms(testBackends());
parityTest('fact before-state reads fence source and restore only a matching fact identity', {
  methods: ['readFactPreimages', 'restoreFactPreimage', 'expireFactRows', 'insertFact'],
}, async engine => {
  const { id } = await engine.insertFact({ fact: 'Fixture restore claim', source: 'fixture', entity_slug: 'notes/fixture' }, { source_id: 'default' });
  const [before] = await engine.readFactPreimages('default', [id,id]);
  expect(before.expired_at).toBeNull();
  expect(await engine.readFactPreimages('missing', [id])).toEqual([]);
  await engine.expireFactRows('missing', [id]);
  expect((await engine.readFactPreimages('default', [id]))[0].expired_at).toBeNull();
  await engine.expireFactRows('default', [id]);
  expect((await engine.readFactPreimages('default', [id]))[0].expired_at).not.toBeNull();
  expect(await engine.restoreFactPreimage('missing', before)).toBe(false);
  expect(await engine.restoreFactPreimage('default', { ...before, fact: 'changed claim' })).toBe(false);
  expect(await engine.restoreFactPreimage('default', { ...before, visibility: 'world' })).toBe(false);
  expect(await engine.restoreFactPreimage('default', before)).toBe(true);
  const [restored] = await engine.readFactPreimages('default', [id]);
  expect(restored.expired_at).toBeNull();
  return { fact: restored.fact, expired: restored.expired_at, visibility: restored.visibility };
});
parityTest('fact prefix reads populated fence rows and validators reject ambiguous filters', {
  methods: ['insertFacts', 'listFactIdsBySourcePrefix', 'readFactPreimages', 'expireFactRows'],
}, async engine => {
  const inserted = await engine.insertFacts([
    { fact: 'Prefix fixture one', source: 'fixture:one', entity_slug: 'notes/prefix', visibility: 'world', row_num: 1, source_markdown_slug: 'notes/prefix' },
    { fact: 'Prefix fixture two', source: 'fixture:two', entity_slug: 'notes/prefix', visibility: 'world', row_num: 2, source_markdown_slug: 'notes/prefix' },
  ], { source_id: 'default' });
  expect(await engine.listFactIdsBySourcePrefix('default', 'notes/prefix', 'fixture:')).toEqual(inserted.ids);
  expect(await engine.listFactIdsBySourcePrefix('default', 'notes/prefix', 'other:')).toEqual([]);
  await expect(engine.listFactIdsBySourcePrefix('default', 'notes/missing', 'bad%')).rejects.toThrow('source prefix');
  await expect(engine.readFactPreimages('default', [1.5])).rejects.toThrow('whole numbers');
  await expect(engine.expireFactRows('default', [NaN])).rejects.toThrow('whole numbers');
  expect(await engine.readFactPreimages('default', [])).toEqual([]);
  await engine.expireFactRows('default', []);
  return [];
});
