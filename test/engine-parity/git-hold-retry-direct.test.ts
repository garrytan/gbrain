/** Contract: Git hold retry requests union paths in byte order under a source-incarnation checkpoint and update the request timestamp. */
import { expect } from 'bun:test';
import { GIT_HOLD_RETRY_OP } from '../../src/core/engine-sql/sync-hold-reads.ts';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
const { parityTest } = parityArms(testBackends());
const incarnation = '11111111-2222-4333-8444-555555555555';
parityTest('Git retry paths union and deduplicate without replacing earlier requested paths', {
  methods: ['requestGitHoldRetry','readOpCheckpointRecord'],
}, async engine => {
  await engine.requestGitHoldRetry('default',incarnation,['z.md','a.md','a.md'],'2026-01-01T00:00:00.000Z');
  await engine.requestGitHoldRetry('default',incarnation,['b.md','z.md'],'2026-01-02T00:00:00.000Z');
  const row = await engine.readOpCheckpointRecord(GIT_HOLD_RETRY_OP, `default:${incarnation}`);
  expect(row?.completed_keys).toEqual([{ version:1, source_id:'default', incarnation, paths:['a.md','b.md','z.md'], requested_at:'2026-01-02T00:00:00.000Z' }]);
  return row!.completed_keys;
});
parityTest('Git retry checkpoints remain separate for each source and incarnation', {
  methods: ['requestGitHoldRetry','readOpCheckpointRecord'],
}, async engine => {
  const otherIncarnation = '22222222-2222-4333-8444-555555555555';
  await engine.requestGitHoldRetry('default',incarnation,[],'2026-01-01T00:00:00.000Z');
  await engine.requestGitHoldRetry('default',otherIncarnation,['other.md'],'2026-01-02T00:00:00.000Z');
  expect(await engine.readOpCheckpointRecord(GIT_HOLD_RETRY_OP, `other:${incarnation}`)).toBeNull();
  const row = await engine.readOpCheckpointRecord(GIT_HOLD_RETRY_OP, `default:${incarnation}`);
  expect((row!.completed_keys as Array<{ paths:string[] }>)[0]!.paths).toEqual([]);
  return row!.completed_keys;
});
