/**
 * think's evidence window reads its days as the brain's days. `think` reads its date frame in `brain.timezone` and
 * renders a timestamped page date in that zone (formatBrainDay), so a window of whole days or months keeps or drops a
 * page dated at a time of day by its day in that zone, not by its UTC day.
 *
 * Protects: in Tokyo, the 08:30 standup of 2026-10-01 (2026-09-30T23:30Z) is the evidence for "the standup on
 * 2026-10-01", and the next morning's standup (2026-10-01T23:30Z) is not; the dated floor supplies such a page when the
 * question shares no words with it; in Los Angeles an 18:00 meeting of 2026-09-30 (2026-10-01T01:00Z) belongs to
 * September, not October. Unchanged: a UTC brain, a page dated by day only, and bounds that carry a time of day (compared
 * as instants). Regression it catches: the window compared each page's UTC day (all a search row carries,
 * `applyEffectiveDate`) or instant with UTC-day bounds, so in Tokyo "the standup on 2026-10-01" gathered the 2 October
 * standup and dropped the 1 October one.
 * Seams: `runThink({ stubResponse })`, keyword-only search, on PGLite and Postgres.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { runThink } from '../src/core/think/index.ts';
import { __setEmbedTransportForTests } from '../src/core/ai/gateway.ts';
import { testBackends } from './helpers/test-backends.ts';

const stub = { answer: 'stubbed', citations: [], gaps: [] };

const PAGES: Array<[slug: string, title: string, date: string, body: string]> = [
  ['meetings/standup-oct-1', 'Morning standup', '2026-10-01T08:30:00+09:00', 'Halvorsen standup: Priya moved the rollout to Thursday after the vendor call.'],
  ['meetings/standup-oct-2', 'Morning standup', '2026-10-02T08:30:00+09:00', 'Halvorsen standup: the data migration finished and the rollout stays on track for Monday.'],
  ['notes/quiet-morning', 'Quiet morning', '2026-10-01T07:00:00+09:00', 'Plugh xyzzy, nothing else on this page.'],
  ['meetings/marrowind-review', 'Marrowind review', '2026-09-30T18:00:00-07:00', 'Marrowind review: the budget was approved with one condition.'],
  ['meetings/day-only-review', 'Quillfeather review', '2026-10-01', 'Quillfeather review: day-only date, written as a calendar day.'],
];

for (const backend of testBackends()) describe(`think window days in brain.timezone (${backend})`, () => {
  let engine: BrainEngine;

  async function gathered(question: string, window: { since?: string; until?: string } = {}): Promise<string[]> {
    const r = await runThink(engine, { question, stubResponse: stub, ...window });
    return (r.feedback_evidence ?? []).map((e) => e.slug).sort();
  }

  beforeAll(async () => {
    __setEmbedTransportForTests(() => { throw new Error('keyword-only test'); });
    if (backend === 'postgres') {
      const { setupDB, getEngine } = await import('./e2e/helpers.ts');
      await setupDB();
      engine = getEngine();
    } else {
      engine = new PGLiteEngine();
      await engine.connect({});
      await engine.initSchema();
    }
    for (const [slug, title, date, body] of PAGES) {
      const imported = await importFromContent(engine, slug, `---\ntitle: ${title}\ntype: meeting\ndate: "${date}"\n---\n\n${body}\n`,
        { noEmbed: true, sourceId: 'default' });
      expect(imported.status).toBe('imported');
    }
  }, 240_000);

  afterAll(async () => {
    __setEmbedTransportForTests(null);
    if (backend === 'postgres') await (await import('./e2e/helpers.ts')).teardownDB();
    else await engine.disconnect();
  });

  describe('brain.timezone Asia/Tokyo', () => {
    beforeAll(async () => { await engine.setConfig('brain.timezone', 'Asia/Tokyo'); });

    test('the standup on 2026-10-01 is the one held that morning in Tokyo, not the next one', async () => {
      const slugs = await gathered('What did the Halvorsen standup on 2026-10-01 decide?');
      expect(slugs).toContain('meetings/standup-oct-1');
      expect(slugs).not.toContain('meetings/standup-oct-2');
    });

    test('the dated floor supplies the pages of that Tokyo day, which share no words with the question', async () => {
      // The Los Angeles review (2026-10-01T01:00Z) is 10:00 on October 1 in Tokyo.
      expect(await gathered('What happened on 2026-10-01?')).toEqual(
        ['meetings/day-only-review', 'meetings/marrowind-review', 'meetings/standup-oct-1', 'notes/quiet-morning']);
    });

    test('a month window takes the Tokyo day too', async () => {
      const september = await gathered('What did the Halvorsen standups decide in September 2026?');
      expect(september).not.toContain('meetings/standup-oct-1');
      const october = await gathered('What did the Halvorsen standups decide in October 2026?');
      expect(october).toEqual(expect.arrayContaining(['meetings/standup-oct-1', 'meetings/standup-oct-2']));
    });

    test('bounds with a time of day still compare instants', async () => {
      const slugs = await gathered('Halvorsen standup rollout', { since: '2026-10-01T09:00:00+09:00', until: '2026-10-02T09:00:00+09:00' });
      expect(slugs).toContain('meetings/standup-oct-2');
      expect(slugs).not.toContain('meetings/standup-oct-1');
    });
  });

  describe('brain.timezone America/Los_Angeles', () => {
    beforeAll(async () => { await engine.setConfig('brain.timezone', 'America/Los_Angeles'); });

    test('an evening meeting of September 30 belongs to September', async () => {
      expect(await gathered('What did the Marrowind review decide in September 2026?')).toContain('meetings/marrowind-review');
      expect(await gathered('What did the Marrowind review decide in October 2026?')).not.toContain('meetings/marrowind-review');
    });

    test('a page dated by day only keeps its written day', async () => {
      expect(await gathered('What did the Quillfeather review decide on 2026-10-01?')).toContain('meetings/day-only-review');
      expect(await gathered('What did the Quillfeather review decide on 2026-09-30?')).not.toContain('meetings/day-only-review');
    });
  });

  describe('no brain.timezone (UTC)', () => {
    beforeAll(async () => { await engine.unsetConfig('brain.timezone'); });

    test('days stay UTC days', async () => {
      const slugs = await gathered('What did the Halvorsen standup on 2026-10-01 decide?');
      expect(slugs).toContain('meetings/standup-oct-2');
      expect(slugs).not.toContain('meetings/standup-oct-1');
    });
  });
});
