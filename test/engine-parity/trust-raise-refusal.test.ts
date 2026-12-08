/**
 * A declared tier above operator_curated without a promotion is refused on
 * every engine. The Rust store exposes its refusal as a store error code,
 * unlike the SQL trigger errors, so trustRaiseRefusal must normalize both.
 */
import { expect } from 'bun:test';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { trustRaiseRefusal } from '../../src/core/trust/confirm.ts';

const { parityTest } = parityArms(testBackends());

parityTest('a Rust trust-tier refusal maps to the same registered consent error as SQL', {
  methods: ['transaction', 'applyTransactionSettings', 'putPage'],
}, async (engine) => {
  const raw = await engine.transaction(async (tx) => {
    await tx.applyTransactionSettings(
      ['gbrain.write_trust_tier', 'gbrain.write_origin'],
      ['user_confirmed', JSON.stringify({ channel: 'test' })],
    );
    await tx.putPage('trust/refusal', {
      type: 'note', title: 'Refusal', compiled_truth: 'This write needs owner confirmation.', timeline: '',
    });
  }).then(() => null, (error: unknown) => error);
  expect(raw).not.toBeNull();
  const refusal = trustRaiseRefusal(raw);
  expect(refusal).toMatchObject({ code: 'trust_raise_refused' });
  return { code: refusal!.code };
});
