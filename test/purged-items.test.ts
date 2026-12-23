/**
 * A purge remembers the item outside gbrain that the page showed, not only the page's text: the item stays away when it
 * is edited, renamed or rendered another way, for every kind of item, for purges recorded before the id was kept, and
 * before any file is written or committed for it. `gbrain pages unpurge` lets it back. PGLite, and Postgres with DATABASE_URL.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { publishConnectorPage, type ConnectorPublishCtx } from '../src/core/connectors/api-source.ts';
import { PAGE_ITEMS, pageItemKeys, slugItemKeys } from '../src/core/facts/page-items.ts';
import { runExtractFacts } from '../src/core/cycle/extract-facts.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { screenImportContent } from '../src/core/import-screen.ts';
import { operations, type OperationContext } from '../src/core/operations.ts';
import { purgeLinesFromDatabase, purgeMirrorPath, readPurgeMirror, replayPurges } from '../src/core/belief/purge-mirror.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { readPagePurgeTombstones } from '../src/core/persistence/page-purge.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { v361 } from '../src/core/schema-migrations/v361-page-purge-items.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { resetPgliteState, truncateCascade } from './helpers/reset-pglite.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const CHAT_HASH = ['0a1b2c3d', '4e5f6a7b'].join('');
/** One page per kind: its name, the name it gets when its title changes, its frontmatter, and a different item of the same kind. */
const ITEMS: Record<string, { slug: string; renamed: string; fm: string; other: [string, string] }> = {
  google_contact: { slug: 'people/alice-example', renamed: 'people/alice-smith-example', fm: 'google_contact_id: people/c1', other: ['people/c1', 'people/c2'] },
  apple_contact: { slug: 'people/ann-example-0a1b2c3d', renamed: 'people/annie-example-0a1b2c3d', fm: 'apple_contact_id: "c-ann"', other: ['c-ann', 'c-bob'] },
  gmail_thread: { slug: 'emails/2026-12-01-launch', renamed: 'emails/2026-12-01-re-launch', fm: 'thread_id: 1893e456789012\nmessage_ids:\n  - m1', other: ['1893e456789012', '1893e456789013'] },
  calendar_event: { slug: 'calendar/2026-12-18-review-0a1b2c3d', renamed: 'calendar/2026-12-19-review-0a1b2c3d', fm: 'event_id: ev1\nstart: 2026-12-18T10:00:00Z', other: ['ev1', 'ev2'] },
  slack_day: { slug: 'slack/general/2026-12-18', renamed: 'slack/announcements/2026-12-18', fm: 'connector: slack\nslack_team_id: T1\nslack_channel_id: C1\ndate: 2026-12-18', other: ['date: 2026-12-18', 'date: 2026-12-19'] },
  imessage_day: { slug: 'imessage/alice/2026-12-18', renamed: 'imessage/alice-s/2026-12-18', fm: 'connector: imessage\nimessage_chat: chat-1\ndate: "2026-12-18"', other: ['chat-1', 'chat-2'] },
  meeting: { slug: 'meetings/2026-12-18-planning-0a1b2c3d', renamed: 'meetings/2026-12-18-roadmap-0a1b2c3d', fm: 'connector: meetings\nprovider: fireflies\nmeeting_id: m1', other: ['m1', 'm2'] },
  github: { slug: 'github/acme-example/widget/issues/7', renamed: 'gh/acme-example-widget-7', fm: 'kind: issue\nrepo: acme-example/widget\nnumber: 7', other: ['number: 7', 'number: 8'] },
  published_work: { slug: 'works/talk', renamed: 'works/the-talk', fm: 'work_key: youtube:abc', other: ['youtube:abc', 'youtube:def'] },
  chat_day: { slug: 'conversations/codex/2026-12-18/codex-0a1b2c3d', renamed: 'conversations/codex/2026-12-18/widget-0a1b2c3d', fm: `transcript_archive:\n  conversation_key_hash: ${CHAT_HASH}\n  day: 2026-12-18\ntranscript_import:\n  session_id: s1\n  harness: codex`, other: ['day: 2026-12-18', 'day: 2026-12-19'] },
  chat: { slug: 'conversations/sessions/codex-0a1b2c3d', renamed: 'conversations/sessions/widget-0a1b2c3d', fm: 'transcript_import:\n  session_id: s1\n  harness: codex', other: ['session_id: s1', 'session_id: s2'] },
};
const page = (fm: string, title: string, body: string) => `---\ntype: note\ntitle: ${title}\n${fm}\n---\n\n${body}\n`;
const S = 'default';

