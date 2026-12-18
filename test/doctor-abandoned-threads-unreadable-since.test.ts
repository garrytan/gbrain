/**
 * doctor's `abandoned_threads` check and the calibration card's abandoned-threads read
 * (`listAbandonedTakes`, the statement `/admin/api/calibration/charts/abandoned-threads` runs) over
 * since dates that are not a calendar day or month.
 *
 * Protects: a since date the fence or `takes_add` lets through but that is no date (`2024-02-30`, which
 * takes_add's YYYY-MM-DD pattern accepts, or `Q3 2023` written by hand) no longer fails both reads; it
 * reads as no date (`takeEffectiveTimestampSql` with no fallback), so the take is left out like an undated
 * one, and the old high-conviction takes dated by day or by month (#4041) still count.
 * Fails when: the reads cast since_date to `date` (month-precision values padded with `-01`), so one such
 * row makes Postgres and PGLite throw "date/time field value out of range" or "invalid input syntax for
 * type date", the check turns into a driver-error warn and the card into an error, and no thread is listed.
 * Seams: none; PGLite always, Postgres when DATABASE_URL is set.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import { checkAbandonedThreads } from '../src/commands/doctor.ts';
import { listAbandonedTakes } from '../src/core/engine-sql/takes-reads.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

const SOURCE = 'abandoned-since';
const SLUG = 'companies/abandoned-since-example';
const now = new Date();
const twoYearsAgo = new Date(Date.UTC(now.getUTCFullYear() - 2, now.getUTCMonth(), 1));
const oldDay = twoYearsAgo.toISOString().slice(0, 10);
const oldMonth = twoYearsAgo.toISOString().slice(0, 7);
const recentDay = new Date(Date.now() - 30 * 86_400_000).toISOString().slice(0, 10);

for (const backend of testBackends()) {
  describe(`${backend}: abandoned threads over since dates that are no date`, () => {
    let engine: BrainEngine;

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
      await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1) ON CONFLICT (id) DO NOTHING', [SOURCE]);
      const page = await engine.putPage(SLUG, { type: 'company', title: 'Abandoned since', compiled_truth: 'Bets.', timeline: '' }, { sourceId: SOURCE });
      await engine.addTakesBatch([
        { page_id: page.id, row_num: 1, claim: 'Old bet dated by day', kind: 'bet', holder: 'world', weight: 0.8, since_date: oldDay },
        { page_id: page.id, row_num: 2, claim: 'Old bet dated by month', kind: 'bet', holder: 'world', weight: 0.85, since_date: oldMonth },
        { page_id: page.id, row_num: 3, claim: 'Bet on an impossible day', kind: 'bet', holder: 'world', weight: 0.8, since_date: '2024-02-30' },
        { page_id: page.id, row_num: 4, claim: 'Bet dated by quarter', kind: 'bet', holder: 'world', weight: 0.9, since_date: 'Q3 2023' },
        { page_id: page.id, row_num: 5, claim: 'Undated bet', kind: 'bet', holder: 'world', weight: 0.9 },
        { page_id: page.id, row_num: 6, claim: 'Recent bet', kind: 'bet', holder: 'world', weight: 0.8, since_date: recentDay },
      ]);
      // Recorded long ago too: a since date that is no date still reads as no date, like an undated take.
      await engine.executeRaw(`UPDATE takes SET created_at = now() - INTERVAL '3 years' WHERE page_id = $1 AND row_num IN (3, 4, 5)`, [page.id]);
    }, 120_000);

    afterAll(async () => {
      await engine.executeRaw('DELETE FROM pages WHERE source_id = $1', [SOURCE]);
      await engine.executeRaw('DELETE FROM sources WHERE id = $1', [SOURCE]);
      await engine.disconnect();
    });

    test('the doctor check counts the two old bets instead of failing on the cast', async () => {
      const check = await checkAbandonedThreads(engine, { sourceIds: [SOURCE] });
      expect(check.status).toBe('ok');
      expect(check.message).toContain('2 high-conviction take(s)');
    });

    test('the calibration card lists the two old bets instead of failing', async () => {
      const ours = (await listAbandonedTakes(engine)).filter(row => row.page_slug === SLUG).map(row => row.claim);
      expect(ours).toEqual(['Old bet dated by month', 'Old bet dated by day']);
    });
  });
}
