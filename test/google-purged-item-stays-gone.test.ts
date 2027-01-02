/**
 * An email thread, event or contact whose page its owner purged stays out of the brain when it changes at Google or its page
 * would get another name, and comes back when the owner says so. Managed writes on and off. PGLite, and PostgreSQL when
 * DATABASE_URL is set. Synthetic data only, no network.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createHash } from 'node:crypto';
import { runPages } from '../src/commands/pages.ts';
import { purgeMirrorPath } from '../src/core/belief/purge-mirror.ts';
import { purgedPageOfItem } from '../src/core/connectors/purged-item.ts';
import { runCycle } from '../src/core/cycle.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { parseGoogleSourceConfig, runGoogleSync } from '../src/core/google/google-source.ts';
import { serializePageToMarkdown } from '../src/core/markdown.ts';
import { claimWorktree } from '../src/core/persistence/ownership.ts';
import { submitPageMutation } from '../src/core/persistence/page-mutations.ts';
import { unpurgePage } from '../src/core/persistence/page-purge.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { connectTemplateBrain } from './helpers/brain-template.ts';
import { age, unmanagedWhile } from './helpers/concept-rebuild-9653.ts';
import { googleConfig, json, options, settleConnectorWrites, withGoogleAccount } from './helpers/connector-fixture.ts';
import { addThread, fakeGmail, gmailFetch } from './helpers/connector-holds-fixture.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const sha256Hex = (text: string) => createHash('sha256').update(text).digest('hex');
const HOUR = 3_600_000;
const NOW = Math.floor(Date.now() / 1000) * 1000;
const OWNER = 'owner@example.invalid';
const CONTACT = 'people/c1';

/** One item of the provider: `say` changes its text, `move` gives its page another name, or the first one back, `add` lists another one that has the same name, `gone` deletes it there. */
interface Item { services: string; id: Record<string, string>; fetch: (url: string) => Promise<Response>; say(text: string): void; move(back?: boolean): void; add?(): void; gone?(name?: string): void }

const items: Record<string, () => Item> = {
  gmail: () => {
    const fake = fakeGmail(OWNER);
    const id = '19bb0000000d0001';
    let edits = 0;
    addThread(fake, id, NOW - 72 * HOUR, 'The first message.', 'Alpha planning');
    const thread = fake.threads.get(id)!;
    const changed = () => { fake.profileHistoryId = String(100 + ++edits * 10); fake.historyResponseId = String(Number(fake.profileHistoryId) + 5); fake.history = [id]; };
    return { services: 'gmail', id: { thread_id: id }, fetch: gmailFetch(fake) as never,
      say: text => { thread.messages.push({ ...thread.messages[0]!, id: `19bb0000000d1${String(thread.messages.length).padStart(3, '0')}`, ms: NOW - 48 * HOUR + edits * HOUR, body: text }); changed(); },
      move: back => { thread.messages[0]!.subject = back ? 'Alpha planning' : 'Beta planning'; changed(); } };
  },
  calendar: () => {
    let edits = 0, day = 1;
    const event: Record<string, unknown> = { id: 'evt00000000000002', status: 'confirmed', summary: 'Alpha review', organizer: { email: OWNER } };
    const at = () => Object.assign(event, { start: { dateTime: new Date(NOW + day * 24 * HOUR).toISOString() }, end: { dateTime: new Date(NOW + day * 24 * HOUR + HOUR).toISOString() },
      etag: String(++edits), updated: new Date(NOW + edits * HOUR).toISOString() });
    at();
    return { services: 'calendar', id: { event_id: 'evt00000000000002' }, fetch: async () => json({ items: [event], nextSyncToken: `next-${edits}` }),
      say: text => { event.description = text; at(); }, move: back => { day = back ? 1 : 3; at(); } };
  },
  contacts: () => {
    const contact: Record<string, unknown> = { resourceName: CONTACT, names: [{ displayName: 'Bob Example' }], emailAddresses: [{ value: 'bob@example.invalid' }] };
    const connections = [contact];
    return { services: 'contacts', id: { google_contact_id: CONTACT },
      fetch: async url => json(new URL(url).pathname.endsWith('/people/me/connections') ? { connections, nextSyncToken: 'next' } : { contactGroups: [] }),
      say: text => { contact.organizations = [{ name: text }]; }, move: back => { contact.names = [{ displayName: back ? 'Bob Example' : 'Bob Sample' }]; },
      gone: name => { connections[0] = { resourceName: CONTACT, metadata: { deleted: true }, ...(name ? { names: [{ displayName: name }] } : {}) }; },
      add: () => { connections.push({ resourceName: 'people/c2', names: [{ displayName: 'Bob Example' }], emailAddresses: [{ value: 'other@example.invalid' }], organizations: [{ name: 'Widget Co' }] }); } };
  },
};

