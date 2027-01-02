/**
 * A page goes by every page it was made from, as far back as that goes (migration v371, gbrain_page_lineage): who reads
 * what was made from a closed page, over two and three steps and every way to read it, with real tokens; circles end;
 * and `who-can-read` names exactly the members whose tokens read the page.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { whoCanRead } from '../src/commands/access.ts';
import { setMemberLabelledOnly } from '../src/core/access/labelled-only.ts';
import { setMembersReadLineage } from '../src/core/access/lineage.ts';
import { setOwnerReadsRestricted } from '../src/core/access/owner.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { MIGRATIONS } from '../src/core/schema-migrations/registry.generated.ts';
import { declaredSlugsSql } from '../src/core/search/declared-origins.ts';
import { __resetPrivateVisibilityCacheForTests, privacyPartSql, withCallerAccess } from '../src/core/search/private-visibility.ts';
import { buildLineageBrain, HUB, type LineageBrain } from './helpers/access-lineage-fixture.ts';
import { testBackends } from './helpers/test-backends.ts';

const SRC = 'page-lineage';
const OWNER = 'owner-example', ALICE = 'alice-example', BOB = 'bob-example', LAB = 'lab-example';
const ORIGINS = {
  al: { slug: 'notes/al-example', fm: [`readable_by: [${ALICE}]`], derive: true },
  team: { slug: 'team/origin-example', fm: [], derive: true },
  priv: { slug: 'notes/priv-example', fm: ['visibility: private'], derive: true },
  open: { slug: 'notes/open-example', fm: [], derive: true },
} as const;
type Origin = keyof typeof ORIGINS;
const MEMBERS = { owner: OWNER, alice: ALICE, bob: BOB, lab: LAB } as const;
const CALLERS = [...Object.keys(MEMBERS), 'unbound', 'granted'];

interface Made { slug: string; origin: Origin; canary: string }
const made: Made[] = [];

async function add(b: LineageBrain, origin: Origin, slug: string, type: string, fm: string[]): Promise<void> {
  const canary = `zq${slug.replace(/[^a-z]/g, '')}word`;
  made.push({ slug, origin, canary });
  await importFromContent(b.engine, slug, ['---', `type: ${type}`, `title: ${slug}`, ...fm, '---', '', `Quarterly summary ${canary} here.`].join('\n'), { sourceId: SRC });
  await b.engine.addLink(slug, HUB, 'hub', 'mentions', 'fixture', undefined, undefined, { fromSourceId: SRC, toSourceId: SRC });
  await b.engine.executeRaw("INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, source, source_markdown_slug, valid_from) VALUES ($1, 'people/entity-example', $2, 'fact', 'world', 'fixture', $3, now())",
    [SRC, `Fact ${canary}fact`, slug]);
}

/** The slower paths ask for one page at a time, so they look at two ends of the chains. */
const atTheEnd = (slug: string) => /^third.*-(note|concept)$/.test(slug);
const SLOW = ['get_chunks', 'resolve_slugs', 'search', 'query', 'get_page at the end'];

/** The pages `who` reads, by every read path. Each has to say the same. */
async function reads(b: LineageBrain, who: string, paths: 'every' | 'quick' = 'every'): Promise<Record<string, string[]>> {
  __resetPrivateVisibilityCacheForTests();
  const [list, facts, links, graph] = await Promise.all([b.call(who, 'list_pages', { limit: 100 }), b.call(who, 'recall', { entity: 'people/entity-example', limit: 100 }),
    b.call(who, 'get_backlinks', { slug: HUB, limit: 200 }), b.call(who, 'traverse_graph', { slug: HUB, depth: 1, direction: 'in' })]);
  const out: Record<string, string[]> = {};
  const note = (path: string, m: Made, is: boolean) => { (out[path] ??= []); if (is) out[path]!.push(m.slug); };
  for (const m of made) {
    if (paths === 'every' || atTheEnd(m.slug)) note(paths === 'every' ? 'get_page' : 'get_page at the end', m, (await b.call(who, 'get_page', { slug: m.slug })).includes(m.canary));
    if (paths === 'every' && atTheEnd(m.slug)) {
      note('get_chunks', m, (await b.call(who, 'get_chunks', { slug: m.slug })).includes(m.canary));
      note('resolve_slugs', m, (await b.call(who, 'resolve_slugs', { partial: m.slug })).includes(`"${m.slug}"`));
      note('search', m, (await b.call(who, 'search', { query: m.canary, match: 'keyword' })).includes(`"${m.slug}"`));
      note('query', m, (await b.call(who, 'query', { query: m.canary, expand: false })).includes(`"${m.slug}"`));
    }
    note('list_pages', m, list.includes(`"${m.slug}"`));
    note('recall', m, facts.includes(`${m.canary}fact`));
    note('get_backlinks', m, links.includes(`"${m.slug}"`));
    note('traverse_graph', m, graph.includes(`"${m.slug}"`));
  }
  return out;
}
const of = (...origins: Origin[]) => made.filter(m => origins.includes(m.origin)).map(m => m.slug);
function expectReads(seen: Record<string, string[]>, slugs: string[], who: string, factSlugs = slugs): void {
  for (const [path, got] of Object.entries(seen)) expect({ who, path, got }).toEqual({ who, path, got: SLOW.includes(path) ? slugs.filter(atTheEnd) : path === 'recall' ? factSlugs : slugs });
}

