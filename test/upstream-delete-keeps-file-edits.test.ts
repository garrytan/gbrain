/**
 * #13395: an item that is gone at the provider takes its page out of an unmanaged brain. The page's file goes too when
 * everything in it came from the sync or from gbrain; a file that holds the user's own text stays, byte for byte, and the
 * sync names it. Real importers against made-up Google and GitHub answers.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { appendFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { parseGitHubSourceConfig, runGitHubSync } from '../src/core/github-source.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { operations } from '../src/core/operations.ts';
import { purgeDeletedPagesForCycle } from '../src/core/persistence/purge-deleted.ts';
import { writeSingleFact } from '../src/core/facts/write-single.ts';
import { parseGoogleSourceConfig, runGoogleSync } from '../src/core/google/google-source.ts';
import { _resetWriteThroughCacheForTest } from '../src/core/write-through.ts';
import { contact, githubConfig, githubFetch, issueFixture, json, options, withGoogleAccount } from './helpers/connector-fixture.ts';
import { persistencePostgresTemplate } from './helpers/persistence-postgres.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const NOTE = '\n## My notes\n\nAsked for the budget before Friday.\n';
const ACCOUNT = 'owner@example.invalid';
const google = (services: string) => ({ kind: 'google', g_account: ACCOUNT, g_services: services, g_access: 'env', g_token_env: 'CONNECTOR_TEST_TOKEN' });

interface Item {
  /** One sync; from the second on, the provider reports the item gone when `gone` is set. */
  sync(): Promise<{ deleted: number; status: string }>;
  gone(): void;
  back?(): void;
  /** The provider changes the item's text. */
  change?(): void;
}

