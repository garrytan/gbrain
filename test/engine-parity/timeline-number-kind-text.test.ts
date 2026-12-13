/**
 * BrainEngine parity: a numeric event kind read as jsonb text (round 24, D3). `getSince` with `kind` compares
 * `frontmatter -> 'event' ->> 'kind'`, which prints a JSON number as the digits JavaScript wrote when it serialized the page
 * (JSON.stringify gives the shortest digits that read back as the same double), in plain notation.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: an event whose kind is a JSON number is found by `getSince` with `kind` set to the number's jsonb text: the
 *    shortest round-trip digits JavaScript prints, with ties between two shortest digit strings going to the even last
 *    digit (1000000000000000.25 prints 1000000000000000.2, never ...000.3), whole numbers past 2^53 padded with zeros
 *    (1000000000000000100), and exponent forms expanded (1e21, 5e-324).
 *  - Regression: the Rust number printer took Rust's float formatting, which rounds a tie up, so 1000000000000000.25 read
 *    1000000000000000.3 and `getSince` by the SQL text found nothing.
 *  - Why existing coverage misses it: test/engine-parity/timeline-extreme-values.test.ts uses numbers with one shortest form.
 *  - Seam: none. Pages are written with putPage and the events projected with upsertEventProjection.
 */
import { describe, expect } from 'bun:test';
import type { PageInput } from '../../src/core/types.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { parityArms } from './harness.ts';

const { parityTest } = parityArms(testBackends());

function page(title: string, extra: Partial<PageInput> = {}): PageInput {
  return { type: 'note', title, compiled_truth: `${title} body`, timeline: '', ...extra };
}

/** [name, JSON number, the jsonb text Postgres prints for the digits JSON.stringify wrote]. */
const KINDS: Array<[string, number, string]> = [
  ['tie-at-two-to-the-fifty-below', 1000000000000000.25, '1000000000000000.2'],
  ['whole-past-fifteen-digits', 1000000000000000100, '1000000000000000100'],
  ['tie-at-two-to-the-fifty-one', 1125899906842624.25, '1125899906842624.2'],
  ['sum-of-tenths', 0.1 + 0.2, '0.30000000000000004'],
  ['long-fraction', 123456789.123456789, '123456789.12345679'],
  ['smallest-double', 5e-324, `0.${'0'.repeat(323)}5`],
  ['past-two-to-the-fifty-three', 9007199254740993, '9007199254740992'],
  ['two-to-the-sixty', 2 ** 60, '1152921504606847000'],
  ['largest-double', 1.7976931348623157e308, `17976931348623157${'0'.repeat(292)}`],
  ['ten-to-the-twenty-three', 1e23, '100000000000000000000000'],
  ['exponent-small', 2.5e-7, '0.00000025'],
];

describe('engine parity: numeric event kind text', () => {
  parityTest('getSince finds an event whose kind is a JSON number by the digits JavaScript printed, ties to the even digit',
    { methods: ['putPage', 'upsertEventProjection', 'getSince'] }, async engine => {
      await engine.putPage('people/number-kinds', page('Number kinds', { type: 'person' }));
      for (const [name, kind] of KINDS) {
        const eventSlug = `life/events/2026-05-01-${name}`;
        await engine.putPage(eventSlug, page(`Event ${name}`, { type: 'event', frontmatter: { event: { kind } } }));
        await engine.upsertEventProjection({ depthSlug: 'people/number-kinds', eventSlug, date: '2026-05-01', summary: name, detail: '' });
      }
      const found: Record<string, string[]> = {};
      for (const [name, , text] of KINDS) {
        found[name] = (await engine.getSince('2026-01-01', { kind: text })).map(r => r.summary).sort();
      }
      expect(found).toEqual(Object.fromEntries(KINDS.map(([name, , text]) => [name, KINDS.filter(([, , other]) => other === text).map(([n]) => n).sort()])));
      // The digits the other tie neighbour would give find nothing.
      const rounded = (await engine.getSince('2026-01-01', { kind: '1000000000000000.3' })).map(r => r.summary);
      expect(rounded).toEqual([]);
      return { found, rounded };
    });
});
