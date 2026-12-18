/**
 * A take's `stated_relative` horizon ("within N months", counted from since_date) after the take's since date changes.
 *
 * Protects: the horizon reads as not current once the since date no longer gives its date, so the forecast journal
 * shows the take undated (not overdue against a deadline counted from the old date) until the stated-horizon scan
 * rewrites it; the scan then proposes the new date. An absolute stated horizon and an owner horizon do not depend on
 * the since date and stay current.
 * Fails when: `current` compares only the claim hash, so a relative horizon counted from the old since date reads as
 * current and the journal reports the take overdue, with a deadline that can even fall before its new since date.
 * Seams: none; PGLite always, Postgres when DATABASE_URL is set.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { readForecastJournal } from '../src/core/forecast-journal.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import { readTakeHorizons, scanStatedHorizons, setTakeHorizon } from '../src/core/takes-horizon.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

/** Today and the same day twelve months on, in UTC, so the corrected deadline is always ahead of the run. */
const today = new Date().toISOString().slice(0, 10);
const inTwelveMonths = (() => {
  const d = new Date(`${today}T00:00:00Z`);
  const target = new Date(Date.UTC(d.getUTCFullYear() + 1, d.getUTCMonth(), 1));
  const last = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  target.setUTCDate(Math.min(d.getUTCDate(), last));
  return target.toISOString().slice(0, 10);
})();

for (const backend of testBackends()) {
  describe(`${backend}: a relative horizon after the take's since date changes`, () => {
    let engine: BrainEngine;
    const slugs: string[] = [];

    /** One take on its own page, written the way every projection writes takes (addTakesBatch upsert). */
    const take = async (slug: string, claim: string, sinceDate: string) => {
      if (!slugs.includes(slug)) {
        slugs.push(slug);
        await engine.putPage(slug, { type: 'company', title: slug, compiled_truth: `${slug} test page.`, timeline: '' });
      }
      const [page] = await engine.executeRaw<{ id: number }>('SELECT id FROM pages WHERE slug = $1', [slug]);
      await engine.addTakesBatch([{ page_id: page!.id, row_num: 1, claim, kind: 'bet', holder: 'world', weight: 0.7, since_date: sinceDate }]);
      const [row] = await engine.executeRaw<{ id: number | string }>('SELECT id FROM takes WHERE page_id = $1 AND row_num = 1', [page!.id]);
      return Number(row!.id);
    };
    const journal = async (slug: string) => {
      const entry = (await readForecastJournal(engine, {})).entries.find(e => e.page_slug === slug)!;
      return { state: entry.state, horizon: entry.horizon?.date ?? null };
    };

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
    }, 120_000);

    afterAll(async () => {
      for (const slug of slugs) await engine.executeRaw('DELETE FROM pages WHERE slug = $1', [slug]);
      await engine.disconnect();
    });

    test('the old horizon reads as not current, the journal shows the take undated, and the scan proposes the new date', async () => {
      const slug = 'companies/gale-horizon-example';
      const claim = 'Gale-example will open a Lisbon office within 12 months';
      const id = await take(slug, claim, '2023-01-15');
      await scanStatedHorizons(engine, { apply: true });
      expect((await readTakeHorizons(engine, [id])).get(id)).toMatchObject({ horizon_date: '2024-01-15', basis: 'stated_relative', current: true });
      expect(await journal(slug)).toEqual({ state: 'overdue', horizon: '2024-01-15' });

      await take(slug, claim, today);
      expect((await readTakeHorizons(engine, [id])).get(id)).toMatchObject({ horizon_date: '2024-01-15', current: false });
      expect(await journal(slug)).toEqual({ state: 'undated', horizon: null });

      const preview = await scanStatedHorizons(engine, { apply: false });
      expect(preview.proposed.find(p => p.take_id === id)).toMatchObject({ horizon_date: inTwelveMonths, basis: 'stated_relative', replaces: '2024-01-15' });
      await scanStatedHorizons(engine, { apply: true });
      expect((await readTakeHorizons(engine, [id])).get(id)).toMatchObject({ horizon_date: inTwelveMonths, current: true });
      expect(await journal(slug)).toEqual({ state: 'open', horizon: inTwelveMonths });
    }, 60_000);

    test('an absolute stated horizon and an owner horizon stay current when the since date changes', async () => {
      const stated = await take('companies/harbor-horizon-example', 'Harbor-example will ship its API by the end of 2024', '2023-02-01');
      const owned = await take('companies/inlet-horizon-example', 'Inlet-example will win the tender', '2023-03-01');
      await scanStatedHorizons(engine, { apply: true });
      await setTakeHorizon(engine, owned, '2025-06-30', 'owner');
      await take('companies/harbor-horizon-example', 'Harbor-example will ship its API by the end of 2024', '2023-06-01');
      await take('companies/inlet-horizon-example', 'Inlet-example will win the tender', '2023-07-01');
      const h = await readTakeHorizons(engine, [stated, owned]);
      expect(h.get(stated)).toMatchObject({ horizon_date: '2024-12-31', basis: 'stated', current: true });
      expect(h.get(owned)).toMatchObject({ horizon_date: '2025-06-30', basis: 'owner', current: true });
    }, 60_000);
  });
}
