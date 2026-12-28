/** Three-engine parity for the typed guest-source presence read used by guest result stamping. */
import { describe, expect } from 'bun:test';
import { testBackends } from '../helpers/test-backends.ts';
import { createSource, parityArms } from './harness.ts';

const { parityTest } = parityArms(testBackends());

describe('engine parity: guest source presence', () => {
  parityTest(
    'hasGuestSource answers false on a fresh brain and true after a source is configured as a guest',
    { methods: ['hasGuestSource'] },
    async (engine, backend) => {
      const before = await engine.hasGuestSource();
      await createSource(engine, backend, 'visitors', { guest: true });
      await createSource(engine, backend, 'plain', { guest: false });
      const after = await engine.hasGuestSource();
      expect({ before, after }).toEqual({ before: false, after: true });
      return { before, after };
    },
  );
});
