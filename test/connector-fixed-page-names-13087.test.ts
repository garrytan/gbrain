/**
 * #13087: a Google Calendar event, a Google contact or an Apple contact keeps the page it has when it is renamed,
 * rescheduled or filed under another contacts directory, so what was added to that page on the brain stays with it.
 * A name another item still holds (a deleted page, or facts left by one) is not taken over, and a page an item left
 * behind when it came back elsewhere is named at every sync until it is purged.
 *
 * Synthetic fixtures, no network. Managed and unmanaged brains, PGLite always and PostgreSQL when DATABASE_URL is set
 * (test/postgres-unit-arms.txt).
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import type { SyncOpts } from '../src/commands/sync.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { proposeRevision } from '../src/core/access/policy.ts';
import { runAppleContactsSync } from '../src/core/apple-contacts/apple-contacts-source.ts';
import { parseAppleContactsSourceConfig } from '../src/core/apple-contacts/source-config.ts';
import * as fenceCarry from '../src/core/connectors/fence-carry.ts';
import { connectorFactsSession } from '../src/core/facts/retire.ts';
import { parseGoogleSourceConfig, runGoogleSync } from '../src/core/google/google-source.ts';
import { calendarRelPath } from '../src/core/google/google-render.ts';
import type { CalendarEventData } from '../src/core/google/types.ts';
import * as fileGuard from '../src/core/facts/file-body-guard.ts';
import { importFile } from '../src/core/import-file.ts';
import * as projections from '../src/core/persistence/canonical-projections.ts';
import { compactReceipt } from '../src/core/persistence/journal.ts';
import { withCoordinatedWrite, withTrustPromotion } from '../src/core/persistence/context.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { consentedPurgeDeletedPages } from '../src/core/persistence/purge-deleted.ts';
import { slugifyPath } from '../src/core/sync.ts';
import { pruneTimelineOrphans } from '../src/core/timeline-extract.ts';
import { extractTimelineFromDB } from '../src/commands/extract-timeline-db.ts';
import { _resetWriteThroughCacheForTest } from '../src/core/write-through.ts';
import { ContactsStub, STUB_TOKEN } from './helpers/apple-contacts-stub.ts';
import { contact, createConnectorFixture, json, options, settleConnectorWrites, withGoogleAccount } from './helpers/connector-fixture.ts';
import { managedBrain } from './helpers/managed-brain.ts';
import { initStrictCheckout, strictSource } from './helpers/strict-door-census.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';
import { TEST_WRITE_ATTRIBUTION } from './helpers/write-attribution.ts';

const ACCOUNT = 'owner@example.invalid';
const GOOGLE = { kind: 'google', g_account: ACCOUNT, g_access: 'env', g_token_env: 'CONNECTOR_TEST_TOKEN' };
const TIMEOUT = 300_000;
type Kind = 'calendar' | 'google' | 'apple';
type ContactKind = Exclude<Kind, 'calendar'>;
const KINDS: Kind[] = ['calendar', 'google', 'apple'];
const CONTACT_KINDS: ContactKind[] = ['google', 'apple'];
const ID_KEY: Record<Kind, string> = { calendar: 'event_id', google: 'google_contact_id', apple: 'apple_contact_id' };
/** Enough other contacts that deleting one is under Apple's delete floor. */
const KEPT: Item[] = Array.from({ length: 12 }, (_, i) => ({ id: `keep${i}`, name: `Keep${i} Person` }));

interface Item { id: string; name: string; day?: number; /** Text the page's body shows: the event's description, the person's organization. */ note?: string; private?: boolean; /** The person's job title. */ role?: string }
interface OpResult { isError: boolean; body: Record<string, any> }

const dayIso = (day = 1) => `${new Date(Date.now() + day * 86_400_000).toISOString().slice(0, 10)}T15:00:00.000Z`;

async function callOp(engine: BrainEngine, sourceId: string, name: string, params: Record<string, unknown>, remote = false): Promise<OpResult> {
  const res = await dispatchToolCall(engine, name, params, { remote, sourceId });
  const text = res.content[0]?.text ?? '{}';
  try { return { isError: res.isError === true, body: JSON.parse(text) }; } catch { return { isError: res.isError === true, body: { raw: text } }; }
}

/** One connector source over a list of items, on a managed or an unmanaged brain. */
async function openBrain(engine: BrainEngine, sourceId: string, dir: string, kind: Kind, managed: boolean, stub: ContactsStub | null, config: Record<string, unknown>) {
  let listed: Item[] = [];
  const gone = new Map<string, Item>();
  const event = (item: Item, status = 'confirmed') => ({
    id: item.id, status, summary: item.name, description: item.note ?? 'Agenda', ...(item.private ? { visibility: 'private' } : {}),
    start: { dateTime: dayIso(item.day) }, end: { dateTime: dayIso(item.day).replace('T15', 'T16') },
    organizer: { email: ACCOUNT }, attendees: [{ email: ACCOUNT, self: true, responseStatus: 'accepted' }],
  });
  const person = (item: Item) => ({ ...contact(item.id, item.name), ...(item.note ? { organizations: [{ name: item.note, ...(item.role ? { title: item.role } : {}) }] } : {}) });
  const fetch = withGoogleAccount(async (url: string) => {
    const path = new URL(url).pathname;
    if (path.endsWith('/events')) return json({ items: [...listed.map((i) => event(i)), ...[...gone.values()].map((i) => event(i, 'cancelled'))], nextSyncToken: 'token' });
    if (path.endsWith('/people/me/connections')) return json({ connections: [...listed.map(person), ...[...gone.keys()].map((id) => ({ resourceName: `people/${id}`, metadata: { deleted: true } }))], nextSyncToken: 'token' });
    if (path.endsWith('/contactGroups')) return json({ contactGroups: [] });
    throw new Error(`Unexpected fixture route: ${url}`);
  }, ACCOUNT);
  const settle = async () => {
    if (!managed) return;
    await settleConnectorWrites(engine, sourceId);
    await disposePersistenceConsumer(engine);
  };

  /** Fixture rows no operation writes; a managed brain refuses them while it is on. */
  const seed = async (sql: string, params: unknown[]) => {
    await engine.executeRaw('UPDATE persistence_brain SET enabled = false WHERE singleton = 1');
    try { await engine.executeRaw(sql, params); } finally { await engine.executeRaw(`UPDATE persistence_brain SET enabled = ${managed} WHERE singleton = 1`); }
  };

  const b = {
    engine, sourceId, dir, kind, managed, settle, seed,
    /** The brain's items become exactly `items`; one that is missing now was deleted upstream. */
    async sync(items: Item[], patch: Record<string, unknown> = {}) {
      for (const item of listed) if (!items.some((i) => i.id === item.id)) { gone.set(item.id, item); stub?.remove(item.id); }
      for (const item of items) {
        gone.delete(item.id);
        const [given, ...family] = item.name.split(' ');
        if (JSON.stringify(listed.find((i) => i.id === item.id)) !== JSON.stringify(item)) {
          stub?.upsert(item.id, { given_name: given!, family_name: family.join(' '), emails: [{ label: null, value: `${item.id}@example.invalid` }], ...(item.note ? { organization: item.note, ...(item.role ? { job_title: item.role } : {}) } : {}) } as never);
        }
      }
      listed = items;
      if (Object.keys(patch).length) await seed('UPDATE sources SET config = $2::text::jsonb WHERE id = $1', [sourceId, JSON.stringify({ ...config, ...patch })]);
      const lines: string[] = [];
      const stderr = spyOn(process.stderr, 'write').mockImplementation(((chunk: unknown) => { lines.push(String(chunk)); return true; }) as never);
      let result;
      try {
        result = kind === 'apple'
          ? await runAppleContactsSync(engine, sourceId, parseAppleContactsSourceConfig({ ...config, ...patch }), options as SyncOpts, { log: (line) => { lines.push(line); } })
          : await runGoogleSync(engine, sourceId, parseGoogleSourceConfig({ ...config, ...patch }, dir), { ...options, sourceId }, fetch);
        await settle();
      } finally { stderr.mockRestore(); }
      gone.clear();
      return { failed: result.failedFiles ?? 0, status: result.status, modified: result.modified, log: lines.join('\n') };
    },
    /** The next sync reports `item` deleted, with these details, beside the items there are. */
    cancel(item: Item) { gone.set(item.id, item); return b.sync(listed); },
    op: (name: string, params: Record<string, unknown>, remote = false) => callOp(engine, sourceId, name, params, remote),
    async must(name: string, params: Record<string, unknown>, remote = false) {
      const result = await callOp(engine, sourceId, name, params, remote);
      if (result.isError) throw new Error(`${name} ${JSON.stringify(params)}: ${JSON.stringify(result.body)}`);
      await settle();
      return result.body;
    },
    /** The slug an item gets when nothing else holds the name. */
    slug(item: Item): string {
      if (kind === 'calendar') return slugifyPath(calendarRelPath({ id: item.id, startIso: dayIso(item.day), summary: item.name } as CalendarEventData));
      const name = item.name.toLowerCase().replace(/[^a-z0-9]+/g, '-');
      return kind === 'google' ? `people/${name}` : `contacts/apple/${name}`;
    },
    itemId: (id: string) => (kind === 'google' ? `people/${id}` : id),
    async slugsOf(id: string): Promise<string[]> {
      return (await engine.executeRaw<{ slug: string }>('SELECT slug FROM pages WHERE source_id = $1 AND deleted_at IS NULL AND frontmatter->>$2::text = $3 ORDER BY slug',
        [sourceId, ID_KEY[kind], b.itemId(id)])).map((r) => r.slug);
    },
    async edit(slug: string, change: (content: string) => string) {
      const got = await b.op('get_page', { slug, include_content: true });
      await b.must('put_page', { slug, content: change(String(got.body.content)), expected_revision: got.body.revision });
    },
    /** Everything someone can add to a page on the brain; `who` marks each piece. */
    async remember(slug: string, who: string) {
      const company = `companies/${who.toLowerCase()}-co`;
      await b.must('put_page', { slug: company, content: `---\ntitle: ${who} Co\ntype: company\n---\n# ${who} Co\n\nSynthetic organization.\n` });
      await b.must('remember', { fact: `${who} told the operator a secret.`, entity: slug, provenance: 'operator-note', visibility: 'world' });
      if (kind !== 'apple') await b.must('remember', { fact: `${who} told an agent a secret.`, entity: slug, provenance: 'chat-session', visibility: 'world' }, true);
      await b.must('takes_add', { slug, claim: `${who} will relocate`, kind: 'bet', holder: 'world', weight: 0.6 });
      await b.must('add_tag', { slug, tag: `${who.toLowerCase()}-tag` });
      await b.must('add_timeline_entry', { slug, date: '2026-12-01', summary: `${who} met the founder`, source: 'notes/log' });
      await b.must('add_link', { from: slug, to: company, link_type: 'works_at', valid_from: '2026-01-15' });
      await b.must('add_link', { from: company, to: slug, link_type: 'mentions' });
      await seed(`INSERT INTO open_loops (source_id, dedup_key, loop_type, summary, page_slug, detector) VALUES ($1, $2, 'commitment_owed_by_me', $3, $4, 'manual')`,
        [sourceId, `loop-${who}`, `${who} waits for a reply`, slug]);
      await seed('INSERT INTO slug_aliases (source_id, alias_slug, canonical_slug) VALUES ($1, $2, $3)', [sourceId, `people/${who.toLowerCase()}-nickname`, slug]);
    },
    /** All of it as stored, live page or deleted, so two readings compare whole. An undated fact on a meeting takes the meeting's date. */
    async memory(slug: string) {
      const rows = (sql: string) => engine.executeRaw<Record<string, unknown>>(sql, [sourceId, slug]);
      const page = 'JOIN pages p ON p.id = x.page_id WHERE p.source_id = $1 AND p.slug = $2';
      return {
        facts: await rows(`SELECT id, fact, entity_slug, source_markdown_slug, trust_tier, write_origin, visibility${kind === 'calendar' ? '' : ', valid_from'} FROM facts WHERE source_id = $1 AND entity_slug = $2 AND expired_at IS NULL ORDER BY id`),
        takes: await rows(`SELECT x.id, x.claim, x.holder FROM takes x ${page} AND x.active ORDER BY x.id`),
        tags: await rows(`SELECT x.tag, x.tag_source FROM tags x ${page} AND x.tag_source IS DISTINCT FROM 'frontmatter' ORDER BY x.tag`),
        timeline: await rows(`SELECT x.summary, x.date::text AS date FROM timeline_entries x ${page} ORDER BY x.summary`),
        out: await rows(`SELECT t.slug, l.link_type FROM links l JOIN pages p ON p.id = l.from_page_id JOIN pages t ON t.id = l.to_page_id WHERE p.source_id = $1 AND p.slug = $2 AND t.slug LIKE 'companies/%' ORDER BY 1`),
        dated: await rows(`SELECT r.link_type, r.occurred_on::text AS day FROM link_transitions r JOIN pages p ON p.id = r.from_page_id WHERE p.source_id = $1 AND p.slug = $2 ORDER BY 1, 2`),
        in: await rows(`SELECT f.slug, l.link_type FROM links l JOIN pages p ON p.id = l.to_page_id JOIN pages f ON f.id = l.from_page_id WHERE p.source_id = $1 AND p.slug = $2 AND f.slug LIKE 'companies/%' ORDER BY 1`),
        loops: await rows('SELECT summary, status FROM open_loops WHERE source_id = $1 AND page_slug = $2 ORDER BY summary'),
        aliases: await rows('SELECT alias_slug FROM slug_aliases WHERE source_id = $1 AND canonical_slug = $2 ORDER BY 1'),
      };
    },
  };
  return b;
}
type Brain = Awaited<ReturnType<typeof openBrain>>;

