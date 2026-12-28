/**
 * Shared timezone-invariance scenarios for bare YYYY-MM-DD date bounds (#12236):
 *   - entity_timeline after/before filtering on dated facts and timeline entries
 *   - find_anomalies target-day window and UTC baseline day bucketing
 *
 * Registered once per engine:
 *   - test/bare-date-utc-boundaries.test.ts (PGLite + host TZ subprocesses)
 *   - test/e2e/bare-date-utc-boundaries-postgres.test.ts (live Postgres)
 */
import { describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { operationsByName } from '../../src/core/operations.ts';
import { localCtx, newSource, page, putPage } from './pinned-questions-fixture.ts';

const ENTITY = 'people/morgan-example';
const SESSION_ZONES = ['UTC', 'America/Los_Angeles', 'Asia/Tokyo'] as const;

async function inTimeZone<T>(engine: BrainEngine, zone: string, fn: (tx: BrainEngine) => Promise<T>): Promise<T> {
  return engine.transaction(async (tx) => {
    await tx.executeRaw(`SELECT set_config('TimeZone', $1, true)`, [zone]);
    const [row] = await tx.executeRaw<{ tz: string }>(`SELECT current_setting('TimeZone') AS tz`);
    expect(row?.tz).toBe(zone);
    return fn(tx);
  });
}

async function seedEntityTimelineFixture(engine: BrainEngine): Promise<string> {
  const sourceId = await newSource(engine);
  await putPage(
    engine,
    sourceId,
    ENTITY,
    page('person', 'Morgan Example', 'Morgan Example leads operations at Acme Example.', 'date: 2026-06-18\n'),
  );
  const [entityPage] = await engine.executeRaw<{ id: number }>(
    `SELECT id FROM pages WHERE source_id = $1 AND slug = $2`,
    [sourceId, ENTITY],
  );
  await engine.executeRaw(
    `INSERT INTO timeline_entries (page_id, date, source, summary, detail)
     VALUES ($1, '2026-06-18'::date, 'test', 'Morgan Example hosted kickoff', 'On day D')`,
    [entityPage!.id],
  );

  const facts: Array<[string, string]> = [
    ['2026-06-17T00:00:00Z', 'Morgan Example paid the security deposit'],
    ['2026-06-17T23:59:59Z', 'Morgan Example reviewed the final draft'],
    ['2026-06-18T00:00:00Z', 'Morgan Example signed the office lease'],
    ['2026-06-18T22:30:00Z', 'Morgan Example picked up the office keys'],
    ['2026-06-19T00:00:00Z', 'Morgan Example scheduled the furniture delivery'],
  ];
  for (const [validFrom, text] of facts) {
    await engine.executeRaw(
      `INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, valid_from)
       VALUES ($1, $2, $3, 'fact', 'test', 'world', 1, $4::timestamptz)`,
      [sourceId, ENTITY, text, validFrom],
    );
  }
  return sourceId;
}

async function seedAnomaliesFixture(engine: BrainEngine): Promise<string> {
  const sourceId = await newSource(engine);

  const putAt = async (slug: string, updatedAt: string) => {
    await putPage(
      engine,
      sourceId,
      slug,
      page('meeting', `Meeting ${slug}`, `Notes for ${slug}.`, `tags: [ops-sync]\n`),
    );
    await engine.addTag(slug, 'ops-sync', { sourceId });
    await engine.executeRaw(
      `UPDATE pages SET updated_at = $1::timestamptz WHERE source_id = $2 AND slug = $3`,
      [updatedAt, sourceId, slug],
    );
  };

  // 14-day baseline: 2026-12-02 .. 2026-12-15.
  // Place pages near UTC day edges (01:30Z and 23:15Z) so session-zone date_trunc shifts buckets.
  for (let day = 2; day <= 15; day++) {
    const dd = String(day).padStart(2, '0');
    await putAt(`meetings/base-${dd}-early`, `2026-12-${dd}T01:30:00Z`);
    await putAt(`meetings/base-${dd}-late`, `2026-12-${dd}T23:15:00Z`);
  }
  // Extra 3 pages on 2026-12-15 at 20:00Z (in Asia/Tokyo UTC+9, these cross into 2026-12-16 local!).
  for (let i = 0; i < 3; i++) {
    await putAt(`meetings/day15-evening-${i}`, `2026-12-15T20:00:00Z`);
  }

  // Target UTC day 2026-12-16: 6 pages spanning early UTC morning (before Los Angeles midnight)
  // and midday UTC, enough to exceed the 14-day baseline cleanly.
  const targetTimestamps = [
    '2026-12-16T00:15:00Z',
    '2026-12-16T02:00:00Z',
    '2026-12-16T04:30:00Z',
    '2026-12-16T06:45:00Z',
    '2026-12-16T12:00:00Z',
    '2026-12-16T18:00:00Z',
  ];
  for (let i = 0; i < targetTimestamps.length; i++) {
    await putAt(`meetings/day16-${i}`, targetTimestamps[i]!);
  }

  return sourceId;
}

export function registerBareDateUtcSuite(label: string, getEngine: () => BrainEngine): void {
  describe(`${label}: bare-date UTC boundaries (#12236)`, () => {
    test('entity_timeline after/before never drops day D or leaks day D+1 across UTC, Los Angeles, and Tokyo', async () => {
      const engine = getEngine();
      const sourceId = await seedEntityTimelineFixture(engine);

      const queryFacts = async (tx: BrainEngine, after: string, before: string) => {
        const res = await operationsByName.entity_timeline!.handler(
          localCtx(tx, sourceId),
          { slug: ENTITY, after, before },
        ) as { events: Array<{ kind: string; text: string; event_ts: string }> };
        return {
          facts: res.events.filter((e) => e.kind === 'fact').map((e) => e.text),
          timeline: res.events.filter((e) => e.kind === 'timeline').map((e) => ({ text: e.text, date: e.event_ts.slice(0, 10) })),
        };
      };

      for (const zone of SESSION_ZONES) {
        const result = await inTimeZone(engine, zone, async (tx) => ({
          dayD: await queryFacts(tx, '2026-06-18', '2026-06-18'),
          afterD: await queryFacts(tx, '2026-06-19', '2026-06-30'),
          beforeD: await queryFacts(tx, '2026-06-01', '2026-06-17'),
        }));

        // Day D = 2026-06-18: both 00:00Z and 22:30Z facts + timeline row present; D+1 (06-19) NEVER leaks.
        expect(result.dayD.facts).toEqual([
          'Morgan Example signed the office lease',
          'Morgan Example picked up the office keys',
        ]);
        expect(result.dayD.timeline).toEqual([
          { text: 'Morgan Example hosted kickoff', date: '2026-06-18' },
        ]);

        // D+1..end: only 2026-06-19T00:00:00Z fact (never dropped in Los Angeles, never leaks 06-18T22:30Z in Tokyo).
        expect(result.afterD.facts).toEqual([
          'Morgan Example scheduled the furniture delivery',
        ]);
        expect(result.afterD.timeline).toEqual([]);

        // start..D-1: only 2026-06-17 facts (never leaks 2026-06-18T00:00:00Z in Los Angeles).
        expect(result.beforeD.facts).toEqual([
          'Morgan Example paid the security deposit',
          'Morgan Example reviewed the final draft',
        ]);
        expect(result.beforeD.timeline).toEqual([]);
      }
    }, 60_000);

    test('find_anomalies target day and baseline buckets match UTC exactly across UTC, Los Angeles, Tokyo, and DST-midnight Havana', async () => {
      const engine = getEngine();
      const sourceId = await seedAnomaliesFixture(engine);

      const snapshot = async (zone: string) =>
        inTimeZone(engine, zone, async (tx) => {
          const rows = await tx.findAnomalies({
            since: '2026-12-16',
            lookback_days: 14,
            sigma: 1.0,
            sourceId,
          });
          return rows
            .map((r) => ({
              cohort_kind: r.cohort_kind,
              cohort_value: r.cohort_value,
              count: r.count,
              baseline_mean: Number(r.baseline_mean.toFixed(6)),
              baseline_stddev: Number(r.baseline_stddev.toFixed(6)),
              sigma_observed: Number(r.sigma_observed.toFixed(6)),
              page_slugs: [...r.page_slugs].sort(),
            }))
            .sort((a, b) => `${a.cohort_kind}:${a.cohort_value}`.localeCompare(`${b.cohort_kind}:${b.cohort_value}`));
        });

      const utcRows = await snapshot('UTC');
      const laRows = await snapshot('America/Los_Angeles');
      const tokyoRows = await snapshot('Asia/Tokyo');

      // Baseline over 14 days: 13 days with 2 pages + 1 day (Dec 15) with 5 pages = 31 pages / 14 days.
      const expectedMean = Number((31 / 14).toFixed(6));
      const expectedSlugs = [0, 1, 2, 3, 4, 5].map((i) => `meetings/day16-${i}`);

      expect(utcRows.length).toBe(2);
      for (const cohort of utcRows) {
        expect(cohort.count).toBe(6);
        expect(cohort.baseline_mean).toBe(expectedMean);
        expect(cohort.page_slugs).toEqual(expectedSlugs);
      }
      expect(laRows).toEqual(utcRows);
      expect(tokyoRows).toEqual(utcRows);

      // Verify DST-at-midnight timezone (America/Havana springs forward at 00:00 on 2026-03-08)
      // produces the exact same result as UTC for a window spanning that date.
      const dstSourceId = await newSource(engine);
      const putDst = async (slug: string, updatedAt: string) => {
        await putPage(engine, dstSourceId, slug, page('note', slug, 'dst check', 'tags: [dst-check]\n'));
        await engine.addTag(slug, 'dst-check', { sourceId: dstSourceId });
        await engine.executeRaw(
          `UPDATE pages SET updated_at = $1::timestamptz WHERE source_id = $2 AND slug = $3`,
          [updatedAt, dstSourceId, slug],
        );
      };
      await putDst('notes/dst-base-1', '2026-03-08T00:30:00Z');
      await putDst('notes/dst-today-1', '2026-03-10T01:00:00Z');
      await putDst('notes/dst-today-2', '2026-03-10T03:00:00Z');
      await putDst('notes/dst-today-3', '2026-03-10T15:00:00Z');

      const dstUtc = await inTimeZone(engine, 'UTC', (tx) =>
        tx.findAnomalies({ since: '2026-03-10', lookback_days: 5, sigma: 1.0, sourceId: dstSourceId }));
      const dstHavana = await inTimeZone(engine, 'America/Havana', (tx) =>
        tx.findAnomalies({ since: '2026-03-10', lookback_days: 5, sigma: 1.0, sourceId: dstSourceId }));
      const normDst = (rows: typeof dstUtc) =>
        rows
          .map((r) => ({
            cohort_kind: r.cohort_kind,
            cohort_value: r.cohort_value,
            count: r.count,
            baseline_mean: Number(r.baseline_mean.toFixed(6)),
            baseline_stddev: Number(r.baseline_stddev.toFixed(6)),
            sigma_observed: Number(r.sigma_observed.toFixed(6)),
            page_slugs: [...r.page_slugs].sort(),
          }))
          .sort((a, b) => `${a.cohort_kind}:${a.cohort_value}`.localeCompare(`${b.cohort_kind}:${b.cohort_value}`));
      const utcDstNorm = normDst(dstUtc);
      expect(utcDstNorm.length).toBe(2);
      for (const r of utcDstNorm) {
        expect(r.count).toBe(3);
        expect(r.baseline_mean).toBe(0.2);
      }
      expect(normDst(dstHavana)).toEqual(utcDstNorm);

      // Calendar-invalid rollover dates (e.g. Feb 30) must be rejected with RangeError('Invalid Date') instead of silently querying March 2.
      await expect(engine.findAnomalies({ since: '2026-02-30', sourceId })).rejects.toThrow(new RangeError('Invalid Date'));
    }, 60_000);
  });
}
