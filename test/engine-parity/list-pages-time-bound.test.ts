/**
 * BrainEngine parity: the time bound of listPages (round 24, D2). `updated_after` and the keyset's `updatedAt` reach the
 * database as `$1::text::timestamptz`, so the text is read by Postgres's timestamp input, not by a JavaScript or ISO parser.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: a bound lists the rows after its instant when Postgres reads it: ASCII space padding, a lowercase `t` or `z`,
 *    a zone with seconds (`+05:30:00`), a space before the offset, a time without seconds, more than six fraction digits.
 *    A bound Postgres refuses is refused with the code of the cast: 22007 for text that is not a timestamp (a no-break space
 *    or next-line character as padding, a colon-split zone), 22008 for a field out of range (year 0, 30 February), 22009 for a
 *    zone displacement beyond 15:59:59. An empty `updated_after` adds no filter, and a NUL byte in a bound the statement
 *    does not read (the `updated_after` beside a keyset) is not an error.
 *  - Regression: the Rust parser took the bound's length for a date before trimming (so padded dates failed), trimmed
 *    Unicode whitespace, read only a capital T and Z, dropped every colon of the zone (so `+0:5:3:0` parsed), refused
 *    `+05:30:00` and a space before the offset, and answered 22007 to every refusal.
 *  - Why existing coverage misses it: test/engine-parity/pages.test.ts probes one offset per form and refusals only for
 *    garbage and one out-of-range date.
 *  - Seam: none. A page is written with putPage; the bounds are built around the stamp it received.
 */