const fixture = createConnectorFixture();
beforeAll(fixture.setup, 180_000);
afterAll(fixture.teardown);

const googleConfig = (kind: Kind): Record<string, unknown> => ({ ...GOOGLE, g_services: kind === 'calendar' ? 'calendar' : 'contacts' });
function appleConfig(stub: ContactsStub): Record<string, unknown> {
  const tokenFile = join(fixture.home, `apple-${stub.port}.json`);
  writeFileSync(tokenFile, JSON.stringify({ accessToken: STUB_TOKEN }), { mode: 0o600 });
  chmodSync(tokenFile, 0o600);
  return { kind: 'apple-contacts', ac_helper_host: '127.0.0.1', ac_helper_port: stub.port, ac_token_file: tokenFile, owner_only: true, federated: false };
}

async function eachEngine(kind: Kind, managed: boolean, run: (b: Brain) => Promise<void>) {
  await withEnv(fixture.env, async () => {
    for (const engine of fixture.engines) {
      const stub = kind === 'apple' ? new ContactsStub().start() : null;
      _resetWriteThroughCacheForTest();
      try {
        const config = stub ? appleConfig(stub) : googleConfig(kind);
        const source = await fixture.source(engine, config);
        await engine.executeRaw(`UPDATE persistence_brain SET enabled = ${managed} WHERE singleton = 1`);
        await run(await openBrain(engine, source.id, source.dir, kind, managed, stub, config));
      } finally {
        await disposePersistenceConsumer(engine);
        await engine.executeRaw('DELETE FROM config WHERE key = $1', ['sync.write_through']);
        _resetWriteThroughCacheForTest();
        stub?.stop();
      }
    }
  });
}

/** What `who` left on a page must reach nobody through any slug here. */
async function expectHiddenRemotely(b: Brain, slugs: string[], who: string) {
  const reads: Array<[string, Record<string, unknown>]> = slugs.flatMap((slug) => [
    ['get_page', { slug, include_content: true }], ['get_timeline', { slug }], ['get_versions', { slug, include_body: true }], ['recall', { entity: slug }], ['takes_list', { page_slug: slug }],
  ] as Array<[string, Record<string, unknown>]>);
  for (const query of ['told the operator a secret', 'met the founder', 'will relocate']) reads.push(['search', { query: `${who} ${query}` }]);
  for (const [name, params] of reads) {
    const text = JSON.stringify((await b.op(name, params, true)).body);
    for (const piece of [`${who} told`, `${who} will relocate`, `${who} met`]) {
      if (!JSON.stringify(params).includes(piece)) expect([name, params, text.includes(piece)]).toEqual([name, params, false]);
    }
  }
}

async function restore(b: Brain, slug: string) {
  for (const detach of [false, true]) {
    const revision = (await b.engine.readPageSnapshot(slug, { sourceId: b.sourceId, includeDeleted: true } as never))?.revision;
    const result = await b.op('restore_page', { slug, expected_revision: revision, ...(detach ? { detach } : {}) });
    if (!result.isError) { await b.settle(); return; }
    if (detach) throw new Error(JSON.stringify(result.body));
  }
}

/** Whether anyone remote can read `text` on any live or deleted page, or in any fact, of the item. */
async function readableRemotely(b: Brain, id: string, text: string): Promise<string[]> {
  const pages = await b.engine.executeRaw<{ slug: string }>('SELECT slug FROM pages WHERE source_id = $1 AND frontmatter->>$2::text = $3', [b.sourceId, ID_KEY[b.kind], b.itemId(id)]);
  const found: string[] = [];
  for (const { slug } of pages) for (const [name, params] of [['get_page', { slug, include_content: true }], ['recall', { entity: slug }], ['search', { query: 'Alice' }]] as const) {
    if (JSON.stringify((await b.op(name, params, true)).body).includes(text)) found.push(`${name} ${slug}`);
  }
  return found;
}
const deletePage = async (b: Brain, slug: string) => b.must('delete_page', { slug, expected_revision: (await b.engine.readPageSnapshot(slug, { sourceId: b.sourceId } as never))!.revision });

const A: Item = { id: 'c1', name: 'Alice Example' };
const HELD: Item = { id: 'c2', name: 'Alice Chen' };

