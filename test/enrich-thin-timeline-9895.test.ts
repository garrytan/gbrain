/**
 * #9895: thin enrichment measures the developed body, not body plus attribution
 * timeline, so a stub whose timeline keeps growing stays eligible in every order.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';

let engine: PGLiteEngine;
beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  const pages: Record<string, { body: string; timeline: string }> = {
    'people/long-timeline': { body: 'Stub page.', timeline: '- **2026-01-01** | Imported attribution.\n'.repeat(30) },
    'people/no-timeline': { body: 'Stub page.', timeline: '' },
    'people/developed': { body: 'x'.repeat(400), timeline: '' },
  };
  for (const [slug, p] of Object.entries(pages)) {
    await engine.putPage(slug, { type: 'person', title: slug, compiled_truth: p.body, timeline: p.timeline, frontmatter: {} });
  }
}, 60_000);
afterAll(async () => { await engine.disconnect(); });

for (const order of ['inbound-links', 'updated', 'salience', 'owner-contact'] as const) {
  test(`${order}: a thin stub with a long attribution timeline is a candidate, measured by its body`, async () => {
    const opts = { types: ['person'], thinThreshold: 400, order, limit: 50 };
    const rows = (await engine.listEnrichCandidates(opts)).sort((a, b) => a.slug.localeCompare(b.slug));
    expect(rows.map(r => [r.slug, r.body_len])).toEqual([
      ['people/long-timeline', 'Stub page.'.length],
      ['people/no-timeline', 'Stub page.'.length],
    ]);
    expect(await engine.listEnrichCandidates({ ...opts, thinThreshold: 'Stub page.'.length })).toEqual([]);
  });
}
