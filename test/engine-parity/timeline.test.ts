/**
 * BrainEngine parity — timeline family (timeline entries, Life Chronicle date
 * reads, event projections) and the per-entity ontology that rides `facts`.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: every timeline write/read and every ontology merge/read
 *    returns the same observable result on every engine arm (PGLite always;
 *    Postgres with DATABASE_URL; a Rust arm later through
 *    test/engine-parity/harness.ts).
 *  - Regression: an engine that drifts on timeline dedup, date-window
 *    filtering, intra-day ordering, "on this day" / last-seen date math,
 *    event-projection upsert, or ontology supersession and conflict
 *    detection — the reads behind `gbrain timeline`, the chronicle and
 *    "what do I know about X".
 *  - Why existing coverage misses it: test/e2e/engine-parity.test.ts skips
 *    entirely without Postgres and covers only getTimeline windows; the
 *    chronicle/ontology unit tests run on PGLite alone.
 *  - Seam: none. Real engines, typed methods only (no executeRaw: D18).
 *    Entry ids and page ids are never returned.
 */
import { describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { ChronicleTimelineRow, OntologyConflict } from '../../src/core/types.ts';
import { createSource, parityArms, pick, resetArm, sorted } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { loadRustArmAddon, newRustBrain, removeBrainDir, rustArmRequested } from './rust-arm.ts';

const { parityTest, arms } = parityArms(testBackends());

const ENTRY_KEYS = ['date', 'source', 'summary', 'detail'] as const;
const CHRONICLE_KEYS = ['date', 'summary', 'detail', 'source', 'page_slug', 'event_slug', 'effective_date', 'kind'] as const;
const chronicle = (rows: ChronicleTimelineRow[]) => rows.map((r) => pick(r, CHRONICLE_KEYS));

async function putPlain(engine: BrainEngine, slug: string, opts?: { sourceId?: string }) {
  return engine.putPage(slug, { type: 'note', title: slug, compiled_truth: `${slug} body`, timeline: '' }, opts);
}

/** An event page the chronicle reads order by its effective_date. */
async function putEvent(engine: BrainEngine, slug: string, effective: string, event: { kind: string; who?: string[] }, opts?: { sourceId?: string }) {
  return engine.putPage(slug, {
    type: 'event', title: slug, compiled_truth: `${slug} body`, timeline: '',
    frontmatter: { event },
    effective_date: new Date(effective), effective_date_source: 'event_date',
  }, opts);
}

/** The page's own timeline rows with their ids, event projections left out (the engine hands them out through getTimeline). */
async function storedTimelineRows(engine: BrainEngine, slug: string) {
  return (await engine.getTimeline(slug)).filter((e) => e.summary !== 'Event row').map((e) => ({ id: Number(e.id), date: (e.date as unknown) instanceof Date ? (e.date as unknown as Date).toISOString().slice(0, 10) : String(e.date), source: e.source, summary: e.summary, detail: e.detail }));
}

/** Depth pages + three events across three days; projections via upsertEventProjection. */
async function seedChronicle(engine: BrainEngine) {
  await putPlain(engine, 'life/diary/2026-06-18');
  await putPlain(engine, 'life/diary/2026-06-20');
  await putEvent(engine, 'life/events/2026-06-18-001', '2026-06-18T09:00:00Z', { kind: 'meeting', who: ['people/sarah-chen'] });
  await putEvent(engine, 'life/events/2026-06-18-002', '2026-06-18T15:00:00Z', { kind: 'commitment', who: ['people/sarah-chen'] });
  await putEvent(engine, 'life/events/2026-06-20-001', '2026-06-20T10:00:00Z', { kind: 'meeting', who: ['people/bob-jones'] });
  // Insert the later event first: reads must still order by effective_date.
  await engine.upsertEventProjection({ depthSlug: 'life/diary/2026-06-18', eventSlug: 'life/events/2026-06-18-002', date: '2026-06-18', summary: 'Promised the deck', detail: 'd2' });
  await engine.upsertEventProjection({ depthSlug: 'life/diary/2026-06-18', eventSlug: 'life/events/2026-06-18-001', date: '2026-06-18', summary: 'Met Sarah', detail: 'd1' });
  await engine.upsertEventProjection({ depthSlug: 'life/diary/2026-06-20', eventSlug: 'life/events/2026-06-20-001', date: '2026-06-20', summary: 'Call with Bob', detail: 'd3' });
}

// SQL keeps master's session-zone contract. Rust has a fixed UTC session (no
// SQL session settings), so compare its served reads with the SQL UTC answers.
// This plain test must fail on any refusal, rather than tally it as a stop.
test('chronicle session-zone restoration preserves SQL output and served Rust UTC parity', async () => {
  const utcAnswers: unknown[] = [];
  expect(arms().length).toBeGreaterThan(0);
  const dayIn = (zone: string) => new Intl.DateTimeFormat('en-CA', {
    timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date());
  for (const arm of arms()) {
    await resetArm(arm);
    const engine = arm.engine;
    const entity = 'people/zone-example';
    const event = 'life/events/zone-midnight';
    const todayEntity = 'people/zone-today';
    const ahead = dayIn('Pacific/Kiritimati');
    const behind = dayIn('Pacific/Pago_Pago');
    const utc = dayIn('UTC');
    const prior = (day: string) => `${Number(day.slice(0, 4)) - (day.endsWith('02-29') ? 4 : 1)}${day.slice(4)}`;
    await putPlain(engine, entity);
    await putEvent(engine, event, '2026-07-01T00:00:00Z', { kind: 'meeting', who: [entity] });
    await engine.addTimelineEntry(entity, { date: '2026-07-01', summary: 'Plain midnight' });
    // Same instant in UTC: the later projection id wins the last-seen tie.
    await engine.upsertEventProjection({ depthSlug: entity, eventSlug: event, date: '2026-07-01', summary: 'Event midnight' });
    await putPlain(engine, todayEntity);
    for (const day of new Set([ahead, behind, utc])) {
      await engine.addTimelineEntry(todayEntity, { date: day, summary: `Today ${day}` });
      await engine.addTimelineEntry(todayEntity, { date: prior(day), summary: `Anniversary ${day}` });
    }
    const read = async (reader: BrainEngine, zone: string) => {
      const localDay = dayIn(zone);
      const rows = await reader.getTimelineForDate('2026-07-01');
      const since = await reader.getSince('2026-07-01', { kind: 'meeting' });
      const anniversary = (await reader.getOnThisDay({ date: '2027-07-01' })).filter(r => r.page_slug === entity);
      const lastSeen = await reader.getLastSeen(entity, { asof: '2026-07-01' });
      const today = await reader.getLastSeen(todayEntity);
      const onThisDay = (await reader.getOnThisDay()).filter(r => r.page_slug === todayEntity).map(r => r.summary);
      const expectedText = zone === 'America/Los_Angeles' ? '2026-06-30 17:00:00-07' : '2026-07-01 00:00:00+00';
      const expectedOrder = zone === 'America/Los_Angeles' ? ['Event midnight', 'Plain midnight'] : ['Plain midnight', 'Event midnight'];
      expect({ backend: arm.backend, zone, summaries: rows.map(r => r.summary) }).toEqual({ backend: arm.backend, zone, summaries: expectedOrder });
      expect(rows.find(r => r.event_slug === event)?.effective_date).toBe(expectedText);
      expect(since.map(r => r.effective_date)).toEqual([expectedText]);
      expect(anniversary.find(r => r.event_slug === event)?.effective_date).toBe(expectedText);
      expect(lastSeen.last_event_slug).toBe(zone === 'America/Los_Angeles' ? null : event);
      expect(today.last_date).toBe(localDay);
      expect(onThisDay).toEqual([`Anniversary ${localDay}`]);
      return { rows: chronicle(rows), since: chronicle(since), anniversary: chronicle(anniversary), lastSeen, today, onThisDay };
    };
    if (arm.backend === 'rust') {
      utcAnswers.push(await read(engine, 'UTC'));
    } else {
      for (const zone of ['UTC', 'America/Los_Angeles', 'Pacific/Kiritimati', 'Pacific/Pago_Pago']) {
        await engine.transaction(async tx => {
          // Test setup only: settings stay on the transaction's single connection.
          await tx.executeRaw("SELECT set_config('TimeZone', $1, true)", [zone]);
          // The extreme zones exercise only current_date, not timestamp formatting.
          if (zone === 'Pacific/Kiritimati' || zone === 'Pacific/Pago_Pago') {
            expect((await tx.getLastSeen(todayEntity)).last_date).toBe(dayIn(zone));
            expect((await tx.getOnThisDay()).filter(r => r.page_slug === todayEntity).map(r => r.summary)).toEqual([`Anniversary ${dayIn(zone)}`]);
          } else {
            const answer = await read(tx, zone);
            if (zone === 'UTC') utcAnswers.push(answer);
          }
        });
      }
    }
  }
  expect(utcAnswers).toHaveLength(arms().length);
  for (const answer of utcAnswers) expect(answer).toEqual(utcAnswers[0]);
}, 120_000);

// The master file has eleven scenarios per SQL backend: these nine behavior
// contracts plus two SQL-only infrastructure tests. Keep that file unchanged.
const masterContracts = ['stored day near midnight', 'ISO weeks across DST', 'UTC event text and ordering',
  'since date and event kind', 'Feb 29 anniversaries', 'last seen matching and day math',
  'UTC current date defaults', 'date maps and millisecond precision', 'batch dates and atomic rejection'];
for (const [index, name] of masterContracts.entries()) test(`master timeline contract: ${name}`, async () => {
  const answers: unknown[] = [];
  for (const arm of arms()) {
    await resetArm(arm);
    const e = arm.engine;
    const person = 'people/alice-example';
    const meeting = 'meetings/dst-sync';
    const early = 'life/events/early';
    const late = 'life/events/late';
    const add = (slug: string, date: string, summary = date) => e.addTimelineEntry(slug, { date, summary });
    await putPlain(e, person);
    await putPlain(e, meeting);
    await putPlain(e, 'people/al_ice-example');
    await putEvent(e, early, '2026-03-08T05:00:00Z', { kind: 'meeting', who: [`[[${person}|Alice]]`, '[[people/alXice-example]]'] });
    await putEvent(e, late, '2026-03-08T10:30:00Z', { kind: 'call', who: [person] });
    for (const [date, summary, event] of [['2026-03-08', 'Plain', null], ['2026-03-08', 'Early', early], ['2026-03-08', 'Late', late]] as const) {
      if (event) await e.upsertEventProjection({ depthSlug: meeting, eventSlug: event, date, summary });
      else await add(meeting, date, summary);
    }
    let answer: unknown;
    if (index === 0) {
      await putEvent(e, 'life/events/midnight', '2026-07-01T00:00:00Z', { kind: 'meeting' });
      await e.upsertEventProjection({ depthSlug: meeting, eventSlug: 'life/events/midnight', date: '2026-07-01', summary: 'Midnight' });
      await add(person, '2026-06-30', 'June');
      answer = await Promise.all(['2026-06-30', '2026-07-01'].map(async day => (await e.getTimelineForDate(day)).map(r => [r.date, r.summary])));
      expect(answer).toEqual([[['2026-06-30', 'June']], [['2026-07-01', 'Midnight']]]);
    } else if (index === 1) {
      const dates = ['2026-03-02', '2026-03-09', '2026-08-31', '2026-09-06', '2026-09-07', '2026-11-01', '2026-11-02', '2024-02-29'];
      for (const date of dates) await add(meeting, date);
      answer = await Promise.all(['2026-03-08', ...dates.slice(1)].map(async day => [...new Set((await e.getTimelineForDate(day, { week: true })).map(r => r.date))].sort()));
      expect(answer).toEqual([['2026-03-02', '2026-03-08'], ['2026-03-09'], ['2026-08-31', '2026-09-06'], ['2026-08-31', '2026-09-06'], ['2026-09-07'], ['2026-11-01'], ['2026-11-02'], ['2024-02-29']]);
    } else if (index === 2) {
      answer = (await e.getTimelineForDate('2026-03-08')).map(r => [r.summary, r.effective_date]);
      expect(answer).toEqual([['Plain', null], ['Early', '2026-03-08 05:00:00+00'], ['Late', '2026-03-08 10:30:00+00']]);
    } else if (index === 3) {
      await add(meeting, '2026-11-01'); await add(meeting, '2026-11-02');
      answer = { all: (await e.getSince('2026-11-01')).map(r => r.date), meeting: (await e.getSince('2026-03-08', { kind: 'meeting' })).map(r => r.event_slug) };
      expect(answer).toEqual({ all: ['2026-11-01', '2026-11-02'], meeting: [early] });
    } else if (index === 4) {
      for (const date of ['2020-02-29', '2023-03-01', '2024-02-29', '2025-02-28', '2025-03-01', '2028-02-29']) await add(person, date);
      answer = await Promise.all(['2028-02-29', '2032-02-29', '2027-02-28', '2027-03-01', '2025-03-01'].map(async date => (await e.getOnThisDay({ date })).map(r => r.date)));
      expect(answer).toEqual([['2024-02-29', '2020-02-29'], ['2028-02-29', '2024-02-29', '2020-02-29'], ['2025-02-28'], ['2025-03-01', '2023-03-01'], ['2023-03-01']]);
    } else if (index === 5) {
      await add(person, '2024-02-29'); await add(person, '2023-03-01');
      const dst = await e.getLastSeen(person, { asof: '2026-03-09' });
      const leap = await e.getLastSeen(person, { asof: '2024-03-01' });
      const year = await e.getLastSeen(person, { asof: '2024-02-28' });
      const underscore = await e.getLastSeen('people/al_ice-example', { asof: '2026-12-31' });
      expect([dst.last_event_slug, dst.days_ago, leap.days_ago, year.days_ago, underscore.last_date]).toEqual([late, 1, 1, 364, null]);
      await putEvent(e, 'life/events/tie', '2026-07-01T00:00:00Z', { kind: 'meeting', who: [`[[${person}]]`] });
      await add(person, '2026-07-01');
      await e.upsertEventProjection({ depthSlug: meeting, eventSlug: 'life/events/tie', date: '2026-07-01', summary: 'Tie' });
      const tie = await e.getLastSeen(person, { asof: '2026-07-01' });
      expect(tie.last_event_slug).toBe('life/events/tie');
      answer = { dst, leap, year, underscore, tie };
    } else if (index === 6) {
      const today = new Date().toISOString().slice(0, 10);
      const prior = `${Number(today.slice(0, 4)) - (today.endsWith('02-29') ? 4 : 1)}${today.slice(4)}`;
      await add(person, today, 'Today'); await add(person, prior, 'Anniversary');
      answer = { last: await e.getLastSeen(person), anniversaries: (await e.getOnThisDay()).map(r => r.summary) };
      expect(answer).toEqual({ last: { entity_slug: person, last_date: today, last_event_slug: null, days_ago: 0 }, anniversaries: ['Anniversary'] });
    } else if (index === 7) {
      await createSource(e, arm.backend, 'other');
      for (const [slug, sourceId, effective, updated, deleted] of [
        ['dates/leap', 'default', '2024-02-29T23:30:00-08:00', '2026-02-01T00:00:00Z', false],
        ['dates/fallback', 'default', null, '2026-03-08T09:59:59.999Z', false],
        ['dates/micros', 'default', '2026-03-08T10:00:00.123456Z', '2026-01-01T00:00:00Z', false],
        ['dates/deleted', 'default', '2026-01-05T00:00:00Z', '2026-01-01T00:00:00Z', true],
        ['dates/dup', 'default', null, '2026-04-01T00:00:00Z', false],
        ['dates/dup', 'other', null, '2026-05-01T00:00:00Z', false],
      ] as const) {
        // Fixture conversion only: native page writes require Z, but the read
        // must return the same instant as master's offset-timestamp fixture.
        const pinned = effective?.endsWith('-08:00') ? new Date(effective).toISOString() : effective;
        const page = await e.putPage(slug, { type: 'note', title: slug, compiled_truth: '', timeline: '', effective_date: pinned === null ? null : new Date(pinned) }, { sourceId });
        if (deleted) await e.softDeletePage(slug, { sourceId });
        await e.restorePageUpdatedAt(Number(page.id), String(BigInt(Date.parse(updated)) * 1000n));
      }
      const iso = (map: Map<string, Date>) => Object.fromEntries([...map].sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, v.toISOString()]));
      const refs = ['leap', 'fallback', 'micros', 'deleted', 'missing'].map(s => ({ slug: `dates/${s}`, source_id: 'default' }));
      refs.push({ slug: 'dates/dup', source_id: 'other' });
      answer = { effective: iso(await e.getEffectiveDates(refs)), timestamps: iso(await e.getPageTimestamps(['dates/leap', 'dates/fallback', 'dates/missing'])), dup: (await e.getPageTimestamps(['dates/dup'])).size };
      expect(answer).toEqual({ effective: { 'default::dates/deleted': '2026-01-05T00:00:00.000Z', 'default::dates/fallback': '2026-03-08T09:59:59.999Z', 'default::dates/leap': '2024-03-01T07:30:00.000Z', 'default::dates/micros': '2026-03-08T10:00:00.123Z', 'other::dates/dup': '2026-05-01T00:00:00.000Z' }, timestamps: { 'dates/fallback': '2026-03-08T09:59:59.999Z', 'dates/leap': '2026-02-01T00:00:00.000Z' }, dup: 1 });
    } else {
      await createSource(e, arm.backend, 'other'); await putPlain(e, 'batch/a'); await putPlain(e, 'batch/gone');
      await e.putPage('batch/a', { type: 'note', title: 'Other', compiled_truth: '', timeline: '' }, { sourceId: 'other' });
      await e.softDeletePage('batch/gone');
      const batch = [{ slug: 'batch/a', date: '2026-03-08', summary: 'same', source: 's1' }, { slug: 'batch/a', date: '2026-03-08', summary: 'same', source: 's1' }, { slug: 'batch/a', date: '2026-03-08', summary: 'same', source: 's2' }, { slug: 'batch/a', date: '2026-03-08', summary: 'same', source: 's1', source_id: 'other' }, { slug: 'batch/missing', date: '2026-03-08', summary: 'dropped' }, { slug: 'batch/gone', date: '2026-03-08', summary: 'dropped' }];
      const counts = [await e.addTimelineEntriesBatch([]), await e.addTimelineEntriesBatch(batch), await e.addTimelineEntriesBatch(batch), await e.addTimelineEntriesBatch([{ slug: 'batch/a', date: '2026-03-08T23:30:00-08:00', summary: 'Offset' }, { slug: 'batch/a', date: new Date('2026-03-09T04:00:00Z') as never, summary: 'Date' }, { slug: 'batch/a', date: '2024-02-29', summary: 'Leap' }])];
      await expect(e.addTimelineEntriesBatch([{ slug: 'batch/a', date: '2026-03-10', summary: 'No partial write' }, { slug: 'batch/a', date: '2025-02-29', summary: 'Invalid' }])).rejects.toThrow(/out of range/);
      const day = (value: unknown) => value instanceof Date ? value.toISOString().slice(0, 10) : String(value);
      const rows = (await e.getTimeline('batch/a', { sourceId: 'default' })).map(r => [day(r.date), r.summary, r.source]);
      const other = (await e.getTimeline('batch/a', { sourceId: 'other' })).map(r => [day(r.date), r.summary, r.source]);
      expect(counts).toEqual([0, 3, 0, 3]);
      expect(rows).toEqual([['2026-03-09', 'Date', ''], ['2026-03-08', 'Offset', ''], ['2026-03-08', 'same', 's2'], ['2026-03-08', 'same', 's1'], ['2024-02-29', 'Leap', '']]);
      expect(other).toEqual([['2026-03-08', 'same', 's1']]);
      expect(await e.getTimeline('batch/gone')).toEqual([]);
      answer = { counts, rows, other };
    }
    answers.push(answer);
  }
  expect(answers.length).toBeGreaterThan(0);
  for (const answer of answers) expect(answer).toEqual(answers[0]);
}, 120_000);