const kinds: Record<string, (engine: BrainEngine, source: string, dir: string, body?: string) => { config: Record<string, unknown>; item: Item }> = {
  'a contact deleted in Google': (engine, source, dir) => {
    const config = google('contacts');
    let gone = false, back = false;
    const fetcher = withGoogleAccount(async (url: string) => {
      const u = new URL(url);
      if (u.pathname !== '/v1/people/me/connections') throw new Error(`Unexpected Google fixture route: ${url}`);
      const deleted = { ...contact('c1', 'Alice Example'), metadata: { deleted: true } };
      if (u.searchParams.get('syncToken')) return json({ connections: gone ? [deleted] : back ? [contact('c1', 'Alice Example')] : [], nextSyncToken: 'token-2' });
      return json({ connections: [contact('c1', 'Alice Example')], nextSyncToken: 'token-1' });
    }, ACCOUNT);
    return { config, item: { gone: () => { gone = true; }, back: () => { gone = false; back = true; },
      sync: () => runGoogleSync(engine, source, parseGoogleSourceConfig(config, dir), { ...options, sourceId: source }, fetcher) } };
  },
  'an event cancelled in Google Calendar': (engine, source, dir, body) => {
    const config = google('calendar');
    const start = Date.now() + 86_400_000;
    let gone = false, changed = false;
    const event = () => ({ id: 'planning1', status: 'confirmed', summary: body ?? 'Planning call', organizer: { email: ACCOUNT }, ...(changed ? { description: 'Bring the plan.' } : {}),
      start: { dateTime: new Date(start).toISOString() }, end: { dateTime: new Date(start + 3_600_000).toISOString() },
      attendees: [{ email: ACCOUNT, self: true, responseStatus: 'accepted' }] });
    const fetcher = withGoogleAccount(async (url: string) => {
      const u = new URL(url);
      if (!/\/calendars\/[^/]+\/events$/.test(u.pathname)) throw new Error(`Unexpected Google fixture route: ${url}`);
      if (u.searchParams.get('syncToken')) return json({ items: gone ? [{ id: 'planning1', status: 'cancelled' }] : changed ? [event()] : [], nextSyncToken: 'cal-2' });
      return json({ nextSyncToken: 'cal-1', items: [event()] });
    }, ACCOUNT);
    return { config, item: { gone: () => { gone = true; }, change: () => { changed = true; },
      sync: () => runGoogleSync(engine, source, parseGoogleSourceConfig(config, dir), { ...options, sourceId: source }, fetcher) } };
  },
  'a mail thread moved to the trash (`gbrain sync --full`)': (engine, source, dir) => {
    const config = google('gmail'), thread = '17ff000000000001', id = '18ff000000000001';
    let gone = false;
    const message = { id, threadId: thread, labelIds: ['INBOX'], internalDate: String(Date.now() - 86_400_000), payload: { mimeType: 'text/plain',
      headers: [{ name: 'From', value: 'bob@example.invalid' }, { name: 'To', value: ACCOUNT }, { name: 'Subject', value: 'Budget' }],
      body: { size: 21, data: Buffer.from('The budget is ready.\n').toString('base64url') } } };
    const fetcher = withGoogleAccount(async (url: string) => {
      const path = new URL(url).pathname;
      if (path.endsWith('/settings/sendAs')) return json({ sendAs: [] });
      if (path.endsWith('/users/me/profile')) return json({ emailAddress: ACCOUNT, historyId: '5000' });
      if (path.endsWith('/users/me/messages')) return json({ messages: gone ? [] : [{ id, threadId: thread, labelIds: message.labelIds }] });
      if (path.endsWith('/users/me/history')) return json({ historyId: '5000', history: [] });
      if (path.endsWith(`/threads/${thread}`)) return json({ id: thread, messages: [message] });
      throw new Error(`Unexpected Google fixture route: ${url}`);
    }, ACCOUNT);
    return { config, item: { gone: () => { gone = true; },
      sync: () => runGoogleSync(engine, source, parseGoogleSourceConfig(config, dir), { ...options, sourceId: source, ...(gone ? { full: true } : {}) }, fetcher) } };
  },
  'an issue deleted on GitHub': (engine, source, dir, body) => {
    let gone = false;
    const fetcher = githubFetch();
    const fetchImpl = async (url: string) => body && new URL(url).pathname.endsWith('/issues/1') ? json({ ...issueFixture, body }) : fetcher(url);
    return { config: githubConfig, item: { gone: () => { gone = true; }, back: () => { gone = false; },
      sync: () => runGitHubSync(engine, source, parseGitHubSourceConfig(githubConfig, dir),
        { ...options, sourceId: source, githubItem: { repo: 'acme-example/app', number: 1, kind: 'issue', ...(gone ? { deleted: true } : {}) } }, fetchImpl) } };
  },
  'an issue missing from the full GitHub list (`gbrain sync --full`)': (engine, source, dir) => {
    let gone = false;
    return { config: githubConfig, item: { gone: () => { gone = true; },
      sync: () => runGitHubSync(engine, source, parseGitHubSourceConfig(githubConfig, dir), { ...options, sourceId: source, full: true }, githubFetch({ deleted: gone })) } };
  },
};

interface Brain { engine: BrainEngine; source: string; item: Item; file: string; slug: string; livePages(): Promise<number> }

type OpenBrain = () => Promise<{ engine: BrainEngine; close(): Promise<void> }>;

async function withBrain(kind: string, open: OpenBrain, run: (b: Brain) => Promise<void>, body?: string): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'gbrain-upstream-delete-'));
  try {
    await withEnv({ GBRAIN_HOME: root, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined, CONNECTOR_TEST_TOKEN: 'synthetic-local-fixture' }, async () => {
      _resetWriteThroughCacheForTest();
      const { engine, close } = await open();
      try {
        await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
        const source = 'provider-example', dir = join(root, 'provider');
        const { config, item } = kinds[kind]!(engine, source, dir, body);
        await engine.executeRaw('INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,$2,$3::text::jsonb)', [source, dir, JSON.stringify(config)]);
        await item.sync();
        const pages = await engine.executeRaw<{ source_path: string | null; slug: string }>('SELECT source_path, slug FROM pages WHERE source_id=$1 AND deleted_at IS NULL', [source]);
        const item0 = pages.find(page => !page.slug.endsWith('/index'))!;
        const file = join(dir, item0.source_path ?? `${item0.slug}.md`);
        expect(existsSync(file)).toBe(true);
        await run({ engine, source, item, file, slug: item0.slug, livePages: async () => Number((await engine.executeRaw<{ n: number }>(
          'SELECT count(*)::int AS n FROM pages WHERE source_id=$1 AND slug=$2 AND deleted_at IS NULL', [source, item0.slug]))[0]!.n) });
      } finally { await close(); }
    });
  } finally { rmSync(root, { recursive: true, force: true }); }
}

