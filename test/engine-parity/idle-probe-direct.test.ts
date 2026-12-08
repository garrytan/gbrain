/** Contract: idle work probes return explicit empty projection and work state for a fresh brain, with or without paused effects. */
import { expect } from 'bun:test';
import type { IdleProbeSpec } from '../../src/core/engine-sql/persistence-idle-probe.ts';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
const { parityTest } = parityArms(testBackends());
const spec: IdleProbeSpec = { hostId:'11111111-2222-4333-8444-555555555555', excludedRoots:[], publishing:true, retryingTopologies:[], laneRoots:[], cursor:{ after:{ source_incarnation:'00000000-0000-0000-0000-000000000000', slug:'' }, highWater:null }, abandonedBefore:null, foregroundPriority:null, effectsPaused:false };
parityTest('idle work probe reports no work and no projection window on a fresh brain', {
  methods:['probeIdleWork'],
}, async engine => {
  const row = await engine.probeIdleWork(spec);
  expect(row).toEqual({ work:false, projection_work:false, projection_last:null, high_water:null });
  return row;
});
parityTest('idle work probe retains empty state when publishing and effects are paused', {
  methods:['probeIdleWork'],
}, async engine => {
  const row = await engine.probeIdleWork({ ...spec, publishing:false, effectsPaused:true, foregroundPriority:true, abandonedBefore:'2026-01-01T00:00:00.000Z' });
  expect(row).toEqual({ work:false, projection_work:false, projection_last:null, high_water:null });
  return row;
});