test('Rust timeline uses UTC only; non-UTC session zones refuse', async () => {
  if (!rustArmRequested()) return;
  await loadRustArmAddon();
  const { engine, dir } = newRustBrain();
  try {
    await engine.connect({ engine: 'rust', database_path: dir });
    await expect(engine.executeRaw("SET TIME ZONE 'America/Los_Angeles'")).rejects.toMatchObject({ code: 'engine_capability_missing' });
    await expect(engine.executeRaw("SELECT set_config('TimeZone', $1, false)", ['Pacific/Kiritimati'])).rejects.toMatchObject({ code: 'engine_capability_missing' });
  } finally { await engine.disconnect(); removeBrainDir(dir); }
});

test('Rust connect refuses an explicit non-UTC timezone instead of ignoring it', async () => {
  if (!rustArmRequested()) return;
  await loadRustArmAddon();
  const urls = ['-cTimeZone=America/Los_Angeles', '-c TimeZone=America/Los_Angeles',
    '--timezone=America/Los_Angeles', 'TimeZone=America/Los_Angeles', "-c TimeZone='America/Los_Angeles'"]
    .map(options => ({ database_url: `postgresql://localhost/unused?options=${encodeURIComponent(options)}` }));
  for (const settings of [{ timezone: 'America/Los_Angeles' }, { timeZone: 'America/Los_Angeles' },
    { TimeZone: 'America/Los_Angeles' }, { database_url: 'postgresql://localhost/unused?TimeZone=America%2FLos_Angeles' }, ...urls]) {
    const { engine, dir } = newRustBrain();
    try {
      await expect(engine.connect({ engine: 'rust', database_path: dir, ...settings })).rejects.toMatchObject({ code: 'engine_capability_missing' });
      expect(engine.connected).toBe(false);
    } finally { await engine.disconnect(); removeBrainDir(dir); }
  }
  const { engine, dir } = newRustBrain();
  try {
    await engine.connect({ engine: 'rust', database_path: dir, ...{ timezone: 'UTC' } });
    expect(engine.connected).toBe(true);
    await expect(engine.connect({ engine: 'rust', ...{ timezone: 'America/Los_Angeles' } })).rejects.toMatchObject({ code: 'engine_capability_missing' });
    expect(engine.connected).toBe(true);
    await engine.disconnect();
    await engine.connect({ engine: 'rust', database_url: 'postgresql://localhost/unused?options=-cTimeZone%3DUTC' });
    expect(engine.connected).toBe(true);
  } finally { await engine.disconnect(); removeBrainDir(dir); }
});

