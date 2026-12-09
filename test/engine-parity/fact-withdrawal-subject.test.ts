/**
 * BrainEngine parity — the source-and-subject existence probe used by legacy-twin
 * repair (hasFactWithdrawalForSubject, engine-sql/trust-withdrawals.ts).
 *
 * A withdrawal belongs to exactly one source and subject. A row for the same
 * subject in another source, or another subject in the same source, must not
 * make this probe true.
 */
import { describe, expect } from 'bun:test';
import { createSource, parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

describe('engine parity: fact withdrawal subject probe', () => {
  parityTest('hasFactWithdrawalForSubject keeps withdrawal existence within its source and subject', {
    methods: ['insertFactWithdrawal', 'hasFactWithdrawalForSubject'],
  }, async (engine, backend) => {
    await createSource(engine, backend, 'other');
    await engine.insertFactWithdrawal('default', 'world', 'Alice left Acme', 'people/alice', '2026-04-01T00:00:00.000Z');
    await engine.insertFactWithdrawal('other', 'private', 'Bob left Acme', 'people/bob', '2026-04-02T00:00:00.000Z');

    const result = {
      defaultAlice: await engine.hasFactWithdrawalForSubject('default', 'people/alice'),
      defaultBob: await engine.hasFactWithdrawalForSubject('default', 'people/bob'),
      otherAlice: await engine.hasFactWithdrawalForSubject('other', 'people/alice'),
      otherBob: await engine.hasFactWithdrawalForSubject('other', 'people/bob'),
    };
    expect(result).toEqual({ defaultAlice: true, defaultBob: false, otherAlice: false, otherBob: true });
    return result;
  });
});
