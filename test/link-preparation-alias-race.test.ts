/**
 * Link preparation follows a renamed page's slug alias (persistence/links-preparation.ts liveSlugAliases) from two typed
 * reads that are not one snapshot: the source's alias rows, then which of their slugs are live pages. It reads the alias
 * rows again to catch a rename between them.
 *
 * Protects: when one target's alias keeps moving during every re-read, preparation refuses as raced (the caller must
 * retry the write) and leaves the page's links alone. A second target whose alias never moved keeps its link to the
 * canonical page.
 * Fails when: the moving alias makes preparation drop every alias, so the stable alias's target links as written (a
 * slug no page holds) and the replacement deletes the existing edge to its canonical page while reporting errors: 0.
 * Seams: listSlugAliases on the preparing engine answers the moving alias's canonical slug in turn; PGLite.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { prepareAutomaticLinks } from '../src/core/persistence/links-preparation.ts';

let engine: PGLiteEngine;
beforeAll(async () => { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); });
afterAll(async () => { await engine.disconnect(); });

async function page(slug: string, body = 'A page.') {
  await engine.executeRaw(`INSERT INTO pages(source_id,slug,type,title,compiled_truth,frontmatter) VALUES('default',$1,'note',$2,$3,'{}'::jsonb)`,
    [slug, slug.split('/').pop(), body]);
}

async function derive(on: BrainEngine, slug: string) {
  const snapshot = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!;
  const prepared = await prepareAutomaticLinks(on, slug, { ...snapshot.page, frontmatter: snapshot.page.frontmatter ?? {} }, 'default');
  return engine.transaction(async tx => { await tx.lockPageKeys(prepared.pageKeys); return prepared.apply(tx); });
}

const targets = async () => (await engine.getLinks('notes/source')).map(link => link.to_slug).sort();

test('an alias that moves on every re-read refuses preparation as raced and keeps the stable alias\'s link', async () => {
  for (const slug of ['notes/stable-new', 'notes/moving-a', 'notes/moving-b']) await page(slug);
  await engine.executeRaw(`INSERT INTO slug_aliases(source_id,alias_slug,canonical_slug) VALUES('default','notes/stable-old','notes/stable-new'),
    ('default','notes/moving-old','notes/moving-a')`);
  await page('notes/source', 'About [[notes/stable-old]] and [[notes/moving-old]].');
  const first = await derive(engine, 'notes/source');
  expect(first.errors).toBe(0);
  expect(await targets()).toEqual(['notes/moving-a', 'notes/stable-new']);

  // Each alias read sees the moving alias on the other page: a rename back and forth during preparation.
  let reads = 0;
  const racing = new Proxy(engine, { get(target, key, receiver) {
    if (key === 'listSlugAliases') return async (sourceId: string) => (await target.listSlugAliases(sourceId)).map(row =>
      row.alias_slug === 'notes/moving-old' ? { ...row, canonical_slug: reads++ % 2 ? 'notes/moving-b' : 'notes/moving-a' } : row);
    const value = Reflect.get(target, key, receiver);
    return typeof value === 'function' ? value.bind(target) : value;
  } }) as BrainEngine;
  const outcome = await derive(racing, 'notes/source').then(result => ({ errors: result.errors, refused: null as string | null }),
    (error: unknown) => ({ errors: null, refused: error instanceof Error && error.name === 'SlugAliasesRaced' ? 'raced' : String(error) }));
  expect({ outcome, linked: await targets() }).toEqual({ outcome: { errors: null, refused: 'raced' }, linked: ['notes/moving-a', 'notes/stable-new'] });
  expect(reads).toBeGreaterThan(2);
});
