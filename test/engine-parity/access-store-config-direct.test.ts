/** Contract: source access-store reads distinguish missing sources, unset config, and an exact configured value. */
import { expect } from 'bun:test';
import { createSource, parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
const { parityTest } = parityArms(testBackends());
parityTest('access-store reads distinguish unset config from a missing source', {methods:['readAccessStoreConfig']}, async engine => {
  expect(await engine.readAccessStoreConfig('default')).toEqual({store:null});
  expect(await engine.readAccessStoreConfig('missing')).toBeNull();
  return true;
});
parityTest('access-store reads retain the configured value without crossing sources', {methods:['readAccessStoreConfig']}, async (engine,backend) => {
  await createSource(engine,backend,'work',{access_store:'fixture-store'});
  const row = await engine.readAccessStoreConfig('work');
  expect(row).toEqual({store:'fixture-store'});
  expect(await engine.readAccessStoreConfig('default')).toEqual({store:null});
  return row;
});