describe('engine parity: timeline entries', () => {
  parityTest(
    'addTimelineEntry inserts, dedups on (date, summary) and reports whether a row was written',
    { methods: ['addTimelineEntry', 'getTimeline', 'putPage'] },
    async (engine) => {
      await putPlain(engine, 'people/alice');
      const first = await engine.addTimelineEntry('people/alice', { date: '2026-01-02', source: 'cal', summary: 'Joined Acme', detail: 'day one' });
      const dup = await engine.addTimelineEntry('people/alice', { date: '2026-01-02', source: 'cal', summary: 'Joined Acme', detail: 'day one' });
      const later = await engine.addTimelineEntry('people/alice', { date: '2026-03-04', summary: 'Promoted' });
      await engine.addTimelineEntry('people/alice', { date: '2025-12-31', source: 'note', summary: 'Interviewed', detail: 'phone screen' });
      expect(first).toBe(true);
      expect(dup).toBe(false);
      expect(later).toBe(true);
      let missingPage = 'no error';
      try {
        await engine.addTimelineEntry('people/nobody', { date: '2026-01-01', summary: 'ghost' });
      } catch (error) {
        missingPage = 'threw';
      }
      expect(missingPage).toBe('threw');
      const skipped = await engine.addTimelineEntry('people/nobody', { date: '2026-01-01', summary: 'ghost' }, { skipExistenceCheck: true });
      const entries = (await engine.getTimeline('people/alice')).map((e) => pick(e, ENTRY_KEYS));
      return { first, dup, later, missingPage, skipped, entries };
    },
  );

  parityTest(
    'getTimeline orders newest first and applies limit and the after/before window',
    { methods: ['getTimeline', 'addTimelineEntry', 'putPage'] },
    async (engine) => {
      await putPlain(engine, 'people/bob');
      for (const [date, summary] of [['2026-01-10', 'jan'], ['2026-02-10', 'feb'], ['2026-03-10', 'mar'], ['2026-04-10', 'apr']]) {
        await engine.addTimelineEntry('people/bob', { date: date!, summary: summary! });
      }
      const summaries = async (opts?: Parameters<BrainEngine['getTimeline']>[1]) => (await engine.getTimeline('people/bob', opts)).map((e) => e.summary);
      const all = await summaries();
      const limited = await summaries({ limit: 2 });
      const after = await summaries({ after: '2026-02-10' });
      const before = await summaries({ before: '2026-03-10' });
      const window = await summaries({ after: '2026-01-15', before: '2026-04-01' });
      const missing = await summaries({ sourceId: 'no-such-source' });
      expect(missing).toEqual([]);
      expect(await engine.getTimeline('people/nobody')).toEqual([]);
      return { all, limited, after, before, window, missing };
    },
  );

  parityTest(
    'addTimelineEntriesBatch counts inserted rows, drops missing pages and replays as no-ops',
    { methods: ['addTimelineEntriesBatch', 'getTimeline', 'putPage'] },
    async (engine, backend) => {
      await createSource(engine, backend, 'alt');
      await putPlain(engine, 'batch/one');
      await putPlain(engine, 'batch/two');
      await putPlain(engine, 'batch/one', { sourceId: 'alt' });
      const batch = [
        { slug: 'batch/one', date: '2026-05-01', summary: 'one-a', detail: 'x', source: 'import' },
        { slug: 'batch/one', date: '2026-05-02', summary: 'one-b' },
        { slug: 'batch/two', date: '2026-05-01', summary: 'two-a' },
        { slug: 'batch/missing', date: '2026-05-01', summary: 'ghost' },
        { slug: 'batch/one', date: '2026-05-03', summary: 'alt-only', source_id: 'alt' },
      ];
      const first = await engine.addTimelineEntriesBatch(batch);
      const replay = await engine.addTimelineEntriesBatch(batch);
      const empty = await engine.addTimelineEntriesBatch([]);
      expect(first).toBe(4);
      expect(replay).toBe(0);
      const one = (await engine.getTimeline('batch/one', { sourceId: 'default' })).map((e) => pick(e, ENTRY_KEYS));
      const alt = (await engine.getTimeline('batch/one', { sourceId: 'alt' })).map((e) => e.summary);
      const two = (await engine.getTimeline('batch/two')).map((e) => e.summary);
      return { first, replay, empty, one, alt, two };
    },
  );

  parityTest(
    'removeTimelineRows deletes only the rows that still match field for field, never an event projection or another page, and reports each deleted date',
    { methods: ['removeTimelineRows', 'getTimeline', 'addTimelineEntry', 'upsertEventProjection', 'putPage', 'getPage'] },
    async (engine) => {
      await putPlain(engine, 'people/prune');
      await putPlain(engine, 'people/prune-other');
      await putEvent(engine, 'life/events/2026-07-01-001', '2026-07-01T09:00:00Z', { kind: 'meeting' });
      const pageId = Number((await engine.getPage('people/prune'))!.id);
      const otherId = Number((await engine.getPage('people/prune-other'))!.id);
      await engine.addTimelineEntry('people/prune', { date: '2026-01-02', source: 'cal', summary: 'drop me', detail: 'd1' });
      await engine.addTimelineEntry('people/prune', { date: '2026-02-03', source: 'cal', summary: 'edited since', detail: 'old text' });
      await engine.addTimelineEntry('people/prune', { date: '2026-03-04', source: 'note', summary: 'dropped but not removed', detail: '' });
      await engine.addTimelineEntry('people/prune', { date: '2026-04-05', source: 'note', summary: 'null source', detail: 'd4' });
      await engine.addTimelineEntry('people/prune', { date: '2026-05-06', source: 'note', summary: 'keep me', detail: 'd5' });
      await engine.addTimelineEntry('people/prune-other', { date: '2026-01-02', source: 'cal', summary: 'other page', detail: 'o1' });
      await engine.upsertEventProjection({ depthSlug: 'people/prune', eventSlug: 'life/events/2026-07-01-001', date: '2026-07-01', summary: 'Event row', detail: 'e1' });
      const stored = async (slug: string) => await storedTimelineRows(engine, slug);
      const idOf = async (slug: string, summary: string) => (await stored(slug)).find((r) => r.summary === summary)!.id;
      const event = (await engine.getTimeline('people/prune')).find((e) => e.summary === 'Event row')!;
      const row = async (summary: string, over: Record<string, unknown> = {}) => {
        const found = (await stored('people/prune')).find((r) => r.summary === summary)!;
        return { id: found.id, date: found.date, source: found.source, summary: found.summary, detail: found.detail ?? '', removed: false, ...over };
      };
      const attempt = await engine.removeTimelineRows(pageId, [
        await row('drop me', { removed: true }),
        await row('edited since', { detail: 'older text', removed: true }),
        await row('dropped but not removed'),
        await row('null source', { source: null }),
        { id: Number(event.id), date: '2026-07-01', source: event.source, summary: 'Event row', detail: 'e1', removed: true },
        { id: await idOf('people/prune-other', 'other page'), date: '2026-01-02', source: 'cal', summary: 'other page', detail: 'o1', removed: true },
        { id: 987654, date: '2026-01-02', source: 'cal', summary: 'never stored', detail: '', removed: true },
      ] as never);
      const left = async () => ({
        rows: (await stored('people/prune')).map((r) => r.summary).sort(),
        other: (await stored('people/prune-other')).map((r) => r.summary),
        event: (await engine.getTimeline('people/prune')).filter((e) => e.summary === 'Event row').length,
      });
      const afterAttempt = await left();
      const none = await engine.removeTimelineRows(pageId, []);
      const wrongPage = await engine.removeTimelineRows(otherId, [await row('keep me', { removed: true })]);
      // A removed row frees its dedup slot: the same entry can be added again.
      const readded = await engine.addTimelineEntry('people/prune', { date: '2026-01-02', source: 'cal', summary: 'drop me', detail: 'd1' });
      const duplicated = await engine.removeTimelineRows(pageId, [await row('keep me', { removed: true }), await row('keep me', { removed: true })]);
      // DELETE ... RETURNING has no row order: compare the returned rows in a fixed order.
      const answers = { attempt: [...attempt].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))), afterAttempt, none, wrongPage, readded, duplicated, final: await left() };
      expect(attempt.map((r) => r.date).sort()).toEqual(['2026-01-02', '2026-03-04']);
      expect(afterAttempt.event).toBe(1);
      expect(duplicated).toHaveLength(1);
      return answers;
    },
  );

  parityTest(
    'removeTimelineRows reads dates as dates and keeps the page order of the deleted rows',
    { methods: ['removeTimelineRows', 'getTimeline', 'addTimelineEntry', 'putPage', 'getPage'] },
    async (engine) => {
      await putPlain(engine, 'people/prune-dates');
      const pageId = Number((await engine.getPage('people/prune-dates'))!.id);
      for (const [date, summary] of [['2026-09-03', 'c'], ['2026-09-01', 'a'], ['2026-09-02', 'b']]) {
        await engine.addTimelineEntry('people/prune-dates', { date: date!, source: 's', summary: summary!, detail: summary! });
      }
      const rows = await storedTimelineRows(engine, 'people/prune-dates');
      const byId = [...rows].sort((x, y) => x.id - y.id);
      // The recordset gives the date as another spelling Postgres casts to the same day, and names the rows out of order.
      const asks = [byId[2]!, byId[0]!, byId[1]!].map((r) => ({ id: r.id, date: r.date.replace(/-/g, '/'), source: r.source, summary: r.summary, detail: r.detail ?? '', removed: r.summary !== 'b' }));
      const removed = await engine.removeTimelineRows(pageId, asks);
      const left = (await storedTimelineRows(engine, 'people/prune-dates')).length;
      expect(left).toBe(0);
      return { removed: removed.map((r) => `${r.date}:${r.removed}`).sort(), left };
    },
  );

  parityTest(
    'updateTimelineDetails rewrites a detail only while the stored one is still the preimage, on the page own rows',
    { methods: ['updateTimelineDetails', 'getTimeline', 'addTimelineEntry', 'upsertEventProjection', 'putPage', 'getPage'] },
    async (engine) => {
      await putPlain(engine, 'people/refresh');
      await putPlain(engine, 'people/refresh-other');
      await putEvent(engine, 'life/events/2026-07-02-001', '2026-07-02T09:00:00Z', { kind: 'meeting' });
      const pageId = Number((await engine.getPage('people/refresh'))!.id);
      for (const [summary, detail] of [['refresh me', 'before'], ['edited since', 'changed'], ['same text', 'same'], ['clear me', 'to clear'], ['first of two', 'twin']]) {
        await engine.addTimelineEntry('people/refresh', { date: '2026-02-03', source: 'cal', summary: summary!, detail: detail! });
      }
      await engine.addTimelineEntry('people/refresh-other', { date: '2026-02-03', source: 'cal', summary: 'other page', detail: 'before' });
      await engine.upsertEventProjection({ depthSlug: 'people/refresh', eventSlug: 'life/events/2026-07-02-001', date: '2026-07-02', summary: 'Event row', detail: 'before' });
      const stored = async (slug: string) => storedTimelineRows(engine, slug);
      const idOf = async (slug: string, summary: string) => (await stored(slug)).find((r) => r.summary === summary)!.id;
      const event = (await engine.getTimeline('people/refresh')).find((e) => e.summary === 'Event row')!;
      await engine.updateTimelineDetails(pageId, [
        { id: await idOf('people/refresh', 'refresh me'), detail: 'before', next: 'after' },
        { id: await idOf('people/refresh', 'edited since'), detail: 'earlier text', next: 'never written' },
        { id: await idOf('people/refresh', 'same text'), detail: 'same', next: 'same' },
        { id: await idOf('people/refresh', 'first of two'), detail: 'twin', next: 'first answer' },
        { id: await idOf('people/refresh', 'first of two'), detail: 'twin', next: 'first answer' },
        { id: await idOf('people/refresh-other', 'other page'), detail: 'before', next: 'moved' },
        { id: Number(event.id), detail: 'before', next: 'moved' },
        { id: 987654, detail: 'before', next: 'moved' },
      ]);
      await engine.updateTimelineDetails(pageId, []);
      const details = async (slug: string) => (await stored(slug)).map((r) => `${r.summary}=${r.detail}`).sort();
      const answers = {
        own: await details('people/refresh'), other: await details('people/refresh-other'),
        event: (await engine.getTimeline('people/refresh')).filter((e) => e.summary === 'Event row').map((e) => e.detail),
      };
      // A refresh that writes the same detail twice in one call, and the entry stays findable by date.
      expect(answers.own).toContain('refresh me=after');
      expect(answers.own).toContain('edited since=changed');
      expect(answers.event).toEqual(['before']);
      expect(answers.other).toEqual(['other page=before']);
      return answers;
    },
  );
});