for (const backend of testBackends()) describe(`a purged Google item stays out of the brain [${backend}]`, () => {
  let engine: BrainEngine;
  let home: string;
  let close: () => Promise<void>;
  let n = 0;
  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), 'gbrain-purged-item-'));
    if (backend === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { engine = await connectTemplateBrain(join(home, 'database')); close = () => engine.disconnect(); }
  }, 180_000);
  afterAll(async () => { await disposePersistenceConsumer(engine); await close(); rmSync(home, { recursive: true, force: true }); });

  async function start(item: Item, managed: boolean) {
    const id = `purged-item-${++n}`;
    const dir = join(home, id);
    mkdirSync(dir);
    const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, stdio: 'ignore' });
    git('init', '-q', '-b', 'main');
    git('config', 'user.name', 'Test Example');
    git('config', 'user.email', 'test@example.invalid');
    git('commit', '-q', '--allow-empty', '-m', 'init');
    const config = { ...googleConfig, g_services: item.services, federated: false };
    await disposePersistenceConsumer(engine);
    await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
    await engine.executeRaw('INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,$2,$3::text::jsonb)', [id, dir, JSON.stringify(config)]);
    if (managed) {
      await withEnv({ GBRAIN_HOME: home }, () => claimWorktree(engine, id, dir));
      await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
    }
    const lines: string[] = [];
    const quietly = async <T>(work: () => Promise<T>): Promise<T> => {
      const error = console.error, write = process.stderr.write;
      console.error = (...args) => { lines.push(args.join(' ')); };
      process.stderr.write = ((text: string) => { lines.push(String(text)); return true; }) as never;
      try { return await withEnv({ GBRAIN_HOME: home, CONNECTOR_TEST_TOKEN: 'synthetic' }, work); } finally { console.error = error; process.stderr.write = write; }
    };
    const ctx = { engine, sourceId: id, config: { engine: engine.kind }, remote: false, dryRun: false, logger: { info() {}, warn() {}, error() {} } } as never;
    const live = async () => (await engine.executeRaw<{ slug: string; text: string }>("SELECT slug, title || ' ' || compiled_truth || ' ' || COALESCE(timeline, '') || ' ' || frontmatter::text AS text FROM pages WHERE source_id=$1 AND deleted_at IS NULL ORDER BY slug", [id]));
    /** Changes the item, syncs and answers the live pages. The run itself is clean either way. */
    const sync = (change: () => void, settled = () => settleConnectorWrites(engine, id), flags: { full?: boolean; resetCheckpoint?: boolean } = {}) => quietly(async () => {
      change();
      const result = await runGoogleSync(engine, id, parseGoogleSourceConfig(config, dir), { ...options, sourceId: id, ...flags } as never, withGoogleAccount(item.fetch as never, OWNER));
      expect(result.failedFiles ?? 0).toBe(0);
      expect(result.status).not.toBe('partial');
      if (managed) await settled();
      return live();
    });
    /** Runs the commands the last line about a purged item names. */
    const letIn = async (change = () => {}) => {
      const flag = managed ? '--reset-checkpoint' : '--full (an email thread comes back with its next message)';
      const line = lines.filter(text => text.includes('gbrain pages unpurge')).at(-1)!;
      const [, slug, named] = /: gbrain pages unpurge (\S+) --source \S+, then (.*?)$/m.exec(line)!;
      expect(named).toBe(`gbrain sync --source ${id} ${flag}`);
      expect((await unpurge(slug!)).next).toContain(named!);
      return sync(change, undefined, managed ? { resetCheckpoint: true } : { full: true });
    };
    const mutate = (operation: 'delete_page' | 'put_page' | 'restore_page', params: Record<string, unknown>) => quietly(async () => {
      await submitPageMutation(ctx, { operation, params } as never);
      if (managed) await settleConnectorWrites(engine, id);
    });
    const purge = async (slug: string) => mutate('delete_page', { slug, purge: true, expected_revision: (await engine.readPageSnapshot(slug, { sourceId: id, includeDeleted: true }))!.revision });
    /** Without managed writes a purge leaves the page's file, and only the owner takes it away (#8644). */
    const unpurge = (slug: string) => { if (!managed) rmSync(join(dir, `${slug}.md`), { force: true }); return quietly(() => unpurgePage(ctx, { slug, source_id: id })); };
    /** The owner changes a page's text. */
    const edit = async (slug: string, change: (text: string) => string) => {
      const { page, tags, revision } = (await engine.readPageSnapshot(slug, { sourceId: id }))!;
      await mutate('put_page', { slug, content: change(serializePageToMarkdown(page, tags)), expected_revision: revision });
    };
    /** Leaves the purges as a gbrain from before this change stored them. */
    const asBefore = () => engine.executeRaw("DELETE FROM page_purges WHERE source_id=$1 AND starts_with(content_hash, 'item:')", [id]);
    const files = () => readdirSync(dir, { recursive: true, encoding: 'utf8' }).filter(path => path.endsWith('.md') && !path.startsWith('.git')).map(path => readFileSync(join(dir, path), 'utf8')).join('\n');
    /** Four days after a page was deleted the nightly cleanup takes it; its kept copy is what's left. */
    const keep = (slug: string) => quietly(async () => {
      await age(engine, slug, 100, id);
      await runCycle(engine, { brainDir: dir, phases: ['purge'], sourceId: id });
      expect(await engine.executeRaw('SELECT 1 FROM pages WHERE source_id=$1 AND slug=$2', [id, slug])).toEqual([]);
      const [copy] = await engine.executeRaw<{ id: number }>('SELECT id FROM kept_pages WHERE source_id=$1 AND slug=$2', [id, slug]);
      return String(copy!.id);
    });
    /** Its owner brings it back from that. */
    const bringBack = (copy: string, to?: string) => quietly(async () => {
      const log = spyOn(console, 'log').mockImplementation(() => {});
      try { await runPages(engine, ['kept', 'restore', copy, ...(to ? ['--to', to] : []), '--json']); } finally { log.mockRestore(); }
      if (managed) await settleConnectorWrites(engine, id);
    });
    return { id, dir, lines, sync, live, purge, unpurge, letIn, mutate, asBefore, files, edit, keep, bringBack };
  }

  /** The rows of page_purges a lookup reads, those its filters drop and those of a repeated scan included. */
  async function purgeRowsRead(work: (counted: BrainEngine) => Promise<unknown>): Promise<{ read: number; asked: number }> {
    type Plan = Record<string, unknown> & { Plans?: Plan[] };
    const rows = (plan: Plan): number => (plan['Relation Name'] !== 'page_purges' ? 0
      : ['Actual Rows', 'Rows Removed by Filter', 'Rows Removed by Index Recheck'].reduce((sum, key) => sum + Number(plan[key] ?? 0), 0) * Number(plan['Actual Loops'])) + (plan.Plans ?? []).reduce((sum, part) => sum + rows(part), 0);
    let read = 0, asked = 0;
    await work({ kind: engine.kind, executeRaw: async (sql: string, params: unknown[]) => {
      asked++;
      const [plan] = await engine.executeRaw<{ 'QUERY PLAN': unknown }>(`EXPLAIN (ANALYZE, FORMAT JSON) ${sql}`, params);
      const said = plan!['QUERY PLAN'];
      read += rows(((typeof said === 'string' ? JSON.parse(said) : said) as Array<{ Plan: Plan }>)[0]!.Plan);
      return engine.executeRaw(sql, params);
    } } as never);
    return { read, asked };
  }

  test('what a contact costs does not grow with the purged ones', async () => {
    const PURGED = 300;
    const s = await start(items.contacts!(), false);
    const [living] = await s.sync(() => {});
    await engine.executeRaw(`INSERT INTO page_purges(source_id, slug, content_hash, request_id)
      SELECT $1, 'people/purged-' || i, CASE k WHEN 0 THEN 'item:' || encode(sha256(convert_to('{"purge":"' || md5(i::text)::uuid || '"}', 'UTF8')), 'hex')
        WHEN 1 THEN 'item:' || encode(sha256(convert_to('{"google_contact_id":"people/p' || i || '"}', 'UTF8')), 'hex') ELSE encode(sha256(convert_to(i || '-' || k, 'UTF8')), 'hex') END, md5(i::text)::uuid
      FROM generate_series(1, ${PURGED}) i, generate_series(0, 3) k`, [s.id]);
    await engine.executeRaw('ANALYZE page_purges');
    const [total] = await engine.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM page_purges');
    const lookup = async (id: string, slug: string) => {
      let found: unknown;
      const cost = await purgeRowsRead(async counted => { found = await purgedPageOfItem(counted, s.id, `---\ntype: person\ntitle: Example\ngoogle_contact_id: ${id}\n---\n\nText.\n`, slug); });
      return { found, ...cost };
    };
    // One that no purge names reads each purge once at most, and no pages.
    for (const [id, slug] of [[CONTACT, living!.slug], ['people/new', 'people/new-example']] as const) {
      const other = await lookup(id, slug);
      expect([other.found, other.asked]).toEqual([null, 1]);
      expect(other.read).toBeLessThanOrEqual(total!.n);
    }
    const purged = await lookup('people/p7', 'people/another-name');
    expect(purged.found).toEqual({ slug: 'people/purged-7', byName: false });
    expect(purged.read).toBeLessThan(5);
  }, 240_000);

  for (const [name, make] of Object.entries(items)) for (const managed of [true, false]) describe(`${name}, managed writes ${managed ? 'on' : 'off'}`, () => {
    test('its next text and its next name bring nothing back; unpurge does, and later changes arrive', async () => {
      const item = make();
      const s = await start(item, managed);
      const [first] = await s.sync(() => item.say('zebracorn one'));
      await s.purge(first!.slug);
      expect(await s.sync(() => item.say('zebracorn two'))).toEqual([]);
      expect(await s.sync(item.move)).toEqual([]);
      expect(await s.sync(() => item.say('zebracorn three'))).toEqual([]);
      expect(s.files()).not.toMatch(/zebracorn (two|three)/);
      expect(s.lines.join('\n')).toContain(`gbrain pages unpurge ${first!.slug} --source ${s.id}`);
      expect(readFileSync(await withEnv({ GBRAIN_HOME: home }, async () => purgeMirrorPath()), 'utf8')).toMatch(/item:[0-9a-f]{64}/);

      expect(await s.unpurge(first!.slug)).not.toMatchObject({ cleared: 0 });
      const [back, ...more] = await s.sync(() => item.say('zebracorn four'));
      expect(more).toEqual([]);
      expect(back!.text).toContain('zebracorn four');
      expect((await s.sync(() => item.say('zebracorn five')))[0]!.text).toContain('zebracorn five');
    }, 240_000);

    for (const before of [false, true]) test(`the commands the sync names bring it back without another change${before ? ', after a purge from before this change' : ''}`, async () => {
      const item = make();
      const s = await start(item, managed);
      const [first] = await s.sync(() => item.say('zebracorn one'));
      await s.purge(first!.slug);
      if (before) await s.asBefore();
      expect(await s.sync(() => item.say('zebracorn two'))).toEqual([]);
      const back = await s.letIn(name === 'gmail' && !managed ? () => item.say('zebracorn three') : undefined);
      expect(back.map(page => page.slug)).toEqual([first!.slug]);
      expect(back[0]!.text).toContain('zebracorn two');
    }, 240_000);

    test('a purge from before this change holds too', async () => {
      const item = make();
      const s = await start(item, managed);
      const [first] = await s.sync(() => item.say('zebracorn one'));
      await s.purge(first!.slug);
      await s.asBefore();
      expect(await s.sync(() => item.say('zebracorn two'))).toEqual([]);
      if (!managed) rmSync(join(s.dir, `${first!.slug}.md`), { force: true });
      await s.mutate('put_page', { slug: first!.slug, content: '---\ntitle: Mine\ntype: note\n---\n\nMy own words.\n' });
      await s.purge(first!.slug);
      expect(await s.sync(() => item.say('zebracorn two and a half'))).toEqual([]);
      if (name !== 'contacts') expect(await s.sync(item.move)).toEqual([]);
      expect(await s.unpurge(first!.slug)).not.toMatchObject({ cleared: 0 });
      expect((await s.sync(() => item.say('zebracorn three')))[0]!.text).toContain('zebracorn three');
    }, 240_000);

    test('purging the page it left at its old name keeps its page', async () => {
      const item = make();
      const s = await start(item, managed);
      const [first] = await s.sync(() => item.say('zebracorn one'));
      const [second] = await s.sync(item.move);
      expect(second!.slug).not.toBe(first!.slug);
      await s.purge(first!.slug);
      const after = await s.sync(() => item.say('zebracorn two'));
      expect(after.map(page => page.slug)).toEqual([second!.slug]);
      expect(after[0]!.text).toContain('zebracorn two');
      if (item.add) expect((await s.sync(item.add)).map(page => page.slug)).toEqual([first!.slug, second!.slug].sort());
    }, 240_000);

    test('a purge while a sync already runs holds too', async () => {
      const item = make();
      const s = await start(item, managed);
      const [first] = await s.sync(() => item.say('zebracorn one'));
      const listed = item.fetch;
      let purging: Promise<unknown> | undefined;
      item.fetch = async url => { await (purging ??= s.purge(first!.slug)); return listed(url); };
      // With managed writes the item's write was accepted before anybody could see the purge: its publication is refused, and its receipt keeps no text.
      expect(await s.sync(item.move, async () => {
        const refused = await engine.executeRaw<{ state: string; error_code: string; intent: unknown }>("SELECT state, error_code, intent FROM persistence_requests WHERE source_id=$1 AND state<>'committed'", [s.id]);
        expect(refused).toEqual([{ state: 'failed', error_code: 'purged_content', intent: null }]);
      })).toEqual([]);
      item.fetch = listed;
      expect(purging).toBeDefined();
      const writes = async () => (await engine.executeRaw<{ n: number }>("SELECT count(*)::int AS n FROM persistence_requests WHERE source_id=$1 AND intent->>'kind'='connector_v2_import'", [s.id]))[0]!.n;
      const before = await writes();
      expect(await s.sync(() => item.say('zebracorn two'), async () => expect(await writes()).toBe(before))).toEqual([]);
    }, 240_000);

    test('its pages of two names are purged one after the other, and unpurging the one the sync names brings it back', async () => {
      const item = make();
      const s = await start(item, managed);
      const [first] = await s.sync(() => item.say('zebracorn one'));
      const [second] = await s.sync(item.move);
      await s.purge(first!.slug);
      await s.purge(second!.slug);
      expect(await s.sync(() => item.say('zebracorn two'))).toEqual([]);
      expect(s.lines.join('\n')).toContain(`gbrain pages unpurge ${second!.slug} --source ${s.id}`);
      await s.unpurge(second!.slug);
      const after = await s.sync(() => item.say('zebracorn three'));
      expect(after.map(page => page.slug)).toEqual([second!.slug]);
      expect(after[0]!.text).toContain('zebracorn three');
    }, 240_000);

    test('a page its owner writes for it again gets its changes', async () => {
      const item = make();
      const s = await start(item, managed);
      const [first] = await s.sync(() => item.say('zebracorn one'));
      await s.purge(first!.slug);
      const [[key, value]] = Object.entries(item.id) as [[string, string]];
      if (!managed) rmSync(join(s.dir, `${first!.slug}.md`), { force: true });
      await s.mutate('put_page', { slug: first!.slug, content: `---\ntitle: ${name === 'contacts' ? 'Bob Example' : 'Again'}\ntype: ${name === 'contacts' ? 'person' : name === 'gmail' ? 'email' : 'meeting'}\n${key}: ${value}\n---\n\nWanted again.\n` });
      const mine = await s.live(), after = await s.sync(() => item.say('zebracorn two'));
      expect(after.map(page => page.slug)).toEqual([first!.slug]);
      if (name === 'contacts') {
        // Nothing in the name or the text of such a page says that it was made for the contact: it's its owner's, and the contact stays out until he lets it in.
        expect(after).toEqual(mine);
        expect((await s.sync(item.gone!)).filter(page => page.slug === first!.slug)).toEqual(mine);
        return;
      }
      expect(after[0]!.text).toContain('zebracorn two');

      const [second] = await s.sync(item.move);
      expect(second!.slug).not.toBe(first!.slug);
      await s.purge(second!.slug);
      expect(await s.sync(() => item.say('zebracorn three'))).toEqual([]);
      await s.unpurge(second!.slug);
      expect((await s.sync(() => item.say('zebracorn four')))[0]!.text).toContain('zebracorn four');
    }, 240_000);

    test('its page that comes back from its kept copy keeps what its owner wrote and gets the changes, beside an older page of somebody\'s own', async () => {
      const item = make();
      const s = await start(item, managed);
      const [[key, value]] = Object.entries(item.id) as [[string, string]];
      const own = { slug: 'people/bob-sample', content: '---\ntitle: Bob Sample\ntype: person\n---\n\nMy own words.\n' };
      await s.mutate('put_page', own);
      const first = (await s.sync(() => item.say('zebracorn one'))).find(page => page.slug !== own.slug)!;
      await s.edit(first.slug, text => `${text.trim()}\n\nAdded later.\n`);
      await s.edit(own.slug, text => text.replace('title: Bob Sample\n', `title: Bob Sample\n${key}: ${value}\n`));
      const mine = (await s.live()).filter(page => page.slug === own.slug);
      await s.mutate('delete_page', { slug: first.slug, expected_revision: (await engine.readPageSnapshot(first.slug, { sourceId: s.id }))!.revision });
      await s.bringBack(await s.keep(first.slug));
      for (const text of ['zebracorn two', 'zebracorn three']) {
        const after = await s.sync(() => item.say(text));
        expect(after.filter(page => page.slug === own.slug)).toEqual(mine);
        expect(after.filter(page => page.slug !== own.slug).map(page => [page.slug, page.text.includes(text), page.text.includes('Added later.')])).toEqual([[first.slug, true, true]]);
      }
    }, 240_000);

    test('its page that comes back from its kept copy under another name is its owner\'s, and the changes go to the one it has now', async () => {
      const item = make();
      const s = await start(item, managed);
      const [first] = await s.sync(() => item.say('zebracorn one'));
      await s.edit(first!.slug, text => `${text.trim()}\n\nAdded later.\n`);
      await s.mutate('delete_page', { slug: first!.slug, expected_revision: (await engine.readPageSnapshot(first!.slug, { sourceId: s.id }))!.revision });
      const to = `${first!.slug.split('/')[0]}/my-notes`;
      const copy = await s.keep(first!.slug);
      await s.sync(() => item.say('zebracorn two'));
      await s.bringBack(copy, to);
      const mine = (await s.live()).filter(page => page.slug === to);
      expect(mine.map(page => page.text.includes('Added later.'))).toEqual([true]);
      for (const [text, flags] of [['zebracorn three', {}], ['zebracorn three', { full: true }], ['zebracorn four', {}]] as const) {
        const after = await s.sync(() => item.say(text), undefined, flags);
        expect(after.filter(page => page.slug === to)).toEqual(mine);
        expect(after.filter(page => page.slug !== to).map(page => page.text.includes(text))).toEqual([true]);
      }
      if (item.gone) expect(await s.sync(item.gone)).toEqual(mine);
    }, 240_000);

    test('its page comes back from its kept copy at no name that is its item\'s, and under any other it stays, also when the item gets its first name again', async () => {
      const item = make();
      const s = await start(item, managed);
      const [first] = await s.sync(() => item.say('zebracorn one'));
      await s.edit(first!.slug, text => `${text.trim()}\n\nAdded later.\n`);
      await s.mutate('delete_page', { slug: first!.slug, expected_revision: (await engine.readPageSnapshot(first!.slug, { sourceId: s.id }))!.revision });
      const copy = await s.keep(first!.slug), folder = first!.slug.split('/')[0]!, to = `${folder}/my-notes`;
      const between = await s.sync(() => { item.move(); item.say('zebracorn two'); });
      await expect(s.bringBack(copy)).rejects.toThrow('is the page of the same item now');
      await expect(s.bringBack(copy, `${folder}/anything-${sha256Hex(Object.values(item.id)[0]!).slice(0, 8)}`)).rejects.toThrow('is a name that a sync gives');
      expect(await s.live()).toEqual(between);
      await s.bringBack(copy, to);
      const mine = (await s.live()).filter(page => page.slug === to);
      expect(mine.map(page => page.text.includes('Added later.'))).toEqual([true]);
      for (const [text, back, flags] of [['zebracorn three', true, {}], ['zebracorn three', false, { full: true }], ['zebracorn four', true, { full: true }]] as const) {
        const after = await s.sync(() => { item.move(back); item.say(text); }, undefined, flags);
        expect(after.filter(page => page.slug === to)).toEqual(mine);
        expect(after.filter(page => page.slug !== to).map(page => page.text.includes(text))).toEqual([true]);
      }
      if (item.gone) expect(await s.sync(item.gone)).toEqual(mine);
    }, 240_000);

    test('a restore of its page that stopped halfway goes no further once it has a page under a new name', async () => {
      const item = make();
      const s = await start(item, managed);
      const [first] = await s.sync(() => item.say('zebracorn one'));
      await s.edit(first!.slug, text => `${text.trim()}\n\nAdded later.\n`);
      await s.mutate('delete_page', { slug: first!.slug, expected_revision: (await engine.readPageSnapshot(first!.slug, { sourceId: s.id }))!.revision });
      const copy = await s.keep(first!.slug), file = join(s.dir, `${first!.slug}.md`);
      const block = async (on: boolean) => {
        if (!managed) await unmanagedWhile(engine, true, () => engine.executeRaw('UPDATE sources SET archived = $1 WHERE id = $2', [on, s.id]));
        else if (on) { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, 'Somebody else wrote this.\n'); } else rmSync(file);
      };
      await block(true);
      await expect(s.bringBack(copy)).rejects.toThrow();
      await block(false);
      // The refused restore is among the writes that this waits for, so they aren't all committed.
      const between = await s.sync(() => { item.move(); item.say('zebracorn two'); }, () => settleConnectorWrites(engine, s.id).catch(() => {}));
      expect(between.map(page => page.text.includes('zebracorn two'))).toEqual([true]);
      expect(between.map(page => page.slug)).not.toContain(first!.slug);
      await expect(s.bringBack(copy)).rejects.toThrow('is the page of the same item now');
      expect(await s.live()).toEqual(between);
    }, 240_000);

    for (const [where, mark] of [['in its text', ''], ['below its dated entries', '<!-- timeline -->\n\n']]) test(`its page that its owner deletes and restores while it gets another name keeps what was written on it, also ${where} since then`, async () => {
      const item = make();
      const s = await start(item, managed);
      const [first] = await s.sync(() => item.say('zebracorn one'));
      await s.edit(first!.slug, text => `${text.trim()}\n\nAdded later.\n`);
      const revision = async () => (await engine.readPageSnapshot(first!.slug, { sourceId: s.id, includeDeleted: true }))!.revision;
      await s.mutate('delete_page', { slug: first!.slug, expected_revision: await revision() });
      await s.sync(() => { item.move(); item.say('zebracorn two'); });
      await s.mutate('restore_page', { slug: first!.slug, expected_revision: await revision() });
      await s.edit(first!.slug, text => `${text.trim()}\n\n${mark}And since it is back.\n`);
      for (const flags of [{}, { full: true }]) {
        const after = await s.sync(() => item.say('zebracorn three'), undefined, flags);
        expect(['zebracorn three', 'Added later.', 'And since it is back.'].filter(text => !after.some(page => page.text.includes(text)))).toEqual([]);
      }
    }, 240_000);

    test("somebody's own page of the same kind that was there first stays as it is, and its words go on no page of the sync's", async () => {
      const item = make();
      const s = await start(item, managed);
      const [[key, value]] = Object.entries(item.id) as [[string, string]];
      const slug = { gmail: 'emails/my-own', calendar: 'calendar/my-own', contacts: 'people/my-own' }[name]!;
      await s.mutate('put_page', { slug, content: `---\ntitle: My own\ntype: ${name === 'contacts' ? 'person' : name === 'gmail' ? 'email' : 'meeting'}\n${key}: ${value}\n---\n\nMy own words.\n` });
      const mine = await s.live();
      for (const text of ['zebracorn one', 'zebracorn two']) {
        const after = await s.sync(() => item.say(text));
        expect(after.filter(page => page.slug === slug)).toEqual(mine);
        expect(after.filter(page => page.slug !== slug).map(page => [page.text.includes(text), page.text.includes('My own words.')])).toEqual([[true, false]]);
      }
    }, 240_000);

    test("somebody's own page of the same kind that names it stays as it is when it changes or gets another name", async () => {
      const item = make();
      const s = await start(item, managed);
      const [first] = await s.sync(() => item.say('zebracorn one'));
      const [[key, value]] = Object.entries(item.id) as [[string, string]];
      const slug = { gmail: 'emails/my-own', calendar: 'calendar/my-own', contacts: 'people/my-own' }[name]!;
      await s.mutate('put_page', { slug, content: `---\ntitle: My own\ntype: ${name === 'contacts' ? 'person' : name === 'gmail' ? 'email' : 'meeting'}\n${key}: ${value}\n---\n\nMy own words.\n` });
      const mine = (await s.live()).filter(page => page.slug === slug);
      for (const change of [() => {}, item.move]) {
        const after = await s.sync(() => { change(); item.say('zebracorn two'); });
        expect(after.filter(page => page.slug === slug)).toEqual(mine);
        expect(after.filter(page => page.slug !== slug).map(page => page.text.includes('zebracorn two'))).toEqual([true]);
      }
      expect(first!.slug).not.toBe(slug);
    }, 240_000);

    test("its first page beside somebody's private page about it is private too, and stays so", async () => {
      const item = make();
      const s = await start(item, managed);
      const [[key, value]] = Object.entries(item.id) as [[string, string]];
      await s.mutate('put_page', { slug: 'notes/mine', content: `---\ntitle: Mine\ntype: note\n${key}: ${value}\nvisibility: private\n---\n\nMy own words.\n` });
      const mine = await s.live();
      for (const text of ['zebracorn one', 'zebracorn two']) {
        const after = await s.sync(() => item.say(text));
        expect(after).toContainEqual(mine[0]!);
        expect(after.filter(page => page.slug !== 'notes/mine').map(page => [page.text.includes(text), page.text.includes('"visibility": "private"')])).toEqual([[true, true]]);
      }
    }, 240_000);

    test("somebody's own page about it neither counts as its page nor brings it back", async () => {
      const item = make();
      const s = await start(item, managed);
      const [first] = await s.sync(() => item.say('zebracorn one'));
      const [[key, value]] = Object.entries(item.id) as [[string, string]];
      await s.mutate('put_page', { slug: 'notes/mine', content: `---\ntitle: Mine\ntype: note\n${key}: ${value}\n---\n\nMy own words.\n` });
      await s.purge(first!.slug);
      expect((await s.sync(() => item.say('zebracorn two'))).map(page => page.slug)).toEqual(['notes/mine']);
      await s.purge('notes/mine');
      await s.unpurge(first!.slug);
      expect((await s.sync(() => item.say('zebracorn three')))[0]!.text).toContain('zebracorn three');
    }, 240_000);
  });

  for (const managed of [true, false]) describe(`contacts of one name, managed writes ${managed ? 'on' : 'off'}`, () => {
    test('another contact with the name of a purged one comes in', async () => {
      const item = items.contacts!();
      const s = await start(item, managed);
      const [first] = await s.sync(() => item.say('zebracorn one'));
      await s.purge(first!.slug);
      item.add!();
      const after = await s.sync(() => item.say('zebracorn two'));
      expect(after).toHaveLength(1);
      expect(after[0]!.text).toContain('people/c2');
      expect(after[0]!.text).not.toContain('zebracorn');
    }, 240_000);

    test('after a purge from before this change the sync says that it cannot tell them apart, and how the other one gets in', async () => {
      const item = items.contacts!();
      const s = await start(item, managed);
      const [first] = await s.sync(() => item.say('zebracorn one'));
      await s.purge(first!.slug);
      await s.asBefore();
      if (!managed) rmSync(join(s.dir, `${first!.slug}.md`));
      item.add!();
      expect(await s.sync(() => item.say('zebracorn two'))).toEqual([]);
      expect(s.lines.join('\n')).toContain('a page of this name was purged by an earlier version, which did not record whose it was');
      expect(s.lines.join('\n')).toContain('If the purged one is still there, it comes back too: purge its page again');
      const both = await s.letIn();
      expect(both).toHaveLength(2);
      await s.purge(both.find(page => page.text.includes('zebracorn'))!.slug);
      const after = await s.sync(() => item.say('zebracorn three'));
      expect(after).toHaveLength(1);
      expect(after[0]!.text).toContain('people/c2');
    }, 240_000);

    for (const [how, before] of [['changed', false], ['changed', true], ['read again', false], ['read again', true], ['renamed', false]] as const) test(`a purged contact stays gone, and other notes stay as they are, when it is ${how}${before ? ', after a purge from before this change' : ''}`, async () => {
      const item = items.contacts!();
      const s = await start(item, managed);
      const [first] = await s.sync(() => item.say('zebracorn one'));
      await s.edit(first!.slug, text => text.replace(/^---\n/, '---\nvisibility: private\n'));
      await s.mutate('put_page', { slug: 'people/bob-sample', content: `---\ntitle: Bob Sample\ntype: person\ngoogle_contact_id: ${CONTACT}\n---\n\nMy own words.\n` });
      await s.purge(first!.slug);
      if (before) await engine.executeRaw('DELETE FROM page_purges WHERE source_id=$1 AND content_hash=$2', [s.id, `item:${sha256Hex(JSON.stringify({ google_contact_id: CONTACT }))}`]);
      const mine = await s.live();
      expect(mine.map(page => page.slug)).toEqual(['people/bob-sample']);
      const changes = { changed: () => item.say('zebracorn two'), 'read again': () => {}, renamed: item.move };
      expect(await s.sync(changes[how], undefined, how === 'read again' ? { full: true } : {})).toEqual(mine);
      expect(s.files()).not.toContain('zebracorn two');
    }, 240_000);

    test("a contact's changes stay on its own page", async () => {
      const item = items.contacts!();
      const s = await start(item, managed);
      await s.mutate('put_page', { slug: 'people/bob-sample', content: '---\ntitle: Bob Sample\ntype: person\n---\n\nMy own words.\n' });
      const contact = (await s.sync(() => item.say('zebracorn one'))).find(page => page.slug !== 'people/bob-sample')!;
      await s.edit(contact.slug, text => text.replace(/^---\n/, '---\nvisibility: private\n'));
      await s.edit('people/bob-sample', text => text.replace(/^---\n/, `---\ngoogle_contact_id: ${CONTACT}\n`));
      const after = await s.sync(() => item.say('zebracorn two'));
      expect(after.map(page => [page.slug, page.text.includes('zebracorn two')])).toEqual([['people/bob-sample', false], [contact.slug, true]].sort());
    }, 240_000);

    for (const header of ['title: Bob Sample\ntype: person', 'title: Bob\ntype: note']) for (const purged of [false, true]) test(`a ${purged ? 'purged ' : ''}contact that gets the name of somebody's own page leaves that page as it is (${header.split('\n').join(', ')})`, async () => {
      const item = items.contacts!();
      const s = await start(item, managed);
      const [first] = await s.sync(() => item.say('zebracorn one'));
      await s.edit(first!.slug, text => text.replace(/^---\n/, '---\nvisibility: private\n'));
      await s.mutate('put_page', { slug: 'people/bob-sample', content: `---\n${header}\ngoogle_contact_id: ${CONTACT}\n---\n\nMy own words.\n` });
      const mine = (await s.live()).find(page => page.slug === 'people/bob-sample')!;
      if (purged) await s.purge(first!.slug);
      for (const text of ['zebracorn two', 'zebracorn three']) {
        const after = await s.sync(() => { item.move(); item.say(text); });
        expect(after.filter(page => page.slug === mine.slug)).toEqual([mine]);
        const others = after.filter(page => page.slug !== mine.slug);
        expect(others.map(page => [page.text.includes(text), page.text.includes('"visibility": "private"')])).toEqual(purged ? [] : [[true, true]]);
      }
    }, 240_000);

    for (const [had, isNoted] of [['no page', false], ['a purged page', true]] as const) test(`somebody's own page stays when a contact that has ${had} goes at Google`, async () => {
      const item = items.contacts!();
      const s = await start(item, managed);
      const [first] = await s.sync(() => item.say('zebracorn one'));
      await s.mutate('put_page', { slug: 'people/bob-sample', content: `---\ntitle: Bob Sample\ntype: person\ngoogle_contact_id: ${CONTACT}\n---\n\nMy own words.\n` });
      await s.purge(first!.slug);
      if (!isNoted) await engine.executeRaw('DELETE FROM page_purges WHERE source_id=$1', [s.id]);
      const mine = await s.live();
      expect(mine.map(page => page.slug)).toEqual(['people/bob-sample']);
      expect(await s.sync(item.gone!)).toEqual(mine);
    }, 240_000);

    for (const older of [false, true]) test(`somebody's own page from before gbrain noted who writes one, ${older ? 'older' : 'newer'} than the contact's, stays when the contact goes at Google`, async () => {
      const item = items.contacts!();
      const s = await start(item, managed);
      const own = { slug: 'people/bob-sample', content: '---\ntitle: Bob Sample\ntype: person\n---\n\nMy own words.\n' };
      if (older) await s.mutate('put_page', own);
      const first = (await s.sync(() => item.say('zebracorn one'))).find(page => page.slug !== own.slug)!;
      const withId = (text: string) => text.replace('title: Bob Sample\n', `title: Bob Sample\ngoogle_contact_id: ${CONTACT}\n`);
      if (older) await s.edit(own.slug, withId); else await s.mutate('put_page', { ...own, content: withId(own.content) });
      await s.edit(first.slug, text => `${text.trim()}\n\nAdded later.\n`);
      await engine.executeRaw('UPDATE pages SET write_origin=NULL WHERE source_id=$1 AND slug=$2', [s.id, own.slug]);
      await engine.executeRaw('UPDATE page_versions SET write_origin=NULL WHERE page_id IN (SELECT id FROM pages WHERE source_id=$1)', [s.id]);
      const mine = (await s.live()).find(page => page.slug === own.slug)!;
      expect(mine.text).toContain(CONTACT);
      expect(await s.sync(item.gone!)).toContainEqual(mine);
      if (managed) expect(s.files()).toContain('My own words.');
    }, 240_000);

    /** Somebody's own page and the contact's, as a brain from before gbrain noted who writes one has them. `imported`: yours came from a file, and migration 343 named Google as its author. */
    for (const imported of [false, true]) for (const edited of [true, false]) for (const older of [true, false]) {
      const name = `somebody's ${older ? 'older' : 'newer'} page from before gbrain noted who writes one (${imported ? 'imported' : 'saved'}), beside a contact's that its owner has ${edited ? '' : 'not '}written on,`;
      const both = async () => {
        const item = items.contacts!();
        const s = await start(item, managed);
        const own = { slug: 'people/bob-sample', content: '---\ntitle: Bob Sample\ntype: person\n---\n\nMy own words.\n' };
        if (older) await s.mutate('put_page', own);
        const theirs = (await s.sync(() => item.say('zebracorn one'))).find(page => page.slug !== own.slug)!.slug;
        const withId = (text: string) => text.replace('title: Bob Sample\n', `title: Bob Sample\ngoogle_contact_id: ${CONTACT}\n`);
        if (older) await s.edit(own.slug, withId); else await s.mutate('put_page', { ...own, content: withId(own.content) });
        if (edited) await s.edit(theirs, text => `${text.trim()}\n\nAdded later.\n`);
        await engine.executeRaw('UPDATE page_versions SET write_origin=NULL WHERE page_id IN (SELECT id FROM pages WHERE source_id=$1)', [s.id]);
        await engine.executeRaw(`UPDATE pages SET write_origin=NULL${imported ? `, source_path=slug || '.md', ingested_via=NULL, content_author='connector:google', content_author_hash=content_hash` : ''} WHERE source_id=$1 AND slug=$2`, [s.id, own.slug]);
        await engine.executeRaw(`UPDATE pages SET write_origin=NULL, content_author=${edited ? 'NULL' : "'connector:google'"}, content_author_hash=${edited ? 'NULL' : 'content_hash'} WHERE source_id=$1 AND slug=$2`, [s.id, theirs]);
        return { item, s, theirs, mine: (await s.live()).find(page => page.slug === own.slug)! };
      };
      for (const [how, text, flags] of [['changes', 'zebracorn two', {}], ['is listed again', 'zebracorn one', { full: true }]] as const) test(`${name} stays as it is when the contact ${how}`, async () => {
        const { item, s, theirs, mine } = await both();
        for (const change of [() => item.say(text), () => item.say(text), () => { item.move(); item.say(text); }]) {
          const after = await s.sync(change, undefined, flags);
          expect(after.filter(page => page.slug === mine.slug)).toEqual([mine]);
          const others = after.filter(page => page.slug !== mine.slug);
          expect(others).toHaveLength(1);
          expect([others[0]!.text.includes(text), others[0]!.text.includes('Added later.')]).toEqual([true, edited]);
        }
        expect(theirs).toBe('people/bob-example');
        if (managed) expect(s.files()).toContain('My own words.');
      }, 240_000);
      test(`${name} stays when Google lists the contact's deletion, and lists it again`, async () => {
        const { item, s, mine } = await both();
        for (let i = 0; i < 3; i++) expect(await s.sync(item.gone!)).toEqual([mine]);
        if (managed) expect(s.files()).toContain('My own words.');
      }, 240_000);
    }

    test("a deletion at Google that is listed again takes no page that somebody wrote after the first", async () => {
      const item = items.contacts!();
      const s = await start(item, managed);
      await s.sync(() => item.say('zebracorn one'));
      expect(await s.sync(item.gone!)).toEqual([]);
      await s.mutate('put_page', { slug: 'people/bob-sample', content: `---\ntitle: Bob Sample\ntype: person\ngoogle_contact_id: ${CONTACT}\n---\n\nMy own words.\n` });
      const mine = await s.live();
      for (let i = 0; i < 2; i++) expect(await s.sync(item.gone!)).toEqual(mine);
    }, 240_000);

    test("a page that has the contact's id in its text and not in its header is somebody's own", async () => {
      const item = items.contacts!();
      const s = await start(item, managed);
      await s.mutate('put_page', { slug: 'people/bob-example', content: `---\ntitle: Bob Example\ntype: note\n---\n\nMy own words, and what a header can have:\n\ngoogle_contact_id: ${CONTACT}\n` });
      const mine = await s.live();
      for (const change of [() => item.say('zebracorn one'), () => item.say('zebracorn two')]) expect((await s.sync(change)).filter(page => page.slug === 'people/bob-example')).toEqual(mine);
      for (let i = 0; i < 2; i++) expect(await s.sync(() => item.gone!('Bob Example'))).toEqual(mine);
    }, 240_000);

    for (const kind of ['contacts', 'calendar'] as const) for (const channel of ['import', 'managed_file_import', 'managed_sync_import']) test(`somebody's own page with the id of ${kind === 'contacts' ? 'a contact' : 'an event'} and a header and a line like its page's, brought in by ${channel}, stays`, async () => {
      const item = items[kind]!();
      const s = await start(item, managed);
      const [[key, value]] = Object.entries(item.id) as [[string, string]];
      const slug = kind === 'contacts' ? 'people/bob-example' : 'calendar/my-plan';
      await s.mutate('put_page', { slug, content: `---\ntitle: My own\ntype: ${kind === 'contacts' ? 'person' : 'meeting'}\n${key}: ${value}\naliases: [Bob]\nemails: [bob@example.invalid]\naccount: ${OWNER}\nstart: "2026-05-01"\nend: "2026-05-01"\nall_day: false\norganizer: ${OWNER}\nattendees: [Bob]\n---\n\n# My own\n\nMy own words.\n\nContact: bob@example.invalid. [Source: Google Contacts]\n\n2026-05-01 10:00 \u2192 11:00\n` });
      await engine.executeRaw(`UPDATE pages SET write_origin='{"channel":"${channel}"}', content_author=NULL, content_author_hash=NULL WHERE source_id=$1`, [s.id]);
      const mine = await s.live();
      for (const [text, flags] of [['zebracorn one', {}], ['zebracorn two', { full: true }]] as const) {
        const after = await s.sync(() => item.say(text), undefined, flags);
        expect(after.filter(page => page.slug === slug)).toEqual(mine);
        expect(after.filter(page => page.slug !== slug).map(page => page.text.includes(text))).toEqual([true]);
      }
      if (item.gone) expect(await s.sync(item.gone)).toEqual(mine);
    }, 240_000);

    test('a page whose first versions are gone may be anybody\'s, so the contact gets another one', async () => {
      const item = items.contacts!();
      const s = await start(item, managed);
      const [first] = await s.sync(() => item.say('zebracorn one'));
      await engine.executeRaw('UPDATE pages SET version_history_gap_at=now() WHERE source_id=$1', [s.id]);
      const slugs = (await s.sync(() => item.say('zebracorn two'))).map(page => page.slug);
      expect(slugs).toHaveLength(2);
      const after = await s.sync(() => item.say('zebracorn three'));
      expect(after.map(page => [page.slug, page.text.includes('zebracorn three')])).toEqual(slugs.map(slug => [slug, slug !== first!.slug]));
      expect(after).toContainEqual(first!);
      expect(await s.sync(item.gone!)).toEqual([first!]);
    }, 240_000);

    test('a contact whose only page is one that somebody wrote gets a page of its own, which goes with it', async () => {
      const item = items.contacts!();
      const s = await start(item, managed);
      await s.mutate('put_page', { slug: 'people/bob-example', content: `---\ntitle: Bob Example\ntype: person\ngoogle_contact_id: ${CONTACT}\n---\n\nMy own words.\n` });
      const mine = await s.live();
      const after = await s.sync(() => item.say('zebracorn one'));
      expect(after.map(page => [page.slug.startsWith('people/bob-example'), page.text.includes('zebracorn one')])).toEqual([[true, false], [true, true]]);
      expect(after).toContainEqual(mine[0]!);
      expect((await s.sync(() => item.say('zebracorn two'))).map(page => page.slug)).toEqual(after.map(page => page.slug));
      expect(await s.sync(item.gone!)).toEqual(mine);
    }, 240_000);

    for (const [how, change] of [['from before gbrain noted who writes one', 'write_origin=NULL, content_author=NULL, content_author_hash=NULL'], ['imported again from its file', `write_origin='{"channel":"import"}'`], ['brought in with gbrain import on a brain with managed writes', `write_origin='{"channel":"managed_file_import"}'`]] as const) for (const edited of [false, true]) test(`the contact's own page ${how}${edited ? ', which its owner has written on,' : ''} goes on getting changes in its place, and goes with the contact`, async () => {
      const item = items.contacts!();
      const s = await start(item, managed);
      const [first] = await s.sync(() => item.say('zebracorn one'));
      if (edited) await s.edit(first!.slug, text => `${text.trim()}\n\nAdded later.\n`);
      await engine.executeRaw('UPDATE page_versions SET write_origin=NULL WHERE page_id IN (SELECT id FROM pages WHERE source_id=$1)', [s.id]);
      await engine.executeRaw(`UPDATE pages SET ${change} WHERE source_id=$1`, [s.id]);
      const after = await s.sync(() => item.say('zebracorn two'));
      expect(after.map(page => [page.slug, page.text.includes('zebracorn two'), page.text.includes('Added later.')])).toEqual([[first!.slug, true, edited]]);
      expect(await s.sync(item.gone!)).toEqual([]);
    }, 240_000);

    for (const slug of ['projects/alpha/bob-example', 'people/my-bob']) for (const purged of [true, false]) test(`a copy of the contact's page at ${slug}, brought in with gbrain import, stays as it is ${purged ? 'once that page was purged' : 'beside it'}`, async () => {
      const item = items.contacts!();
      const s = await start(item, managed);
      const [first] = await s.sync(() => item.say('zebracorn one'));
      const { page, tags } = (await engine.readPageSnapshot(first!.slug, { sourceId: s.id }))!;
      await s.mutate('put_page', { slug, content: `${serializePageToMarkdown(page, tags).trim()}\n\nMy own words.\n` });
      await engine.executeRaw(`UPDATE pages SET write_origin='{"channel":"import"}', content_author=NULL, content_author_hash=NULL WHERE source_id=$1 AND slug=$2`, [s.id, slug]);
      const mine = (await s.live()).filter(other => other.slug === slug);
      expect(mine).toHaveLength(1);
      if (purged) await s.purge(first!.slug);
      const after = await s.sync(() => item.say('zebracorn two'));
      expect(after.filter(other => other.slug === slug)).toEqual(mine);
      expect(after.some(other => other.text.includes('zebracorn two'))).toBe(!purged);
      expect(await s.sync(item.gone!)).toEqual(mine);
      if (managed) expect(s.files()).toContain('My own words.');
    }, 240_000);

    for (const [what, slug, change] of [["at the contact's name", 'people/bob-example', (text: string) => text], ['that is at the name its title gives it', 'people/my-bob', (text: string) => text.replace('title: Bob Example', 'title: My Bob')]] as const) for (const writtenOn of [false, true]) test(`a copy of the contact's page ${what}, brought in with gbrain import${writtenOn ? ' and written on by an earlier version after the purge' : ''}, stays as it is once that page was purged`, async () => {
      const item = items.contacts!();
      const s = await start(item, managed);
      if (slug === 'people/bob-example') await s.mutate('put_page', { slug, content: `---\ntitle: Something\ntype: note\ngoogle_contact_id: ${CONTACT}\n---\n\nAn older note.\n` });
      const first = (await s.sync(() => item.say('zebracorn one'))).find(page => page.slug !== slug)!;
      const { page, tags } = (await engine.readPageSnapshot(first.slug, { sourceId: s.id }))!;
      const expected_revision = (await engine.readPageSnapshot(slug, { sourceId: s.id }))?.revision;
      await s.mutate('put_page', { slug, content: change(`${serializePageToMarkdown(page, tags).trim()}\n\nMy own words.\n`), ...(expected_revision ? { expected_revision } : {}) });
      await engine.executeRaw(`UPDATE pages SET write_origin='{"channel":"import"}', content_author=NULL, content_author_hash=NULL WHERE source_id=$1 AND slug=$2`, [s.id, slug]);
      await engine.executeRaw('DELETE FROM page_versions WHERE page_id=(SELECT id FROM pages WHERE source_id=$1 AND slug=$2)', [s.id, slug]);
      await s.purge(first.slug);
      if (writtenOn) {
        await engine.executeRaw(`INSERT INTO page_versions(page_id, compiled_truth, frontmatter, write_origin) SELECT id, compiled_truth, frontmatter, write_origin FROM pages WHERE source_id=$1 AND slug=$2`, [s.id, slug]);
        await engine.executeRaw(`UPDATE pages SET write_origin='{"channel":"connector:google"}' WHERE source_id=$1 AND slug=$2`, [s.id, slug]);
      }
      const mine = (await s.live()).filter(other => other.slug === slug);
      expect(mine).toHaveLength(1);
      expect(await s.sync(() => item.say('zebracorn two'))).toEqual(mine);
      expect(await s.sync(item.gone!)).toEqual(mine);
      if (managed) expect(s.files()).toContain('My own words.');
    }, 240_000);

    for (const whose of ['whose first versions are gone', 'that somebody else wrote first'] as const) test(`a contact's new page beside its older one ${whose} is private when somebody's page about it is`, async () => {
      const item = items.contacts!();
      const s = await start(item, managed);
      if (whose === 'whose first versions are gone') {
        await s.sync(() => item.say('zebracorn one'));
        await engine.executeRaw('UPDATE pages SET version_history_gap_at=now() WHERE source_id=$1', [s.id]);
      } else {
        await s.mutate('put_page', { slug: 'people/bob-example', content: `---\ntitle: Bob Example\ntype: person\ngoogle_contact_id: ${CONTACT}\n---\n\nMy own words.\n` });
        await engine.executeRaw(`UPDATE pages SET write_origin='{"channel":"connector:google"}' WHERE source_id=$1`, [s.id]);
      }
      await s.mutate('put_page', { slug: 'notes/bob', content: `---\ntitle: My Bob\ntype: note\nvisibility: private\ngoogle_contact_id: ${CONTACT}\n---\n\nMy own words.\n` });
      const told = (await s.sync(() => item.say('zebracorn two'))).filter(page => page.text.includes('zebracorn two'));
      expect(told).toHaveLength(1);
      expect((await engine.readPageSnapshot(told[0]!.slug, { sourceId: s.id }))!.page.frontmatter.visibility).toBe('private');
    }, 240_000);

    test("somebody's own page with the name of the contact stays when that goes at Google", async () => {
      const item = items.contacts!();
      const s = await start(item, managed);
      await s.mutate('put_page', { slug: 'people/bob-example', content: `---\ntitle: About Bob\ntype: note\ngoogle_contact_id: ${CONTACT}\n---\n\nMy own words.\n` });
      const mine = await s.live();
      expect(await s.sync(() => item.gone!('Bob Example'))).toEqual(mine);
      expect(mine).toHaveLength(1);
    }, 240_000);

    test('a page its owner has written on goes on getting changes after an earlier one of the contact is purged', async () => {
      const item = items.contacts!();
      const s = await start(item, managed);
      const [first] = await s.sync(() => item.say('zebracorn one'));
      const [second] = await s.sync(item.move);
      await s.edit(second!.slug, text => `${text.trim()}\n\nMy own words.\n`);
      await s.purge(first!.slug);
      const after = await s.sync(() => item.say('zebracorn two'));
      expect(after.map(page => page.slug)).toEqual([second!.slug]);
      for (const has of ['zebracorn two', 'My own words.']) expect(after[0]!.text).toContain(has);
    }, 240_000);

    for (const [whose, gap] of [['its older page whose first versions are gone', true], ["somebody's own page that Google once wrote on", false]] as const) test(`a purged contact stays gone beside ${whose}`, async () => {
      const item = items.contacts!();
      const s = await start(item, managed);
      let older: string;
      if (gap) {
        older = (await s.sync(() => item.say('zebracorn one')))[0]!.slug;
        await engine.executeRaw('UPDATE pages SET version_history_gap_at=now() WHERE source_id=$1', [s.id]);
      } else {
        older = 'people/bob-example';
        await s.mutate('put_page', { slug: older, content: `---\ntitle: Bob Example\ntype: person\ngoogle_contact_id: ${CONTACT}\n---\n\nMy own words.\n` });
        await s.edit(older, text => `${text.trim()}\n\nzebracorn one\n`);
        await engine.executeRaw(`UPDATE pages SET write_origin='{"channel":"connector:google"}' WHERE source_id=$1`, [s.id]);
      }
      const two = await s.sync(() => item.say('zebracorn two'));
      expect(two.map(page => page.text.includes('zebracorn two'))).toEqual(two.map(page => page.slug !== older));
      expect(two).toHaveLength(2);
      await s.purge(two.find(page => page.slug !== older)!.slug);
      expect((await s.sync(() => item.say('zebracorn three'))).map(page => [page.slug, page.text.includes('zebracorn three')])).toEqual([[older, false]]);
    }, 240_000);

    test("purging somebody's own page about a person keeps no contact out", async () => {
      const item = items.contacts!();
      const s = await start(item, managed);
      await s.mutate('put_page', { slug: 'people/bob-example', content: '---\ntitle: Bob Example\ntype: person\n---\n\nMy own words.\n' });
      await s.purge('people/bob-example');
      expect(existsSync(join(s.dir, 'people/bob-example.md'))).toBe(false);
      const after = await s.sync(() => item.say('zebracorn one'));
      expect(after.map(page => page.slug)).toEqual(['people/bob-example']);
      expect(after[0]!.text).toContain('zebracorn one');
    }, 240_000);
  });
});
