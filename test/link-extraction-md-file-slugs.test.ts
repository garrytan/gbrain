/**
 * A link to a file names the page sync made from that file: `notes/Café.md` is `notes/cafe`, `notes/My Note.md` is
 * `notes/my-note` and `people/Alice Example.md` is `people/alice-example` (slugifyPath). Written with a folder, as a
 * markdown link (`[x](notes/Caf%C3%A9.md)`, `[x](notes/My%20Note.md)`, `[x](../notes/Café.md)`) or as a wikilink into a
 * DIR_PATTERN folder (`[[people/Alice Example]]`), the database extractor (managed sync, put_page auto-link,
 * `extract --stale`) only tried the stored-slug spelling of the path (`notes/café`, `notes/my note`,
 * `people/alice example`), found no page and recorded the link as wanted, while the file walker and a same-folder link
 * (`[x](My%20Note.md)`) linked the page. A page stored under the spelling itself (a #5966 `slug:` file such as
 * `notes/café`) still wins, as in the walker. A markdown link also names its folder as on disk (`People/`, `Café/`), which
 * the link pattern did not accept at all: only lowercase ASCII folder names were links.
 *
 * PGLite, then a classic sync with the database extractor on PGLite and Postgres (when DATABASE_URL is set).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { extractPageLinks, makeResolver } from '../src/core/link-extraction.ts';
import { extractLinksFromFile, extractStaleFromDB } from '../src/commands/extract.ts';
import { linkValidator } from '../src/core/output/validators/link.ts';
import { performSync } from '../src/commands/sync/perform.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { withEnv } from './helpers/with-env.ts';

const home = mkdtempSync(join(tmpdir(), 'gbrain-md-file-slugs-'));
const engines: Array<[string, BrainEngine]> = [];
let lite: PGLiteEngine;
let closePostgres: (() => Promise<void>) | undefined;

beforeAll(async () => {
  lite = new PGLiteEngine();
  await lite.connect({});
  await lite.initSchema();
  engines.push(['pglite', lite]);
  if (process.env.DATABASE_URL) {
    const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL);
    engines.push(['postgres', pg.engine]);
    closePostgres = pg.close;
  }
}, 120_000);

afterAll(async () => {
  await withEnv({ GBRAIN_HOME: home }, async () => {
    for (const [kind, engine] of engines) {
      await disposePersistenceConsumer(engine);
      if (kind === 'pglite') await engine.disconnect();
    }
  });
  await closePostgres?.();
  rmSync(home, { recursive: true, force: true });
});

async function seed(folder: string, slugs: string[]): Promise<Set<string>> {
  for (const slug of slugs) await lite.putPage(`${folder}/${slug}`, { type: 'note', title: slug, compiled_truth: 'x', frontmatter: {} });
  return new Set(slugs.map(slug => `${folder}/${slug}`));
}

/** The existing pages the database extractor links `body` on `page` to. */
async function dbTargets(page: string, body: string, pages: Set<string>): Promise<string[]> {
  const resolver = makeResolver(lite, { mode: 'batch', sourceId: 'default' });
  const { candidates } = await extractPageLinks(page, body, {}, 'note', resolver, { skipFrontmatter: true });
  return [...new Set(candidates.map(c => c.targetSlug).filter(target => pages.has(target)))];
}

