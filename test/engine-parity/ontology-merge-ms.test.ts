/**
 * BrainEngine parity — `mergeOntologyFact` compares the observation's valid-from with the current stint's in
 * milliseconds, as a JavaScript Date does (chronicle/ontology.ts isBackdatedObservation), on every engine arm.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: a same-value observation is a backdated stint only when its valid-from is before the current stint's by at
 *    least a millisecond; a new value closes the current stint when its valid-from is not before the current one's in
 *    milliseconds. Two instants inside one millisecond are equal for both decisions, whatever order their microseconds
 *    come in (the SQL engines read the current stint's start back as a JavaScript Date).
 *  - Regression: the Rust store compared the full microsecond values, so an identical observation a few microseconds
 *    earlier inserted a second row instead of answering `noop`, and a new value a few microseconds earlier left the
 *    current stint open.
 *  - Why existing coverage misses it: every merge case dates its observations a day or more apart.
 *  - Seam: none. Typed members only; the result's ids are engine-dependent, so cases compare the action and whether a row
 *    was superseded.
 */
import { describe, expect } from 'bun:test';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

const ENTITY = 'people/ontology-ms';
const base = { entitySlug: ENTITY, dimension: 'role', source: 'manual', status: 'active' } as const;

describe('engine parity: ontology merge compares times in milliseconds', () => {
  parityTest(
    'an identical observation a few microseconds earlier than the current stint is a noop, not a backdated stint',
    { methods: ['mergeOntologyFact', 'getOntology'] },
    async (engine) => {
      const first = await engine.mergeOntologyFact({ ...base, value: 'engineer', validFrom: '2026-10-04T12:00:00.123900Z' });
      const sameMillisecond = await engine.mergeOntologyFact({ ...base, value: 'engineer', validFrom: '2026-10-04T12:00:00.123100Z' });
      // A millisecond earlier is still a backdated stint, stored as a live row.
      const earlier = await engine.mergeOntologyFact({ ...base, value: 'engineer', validFrom: '2026-10-04T12:00:00.122000Z' });
      const view = {
        first: first.action,
        sameMillisecond: { action: sameMillisecond.action, stored: sameMillisecond.factId !== null },
        earlier: { action: earlier.action, stored: earlier.factId !== null },
        values: (await engine.getOntology(ENTITY)).map((r) => r.value),
      };
      expect(view).toEqual({ first: 'inserted', sameMillisecond: { action: 'noop', stored: false }, earlier: { action: 'inserted', stored: true }, values: ['engineer'] });
      return view;
    },
  );

  parityTest(
    'a new value a few microseconds earlier than the current stint still closes it, as a JavaScript Date reads them as equal',
    { methods: ['mergeOntologyFact', 'getOntology'] },
    async (engine) => {
      await engine.mergeOntologyFact({ ...base, value: 'engineer', validFrom: '2026-10-04T12:00:00.123900Z' });
      const next = await engine.mergeOntologyFact({ ...base, value: 'manager', validFrom: '2026-10-04T12:00:00.123100Z' });
      const view = { action: next.action, superseded: next.supersededId !== null, values: (await engine.getOntology(ENTITY)).map((r) => r.value) };
      expect(view).toEqual({ action: 'superseded_prior', superseded: true, values: ['manager'] });
      return view;
    },
  );
});
