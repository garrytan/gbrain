/**
 * Link preparation follows a renamed page's slug alias (persistence/links-preparation.ts liveSlugAliases) from one typed
 * read, readLiveSlugAliases: the source's alias rows whose old slug is no live page and whose canonical page is live, in
 * one statement. A rename therefore lands before or after that read, never between the alias rows and the live-page
 * check, so an old alias row is never paired with a newer live set (which linked the alias's former target).
 *
 * Protects: a moving alias is read once and its link follows what that read answered, and a second target whose alias
 * never moved keeps its link to the canonical page (errors: 0).
 * Fails when: preparation goes back to two reads (the alias rows through listSlugAliases, then which of their pages are
 * live), reads the aliases more than once, or a moving alias drops every alias, so the stable alias's target links as
 * written (a slug no page holds) and the replacement deletes the existing edge to its canonical page.
 * Seams: readLiveSlugAliases on the preparing engine answers the moving alias on its other page (a rename that landed
 * before the read), and listSlugAliases throws; PGLite.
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

test('a moving alias is read once, in one statement, and links where that read points; the stable alias keeps its link', async () => {
  for (const slug of ['notes/stable-new', 'notes/moving-a', 'notes/moving-b']) await page(slug);
  await engine.executeRaw(`INSERT INTO slug_aliases(source_id,alias_slug,canonical_slug) VALUES('default','notes/stable-old','notes/stable-new'),
    ('default','notes/moving-old','notes/moving-a')`);
  await page('notes/source', 'About [[notes/stable-old]] and [[notes/moving-old]].');
  const first = await derive(engine, 'notes/source');
  expect(first.errors).toBe(0);
  expect(await targets()).toEqual(['notes/moving-a', 'notes/stable-new']);

  // The moving alias was renamed onto the other page before the alias read; a two-read lookup would call listSlugAliases.
  let reads = 0;
  const racing = new Proxy(engine, { get(target, key, receiver) {
    if (key === 'readLiveSlugAliases') return async (sourceId: string, wanted: readonly string[]) => { reads++;
      return (await target.readLiveSlugAliases(sourceId, wanted)).map(row =>
        row.alias_slug === 'notes/moving-old' ? { ...row, canonical_slug: 'notes/moving-b' } : row); };
    if (key === 'listSlugAliases') return async () => { throw new Error('link preparation read the alias rows apart from their live pages'); };
    const value = Reflect.get(target, key, receiver);
    return typeof value === 'function' ? value.bind(target) : value;
  } }) as BrainEngine;
  const outcome = await derive(racing, 'notes/source').then(result => ({ errors: result.errors, refused: null as string | null }),
    (error: unknown) => ({ errors: null, refused: String(error) }));
  expect({ outcome, reads, linked: await targets() }).toEqual({ outcome: { errors: 0, refused: null }, reads: 1, linked: ['notes/moving-b', 'notes/stable-new'] });
});