const CONTACT = 'a contact deleted in Google', EVENT = 'an event cancelled in Google Calendar', ISSUE = 'an issue deleted on GitHub';
const FACT = 'Alice will send the signed deck by Friday';
const op = (name: string) => operations.find(o => o.name === name)!;
const local = (b: Brain) => ({ engine: b.engine, config: { engine: b.engine.kind, embedding_disabled: true }, sourceId: b.source, remote: false, dryRun: false, logger: { info() {}, warn() {}, error() {} } }) as never;
async function put(b: Brain): Promise<void> {
  const [page] = await b.engine.executeRaw<{ revision: string }>('SELECT knowledge_revision::text AS revision FROM pages WHERE source_id=$1 AND slug=$2', [b.source, b.slug]);
  await op('put_page').handler(local(b), { slug: b.slug, content: readFileSync(b.file, 'utf8'), expected_revision: page!.revision });
}
const CHANGED = 'someone changed the text of the page with gbrain, and the file may hold their words';
const saveFact = (b: Brain) => writeSingleFact(b.engine, b.source, { fact: FACT, kind: 'commitment', entity: b.slug, visibility: 'private', provenance: 'chat (synthetic)', remote: false });

async function printedBy<T>(run: () => Promise<T>): Promise<{ out: T; printed: string[] }> {
  const printed: string[] = [];
  const log = console.error, write = process.stderr.write;
  console.error = (...args: unknown[]) => { printed.push(args.join(' ')); };
  process.stderr.write = ((chunk: string | Uint8Array) => { printed.push(String(chunk)); return true; }) as typeof process.stderr.write;
  try { return { out: await run(), printed }; } finally { console.error = log; process.stderr.write = write; }
}
/** One sync after the item went, with everything it printed. */
async function removal(b: Brain): Promise<string> {
  b.item.gone();
  const { printed } = await printedBy(() => b.item.sync());
  expect(await b.livePages()).toBe(0);
  return printed.join('\n');
}
const bytes = (file: string) => existsSync(file) ? readFileSync(file).toString('hex') : 'the file is gone';
async function stays(b: Brain, why = 'it holds text that did not come from the sync'): Promise<void> {
  const before = bytes(b.file);
  expect(await removal(b)).toContain(`Its file ${b.file} stays: ${why}.`);
  expect(bytes(b.file)).toBe(before);
}
async function goes(b: Brain): Promise<void> {
  expect(await removal(b)).not.toContain(' stays: ');
  expect(existsSync(b.file)).toBe(false);
}

