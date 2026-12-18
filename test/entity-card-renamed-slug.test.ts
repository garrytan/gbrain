/**
 * `entity` and `context_pack` find a renamed page by its old slug, as `get_page` does.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  1. Contract: a renamed page keeps its old slug as an alias (`slug_aliases`); `entity` with that slug answers the
 *     renamed page's card, and `context_pack` returns that card for `entity_refs` or `entities` naming the old slug. A
 *     live page at the slug still wins, a private renamed page stays out of reach for a remote caller, and a slug that
 *     no page or alias answers is still a miss.
 *  2. Regression: the card lookup read page aliases, exact title, exact slug and slug suffix only. After a rename,
 *     `entity` with the old slug answered `found: false` with no suggestion and `context_pack` returned no card and no
 *     notice, while `get_page` of the same slug returned the page. Fails on master.
 *  3. Existing coverage: the entity and context_pack tests name pages by their current slug or title.
 *  4. Seam: `dispatchToolCall` on a PGLite brain; the rename is `engine.updateSlug`.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';

let engine: PGLiteEngine;
const LOCAL = { remote: false, sourceId: 'default' };
const REMOTE = { remote: true, sourceId: 'default', takesHoldersAllowList: ['world'] };

async function call(op: string, params: Record<string, unknown>, ctx: Record<string, unknown> = LOCAL): Promise<any> {
  const out = await dispatchToolCall(engine, op, params as never, ctx as never);
  expect(out.isError === true).toBe(false);
  return JSON.parse((out.content?.[0] as { text: string }).text);
}

async function page(slug: string, frontmatter: string, body: string): Promise<void> {
  const imported = await importFromContent(engine, slug, `---\n${frontmatter}\n---\n\n${body}\n`, { noEmbed: true, sourceId: 'default' });
  expect(imported.status).toBe('imported');
}

const cardSlugs = (pack: any): string[] => (pack.cards ?? []).map((c: any) => c.slug);

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  await page('people/alice-example', 'title: Alice Example\ntype: person', 'Alice Example leads the Quillfeather account.');
  await page('people/bob-example', 'title: Bob Example\ntype: person', 'Bob Example ran the Larkspur pilot.');
  await page('people/private-example', 'title: Private Example\ntype: person\nvisibility: private', 'Private Example owns the Marrowind ledger.');
  for (const s of ['alice-example', 'bob-example', 'private-example']) {
    expect(await engine.updateSlug(`people/${s}`, `people/${s}-renamed`)).toBeGreaterThan(0);
  }
  // A new page takes Bob's old slug: the live page wins over the alias.
  await page('people/bob-example', 'title: Bob Example Junior\ntype: person', 'Bob Example Junior joined in 2026.');
}, 60_000);

afterAll(async () => { await engine.disconnect(); });

describe('a renamed page\'s old slug', () => {
  test('entity answers the renamed page', async () => {
    const out = await call('entity', { name: 'people/alice-example' });
    expect(out.found).toBe(true);
    expect(out.card.entity.slug).toBe('people/alice-example-renamed');
  });

  test('context_pack returns its card for entity_refs and for entities', async () => {
    expect(cardSlugs(await call('context_pack', { entity_refs: [{ source_id: 'default', slug: 'people/alice-example' }] })))
      .toEqual(['people/alice-example-renamed']);
    expect(cardSlugs(await call('context_pack', { entities: ['people/alice-example'] }))).toEqual(['people/alice-example-renamed']);
  });

  test('a live page at the old slug still wins', async () => {
    expect((await call('entity', { name: 'people/bob-example' })).card.entity.slug).toBe('people/bob-example');
  });

  test('a private renamed page: a local caller follows the alias, a remote caller does not', async () => {
    expect((await call('entity', { name: 'people/private-example' }, LOCAL)).card.entity.slug).toBe('people/private-example-renamed');
    const remote = await call('entity', { name: 'people/private-example' }, REMOTE);
    expect(remote.found).toBe(false);
    expect(JSON.stringify(remote)).not.toContain('private-example-renamed');
  });

  test('a slug that no page or alias answers is still a miss', async () => {
    expect((await call('entity', { name: 'people/nobody-example' })).found).toBe(false);
  });
});
