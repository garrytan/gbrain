/**
 * Chronicle reads at the edges of the date range and of the JSON number text.
 *
 * Protects: (1) `getTimelineForDate(date, { week: true })` for a week that ends in year 10000 still holds the entries
 * of its year-9999 days (engine-sql/timeline.ts compares real dates; the Rust store compared the five-digit upper day
 * as text cut to ten bytes, which sorts before every year-9999 date); (2) an event whose `frontmatter.event.kind` is
 * a JSON number reads that kind in jsonb text (`1.5e-7` is `0.00000015`, `1e21` has all its digits), so `getSince`
 * with `kind` set to that text finds it, as it does through `frontmatter->'event'->>'kind'`.
 * Regression it catches: an upper bound formatted and compared as text; a number formatted with the host's exponent
 * notation instead of the numeric text Postgres gives jsonb.
 * Not covered elsewhere: timeline.test.ts and timeline-reads.test.ts use dates of 2026 and string kinds.
 */
import { describe, expect } from 'bun:test';
import type { PageInput } from '../../src/core/types.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { parityArms } from './harness.ts';

const { parityTest } = parityArms(testBackends());

function page(title: string, extra: Partial<PageInput> = {}): PageInput {
  return { type: 'note', title, compiled_truth: `${title} body`, timeline: '', ...extra };
}

describe('engine parity: chronicle reads at extreme values', () => {
  parityTest('getTimelineForDate week holds the year-9999 days of a week that ends in year 10000', {
    methods: ['putPage', 'addTimelineEntry', 'getTimelineForDate'],
  }, async (engine) => {
    await engine.putPage('people/last-week', page('Last Week', { type: 'person' }));
    await engine.addTimelineEntry('people/last-week', { date: '9999-12-31', summary: 'last day' });
    await engine.addTimelineEntry('people/last-week', { date: '9999-12-27', summary: 'monday' });
    await engine.addTimelineEntry('people/last-week', { date: '9999-12-26', summary: 'sunday before' });
    const summaries = async (date: string, week: boolean) => (await engine.getTimelineForDate(date, { week })).map(r => `${r.date} ${r.summary}`);
    const out = {
      day: await summaries('9999-12-31', false),
      week: await summaries('9999-12-31', true),
      weekFromMonday: await summaries('9999-12-27', true),
      weekBefore: await summaries('9999-12-26', true),
    };
    expect(out.week).toEqual(['9999-12-27 monday', '9999-12-31 last day']);
    return out;
  });

  parityTest('getSince reads a numeric event kind in jsonb numeric text', {
    methods: ['putPage', 'upsertEventProjection', 'getSince'],
  }, async (engine) => {
    await engine.putPage('people/numbers', page('Numbers', { type: 'person' }));
    const kinds: Array<[string, unknown]> = [
      ['small', 1.5e-7], ['big', 1e21], ['whole', 42], ['fraction', 0.5], ['negative', -2.5e-10], ['text', 'meeting'],
    ];
    for (const [name, kind] of kinds) {
      const eventSlug = `life/events/2026-05-01-${name}`;
      await engine.putPage(eventSlug, page(`Event ${name}`, { type: 'event', frontmatter: { event: { kind } } }));
      await engine.upsertEventProjection({ depthSlug: 'people/numbers', eventSlug, date: '2026-05-01', summary: `event ${name}`, detail: '' });
    }
    const summaries = async (kind?: string) => (await engine.getSince('2026-01-01', kind === undefined ? {} : { kind })).map(r => r.summary).sort();
    const out = {
      all: await summaries(),
      small: await summaries('0.00000015'),
      smallExponent: await summaries('1.5e-7'),
      big: await summaries('1000000000000000000000'),
      whole: await summaries('42'),
      fraction: await summaries('0.5'),
      negative: await summaries('-0.00000000025'),
      text: await summaries('meeting'),
    };
    expect(out.small).toEqual(['event small']);
    expect(out.smallExponent).toEqual([]);
    return out;
  });
});