test('every kind of item has a page here', () => {
  expect(Object.keys(ITEMS).sort()).toEqual(PAGE_ITEMS.map(item => item.kind).sort());
});

for (const backend of testBackends()) describe(`[${backend}] a purged item`, () => {
  let engine: BrainEngine;
  let close: () => Promise<void>;
  let home: string;
  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), 'gbrain-purged-items-'));
    if (backend === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { const lite = new PGLiteEngine(); await lite.connect({}); await lite.initSchema(); engine = lite; close = () => lite.disconnect(); }
  }, 180_000);
  afterAll(async () => { await disposePersistenceConsumer(engine); await close(); rmSync(home, { recursive: true, force: true }); }, 120_000);
  beforeEach(async () => {
    await disposePersistenceConsumer(engine);
    if (engine instanceof PGLiteEngine) await resetPgliteState(engine);
    else {
      await truncateCascade(engine, ['sources', 'op_checkpoints']);
      await engine.executeRaw(`INSERT INTO sources (id, name, config) VALUES ('default', 'default', '{"federated": true}'::jsonb) ON CONFLICT (id) DO NOTHING`);
    }
    await engine.executeRaw('UPDATE persistence_brain SET enabled = false WHERE singleton = 1');
  });

  const ctx = (): OperationContext => ({ engine, config: { engine: engine.kind, embedding_disabled: true } as never, logger: { info() {}, warn() {}, error() {} }, dryRun: false, remote: false, sourceId: S });
  const call = (name: string, params: Record<string, unknown>) => withEnv({ GBRAIN_HOME: home }, () => operations.find(o => o.name === name)!.handler(ctx(), params));
  const purge = async (slug: string) => call('delete_page', { slug, purge: true, request_id: randomUUID(), expected_revision: (await engine.readPageSnapshot(slug, { sourceId: S }))!.revision });
  const save = async (slug: string, content: string) => {
    try { return (await importFromContent(engine, slug, content, { sourceId: S, noEmbed: true })).status; }
    catch (error) { return String((error as Error).message).split(':')[0]!; }
  };
  const live = async () => (await engine.executeRaw<{ slug: string }>('SELECT slug FROM pages WHERE source_id = $1 AND deleted_at IS NULL ORDER BY slug', [S])).map(r => r.slug);
  const screened = async (slug: string, content: string, stored?: Record<string, unknown>) =>
    screenImportContent({ content, path: `${slug}.md`, purgedPages: await readPagePurgeTombstones(engine, S), storedFrontmatter: stored }).status;

  test('the database and the import screens name the same items', async () => {
    const samples: unknown[] = [{}, null, { google_contact_id: '' }, { thread_id: 't' }, { event_id: 'e' }, { repo: 'a/b', kind: 'note' }, { repo: 'a/b', kind: 'repo' }, { repo: 'a/b', kind: 'pr', number: '7' },
      { connector: 'slack', slack_channel_id: 'C1', date: new Date('2026-12-18') }, { connector: 'slack' }, { meeting_id: 9, connector: 'meetings' }, { transcript_archive: {}, transcript_import: { session_id: 's' } }, { transcript_import: 'x' }];
    for (const { fm } of Object.values(ITEMS)) {
      const parsed = screenImportContent({ content: page(fm, 'T', 'b'), path: 'x/y.md' });
      if (parsed.status === 'importable') samples.push(parsed.parsed!.frontmatter);
    }
    for (const fm of samples) {
      const [row] = await engine.executeRaw<{ keys: string[] }>('SELECT gbrain_page_item_keys($1::text::jsonb) AS keys', [JSON.stringify(fm)]);
      expect([...row!.keys].sort()).toEqual(pageItemKeys(fm as Record<string, unknown>).sort());
    }
    for (const slug of [...Object.values(ITEMS).map(i => i.slug), 'a', 'a-0a1b2c3d4e', 'a-0a1b2c3d4e5', 'a/2026-12-18/b-0a1b2c3d', 'a/b-0A1B2C3D']) {
      const [row] = await engine.executeRaw<{ keys: string[] }>('SELECT gbrain_slug_item_keys($1) AS keys', [slug]);
      expect(row!.keys).toEqual(slugItemKeys(slug));
    }
  });

  for (const [kind, item] of Object.entries(ITEMS)) test(`${kind}: stays away when it changes, and comes back after unpurge`, async () => {
    const edited = page(item.fm, 'Changed', 'edited text');
    expect(await save(item.slug, page(item.fm, 'First', 'first text'))).toBe('imported');
    await purge(item.slug);
    for (const slug of [item.slug, item.renamed]) {
      expect(await save(slug, edited)).toBe('purged_content');
      expect(await screened(slug, edited)).toBe('refused');
    }
    const otherSlug = `${item.slug.slice(0, -8)}ffffffff`;
    const other = page(item.fm.replace(...item.other), 'Other', 'another item');
    expect(await screened(otherSlug, other)).toBe('importable');
    expect(await save(otherSlug, other)).toBe('imported');
    expect(await live()).toEqual([otherSlug]);
    const [stored] = await engine.executeRaw<{ row: string }>('SELECT row_to_json(p)::text AS row FROM page_purges p');
    for (const text of ['first text', 'First', item.other[0].replace(/^.*: /, '')]) if (!item.slug.includes(text)) expect(stored!.row).not.toContain(text);
    await call('unpurge_page', { slug: item.slug, source_id: S });
    expect(await save(item.renamed, edited)).toBe('imported');
  }, 60_000);

  for (const [kind, lines] of [['meeting', 22_000], ['slack_day', 22_000], ['published_work', 22_000], ['github', 22_000], ['note', 22_000], ['note', 20]] as const) test(`${kind}: a page of ${lines} lines that has a saved fact stays away from a full sync`, async () => {
    const { performSync } = await import('../src/commands/sync.ts');
    const repo = mkdtempSync(join(home, 'repo-')), { slug, fm } = ITEMS[kind] ?? { slug: 'notes/plan', fm: 'tags: [plan]' }, file = join(repo, `${slug}.md`);
    const git = (...args: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', '-c', 'commit.gpgsign=false', ...args]);
    const facts = '## Facts\n\n<!--- gbrain:facts:begin -->\n| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |\n|---|---|---|---|---|---|---|---|---|---|\n| 1 | The lid is teal | fact | 1.0 | private | high | 2026-12-18 | | example | |\n<!--- gbrain:facts:end -->\n';
    const write = (title: string) => {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, page(fm, title, `${'- one more line of the planning notes, long enough to fill a segment\n'.repeat(lines)}\n${facts}`));
      git('add', '-A');
      git('commit', '-q', '--allow-empty', '-m', title);
    };
    const sync = () => withEnv({ GBRAIN_HOME: home }, () => performSync(engine, { repoPath: repo, sourceId: S, full: true, noPull: true, noEmbed: true, noExtract: true, concurrency: 1 }));
    await engine.setConfig('pages.segmented_storage', 'on');
    try {
      git('init', '-q', '-b', 'main');
      write('First');
      await sync();
      await withEnv({ GBRAIN_HOME: home }, () => runExtractFacts(engine, { sourceId: S, slugs: [slug] }));
      expect(await engine.executeRaw('SELECT body_storage FROM pages WHERE source_id = $1 AND slug = $2', [S, slug])).toEqual([{ body_storage: lines > 1000 ? 'segmented' : 'inline' }]);
      expect((await engine.executeRaw('SELECT fact FROM facts WHERE source_id = $1', [S])).length).toBe(1);
      await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility": "private"}'::jsonb WHERE source_id = $1 AND slug = $2`, [S, slug]);
      await engine.executeRaw('UPDATE sources SET local_path = NULL WHERE id = $1', [S]);
      await purge(slug);
      for (const title of kind === 'note' ? ['First'] : ['First', 'Changed']) {
        write(title);
        expect((await sync()).held).toMatchObject([{ slug, code: 'purged_content' }]);
        expect(await live()).not.toContain(slug);
      }
    } finally { await engine.setConfig('pages.segmented_storage', 'off'); }
  }, 120_000);

  test('a purge from before the id was kept holds by the page name and by the id hash at its end', async () => {
    const contact = ITEMS.google_contact!, meeting = ITEMS.meeting!;
    for (const { slug } of [contact, meeting]) await engine.executeRaw('INSERT INTO page_purges(source_id, content_hash, slug) VALUES($1, $2, $3)', [S, `old-${slug}`, slug]);
    expect(await save(contact.slug, page(contact.fm, 'Changed', 'edited'))).toBe('purged_content');
    expect(await screened(contact.slug, page(contact.fm, 'Changed', 'edited'))).toBe('refused');
    expect(await save(meeting.renamed, page(meeting.fm, 'Changed', 'edited'))).toBe('purged_content');
    expect(await screened(meeting.renamed, page(meeting.fm, 'Changed', 'edited'))).toBe('refused');
    expect(await save('notes/alice-example', '---\ntype: note\ntitle: Alice\n---\n\nMy own note.\n')).toBe('imported');
    expect(await save(contact.slug, '---\ntype: note\ntitle: Alice\n---\n\nMy own page under the old name.\n')).toBe('imported');
  });

  test('the upgrade reads what earlier purges left and replaces the guard', async () => {
    const { slug, renamed, fm } = ITEMS.calendar_event!;
    await engine.executeRaw('DROP TRIGGER pages_refuse_purged ON pages');
    await engine.executeRaw(`CREATE OR REPLACE FUNCTION gbrain_refuse_purged_page() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $fn$ BEGIN
      IF EXISTS (SELECT 1 FROM page_purges WHERE source_id = NEW.source_id AND content_hash = NEW.content_hash) THEN RAISE EXCEPTION 'purged_content: old'; END IF; RETURN NEW; END $fn$`);
    await engine.executeRaw('CREATE TRIGGER pages_refuse_purged BEFORE INSERT OR UPDATE ON pages FOR EACH ROW EXECUTE FUNCTION gbrain_refuse_purged_page()');
    await engine.executeRaw('DROP TRIGGER page_purges_keep_item_keys ON page_purges');
    await engine.executeRaw('DROP FUNCTION gbrain_page_is_purged(TEXT, TEXT, TEXT[], JSONB), gbrain_page_item_keys(JSONB), gbrain_slug_item_keys(TEXT), gbrain_keep_purged_item_keys()');
    await engine.executeRaw('ALTER TABLE page_purges DROP COLUMN item_keys, DROP COLUMN item_messages, DROP COLUMN unsaved_messages, DROP COLUMN unsaved_at');
    await engine.executeRaw('INSERT INTO page_purges(source_id, content_hash, slug) VALUES($1, $2, $3)', [S, 'old-hash', slug]);
    expect(await save(renamed, page(fm, 'Changed', 'edited'))).toBe('imported');
    await engine.executeRaw('DELETE FROM pages WHERE slug = $1', [renamed]);
    for (let i = 0; i < 2; i++) { await engine.runMigration(361, v361.sql!); await v361.handler!(engine); }
    expect(await save(renamed, page(fm, 'Changed', 'edited'))).toBe('purged_content');
    expect(await save(`${slug.slice(0, -8)}ffffffff`, page(fm.replace('ev1', 'ev2'), 'Other', 'other'))).toBe('imported');
  }, 60_000);

  test('the upgrade does not give an earlier purge the item that took the page name since', async () => {
    const old = ITEMS.google_contact!, fresh = old.fm.replace(/c1/g, 'c2');
    expect(await save(old.slug, page(fresh, 'Another person', 'hello'))).toBe('imported');
    await engine.executeRaw('ALTER TABLE page_purges DISABLE TRIGGER page_purges_keep_item_keys');
    await engine.executeRaw('INSERT INTO page_purges(source_id, content_hash, slug) VALUES($1, $2, $3)', [S, 'old-hash', old.slug]);
    await engine.executeRaw('ALTER TABLE page_purges ENABLE TRIGGER page_purges_keep_item_keys');
    for (let i = 0; i < 2; i++) { await engine.runMigration(361, v361.sql!); await v361.handler!(engine); }
    await engine.executeRaw('DELETE FROM pages WHERE slug = $1', [old.slug]);
    expect(await save(old.renamed, page(fresh, 'Another person renamed', 'hello again'))).toBe('imported');
    expect(await save(old.slug, page(old.fm, 'Changed', 'edited'))).toBe('purged_content');
  }, 60_000);

  test('the upgrade keeps an earlier purge to its own item when an ordinary page has the name now', async () => {
    const { slug, renamed, fm } = ITEMS.calendar_event!;
    await engine.executeRaw('ALTER TABLE page_purges DISABLE TRIGGER page_purges_keep_item_keys');
    await engine.executeRaw('INSERT INTO page_purges(source_id, content_hash, slug) VALUES($1, $2, $3)', [S, 'old-hash', slug]);
    await engine.executeRaw('ALTER TABLE page_purges ENABLE TRIGGER page_purges_keep_item_keys');
    expect(await save(slug, '---\ntype: note\ntitle: Mine\n---\n\nMy own note.\n')).toBe('imported');
    for (let i = 0; i < 2; i++) { await engine.runMigration(361, v361.sql!); await v361.handler!(engine); }
    expect(await save(renamed, page(fm, 'Changed', 'edited'))).toBe('purged_content');
    expect(await live()).toEqual([slug]);
  }, 60_000);

  for (const from of ['the database it replaced', 'the purge log'] as const) for (const kind of ['google_contact', 'gmail_thread'] as const) test(`${kind}: stays away under another name after a backup from before it is restored and the purges are replayed from ${from}`, async () => {
    const { slug, renamed, fm } = ITEMS[kind]!;
    await save(slug, page(fm, 'First', 'first text'));
    const before = new Date(Date.now() - 1000).toISOString();
    await purge(slug);
    const [row] = await engine.executeRaw('SELECT item_keys, item_messages FROM page_purges');
    const lines = from === 'the purge log' ? await withEnv({ GBRAIN_HOME: home }, async () => readPurgeMirror(purgeMirrorPath())) : await purgeLinesFromDatabase(engine);
    await engine.executeRaw('DELETE FROM page_purges');
    expect(await save(renamed, page(fm, 'Changed', 'edited'))).toBe('imported');
    await engine.executeRaw('DELETE FROM pages WHERE source_id = $1', [S]);
    await replayPurges(engine, { lines, archivedAt: before, apply: true });
    expect(await engine.executeRaw('SELECT item_keys, item_messages FROM page_purges')).toEqual([row!]);
    expect(await save(renamed, page(fm, 'Changed', 'edited'))).toBe('purged_content');
  }, 60_000);

  test('a purge log line from before the id was kept does not replace the id a purge already has', async () => {
    const { slug, renamed, fm } = ITEMS.google_contact!;
    await save(slug, page(fm, 'First', 'first text'));
    await purge(slug);
    const [row] = await engine.executeRaw<{ content_hash: string; item_keys: string[]; request_id: string }>('SELECT content_hash, item_keys, request_id::text AS request_id FROM page_purges');
    await engine.replayPagePurges({ source_id: S, content_hashes: [row!.content_hash], slug, request: row!.request_id });
    expect((await engine.executeRaw<{ item_keys: string[] }>('SELECT item_keys FROM page_purges'))[0]!.item_keys).toEqual(row!.item_keys);
    expect(await save(renamed, page(fm, 'Changed', 'edited'))).toBe('purged_content');
  });

  test('another page of the item that was not purged can still be written', async () => {
    const { slug, fm } = ITEMS.chat!;
    for (const part of ['', '-p2']) await save(slug + part, page(fm, 'Chat', `part${part}`));
    await purge(slug);
    const longer = page(fm, 'Chat', 'part two, longer');
    expect(await screened(`${slug}-p2`, longer, (await engine.getPage(`${slug}-p2`, { sourceId: S }))!.frontmatter)).toBe('importable');
    expect(await save(`${slug}-p2`, longer)).toBe('imported');
    expect(await save(slug, longer)).toBe('purged_content');
  });

  for (const staged of [false, true]) test(`no file or commit is made for it in a checkout${staged ? ' that commits in one batch' : ''}`, async () => {
    const dir = mkdtempSync(join(home, 'repo-'));
    const git = (...args: string[]) => execFileSync('git', ['-C', dir, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', ...args], { encoding: 'utf8' }).trim();
    git('init', '-q', '-b', 'main'); git('commit', '-q', '--allow-empty', '-m', 'init');
    const { slug, renamed, fm } = ITEMS.meeting!;
    await save(slug, page(fm, 'First', 'first'));
    await purge(slug);
    const publish: ConnectorPublishCtx = { engine, sourceId: S, managed: null, label: 'Meetings', tag: 'meetings', record: 'git', dir, summary: { added: 0, modified: 0, deleted: 0, chunksCreated: 0, embedded: 0, pagesAffected: [], factsRetired: 0 },
      ...(staged ? { stagedGit: { writes: [], removals: [] } } : {}) };
    for (const name of [slug, renamed]) expect(await publishConnectorPage(publish, { relPath: `${name}.md`, markdown: page(fm, 'Changed', 'edited'), commitMessage: 'm', privateMessage: 'p', retireReason: 'r' })).toBe('unchanged');
    expect(git('rev-list', '--count', 'HEAD')).toBe('1');
    expect(existsSync(join(dir, 'meetings'))).toBe(false);
    expect(publish.stagedGit?.writes ?? []).toEqual([]);
    expect(await live()).toEqual([]);
  });
});
