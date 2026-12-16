/**
 * #8358: prepareAutomaticLinks exposes the rows its apply publishes, so a read-only caller (the link drift preview)
 * compares exactly what a re-extraction would write.
 *
 * Protects: the prepared `rows` name every edge apply then stores for the page, and nothing else.
 * Fails when: preparation stops returning its rows, or apply publishes a set other than the prepared one.
 * Seams: none (production entry points).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { prepareAutomaticLinks } from '../src/core/persistence/links-preparation.ts';

const SOURCE = 'default';
let engine: PGLiteEngine;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  for (const [slug, type, body] of [
    ['companies/acme-example', 'company', 'Acme Example makes harbor ledgers.'],
    ['people/bob-example', 'person', 'Bob Example knows the founders.'],
    ['people/alice-example', 'person', 'Alice Example works at [[companies/acme-example]] and knows [[people/bob-example]].'],
  ] as const) await engine.putPage(slug, { type, title: slug.split('/').pop()!, compiled_truth: body, frontmatter: {} }, { sourceId: SOURCE });
}, 60_000);

afterAll(async () => { await engine.disconnect(); });

describe('prepareAutomaticLinks rows (#8358)', () => {
  test('the prepared rows are the edges apply stores for the page', async () => {
    const snapshot = (await engine.readPageSnapshot('people/alice-example', { sourceId: SOURCE }))!;
    const prepared = await prepareAutomaticLinks(engine, 'people/alice-example', { ...snapshot.page, frontmatter: snapshot.page.frontmatter ?? {} }, SOURCE);
    const rows = (prepared as { rows?: Array<{ from_slug: string; to_slug: string; link_type?: string }> | null }).rows;
    expect(Array.isArray(rows)).toBe(true);
    const preparedEdges = rows!.map(r => `${r.from_slug} > ${r.to_slug} ${r.link_type ?? ''}`).sort();
    expect(preparedEdges.map(e => e.split(' ')[2])).toEqual(['companies/acme-example', 'people/bob-example']);
    await engine.transaction(async tx => { await tx.lockPageKeys(prepared.pageKeys); return prepared.apply(tx); });
    const stored = await engine.executeRaw<{ edge: string }>(`SELECT f.slug || ' > ' || t.slug || ' ' || l.link_type AS edge
      FROM links l JOIN pages f ON f.id = l.from_page_id JOIN pages t ON t.id = l.to_page_id WHERE f.slug = 'people/alice-example'`);
    expect(stored.map(r => r.edge).sort()).toEqual(preparedEdges);
  }, 60_000);
});