for (const managed of [true, false]) {
  describe(`${managed ? 'managed' : 'unmanaged'} brain`, () => {
    for (const kind of KINDS) {
      for (const hidden of [false, true]) {
        test(`${kind}: everything added to a ${hidden ? 'private' : 'shared'} page stays through renames and reschedules`, () => eachEngine(kind, managed, async (b) => {
          expect((await b.sync([A])).failed).toBe(0);
          const slug = b.slug(A);
          expect(await b.slugsOf('c1')).toEqual([slug]);
          if (kind === 'calendar') {
            const day = dayIso().slice(0, 10);
            expect(slug).toStartWith(`calendar/${day.slice(0, 4)}/${day.slice(5, 7)}/${day}-alice-example-`);
          }
          await b.remember(slug, 'FIRST');
          if (hidden) await b.edit(slug, (content) => (content.includes('visibility: private') ? content : content.replace(/^---\n/, '---\nvisibility: private\n')));
          const before = await b.memory(slug);
          expect(before.facts.length).toBe(kind === 'apple' ? 1 : 2);
          for (const rows of Object.values(before)) expect(rows.length).toBeGreaterThan(0);

          const steps: Item[] = [
            { ...A, name: 'Alice Chen' }, { ...A, name: 'Alice Chen', day: 3 }, { ...A, name: 'Alice Chen', day: 3, note: 'A new note' },
            { ...A, name: 'Alice Third', day: 2, note: 'A new note' }, A,
          ];
          for (const step of steps) {
            expect((await b.sync([step])).failed).toBe(0);
            expect(await b.slugsOf('c1')).toEqual([slug]);
            const page = await b.engine.getPage(slug, { sourceId: b.sourceId });
            expect(page?.title).toBe(step.name);
            expect(page?.compiled_truth?.includes('A new note')).toBe(!!step.note);
            expect(await b.memory(slug)).toEqual(before);
            expect((await b.op('get_page', { slug }, true)).isError).toBe(hidden || kind === 'apple');
            if (hidden) { expect(page?.frontmatter?.visibility).toBe('private'); await expectHiddenRemotely(b, [slug, b.slug(step)], 'FIRST'); }
            if (kind === 'calendar') {
              const day = dayIso(step.day).slice(0, 10);
              expect(page?.frontmatter?.event_date).toBe(day);
              const [row] = await b.engine.executeRaw<{ day: string }>(`SELECT to_char(effective_date AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day FROM pages WHERE source_id = $1 AND slug = $2`, [b.sourceId, slug]);
              expect(row!.day).toBe(day);
              for (const [asked, found] of [[day, true], [dayIso(9).slice(0, 10), false]] as const) {
                expect(JSON.stringify((await b.op('list_pages', { where: { event_date: asked } })).body).includes(slug)).toBe(found);
              }
            }
          }
          expect((await b.sync([A])).modified).toBe(0);
        }), TIMEOUT);
      }

      test(`${kind}: a page only some people may read keeps its readers through a rename`, () => eachEngine(kind, managed, async (b) => {
        const other: Item = { id: 'c2', name: 'Bob Example' };
        await b.sync([A, other]);
        const [listed, ruled] = [b.slug(A), b.slug(other)];
        const readers = async (slug: string) => (await b.engine.executeRaw<{ page_readers: unknown; readable_by: unknown }>(
          `SELECT page_readers, frontmatter->'readable_by' AS readable_by FROM pages WHERE source_id = $1 AND slug = $2`, [b.sourceId, slug]))[0];
        await b.edit(listed, (content) => content.replace(/^---\n/, '---\nreadable_by:\n  - alice\n'));
        expect((await proposeRevision(b.engine, b.sourceId, [{ id: 'one-page', prefix: ruled, readable_by: ['member:alice-example'] }], { origin: 'cli', store: 'database' })).state).toBe('applied');
        for (const slug of [listed, ruled]) expect((await b.op('get_page', { slug }, true)).isError).toBe(true);
        const ruledReaders = await readers(ruled);
        for (const change of [{ note: 'Changed' }, { name: 'Second', day: 2 }, { name: 'Third', day: 2 }]) {
          expect((await b.sync([A, other].map((item) => ({ ...item, ...change, name: change.name ? `${item.name.split(' ')[0]} ${change.name}` : item.name })))).failed).toBe(0);
          expect([...await b.slugsOf('c1'), ...await b.slugsOf('c2')]).toEqual([listed, ruled]);
          for (const slug of [listed, ruled]) expect((await b.op('get_page', { slug }, true)).isError).toBe(true);
          expect((await readers(listed))?.readable_by).toEqual(['alice']);
          expect(await readers(ruled)).toEqual(ruledReaders);
        }
      }), TIMEOUT);
    }

    test('calendar: a page keeps updating after a tag is added and after it is removed', () => eachEngine('calendar', managed, async (b) => {
      const slug = b.slug(A);
      const tags = async () => (await b.memory(slug)).tags.map((t) => t.tag);
      let n = 0;
      const update = async () => {
        n++;
        expect((await b.sync([{ ...A, note: `Agenda ${n}` }])).failed).toBe(0);
        expect((await b.engine.getPage(slug, { sourceId: b.sourceId }))?.compiled_truth).toContain(`Agenda ${n}`);
      };
      await update();
      await b.must('add_tag', { slug, tag: 'keep-me' });
      await b.must('add_tag', { slug, tag: 'drop-me' });
      for (let i = 0; i < 3; i++) { await update(); expect(await tags()).toEqual(['drop-me', 'keep-me']); }
      await b.must('remove_tag', { slug, tag: 'drop-me' });
      for (let i = 0; i < 3; i++) { await update(); expect(await tags()).toEqual(['keep-me']); }
    }), TIMEOUT);

    for (const kind of KINDS) {
      test(`${kind}: a timeline entry written into the page's text stays through renames`, () => eachEngine(kind, managed, async (b) => {
        await b.sync([A]);
        const slug = b.slug(A);
        await b.edit(slug, (content) => `${content.trimEnd()}\n\n<!-- timeline -->\n\n- **2026-12-01** | notes/log — FIRST signed the renewal\n`);
        await b.must('add_timeline_entry', { slug, date: '2026-12-02', summary: 'FIRST met the founder', source: 'notes/log' });
        for (const name of ['Alice Chen', 'Alice Third']) {
          expect((await b.sync([{ ...A, name }])).failed).toBe(0);
          expect((await b.memory(slug)).timeline.map((r) => r.summary)).toEqual(['FIRST met the founder', 'FIRST signed the renewal']);
          const stored = await b.engine.getPage(slug, { sourceId: b.sourceId });
          expect(`${stored?.compiled_truth}${stored?.timeline}`).toContain('FIRST signed the renewal');
        }
      }), TIMEOUT);
    }

    for (const kind of KINDS) {
      for (const [what, bullet, summary] of [
        ['from a diary page', '- **2026-12-01** | life/diary/2026-12-01 — FIRST kept a note', 'FIRST kept a note'],
        ['sync cannot write back', '- **2026-12-01** | notes/log — FIRST signed <!-- twice --> the renewal', 'FIRST signed <!-- twice --> the renewal'],
      ] as const) test(`${kind}: a timeline entry written into the page's text stays on the timeline (${what})`, () => eachEngine(kind, managed, async (b) => {
        await b.sync([A]);
        const slug = b.slug(A);
        await b.edit(slug, (content) => `${content.trimEnd()}\n\n<!-- timeline -->\n\n${bullet}\n`);
        await extractTimelineFromDB(b.engine, { sourceIdFilter: b.sourceId, dryRun: false, jsonMode: false, quiet: true });
        await b.settle();
        // The tier such an entry has on a managed brain, where the page's own tier limits it.
        await b.seed(`UPDATE timeline_entries SET trust_tier = 'external_untrusted' WHERE page_id = (SELECT id FROM pages WHERE source_id = $1 AND slug = $2)`, [b.sourceId, slug]);
        expect((await b.memory(slug)).timeline.map((r) => r.summary)).toEqual([summary]);
        for (const step of [{ ...A, note: 'Changed' }, { ...A, name: 'Alice Chen', day: 3 }, { ...A, name: 'Alice Third', day: 3 }]) {
          expect((await b.sync([step])).failed).toBe(0);
          await pruneTimelineOrphans(b.engine, { sourceId: b.sourceId, dryRun: false, coordinated: managed });
          expect((await b.memory(slug)).timeline.map((r) => r.summary)).toEqual([summary]);
        }
      }), TIMEOUT);
    }

    test('calendar: a page outside calendar/ that only mentions the event is never written', () => eachEngine('calendar', managed, async (b) => {
      const note = 'meetings/pay-review-notes';
      await b.must('put_page', { slug: note, content: `---\ntitle: Pay review notes\ntype: note\nevent_id: c1\n---\n# Pay review notes\n\nWritten by hand.\n` });
      for (const step of [A, { ...A, name: 'Alice Chen', private: true }]) {
        expect((await b.sync([step])).failed).toBe(0);
        expect(await b.slugsOf('c1')).toEqual([b.slug(A), note]);
        const page = await b.engine.getPage(note, { sourceId: b.sourceId });
        expect([page?.title, page?.compiled_truth?.includes('Written by hand.')]).toEqual(['Pay review notes', true]);
      }
    }), TIMEOUT);

    for (const kind of CONTACT_KINDS) {
      test(`${kind}: a note that only mentions a contact is never written or deleted, with or without a page for the contact`, () => eachEngine(kind, managed, async (b) => {
        const other: Item = { id: 'c2', name: 'Bob Example' };
        const inside = `${b.slug(A).replace(/[^/]*$/, '')}my-notes`;
        const note = (slug: string, id: string) => b.must('put_page', { slug, content: `---\ntitle: Call notes\ntype: note\n${ID_KEY[kind]}: ${b.itemId(id)}\n---\n# Call notes\n\nWritten by hand.\n` });
        await b.sync([A, ...KEPT]);
        await note('meetings/2026-12-01-call', 'c2');
        await note('meetings/2026-12-02-call', 'c1');
        await note('notes/call', 'c1');
        await note(`${inside}-c1`, 'c1');
        await note(`${inside}-c2`, 'c2');
        for (const items of [[{ ...A, name: 'Alice Chen' }, other, ...KEPT], [{ ...A, name: 'Alice Third', note: 'Changed' }, { ...other, name: 'Bob Second' }, ...KEPT], KEPT]) {
          expect((await b.sync(items)).failed).toBe(0);
          expect((await b.slugsOf('c1')).filter((slug) => slug === b.slug(A)).length).toBe(items === KEPT ? 0 : 1);
          expect((await b.slugsOf('c2')).filter((slug) => slug === b.slug(other)).length).toBe(items === KEPT ? 0 : 1);
          for (const slug of ['meetings/2026-12-01-call', 'meetings/2026-12-02-call', 'notes/call', `${inside}-c1`, `${inside}-c2`]) {
            const page = await b.engine.getPage(slug, { sourceId: b.sourceId });
            expect([slug, page?.title, page?.compiled_truth?.includes('Written by hand.')]).toEqual([slug, 'Call notes', true]);
          }
        }
      }), TIMEOUT);
    }

    for (const kind of KINDS) {
      for (const [what, filed] of [['a note saved from a file', true], ['a note saved on the brain', false], ['a page like the one sync writes and saved on the brain', false]] as const) {
        test(`${kind}: ${what} that carries an item's id and its fields is never written or deleted`, () => eachEngine(kind, managed, async (b) => {
          const others = kind === 'calendar' ? [{ id: 'keep', name: 'Standing meeting' }] : KEPT;
          const slug = kind === 'calendar' ? 'calendar/my-notes' : 'meetings/my-notes';
          const alike = what.startsWith('a page');
          const field = kind === 'calendar' ? `start: "${dayIso()}"${alike ? `\naccount: ${ACCOUNT}\nend: "${dayIso()}"\nattendees: [${ACCOUNT}]` : ''}` : `emails: [other@example.invalid]${alike ? '\naliases: [Alice Example]' : ''}`;
          await b.must('put_page', { slug, content: `---\ntitle: Personal notes\ntype: ${!alike ? 'note' : kind === 'calendar' ? 'meeting' : 'person'}\n${ID_KEY[kind]}: ${b.itemId('c1')}\n${field}\n---\n# Personal notes\n\nWritten by hand.\n` });
          if (filed) await b.seed(`UPDATE pages SET source_path = slug || '.md' WHERE source_id = $1 AND slug = $2`, [b.sourceId, slug]);
          for (const items of [[A, ...others], [{ ...A, name: 'Alice Chen', note: 'Changed' }, ...others], others, [{ ...A, name: 'Alice Third' }, ...others], others]) {
            expect((await b.sync(items)).failed).toBe(0);
            expect((await b.slugsOf('c1')).length).toBe(items === others ? 1 : 2);
            const page = await b.engine.getPage(slug, { sourceId: b.sourceId });
            expect([page?.title, page?.compiled_truth?.includes('Written by hand.')]).toEqual(['Personal notes', true]);
          }
        }), TIMEOUT);
      }
    }

    for (const kind of ['calendar', 'google'] as const) {
      for (const label of ['visibility: private', 'readable_by: [alice]']) {
        for (const known of [true, false]) {
          test(`${kind}: a page with "${label}" edited ${known ? 'in its fields' : 'until sync cannot tell it wrote it'} never gets a second page more people can read`, () => eachEngine(kind, managed, async (b) => {
            const renamed = { ...A, name: 'Alice Chen', note: 'Restricted words' };
            await b.sync([A]);
            await b.sync([renamed]);
            const slug = b.slug(A);
            expect(await readableRemotely(b, 'c1', 'Restricted words')).not.toEqual([]);
            await b.edit(slug, (content) => {
              const edited = content.replace(/^---\n/, `---\n${label}\n`).replace(/^type:.*$/m, 'type: note').replace(/^(aliases|attendees):.*\n(?:\s+- .*\n)*/m, '');
              return known ? edited : `${edited.replace(/ ?\[Source: Google Contacts\]/, '')}\nA line written by hand.\n`;
            });
            expect(await readableRemotely(b, 'c1', 'Restricted words')).toEqual([]);
            for (const step of [renamed, { ...renamed, note: 'Restricted words, changed' }, { ...renamed, name: 'Alice Third' }]) {
              expect((await b.sync([step])).failed).toBe(0);
              expect(await readableRemotely(b, 'c1', 'Restricted words')).toEqual([]);
              if (kind === 'google') expect((await b.slugsOf('c1')).length).toBe(2);
              if (kind === 'google' && !known) expect((await b.engine.getPage(slug, { sourceId: b.sourceId }))?.compiled_truth).toContain('A line written by hand.');
            }
          }), TIMEOUT);
        }
      }
    }

    for (const kind of CONTACT_KINDS) {
      test(`${kind}: a contact whose company has two lines, or whose page someone added to, keeps its page`, () => eachEngine(kind, managed, async (b) => {
        const named = { ...A, note: 'First (line)+ \\w\n- Second line. With at. dots' };
        await b.sync([named, ...KEPT]);
        let first = true;
        for (const item of [{ ...named, name: 'Alice Chen' }, { ...A, name: 'Alice Third' }, { ...named, name: 'Alice Fourth', role: 'Head of. Sales' }, { ...named, role: 'Head of. Sales' }]) {
          await b.edit(b.slug(A), (content) => `${content.replace(/^\\- Second/m, '- Second')}\nA line written by hand.\n`);
          if (first) expect((await b.engine.getPage(b.slug(A), { sourceId: b.sourceId }))?.compiled_truth).toMatch(/^- Second/m);
          first = false;
          expect((await b.sync([item, ...KEPT])).failed).toBe(0);
          expect(await b.slugsOf('c1')).toEqual([b.slug(A)]);
          expect((await b.engine.getPage(b.slug(A), { sourceId: b.sourceId }))?.title).toBe(item.name);
        }
      }), TIMEOUT);
    }

    for (const kind of ['calendar', 'google'] as const) {
      test(`${kind}: an item's new page is private when its other pages name different readers`, () => eachEngine(kind, managed, async (b) => {
        const renamed = { ...A, name: 'Alice Chen', note: 'Restricted words' };
        const readers = async () => Promise.all((await b.slugsOf('c1')).map(async (slug) => {
          const seen = async (member: string) => JSON.stringify(await dispatchToolCall(b.engine, 'get_page', { slug, include_content: true }, { remote: true, sourceId: b.sourceId, auth: { member: { id: member, groups: [] } } } as never)).includes('Restricted words');
          return [await seen('alice'), await seen('bob')];
        }));
        await b.sync([A]);
        await b.sync([renamed]);
        const slug = b.slug(A);
        await b.edit(slug, (content) => content.replace(/^---\n/, '---\nreadable_by: [alice]\n').replace(/^type:.*$/m, 'type: note').replace(/^aliases:.*\n(?:\s+- .*\n)*/m, ''));
        if (kind === 'calendar') await b.seed('UPDATE pages SET source_path = NULL WHERE source_id = $1 AND slug = $2', [b.sourceId, slug]);
        await b.must('put_page', { slug: kind === 'calendar' ? 'calendar/another' : 'notes/another', content: `---\ntitle: Another\ntype: note\n${ID_KEY[kind]}: ${b.itemId('c1')}\nreadable_by: [bob]\n---\n# Another\n\nMy log.\n` });
        expect((await readers()).filter(([, bob]) => bob)).toEqual([]);
        expect((await b.sync([renamed])).failed).toBe(0);
        expect((await b.slugsOf('c1')).length).toBe(3);
        expect((await readers()).filter(([, bob]) => bob)).toEqual([]);
      }), TIMEOUT);
    }

    for (const [kind, how] of [['google', 'edited'], ...(managed ? [] : [['google', 'deleted'], ['calendar', 'deleted']])] as Array<['google' | 'calendar', string]>) {
      test(`${kind}: an item whose page under an access rule was ${how} gets a page as restricted`, () => eachEngine(kind, managed, async (b) => {
        const renamed = { ...A, name: 'Alice Chen', note: 'Restricted words' };
        const slug = b.slug(A);
        const rule = async (prefix: string) => expect((await proposeRevision(b.engine, b.sourceId, [{ id: 'one', prefix, readable_by: ['member:alice'] }], { origin: 'cli', store: 'database' })).state).toBe('applied');
        await b.sync([A]);
        await b.sync([renamed]);
        await rule(slug);
        expect(await readableRemotely(b, 'c1', 'Restricted words')).toEqual([]);
        if (how === 'edited') await b.edit(slug, (content) => content.replace(/^type:.*$/m, 'type: note').replace(/^aliases:.*\n(?:\s+- .*\n)*/m, '').replace(/ ?\[Source: Google Contacts\]/, ''));
        else await deletePage(b, slug);
        for (const step of [renamed, { ...renamed, note: 'Restricted words, changed' }]) {
          expect((await b.sync([step])).failed).toBe(0);
          expect(await b.slugsOf('c1')).toContain(b.slug(renamed));
          expect(await readableRemotely(b, 'c1', 'Restricted words')).toEqual([]);
        }
      }), TIMEOUT);
    }

    test('google: a new page under the same access rule as the old one keeps to that rule', () => eachEngine('google', managed, async (b) => {
      await b.sync([A]);
      expect((await proposeRevision(b.engine, b.sourceId, [{ id: 'all', prefix: 'people/', readable_by: ['member:alice'] }], { origin: 'cli', store: 'database' })).state).toBe('applied');
      await b.edit(b.slug(A), (content) => content.replace(/^type:.*$/m, 'type: note').replace(/^aliases:.*\n(?:\s+- .*\n)*/m, ''));
      expect((await b.sync([{ ...A, name: 'Alice Chen', note: 'Restricted words' }])).failed).toBe(0);
      expect((await b.engine.getPage(b.slug({ ...A, name: 'Alice Chen' }), { sourceId: b.sourceId }))?.frontmatter?.visibility).toBeUndefined();
      expect(await readableRemotely(b, 'c1', 'Restricted words')).toEqual([]);
    }), TIMEOUT);

    for (const held of managed ? ['a page', 'its own page without its id'] as const : ['a page', 'its own page without its id', 'a file'] as const) {
      test(`calendar: a numbered name that ${held} has is passed over`, () => eachEngine('calendar', managed, async (b) => {
        const slug = b.slug(A), numbered = `${slug}-2`, file = join(b.dir, `${numbered}.md`);
        const text = `---\ntitle: My followup\ntype: note\n${held.startsWith('its') ? 'visibility: private\n' : ''}---\n# My followup\n\nWritten by hand.\n`;
        await b.sync([A]);
        await b.sync([{ ...A, name: 'Alice Chen' }]);
        await deletePage(b, slug);
        if (held === 'a file') { mkdirSync(join(file, '..'), { recursive: true }); writeFileSync(file, text); } else await b.must('put_page', { slug: numbered, content: text });
        for (const items of [[{ ...A, note: 'Restricted words' }], [{ ...A, note: 'Restricted words, changed' }], []]) {
          expect((await b.sync(items)).failed).toBe(0);
          expect(await b.slugsOf('c1')).toEqual(items.length ? [`${slug}-3`] : []);
          if (held.startsWith('its')) expect(await readableRemotely(b, 'c1', 'Restricted words')).toEqual([]);
          if (held === 'a file') expect(readFileSync(file, 'utf8')).toBe(text);
          else expect((await b.engine.getPage(numbered, { sourceId: b.sourceId }))?.compiled_truth).toContain('Written by hand.');
        }
      }), TIMEOUT);
    }

    if (!managed) for (const kind of KINDS) {
      for (const type of kind === 'calendar' ? ['note', 'synced'] as const : ['note', 'synced', 'quoting Google', 'quoting Apple', 'text under its heading', 'line in a sentence', 'line in a sentence, with a role'] as const) {
        test(`${kind}: a file someone wrote and imported, with an item's id and fields (${type}), is never written or deleted`, () => eachEngine(kind, false, async (b) => {
          const others = kind === 'calendar' ? [{ id: 'keep', name: 'Standing meeting' }] : KEPT;
          const slug = kind === 'calendar' ? 'calendar/my-notes' : 'meetings/my-notes';
          const fields = kind === 'calendar' ? `account: ${ACCOUNT}\nstart: "${dayIso()}"\nend: "${dayIso()}"\nattendees: [${ACCOUNT}]` : `emails: [other@example.invalid]\naliases: [Other]\ncompany: Acme Example${type.endsWith('role') ? '\nrole: Manager' : ''}`;
          const quoted = (from: string) => `Contact: other@example.invalid. [Source: ${from} Contacts]\n`;
          const own = kind === 'apple' ? 'Apple' : 'Google';
          const body = type === 'text under its heading' ? `# Personal notes\nWritten by hand.\n\n${quoted(own)}`
            : type.startsWith('line in a sentence') ? `# Personal notes\n\nWritten by hand. Met her at the fair. ${quoted(own)}`
              : `# Personal notes\n\nWritten by hand. [Source: Google Contacts]\n${type.startsWith('quoting') ? `\n${quoted(type.slice(8))}` : ''}`;
          const text = `---\ntitle: Personal notes\ntype: ${type !== 'synced' ? 'note' : kind === 'calendar' ? 'meeting' : 'person'}\n${ID_KEY[kind]}: ${b.itemId('c1')}\n${fields}\n---\n${body}`;
          const file = join(b.dir, `${slug}.md`);
          mkdirSync(join(file, '..'), { recursive: true });
          writeFileSync(file, text);
          expect((await importFile(b.engine, file, `${slug}.md`, { noEmbed: true, sourceId: b.sourceId })).status).toBe('imported');
          for (const items of [[A, ...others], [{ ...A, name: 'Alice Chen', note: 'Changed' }, ...others], others, [{ ...A, name: 'Alice Third' }, ...others], others]) {
            expect((await b.sync(items)).failed).toBe(0);
            expect((await b.slugsOf('c1')).length).toBe(items === others ? 1 : 2);
            const page = await b.engine.getPage(slug, { sourceId: b.sourceId });
            expect([page?.title, page?.compiled_truth?.includes('Written by hand.'), readFileSync(file, 'utf8')]).toEqual(['Personal notes', true, text]);
          }
        }), TIMEOUT);
      }
    }

    test('calendar: the other page of an event that turns private keeps the labels a local edit could not drop before', () => eachEngine('calendar', managed, async (b) => {
      const second = b.slug({ ...A, name: 'Hand Archive' });
      await b.sync([A]);
      const got = await b.op('get_page', { slug: b.slug(A), include_content: true });
      await b.must('put_page', { slug: second, content: `${String(got.body.content).replace(/^trust_tier:.*\n/m, '').replace(/^---\n/, '---\nreadable_by: [alice]\n')}\nSECRET line written by hand.\n` });
      await b.seed(`UPDATE pages SET source_path = slug || '.md' WHERE source_id = $1 AND slug = $2`, [b.sourceId, second]);
      await b.engine.transaction((tx) => withCoordinatedWrite(tx, [b.sourceId], () => withTrustPromotion(tx, 'operator_curated',
        () => tx.executeRaw(`UPDATE pages SET trust_tier = 'operator_curated' WHERE source_id = $1 AND slug = $2`, [b.sourceId, second])), TEST_WRITE_ATTRIBUTION));
      const readable = async () => JSON.stringify((await b.op('get_page', { slug: second, include_content: true }, true)).body).includes('SECRET line');
      expect(await readable()).toBe(false);
      expect((await b.sync([{ ...A, private: true }])).failed).toBe(0);
      const page = () => b.engine.getPage(second, { sourceId: b.sourceId });
      expect([(await page())?.frontmatter?.visibility, (await page())?.frontmatter?.readable_by]).toEqual(['private', ['alice']]);
      await b.edit(second, (content) => `${content.replace(/^visibility:.*\n/m, '').replace(/^readable_by:.*\n(?:\s+- .*\n)*/m, '')}\nAn ordinary edit.\n`);
      expect((await page())?.compiled_truth).toContain('An ordinary edit.');
      expect([(await page())?.frontmatter?.readable_by, await readable()]).toEqual([['alice'], false]);
    }), TIMEOUT);

    test('calendar: a cancelled event removes no note written by hand at the name the event would have', () => eachEngine('calendar', managed, async (b) => {
      const other: Item = { id: 'keep', name: 'Standing meeting' };
      await b.sync([A, other]);
      const slug = b.slug({ ...A, name: 'Alice Chen' });
      await b.must('put_page', { slug, content: '---\ntitle: My notes\ntype: note\n---\n# My notes\n\nWritten by hand.\n' });
      await b.sync([{ ...A, name: 'Alice Chen' }, other]);
      await b.sync([other]);
      expect(await b.slugsOf('c1')).toEqual([]);
      expect((await b.cancel({ ...A, name: 'Alice Chen' })).failed).toBe(0);
      expect((await b.engine.getPage(slug, { sourceId: b.sourceId }))?.compiled_truth).toContain('Written by hand.');
    }), TIMEOUT);

    if (!managed) test('calendar: a cancelled event with no page names its own leftover file, and leaves it and a file written by hand', () => eachEngine('calendar', false, async (b) => {
      const other: Item = { id: 'keep', name: 'Standing meeting' };
      await b.sync([A, other]);
      const file = join(b.dir, `${b.slug(A)}.md`);
      const own = readFileSync(file, 'utf8');
      await b.sync([other]);
      expect(existsSync(file)).toBe(false);
      for (const [content, named] of [[own, true], ['---\ntitle: My notes\ntype: note\n---\n# My notes\n', false]] as const) {
        writeFileSync(file, content);
        const { failed, log } = await b.cancel(A);
        expect([failed, log.includes(`Its file ${file} stays`), readFileSync(file, 'utf8')]).toEqual([0, named, content]);
      }
    }), TIMEOUT);

    for (const kind of ['calendar', 'google'] as const) {
      for (const hidden of ['diary', 'input', 'mark'] as const) {
        test(`${kind}: an entry get_timeline keeps from remote readers never reaches them through the page's text (${hidden})`, () => eachEngine(kind, managed, async (b) => {
          await b.sync([A]);
          const slug = b.slug(A);
          await b.seed(`INSERT INTO timeline_entries (page_id, date, source, summary, detail)
            SELECT id, '2026-12-01', $3, 'FIRST met the founder, in secret', '' FROM pages WHERE source_id = $1 AND slug = $2`, [b.sourceId, slug, hidden === 'diary' ? 'life/diary/2026-12-01' : 'manual']);
          const [row] = await b.engine.executeRaw<{ id: number }>('SELECT t.id FROM timeline_entries t JOIN pages p ON p.id = t.page_id WHERE p.source_id = $1 AND p.slug = $2', [b.sourceId, slug]);
          if (hidden === 'mark') await b.seed(`INSERT INTO needs_rederive (derived_table, derived_id, source_id, reason) VALUES ('timeline_entries', $1, $2, 'test')`, [String(row!.id), b.sourceId]);
          if (hidden === 'input') {
            const owner = `owner-${b.sourceId}`;
            await b.seed(`INSERT INTO sources (id, name, config) VALUES ($1, $1, '{"owner_only":true}'::jsonb)`, [owner]);
            await b.seed(`INSERT INTO pages (slug, type, title, source_id) VALUES ('notes/origin', 'note', 'Origin', $1)`, [owner]);
            await b.seed(`INSERT INTO derivation_inputs (derived_table, derived_id, input_table, input_id, source_id) SELECT 'timeline_entries', $1, 'pages', id::text, $2 FROM pages WHERE source_id = $3`, [String(row!.id), b.sourceId, owner]);
          }
          await expectHiddenRemotely(b, [slug], 'FIRST');
          const before = await b.memory(slug);
          expect(before.timeline.length).toBe(1);
          for (const step of [{ ...A, name: 'Alice Chen', day: 3 }, { ...A, name: 'Alice Chen', day: 3, note: 'Changed' }]) {
            expect((await b.sync([step])).failed).toBe(0);
            expect((await b.op('get_page', { slug }, true)).isError).toBe(false);
            await expectHiddenRemotely(b, [slug], 'FIRST');
            const file = join(b.dir, `${slug}.md`);
            if (existsSync(file)) expect(readFileSync(file, 'utf8')).not.toContain('FIRST met');
            expect((await b.memory(slug)).timeline).toEqual(before.timeline);
          }
        }), TIMEOUT);
      }
    }

    for (const kind of KINDS) {
      test(`${kind}: an entry whose origin is purged while a sync prepares the page never reaches its text`, () => eachEngine(kind, managed, async (b) => {
        await b.sync([A]);
        const slug = b.slug(A);
        const origin = 'notes/agenda-origin';
        await b.must('put_page', { slug: origin, content: '---\ntype: note\ntitle: Original\n---\n# Original\n\nSynthetic note.\n' });
        const note = (await b.engine.readPageSnapshot(origin, { sourceId: b.sourceId }))!;
        await b.seed(`INSERT INTO timeline_entries (page_id, date, source, summary, detail)
          SELECT id, '2026-12-01', $3, 'FIRST met the founder', '' FROM pages WHERE source_id = $1 AND slug = $2`, [b.sourceId, slug, origin]);
        await b.seed(`INSERT INTO derivation_inputs (derived_table, derived_id, input_table, input_id, source_id)
          SELECT 'timeline_entries', t.id::text, 'pages', $3, $1 FROM timeline_entries t JOIN pages p ON p.id = t.page_id WHERE p.source_id = $1 AND p.slug = $2`, [b.sourceId, slug, String(note.page.id)]);
        const steps = [{ ...A, note: 'Changed' }, { ...A, note: 'Changed again' }, { ...A, name: 'Alice Chen', day: 3 }];
        let purged = false;
        const purge = async () => {
          if (purged) return;
          purged = true;
          await b.must('delete_page', { slug: origin, purge: true, expected_revision: note.revision });
        };
        const prepared = projections.materializeTimeline;
        const spy = spyOn(projections, 'materializeTimeline').mockImplementation(async (...args) => {
          const out = await prepared(...args);
          if (args[2] === slug && out.rows.length) await purge();
          return out;
        });
        try { await b.sync([steps[0]!]); } finally { spy.mockRestore(); }
        expect(purged).toBe(true);
        for (const step of [null, ...steps.slice(1)]) {
          if (step) expect((await b.sync([step])).failed).toBe(0);
          await expectHiddenRemotely(b, [slug], 'FIRST');
          const page = (await b.engine.getPage(slug, { sourceId: b.sourceId }))!;
          expect(`${page.compiled_truth}\n${page.timeline}`).not.toContain('FIRST met');
          const file = join(b.dir, `${slug}.md`);
          if (existsSync(file)) expect(readFileSync(file, 'utf8')).not.toContain('FIRST met');
        }
        expect((await b.engine.getPage(slug, { sourceId: b.sourceId }))?.title).toContain('Alice Chen');
        expect((await b.memory(slug)).timeline.length).toBe(1);
      }), TIMEOUT);
    }

    for (const kind of KINDS) {
      for (const purge of [true, false]) {
        test(`${kind}: what was added to a page that is ${purge ? 'purged while a sync prepares it reaches no page or file' : 'deleted while a sync prepares it stays deleted with it'}`, () => eachEngine(kind, managed, async (b) => {
          await b.sync([A]);
          const slug = b.slug(A);
          await b.must('add_timeline_entry', { slug, date: '2026-12-01', summary: 'FIRST met the founder', source: 'notes/log' });
          const { revision } = (await b.engine.readPageSnapshot(slug, { sourceId: b.sourceId }))!;
          let gone = false;
          const remove = async () => {
            if (gone) return;
            gone = true;
            await b.must('delete_page', { slug, ...(purge ? { purge } : {}), expected_revision: revision });
          };
          const [prepared, checked, publish] = [projections.materializeTimeline, fileGuard.replaceableFile, fenceCarry.publishCarried];
          const spy = managed
            ? spyOn(projections, 'materializeTimeline').mockImplementation(async (...args) => {
              const out = await prepared(...args);
              if (args[2] === slug && out.rows.length) await remove();
              return out;
            })
            : kind === 'apple' ? spyOn(fenceCarry, 'publishCarried').mockImplementation((async (...args: Parameters<typeof publish>) => { await remove(); return publish(...args); }) as typeof publish)
              : spyOn(fileGuard, 'replaceableFile').mockImplementation(async (...args) => {
                const out = await checked(...args);
                if (args[2] === slug) await remove();
                return out;
              });
          const interrupted = b.sync([{ ...A, note: 'Changed' }]);
          try { await (managed ? expect(interrupted).rejects.toThrow('changed after admission') : interrupted); } finally { spy.mockRestore(); }
          expect(gone).toBe(true);
          const expectGone = async () => {
            const shown = await b.engine.executeRaw(`SELECT p.slug FROM pages p WHERE p.source_id = $1 AND p.deleted_at IS NULL AND concat(p.compiled_truth, p.timeline) LIKE '%FIRST met%'`, [b.sourceId]);
            const file = join(b.dir, `${slug}.md`);
            expect([shown, existsSync(file) && readFileSync(file, 'utf8').includes('FIRST met')]).toEqual([[], false]);
          };
          await expectGone();
          expect(await b.slugsOf('c1')).toEqual([]);
          if (!purge || managed) return;
          rmSync(join(b.dir, `${slug}.md`), { force: true });
          for (const note of ['Changed', 'Changed again']) {
            expect((await b.sync([{ ...A, note }])).failed).toBe(0);
            await expectGone();
            expect(JSON.stringify((await b.op('get_versions', { slug, include_body: true })).body)).not.toContain('FIRST met');
          }
          expect(await b.slugsOf('c1')).toEqual([slug]);
        }), TIMEOUT);
      }
    }

    test('calendar: a page saved before gbrain recorded the event date gets it when the event is next read', () => eachEngine('calendar', managed, async (b) => {
      await b.sync([A]);
      const slug = b.slug(A);
      await b.seed(`UPDATE pages SET frontmatter = frontmatter - 'event_date', content_hash = 'before' WHERE source_id = $1 AND slug = $2`, [b.sourceId, slug]);
      const file = join(b.dir, `${slug}.md`);
      if (existsSync(file)) writeFileSync(file, readFileSync(file, 'utf8').replace(/^event_date:.*\n/m, ''));
      expect((await b.sync([A])).failed).toBe(0);
      expect((await b.engine.getPage(slug, { sourceId: b.sourceId }))?.frontmatter?.event_date).toBe(dayIso().slice(0, 10));
    }), TIMEOUT);

    test('google: another contact\'s name, hand-written pages and hand-written files are left alone', () => eachEngine('google', managed, async (b) => {
      await b.must('put_page', { slug: 'people/bob-example', content: '---\ntitle: Bob Example\ntype: person\n---\n# Bob Example\n\nWritten by hand.\n' });
      const twin: Item = { id: 'c2', name: A.name };
      const bob: Item = { id: 'c3', name: 'Bob Example' };
      expect((await b.sync([A])).failed).toBe(0);
      await b.remember(b.slug(A), 'FIRST');
      expect((await b.sync([twin, A, bob])).failed).toBe(0);
      const [twinSlug] = await b.slugsOf('c2');
      expect(twinSlug).not.toBe(b.slug(A));
      await b.remember(twinSlug!, 'SECOND');
      const [first, second] = [await b.memory(b.slug(A)), await b.memory(twinSlug!)];
      for (const items of [[{ ...A, name: 'Alice Chen' }, twin, bob], [{ ...twin, name: 'Alice Chen' }, A, bob], [A, twin, { ...bob, name: 'Alice Example' }]]) {
        expect((await b.sync(items)).failed).toBe(0);
        expect(await b.slugsOf('c1')).toEqual([b.slug(A)]);
        expect(await b.slugsOf('c2')).toEqual([twinSlug!]);
        expect(await b.memory(b.slug(A))).toEqual(first);
        expect(await b.memory(twinSlug!)).toEqual(second);
      }
      const hand = await b.engine.getPage('people/bob-example', { sourceId: b.sourceId });
      expect([hand?.title, hand?.compiled_truth?.includes('Written by hand.'), hand?.frontmatter?.google_contact_id]).toEqual(['Bob Example', true, undefined]);
    }), TIMEOUT);

    for (const kind of CONTACT_KINDS) {
      test(`${kind}: a new contacts directory moves no page and is used for a new contact`, () => eachEngine(kind, managed, async (b) => {
        await b.sync([A]);
        await b.remember(b.slug(A), 'FIRST');
        const before = await b.memory(b.slug(A));
        const patch = kind === 'google' ? { g_contacts_dir: 'team/contacts' } : { ac_contacts_dir: 'team/contacts' };
        expect((await b.sync([{ ...A, note: 'Changed' }, HELD], patch)).failed).toBe(0);
        expect(await b.slugsOf('c1')).toEqual([b.slug(A)]);
        expect(await b.slugsOf('c2')).toEqual(['team/contacts/alice-chen']);
        expect(await b.memory(b.slug(A))).toEqual(before);
      }), TIMEOUT);
    }

    for (const kind of KINDS) {
      test(`${kind}: text the user purged stays out when the item goes back to it, whatever was added to the page since`, () => eachEngine(kind, managed, async (b) => {
        const others = kind === 'calendar' ? [{ id: 'keep', name: 'Standing meeting' }] : KEPT;
        const slug = b.slug(A);
        const purged = { ...A, note: 'Purged words' };
        await b.sync([purged, ...others]);
        await b.must('delete_page', { slug, purge: true, expected_revision: (await b.engine.readPageSnapshot(slug, { sourceId: b.sourceId }))!.revision });
        rmSync(join(b.dir, `${slug}.md`), { force: true });
        await b.sync([{ ...A, note: 'Other words' }, ...others]);
        expect(await b.slugsOf('c1')).toEqual([slug]);
        const text = async () => (await b.engine.getPage(slug, { sourceId: b.sourceId }))?.compiled_truth ?? '';
        const goesBack = async () => {
          expect((await b.sync([purged, ...others])).log).toContain('purge');
          expect(await text()).toContain('Other words');
          expect(await text()).not.toContain('Purged words');
          await b.sync([{ ...A, note: 'Other words' }, ...others]);
        };
        await goesBack();
        await b.must('add_timeline_entry', { slug, date: '2026-12-01', summary: 'FIRST met the founder', source: 'notes/log' });
        await goesBack();
        await b.must('remember', { fact: 'FIRST told the operator a secret.', entity: slug, provenance: 'operator-note', visibility: 'world' });
        await goesBack();
        await b.edit(slug, (content) => (content.includes('visibility: private') ? content : content.replace(/^---\n/, '---\nvisibility: private\n')));
        await goesBack();
        const kept = await b.memory(slug);
        expect([kept.timeline.length, kept.facts.length]).toEqual([1, 1]);
      }), TIMEOUT);
    }

    for (const kind of KINDS) {
      test(`${kind}: an item an earlier version left with two pages keeps both; one is updated, the other keeps its text`, () => eachEngine(kind, managed, async (b) => {
        await b.sync([A]);
        const [first, second] = [b.slug(A), b.slug({ ...A, name: 'Alice Chen' })];
        const got = await b.op('get_page', { slug: first, include_content: true });
        await b.must('put_page', { slug: second, content: String(got.body.content) });
        await b.seed(`UPDATE pages SET source_path = slug || '.md' WHERE source_id = $1 AND slug = $2`, [b.sourceId, second]);
        await b.edit(first, (content) => `${content.replace(/^---\n/, '---\ntags:\n  - file-tag\n')}\n\nA line written by hand.\n`);
        await b.remember(first, 'FIRST');
        await b.remember(second, 'SECOND');
        await b.edit(first, (content) => content.replace(/^---\n/, '---\nreadable_by:\n  - alice\n'));
        const before = [await b.memory(first), await b.memory(second)];
        for (const step of [{ ...A, name: 'Alice Chen' }, { ...A, name: 'Alice Third', private: true, note: 'Changed' }]) {
          expect((await b.sync([step])).failed).toBe(0);
          expect(await b.slugsOf('c1')).toEqual([first, second].sort());
          expect([await b.memory(first), await b.memory(second)]).toEqual(before);
          expect((await b.engine.getPage(second, { sourceId: b.sourceId }))?.title).toBe(step.name);
          expect((await b.engine.getPage(first, { sourceId: b.sourceId }))?.compiled_truth).toContain('A line written by hand.');
        }
        expect(await b.engine.getTags(first, { sourceId: b.sourceId })).toEqual(['file-tag', 'first-tag']);
        if (kind === 'calendar') for (const slug of [first, second]) expect((await b.engine.getPage(slug, { sourceId: b.sourceId }))?.frontmatter?.visibility).toBe('private');
      }), TIMEOUT);
    }
  });
}

