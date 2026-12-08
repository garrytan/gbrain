/** Contract: rekey duplicate reads accept closed query shapes and never select unslotted facts as losers. */
import { expect } from 'bun:test';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
const { parityTest } = parityArms(testBackends());
parityTest('rekey duplicate read excludes plain facts and another source', {methods:['listRekeyLosers']}, async engine => {
  await engine.insertFact({fact:'Plain fixture claim',source:'fixture',entity_slug:'notes/entity'},{source_id:'default'});
  const move = {where:'f.entity_slug = $2',entity:'$3::text',sms:'f.source_markdown_slug',params:['notes/entity','notes/new'] as [unknown,unknown]};
  expect(await engine.listRekeyLosers('default',move)).toEqual([]);
  expect(await engine.listRekeyLosers('other',move)).toEqual([]);
  return [];
});
parityTest('rekey duplicate read supports explicit empty ID sets and refuses arbitrary SQL', {methods:['listRekeyLosers']}, async engine => {
  expect(await engine.listRekeyLosers('default',{where:'f.id = ANY($2::bigint[])',entity:'f.entity_slug',sms:'$3::text',params:[[],'notes/page']})).toEqual([]);
  await expect(engine.listRekeyLosers('default',{where:'TRUE',entity:'f.entity_slug',sms:'$3::text',params:[null,'notes/page']})).rejects.toThrow('supported shapes');
  return [];
});
