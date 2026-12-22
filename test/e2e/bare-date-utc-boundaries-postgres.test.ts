/**
 * Live Postgres E2E regression test for #12236:
 *   - Shared session-TimeZone matrix (UTC, America/Los_Angeles, Asia/Tokyo, America/Havana)
 *   - Real session-level `SET TIME ZONE 'America/Los_Angeles'` on a non-UTC Postgres connection
 *
 *   Run: DATABASE_URL=... bun test test/e2e/bare-date-utc-boundaries-postgres.test.ts
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { entityTimeline } from '../../src/core/entity-views.ts';
import { hasDatabase, setupDB, teardownDB } from './helpers.ts';
import { registerBareDateUtcSuite } from '../helpers/bare-date-utc-scenarios.ts';
import { newSource, page, putPage } from '../helpers/pinned-questions-fixture.ts';

const d = hasDatabase() ? describe : describe.skip;
let engine: PostgresEngine;

d('bare-date UTC boundaries (live Postgres)', () => {
  beforeAll(async () => {
    engine = await setupDB();
  }, 120_000);

  afterAll(async () => {
    await teardownDB();
  });

  registerBareDateUtcSuite('postgres', () => engine);

  test('explicit SET TIME ZONE America/Los_Angeles keeps day D and excludes day D+1', async () => {
    const sourceId = await newSource(engine);
    await putPage(engine, sourceId, 'people/pg-tz-example', page('person', 'PG TZ Example', 'PG TZ Example manages finance.'));
    for (const [ts, text] of [
      ['2026-06-18T00:00:00Z', 'day D fact'],
      ['2026-06-19T00:00:00Z', 'day D+1 fact'],
    ]) {
      await engine.executeRaw(
        `INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, valid_from)
         VALUES ($1, 'people/pg-tz-example', $2, 'fact', 'test', 'world', 1, $3::timestamptz)`,
        [sourceId, text, ts],
      );
    }

    const res = await engine.transaction(async (tx) => {
      await tx.executeRaw(`SET LOCAL TIME ZONE 'America/Los_Angeles'`);
      return entityTimeline(tx, 'people/pg-tz-example', {
        sourceIds: [sourceId],
        worldOnlyFacts: false,
        excludePrivate: false,
        after: '2026-06-18',
        before: '2026-06-18',
      });
    });

    expect(res.events.map((e) => e.text)).toEqual(['day D fact']);
  }, 60_000);
});
