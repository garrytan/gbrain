/**
 * `think --save` names and dates the synthesis page with a day: `synthesis/<question>-<day>` and frontmatter `date`.
 * think reads "today" in `brain.timezone` (the `Current date` line, `temporal.reference_date`).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  1. Contract: the saved page's slug day and `date` are the brain's day, the one the run reads as today; a brain
 *     with no `brain.timezone` keeps the UTC day.
 *  2. Regression: both used `new Date().toISOString().slice(0, 10)`, the UTC day. In Los Angeles after 16:00 (and
 *     in Tokyo before 09:00) the page was dated a day off the run's own today: a synthesis written on the 17th in
 *     Los Angeles was saved as `…-2026-12-18` with `date: 2026-12-18`. Fails on master.
 *  3. Existing coverage: think-pipeline and think-save-source save in UTC.
 *  4. Seam: `runThink({ stubResponse })` and `persistSynthesis` on PGLite, with `setSystemTime`.
 */
import { afterAll, afterEach, beforeAll, describe, expect, setSystemTime, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { persistSynthesis, runThink } from '../src/core/think/index.ts';
import { __setEmbedTransportForTests } from '../src/core/ai/gateway.ts';

let engine: PGLiteEngine;
const stub = { answer: 'The ops review approved the budget.', citations: [], gaps: [] };

async function saveAt(instant: string, timeZone: string | null, question: string) {
  if (timeZone) await engine.setConfig('brain.timezone', timeZone);
  else await engine.executeRaw(`DELETE FROM config WHERE key = 'brain.timezone'`);
  setSystemTime(new Date(instant));
  const result = await runThink(engine, { question, stubResponse: stub, remote: false });
  const saved = await persistSynthesis(engine, result);
  const [row] = await engine.executeRaw<{ date: string }>(`SELECT frontmatter->>'date' AS date FROM pages WHERE slug = $1`, [saved.slug]);
  return { today: result.temporal?.reference_date, base: result.persist_base?.slug, slug: saved.slug, date: row?.date };
}

beforeAll(async () => {
  __setEmbedTransportForTests(() => { throw new Error('keyword-only test'); });
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
}, 60_000);
afterEach(() => { setSystemTime(); });
afterAll(async () => { __setEmbedTransportForTests(null); await engine.disconnect(); });

describe('think --save dates the synthesis with the brain\'s day', () => {
  test('Los Angeles at 17:00 on the 17th (01:00 UTC on the 18th): the page is the 17th\'s', async () => {
    const r = await saveAt('2026-12-18T01:00:00Z', 'America/Los_Angeles', 'what did the ops review decide');
    expect(r.today).toBe('2026-12-17');
    expect(r.slug).toBe('synthesis/what-did-the-ops-review-decide-2026-12-17');
    expect(r.base).toBe(r.slug);
    expect(r.date).toBe('2026-12-17');
  });

  test('Tokyo at 05:00 on the 18th (20:00 UTC on the 17th): the page is the 18th\'s', async () => {
    const r = await saveAt('2026-12-17T20:00:00Z', 'Asia/Tokyo', 'what did the budget review decide');
    expect(r.today).toBe('2026-12-18');
    expect(r.slug).toBe('synthesis/what-did-the-budget-review-decide-2026-12-18');
    expect(r.date).toBe('2026-12-18');
  });

  test('a brain with no brain.timezone keeps the UTC day', async () => {
    const r = await saveAt('2026-12-18T01:00:00Z', null, 'what did the vendor review decide');
    expect(r.slug).toBe('synthesis/what-did-the-vendor-review-decide-2026-12-18');
    expect(r.date).toBe('2026-12-18');
  });
});
