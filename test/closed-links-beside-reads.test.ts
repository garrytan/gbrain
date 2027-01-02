/**
 * A link that only text some readers don't get states keeps that mark, or stays closed until it has one, through the
 * paths beside a plain read: links kept by a rebuild, code references, two pages that become one, the ledger's history,
 * what an answer was made from, relationship state and the pages around a named entity. Links from before the marks have
 * none (closed-mark.ts). PGLite, and Postgres when DATABASE_URL is set. Synthetic data only.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { renderFactsTable } from '../src/core/facts-fence.ts';
import { readBeliefHistory } from '../src/core/belief/history.ts';
import { reconcileSlug } from '../src/core/belief/coverage-report.ts';
import { withBeliefBatch } from '../src/core/belief/ledger.ts';
import { runReconcileLinks } from '../src/commands/reconcile-links.ts';
import { mergePhantomLinks, movePhantomFacts } from '../src/core/cycle/phantom-redirect.ts';
import { movePageRecords } from '../src/core/page-state/carry-records.ts';
import { archivedMentionTargets } from '../src/core/engine-sql/archived-mention-targets.ts';
import { refreshRelationships } from '../src/core/link-relationships.ts';
import { openLinkSql, withCallerAccess } from '../src/core/search/private-visibility.ts';
import { entityAnchoredPages } from '../src/core/search/entity-anchor.ts';
import { namesHiddenLink } from '../src/core/trust/hidden-inputs.ts';
import { runMentionPass } from '../src/core/mentions/pass.ts';
import { v365 } from '../src/core/schema-migrations/v365-links-marked-since.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { conversationBody } from './helpers/conversation-page.ts';
import { testBackends } from './helpers/test-backends.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { beliefBrain, beliefEngineCase, beliefPage } from './helpers/belief-ledger.ts';

const table = (...claims: Array<[string, string]>) => renderFactsTable(claims.map(([claim, visibility], i) => ({ rowNum: i + 1, claim, kind: 'fact', confidence: 1, visibility, notability: 'medium', active: true })) as never);

for (const kind of testBackends()) describe(`closed links beside the plain reads (${kind})`, () => {
  let engine: BrainEngine; let close: () => Promise<void>;
  const id: Record<string, number> = {};
  const page = async (slug: string, body = 'Text.', type = 'person', sourceId = 'default') => {
    id[slug] = Number((await engine.putPage(slug, { type, title: slug.split('/')[1]!.split('-').map(w => w[0]!.toUpperCase() + w.slice(1)).join(' '), compiled_truth: body, timeline: '', ...(type === 'code' ? { page_kind: 'code' as const } : {}) }, { sourceId })).id);
    return id[slug]!;
  };
  const link = async (from: number, to: number, more: { type?: string; source?: string; kind?: string | null; field?: string | null; context?: string; origin?: number | null } = {}) => Number((await engine.executeRaw<{ id: number }>(
    'INSERT INTO links (from_page_id, to_page_id, link_type, link_source, link_kind, origin_field, context, origin_page_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id',
    [from, to, more.type ?? 'knows', more.source ?? 'markdown', more.kind ?? null, more.field ?? null, more.context ?? '', more.origin ?? null]))[0]!.id);
  const privateFact = (slug: string, fact: string) => engine.executeRaw(`INSERT INTO facts (source_id, entity_slug, source_markdown_slug, row_num, fact, visibility, source) VALUES ('default', $1, $1, 1, $2, 'private', 'fence')`, [slug, fact]);
  const upgraded = async () => {
    await engine.executeRaw('UPDATE pages SET links_extracted_at = now() - interval \'1 day\'');
    await engine.executeRaw('DELETE FROM page_mention_state');
    await engine.executeRaw(v365.sql!);
  };
  const open = async (from: number, to: number) => (await engine.executeRaw<{ open: boolean }>(`SELECT ${openLinkSql('l')} AS open FROM links l WHERE l.from_page_id = $1 AND l.to_page_id = $2 ORDER BY l.id`, [from, to])).map(r => r.open);
  const field = async (from: number, to: number) => (await engine.executeRaw<{ f: string | null }>('SELECT origin_field AS f FROM links WHERE from_page_id = $1 AND to_page_id = $2 ORDER BY id', [from, to])).map(r => r.f);

  beforeAll(async () => {
    if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { engine = new PGLiteEngine(); await engine.connect({ engine: 'pglite' } as never); await engine.initSchema(); close = () => engine.disconnect(); }
    await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
  }, 120_000);
  beforeEach(async () => {
    await engine.executeRaw('DELETE FROM pages'); await engine.executeRaw('DELETE FROM facts'); await engine.executeRaw(`DELETE FROM config WHERE key = '_internal.links_marked_since'`);
  });
  afterAll(async () => { await close?.(); }, 60_000);

  test('a rebuild of the mentions keeps the mark of a link into an archived source', async () => {
    await engine.executeRaw("INSERT INTO sources (id, name) VALUES ('old', 'old') ON CONFLICT DO NOTHING");
    const [a, b] = [await page('people/alice-example'), await page('people/bob-example', 'Text.', 'person', 'old')];
    await link(a, b, { type: 'mentions', source: 'mentions', field: 'private_fact' });
    expect(await archivedMentionTargets(engine, 'default', 'people/alice-example', ['default'])).toMatchObject([{ to_slug: 'people/bob-example', origin_field: 'private_fact' }]);
  });

  test('a typed mention from before the marks is closed beside a closed row, and the mention pass marks it', async () => {
    const [a, b, c] = [await page('people/alice-example', `${table(['Alice met Bob Vetch', 'private'])}\n\nCarl Thistle is a friend.`), await page('people/bob-vetch'), await page('people/carl-thistle')];
    await privateFact('people/alice-example', 'Alice met Bob Vetch');
    for (const to of [b, c]) await link(a, to, { type: 'met', source: 'mentions', kind: 'typed_ner', context: 'Somebody else' });
    await upgraded();
    expect([await open(a, b), await open(a, c)]).toEqual([[false], [false]]);
    expect((await runMentionPass(engine)).state).toBe('complete');
    expect([await field(a, b), await field(a, c)]).toEqual([['private_fact'], [null]]);
    expect([await open(a, b), await open(a, c)]).toEqual([[false], [true]]);
  });

  test('an open name gets its own link beside a written one that is not marked yet, and the page is read again once', async () => {
    const [a, b] = [await page('people/alice-example', `${table(['Alice met [[people/bob-vetch]]', 'private'])}\n\nBob Vetch is a friend.`), await page('people/bob-vetch')];
    await privateFact('people/alice-example', 'Alice met [[people/bob-vetch]]');
    await link(a, b, { context: 'Alice met [[people/bob-vetch]]' });
    await upgraded();
    // One page at a time: no page keeps its place in the next pass.
    for (let i = 0; i < 2; i++) expect(await runMentionPass(engine, { maxPages: 1 })).toMatchObject({ pages: 1, skipped: 0 });
    expect(await runMentionPass(engine)).toMatchObject({ pages: 0, skipped: 0, remaining: 0, state: 'complete' });
    expect([await open(a, b), await field(a, b)]).toEqual([[false, true], [null, null]]);
    expect((await engine.executeRaw<{ slug: string }>('SELECT slug FROM pages WHERE links_extracted_at IS NULL')).map(r => r.slug)).toEqual(['people/alice-example']);
  });

  test('a name in the open gets its link when a save closed the written one and its links are not read yet', async () => {
    const [a, b] = [await page('people/alice-example', 'Alice met [[people/bob-vetch]].'), await page('people/bob-vetch')];
    await link(a, b, { context: 'Alice met [[people/bob-vetch]].' });
    await engine.executeRaw(`UPDATE pages SET links_extracted_at = now() - interval '1 minute', updated_at = now() - interval '1 hour'`);
    await runMentionPass(engine);
    expect(await field(a, b)).toEqual([null]);
    await page('people/alice-example', `${table(['Alice met [[people/bob-vetch]]', 'private'])}\n\nBob Vetch is a friend.`);
    await runMentionPass(engine);
    expect((await engine.executeRaw<{ s: string; f: string | null }>('SELECT link_source AS s, origin_field AS f FROM links WHERE from_page_id = $1 ORDER BY id', [a]))).toContainEqual({ s: 'mentions', f: null });
  });

  test('a code reference that only a private row names is marked, both ways', async () => {
    await page('guides/sync-example', `${table(['See src/core/secret.ts:12 and src/core/both.ts:1', 'private'], ['See src/core/world.ts', 'world'])}\n\nRead src/core/both.ts:7 first.`, 'guide');
    for (const slug of ['src-core-secret-ts', 'src-core-both-ts', 'src-core-world-ts']) { await engine.putPage(slug, { type: 'code', page_kind: 'code', title: slug, compiled_truth: 'code', timeline: '' }); }
    await runReconcileLinks(engine);
    const rows = await engine.executeRaw<{ from: string; to: string; f: string; context: string }>('SELECT f.slug AS "from", t.slug AS "to", l.origin_field AS f, l.context FROM links l JOIN pages f ON f.id = l.from_page_id JOIN pages t ON t.id = l.to_page_id');
    const mark = (slug: string) => rows.filter(r => r.from === slug || r.to === slug).map(r => r.f);
    expect([mark('src-core-secret-ts'), mark('src-core-both-ts'), mark('src-core-world-ts')]).toEqual([['private_fact', 'private_fact'], ['compiled_truth', 'compiled_truth'], ['compiled_truth', 'compiled_truth']]);
    expect(rows.find(r => r.to === 'src-core-both-ts')!.context).toBe('cited at src/core/both.ts:7');
  });

  test('a code reference of a page kept in segments is as open as its row, or the text after the table', async () => {
    await engine.setConfig('pages.segmented_storage', 'on');
    const slug = 'guides/long-example', names = ['dated', 'open', 'secret', 'world'];
    await importFromContent(engine, slug, `---\ntype: guide\ntitle: Long Example\n---\n\nRead src/core/open.ts first.\n\n${conversationBody(2_600_000, { seed: 1 })}\n\n${table(['See src/core/world.ts', 'world'], ['See src/core/secret.ts', 'private'])}\n\n<!-- timeline -->\n\n- **2026-01-02** | Read src/core/dated.ts\n`, { noEmbed: true, sourceId: 'default' });
    expect((await engine.readPageSnapshot(slug, { sourceId: 'default' }))!.page.body_storage).toBe('segmented');
    for (const name of names) await engine.putPage(`src-core-${name}-ts`, { type: 'code', page_kind: 'code', title: name, compiled_truth: 'code', timeline: '' });
    await runReconcileLinks(engine);
    const rows = await engine.executeRaw<{ to: string; f: string }>(`SELECT t.slug AS "to", l.origin_field AS f FROM links l JOIN pages f ON f.id = l.from_page_id JOIN pages t ON t.id = l.to_page_id WHERE f.slug = $1 ORDER BY 1`, [slug]);
    expect(rows.map(r => [r.to, r.f])).toEqual(names.map(name => [`src-core-${name}-ts`, name === 'secret' ? 'private_fact' : 'compiled_truth']));
  }, 120_000);

  test('two pages become one: the open link stays open, what was never marked stays closed, and neither waits for the kept page', async () => {
    const [old, kept, b, c, d, e] = [await page('people/old-example'), await page('people/kept-example', table(['Plays chess', 'world'])), await page('people/bob-vetch'), await page('people/carl-thistle'), await page('people/dana-example'), await page('people/erin-example')];
    await link(old, b, { context: 'rows with Bob on Sundays' }); await link(kept, b, { field: 'private_fact' });
    await link(old, c, { context: 'met Carl in secret' }); await link(old, d, { context: 'plays chess with Dana' }); await link(old, e, { type: 'met', source: 'mentions', kind: 'typed_ner', context: 'Erin' });
    await engine.executeRaw(`INSERT INTO wanted_links (source_id, origin_page_id, producer, ref_kind, target_source_id, target_ref, context, checked_at) VALUES ('default', $1, 'body', 'slug', 'default', 'people/ghost-example', 'met Carl in secret', now()), ('default', $1, 'body', 'slug', 'default', 'people/open-example', 'rows on Sundays', now())`, [old]);
    await upgraded();
    await runMentionPass(engine);
    await engine.markPagesExtractedBatch([{ slug: 'people/kept-example', source_id: 'default' }], new Date().toISOString());
    // Both pages have a row 1: the one of the page that goes loses its number.
    await privateFact('people/old-example', 'met Carl in secret');
    await engine.executeRaw(`INSERT INTO facts (source_id, entity_slug, source_markdown_slug, row_num, fact, visibility, source) VALUES ('default', 'people/kept-example', 'people/kept-example', 1, 'Plays chess', 'world', 'fence')`);
    await engine.transaction(tx => movePageRecords(tx, 'default', { id: old, slug: 'people/old-example' }, { id: kept, slug: 'people/kept-example' }));
    expect([await open(kept, b), await open(kept, c), await open(kept, d), await open(kept, e)]).toEqual([[true], [false], [true], [true]]);
    expect([await field(kept, c), await field(kept, d)]).toEqual([['closed_text'], [null]]);
    expect(await engine.executeRaw('SELECT target_ref, context FROM wanted_links WHERE origin_page_id = $1 ORDER BY 1', [kept])).toEqual([{ target_ref: 'people/ghost-example', context: '[closed_text] met Carl in secret' }, { target_ref: 'people/open-example', context: 'rows on Sundays' }]);
    expect((await engine.executeRaw<{ due: boolean }>('SELECT links_extracted_at IS NULL AS due FROM pages WHERE id = $1', [kept]))[0]!.due).toBe(false);
  });

  test('a stray page joins its real one the same way, whatever rows the real one holds', async () => {
    const [stray, real, b, c, d, e] = [await page('people/alice'), await page('people/alice-example'), await page('people/bob-vetch'), await page('people/carl-thistle'), await page('people/dana-example'), await page('people/erin-example')];
    await link(b, stray, { origin: b }); await link(b, real, { origin: b, field: 'closed_text' });
    await link(c, stray, { origin: c, field: 'private_fact' }); await link(c, real, { origin: c });
    await link(stray, d, { origin: stray, context: 'met Dana in secret' }); await link(stray, e, { origin: stray, context: 'plays chess with Erin' });
    await upgraded();
    await engine.markPagesExtractedBatch(['people/bob-vetch', 'people/carl-thistle', 'people/alice-example'].map(slug => ({ slug, source_id: 'default' })), new Date().toISOString());
    await privateFact('people/alice', 'met Dana in secret'); await privateFact('people/alice-example', 'Owes money');
    await engine.transaction(async tx => {
      await movePhantomFacts(tx, 'default', 'people/alice', 'people/alice-example', new Map([[1, 1]]), stray, real);
      await mergePhantomLinks(tx, stray, real);
    });
    expect([await field(b, real), await field(c, real), await field(real, d), await field(real, e)]).toEqual([[null], [null], ['closed_text'], [null]]);
  });

  test('two pages become one while the open page has no closed row: an open name stays open beside the kept page\'s private row', async () => {
    const [stray, real, b] = [await page('people/alice'), await page('people/alice-example'), await page('people/bob-vetch')];
    await link(stray, b, { type: 'met', source: 'mentions', kind: 'typed_ner', context: 'Bob Vetch' });
    await privateFact('people/alice-example', 'Owes money');
    await upgraded();
    await engine.executeRaw(`INSERT INTO page_mention_state (page_id, source_id, mention_version) VALUES ($1, 'default', 9)`, [real]);
    await engine.transaction(tx => movePageRecords(tx, 'default', { id: stray, slug: 'people/alice' }, { id: real, slug: 'people/alice-example' }));
    expect([await field(real, b), await open(real, b)]).toEqual([[null], [true]]);
  });

  test('an open name gets its own link beside one of a remote save that nothing reads again', async () => {
    const [a, b] = [await page('people/alice-example', `${table(['Alice met [[people/bob-vetch]]', 'private'])}\n\nBob Vetch is a friend.`), await page('people/bob-vetch')];
    await privateFact('people/alice-example', 'Alice met [[people/bob-vetch]]');
    await link(a, b, { source: 'mcp-remote-mention', context: 'Alice met [[people/bob-vetch]]' });
    await engine.executeRaw(`UPDATE links SET created_at = now() - interval '1 day'`);
    await upgraded();
    expect((await runMentionPass(engine)).state).toBe('complete');
    expect(await open(a, b)).toEqual([false, true]);
  });

  test('an answer made with a closed link, relationship state and the pages around an entity leave it to those who read it', async () => {
    const [a, b, c] = [await page('people/alice-example', 'Text.'), await page('companies/widget-co', 'Text.', 'company'), await page('people/carl-thistle', 'Text.')];
    await link(a, b, { type: 'works_at', field: 'private_fact' }); await link(c, b, { type: 'works_at' });
    const named = (from: string) => namesHiddenLink(engine, [{ sourceId: 'default', from, toSourceId: 'default', to: 'companies/widget-co', type: 'works_at' }], 'default');
    expect([await named('people/alice-example'), await named('people/carl-thistle')]).toEqual([true, false]);
    await refreshRelationships(engine, [a, c].map(from => ({ from_page_id: from, to_page_id: b, link_type: 'works_at' })));
    const scopes = async (from: number) => (await engine.executeRaw<{ scope: string }>('SELECT scope FROM link_relationships WHERE from_page_id = $1 ORDER BY 1', [from])).map(r => r.scope);
    expect([await scopes(a), await scopes(c)]).toEqual([['all'], ['all', 'world']]);
    const around = async (filter?: string) => (await entityAnchoredPages(engine, 'default', 'companies/widget-co', 10, filter)).pages.map(p => p.slug).sort();
    expect([await around(), await around(openLinkSql('l'))]).toEqual([['people/alice-example', 'people/carl-thistle'], ['people/carl-thistle']]);
  });
});

for (const engineCase of testBackends().map(beliefEngineCase)) test(`the recorded history of a link from before the marks is closed on a page that holds or held a private row (${engineCase.name})`, async () => {
  await beliefBrain(async b => {
    await b.put('companies/widget-co', beliefPage({ facts: ['Widget Co sells widgets'] }));
    for (const slug of ['people/alice-example', 'people/bob-example']) for (const links of [[], ['companies/widget-co']]) await b.put(slug, beliefPage({ facts: ['Likes tea'], links }));
    const history = async (slug: string, remote: boolean) => (await readBeliefHistory(b.engine, { sourceId: b.sourceId, slug, remote })).filter(e => e.subject_kind === 'link').length;
    expect(await history('people/alice-example', false)).toBeGreaterThan(0);
    expect(await history('people/alice-example', true)).toBeGreaterThan(0);
    // As an earlier version recorded them.
    await b.engine.executeRaw(`UPDATE belief_events SET cause = cause #- '{label,mark}' WHERE subject_kind = 'link'`);
    await b.engine.executeRaw(v365.sql!);
    await b.put('people/alice-example', beliefPage({ facts: ['Likes tea', { claim: 'Owes money', visibility: 'private' }], links: ['companies/widget-co'] }));
    expect([await history('people/alice-example', true), await history('people/bob-example', true) > 0]).toEqual([0, true]);
    await b.put('people/alice-example', beliefPage({ facts: ['Likes tea'], links: ['companies/widget-co'] }));
    expect(await history('people/alice-example', true)).toBe(0);
    expect(await history('people/alice-example', false)).toBeGreaterThan(0);

    // A page that has another name now can't tell any more what it held: its rows went along.
    for (const table of ['pages', 'belief_page_lifetimes']) await b.engine.executeRaw(`UPDATE ${table} SET slug = 'people/robert-example' WHERE slug = 'people/bob-example'`);
    expect([await history('people/bob-example', true), await history('people/bob-example', false) > 0]).toEqual([0, true]);
  }, { databaseUrl: engineCase.databaseUrl });
}, 180_000);

for (const engineCase of testBackends().map(beliefEngineCase)) {
  const person = (body: string, dated = '', company = '') => `---\ntype: person\ntitle: Example Person\n${company}---\n\n${body}\n\n## Timeline\n\n${dated ? `- **2025-03-01** | ${dated}\n` : ''}`;
  const ACME = '[[companies/acme-example]]', FACT = table([`Works at ${ACME}`, 'private']);
  type Brain = Parameters<Parameters<typeof beliefBrain>[0]>[0];
  // The line of a date states a link of its own, a plain mention.
  const events = async (b: Brain, slug: string, remote: boolean, kind = 'link') =>
    (await readBeliefHistory(b.engine, { sourceId: b.sourceId, slug, remote })).filter(e => e.subject_kind === kind && e.subject_key.includes('"works_at"')).map(e => e.event_type);
  const dates = (b: Brain, slug: string, remote: boolean) => events(b, slug, remote, 'link_transition');
  const rename = async (b: Brain, from: string, to: string) => { for (const t of ['pages', 'belief_page_lifetimes']) await b.engine.executeRaw(`UPDATE ${t} SET slug = $2 WHERE slug = $1`, [from, to]); };

  test(`the recorded history of a link and its dates follows the text of each save (${engineCase.name})`, async () => {
    await beliefBrain(async b => {
      await b.put('companies/acme-example', beliefPage({ prose: 'Acme sells anvils.' }));

      // The dates of an open link: one a later save added, and one that was there from the first.
      await b.put('people/bob-example', person('Bob is a person.'));
      for (const slug of ['people/bob-example', 'people/alice-example']) {
        await b.put(slug, person(`Works at ${ACME}.`));
        await b.put(slug, person(`Works at ${ACME}.`, `Left ${ACME}`));
        expect(await dates(b, slug, false)).toEqual(['link.transition_added']);
        expect(await dates(b, slug, true)).toEqual(['link.transition_added']);
      }
      await rename(b, 'people/bob-example', 'people/robert-example');
      expect(await dates(b, 'people/bob-example', true)).toEqual(['link.transition_added']);

      // Only a private row states it now: its history and its dates go along, under the old name too, whether the date's line stays or goes in the same save.
      await b.put('people/robert-example', person(FACT, `Left ${ACME}`));
      await b.put('people/alice-example', person(FACT));
      for (const slug of ['people/bob-example', 'people/robert-example', 'people/alice-example']) {
        expect((await events(b, slug, false)).length + (await dates(b, slug, false)).length).toBeGreaterThan(0);
        expect([await events(b, slug, true), await dates(b, slug, true)]).toEqual([[], []]);
      }
      const granted = await withCallerAccess({ privateFactSources: [b.sourceId] }, () => events(b, 'people/alice-example', true));
      expect(granted).toEqual(await events(b, 'people/alice-example', false));

      // Stated in the open again: it shows from that save on, with its date.
      await b.put('people/alice-example', person(`Works at ${ACME}.`, `Left ${ACME}`));
      expect((await events(b, 'people/alice-example', true)).length).toBeGreaterThan(0);
      expect(await dates(b, 'people/alice-example', true)).toEqual(['link.transition_added', 'link.transition_added']);

      // A date is as open as the most open of its links, and one that names no link of the page is open like its line.
      const COMPANY = 'company: companies/acme-example\n';
      await b.put('people/carol-example', person('Carol is a person.', '', COMPANY));
      for (const body of ['Carol is a person.', FACT]) {
        await b.put('people/carol-example', person(body, `Joined ${ACME}`, COMPANY));
        expect(await dates(b, 'people/carol-example', true)).toEqual(['link.transition_added']);
      }
      await b.put('people/carol-example', person(FACT, `Joined ${ACME}`));
      expect((await dates(b, 'people/carol-example', false)).length).toBeGreaterThan(1);
      expect(await dates(b, 'people/carol-example', true)).toEqual([]);
      await b.put('people/frank-example', person('Frank is a person.'));
      await b.put('people/frank-example', person('Frank is a person.', `Ended works_at ${ACME}`));
      expect(await dates(b, 'people/frank-example', true)).toEqual(['link.transition_added']);

      // The removal of a link stays with those who read the link.
      await b.put('people/erin-example', person(FACT));
      await b.put('people/erin-example', person('Likes tea.'));
      expect(await events(b, 'people/erin-example', false)).toContain('link.retracted');
      expect(await events(b, 'people/erin-example', true)).toEqual([]);
      await b.put('people/dana-example', person(`Works at ${ACME}.`));
      await b.put('people/dana-example', person('Likes tea.'));
      expect(await events(b, 'people/dana-example', true)).toContain('link.retracted');
    }, { databaseUrl: engineCase.databaseUrl });
  }, 180_000);

  test(`a removal that only a check of the ledger finds stays with those who read the link (${engineCase.name})`, async () => {
    await beliefBrain(async b => {
      await b.put('companies/acme-example', beliefPage({ prose: 'Acme sells anvils.' }));
      for (const slug of ['people/erin-example', 'people/dana-example']) await b.put(slug, person('Likes tea.'));
      await b.put('people/erin-example', person(FACT));
      await b.put('people/dana-example', person(`Works at ${ACME}.`));
      await b.engine.executeRaw('DELETE FROM links');
      for (const slug of ['people/erin-example', 'people/dana-example']) await reconcileSlug(b.engine, b.sourceId, slug);
      expect((await events(b, 'people/erin-example', false)).length).toBeGreaterThan(1);
      expect(await events(b, 'people/erin-example', true)).toEqual([]);
      expect(await events(b, 'people/dana-example', true)).toEqual(await events(b, 'people/dana-example', false));
    }, { databaseUrl: engineCase.databaseUrl });
  }, 180_000);

  test(`a large page that an earlier version saved starts its history with its links closed (${engineCase.name})`, async () => {
    await beliefBrain(async b => {
      await b.put('companies/acme-example', beliefPage({ prose: 'Acme sells anvils.' }));
      await b.put('people/alice-example', person(`${FACT}\n\n${'Plain filler words for a long page.\n\n'.repeat(32_000)}`));
      await b.engine.executeRaw('UPDATE links SET origin_field = NULL');
      await b.engine.executeRaw(`UPDATE pages SET links_extracted_at = now() - interval '1 day'`);
      await b.engine.executeRaw(v365.sql!);
      await b.enable();
      expect(await events(b, 'people/alice-example', false)).toEqual(['baseline']);
      expect(await events(b, 'people/alice-example', true)).toEqual([]);
    }, { databaseUrl: engineCase.databaseUrl, enable: false });
  }, 180_000);

  test(`a fact forgotten on a page from before the marks takes the history of its link along (${engineCase.name})`, async () => {
    await beliefBrain(async b => {
      await b.put('companies/acme-example', beliefPage({ prose: 'Acme sells anvils.' }));
      await b.put('people/alice-example', person(`${table([`Works at ${ACME}`, 'world'])}\n\n${'Plain filler words for a long page.\n\n'.repeat(32_000)}`));
      await b.engine.executeRaw(`UPDATE pages SET links_extracted_at = now() - interval '1 day'`);
      await b.engine.executeRaw(v365.sql!);
      await b.enable();
      expect(await events(b, 'people/alice-example', true)).toEqual(['baseline']);
      await b.engine.transaction(async tx => {
        await tx.lockPageKeys([{ sourceId: b.sourceId, slug: 'people/alice-example' }]);
        await withBeliefBatch(tx, { sourceId: b.sourceId, slugs: ['people/alice-example'], op: 'forget', pageEventType: 'page.view_changed' }, () =>
          tx.executeRaw(`UPDATE facts SET expired_at = now() WHERE source_id = $1 AND source_markdown_slug = 'people/alice-example'`, [b.sourceId]));
      });
      expect(await events(b, 'people/alice-example', false)).toEqual(['baseline']);
      expect(await events(b, 'people/alice-example', true)).toEqual([]);
    }, { databaseUrl: engineCase.databaseUrl, enable: false });
  }, 180_000);
}
