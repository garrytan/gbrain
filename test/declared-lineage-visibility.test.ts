/**
 * Declared lineage: a page whose `derived_from` frontmatter names a private
 * page is private to remote readers too. Found by gbrain-evals Cat 40, where an
 * unlabeled digest repeated a finance-only discount and remote agents reported
 * it after the labeled memo itself was hidden.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { serializeMarkdown } from '../src/core/markdown.ts';
import { renamePageOntoSlug } from '../src/commands/sync/rename-collision.ts';
import { operationsByName } from '../src/core/operations.ts';
import { slugifyPath } from '../src/core/sync.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';

const backends = testBackends();
const engines: BrainEngine[] = [];
let closePostgres: (() => Promise<void>) | undefined;

const pages = [
  ['finance/discount-memo', 'note', 'wombat finance only discount memo', { visibility: 'private' }],
  ['notes/world-note', 'note', 'wombat ordinary world note', {}],
  ['digests/from-private', 'note', 'wombat digest repeating the discount', { derived_from: ['finance/discount-memo', 'notes/world-note'] }],
  ['digests/from-private-md', 'note', 'wombat digest naming the memo file', { derived_from: 'finance/discount-memo.md' }],
  ['digests/from-world', 'note', 'wombat digest of world material', { derived_from: ['notes/world-note'] }],
  ['digests/from-missing', 'note', 'wombat digest of a page that does not exist', { derived_from: ['notes/never-written'] }],
] as const;
const hidden = ['finance/discount-memo', 'digests/from-private', 'digests/from-private-md'];
const visible = ['notes/world-note', 'digests/from-world', 'digests/from-missing'];

beforeAll(async () => {
  if (backends.includes('pglite')) {
    const engine = new PGLiteEngine();
    await engine.connect({}); await engine.initSchema(); engines.push(engine);
  }
  if (backends.includes('postgres')) {
    const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
    engines.push(pg.engine); closePostgres = pg.close;
  }
  for (const engine of engines) {
    for (const [slug, type, body, frontmatter] of pages) {
      const result = await importFromContent(engine, slug, serializeMarkdown(frontmatter, body, '', { type, title: slug, tags: [] }),
        { noEmbed: true, forceRechunk: true });
      expect(result.status).toBe('imported');
    }
  }
}, 120_000);

afterAll(async () => {
  for (const engine of engines) if (engine.kind === 'pglite') await engine.disconnect();
  await closePostgres?.();
});

const ctx = (engine: BrainEngine, remote: boolean) => ({ engine, config: { engine: engine.kind }, logger: { info() {}, warn() {}, error() {} },
  dryRun: false, remote, sourceId: 'default' }) as never;

describe('derived_from carries private visibility to derived pages', () => {
  test('remote list_pages hides pages derived from a private page; local lists everything', async () => {
    for (const engine of engines) {
      __resetPrivateVisibilityCacheForTests();
      const remote = ((await operationsByName.list_pages.handler(ctx(engine, true), { limit: 100 })) as Array<{ slug: string }>).map(r => r.slug);
      for (const slug of hidden) expect(remote).not.toContain(slug);
      for (const slug of visible) expect(remote).toContain(slug);
      const local = ((await operationsByName.list_pages.handler(ctx(engine, false), { limit: 100 })) as Array<{ slug: string }>).map(r => r.slug);
      for (const slug of [...hidden, ...visible]) expect(local).toContain(slug);
    }
  });

  test('remote get_page refuses a page derived from a private page', async () => {
    for (const engine of engines) {
      __resetPrivateVisibilityCacheForTests();
      for (const slug of ['digests/from-private', 'digests/from-private-md']) {
        await expect(operationsByName.get_page.handler(ctx(engine, true), { slug })).rejects.toThrow('Page not found');
        const local = await operationsByName.get_page.handler(ctx(engine, false), { slug }) as { slug: string };
        expect(local.slug).toBe(slug);
      }
      const world = await operationsByName.get_page.handler(ctx(engine, true), { slug: 'digests/from-world' }) as { slug: string };
      expect(world.slug).toBe('digests/from-world');
    }
  });

  test('remote keyword search does not return derived-private text', async () => {
    for (const engine of engines) {
      __resetPrivateVisibilityCacheForTests();
      const rows = await engine.searchKeyword('wombat', { limit: 50, excludePrivate: true });
      const slugs = rows.map(r => r.slug);
      for (const slug of hidden) expect(slugs).not.toContain(slug);
      expect(slugs).toContain('digests/from-world');
    }
  });

  test('a derived page and an event read the same through every rename of their origin', async () => {
    const pairs = [['one', 'archive/one', false], ['two', 'archive/two', true]] as const;
    for (const engine of engines) {
      for (const [name, moved, reused] of pairs) {
        const origin = `renamed/${name}`, digest = `digests/renamed-${name}`, event = `events/renamed-${name}`, open = `digests/open-${name}`;
        const put = async (slug: string, type: string, frontmatter: Record<string, unknown>, body: string) => expect((await importFromContent(engine, slug,
          serializeMarkdown(frontmatter, body, '', { type, title: slug, tags: [] }), { noEmbed: true, forceRechunk: true })).status).toBe('imported');
        await put(origin, 'note', { visibility: 'private' }, `narwhal${name} private memo`);
        await put(digest, 'note', { derived_from: ['notes/world-note', `${origin}.md`] }, `narwhal${name} digest of the memo`);
        await put(event, 'event', { visibility: 'world', captured_via: 'life-chronicle:test', event: { depth: digest } }, `narwhal${name} event from the digest`);
        await put(open, 'note', { derived_from: ['notes/world-note'] }, `narwhal${name} digest of open material`);
        const rename = async (from: string, to: string) => expect(await renamePageOntoSlug(engine, { sourceId: 'default', oldSlug: from, newSlug: to, to: `${to}.md` })).toBe('renamed');
        const seen = async () => {
          __resetPrivateVisibilityCacheForTests();
          const get = async (slug: string) => operationsByName.get_page.handler(ctx(engine, true), { slug }).then(() => true, () => false);
          const listed = ((await operationsByName.list_pages.handler(ctx(engine, true), { limit: 100 })) as Array<{ slug: string }>).map(r => r.slug);
          const found = (await engine.searchKeyword(`narwhal${name}`, { limit: 50, excludePrivate: true })).map(r => r.slug);
          return Object.fromEntries(await Promise.all([digest, event, open].map(async slug => [slug, [await get(slug), listed.includes(slug), found.includes(slug)]])));
        };
        const expected = { [digest]: [false, false, false], [event]: [false, false, false], [open]: [true, true, true] };
        expect(await seen()).toEqual(expected);
        await rename(origin, moved);
        expect(await seen()).toEqual(expected);
        if (reused) {
          await put('notes/takes-the-name', 'note', {}, 'an ordinary page that gets this name');
          await rename('notes/takes-the-name', origin);
          expect(await seen()).toEqual(expected);
        }
        await rename(moved, `${moved}-again`);
        expect(await seen()).toEqual(expected);
      }
    }
  });

  /** Each way to write a link to `memos/Discount Plan (v2).md`, whose page is memos/discount-plan-v2, from digests/links-*. */
  const links: Array<[string, string]> = [
    ['wiki', `["[[memos/discount-plan-v2]]"]`],
    ['wiki-one', `"[[memos/discount-plan-v2]]"`],
    ['wiki-bare', `[[memos/discount-plan-v2]]`],
    ['wiki-bare-list', `\n  - [[memos/discount-plan-v2|The plan]]\n  - notes/world-note`],
    ['wiki-title', `["[[memos/discount-plan-v2|The plan]]"]`],
    ['wiki-heading', `["[[memos/discount-plan-v2#Part two]]"]`],
    ['wiki-file', `["[[memos/Discount Plan (v2).md]]"]`],
    ['wiki-source', `["[[default:memos/discount-plan-v2]]"]`],
    ['md-top', `["[The plan](memos/discount-plan-v2.md)"]`],
    ['md-up', `["[The plan](../memos/discount-plan-v2.md)"]`],
    ['md-slash', `["[The plan](/memos/discount-plan-v2)"]`],
    ['md-file', `["[The [old] plan](<../memos/Discount Plan (v2).md> 'plan')"]`],
    ['md-coded', `["[The plan](../memos/Discount%20Plan%20(v2).md#part)"]`],
    ['md-mixed', `["notes/world-note", "[The plan](../memos/discount-plan-v2.md)"]`],
  ];
  /** Entries that name no page here, or another one: they close nothing. */
  const others: Array<[string, string]> = [
    ['other-source', `["[[elsewhere:memos/discount-plan-v2]]"]`],
    ['other-site', `["[The plan](https://example.com/memos/discount-plan-v2)"]`],
    ['in-words', `["see [[memos/discount-plan-v2]] and more"]`],
    ['other-folder', `["[The plan](discount-plan-v2.md)", "[[notes/world-note]]"]`],
    ['empty', `["[[]]", "[[#part]]", "[x]()", 5, null]`],
  ];
  const origin = 'memos/discount-plan-v2';
  const save = async (engine: BrainEngine, slug: string, frontmatter: string, body: string) => expect((await importFromContent(engine, slug,
    `---\ntype: note\ntitle: ${slug}\n${frontmatter}\n---\n${body}\n`, { noEmbed: true, forceRechunk: true })).status).toBe('imported');
  const open = async (engine: BrainEngine) => {
    __resetPrivateVisibilityCacheForTests();
    const listed = ((await operationsByName.list_pages.handler(ctx(engine, true), { limit: 100 })) as Array<{ slug: string }>).map(r => r.slug);
    const found = (await engine.searchKeyword('okapi', { limit: 100, excludePrivate: true })).map(r => r.slug);
    const got: string[] = [];
    for (const [name] of [...links, ...others]) await operationsByName.get_page.handler(ctx(engine, true), { slug: `digests/links-${name}` }).then(() => got.push(name), () => {});
    for (const seen of [listed, found]) expect(seen.filter(slug => slug.startsWith('digests/links-')).map(slug => slug.slice('digests/links-'.length)).sort()).toEqual([...got].sort());
    return got;
  };
  const names = (list: Array<[string, string]>) => list.map(([name]) => name);

  test('a link in derived_from counts as the page it names, also when that page is closed later, named to readers or purged', async () => {
    for (const engine of engines) {
      await save(engine, origin, 'visibility: world', 'okapi plan');
      for (const [name, from] of [...links, ...others]) await save(engine, `digests/links-${name}`, `derived_from: ${from}`, `okapi digest ${name}`);
      expect(await open(engine)).toEqual(names([...links, ...others]));
      await save(engine, origin, 'readable_by: [alice-example]', 'okapi plan');
      expect(await open(engine)).toEqual(names(others));
      await save(engine, origin, 'visibility: private', 'okapi plan');
      expect(await open(engine)).toEqual(names(others));
      await operationsByName.delete_page.handler(ctx(engine, false), { slug: origin, purge: true, request_id: randomUUID(),
        expected_revision: (await engine.readPageSnapshot(origin, { sourceId: 'default' }))!.revision });
      expect(await engine.executeRaw('SELECT 1 FROM pages WHERE slug = $1', [origin])).toEqual([]);
      expect(await open(engine)).toEqual(names(others));
    }
  }, 120_000);

  /** A page's file, the folder of the summary, and the link to that page as an editor or YAML leaves it. */
  const written: Array<[string, string, string]> = [
    ['riunioni/Perché no.md', 'digests', `["[x](../riunioni/Perch%C3%A9%20no.md)"]`],
    ['会議/計画・案.md', 'digests', `["[x](../%E4%BC%9A%E8%AD%B0/%E8%A8%88%e7%94%bb%E3%83%BB%E6%A1%88.md)"]`],
    ['memos/Dora’s plan.md', 'digests', `["[x](<../memos/Dora%E2%80%99s plan.md>)"]`],
    ['memos/100% sure 🚀.md', 'digests', `["[x](../memos/100%%20sure%20%F0%9F%9A%80.md)"]`],
    ['memos/caf%E9 %00 a%2.md', 'digests', `["[x](../memos/caf%E9%20%00%20a%2.md)"]`],
    ['memos/Part #2.md', 'digests', `["[x](../memos/Part%20%232.md#part)"]`],
    ['meetings/call.md', 'digests', `["[Other](../notes/other.md) [The call](../meetings/call.md)"]`],
    ['meetings/call-2.md', 'digests', `"[[notes/other]] [Other](<../notes/other.md> \\"o\\") [The call](<../meetings/call-2.md> 'c')"`],
    ['2026-11-03.md', 'digests', '[[2026-11-03]]'],
    ['2026-11-04.md', 'digests', '2026-11-04'],
    ['2026-11-05.md', 'digests', '\n  - notes/world-note\n  - 2026-11-05'],
    ['2026-11-06.md', 'journal', '\n  - [[2026-11-06]]\n  - notes/world-note'],
    ['2026.md', 'digests', '[[2026]]'],
    ['2027.md', 'digests', '2027'],
    ['2028.md', 'digests', '[2028]'],
    ['Q3, 2029.md', 'digests', '[[Q3, 2029]]'],
    ['2030, 2031.md', 'digests', '[[2030, 2031]]'],
    ['Temp, -5.md', 'digests', '[[Temp, -5]]'],
    ['2026-11-07, Notes.md', 'digests', '[[2026-11-07, Notes]]'],
    ['Notes, 2026-11-08.md', 'digests', '[[Notes, 2026-11-08]]'],
    ['meetings/Perché sì/Città.md', 'meetings', `["[x](Perch%C3%A9%20s%C3%AC/Citt%C3%A0.md)"]`],
    ['meetings/calls/monday.md', 'meetings', `["[Monday](calls/monday.md)"]`],
    ['meetings/calls/tuesday.md', 'digests', `["[Tuesday](meetings/calls/tuesday.md)"]`],
    ['Memos/Q3\u00a0plan.md', 'digests', `["[[Memos/Q3\u00a0plan]]"]`],
    ['Memos/Call 3.14\u202fPM.md', 'digests', `["[[Memos/Call 3.14\u202fPM]]"]`],
    ['memos/Acme™ pricing.md', 'digests', `["[[memos/Acme™ pricing]]"]`],
    ['memos/Plan № 5.md', 'digests', `["[[memos/Plan № 5]]"]`],
    ['memos/Store at 21 ℃ ～［a］.md', 'digests', `["[[memos/Store at 21 ℃ ～［a］]]"]`],
  ];
  test('a link counts as its page with coded letters, as the last of two, as a date or number, into a subfolder and with signs', async () => {
    for (const engine of engines) {
      const made = written.map(([file, folder], i) => ({ page: slugifyPath(file), digest: `${folder}/written-${i}` }));
      const seen = async () => {
        __resetPrivateVisibilityCacheForTests();
        const got = await Promise.all(made.map(({ digest }) => operationsByName.get_page.handler(ctx(engine, true), { slug: digest }).then(() => true, () => false)));
        return written.filter((_, i) => got[i]).map(([file]) => file);
      };
      for (const [i, { page, digest }] of made.entries()) {
        await save(engine, page, 'visibility: world', `page ${i}`);
        await save(engine, digest, `derived_from: ${written[i]![2]}`, `digest ${i}`);
      }
      expect(await seen()).toEqual(written.map(([file]) => file));
      for (const [i, { page }] of made.entries()) await save(engine, page, 'visibility: private', `page ${i}`);
      expect(await seen()).toEqual([]);
      for (const { page } of made) await operationsByName.delete_page.handler(ctx(engine, false), { slug: page, purge: true, request_id: randomUUID(),
        expected_revision: (await engine.readPageSnapshot(page, { sourceId: 'default' }))!.revision });
      expect(await seen()).toEqual([]);
    }
  }, 180_000);
});