for (const backend of testBackends()) describe(`[${backend}] an item gone upstream, on an unmanaged brain`, () => {
  // Each case gets a database of its own; on Postgres it is a copy of one migrated database, so 95 cases do not run every migration 95 times.
  let template: Awaited<ReturnType<typeof persistencePostgresTemplate>> | undefined;
  beforeAll(async () => { if (backend === 'postgres') template = await persistencePostgresTemplate(requirePostgresTestDatabase()); }, 60_000);
  afterAll(() => template?.dispose());
  const open: OpenBrain = () => template ? template.clone() : isolatedSharedSkillsEngine();
  const on = (name: string, kind: string, run: (b: Brain) => Promise<void>, body?: string) => test(`${kind}: ${name}`, () => withBrain(kind, open, run, body), 180_000);

  for (const kind of Object.keys(kinds)) {
    on('a file with notes stays and the sync names it, also when the provider reports the item again', kind, async b => {
      appendFileSync(b.file, NOTE);
      await stays(b);
      const kept = bytes(b.file);
      await b.item.sync();
      expect(bytes(b.file)).toBe(kept);
    });
    on('a file nobody edited goes with its page', kind, goes);
    on('a file that differs only by a fact gbrain saved goes with its page', kind, async b => {
      await saveFact(b);
      expect(readFileSync(b.file, 'utf8')).toContain(FACT);
      await goes(b);
    });
    on('the page and its file stay together when the database refuses the deletion, and the next sync takes both', kind, async b => {
      const kept = bytes(b.file);
      // GitHub's deletion hides the page's row (#13632), Google's removes it: the database refuses both.
      await b.engine.executeRaw(`CREATE FUNCTION refuse_page_deletion() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'the database is away'; END $$`);
      await b.engine.executeRaw('CREATE TRIGGER refuse_page_deletion BEFORE DELETE OR UPDATE OF deleted_at ON pages FOR EACH ROW EXECUTE FUNCTION refuse_page_deletion()');
      b.item.gone();
      const { printed } = await printedBy(() => b.item.sync().catch(() => {}));
      await b.engine.executeRaw('DROP TRIGGER refuse_page_deletion ON pages');
      expect(await b.livePages()).toBe(1);
      expect(bytes(b.file)).toBe(kept);
      expect(printed.join('\n')).not.toContain('left the brain');
      await goes(b);
    });
  }

  for (const kind of [CONTACT, ISSUE]) {
    on('notes beside a saved fact stay', kind, async b => { await saveFact(b); appendFileSync(b.file, NOTE); await stays(b); });
    on('a page tagged in the brain does not hold back its unedited file', kind, async b => {
      await op('add_tag').handler(local(b), { slug: b.slug, tag: 'follow-up' });
      await goes(b);
    });
    on('notes that were also saved into the page stay in the file', kind, async b => {
      appendFileSync(b.file, NOTE);
      await put(b);
      await stays(b, CHANGED);
    });
    for (const [later, write] of [
      ['a tag that came and went', async b => { await op('add_tag').handler(local(b), { slug: b.slug, tag: 'x' }); await op('remove_tag').handler(local(b), { slug: b.slug, tag: 'x' }); }],
      ['a saved fact', async b => { await saveFact(b); }],
      ['a marker gbrain set', async b => { await b.engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"atoms_scan_hash":"x"}'::jsonb WHERE source_id=$1 AND slug=$2`, [b.source, b.slug]); }],
    ] as Array<[string, (b: Brain) => Promise<void>]>) on(`notes that were also saved into the page stay after ${later}`, kind, async b => {
      appendFileSync(b.file, NOTE);
      await put(b);
      await write(b);
      await stays(b, CHANGED);
      expect(readFileSync(b.file, 'utf8')).toContain('Asked for the budget before Friday.');
    });
    on('a page changed only in the brain does not hold back its unedited file', kind, async b => {
      const original = readFileSync(b.file, 'utf8');
      appendFileSync(b.file, NOTE);
      await put(b);
      writeFileSync(b.file, original);
      await goes(b);
    });
    for (const [first, open] of [['a byte order mark', (t: string) => `\uFEFF${t}`], ['a blank line', (t: string) => `\n${t}`],
      ['a space after the opening `---`', (t: string) => t.replace('---\n', '--- \n')], ['`---yaml`', (t: string) => t.replace('---\n', '---yaml\n')]] as const) {
      on(`a comment in the frontmatter stays in a file that opens with ${first}`, kind, async b => {
        writeFileSync(b.file, open(readFileSync(b.file, 'utf8').replace('\n', '\n# ask Bob before Friday\n')));
        await stays(b);
      });
    }
    on('a comment in the frontmatter counts as a note', kind, async b => {
      writeFileSync(b.file, readFileSync(b.file, 'utf8').replace('\n', '\n# ask Bob before Friday\n'));
      await stays(b);
    });
    on('a comment behind a frontmatter value counts as a note', kind, async b => {
      writeFileSync(b.file, readFileSync(b.file, 'utf8').replace(/^(title: .*)$/m, '$1 # Bob\'s "budget"'));
      await stays(b);
    });
    on('a comment behind an unquoted value with quotes in it counts as a note', kind, async b => {
      writeFileSync(b.file, readFileSync(b.file, 'utf8').replace('\n', `\nmood: Bob's "a # call Al's" b\n`));
      await b.engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"mood":"Bob''s \\"a"}'::jsonb WHERE source_id=$1 AND slug=$2`, [b.source, b.slug]);
      await stays(b);
    });
    for (const key of ['slug', '"slug"', "'slug'"]) on(`a ${key} line with something else in it counts as a note`, kind, async b => {
      writeFileSync(b.file, readFileSync(b.file, 'utf8').replace('\n', `\n${key}: "ask Bob before Friday"\n`));
      await stays(b);
    });
    for (const [what, lines] of [
      ['a list item with a colon under `tags`', 'tags:\n  - todo: ask Bob before Friday'],
      ['a mapping under `tags`', 'tags:\n  todo: ask Bob before Friday'],
      ['text in `captured_at`', 'captured_at: "at the cafe, ask Bob before Friday"'],
      ['text without spaces in `captured_at`', 'captured_at: "金曜日までにボブに聞く"'],
      ['a word in `atoms_scan_hash`', 'atoms_scan_hash: Bob'],
      ['a number in `ingested_at`', 'ingested_at: 5550100'],
      ['a date alone under `tags`', 'tags: 2026-12-25'],
    ] as const) on(`${what} counts as a note`, kind, async b => {
      writeFileSync(b.file, readFileSync(b.file, 'utf8').replace('\n', `\n${lines}\n`));
      await stays(b);
    });
    for (const key of ['captured_at', 'ingested_at']) on(`text in \`${key}\` that was also saved into the page stays`, kind, async b => {
      writeFileSync(b.file, readFileSync(b.file, 'utf8').replace('\n', `\n${key}: "at the cafe, ask Bob before Friday"\n`));
      await put(b);
      await stays(b, CHANGED);
    });
    on('a marker gbrain set does not hold the file back, whatever the order of its fields', kind, async b => {
      writeFileSync(b.file, readFileSync(b.file, 'utf8').replace('\n', '\nembed_skip:\n  reason: oversized\n  bytes: 12\n'));
      await b.engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"embed_skip":{"bytes":12,"reason":"oversized"}}'::jsonb WHERE source_id=$1 AND slug=$2`, [b.source, b.slug]);
      await goes(b);
    });
    on('a stamp of gbrain that is out of date in the file does not hold it back', kind, async b => {
      writeFileSync(b.file, readFileSync(b.file, 'utf8').replace('\n', '\ncaptured_at: "2026-01-01T00:00:00Z"\natoms_scan_hash: "abc"\n'));
      await goes(b);
    });
    on('a file gbrain cannot parse stays', kind, async b => { writeFileSync(b.file, `---ruby\n${readFileSync(b.file, 'utf8')}`); await stays(b); });
    on('a link at the path stays, and so does what it leads to', kind, async b => {
      const real = `${b.file}.real`;
      renameSync(b.file, real); symlinkSync(real, b.file);
      await stays(b, 'it is not a normal file');
      expect(lstatSync(b.file).isSymbolicLink()).toBe(true);
    });
    // A folder at a contact's path stops that contact earlier, when the sync looks whose page it is.
    if (kind === ISSUE) on('a folder at the path stays and the page still goes', kind, async b => {
      rmSync(b.file); mkdirSync(b.file); writeFileSync(join(b.file, 'note.txt'), NOTE);
      expect(await removal(b)).toContain('stays: it is not a normal file.');
      expect(readFileSync(join(b.file, 'note.txt'), 'utf8')).toBe(NOTE);
    });
    on('a note saved while the sync compares the file stays', kind, async b => {
      const read = b.engine.executeRaw.bind(b.engine);
      b.engine.executeRaw = (async (sql: string, ...rest: never[]) => {
        const rows = await (read as (...a: unknown[]) => Promise<unknown>)(sql, ...rest);
        if (sql.includes('FROM page_versions v JOIN pages p') && !readFileSync(b.file, 'utf8').includes(NOTE)) {
          appendFileSync(b.file, NOTE);
          Reflect.deleteProperty(b.engine, 'executeRaw'); // a transaction inherits it, and this one runs outside of it
        }
        return rows;
      }) as typeof b.engine.executeRaw;
      expect(await removal(b)).toContain('stays: it changed during the sync.');
      expect(readFileSync(b.file, 'utf8')).toEndWith(NOTE);
    });
    on('the page and its file stay together when the database refuses the comparison', kind, async b => {
      const read = b.engine.executeRaw.bind(b.engine);
      b.engine.executeRaw = (async (sql: string, ...rest: never[]) => {
        if (sql.includes('FROM page_versions v JOIN pages p')) throw new Error('the database is away');
        return (read as (...a: unknown[]) => Promise<unknown>)(sql, ...rest);
      }) as typeof b.engine.executeRaw;
      b.item.gone();
      await b.item.sync().catch(() => {});
      b.engine.executeRaw = read;
      expect(existsSync(b.file)).toBe(true);
      expect(await b.livePages()).toBe(1);
    });
  }

  const long = 'A synthetic line of a very long issue. '.repeat(20) + '\n';
  on('a long page stored in segments goes when unedited', ISSUE, async b => {
    expect(await b.engine.executeRaw<{ body_storage: string }>('SELECT body_storage FROM pages WHERE source_id=$1 AND slug=$2', [b.source, b.slug])).toEqual([{ body_storage: 'segmented' }]);
    await goes(b);
  }, long.repeat(1600));
  on('a long page stored in segments leaves its file when that has notes', ISSUE, async b => { appendFileSync(b.file, NOTE); await stays(b); }, long.repeat(1600));
  on('a long page stored in segments leaves its file when the notes were also saved into the page', ISSUE, async b => {
    writeFileSync(b.file, `${readFileSync(b.file, 'utf8').replace('\n', '\ntrust_tier: external_untrusted\n').trimEnd()}\n${NOTE}`);
    await put(b);
    await stays(b, CHANGED);
  }, long.repeat(1600));
  on('a long page whose file gbrain cannot parse still leaves the brain', ISSUE, async b => { writeFileSync(b.file, `---ruby\n${readFileSync(b.file, 'utf8')}`); await stays(b); }, long.repeat(1600));

  on('a file whose page is already gone stays, and the sync does not claim it was edited', CONTACT, async b => {
    await b.engine.deletePages([b.slug], { sourceId: b.source });
    await stays(b, 'the brain has no page left to compare it with');
  });

  on('notes in a page that someone created with gbrain stay', ISSUE, async b => {
    await b.engine.deletePages([b.slug], { sourceId: b.source });
    appendFileSync(b.file, NOTE);
    await op('put_page').handler(local(b), { slug: b.slug, content: readFileSync(b.file, 'utf8') });
    await stays(b, CHANGED);
  });
  on('notes stay when the page got another name after they were saved into it', ISSUE, async b => {
    appendFileSync(b.file, NOTE);
    await put(b);
    await op('add_tag').handler(local(b), { slug: b.slug, tag: 'x' });
    await op('remove_tag').handler(local(b), { slug: b.slug, tag: 'x' });
    await b.engine.executeRaw("UPDATE persistence_requests SET slug = 'gh/acme-example/app/old-name' WHERE slug = $1", [b.slug]);
    await stays(b, CHANGED);
  });
  on('a file goes after a saved fact and a change at the provider, also with a `#` in the title', EVENT, async b => {
    await saveFact(b);
    b.item.change!();
    await b.item.sync();
    expect(readFileSync(b.file, 'utf8')).toContain('Bring the plan.');
    await goes(b);
  }, 'Planning call #2: prep');
  on('a file goes after a tag and a change at the provider', EVENT, async b => {
    await op('add_tag').handler(local(b), { slug: b.slug, tag: 'follow-up' });
    b.item.change!();
    await b.item.sync();
    expect(readFileSync(b.file, 'utf8')).toContain('Bring the plan.');
    await goes(b);
  });

  on('a contact that comes back finds the kept file, does not touch it, and the sync says what to do', CONTACT, async b => {
    appendFileSync(b.file, NOTE);
    await stays(b);
    const kept = bytes(b.file);
    b.item.back!();
    const { out, printed } = await printedBy(() => b.item.sync());
    expect(bytes(b.file)).toBe(kept);
    expect(out.status).toBe('partial');
    expect(printed.join('')).toContain('Move or delete the file');
    rmSync(b.file);
    await b.item.sync();
    expect(await b.livePages()).toBe(1);
    expect(existsSync(b.file)).toBe(true);
  });

  // Its hidden page (#13632) holds every word a comparison can see, but not the comment, and the notes only as history.
  for (const [what, edit] of [['a comment in the frontmatter', async (b: Brain) => writeFileSync(b.file, readFileSync(b.file, 'utf8').replace(/\n/, '\n# ask before Friday\n'))],
    ['notes that were also saved into the page', async (b: Brain) => { appendFileSync(b.file, NOTE); await put(b); }]] as const) on(`an issue that comes back does not touch a kept file with ${what}`, ISSUE, async b => {
    await edit(b);
    const kept = bytes(b.file);
    await removal(b);
    b.item.back!();
    const { printed } = await printedBy(() => b.item.sync().catch((error: Error) => console.error(error.message)));
    expect(bytes(b.file)).toBe(kept);
    expect(printed.join('')).toContain('Move or delete the file');
    rmSync(b.file);
    await b.item.sync();
    expect(await b.livePages()).toBe(1);
    expect(existsSync(b.file)).toBe(true);
  });
  on('an issue that comes back does not touch a kept file while a cleanup erases its hidden page', ISSUE, async b => {
    for (const n of [1, 2]) await importFromContent(b.engine, `notes/filler-${n}`, `---\ntitle: Filler ${n}\n---\nfiller ${n}\n`, { sourceId: b.source, noEmbed: true });
    writeFileSync(b.file, readFileSync(b.file, 'utf8').replace(/\n/, '\n# ask before Friday\n'));
    const kept = bytes(b.file);
    await removal(b);
    const rows = async () => (await b.engine.executeRaw('SELECT 1 FROM pages WHERE source_id=$1 AND slug=$2', [b.source, b.slug])).length;
    expect(await rows()).toBe(1);
    const read = b.engine.executeRaw.bind(b.engine);
    let purged = 0;
    b.engine.executeRaw = (async (sql: string, ...rest: never[]) => {
      const found = await (read as (...a: unknown[]) => Promise<unknown>)(sql, ...rest);
      if (!sql.includes('FROM page_versions v JOIN pages p')) return found;
      Reflect.deleteProperty(b.engine, 'executeRaw');
      purged = (await purgeDeletedPagesForCycle(b.engine, 0)).count;
      return found;
    }) as typeof b.engine.executeRaw;
    b.item.back!();
    const { printed } = await printedBy(() => b.item.sync().catch((error: Error) => console.error(error.message)));
    expect(purged).toBe(1);
    expect(bytes(b.file)).toBe(kept);
    expect(await rows()).toBe(0);
    expect(printed.join('')).toContain('Move or delete the file');
  });
});