for (const kind of testBackends()) describe(`every step a page was made from (${kind})`, () => {
  let b: LineageBrain;
  beforeAll(async () => {
    made.length = 0;
    b = await buildLineageBrain({ kind, store: 'database', src: SRC, tag: 'pl', origins: ORIGINS as never, rules: [{ id: 'team', prefix: 'team/', readable_by: [`member:${OWNER}`] }],
      members: Object.values(MEMBERS), owner: OWNER, callers: [...Object.entries(MEMBERS).map(([name, member]) => ({ name, member })), { name: 'unbound' }, { name: 'granted', grantedSources: true }] });
    for (const o of Object.keys(ORIGINS) as Origin[]) {
      const first = { atom: `atoms/${o}-atom`, df: `notes/${o}-derived`, concept: `concepts/${o}-concept`, event: `events/${o}-event` };
      for (const [n, from] of Object.entries(first)) await add(b, o, `second/${o}-of-${n}`, 'note', [`derived_from: [${from}]`]);
      await add(b, o, `second/${o}-linked`, 'note', [`derived_from: "[[${first.df}|The note]]"`]);
      await add(b, o, `second/${o}-atom`, 'atom', ['visibility: world', `source_slug: ${first.df}`]);
      await add(b, o, `second/${o}-event`, 'event', ['captured_via: life-chronicle:fixture', 'event:', `  depth: ${first.df}`]);
      await add(b, o, `third/${o}-note`, 'note', [`derived_from: [other/page, second/${o}-of-event]`]);
      await add(b, o, `third/${o}-concept`, 'concept', ['visibility: world', 'synthesized_by: fixture']);
      await b.engine.addLink(`third/${o}-concept`, `second/${o}-atom`, 'input', 'synthesized_from', 'concept-provenance', undefined, undefined, { fromSourceId: SRC, toSourceId: SRC });
      // An input closes the concept by its source_slug whatever its type is, and is itself as open as it says.
      await add(b, 'open', `inputs/${o}-note`, 'note', [`source_slug: ${ORIGINS[o].slug}`]);
      await add(b, o, `third/${o}-sourced`, 'concept', ['visibility: world', 'synthesized_by: fixture']);
      await b.engine.addLink(`third/${o}-sourced`, `inputs/${o}-note`, 'input', 'synthesized_from', 'concept-provenance', undefined, undefined, { fromSourceId: SRC, toSourceId: SRC });
      // Two that name each other, and one of them the chain.
      await add(b, o, `circle/${o}-one`, 'note', [`derived_from: [circle/${o}-two, second/${o}-of-df]`]);
      await add(b, o, `circle/${o}-two`, 'note', [`derived_from: [circle/${o}-one]`]);
    }
    await setMemberLabelledOnly(b.engine, LAB, true, { remote: false });
  }, 600_000);
  afterAll(async () => { await b?.close(); });

  test('only those who read the first page read what was made from it, on every path', async () => {
    expectReads(await reads(b, 'owner'), of('team', 'priv', 'open'), 'owner');
    expectReads(await reads(b, 'bob'), of('open'), 'bob');
    for (const who of ['alice', 'unbound']) expectReads(await reads(b, who, 'quick'), of('open'), who);
    expectReads(await reads(b, 'lab', 'quick'), [], 'lab');
    expectReads(await reads(b, 'granted'), of('priv', 'open'), 'granted', of('open'));
  }, 600_000);

  /** `who-can-read` against each member's own token. Whether a page is private is said beside the list. */
  async function agrees(pages: Made[]): Promise<void> {
    __resetPrivateVisibilityCacheForTests();
    for (const { slug } of pages) {
      const entry = (await whoCanRead(b.engine, slug, SRC))[0]!;
      const named = entry.members === 'every_source_reader' ? Object.values(MEMBERS).filter(m => m !== LAB) : entry.members;
      const read: string[] = [];
      for (const [who, id] of Object.entries(MEMBERS)) if (!(await b.call(who, 'get_page', { slug })).includes('"error"')) read.push(id);
      const expected = entry.private ? named.filter(m => m === OWNER) : named;
      expect({ slug, read: read.sort() }).toEqual({ slug, read: [...expected].sort() });
    }
  }
  test('who-can-read names the members whose tokens read it, whatever is turned on', async () => {
    await agrees(made);
    for (const [lineage, optIn] of [[true, false], [true, true], [false, true]] as const) {
      await setMembersReadLineage(b.engine, lineage, { remote: false });
      await setOwnerReadsRestricted(b.engine, optIn, { remote: false });
      await agrees(made.filter(m => atTheEnd(m.slug)));
    }
    await setOwnerReadsRestricted(b.engine, false, { remote: false });
    const said = (await whoCanRead(b.engine, 'third/team-note', SRC))[0]!;
    expect(said).toMatchObject({ readers: null, private: false, members: [OWNER] });
    expect(said.note).toContain('made from a page that names readers or sits under a folder rule');
    expect((await whoCanRead(b.engine, 'third/priv-note', SRC))[0]).toMatchObject({ private: true });
    expect((await whoCanRead(b.engine, 'third/open-note', SRC))[0]).toMatchObject({ private: false, members: 'every_source_reader' });
  }, 600_000);

  test('with members-read-lineage a member reads over every step what was made from the pages it reads', async () => {
    await setMembersReadLineage(b.engine, true, { remote: false });
    expectReads(await reads(b, 'alice'), of('al', 'open'), 'alice');
    expectReads(await reads(b, 'bob', 'quick'), of('open'), 'bob');
    await setMembersReadLineage(b.engine, false, { remote: false });
  }, 600_000);

  test('it opens with the first page, also where a rename moved the pages in between, and closes again', async () => {
    const mark = (to: string) => b.engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || $1::text::jsonb WHERE source_id = $2 AND slug = $3`, [JSON.stringify({ visibility: to }), SRC, ORIGINS.priv.slug]);
    await b.engine.executeRaw(`INSERT INTO slug_rename_history (source_id, old_slug, new_slug) VALUES ($1, 'notes/priv-derived', 'archive/priv-derived')`, [SRC]);
    await b.engine.executeRaw(`INSERT INTO slug_aliases (source_id, alias_slug, canonical_slug, notes) VALUES ($1, 'notes/priv-derived', 'archive/priv-derived', 'rename')`, [SRC]);
    await b.engine.executeRaw(`UPDATE pages SET slug = 'archive/priv-derived' WHERE source_id = $1 AND slug = 'notes/priv-derived'`, [SRC]);
    expectReads(await reads(b, 'bob', 'quick'), of('open'), 'bob');
    await mark('world');
    expectReads(await reads(b, 'bob', 'quick'), of('priv', 'open'), 'bob');
    await mark('private');
    expectReads(await reads(b, 'bob', 'quick'), of('open'), 'bob');
  }, 600_000);

  test('the functions and the statement that shadows pages say the same of every page', async () => {
    const both = await withCallerAccess({ remotePolicy: { privacyRelaxed: false, restricted: true, schemaVersion: 371 } as never }, () =>
      b.engine.executeRaw<{ slug: string; fn: boolean; inline: boolean }>(`SELECT p.slug, ${privacyPartSql('p')} AS fn, ${privacyPartSql('p', true)} AS inline FROM pages p WHERE p.source_id = $1`, [SRC]));
    expect(both.length).toBeGreaterThan(60);
    expect(both.filter(r => r.fn !== r.inline)).toEqual([]);
    expect(both.some(r => r.fn)).toBe(true);
    expect(both.some(r => !r.fn)).toBe(true);
  });

  test('the migration reads derived_from as declaredSlugsSql does, and runs again without harm', async () => {
    const entries = ['memos/plan', 'memos/plan.md', ['a/b', 'c.md'], '[[memos/plan|The plan]]', ['[[memos/plan#part]]'], [['memos/plan']], ['[The plan](../memos/The%20plan%20(v2).md)'], '[x](near.md)', '[x](calls/monday.md)',
      ['[x](../memos/caf%E9%20%00%20a%2.md)'], [`[[${SRC}:memos/plan]]`], ['2026-11-03T00:00:00.000Z', 2029], 2027, [['Q3', 2029]], { slug: 'x' }, null, [], ['see [[a]] and'], ['[[Memos/Q3\u00a0plan ™]]'], ['[x](https://example.com/a)']];
    const rows = await b.engine.executeRaw<{ n: number; fn: string[]; text: string[] }>(
      `SELECT p.n, gbrain_declared_slugs(p.source_id, p.slug, p.frontmatter) AS fn, ${declaredSlugsSql('p')} AS text
         FROM (SELECT (e.n)::int AS n, '${SRC}'::text AS source_id, 'digests/one'::text AS slug, jsonb_build_object('derived_from', e.v) AS frontmatter FROM jsonb_array_elements($1::text::jsonb) WITH ORDINALITY AS e(v, n)) p ORDER BY p.n`, [JSON.stringify(entries)]);
    expect(rows.length).toBe(entries.length);
    for (const r of rows) expect({ entry: entries[r.n - 1], slugs: r.fn }).toEqual({ entry: entries[r.n - 1], slugs: r.text });
    const v371 = MIGRATIONS.find(m => m.version === 371)!;
    for (let i = 0; i < 2; i++) await b.engine.runMigration(371, v371.sql!);
    expectReads(await reads(b, 'bob', 'quick'), of('open'), 'bob');
  }, 600_000);
});