describe('engine parity: chronicle reads and event projection', () => {
  parityTest(
    'upsertEventProjection updates in place on the same (event, date) and refuses missing pages',
    { methods: ['upsertEventProjection', 'getTimelineForDate', 'putPage'] },
    async (engine, backend) => {
      await createSource(engine, backend, 'alt');
      await putPlain(engine, 'life/diary/2026-06-01');
      await putEvent(engine, 'life/events/2026-06-01-standup', '2026-06-01T09:00:00Z', { kind: 'standup', who: ['people/alice'] });
      const base = { depthSlug: 'life/diary/2026-06-01', eventSlug: 'life/events/2026-06-01-standup', date: '2026-06-01' };
      const first = await engine.upsertEventProjection({ ...base, summary: 'Standup', detail: 'v1' });
      const again = await engine.upsertEventProjection({ ...base, summary: 'Standup (revised)', detail: 'v2' });
      const nextDay = await engine.upsertEventProjection({ ...base, date: '2026-06-02', summary: 'Standup follow-up' });
      const noDepth = await engine.upsertEventProjection({ ...base, depthSlug: 'life/diary/nope', summary: 'x' });
      const noEvent = await engine.upsertEventProjection({ ...base, eventSlug: 'life/events/nope', summary: 'x' });
      const wrongSource = await engine.upsertEventProjection({ ...base, summary: 'x', sourceId: 'alt' });
      expect([first, again, nextDay]).toEqual([{ projected: true }, { projected: true }, { projected: true }]);
      expect([noDepth, noEvent, wrongSource]).toEqual([{ projected: false }, { projected: false }, { projected: false }]);
      const day1 = chronicle(await engine.getTimelineForDate('2026-06-01'));
      const day2 = chronicle(await engine.getTimelineForDate('2026-06-02'));
      expect(day1).toHaveLength(1);
      return { first, again, nextDay, noDepth, noEvent, wrongSource, day1, day2 };
    },
  );

  parityTest(
    'getTimelineForDate returns one day or its ISO week, ordered by event effective_date',
    { methods: ['getTimelineForDate', 'upsertEventProjection', 'putPage'] },
    async (engine) => {
      await seedChronicle(engine);
      const day = chronicle(await engine.getTimelineForDate('2026-06-18'));
      const week = chronicle(await engine.getTimelineForDate('2026-06-18', { week: true }));
      const limited = chronicle(await engine.getTimelineForDate('2026-06-18', { limit: 1 }));
      const empty = await engine.getTimelineForDate('2026-06-19');
      const otherSource = await engine.getTimelineForDate('2026-06-18', { sourceId: 'no-such-source' });
      expect(day.map((r) => r.event_slug)).toEqual(['life/events/2026-06-18-001', 'life/events/2026-06-18-002']);
      expect(week.map((r) => r.date)).toEqual(['2026-06-18', '2026-06-18', '2026-06-20']);
      expect(empty).toEqual([]);
      expect(otherSource).toEqual([]);
      return { day, week, limited, empty, otherSource };
    },
  );

  parityTest(
    'getSince filters by lower-bound date and event kind',
    { methods: ['getSince', 'upsertEventProjection', 'putPage'] },
    async (engine) => {
      await seedChronicle(engine);
      const since19 = chronicle(await engine.getSince('2026-06-19'));
      const since18 = chronicle(await engine.getSince('2026-06-18'));
      const commitments = chronicle(await engine.getSince('2026-06-18', { kind: 'commitment' }));
      const meetings = chronicle(await engine.getSince('2026-06-01', { kind: 'meeting', limit: 1 }));
      const future = await engine.getSince('2030-01-01');
      expect(since19.map((r) => r.event_slug)).toEqual(['life/events/2026-06-20-001']);
      expect(commitments.map((r) => r.event_slug)).toEqual(['life/events/2026-06-18-002']);
      expect(future).toEqual([]);
      return { since19, since18, commitments, meetings, future };
    },
  );

  parityTest(
    'getOnThisDay returns the same month-day from prior years only',
    { methods: ['getOnThisDay', 'addTimelineEntry', 'putPage'] },
    async (engine) => {
      await putPlain(engine, 'life/diary/history');
      for (const [date, summary] of [
        ['2024-06-18', 'two years ago'], ['2025-06-18', 'last year'], ['2026-06-18', 'this year'],
        ['2025-06-19', 'wrong day'], ['2023-06-18', 'three years ago'],
      ]) await engine.addTimelineEntry('life/diary/history', { date: date!, source: 'diary', summary: summary! });
      const rows = chronicle(await engine.getOnThisDay({ date: '2026-06-18' }));
      const limited = chronicle(await engine.getOnThisDay({ date: '2026-06-18', limit: 2 }));
      const otherSource = await engine.getOnThisDay({ date: '2026-06-18', sourceId: 'no-such-source' });
      const noMatch = await engine.getOnThisDay({ date: '2026-12-25' });
      expect(rows.map((r) => r.date)).not.toContain('2026-06-18');
      expect(rows.map((r) => r.date)).not.toContain('2025-06-19');
      expect(otherSource).toEqual([]);
      expect(noMatch).toEqual([]);
      return { rows, limited, otherSource, noMatch };
    },
  );

  parityTest(
    'getOnThisDay serves `week` and `kind` as the SQL engines do, by ignoring them',
    { methods: ['getOnThisDay', 'addTimelineEntry', 'putPage'] },
    async (engine) => {
      // A refusal must fail this case (the harness counts a typed refusal on the Rust arm as a pass).
      try {
        await putPlain(engine, 'life/diary/ignored-options');
        for (const [date, summary] of [['2024-06-18', 'two years ago'], ['2025-06-18', 'last year'], ['2025-06-19', 'wrong day']]) {
          await engine.addTimelineEntry('life/diary/ignored-options', { date: date!, source: 'diary', summary: summary! });
        }
        const plain = chronicle(await engine.getOnThisDay({ date: '2026-06-18' }));
        const week = chronicle(await engine.getOnThisDay({ date: '2026-06-18', week: true } as Parameters<BrainEngine['getOnThisDay']>[0]));
        const kind = chronicle(await engine.getOnThisDay({ date: '2026-06-18', kind: 'meeting' } as Parameters<BrainEngine['getOnThisDay']>[0]));
        const both = chronicle(await engine.getOnThisDay({ date: '2026-06-18', week: true, kind: 'meeting', limit: 1 } as Parameters<BrainEngine['getOnThisDay']>[0]));
        expect(plain.map(r => r.summary).sort()).toEqual(['last year', 'two years ago']);
        expect(week).toEqual(plain);
        expect(kind).toEqual(plain);
        expect(both).toEqual(plain.slice(0, 1));
        return { plain, week, kind, both };
      } catch (error) {
        throw new Error(`getOnThisDay did not serve: ${(error as Error).message}`);
      }
    },
  );

  parityTest(
    'getLastSeen finds an entity via its own page or an event who, bounded by asof',
    { methods: ['getLastSeen', 'upsertEventProjection', 'addTimelineEntry', 'putPage'] },
    async (engine) => {
      await seedChronicle(engine);
      await putPlain(engine, 'people/own-page');
      await engine.addTimelineEntry('people/own-page', { date: '2026-06-10', summary: 'Own entry' });
      const viaEvent = await engine.getLastSeen('people/sarah-chen', { asof: '2026-06-25' });
      const viaOwn = await engine.getLastSeen('people/own-page', { asof: '2026-06-25' });
      const beforeLatest = await engine.getLastSeen('people/bob-jones', { asof: '2026-06-19' });
      const never = await engine.getLastSeen('people/nobody', { asof: '2026-06-25' });
      const otherSource = await engine.getLastSeen('people/sarah-chen', { asof: '2026-06-25', sourceId: 'no-such-source' });
      expect(viaEvent).toEqual({ entity_slug: 'people/sarah-chen', last_date: '2026-06-18', last_event_slug: 'life/events/2026-06-18-002', days_ago: 7 });
      expect(never.last_date).toBeNull();
      expect(never.days_ago).toBeNull();
      return { viaEvent, viaOwn, beforeLatest, never, otherSource };
    },
  );
});

