/**
 * The `since` / `until` windows of the takes scorecard (`getScorecard`, `takes_scorecard`, `gbrain takes
 * scorecard`) and of the forecast journal (`readForecastJournal`, `gbrain takes journal`, the scorecard's
 * `--group-by` rows) over takes whose since_date is a day (YYYY-MM-DD) or a month (YYYY-MM).
 *
 * Protects: a month bound covers its whole month, so `--since 2026-06 --until 2026-06` (the journal's
 * documented form) holds every June take; a day bound reads a month-precision take at mid-month, so
 * `--since 2026-06-01 --until 2026-06-30` holds the June take dated by month as well.
 * Fails when: the windows compare since_date with the bound as plain text: `2026-06-10` sorts after
 * `2026-06`, so an until month drops every day-dated take of that month, and `2026-06` sorts before
 * `2026-06-01`, so a since day drops the month-dated take of its own month.
 * Seams: none; PGLite always, Postgres when DATABASE_URL is set.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import { readForecastJournal } from '../src/core/forecast-journal.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

const SOURCE = 'take-window';
const BETS: Array<[number, string, string]> = [
  [1, 'May bet', '2026-05-20'],
  [2, 'June bet dated by day', '2026-06-10'],
  [3, 'June bet dated by month', '2026-06'],
  [4, 'July bet', '2026-07-02'],
];

for (const backend of testBackends()) {
  describe(`${backend}: takes scorecard and journal windows over day and month dates`, () => {
    let engine: BrainEngine;
    const journal = async (since?: string, until?: string) => (await readForecastJournal(engine, { sourceId: SOURCE, ...(since ? { since } : {}), ...(until ? { until } : {}) }))
      .entries.map(e => e.claim);
    const bets = async (since?: string, until?: string) => (await engine.getScorecard({ sourceId: SOURCE, ...(since ? { since } : {}), ...(until ? { until } : {}) }, undefined)).total_bets;

    beforeAll(async () => {
      if (backend === 'postgres') {
        const pg = new PostgresEngine();
        await pg.connect({ database_url: requirePostgresTestDatabase() });
        engine = pg;
      } else {
        const lite = new PGLiteEngine();
        await lite.connect({});
        engine = lite;
      }
      await engine.initSchema();
      await engine.executeRaw(`INSERT INTO sources (id, name) VALUES ($1, $1) ON CONFLICT (id) DO NOTHING`, [SOURCE]);
      const page = await engine.putPage('companies/window-example', { type: 'company', title: 'Window example', compiled_truth: 'Bets by date.', timeline: '' }, { sourceId: SOURCE });
      await engine.addTakesBatch(BETS.map(([row_num, claim, since_date]) => ({ page_id: page.id, row_num, claim, kind: 'bet', holder: 'world', weight: 0.6, since_date })));
    }, 120_000);

    afterAll(async () => {
      await engine.executeRaw('DELETE FROM pages WHERE source_id = $1', [SOURCE]);
      await engine.executeRaw('DELETE FROM sources WHERE id = $1', [SOURCE]);
      await engine.disconnect();
    });

    test('without a window every bet counts', async () => {
      expect(await journal()).toEqual(BETS.map(b => b[1]));
      expect(await bets()).toBe(4);
    });

    test('a month bound covers its whole month', async () => {
      expect(await journal('2026-06', '2026-06')).toEqual(['June bet dated by day', 'June bet dated by month']);
      expect(await journal(undefined, '2026-06')).toEqual(['May bet', 'June bet dated by day', 'June bet dated by month']);
      expect(await bets('2026-06', '2026-06')).toBe(2);
      expect(await bets(undefined, '2026-06')).toBe(3);
    });

    test('day bounds hold the take dated by its month', async () => {
      expect(await journal('2026-06-01', '2026-06-30')).toEqual(['June bet dated by day', 'June bet dated by month']);
      expect(await bets('2026-06-01', '2026-06-30')).toBe(2);
      expect(await journal('2026-06-01')).toEqual(['June bet dated by day', 'June bet dated by month', 'July bet']);
    });
  });
}
