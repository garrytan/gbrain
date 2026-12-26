/** Editing an event page through putPage keeps its date-index row (getTimelineForDate) in step. */
import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';

let engine: PGLiteEngine;
const EVENT = 'life/events/2026-01-01-abcd1234';

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  await engine.putPage('meetings/demo', { type: 'meeting', title: 'Demo', compiled_truth: 'Demo meeting.' });
  await engine.putPage(EVENT, { type: 'event', title: 'Approved release', compiled_truth: 'Approved release',
    frontmatter: { event: { when: '2026-01-01', what: 'Approved release', kind: 'decision' }, event_date: '2026-01-01' } });
  await engine.upsertEventProjection({ depthSlug: 'meetings/demo', eventSlug: EVENT, date: '2026-01-01', summary: 'Approved release' });
});
afterAll(async () => { await engine.disconnect(); });

const edit = (day: string) => engine.putPage(EVENT, { type: 'event', title: 'Proposed release', compiled_truth: 'Proposed release',
  frontmatter: { event: { when: day, what: 'Proposed release', kind: 'decision' }, event_date: day } });

describe('event page edit', () => {
  test('summary and day follow the edit, once, with the same event', async () => {
    await edit('2026-01-01');
    expect((await engine.getTimelineForDate('2026-01-01')).map(r => r.summary)).toEqual(['Proposed release']);
    await edit('2026-01-02');
    await edit('2026-01-02');
    expect(await engine.getTimelineForDate('2026-01-01')).toEqual([]);
    const rows = await engine.getTimelineForDate('2026-01-02');
    expect(rows.map(r => [r.summary, r.event_slug])).toEqual([['Proposed release', EVENT]]);
  });
});