describe('a name that is still held (managed brain)', () => {
  for (const kind of CONTACT_KINDS) {
    for (const when of ['before', 'after'] as const) {
      for (const hidden of kind === 'google' ? [false, true] : [true]) {
        test(`${kind}: a deleted ${hidden ? 'private' : 'shared'} page is not taken over, and restores ${when} the name is wanted`, () => eachEngine(kind, true, async (b) => {
          await b.sync([A, HELD, ...KEPT]);
          const held = b.slug(HELD);
          await b.remember(held, 'OTHER');
          await b.remember(b.slug(A), 'FIRST');
          if (kind === 'google' && hidden) await b.edit(held, (content) => content.replace(/^---\n/, '---\nvisibility: private\n'));
          const mine = await b.memory(b.slug(A));
          expect((await b.sync([A, ...KEPT])).failed).toBe(0);
          const left = await b.memory(held);
          expect(left.takes.length).toBe(1);
          if (when === 'before') await restore(b, held);

          const renamed = { ...A, name: HELD.name };
          const newcomer: Item = { id: 'c3', name: HELD.name };
          const run = await b.sync([renamed, newcomer, ...KEPT]);
          expect(run.failed).toBe(0);
          expect(await b.slugsOf('c1')).toEqual([b.slug(A)]);
          expect(await b.memory(b.slug(A))).toEqual(mine);
          const [added] = await b.slugsOf('c3');
          expect(added).toStartWith(`${held}-`);
          expect((await b.memory(added!)).facts).toEqual([]);
          if (when === 'after') {
            expect(run.log).toContain(`gbrain restore ${held} --source-id ${b.sourceId}`);
            await expectHiddenRemotely(b, [held, added!, b.slug(A)], 'OTHER');
            await restore(b, held);
          }
          expect(await b.slugsOf('c2')).toEqual([held]);
          const back = await b.memory(held);
          for (const part of ['takes', 'tags', 'timeline', 'out', 'in', 'loops', 'aliases'] as const) expect([part, back[part]]).toEqual([part, left[part]]);
          expect(back.facts.map((f) => f.fact)).toEqual(left.facts.map((f) => f.fact));
          if (hidden) await expectHiddenRemotely(b, [held, added!], 'OTHER');
          expect((await b.sync([renamed, newcomer, ...KEPT])).failed).toBe(0);
          expect(await b.slugsOf('c3')).toEqual([added!]);
        }), TIMEOUT);
      }
    }
  }

  for (const kind of CONTACT_KINDS) {
    test(`${kind}: a new contact takes no deleted page over when both names it could have are held`, () => eachEngine(kind, true, async (b) => {
      const newcomer: Item = { id: 'c3', name: HELD.name };
      await b.sync([HELD, ...KEPT]);
      const held = b.slug(HELD);
      await b.sync([newcomer, HELD, ...KEPT]);
      const [suffixed] = await b.slugsOf('c3');
      const twin: Item = { id: 'c4', name: suffixed!.replace(/.*\//, '').replaceAll('-', ' ') };
      await b.sync([HELD, ...KEPT]);
      await b.seed('DELETE FROM pages WHERE source_id = $1 AND slug = $2', [b.sourceId, suffixed]);
      await b.sync([twin, HELD, ...KEPT]);
      expect(await b.slugsOf('c4')).toEqual([suffixed!]);
      await b.remember(suffixed!, 'OTHER');
      const left = await b.memory(suffixed!);
      await b.sync(KEPT);
      const run = await b.sync([newcomer, ...KEPT]);
      expect([run.failed, await b.slugsOf('c3')]).toEqual([1, []]);
      expect(run.log).toContain(`gbrain restore ${suffixed} --source-id ${b.sourceId}`);
      expect((await b.memory(suffixed!)).facts).toEqual(left.facts);
      expect(held).not.toBe(suffixed!);
    }), TIMEOUT);
  }

  for (const kind of KINDS) {
    test(`${kind}: an item deleted and added again gets its own page back, also under another name; another deleted page of it is named until it is purged`, () => eachEngine(kind, true, async (b) => {
      const others = kind === 'calendar' ? [{ id: 'keep', name: 'Standing meeting' }] : KEPT;
      await b.sync([A, ...others]);
      const slug = b.slug(A);
      await b.remember(slug, 'FIRST');
      const before = await b.memory(slug);
      await b.sync(others);
      expect(await b.slugsOf('c1')).toEqual([]);
      const again = await b.sync([A, ...others]);
      expect(again.failed).toBe(0);
      expect(await b.slugsOf('c1')).toEqual([slug]);
      const back = await b.memory(slug);
      for (const part of ['takes', 'tags', 'timeline', 'out', 'in', 'loops'] as const) expect([part, back[part]]).toEqual([part, before[part]]);
      expect(again.log).not.toContain('deleted page(s) hold notes');

      const renamed = { ...A, name: 'Alice Chen' };
      await b.sync([renamed, ...others]);
      await b.edit(slug, (content) => (content.includes('visibility: private') ? content : content.replace(/^---\n/, '---\nvisibility: private\n')));
      for (const name of ['Alice Chen', 'Alice Third']) {
        await b.sync(others);
        expect(await b.slugsOf('c1')).toEqual([]);
        expect((await b.sync([{ ...A, name, note: `Back as ${name}` }, ...others])).failed).toBe(0);
        expect(await b.slugsOf('c1')).toEqual([slug]);
        const page = await b.engine.getPage(slug, { sourceId: b.sourceId });
        expect([page?.title, page?.frontmatter?.visibility, page?.compiled_truth?.includes(`Back as ${name}`)]).toEqual([name, 'private', true]);
        for (const part of ['takes', 'tags', 'timeline', 'out', 'in', 'loops'] as const) expect([part, (await b.memory(slug))[part]]).toEqual([part, before[part]]);
        await expectHiddenRemotely(b, [slug, b.slug(renamed)], 'FIRST');
      }

      const older = b.slug(renamed);
      const got = await b.op('get_page', { slug, include_content: true });
      await b.must('put_page', { slug: older, content: String(got.body.content).replace(/^visibility: private\n/m, '') });
      await b.remember(older, 'OLDER');
      await b.seed(`UPDATE pages SET source_path = slug || '.md', deleted_at = now() WHERE source_id = $1 AND slug = $2`, [b.sourceId, older]);
      for (let i = 0; i < 2; i++) {
        const run = await b.sync([{ ...renamed, note: `Again ${i}` }, ...others]);
        expect(run.failed).toBe(0);
        expect(await b.slugsOf('c1')).toEqual([slug]);
        expect(run.log).toContain(`1 deleted page(s) hold notes for items that now have another page: ${older}.`);
        expect(run.log).toContain(`gbrain restore <slug> --source-id ${b.sourceId}`);
      }
      await b.seed(`UPDATE pages SET deleted_at = now() - interval '100 hours' WHERE source_id = $1 AND deleted_at IS NOT NULL`, [b.sourceId]);
      await consentedPurgeDeletedPages(b.engine, 72, true);
      await b.settle();
      expect((await b.sync([renamed, ...others])).log).not.toContain('hold notes');
    }), TIMEOUT);

    test(`${kind}: a page someone deleted stays deleted when its item comes back under another name`, () => eachEngine(kind, true, async (b) => {
      const others = kind === 'calendar' ? [{ id: 'keep', name: 'Standing meeting' }] : KEPT;
      const renamed = { ...A, name: 'Alice Chen' };
      await b.sync([A, ...others]);
      const slug = b.slug(A);
      await b.remember(slug, 'FIRST');
      const before = await b.memory(slug);
      const revision = (await b.engine.readPageSnapshot(slug, { sourceId: b.sourceId } as never))!.revision;
      await b.must('delete_page', { slug, expected_revision: revision });
      for (const note of [undefined, 'Changed']) {
        const run = await b.sync([{ ...renamed, ...(note ? { note } : {}) }, ...others]);
        expect(run.failed).toBe(0);
        expect(await b.slugsOf('c1')).toEqual([b.slug(renamed)]);
        expect((await b.op('get_page', { slug })).body.code).toBe('page_not_found');
        expect(run.log).not.toContain('hold notes');
      }
      const page = await b.engine.getPage(b.slug(renamed), { sourceId: b.sourceId });
      expect(page?.compiled_truth).not.toContain('FIRST');
      await restore(b, slug);
      for (const part of ['takes', 'tags', 'timeline'] as const) expect([part, (await b.memory(slug))[part]]).toEqual([part, before[part]]);
    }), TIMEOUT);

    test(`${kind}: a page someone deleted, brought back and turned back to its deleted version stays deleted when its item comes back under another name`, () => eachEngine(kind, true, async (b) => {
      const others = kind === 'calendar' ? [{ id: 'keep', name: 'Standing meeting' }] : KEPT;
      const revision = async (slug: string) => (await b.engine.readPageSnapshot(slug, { sourceId: b.sourceId, includeDeleted: true } as never))!.revision;
      for (const by of ['person', 'sync'] as const) {
        const item: Item = { id: `by-${by}`, name: `Alice ${by}` };
        await b.sync([item, ...others]);
        const slug = b.slug(item);
        const who = by === 'person' ? 'FIRST' : 'SECOND';
        await b.remember(slug, who);
        if (by === 'person') await b.must('delete_page', { slug, expected_revision: await revision(slug) });
        else expect((await b.sync(others)).failed).toBe(0);
        await restore(b, slug);
        await b.must('delete_page', { slug, expected_revision: await revision(slug) });
        await restore(b, slug);
        const [version] = await b.engine.executeRaw<{ id: number }>('SELECT v.id FROM page_versions v JOIN pages p ON p.id = v.page_id WHERE p.source_id = $1 AND p.slug = $2 AND v.is_deleted ORDER BY v.id DESC LIMIT 1', [b.sourceId, slug]);
        await b.must('revert_version', { slug, version_id: Number(version!.id), expected_revision: await revision(slug) });
        expect(await b.slugsOf(item.id)).toEqual([]);
        const renamed = { ...item, name: `Renamed ${by}` };
        expect((await b.sync([renamed, ...others])).failed).toBe(0);
        expect(await b.slugsOf(item.id)).toEqual([b.slug(renamed)]);
        expect((await b.op('get_page', { slug }, true)).body.code).toBe('page_not_found');
        await expectHiddenRemotely(b, [slug, b.slug(renamed)], who);
        await b.sync(others);
      }
    }), TIMEOUT);

    test(`${kind}: a private page and one with named readers come back that way when the item is deleted and added again`, () => eachEngine(kind, true, async (b) => {
      const others = kind === 'calendar' ? [{ id: 'keep', name: 'Standing meeting' }] : KEPT;
      const other: Item = { id: 'c2', name: 'Bob Example' };
      await b.sync([A, other, ...others]);
      const [mine, named] = [b.slug(A), b.slug(other)];
      await b.remember(mine, 'FIRST');
      await b.remember(named, 'OTHER');
      await b.edit(mine, (content) => (content.includes('visibility: private') ? content : content.replace(/^---\n/, '---\nvisibility: private\n')));
      await b.edit(named, (content) => content.replace(/^---\n/, '---\nreadable_by:\n  - alice\n'));
      const facts = (await b.memory(mine)).facts.map((f) => f.fact);
      for (const note of [undefined, 'Changed while it was away']) {
        expect((await b.sync(others)).failed).toBe(0);
        expect([await b.slugsOf('c1'), await b.slugsOf('c2')]).toEqual([[], []]);
        const changed = note ? { note } : {};
        expect((await b.sync([{ ...A, ...changed }, { ...other, ...changed }, ...others])).failed).toBe(0);
        expect([await b.slugsOf('c1'), await b.slugsOf('c2')]).toEqual([[mine], [named]]);
        const page = await b.engine.getPage(mine, { sourceId: b.sourceId });
        expect(page?.frontmatter?.visibility).toBe('private');
        if (note) expect(page?.compiled_truth).toContain(note);
        expect((await b.engine.getPage(named, { sourceId: b.sourceId }))?.frontmatter?.readable_by).toEqual(['alice']);
        expect((await b.memory(mine)).facts.map((f) => f.fact)).toEqual(facts);
        await expectHiddenRemotely(b, [mine], 'FIRST');
        await expectHiddenRemotely(b, [named], 'OTHER');
      }
    }), TIMEOUT);

    test(`${kind}: a private page a sync deleted comes back to its own name after its receipt was compacted`, () => eachEngine(kind, true, async (b) => {
      const others = kind === 'calendar' ? [{ id: 'keep', name: 'Standing meeting' }] : KEPT;
      await b.sync([A, ...others]);
      const slug = b.slug(A);
      await b.edit(slug, (content) => (content.includes('visibility: private') ? content : content.replace(/^---\n/, '---\nvisibility: private\n')));
      for (const name of ['Alice Chen', 'Alice Third']) {
        await b.sync(others);
        const [receipt] = await b.engine.executeRaw<{ id: string; principal_kind: never; principal_id: string }>(`SELECT id, principal_kind, principal_id FROM persistence_requests
          WHERE source_id = $1 AND slug = $2 AND intent->>'kind' = 'connector_v2_delete' AND state = 'committed' ORDER BY sequence DESC LIMIT 1`, [b.sourceId, slug]);
        expect(await compactReceipt(b.engine, receipt!)).toHaveProperty('freed_bytes');
        expect((await b.sync([{ ...A, name, note: 'Restricted words' }, ...others])).failed).toBe(0);
        expect(await b.slugsOf('c1')).toEqual([slug]);
        expect(await readableRemotely(b, 'c1', 'Restricted words')).toEqual([]);
      }
    }), TIMEOUT);

    test(`${kind}: a private page someone deleted after a rename comes back when its item is still called that, and gives a page as private under another name`, () => eachEngine(kind, true, async (b) => {
      const others = kind === 'calendar' ? [{ id: 'keep', name: 'Standing meeting' }] : KEPT;
      const renamed = { ...A, name: 'Alice Chen', note: 'Restricted words' };
      await b.sync([A, ...others]);
      await b.sync([renamed, ...others]);
      const slug = b.slug(A);
      await b.edit(slug, (content) => (content.includes('visibility: private') ? content : content.replace(/^---\n/, '---\nvisibility: private\n')));
      await deletePage(b, slug);
      expect((await b.sync([{ ...renamed }, ...others].reverse())).failed).toBe(0);
      expect((await b.sync([{ ...renamed, note: 'Restricted words, changed' }, ...others])).failed).toBe(0);
      expect(await b.slugsOf('c1')).toEqual([slug]);
      expect(await readableRemotely(b, 'c1', 'Restricted words')).toEqual([]);
      await deletePage(b, slug);
      const third = { ...renamed, name: 'Alice Third', note: 'Restricted words, again' };
      expect((await b.sync([third, ...others])).failed).toBe(0);
      expect(await b.slugsOf('c1')).toEqual([b.slug(third)]);
      expect((await b.engine.getPage(b.slug(third), { sourceId: b.sourceId }))?.compiled_truth).toContain('Restricted words, again');
      expect(await readableRemotely(b, 'c1', 'Restricted words')).toEqual([]);
    }), TIMEOUT);

    test(`${kind}: what was added to a page someone deleted after a rename stays hidden when its item gets its first name back`, () => eachEngine(kind, true, async (b) => {
      const others = kind === 'calendar' ? [{ id: 'keep', name: 'Standing meeting' }] : KEPT;
      await b.sync([A, ...others]);
      await b.sync([{ ...A, name: 'Alice Chen' }, ...others]);
      const slug = b.slug(A);
      await b.remember(slug, 'FIRST');
      const before = await b.memory(slug);
      await deletePage(b, slug);
      for (const note of ['Back', 'Back again']) {
        const run = await b.sync([{ ...A, note }, ...others]);
        expect(run.failed).toBe(0);
        const live = await b.slugsOf('c1');
        expect([live.length, live[0]!.startsWith(`${slug}-`)]).toEqual([1, true]);
        await expectHiddenRemotely(b, [slug, live[0]!], 'FIRST');
        expect((await b.memory(live[0]!)).facts).toEqual([]);
      }
      await restore(b, slug);
      for (const part of ['takes', 'tags', 'timeline'] as const) expect([part, (await b.memory(slug))[part]]).toEqual([part, before[part]]);
    }), TIMEOUT);

    test(`${kind}: a purge of the name an item now has upstream refuses no sync`, () => eachEngine(kind, true, async (b) => {
      const renamed = { ...A, name: 'Alice Chen' };
      await b.sync([A]);
      await b.remember(b.slug(A), 'FIRST');
      const before = await b.memory(b.slug(A));
      const other = b.slug(renamed);
      const got = await b.op('get_page', { slug: b.slug(A), include_content: true });
      const put = await b.must('put_page', { slug: other, content: String(got.body.content) });
      await b.must('delete_page', { slug: other, purge: true, expected_revision: (await b.engine.readPageSnapshot(other, { sourceId: b.sourceId }))!.revision ?? put.revision });
      for (const note of [undefined, 'Changed once', 'Changed twice']) {
        const run = await b.sync([{ ...renamed, ...(note ? { note } : {}) }]);
        expect(run.failed).toBe(0);
        expect(run.status).not.toBe('partial');
        expect(await b.slugsOf('c1')).toEqual([b.slug(A)]);
        const page = await b.engine.getPage(b.slug(A), { sourceId: b.sourceId });
        expect(page?.title).toBe('Alice Chen');
        if (note) expect(page?.compiled_truth).toContain(note);
        expect(await b.memory(b.slug(A))).toEqual(before);
      }
    }), TIMEOUT);
  }
});

describe('unmanaged brain only', () => {
  for (const kind of ['calendar', 'google'] as const) {
    test(`${kind}: a comment someone wrote in the frontmatter of the page's file is never lost to an update or a rename`, () => eachEngine(kind, false, async (b) => {
      await b.sync([A]);
      const file = join(b.dir, `${b.slug(A)}.md`);
      const plain = readFileSync(file, 'utf8');
      const edited = plain.replace('\n', '\n# Remember the umbrella on Thursday.\n');
      writeFileSync(file, edited);
      const renamed = { ...A, name: 'Alice Chen', day: 3 };
      for (const step of [renamed, { ...A, note: 'Changed' }]) {
        const { log } = await b.sync([step]);
        expect(readFileSync(file, 'utf8')).toBe(edited);
        expect(log).toContain("has a comment or a field that gbrain can't keep");
      }
      writeFileSync(file, plain);
      expect((await b.sync([renamed])).failed).toBe(0);
      expect(readFileSync(file, 'utf8')).toContain('Alice Chen');
    }), TIMEOUT);
  }

  test('apple: a contact deleted and added again under another name gets a new page, and the deleted one keeps everything and restores', () => eachEngine('apple', false, async (b) => {
    await b.sync([A, ...KEPT]);
    const slug = b.slug(A);
    await b.remember(slug, 'FIRST');
    await b.edit(slug, (content) => content.replace(/^---\n/, '---\nreadable_by: [alice]\n'));
    expect((await b.sync(KEPT)).failed).toBe(0);
    const deleted = async () => (await b.engine.readPageSnapshot(slug, { sourceId: b.sourceId, includeDeleted: true }))!.page;
    const before = await deleted();
    const renamed = { ...A, name: 'Alice Chen' };
    for (const note of [undefined, 'Changed']) {
      const run = await b.sync([{ ...renamed, ...(note ? { note } : {}) }, ...KEPT]);
      expect([run.failed, await b.slugsOf('c1')]).toEqual([0, [b.slug(renamed)]]);
      expect(run.log).toContain(`1 deleted page(s) hold notes for items that now have another page: ${slug}.`);
      expect(await deleted()).toEqual(before);
    }
    await restore(b, slug);
    const page = await b.engine.getPage(slug, { sourceId: b.sourceId });
    expect([page?.title, page?.frontmatter?.readable_by]).toEqual([A.name, ['alice']]);
    for (const part of ['gbrain:facts:begin', 'gbrain:takes:begin']) expect(page?.compiled_truth).toContain(part);
  }), TIMEOUT);

  for (const kind of CONTACT_KINDS) {
    test(`${kind}: facts left by a removed contact never describe the next one with that name`, () => eachEngine(kind, false, async (b) => {
      await b.sync([HELD, ...KEPT]);
      const held = b.slug(HELD);
      await b.remember(held, 'OTHER');
      await b.engine.insertFact({ fact: 'OTHER was extracted.', entity_slug: held, source_session: connectorFactsSession(b.sourceId, held), source: 'sync:import', visibility: 'private' }, { source_id: b.sourceId });
      const left = await b.memory(held);
      await b.sync(KEPT);
      const run = await b.sync([{ id: 'c3', name: HELD.name }, ...KEPT]);
      expect(run.failed).toBe(0);
      const [added] = await b.slugsOf('c3');
      expect(added).toStartWith(`${held}-`);
      expect(run.log).toContain(kind === 'google' ? `gbrain recall ${held} --source ${b.sourceId}` : `gbrain restore ${held} --source-id ${b.sourceId}`);
      expect((await b.memory(added!)).facts).toEqual([]);
      const still = (await b.memory(held)).facts.map((f) => f.fact);
      for (const { fact } of left.facts) if (fact !== 'OTHER was extracted.' || kind === 'google') expect(still).toContain(fact);
      if (kind === 'apple') expect(still).not.toContain('OTHER was extracted.');
      expect(JSON.stringify((await b.op('recall', { entity: added! })).body)).not.toContain('OTHER');
    }), TIMEOUT);
  }

  test('google: with files off, a rename keeps the page and everything on it', () => eachEngine('google', false, async (b) => {
    await b.engine.setConfig('sync.write_through', 'false');
    _resetWriteThroughCacheForTest();
    await b.sync([A]);
    await b.remember(b.slug(A), 'FIRST');
    const before = await b.memory(b.slug(A));
    for (const name of ['Alice Chen', 'Alice Third']) {
      expect((await b.sync([{ ...A, name }])).failed).toBe(0);
      expect(await b.slugsOf('c1')).toEqual([b.slug(A)]);
      expect(await b.memory(b.slug(A))).toEqual(before);
      expect(existsSync(join(b.dir, `${b.slug(A)}.md`))).toBe(false);
    }
  }), TIMEOUT);

  test('google: a stored page and a file that name different contacts are both left as they are', () => eachEngine('google', false, async (b) => {
    await b.sync([A]);
    const file = join(b.dir, `${b.slug(A)}.md`);
    for (const id of ['"people/c2"', "'people/c2'", 'people/c2']) {
      const other = `---\ntype: person\ntitle: Alice Example\ngoogle_contact_id: ${id}\n---\n# Alice Example\n\nThe other contact.\n`;
      writeFileSync(file, other);
      const before = await b.engine.getPage(b.slug(A), { sourceId: b.sourceId });
      expect((await b.sync([{ ...A, name: `Alice ${id.length}` }])).failed).toBe(1);
      expect((await b.engine.getPage(b.slug(A), { sourceId: b.sourceId }))?.compiled_truth).toBe(before!.compiled_truth);
      expect(readFileSync(file, 'utf8')).toBe(other);
    }
  }), TIMEOUT);

  test('calendar: a tag whose file was written without it, or stored before tags said who added them, stops no update', () => eachEngine('calendar', false, async (b) => {
    const slug = b.slug(A);
    await b.sync([A]);
    await b.must('add_tag', { slug, tag: 'old-tag' });
    await b.engine.executeRaw(`UPDATE tags SET tag_source = NULL WHERE tag = 'old-tag'`);
    for (const note of ['one', 'two', 'three']) {
      expect((await b.sync([{ ...A, note }])).failed).toBe(0);
      expect((await b.memory(slug)).tags).toEqual([{ tag: 'old-tag', tag_source: 'added' }]);
      const file = join(b.dir, `${slug}.md`);
      if (note === 'one') {
        await b.engine.executeRaw('DELETE FROM page_versions WHERE page_id IN (SELECT id FROM pages WHERE source_id = $1)', [b.sourceId]);
        writeFileSync(file, readFileSync(file, 'utf8').replace(/^tags:\n(?:\s*- .*\n)+/m, ''));
        expect(readFileSync(file, 'utf8')).not.toContain('old-tag');
      }
    }
  }), TIMEOUT);
});

for (const backend of testBackends()) {
  test(`[${backend}] strict Git: a renamed private contact reaches no file, and a renamed shared one keeps its file and its additions`, () =>
    withEnv({ CONNECTOR_TEST_TOKEN: 'local' }, () => managedBrain(async ({ engine, root }) => {
      await strictSource(engine);
      const b = await openBrain(engine, 'default', root, 'google', true, null, googleConfig('google'));
      const [secret, shared]: Item[] = [{ id: 'p1', name: 'Private Alice' }, { id: 'p2', name: 'Public Bob' }];
      await b.sync([secret!, shared!]);
      await b.remember(b.slug(secret!), 'SECRET');
      await b.remember(b.slug(shared!), 'SHARED');
      await b.edit(b.slug(secret!), (content) => content.replace(/^---\n/, '---\nvisibility: private\n'));
      const before = [await b.memory(b.slug(secret!)), await b.memory(b.slug(shared!))];
      for (const name of ['Renamed', 'Again']) {
        expect((await b.sync([{ ...secret!, name: `Private ${name}` }, { ...shared!, name: `Public ${name}` }])).failed).toBe(0);
        expect([await b.memory(b.slug(secret!)), await b.memory(b.slug(shared!))]).toEqual(before);
        for (const slug of [b.slug(secret!), `people/private-${name.toLowerCase()}`, `people/public-${name.toLowerCase()}`]) expect(existsSync(join(root, `${slug}.md`))).toBe(false);
        const text = readFileSync(join(root, `${b.slug(shared!)}.md`), 'utf8');
        for (const part of [`Public ${name}`, 'gbrain:facts:begin', 'gbrain:takes:begin', 'shared-tag']) expect(text).toContain(part);
      }
      const history = Bun.spawnSync(['git', '-C', root, 'log', '-p', '--all']).stdout.toString();
      expect(history).not.toContain('Private Renamed');
    }, {
      databaseUrl: backend === 'postgres' ? requirePostgresTestDatabase() : undefined,
      setup: async ({ engine, root }) => {
        mkdirSync(root, { recursive: true });
        initStrictCheckout(root);
        await engine.executeRaw("UPDATE sources SET config = $1::text::jsonb WHERE id = 'default'", [JSON.stringify(googleConfig('google'))]);
      },
    })), TIMEOUT);
}
