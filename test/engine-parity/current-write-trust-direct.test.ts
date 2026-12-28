/** Contract: current write trust reports exactly the transaction settings, including savepoint restoration. */
import { expect } from 'bun:test';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
const { parityTest } = parityArms(testBackends());
parityTest('current write trust reads the exact tier and origin of the current transaction', {
  methods: ['readCurrentWriteTrust', 'transaction', 'applyTransactionSettings'],
}, async engine => engine.transaction(async tx => {
  await tx.applyTransactionSettings(['gbrain.write_trust_tier', 'gbrain.write_origin'], ['agent_written','"fixture-origin"']);
  const read = await tx.readCurrentWriteTrust();
  expect(read).toEqual({ tier:'agent_written', origin:'"fixture-origin"' });
  return read;
}));
parityTest('current write trust restores the outer values after a nested transaction aborts', {
  methods: ['readCurrentWriteTrust', 'transaction', 'applyTransactionSettings'],
}, async engine => engine.transaction(async tx => {
  await tx.applyTransactionSettings(['gbrain.write_trust_tier', 'gbrain.write_origin'], ['tool_observed','"outer-origin"']);
  await expect(tx.transaction(async nested => {
    await nested.applyTransactionSettings(['gbrain.write_trust_tier', 'gbrain.write_origin'], ['agent_written','"inner-origin"']);
    expect(await nested.readCurrentWriteTrust()).toEqual({ tier:'agent_written', origin:'"inner-origin"' });
    throw new Error('fixture rollback');
  })).rejects.toThrow('fixture rollback');
  const read = await tx.readCurrentWriteTrust();
  expect(read).toEqual({ tier:'tool_observed', origin:'"outer-origin"' });
  return read;
}));
