/** Contract: checkpoint advancement compares incarnation and prior commit and preserves a pinned slug mode. */
import { expect } from 'bun:test';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
const { parityTest } = parityArms(testBackends());
parityTest('sync checkpoint compares incarnation and prior commit before updating', {
  methods: ['advanceSyncCheckpoint', 'readSourceCheckoutRoot', 'getSource'],
}, async engine => {
  const incarnation = (await engine.readSourceCheckoutRoot('default', null))!.incarnation!;
  const input = { sourceId: 'default', incarnation, commit: 'commit-one', from: null, acceptAtCommit: false, slugMode: 'repo', keepPinnedSlugMode: false };
  expect(await engine.advanceSyncCheckpoint({ ...input, incarnation: 'a2000000-0000-4000-8000-000000000001' })).toEqual({ advanced: false, pinnedSlugMode: null });
  expect(await engine.advanceSyncCheckpoint(input)).toEqual({ advanced: true, pinnedSlugMode: null });
  expect(await engine.advanceSyncCheckpoint({ ...input, commit: 'commit-two' })).toEqual({ advanced: false, pinnedSlugMode: null });
  expect(await engine.advanceSyncCheckpoint({ ...input, acceptAtCommit: true })).toEqual({ advanced: true, pinnedSlugMode: null });
  const source = (await engine.getSource('default'))!;
  expect(source.last_commit).toBe('commit-one');
  return { commit: source.last_commit, mode: source.config.slug_root_mode };
});
parityTest('sync checkpoint preserves pinned slug mode unless the run explicitly keeps the pinned mode', {
  methods: ['advanceSyncCheckpoint', 'readSourceCheckoutRoot', 'getSource'],
}, async engine => {
  const incarnation = (await engine.readSourceCheckoutRoot('default', null))!.incarnation!;
  const input = { sourceId: 'default', incarnation, commit: 'commit-one', from: null, acceptAtCommit: false, slugMode: 'repo', keepPinnedSlugMode: false };
  await engine.advanceSyncCheckpoint(input);
  expect(await engine.advanceSyncCheckpoint({ ...input, from: 'commit-one', commit: 'commit-two', slugMode: 'root' })).toEqual({ advanced: false, pinnedSlugMode: 'repo' });
  expect(await engine.advanceSyncCheckpoint({ ...input, from: 'commit-one', commit: 'commit-two', slugMode: 'root', keepPinnedSlugMode: true })).toEqual({ advanced: true, pinnedSlugMode: null });
  const source = (await engine.getSource('default'))!;
  expect(source.config.slug_root_mode).toBe('repo');
  return { commit: source.last_commit, mode: source.config.slug_root_mode };
});