describe('engine parity: ontology', () => {
  const SARAH = 'people/sarah-chen';
  const values = (rows: Awaited<ReturnType<BrainEngine['getOntology']>>) =>
    sorted(rows.map((r) => pick(r, ['dimension', 'value', 'confidence', 'source', 'valid_from', 'valid_to', 'status'])), (r) => r.dimension);
  const conflictView = (rows: OntologyConflict[]) =>
    rows.map((c) => ({ entity_slug: c.entity_slug, dimension: c.dimension, values: sorted(c.values.map((v) => `${v.value}|${v.source}|${v.confidence}`)) }));

  parityTest(
    'mergeOntologyFact inserts, dedups, corroborates and forward-supersedes; getOntology reads asof',
    { methods: ['mergeOntologyFact', 'getOntology'] },
    async (engine) => {
      const inserted = await engine.mergeOntologyFact({ entitySlug: SARAH, dimension: 'role', value: 'founder', source: 'meetings/a', validFrom: '2024-01-01', confidence: 0.8 });
      const noop = await engine.mergeOntologyFact({ entitySlug: SARAH, dimension: 'role', value: 'founder', source: 'meetings/a', validFrom: '2024-01-01', confidence: 0.8 });
      const corroborated = await engine.mergeOntologyFact({ entitySlug: SARAH, dimension: 'role', value: 'founder', source: 'meetings/b', validFrom: '2024-01-01' });
      const superseded = await engine.mergeOntologyFact({ entitySlug: SARAH, dimension: 'role', value: 'advisor', source: 'meetings/c', validFrom: '2026-05-01' });
      const alias = await engine.mergeOntologyFact({ entitySlug: SARAH, dimension: 'job_role', value: 'advisor', source: 'meetings/d', validFrom: '2026-05-01' });
      const actions = [inserted, noop, corroborated, superseded, alias].map((r) => ({ action: r.action, hasFact: r.factId !== null, hasSuperseded: r.supersededId !== null }));
      expect(actions.map((a) => a.action).slice(0, 4)).toEqual(['inserted', 'noop', 'corroborated', 'superseded_prior']);
      const now = values(await engine.getOntology(SARAH));
      const past = values(await engine.getOntology(SARAH, { asof: '2025-01-01' }));
      const beforeAll = values(await engine.getOntology(SARAH, { asof: '2020-01-01' }));
      const highConfidence = values(await engine.getOntology(SARAH, { minConfidence: 0.99 }));
      const unknown = await engine.getOntology('people/nobody');
      expect(now[0]).toMatchObject({ dimension: 'role', value: 'advisor' });
      expect(past[0]).toMatchObject({ dimension: 'role', value: 'founder' });
      expect(unknown).toEqual([]);
      return { actions, now, past, beforeAll, highConfidence, unknown };
    },
  );

  parityTest(
    'novel dimensions quarantine; includeQuarantined and visibility filters change what getOntology returns',
    { methods: ['mergeOntologyFact', 'getOntology'] },
    async (engine) => {
      const vibe = await engine.mergeOntologyFact({ entitySlug: SARAH, dimension: 'vibe', value: 'chaotic', source: 'meetings/a' });
      const explicit = await engine.mergeOntologyFact({ entitySlug: SARAH, dimension: 'role', value: 'investor', source: 'meetings/a', status: 'quarantined' });
      await engine.mergeOntologyFact({ entitySlug: SARAH, dimension: 'location', value: 'SF', source: 'meetings/b', visibility: 'private' });
      await engine.mergeOntologyFact({ entitySlug: SARAH, dimension: 'employer', value: 'Acme', source: 'meetings/b', visibility: 'world' });
      const current = values(await engine.getOntology(SARAH));
      const withQuarantined = values(await engine.getOntology(SARAH, { includeQuarantined: true }));
      const worldOnly = values(await engine.getOntology(SARAH, { visibility: ['world'] }));
      const scoped = values(await engine.getOntology(SARAH, { sourceId: 'no-such-source' }));
      expect(current.map((r) => r.dimension)).not.toContain('vibe');
      expect(withQuarantined.find((r) => r.dimension === 'vibe')?.status).toBe('quarantined');
      return { vibe: vibe.action, explicit: explicit.action, current, withQuarantined, worldOnly, scoped };
    },
  );

  parityTest(
    'findOntologyConflicts surfaces a backdated disagreement but not a forward supersession',
    { methods: ['findOntologyConflicts', 'mergeOntologyFact'] },
    async (engine) => {
      // Forward supersession: not a conflict.
      await engine.mergeOntologyFact({ entitySlug: SARAH, dimension: 'role', value: 'founder', source: 'm/a', validFrom: '2024-01-01' });
      await engine.mergeOntologyFact({ entitySlug: SARAH, dimension: 'role', value: 'advisor', source: 'm/b', validFrom: '2026-05-01' });
      // Backdated conflicting value: inserted without rewriting the prior, surfaces as a conflict.
      const bob = 'people/bob-jones';
      await engine.mergeOntologyFact({ entitySlug: bob, dimension: 'role', value: 'advisor', source: 'm/a', validFrom: '2026-05-01', confidence: 0.9 });
      const backdated = await engine.mergeOntologyFact({ entitySlug: bob, dimension: 'role', value: 'founder', source: 'm/b', validFrom: '2026-01-01', confidence: 0.6 });
      expect(backdated.action).toBe('inserted');
      const conflicts = conflictView(await engine.findOntologyConflicts());
      const confident = conflictView(await engine.findOntologyConflicts({ minConfidence: 0.8 }));
      const worldOnly = conflictView(await engine.findOntologyConflicts({ visibility: ['world'] }));
      const otherSource = conflictView(await engine.findOntologyConflicts({ sourceId: 'no-such-source' }));
      expect(conflicts.map((c) => c.entity_slug)).toEqual([bob]);
      expect(otherSource).toEqual([]);
      return { conflicts, confident, worldOnly, otherSource };
    },
  );

  parityTest(
    'discoverOntologyDimensions rolls up entities and observations per dimension',
    { methods: ['discoverOntologyDimensions', 'mergeOntologyFact'] },
    async (engine, backend) => {
      await createSource(engine, backend, 'alt');
      await engine.mergeOntologyFact({ entitySlug: SARAH, dimension: 'role', value: 'founder', source: 'meetings/a' });
      await engine.mergeOntologyFact({ entitySlug: 'people/bob-jones', dimension: 'role', value: 'advisor', source: 'meetings/b' });
      await engine.mergeOntologyFact({ entitySlug: 'people/bob-jones', dimension: 'employer', value: 'Acme', source: 'meetings/b' });
      await engine.mergeOntologyFact({ entitySlug: SARAH, dimension: 'role', value: 'partner', source: 'meetings/z', sourceId: 'alt' });
      const view = (rows: Awaited<ReturnType<BrainEngine['discoverOntologyDimensions']>>) => sorted(rows, (r) => r.dimension);
      const all = view(await engine.discoverOntologyDimensions());
      const defaultOnly = view(await engine.discoverOntologyDimensions({ sourceId: 'default' }));
      const federated = view(await engine.discoverOntologyDimensions({ sourceIds: ['alt'] }));
      const missing = await engine.discoverOntologyDimensions({ sourceId: 'no-such-source' });
      expect(defaultOnly.find((d) => d.dimension === 'role')?.entities).toBe(2);
      expect(missing).toEqual([]);
      return { all, defaultOnly, federated, missing };
    },
  );

  parityTest(
    'getOntology and findOntologyConflicts drop rows whose provenance or entity page excludePrivate hides',
    { methods: ['putPage', 'mergeOntologyFact', 'getOntology', 'findOntologyConflicts'] },
    async (engine) => {
      const pages: Array<[string, string, Record<string, unknown>]> = [
        ['notes/open', 'note', {}],
        ['notes/private', 'note', { visibility: 'private' }],
        ['notes/readers', 'note', { readable_by: ['alice-example'] }],
        ['notes/alias', 'note', { confidentiality: ' Secret\t' }],
        ['atoms/origin-private', 'atom', { visibility: 'world', source_slug: 'notes/private' }],
        ['notes/lineage', 'note', { derived_from: 'notes/open.md' }],
        ['people/hidden-entity', 'person', { visibility: 'private' }],
      ];
      for (const [slug, type, frontmatter] of pages) {
        await engine.putPage(slug, { type: type as never, title: slug, compiled_truth: `About ${slug}.`, timeline: '', frontmatter });
      }
      const merge = (entitySlug: string, dimension: string, value: string, source: string, validFrom: string) =>
        engine.mergeOntologyFact({ entitySlug, dimension, value, source, validFrom, visibility: 'world' });
      // The newest role is on a private page; the read under excludePrivate falls back to the older visible one.
      await merge(SARAH, 'role', 'founder', 'notes/private', '2024-06-01');
      await merge(SARAH, 'role', 'advisor', 'notes/open', '2024-01-01');
      await merge(SARAH, 'employer', 'Acme', 'notes/readers', '2025-01-01');
      await merge(SARAH, 'location', 'SF', 'notes/alias', '2025-01-01');
      await merge(SARAH, 'expertise', 'fintech', 'atoms/origin-private', '2025-01-01');
      await merge(SARAH, 'relation', 'friend', 'notes/open', '2025-01-01');
      await merge('people/hidden-entity', 'role', 'cto', 'notes/open', '2025-01-01');
      const bob = 'people/bob-jones';
      await merge(bob, 'role', 'advisor', 'notes/open', '2026-05-01');
      await merge(bob, 'role', 'founder', 'notes/private', '2026-01-01');
      await merge(bob, 'employer', 'Acme', 'notes/open', '2026-05-01');
      await merge(bob, 'employer', 'Widget', 'notes/readers', '2026-01-01');
      await merge(bob, 'expertise', 'search', 'notes/open', '2026-05-01');
      await merge(bob, 'expertise', 'ranking', 'atoms/origin-private', '2026-01-01');
      await merge(bob, 'location', 'NYC', 'notes/open', '2026-05-01');
      await merge(bob, 'location', 'LA', 'notes/alias', '2026-01-01');
      await merge(bob, 'relation', 'peer', 'notes/open', '2026-05-01');
      await merge(bob, 'relation', 'mentor', 'notes/lineage', '2026-01-01');
      const all = values(await engine.getOntology(SARAH));
      const kept = values(await engine.getOntology(SARAH, { excludePrivate: true }));
      const hiddenEntity = values(await engine.getOntology('people/hidden-entity', { excludePrivate: true }));
      const conflicts = conflictView(await engine.findOntologyConflicts());
      const conflictsKept = conflictView(await engine.findOntologyConflicts({ excludePrivate: true }));
      expect(all.map((r) => `${r.dimension}=${r.value}`)).toEqual(['employer=Acme', 'expertise=fintech', 'location=SF', 'relation=friend', 'role=founder']);
      expect(kept.map((r) => `${r.dimension}=${r.value}`)).toEqual(['relation=friend', 'role=advisor']);
      expect(hiddenEntity).toEqual([]);
      expect(conflicts.map((c) => c.dimension)).toEqual(['employer', 'expertise', 'location', 'relation', 'role', 'role']);
      expect(conflictsKept.map((c) => c.dimension)).toEqual(['relation']);
      return { all, kept, hiddenEntity, conflicts, conflictsKept };
    },
  );
});