describe('a link with a folder to a file', () => {
  test('reaches the page sync made from the file, as the file walker does', async () => {
    const pages = await seed('t1', ['notes/cafe', 'notes/my-note', 'notes/guide', 'notes/deep/page', 'index', 'people/alice-example', 'cafe/menu']);
    const cases: Array<[string, string, string]> = [
      ['t1/notes/guide', 'See [the cafe](t1/notes/Caf%C3%A9.md).', 't1/notes/cafe'],
      ['t1/notes/guide', 'See [the note](t1/notes/My%20Note.md#top).', 't1/notes/my-note'],
      ['t1/notes/deep/page', 'See [the note](notes/My%20Note.md).', 't1/notes/my-note'],
      ['t1/notes/deep/page', 'See [the cafe](../../notes/Café.md).', 't1/notes/cafe'],
      ['t1/index', 'See [the cafe](/t1/notes/Café.md).', 't1/notes/cafe'],
      // A folder named as on disk: capitalized or accented (Obsidian's markdown links keep `People/`).
      ['t1/notes/guide', 'Met [Alice](People/Alice%20Example.md).', 't1/people/alice-example'],
      ['t1/notes/guide', 'See [the menu](Café/Menu.md).', 't1/cafe/menu'],
      ['t1/notes/deep/page', 'Back to [Alice](../../People/alice-example.md).', 't1/people/alice-example'],
    ];
    const got = [];
    for (const [page, body] of cases) {
      const fs = (await extractLinksFromFile(body, `${page}.md`, pages)).map(link => link.to_slug);
      got.push({ page, body, fs, db: await dbTargets(page, body, pages) });
    }
    expect(got).toEqual(cases.map(([page, body, target]) => ({ page, body, fs: [target], db: [target] })));
  });

  test('a page stored under the link\'s own spelling keeps precedence', async () => {
    const pages = await seed('t2', ['notes/café', 'notes/cafe', 'notes/guide']);
    expect(await dbTargets('t2/notes/guide', 'See [the stamped page](t2/notes/café.md).', pages)).toEqual(['t2/notes/café']);
    expect(await dbTargets('t2/notes/guide', 'See [the note](t2/notes/cafe.md).', pages)).toEqual(['t2/notes/cafe']);
  });

  test('a DIR_PATTERN wikilink written as the file name reaches the page sync made of the file', async () => {
    const pages = new Set(['people/alice-example', 'meetings/2024-01-05-kickoff', 'notes/t5-index']);
    for (const slug of pages) await lite.putPage(slug, { type: 'note', title: slug, compiled_truth: 'x', frontmatter: {} });
    const got = [];
    for (const body of ['Met [[people/Alice Example]].', 'See [[meetings/2024-01-05 Kickoff|the kickoff]].', 'Met [[people/alice-example]].']) {
      const fs = (await extractLinksFromFile(body, 'notes/t5-index.md', pages)).map(link => link.to_slug);
      got.push({ body, fs, db: await dbTargets('notes/t5-index', body, pages) });
    }
    expect(got).toEqual([
      { body: 'Met [[people/Alice Example]].', fs: ['people/alice-example'], db: ['people/alice-example'] },
      { body: 'See [[meetings/2024-01-05 Kickoff|the kickoff]].', fs: ['meetings/2024-01-05-kickoff'], db: ['meetings/2024-01-05-kickoff'] },
      { body: 'Met [[people/alice-example]].', fs: ['people/alice-example'], db: ['people/alice-example'] },
    ]);
  });

  test('the link validator finds the page', async () => {
    await seed('t3', ['notes/my-note', 'notes/guide']);
    const findings = await linkValidator.validate({
      slug: 't3/notes/guide', type: 'note', frontmatter: {}, engine: lite,
      compiledTruth: 'See [the note](t3/notes/My%20Note.md).', timeline: '',
    });
    expect(findings).toEqual([]);
  });
});

function git(root: string, ...args: string[]): void {
  execFileSync('git', ['-C', root, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
}

test('a synced source links the files its links name, and wants a missing file under the slug sync would give it', async () => withEnv({ GBRAIN_HOME: home }, async () => {
  for (const [kind, engine] of engines) {
    const id = `mf${randomUUID().replace(/-/g, '').slice(0, 16)}`;
    const root = join(home, id);
    mkdirSync(join(root, 'notes/deep'), { recursive: true });
    mkdirSync(join(root, 'people'));
    mkdirSync(join(root, 'Projects'));
    writeFileSync(join(root, 'Projects/Launch Plan.md'), '---\ntitle: Launch plan\n---\nThe plan.\n');
    git(root, 'init', '-q');
    writeFileSync(join(root, 'notes/Café.md'), '---\ntitle: Cafe\n---\nThe cafe page.\n');
    writeFileSync(join(root, 'notes/My Note.md'), '---\ntitle: My Note\n---\nThe note.\n');
    writeFileSync(join(root, 'people/Alice Example.md'), '---\ntitle: Alice Example\ntype: person\n---\nA person.\n');
    writeFileSync(join(root, 'notes/guide.md'),
      '---\ntitle: Guide\n---\nRead [the cafe](notes/Caf%C3%A9.md), then [the note](My%20Note.md), with [[people/Alice Example]] and [the plan](Projects/Launch%20Plan.md).\n');
    writeFileSync(join(root, 'notes/deep/page.md'), '---\ntitle: Deep\n---\nBack to [the note](../My%20Note.md) and [the cafe](../../notes/Café.md).\n');
    writeFileSync(join(root, 'notes/ideas.md'), '---\ntitle: Ideas\n---\nNot written yet: [an idea](notes/New%20Idea.md), with [[people/New Person]].\n');
    git(root, 'add', '-A');
    git(root, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', 'commit', '-qm', 'init');
    await engine.executeRaw(`INSERT INTO sources (id, name, config) VALUES ($1, $1, '{"federated": false}')`, [id]);
    await performSync(engine, { repoPath: root, sourceId: id, noPull: true, noEmbed: true, concurrency: 1 });
    await extractStaleFromDB(engine, { dryRun: false, jsonMode: false, quiet: true, catchUp: true, sourceIdFilter: id });
    const links = await engine.executeRaw<{ edge: string }>(
      `SELECT DISTINCT f.slug || ' -> ' || t.slug AS edge FROM links l
         JOIN pages f ON f.id = l.from_page_id JOIN pages t ON t.id = l.to_page_id WHERE f.source_id = $1`, [id]);
    const wanted = await engine.executeRaw<{ target_ref: string }>('SELECT target_ref FROM wanted_links WHERE source_id = $1', [id]);
    expect({ links: links.map(r => r.edge).sort(), wanted: wanted.map(r => r.target_ref).sort() }, kind).toEqual({
      links: ['notes/deep/page -> notes/cafe', 'notes/deep/page -> notes/my-note', 'notes/guide -> notes/cafe', 'notes/guide -> notes/my-note',
        'notes/guide -> people/alice-example', 'notes/guide -> projects/launch-plan'],
      wanted: ['notes/new-idea', 'people/new-person'],
    });
  }
}), 180_000);
