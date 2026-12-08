/**
 * Direct managed pause/restore contract. Calling restore on the recording
 * engine is intentional: withManagedPersistencePaused unwraps engineCacheKey
 * before restoring, so merely naming restore there does not record its call.
 * Uses the real writer release store for activation/deactivation interleaving;
 * the stale token must not overwrite that later owner's disabled state.
 */
import { expect } from 'bun:test';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

parityTest('direct managed restore reenables only its still-paused epoch and preserves a later deactivation', {
  methods: ['writerReleaseStore', 'readWriterAdminState', 'pauseManagedPersistence', 'restoreManagedPersistence'],
}, async (engine) => {
  const state = async () => {
    const parsed: { brain: { enabled: boolean; mode_epoch: string | number } } & Record<string, unknown> =
      JSON.parse(await engine.readWriterAdminState());
    const { brain, ...rest } = parsed;
    return { enabled: brain.enabled, epoch: String(brain.mode_epoch), rest: JSON.stringify(rest) };
  };
  const release = await engine.writerReleaseStore();
  await release.setBrainEnabled(true);
  const before = await state();
  const prior = await engine.pauseManagedPersistence();
  const paused = await state();
  const restored = await engine.restoreManagedPersistence(prior);
  const afterRestore = await state();
  const alreadyEnabled = await engine.restoreManagedPersistence(prior);
  const afterReplay = await state();

  const stale = await engine.pauseManagedPersistence();
  const beforeDeactivate = await state();
  await release.setBrainEnabled(false);
  const deactivated = await state();
  const staleRestore = await engine.restoreManagedPersistence(stale);
  const afterStale = await state();

  const classicPrior = await engine.pauseManagedPersistence();
  const classicRestore = await engine.restoreManagedPersistence(classicPrior);
  const classicAfter = await state();
  const answers = {
    beforeEnabled: before.enabled,
    token: { enabled: prior.enabled, sameEpoch: prior.mode_epoch === before.epoch, topologyCount: /^\d+$/.test(prior.brain_topology_changes) },
    paused: { enabled: paused.enabled, sameEpoch: paused.epoch === before.epoch, sameRest: paused.rest === before.rest },
    restored,
    afterRestore: { enabled: afterRestore.enabled, sameEpoch: afterRestore.epoch === before.epoch, sameRest: afterRestore.rest === before.rest },
    alreadyEnabled, replayUnchanged: JSON.stringify(afterReplay) === JSON.stringify(afterRestore),
    beforeDeactivate: { enabled: beforeDeactivate.enabled, sameEpoch: beforeDeactivate.epoch === stale.mode_epoch },
    deactivated: { enabled: deactivated.enabled, epochAdvanced: Number(deactivated.epoch) === Number(stale.mode_epoch) + 1 },
    staleRestore, staleUnchanged: JSON.stringify(afterStale) === JSON.stringify(deactivated),
    classic: { priorEnabled: classicPrior.enabled, restored: classicRestore, enabled: classicAfter.enabled, sameEpoch: classicAfter.epoch === deactivated.epoch },
  };
  expect(answers).toEqual({
    beforeEnabled: true,
    token: { enabled: true, sameEpoch: true, topologyCount: true },
    paused: { enabled: false, sameEpoch: true, sameRest: true }, restored: true,
    afterRestore: { enabled: true, sameEpoch: true, sameRest: true },
    alreadyEnabled: false, replayUnchanged: true,
    beforeDeactivate: { enabled: false, sameEpoch: true },
    deactivated: { enabled: false, epochAdvanced: true }, staleRestore: false, staleUnchanged: true,
    classic: { priorEnabled: false, restored: true, enabled: false, sameEpoch: true },
  });
  return answers;
});
