/**
 * #13360: a saved article keeps its text when the blog's feed carries only an excerpt, and keeps what somebody wrote in it.
 * Synthetic blog, faked HTTP.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { serializePageToMarkdown } from '../src/core/markdown.ts';
import { upsertFactRow } from '../src/core/facts-fence.ts';
import { runWorksImport } from '../src/core/published-works/import-archive.ts';
import { loadActivePublishedWorksSource } from '../src/core/published-works/lock.ts';
import { parsePublishedWorksSourceConfig } from '../src/core/published-works/source-config.ts';
import { runPublishedWorksSync } from '../src/core/published-works/sync.ts';
import type { HttpFetchFn } from '../src/core/published-works/types.ts';
import { worksAddSingle, worksAttachTranscript, worksConfirmRole, worksFeedsAdd, worksRefresh } from '../src/core/published-works/works-ops.ts';
import { addSource } from '../src/core/sources-ops.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

const POST = 'https://blog-example.com/pricing';
const FEED = 'https://blog-example.com/feed.xml';
const FULL = 'We changed prices in March. The old plan had one tier for everybody. Nine customers asked for a floor, so the new plan has one.';
const EXCERPT = 'We changed prices in March. The old plan had one tier';
const MINE = 'My note: the board approved this on 3 May.';

for (const backend of testBackends()) {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;
  describe(`${backend}: a saved article and the blog's feed`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    let source = '';
    let n = 0;
    let article = FULL;
    let feedText = '';
    let summary = EXCERPT;
    let link = `<link>${POST}</link>`;
    const http: HttpFetchFn = async ({ url }) => {
      const html = url === POST;
      const body = html ? `<html><head><title>Pricing</title></head><body><article><p>${article}</p></article></body></html>`
        : `<?xml version="1.0"?><rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/"><channel><title>Blog</title><item><title>Pricing</title>${link}<guid>1</guid>
           <pubDate>Mon, 05 Jan 2026 10:00:00 GMT</pubDate><description>${summary}</description>${feedText ? `<content:encoded><![CDATA[<p>${feedText}</p>]]></content:encoded>` : ''}</item></channel></rss>`;
      return { ok: true, status: 200, statusText: 'OK', url, headers: new Headers({ 'content-type': html ? 'text/html' : 'application/rss+xml' }), body: Buffer.from(body) };
    };
    beforeAll(async () => {
      ({ engine, close } = await isolatedSharedSkillsEngine(databaseUrl));
      await engine.putPage('people/alice-example', { type: 'person', title: 'Alice Example', compiled_truth: 'Founder.', frontmatter: {} }, { sourceId: 'default' });
      await engine.putPage('people/bob-author', { type: 'person', title: 'Bob Author', compiled_truth: 'Author.', frontmatter: {} }, { sourceId: 'default' });
    }, 240_000);
    afterAll(() => close?.());
    beforeEach(async () => {
      source = `essays-${++n}`;
      article = FULL; feedText = ''; summary = EXCERPT; link = `<link>${POST}</link>`;
      await addSource(engine, { id: source, publishedWorks: { record: 'database', ownerSlug: 'default:people/alice-example' } });
      await worksFeedsAdd(engine, source, { blogFeed: FEED, ownership: 'solo', role: 'author' }, { http });
    });
    afterEach(async () => { await engine.executeRaw('DELETE FROM pages WHERE source_id = $1', [source]); });

    const sync = async (full = false) => runPublishedWorksSync(engine, source, parsePublishedWorksSourceConfig((await loadActivePublishedWorksSource(engine, source)).config, ''), { full }, { http });
    const page = async () => {
      const [row] = await engine.executeRaw<{ slug: string }>('SELECT slug FROM pages WHERE source_id = $1 AND deleted_at IS NULL', [source]);
      return (await engine.readPageSnapshot(row!.slug, { sourceId: source }))!;
    };
    const text = async () => (await page()).page.compiled_truth;
    const add = () => worksAddSingle(engine, source, { url: POST }, { http });
    const edit = async (change: (body: string) => string, rest: { timeline?: string; frontmatter?: Record<string, unknown> } = {}) => {
      const { page: live, tags } = await page();
      await importFromContent(engine, live.slug, serializePageToMarkdown({ ...live, ...rest, compiled_truth: change(live.compiled_truth) }, tags), { noEmbed: true, sourceId: source });
    };

    for (const [name, inFeed] of [['no text', ''], ['the first words', `${EXCERPT} […]`], ['a short summary', 'A post about the new plan.']] as const) {
      test(`an article added by its address keeps its text when the feed carries ${name}`, async () => {
        await add();
        feedText = inFeed;
        for (const full of [false, false, true]) { await sync(full); expect(await text()).toContain(FULL); }
        expect((await sync()).modified).toBe(0);
      });
    }

    test('a feed that stops carrying whole posts takes no text away', async () => {
      feedText = FULL;
      await sync();
      expect(await text()).toContain(FULL);
      for (const next of [`${EXCERPT}...`, '']) { feedText = next; await sync(); expect(await text()).toContain(FULL); }
    });

    test('newer text still replaces the saved one: a longer post in the feed, a corrected post in the feed, a refresh', async () => {
      await add();
      feedText = `${FULL} Update: the floor is now 40 seats.`;
      await sync();
      expect(await text()).toContain('the floor is now 40 seats.');
      feedText = 'The post was rewritten, and it is shorter now than it was before.';
      await sync();
      expect(await text()).toContain('The post was rewritten');
      article = 'Rewritten again.'; feedText = '';
      await worksRefresh(engine, source, (await page()).page.slug, { http });
      expect(await text()).toContain('Rewritten again.');
      expect(await text()).not.toContain('it is shorter now');
    });

    test('an article with a line that looks like a heading is kept to its last word', async () => {
      article = `${FULL}</p><pre>## install\nbun add acme</pre><p>Last words.`;
      await add();
      expect(await text()).toMatch(/^## install$/m);
      for (let i = 0; i < 2; i++) { await sync(); expect(await text()).toContain('Last words.'); }
    });

    test('what somebody wrote in the page stays through a sync, a second add and a refresh, and the run names the page', async () => {
      await add();
      await edit((body) => `${body}\n\n${MINE}`);
      const edited = await text();
      const { slug } = (await page()).page;
      feedText = `${FULL} Update: the floor is now 40 seats.`;
      expect((await sync()).keptEdited).toEqual([slug]);
      expect(await text()).toBe(edited);
      expect((await sync()).keptEdited).toBeUndefined();
      article = 'Rewritten.';
      expect(await add()).toMatchObject({ status: 'kept_edited' });
      expect((await worksRefresh(engine, source, slug, { http })).status).toBe('kept_edited');
      expect(await text()).toBe(edited);
    });

    test('taking gbrain\'s version of an edited page is a command, and the edited text stays in the page\'s history', async () => {
      await add();
      await edit((body) => `${body}\n\n${MINE}`);
      const edited = await text();
      const { slug } = (await page()).page;
      article = 'Rewritten.';
      expect((await worksRefresh(engine, source, slug, { http }, { replaceEdited: true })).status).toBe('modified');
      expect(await text()).toContain('Rewritten.');
      expect(await text()).not.toContain(MINE);
      expect((await engine.getVersions(slug, { sourceId: source })).map((v) => v.compiled_truth)).toContain(edited);
      article = 'Rewritten twice.';
      expect((await worksRefresh(engine, source, slug, { http })).status).toBe('modified');
    });

    test('that command on a feed item without an address of its own: the next sync brings the feed\'s version', async () => {
      link = ''; summary = 'First notes.';
      await sync();
      await edit((body) => `${body}\n\n${MINE}`);
      summary = 'Second notes.';
      const { slug } = (await page()).page;
      expect((await sync()).keptEdited).toEqual([slug]);
      expect((await worksRefresh(engine, source, slug, { http }, { replaceEdited: true })).status).toBe('replaced_on_next_sync');
      expect((await sync()).modified).toBe(1);
      expect(await text()).toContain('Second notes.');
      expect(await text()).not.toContain(MINE);
    });

    test('a fact, a dated note, other frontmatter and other spacing are not edits: the page still follows the feed and keeps the fact and the note', async () => {
      feedText = FULL;
      await sync();
      const { frontmatter } = (await page()).page;
      await edit((body) => upsertFactRow(body.replaceAll('\n\n', '\n\n\n'), { claim: 'The floor is 40 seats', kind: 'fact', confidence: 1, visibility: 'world', notability: 'medium', active: true }).body,
        { timeline: '- **2026-02-02** | The board read it.', frontmatter: { ...frontmatter, reviewed: true } });
      feedText = `${FULL} Update: the floor is now 40 seats.`;
      const result = await sync();
      expect(result.keptEdited).toBeUndefined();
      expect(await text()).toContain('the floor is now 40 seats.');
      expect(await text()).toContain('| The floor is 40 seats |');
      expect((await page()).page.timeline).toContain('The board read it.');
    });

    test('attaching a transcript or confirming a role leaves gbrain\'s page following the feed, and an edited page as it is', async () => {
      for (const mine of [false, true]) {
        feedText = `${FULL} Version A${mine}.`;
        await sync();
        if (mine) await edit((body) => body.replace('Nine customers', 'Eleven customers'));
        const { slug } = (await page()).page;
        await worksAttachTranscript(engine, source, slug, 'Spoken words.');
        await worksConfirmRole(engine, source, slug, 'author', { http });
        feedText = `${FULL} Version B${mine}.`;
        await sync();
        expect(await text()).toContain('Spoken words.');
        expect((await text()).includes(`Version B${mine}.`)).toBe(!mine);
      }
      expect(await text()).toContain('Eleven customers');
    });

    /** The catalog as an earlier gbrain left it a day ago: without fingerprints. */
    const asEarlierGbrain = async () => {
      const day = new Date(Date.now() - 86_400_000).toISOString();
      const changed = await engine.executeRaw(`UPDATE op_checkpoints SET completed_keys = regexp_replace(regexp_replace(completed_keys::text, '"(prev_)?text_hash": ?"[^"]*", ?', '', 'g'),
        '"updated_at": ?"[^"]*"', '"updated_at": "${day}"', 'g')::jsonb WHERE completed_keys::text LIKE '%"text_hash"%' AND completed_keys::text LIKE '%' || $1 || '%' RETURNING 1`, [(await page()).page.slug]);
      expect(changed.length).toBeGreaterThan(0);
      await engine.executeRaw(`UPDATE page_versions SET snapshot_at = $2::timestamptz WHERE page_id = (SELECT id FROM pages WHERE source_id = $1 AND deleted_at IS NULL)`, [source, day]);
    };
    const syncOutput = async () => {
      const lines: string[] = [];
      const write = spyOn(process.stderr, 'write').mockImplementation((line) => { lines.push(String(line)); return true; });
      try { const result = await sync(); return { result, out: lines.filter((line) => line.startsWith('[published-works]')).join('') }; } finally { write.mockRestore(); }
    };

    test('a page of an earlier gbrain with a fact added to it follows the feed again: the first run names it, and its text is in the history', async () => {
      for (const command of [false, true]) {
        feedText = `${FULL} Version A${command}.`;
        await sync();
        await asEarlierGbrain();
        await edit((body) => upsertFactRow(body, { claim: `The floor is 4${command ? 1 : 0} seats`, kind: 'fact', confidence: 1, visibility: 'world', notability: 'medium', active: true }).body);
        const before = await text();
        const { slug } = (await page()).page;
        if (command) await worksConfirmRole(engine, source, slug, 'author', { http });
        feedText = `${FULL} Version B${command}.`;
        const first = await syncOutput();
        expect(first.result.modified).toBe(1);
        expect(first.out).toContain(`${slug} got a newer version`);
        expect(await text()).toContain(`Version B${command}.`);
        expect(await text()).toContain('| The floor is 40 seats |');
        expect((await engine.getVersions(slug, { sourceId: source })).map((v) => v.compiled_truth)).toContain(before);
        feedText = `${FULL} Version C${command}.`;
        const second = await syncOutput();
        expect(second.result.modified).toBe(1);
        expect(second.out).toBe('');
      }
    });

    test('text brought back from the history after taking gbrain\'s version stays', async () => {
      for (const ownAddress of [true, false]) {
        if (!ownAddress) { await engine.executeRaw('DELETE FROM pages WHERE source_id = $1', [source]); link = ''; }
        summary = `First notes ${ownAddress}.`;
        if (ownAddress) await add(); else await sync();
        await edit((body) => `${body}\n\n${MINE}`);
        const edited = await text();
        const { slug } = (await page()).page;
        article = 'Rewritten.'; summary = `Second notes ${ownAddress}.`;
        const { status } = await worksRefresh(engine, source, slug, { http }, { replaceEdited: true });
        expect(status).toBe(ownAddress ? 'modified' : 'replaced_on_next_sync');
        if (!ownAddress) await sync();
        expect(await text()).not.toContain(MINE);
        const version = (await engine.getVersions(slug, { sourceId: source })).find((v) => v.compiled_truth === edited)!;
        await engine.revertToVersion(slug, version.id, { sourceId: source });
        for (const next of ['Second', 'Third']) {
          summary = `${next} notes ${ownAddress}.`; feedText = `The post, ${next.toLowerCase()} version ${ownAddress}.`;
          expect((await sync()).keptEdited).toEqual([slug]);
          expect(await text()).toBe(edited);
        }
        feedText = '';
      }
    });

    test('taking gbrain\'s version removes a note under the article also when the post did not change', async () => {
      link = ''; feedText = FULL;
      await sync();
      const before = await text();
      await edit((body) => `${body}\n\n${MINE}`);
      const edited = await text();
      const { slug } = (await page()).page;
      expect((await worksRefresh(engine, source, slug, { http }, { replaceEdited: true })).status).toBe('replaced_on_next_sync');
      expect((await sync()).modified).toBe(1);
      expect(await text()).toBe(before);
      expect((await engine.getVersions(slug, { sourceId: source })).map((v) => v.compiled_truth)).toContain(edited);
    });

    test('words written after a command wrote back a page of an earlier gbrain stay', async () => {
      for (const command of ['role', 'transcript'] as const) {
        feedText = `${FULL} Version A of ${command}.`;
        await sync();
        await asEarlierGbrain();
        await edit((body) => body, { timeline: `- **2026-02-02** | Read again before ${command}.` });
        const { slug } = (await page()).page;
        if (command === 'role') await worksConfirmRole(engine, source, slug, 'author', { http });
        else await worksAttachTranscript(engine, source, slug, 'Spoken words.');
        await edit((body) => body.replace('Nine customers', 'Eleven customers'));
        feedText = `${FULL} Version B of ${command}.`;
        expect((await sync()).keptEdited).toEqual([slug]);
        expect(await text()).toContain('Eleven customers');
        await engine.executeRaw('DELETE FROM pages WHERE source_id = $1', [source]);
        source = `essays-${++n}`;
        await addSource(engine, { id: source, publishedWorks: { record: 'database', ownerSlug: 'default:people/alice-example' } });
        await worksFeedsAdd(engine, source, { blogFeed: FEED, ownership: 'solo', role: 'author' }, { http });
      }
    });

    test('an article of unknown origin that a run carries over does not count as gbrain\'s: each run that replaces it says so, and an edit made since stays', async () => {
      feedText = FULL;
      await sync();
      await edit((body) => `${body}\n\n${MINE}`);
      await asEarlierGbrain();
      const { slug } = (await page()).page;
      feedText = ''; summary = 'A new summary.';
      const carried = await syncOutput();
      expect(carried.result.modified).toBe(1);
      expect(carried.out).toContain(`${slug} got a newer version`);
      expect(await text()).toContain(MINE);
      const before = await text();
      feedText = `${FULL} Update: the floor is now 40 seats.`;
      const replaced = await syncOutput();
      expect(replaced.out).toContain(`${slug} got a newer version`);
      expect(await text()).not.toContain(MINE);
      const versions = await engine.getVersions(slug, { sourceId: source });
      expect(versions.map((v) => v.compiled_truth)).toContain(before);

      await engine.revertToVersion(slug, versions.find((v) => v.compiled_truth === before)!.id, { sourceId: source });
      feedText = `${FULL} Update: the floor is now 50 seats.`;
      expect((await sync()).keptEdited).toEqual([slug]);
      expect(await text()).toContain(MINE);
    });

    test('an edit of the words made under an earlier gbrain stays', async () => {
      feedText = FULL;
      await sync();
      await asEarlierGbrain();
      await edit((body) => `${body}\n\n${MINE}`);
      const edited = await text();
      const { slug } = (await page()).page;
      feedText = `${FULL} Update: the floor is now 40 seats.`;
      expect((await sync()).keptEdited).toEqual([slug]);
      expect(await text()).toBe(edited);
      await worksConfirmRole(engine, source, slug, 'author', { http });
      feedText = `${FULL} Update: the floor is now 50 seats.`;
      expect((await sync()).keptEdited).toEqual([slug]);
      expect(await text()).toContain(MINE);
    });

    test('a post the feed repeats in its description is not cut down to an excerpt either', async () => {
      summary = FULL; feedText = FULL;
      await sync();
      expect(await text()).not.toContain('## Content');
      summary = `${EXCERPT}…`; feedText = '';
      for (let i = 0; i < 2; i++) { await sync(); expect(await text()).toContain(FULL); }
      expect((await sync()).modified).toBe(0);
    });

    test('guests and tags of an imported row stay through a sync, and go when the owner takes them out of the list', async () => {
      const importRow = (row: Record<string, unknown>) => runWorksImport(engine, source, { filePath: 'archive.jsonl', rawBytes: Buffer.from(JSON.stringify({ url: POST, ...row })) }, { http });
      await importRow({ guests: ['Bob Author'], tags: ['releases'] });
      const { page: saved, tags } = await page();
      expect(saved.frontmatter.features).toBeDefined();
      expect(tags).toEqual(['releases']);
      await sync();
      expect((await page()).page.frontmatter.features).toEqual(saved.frontmatter.features);
      expect((await page()).tags).toEqual(tags);
      await importRow({ tags: ['pricing'] });
      await sync();
      expect((await page()).page.frontmatter.features).toBeUndefined();
      expect((await page()).tags).toEqual(['pricing']);
    });
  });
}