import { describe, expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { PageInput } from '../../src/core/types.ts';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

const NOTE: PageInput = { type: 'note', title: 'Weekly note', compiled_truth: 'Met alice-example about widgets.', timeline: '' };
const HOUR = 3_600_000;

/** The wall-clock text of `ms` in a zone `offsetSeconds` east of UTC, as `YYYY-MM-DDTHH:MM:SS.mmm`. */
const wall = (ms: number, offsetSeconds: number) => new Date(ms + offsetSeconds * 1000).toISOString().slice(0, -1);
const minute = (ms: number) => Math.floor(ms / 60_000) * 60_000;

/** Each form renders an instant as text Postgres's timestamp input reads back as that instant (or, with `floor`, the minute before it). */
const FORMS: Record<string, (ms: number) => string> = {
  padded: ms => ` ${new Date(ms).toISOString()} \t`,
  lowercase: ms => new Date(ms).toISOString().toLowerCase(),
  spaceSeparator: ms => new Date(ms).toISOString().replace('T', ' '),
  zoneWithSeconds: ms => `${wall(ms, 19_800)}+05:30:00`,
  zoneWithSecondsNegative: ms => `${wall(ms, -28_815)}-08:00:15`,
  spaceBeforeOffset: ms => `${wall(ms, 7200)} +02:00`,
  spaceBeforeLowercaseZ: ms => `${wall(ms, 0)} z`,
  hoursOnlyOffset: ms => `${wall(ms, -7200)}-02`,
  noSeconds: ms => `${wall(minute(ms), 3600)}+01:00`.replace(/:\d\d\.\d{3}\+01:00$/, '+01:00'),
  sevenFractionDigits: ms => `${new Date(ms).toISOString().slice(0, -1)}0Z`,
  nineFractionDigits: ms => `${new Date(ms).toISOString().slice(0, -1)}000Z`,
};

async function seedOne(engine: BrainEngine): Promise<number> {
  await engine.putPage('notes/time-bound-a', NOTE);
  return new Date((await engine.getPage('notes/time-bound-a'))!.updated_at).getTime();
}

type Bound = { updated_after?: string; updatedAfterKeyset?: { updatedAt: string; slug: string } };

/** `listed:<slugs>` or the SQLSTATE the engine refused with (a NUL byte is 22021). */
async function outcome(engine: BrainEngine, bound: Bound): Promise<string> {
  try {
    return `listed:${(await engine.listPages(bound)).map(p => p.slug).join(',')}`;
  } catch (error) {
    const { code, message } = (error ?? {}) as { code?: unknown; message?: unknown };
    if (typeof code === 'string' && /^2[0-9A-Z]{4}$/.test(code)) return code;
    // The Rust store names a NUL byte as an invalid argument; the SQL engines raise 22021 (test/engine-parity/pages.test.ts pins it the same way).
    if (code === 'invalid_argument' && typeof message === 'string' && /NUL/.test(message)) return '22021';
    throw error;
  }
}

describe('engine parity: listPages time bound', () => {
  parityTest('listPages reads padding, a lowercase t or z, a zone with seconds, a space before the offset, a time without seconds and extra fraction digits as timestamptz input does',
    { methods: ['putPage', 'getPage', 'listPages'] }, async engine => {
      const at = await seedOne(engine);
      const view: Record<string, { before: string; after: string }> = {};
      for (const [name, form] of Object.entries(FORMS)) {
        for (const [route, bound] of [
          ['updated_after', (text: string): Bound => ({ updated_after: text })],
          ['keyset', (text: string): Bound => ({ updatedAfterKeyset: { updatedAt: text, slug: '' } })],
        ] as const) {
          const before = await outcome(engine, bound(form(at - HOUR)));
          const after = await outcome(engine, bound(form(at + HOUR)));
          expect({ name, route, before, after }).toEqual({ name, route, before: 'listed:notes/time-bound-a', after: 'listed:' });
          view[`${name} ${route}`] = { before, after };
        }
      }
      // A date with padding is a date; the page is stamped after it.
      const dates = {
        padded: await outcome(engine, { updated_after: ' 2026-01-01 ' }),
        paddedKeyset: await outcome(engine, { updatedAfterKeyset: { updatedAt: '\t2026-01-01\n', slug: '' } }),
        plain: await outcome(engine, { updated_after: '2026-01-01' }),
        future: await outcome(engine, { updated_after: ' 9999-01-01 ' }),
      };
      expect(dates).toEqual({ padded: 'listed:notes/time-bound-a', paddedKeyset: 'listed:notes/time-bound-a', plain: 'listed:notes/time-bound-a', future: 'listed:' });
      return { view, dates };
    });

  parityTest('listPages refuses a bound Postgres refuses with the code of the cast: 22007 not a timestamp, 22008 out of range, 22009 zone displacement',
    { methods: ['putPage', 'listPages'] }, async engine => {
      await seedOne(engine);
      const expected: Record<string, string> = {
        '\u00A02026-01-01T00:00:00Z': '22007',
        '\u00852026-01-01T00:00:00Z': '22007',
        '\uFEFF2026-01-01T00:00:00Z': '22007',
        '2026-01-01T00:00:00Z\u00A0': '22007',
        '2026-01-01\u00A0': '22007',
        '2026-01-01T00:00:00+0:5:3:0': '22007',
        '2026-01-01T00:00:00+05:30:5x': '22007',
        '2026-01-01T00:00:00ZZ': '22007',
        'garbage': '22007',
        '2026-01': '22007',
        '0000-01-01': '22008',
        '0000-01-01T00:00:00Z': '22008',
        '2026-02-30T00:00:00Z': '22008',
        '2026-13-01': '22008',
        '2026-01-01T24:00:01Z': '22008',
        '2026-01-01T00:60:00Z': '22008',
        '2026-01-01T00:00:61Z': '22008',
        '294277-01-01T00:00:00Z': '22008',
        '2026-01-01T00:00:00+16:00': '22009',
        '2026-01-01T00:00:00+05:60': '22009',
        '2026-01-01T00:00:00+05:30:60': '22009',
        '2026-01-01T00:00:00+053015': '22009',
        '2026-13-01T00:00:00+16:00': '22009',
        '2026-01-01T25:00:00+16:00': '22008',
      };
      const got: Record<string, { updated_after: string; keyset: string }> = {};
      for (const text of Object.keys(expected)) {
        got[text] = {
          updated_after: await outcome(engine, { updated_after: text }),
          keyset: await outcome(engine, { updatedAfterKeyset: { updatedAt: text, slug: '' } }),
        };
      }
      expect(got).toEqual(Object.fromEntries(Object.entries(expected).map(([text, code]) => [text, { updated_after: code, keyset: code }])));
      return got;
    });

  parityTest('listPages adds no filter for an empty updated_after, refuses an empty keyset time, and reads a NUL byte only in the bound the statement uses',
    { methods: ['putPage', 'listPages'] }, async engine => {
      await seedOne(engine);
      const keyset = { updatedAt: '2020-01-01T00:00:00Z', slug: '' };
      const got = {
        emptyAfter: await outcome(engine, { updated_after: '' }),
        emptyKeyset: await outcome(engine, { updatedAfterKeyset: { updatedAt: '', slug: '' } }),
        unusedAfterBesideKeyset: await outcome(engine, { updated_after: 'bad\0', updatedAfterKeyset: keyset }),
        unusedEmptyAfterBesideKeyset: await outcome(engine, { updated_after: '', updatedAfterKeyset: keyset }),
        usedAfter: await outcome(engine, { updated_after: 'bad\0' }),
        usedKeyset: await outcome(engine, { updatedAfterKeyset: { updatedAt: 'bad\0', slug: '' } }),
        usedKeysetSlug: await outcome(engine, { updated_after: '2020-01-01T00:00:00Z', updatedAfterKeyset: { updatedAt: '2020-01-01T00:00:00Z', slug: 'a\0' } }),
      };
      expect(got).toEqual({
        emptyAfter: 'listed:notes/time-bound-a',
        emptyKeyset: '22007',
        unusedAfterBesideKeyset: 'listed:notes/time-bound-a',
        unusedEmptyAfterBesideKeyset: 'listed:notes/time-bound-a',
        usedAfter: '22021',
        usedKeyset: '22021',
        usedKeysetSlug: '22021',
      });
      return got;
    });
});
