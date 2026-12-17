/**
 * A brain upgraded in place keeps the link_type an older extractor derived until LINK_EXTRACTOR_VERSION_TS moves past
 * the stamp that extractor left on the page. v0.60.781.0 (27 Nov 2026) typed both relations below; the current extractor
 * derives `mentions` for them, as a fresh import shows, so `gbrain extract --stale` has to re-read such pages.
 *
 * PGLite, and Postgres when DATABASE_URL is set. Synthetic data only.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { runExtract } from '../src/commands/extract.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { testBackends } from './helpers/test-backends.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';

/** When v0.60.781.0 was released: a stamp that release left on a page is at or after this instant. */
const OLD_STAMP = '2026-11-27T19:35:16Z';
const company = (title: string, body: string) => ({ type: 'company' as const, title, compiled_truth: body, timeline: '' });
const cases = [
  { name: 'a company that "works at" another company', from: 'companies/globex-example', to: 'companies/initech-example',
    body: '[[people/cleo-example]] is CEO of this company. It works at [[companies/initech-example]].', old: 'works_at' },
  { name: 'a person named in the sentence before "It invested in"', from: 'companies/umbra-example', to: 'people/alice-example',
    body: 'people/alice-example is CEO of this company. It invested in [[companies/acme-example]].', old: 'invested_in' },
];

for (const kind of testBackends()) {
  describe(`links extracted by an older release re-derive after the upgrade (${kind})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    const typesBetween = async (from: string, to: string) =>
      (await engine.getLinks(from)).filter(l => l.to_slug === to && l.link_source === 'markdown').map(l => l.link_type).sort();

    beforeAll(async () => {
      if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      else { const pglite = new PGLiteEngine(); await pglite.connect({}); await pglite.initSchema(); engine = pglite; close = () => pglite.disconnect(); }
      await engine.putPage('people/cleo-example', { type: 'person', title: 'Cleo Example', compiled_truth: '', timeline: '' });
      await engine.putPage('people/alice-example', { type: 'person', title: 'Alice Example', compiled_truth: '', timeline: '' });
      await engine.putPage('companies/initech-example', company('Initech Example', ''));
      await engine.putPage('companies/acme-example', company('Acme Example', ''));
      for (const c of cases) {
        await engine.putPage(c.from, company(c.from, c.body));
        await engine.addLink(c.from, c.to, c.body, c.old, 'markdown');
      }
      await engine.executeRaw(`UPDATE pages SET updated_at = $1::timestamptz - interval '1 hour', links_extracted_at = $1::timestamptz`, [OLD_STAMP]);
      const log = console.log;
      console.log = () => {};
      try { await runExtract(engine, ['--stale']); } finally { console.log = log; }
    }, 120_000);
    afterAll(async () => { await close(); });

    for (const c of cases) {
      test(`${c.name} is a mention`, async () => {
        expect(await typesBetween(c.from, c.to)).toEqual(['mentions']);
      });
    }

    test('the pages are not stale again after that one pass', async () => {
      const { LINK_EXTRACTOR_VERSION_TS } = await import('../src/core/link-extraction.ts');
      expect(await engine.countStalePagesForExtraction({ versionTs: LINK_EXTRACTOR_VERSION_TS })).toBe(0);
    });
  });
}
