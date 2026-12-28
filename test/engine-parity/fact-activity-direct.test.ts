/** Contract: activity and claim hashes are source-scoped and follow fact expiry. */
import { expect } from 'bun:test';
import { createHash } from 'node:crypto';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
const { parityTest } = parityArms(testBackends());
parityTest('fact activity exposes the exact claim hash and changes after expiry', {
  methods: ['readFactActivity', 'insertFact', 'expireFactAtDate'],
}, async engine => {
  const fact = 'Fixture claim with café and spaces';
  const { id } = await engine.insertFact({ fact, source:'fixture', entity_slug:'notes/entity' }, { source_id:'default' });
  const hash = createHash('md5').update(fact).digest('hex');
  expect(await engine.readFactActivity(id,'default')).toEqual({ active:true, text_hash:hash });
  await engine.expireFactAtDate(id,'2026-01-02');
  expect(await engine.readFactActivity(id,'default')).toEqual({ active:false, text_hash:hash });
  return await engine.readFactActivity(id,'default');
});
parityTest('fact activity does not expose facts from another source or invent missing rows', {
  methods: ['readFactActivity', 'insertFact'],
}, async engine => {
  const { id } = await engine.insertFact({ fact:'Source-scoped fixture', source:'fixture', entity_slug:'notes/entity' }, { source_id:'default' });
  expect(await engine.readFactActivity(id,'other')).toBeNull();
  expect(await engine.readFactActivity(999999,'default')).toBeNull();
  return null;
});
