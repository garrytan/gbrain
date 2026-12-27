/**
 * What the brain holds about an email thread, an event or a contact (facts, tags, dated entries, takes) goes along when the
 * item's page gets another address, and what was taken back stays away. Managed writes on and off. PGLite, and PostgreSQL
 * when DATABASE_URL is set. Synthetic data only, no network.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runSources } from '../src/commands/sources.ts';
import { enableBeliefLedger } from '../src/core/belief/coverage.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { parseGoogleSourceConfig, runGoogleSync } from '../src/core/google/google-source.ts';
import { GBrainOAuthProvider } from '../src/core/oauth-provider.ts';
import { connectorFenceRefusal } from '../src/core/persistence/connector-sync.ts';
import { maintenanceAttribution } from '../src/core/persistence/attribution.ts';
import { withCoordinatedWrite } from '../src/core/persistence/context.ts';
import { claimWorktree } from '../src/core/persistence/ownership.ts';
import { purgeDeletedPagesCoordinated } from '../src/core/persistence/purge-deleted.ts';
import { hideGonePages } from '../src/core/persistence/sync-delete-tombstones.ts';
import { disposePersistenceConsumer, waitForWrites } from '../src/core/persistence/service.ts';
import { sqlQueryForEngine } from '../src/core/sql-query.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { connectTemplateBrain } from './helpers/brain-template.ts';
import { googleConfig, json, options, settleConnectorWrites, withGoogleAccount } from './helpers/connector-fixture.ts';
import { addThread, fakeGmail, gmailFetch } from './helpers/connector-holds-fixture.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const HOUR = 3_600_000;
const NOW = Math.floor(Date.now() / 1000) * 1000;
const OWNER = 'owner@example.invalid';

/** One item of the provider: `say` changes its text, `gone` deletes it or brings it back, `move` gives its page another address, and the first one again when called twice. */
interface Item { services: string; fetch: (url: string) => Promise<Response>; say(text: string): void; move(): void; gone?(gone: boolean): void }

const items: Record<string, () => Item> = {
  gmail: () => {
    const fake = fakeGmail(OWNER);
    const id = '19bb0000000c0001';
    let edits = 0;
    addThread(fake, id, NOW - 72 * HOUR, 'The first message.', 'Alpha planning');
    const thread = fake.threads.get(id)!;
    const changed = () => { fake.profileHistoryId = String(100 + ++edits * 10); fake.historyResponseId = String(Number(fake.profileHistoryId) + 5); fake.history = [id]; };
    return { services: 'gmail', fetch: gmailFetch(fake) as never,
      say: text => { thread.messages.push({ ...thread.messages[0]!, id: `19bb0000000c1${String(thread.messages.length).padStart(3, '0')}`, ms: NOW - 48 * HOUR + edits * HOUR, body: text }); changed(); },
      move: () => { thread.messages[0]!.subject = thread.messages[0]!.subject === 'Beta planning' ? 'Alpha planning' : 'Beta planning'; changed(); } };
  },
  calendar: () => {
    let edits = 0, day = 1;
    const event: Record<string, unknown> = { id: 'evt00000000000001', status: 'confirmed', summary: 'Alpha review', organizer: { email: OWNER } };
    const at = () => Object.assign(event, { start: { dateTime: new Date(NOW + day * 24 * HOUR).toISOString() }, end: { dateTime: new Date(NOW + day * 24 * HOUR + HOUR).toISOString() },
      etag: String(++edits), updated: new Date(NOW + edits * HOUR).toISOString() });
    at();
    return { services: 'calendar', fetch: async () => json({ items: [event], nextSyncToken: `next-${edits}` }),
      say: text => { event.description = text; at(); }, move: () => { day = 4 - day; at(); }, gone: gone => { event.status = gone ? 'cancelled' : 'confirmed'; at(); } };
  },
  contacts: () => {
    const contact: Record<string, unknown> = { resourceName: 'people/c1', names: [{ displayName: 'Bob Example' }], emailAddresses: [{ value: 'bob@example.invalid' }] };
    let moved = false;
    return { services: 'contacts', fetch: async url => json(new URL(url).pathname.endsWith('/people/me/connections') ? { connections: [contact], nextSyncToken: 'next' } : { contactGroups: [] }),
      say: text => { contact.organizations = [{ name: text }]; }, move: () => { moved = !moved; contact.names = [{ displayName: moved ? 'Bob Sample' : 'Bob Example' }]; },
      gone: gone => { contact.metadata = { deleted: gone }; } };
  },
};

for (const backend of testBackends()) describe(`what the brain holds about a Google item goes along with its page [${backend}]`, () => {
  let engine: BrainEngine;
  let home: string;
  let close: () => Promise<void>;
  let n = 0;
  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), 'gbrain-moved-item-'));
    if (backend === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { engine = await connectTemplateBrain(join(home, 'database')); close = () => engine.disconnect(); }
  }, 180_000);
  afterAll(async () => { await disposePersistenceConsumer(engine); await close(); rmSync(home, { recursive: true, force: true }); });

  async function start(item: Item, managed: boolean) {
    const id = `moved-item-${++n}`;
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
    const quietly = async <T>(work: () => Promise<T>): Promise<T> => {
      const error = console.error;
      console.error = () => {};
      try { return await withEnv({ GBRAIN_HOME: home, CONNECTOR_TEST_TOKEN: 'synthetic' }, work); } finally { console.error = error; }
    };
    const page = async () => {
      const rows = await engine.executeRaw<{ id: number; slug: string }>('SELECT id, slug FROM pages WHERE source_id=$1 AND deleted_at IS NULL', [id]);
      expect(rows).toHaveLength(1);
      return rows[0]!;
    };
    const settle = async () => { await waitForWrites(engine, await engine.executeRaw('SELECT * FROM persistence_requests WHERE source_id=$1', [id]), { engine: engine.kind }); };
    const sync = (change: () => void, live = page, refusals = false) => quietly(async () => {
      change();
      await runGoogleSync(engine, id, parseGoogleSourceConfig(config, dir), { ...options, sourceId: id } as never, withGoogleAccount(item.fetch as never, OWNER));
      if (managed) await (refusals ? settle() : settleConnectorWrites(engine, id));
      return live();
    });
    const minted = await mintLegacyToken(engine, { name: `agent-example-${n}`, scopes: ['read', 'write'], takesHolders: ['world'], sourceGrant: [id] });
    const oauth = new GBrainOAuthProvider({ sql: sqlQueryForEngine(engine), transaction: fn => engine.transaction(tx => fn(sqlQueryForEngine(tx))) });
    const auth = await oauth.verifyAccessToken(minted.token);
    const call = (remote: boolean, name: string, params: Record<string, unknown>) => quietly(async () => {
      const result = await dispatchToolCall(engine, name, params, { remote, sourceId: id, config: { engine: engine.kind } as never,
        logger: { info() {}, warn() {}, error() {} }, ...(remote ? { transport: 'http', auth } : {}) } as never);
      const text = result.content.map(c => (c as { text?: string }).text ?? '').join('\n');
      expect(result.isError ? text : '').toBe('');
      return text;
    });
    const add = async (remote: boolean, name: string, params: Record<string, unknown>) => { await call(remote, name, { ...params, request_id: randomUUID() }); if (managed) await settleConnectorWrites(engine, id); };
    const facts = async (slug: string) => (await engine.executeRaw<{ fact: string }>(
      'SELECT fact FROM facts WHERE source_id=$1 AND COALESCE(source_markdown_slug, entity_slug)=$2 AND expired_at IS NULL ORDER BY fact', [id, slug])).map(row => row.fact);
    const tags = async (page: { id: number }) => (await engine.executeRaw<{ tag: string }>('SELECT tag FROM tags WHERE page_id=$1', [page.id])).map(row => row.tag);
    const timeline = async (page: { id: number }) => (await engine.executeRaw<{ summary: string }>('SELECT summary FROM timeline_entries WHERE page_id=$1', [page.id])).map(row => row.summary);
    const file = (slug: string) => { const path = join(dir, `${slug}.md`); return existsSync(path) ? readFileSync(path, 'utf8') : ''; };
    return { id, dir, quietly, sync, call, add, facts, tags, timeline, file };
  }

  const OPEN = 'The harbor trip starts on Friday', OWN = 'The spare key is under the blue pot', LATER = 'The ferry leaves at nine';
  const ENTRY = 'Met at the harbor office';
  const TABLES = `## Facts

<!--- gbrain:facts:begin -->
| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |
|---|-------|------|------------|------------|------------|------------|-------------|--------|---------|
| 1 | Prefers the window seat | preference | 1.0 | world | medium | 2026-01-20 |  | a call |  |
<!--- gbrain:facts:end -->

## Takes

<!--- gbrain:takes:begin -->
| # | claim | kind | who | weight | since | source |
|---|-------|------|-----|--------|-------|--------|
| 1 | The harbor plan will hold | take | world | 0.7 | 2026-01-20 | a call |
<!--- gbrain:takes:end -->`;

  for (const [name, make] of Object.entries(items)) for (const managed of [true, false]) describe(`${name}, managed writes ${managed ? 'on' : 'off'}`, () => {
    if (!managed) test('a sync stopped before the earlier page is hidden leaves one page after the next sync, with everything on it', async () => {
      const item = make();
      const s = await start(item, managed);
      const first = await s.sync(() => item.say('zebracorn one'));
      await s.add(false, 'remember', { fact: OPEN, entity: first.slug, provenance: 'a call' });
      await s.add(false, 'add_tag', { slug: first.slug, tag: 'harbor' });
      await s.add(false, 'add_timeline_entry', { slug: first.slug, date: '2026-01-20', summary: ENTRY });
      const { transaction, executeRaw } = engine;
      const stopped = () => { if (/hideGonePages/.test(new Error().stack!)) throw new Error('stopped'); };
      engine.transaction = async function (this: BrainEngine, ...args: never[]) { stopped(); return (transaction as Function).apply(this, args); } as never;
      engine.executeRaw = async function (this: BrainEngine, ...args: never[]) { stopped(); return (executeRaw as Function).apply(this, args); } as never;
      try { await s.sync(item.move, async () => first).catch(() => {}); } finally { Object.assign(engine, { transaction, executeRaw }); }
      expect(await engine.executeRaw('SELECT 1 FROM pages WHERE source_id=$1 AND deleted_at IS NULL', [s.id])).toHaveLength(2);

      for (const text of ['zebracorn two', 'zebracorn three']) {
        const second = await s.sync(() => item.say(text));
        expect(second.slug).not.toBe(first.slug);
        expect(await s.facts(second.slug)).toEqual([OPEN]);
        expect(await s.tags(second)).toContain('harbor');
        expect(await s.timeline(second)).toEqual([ENTRY]);
        expect(s.file(second.slug)).toContain(text);
      }
    }, 60_000);

    for (const remote of [true, false]) test(`facts, tags and dated entries added ${remote ? 'over a connection' : 'on this machine'} go there and back once, and later changes still arrive`, async () => {
      const item = make();
      const s = await start(item, managed);
      const first = await s.sync(() => item.say('zebracorn one'));
      await s.add(remote, 'remember', { fact: OPEN, entity: first.slug, provenance: 'a call' });
      await s.add(false, 'remember', { fact: OWN, entity: first.slug, provenance: 'a call', visibility: 'private' });
      await s.add(remote, 'add_tag', { slug: first.slug, tag: 'harbor' });
      await s.add(remote, 'add_timeline_entry', { slug: first.slug, date: '2026-01-20', summary: ENTRY });
      const check = async (page: { id: number; slug: string }, facts: string[]) => {
        expect(await s.facts(page.slug)).toEqual([...facts].sort());
        expect(await s.tags(page)).toContain('harbor');
        expect(await s.timeline(page)).toEqual([ENTRY]);
        const own = await s.call(false, 'recall', { entity: page.slug }), other = await s.call(true, 'recall', { entity: page.slug });
        for (const fact of facts) expect(own).toContain(fact);
        for (const fact of facts.filter(fact => fact !== OWN)) expect(other).toContain(fact);
        expect(other).not.toContain(OWN);
      };
      await check(first, [OPEN, OWN]);

      const second = await s.sync(item.move);
      expect(second.slug).not.toBe(first.slug);
      await check(second, [OPEN, OWN]);
      const text = s.file(second.slug);
      for (const said of ['harbor', ENTRY]) expect(text).toContain(said);

      await s.add(remote, 'remember', { fact: LATER, entity: second.slug, provenance: 'a call' });
      const [open] = await engine.executeRaw<{ id: number }>('SELECT id FROM facts WHERE source_id=$1 AND fact=$2 AND expired_at IS NULL', [s.id, OPEN]);
      await s.add(false, 'forget_fact', { id: Number(open!.id) });
      await check(second, [OWN, LATER]);

      const back = await s.sync(item.move);
      expect(back.slug).toBe(first.slug);
      await check(back, [OWN, LATER]);

      const purged = await s.quietly(() => purgeDeletedPagesCoordinated(engine, 0));
      expect(purged.blocked).toEqual([]);
      expect(purged.slugs).toContain(second.slug);
      expect(await engine.executeRaw('SELECT id FROM pages WHERE source_id=$1', [s.id])).toEqual([{ id: back.id }]);
      await check(back, [OWN, LATER]);
      const last = await s.sync(() => item.say('zebracorn two'));
      expect(last).toEqual(back);
      expect((await engine.getPage(last.slug, { sourceId: s.id }))!.compiled_truth).toContain('zebracorn two');
      await check(last, [OWN, LATER]);
    }, 90_000);

    test('a page only its owner may read stays that way, with everything it holds, also with the belief ledger on', async () => {
      const item = make();
      const s = await start(item, managed);
      const first = await s.sync(() => item.say('zebracorn one'));
      await s.quietly(() => enableBeliefLedger(engine, s.id));
      const read = JSON.parse(await s.call(false, 'get_page', { slug: first.slug, include_content: true })) as { revision: string; content: string };
      await s.add(false, 'put_page', { slug: first.slug, expected_revision: read.revision, content: `${read.content.replace('---\n', '---\nvisibility: private\n').trimEnd()}\n\n${TABLES}\n` });
      await s.add(false, 'remember', { fact: OPEN, entity: first.slug, provenance: 'a call' });
      const takes = async (page: { id: number }) => (await engine.executeRaw<{ claim: string }>('SELECT claim FROM takes WHERE page_id=$1 AND active', [page.id])).map(row => row.claim);
      const before = { facts: await s.facts(first.slug), takes: await takes(first) };
      expect(before.facts).toContain(OPEN);
      const second = await s.sync(item.move);
      expect(second.slug).not.toBe(first.slug);
      expect({ facts: await s.facts(second.slug), takes: await takes(second) }).toEqual(before);
      for (const row of ['Prefers the window seat', 'The harbor plan will hold']) expect(s.file(second.slug).split(row)).toHaveLength(2);
      expect(await s.call(false, 'recall', { entity: second.slug })).toContain(OPEN);
      for (const { slug } of [first, second]) expect(await s.call(true, 'recall', { entity: slug })).not.toContain(OPEN);
    }, 60_000);

    test('a take added after a dated entry, whose table stands below the timeline, goes along and stops no sync', async () => {
      const item = make();
      const s = await start(item, managed);
      const first = await s.sync(() => item.say('zebracorn one'));
      await s.add(false, 'add_timeline_entry', { slug: first.slug, date: '2026-01-20', summary: ENTRY });
      await s.add(false, 'takes_add', { slug: first.slug, claim: OPEN, kind: 'take', holder: 'world' });
      expect((await engine.getPage(first.slug, { sourceId: s.id }))!.timeline).toContain(OPEN);
      const second = await s.sync(item.move);
      expect(second.slug).not.toBe(first.slug);
      for (const change of [() => {}, () => item.say('zebracorn two')]) {
        expect(await s.sync(change)).toEqual(second);
        expect(await s.timeline(second)).toEqual([ENTRY]);
        expect((await engine.executeRaw<{ claim: string }>('SELECT claim FROM takes WHERE page_id=$1 AND active', [second.id])).map(row => row.claim)).toEqual([OPEN]);
        expect(s.file(second.slug).split(OPEN)).toHaveLength(2);
      }
      expect((await engine.getPage(second.slug, { sourceId: s.id }))!.compiled_truth).toContain('zebracorn two');
    }, 60_000);

    if (!managed) test('an item with a tag: every later change arrives, at its first name and at the new one', async () => {
      const item = make();
      const s = await start(item, managed);
      const first = await s.sync(() => item.say('zebracorn one'));
      await s.add(false, 'add_tag', { slug: first.slug, tag: 'harbor' });
      for (const [move, texts] of [[() => {}, ['zebracorn two', 'zebracorn three', 'zebracorn four']], [item.move, ['zebracorn five', 'zebracorn six', 'zebracorn seven']]] as const) {
        const live = await s.sync(move);
        for (const text of texts) {
          expect(await s.sync(() => item.say(text))).toEqual(live);
          expect(s.file(live.slug)).toContain(text);
          expect(await s.tags(live)).toEqual(['harbor']);
        }
      }
      const second = await s.sync(() => {});
      expect(second.slug).not.toBe(first.slug);
      await s.add(false, 'remove_tag', { slug: second.slug, tag: 'harbor' });
      await s.sync(() => item.say('zebracorn eight'));
      expect(await s.tags(second)).toEqual([]);
      expect(s.file(second.slug)).toContain('zebracorn eight');
      expect(s.file(second.slug)).not.toContain('harbor');
    }, 60_000);

    if (make().gone) test('an item that was deleted and comes back brings such a table along', async () => {
      const item = make();
      const s = await start(item, managed);
      const first = await s.sync(() => item.say('zebracorn one'));
      await s.add(false, 'add_timeline_entry', { slug: first.slug, date: '2026-01-20', summary: ENTRY });
      await s.add(false, 'takes_add', { slug: first.slug, claim: OPEN, kind: 'take', holder: 'world' });
      await s.sync(() => item.gone!(true), async () => first);
      expect(await engine.getPage(first.slug, { sourceId: s.id })).toBeNull();
      const back = await s.sync(() => { item.gone!(false); item.say('zebracorn two'); });
      expect(back.slug).toBe(first.slug);
      const stored = (await engine.getPage(back.slug, { sourceId: s.id }))!;
      expect(stored.compiled_truth).toContain('zebracorn two');
      expect(stored.compiled_truth).toContain(OPEN);
      expect(stored.timeline).toContain(ENTRY);
    }, 60_000);

    if (managed && make().gone) test.each(name === 'calendar' ? [false, true] : [false])('an item that comes back to tables nobody can read stays refused on one receipt (page stored in segments: %s)', async long => {
      const item = make();
      const s = await start(item, managed);
      const first = await s.sync(() => item.say(long ? 'zebracorn one. '.repeat(100_000) : 'zebracorn one'));
      const read = { revision: (await engine.readPageSnapshot(first.slug, { sourceId: s.id }))!.revision, content: s.file(first.slug) };
      const takes = TABLES.slice(TABLES.indexOf('## Takes'));
      await s.add(false, 'put_page', { slug: first.slug, expected_revision: read.revision, content: `${read.content.trimEnd()}\n\n${takes}\n\n<!-- timeline -->\n\n- **2026-01-20** | ${ENTRY}\n\n${takes.replace('harbor plan', 'ferry plan')}\n` });
      expect(await engine.executeRaw('SELECT body_storage FROM pages WHERE id=$1', [first.id])).toEqual([{ body_storage: long ? 'segmented' : 'inline' }]);
      await s.sync(() => item.gone!(true), async () => first);
      const refused = () => engine.executeRaw("SELECT 1 FROM persistence_requests WHERE source_id=$1 AND state='failed'", [s.id]);
      item.gone!(false);
      for (let run = 0; run < 3; run++) {
        await expect(s.sync(() => {}, async () => first, true)).rejects.toMatchObject({ code: 'connector_fence_below_timeline' });
        expect(await refused()).toHaveLength(1);
      }
    }, 60_000);

    test('tables that cannot be read keep their page, and no sync stops', async () => {
      const item = make();
      const s = await start(item, managed);
      const first = await s.sync(() => item.say('zebracorn one'));
      const read = JSON.parse(await s.call(false, 'get_page', { slug: first.slug, include_content: true })) as { revision: string; content: string };
      const takes = TABLES.slice(TABLES.indexOf('## Takes'));
      await s.add(false, 'put_page', { slug: first.slug, expected_revision: read.revision, content: `${read.content.trimEnd()}\n\n${takes}\n\n<!-- timeline -->\n\n- **2026-01-20** | ${ENTRY}\n\n${takes.replace('harbor plan', 'ferry plan')}\n` });
      const live = async () => (await engine.executeRaw<{ id: number; slug: string }>('SELECT id, slug FROM pages WHERE source_id=$1 AND deleted_at IS NULL AND id<>$2', [s.id, first.id]))[0]!;
      const second = await s.sync(item.move, live);
      expect(second.slug).not.toBe(first.slug);
      const kept = (await engine.getPage(first.slug, { sourceId: s.id }))!;
      expect([kept.compiled_truth.includes('The harbor plan will hold'), kept.timeline!.includes('The ferry plan will hold')]).toEqual([true, true]);
      await s.sync(() => item.say('zebracorn two'), live);
      expect((await engine.getPage(second.slug, { sourceId: s.id }))!.compiled_truth).toContain('zebracorn two');
    }, 60_000);

    if (managed) test('a sync that earlier runs stopped over such a table goes on by itself, and a held item after retry-held', async () => {
      const item = make();
      const s = await start(item, managed);
      const first = await s.sync(() => item.say('zebracorn one'));
      await s.add(false, 'add_timeline_entry', { slug: first.slug, date: '2026-01-20', summary: ENTRY });
      await s.add(false, 'takes_add', { slug: first.slug, claim: OPEN, kind: 'take', holder: 'world' });
      let left = first;
      const refused = () => engine.executeRaw<{ request_id: string }>("SELECT request_id FROM persistence_requests WHERE source_id=$1 AND state='failed' AND error_code='connector_fence_below_timeline'", [s.id]);
      const stop = async (change: () => void) => {
        const read = engine.getPage;
        engine.getPage = (async (slug, opts) => {
          if (slug === left.slug && new Error().stack!.includes('pageItemLeaves')) throw connectorFenceRefusal(s.id, slug, 'an earlier version');
          return read.call(engine, slug, opts);
        }) as typeof read;
        try { await s.sync(change, async () => left, true).catch(error => expect(error).toMatchObject({ code: 'connector_fence_below_timeline' })); } finally { engine.getPage = read; }
      };
      for (const runs of [1, 3]) {
        const before = (await refused()).length;
        await stop(item.move);
        for (let run = 1; run < runs; run++) await stop(() => {});
        expect((await refused()).length).toBeGreaterThan(before);
        if (runs === 3) await s.quietly(() => runSources(engine, ['retry-held', s.id]));
        const now = await s.sync(() => {}, undefined, true);
        expect(now.slug).not.toBe(left.slug);
        expect(await s.timeline(now)).toEqual([ENTRY]);
        expect((await engine.executeRaw<{ claim: string }>('SELECT claim FROM takes WHERE page_id=$1 AND active', [now.id])).map(row => row.claim)).toEqual([OPEN]);
        left = now;
      }
    }, 90_000);

    for (const inText of [true, false]) test(`two pages of one item keep every fact: ${inText ? 'facts in their text stay with each page' : 'other facts come together on the one that stays'}`, async () => {
      const item = make();
      const s = await start(item, managed);
      const first = await s.sync(() => item.say('zebracorn one'));
      const second = await s.sync(item.move), text = s.file(second.slug);
      await s.sync(item.move);
      if (!managed) writeFileSync(join(s.dir, `${second.slug}.md`), text);
      const [gone] = await engine.executeRaw<{ revision: string }>('SELECT knowledge_revision AS revision FROM pages WHERE id=$1', [second.id]);
      await s.add(false, 'restore_page', { slug: second.slug, expected_revision: gone!.revision });
      const note = async (slug: string, fact: string) => {
        if (!inText) return s.add(false, 'remember', { fact, entity: slug, provenance: 'a call' });
        const read = JSON.parse(await s.call(false, 'get_page', { slug, include_content: true })) as { revision: string; content: string };
        await s.add(false, 'put_page', { slug, expected_revision: read.revision, content: `${read.content.trimEnd()}\n\n${TABLES.replace('Prefers the window seat', fact)}\n` });
      };
      await note(first.slug, OPEN);
      await note(second.slug, LATER);
      const live = async () => (await engine.executeRaw<{ id: number; slug: string }>('SELECT id, slug FROM pages WHERE source_id=$1 AND deleted_at IS NULL ORDER BY id', [s.id]))[0]!;
      for (const move of [item.move, () => item.say('zebracorn two')]) {
        await s.sync(move, live);
        expect([await s.facts(first.slug), await s.facts(second.slug)]).toEqual(inText ? [[OPEN], [LATER]] : [[], [LATER, OPEN]]);
        expect(await engine.getPage(first.slug, { sourceId: s.id }) !== null).toBe(inText);
      }
    }, 60_000);

    test('a fact read from the page text alone goes along and outlives the old page, and nothing leaves for a page that is gone', async () => {
      const item = make();
      const s = await start(item, managed);
      const first = await s.sync(() => item.say('zebracorn one'));
      const extracted = (tx: BrainEngine) => tx.executeRaw(`INSERT INTO facts (source_id, fact, kind, source, context, source_session, visibility)
        VALUES ($1, $2, 'fact', 'mcp:put_page', $3 || ' — page extraction', 'put_page:' || $3, 'world')`, [s.id, OPEN, first.slug]);
      await engine.transaction(async tx => managed ? withCoordinatedWrite(tx, [s.id], () => extracted(tx), await maintenanceAttribution(tx)) : extracted(tx));
      if (!managed) {
        await expect(hideGonePages(engine, s.id, [first.slug], 'people/nobody-example')).rejects.toMatchObject({ code: 'revision_conflict' });
        expect(await engine.getPage(first.slug, { sourceId: s.id })).not.toBeNull();
      }
      await s.sync(item.move);
      await s.quietly(() => purgeDeletedPagesCoordinated(engine, 0));
      expect(await engine.executeRaw('SELECT id FROM facts WHERE source_id=$1 AND fact=$2 AND expired_at IS NULL', [s.id, OPEN])).toHaveLength(1);
    }, 60_000);

    test('a fact only its owner may read, though the page text says otherwise, is not shown under the new name', async () => {
      const item = make();
      const s = await start(item, managed);
      const first = await s.sync(() => item.say('zebracorn one'));
      const read = JSON.parse(await s.call(false, 'get_page', { slug: first.slug, include_content: true })) as { revision: string; content: string };
      await s.add(false, 'put_page', { slug: first.slug, expected_revision: read.revision, content: `${read.content.trimEnd()}\n\n${TABLES.replace('Prefers the window seat', OWN)}\n` });
      expect(await s.facts(first.slug)).toEqual([OWN]);
      const narrow = (tx: BrainEngine) => tx.executeRaw("UPDATE facts SET visibility='private' WHERE source_id=$1 AND fact=$2", [s.id, OWN]);
      await engine.transaction(async tx => managed ? withCoordinatedWrite(tx, [s.id], () => narrow(tx), await maintenanceAttribution(tx)) : narrow(tx));
      const second = await s.sync(item.move, async () => (await engine.executeRaw<{ id: number; slug: string }>('SELECT id, slug FROM pages WHERE source_id=$1 AND deleted_at IS NULL ORDER BY id DESC', [s.id]))[0]!);
      expect(second.slug).not.toBe(first.slug);
      for (const { slug } of [first, second]) {
        expect(await s.call(true, 'recall', { entity: slug })).not.toContain(OWN);
        expect(await s.call(true, 'get_page', { slug, include_content: true })).not.toContain(OWN);
      }
      expect(await s.facts(first.slug)).toEqual([OWN]);
    }, 60_000);

    test('the same when that fact was closed after a first move and the item goes back', async () => {
      const item = make();
      const s = await start(item, managed);
      const first = await s.sync(() => item.say('zebracorn one'));
      const read = JSON.parse(await s.call(false, 'get_page', { slug: first.slug, include_content: true })) as { revision: string; content: string };
      await s.add(false, 'put_page', { slug: first.slug, expected_revision: read.revision, content: `${read.content.trimEnd()}\n\n${TABLES.replace('Prefers the window seat', OWN)}\n` });
      const second = await s.sync(item.move);
      expect(await s.facts(second.slug)).toEqual([OWN]);
      const narrow = (tx: BrainEngine) => tx.executeRaw("UPDATE facts SET visibility='private' WHERE source_id=$1 AND fact=$2", [s.id, OWN]);
      await engine.transaction(async tx => managed ? withCoordinatedWrite(tx, [s.id], () => narrow(tx), await maintenanceAttribution(tx)) : narrow(tx));
      await s.sync(item.move, async () => first);
      expect(await engine.getPage(first.slug, { sourceId: s.id })).not.toBeNull();
      for (const { slug } of [first, second]) {
        expect(await s.call(true, 'recall', { entity: slug })).not.toContain(OWN);
        expect(await s.call(true, 'get_page', { slug, include_content: true })).not.toContain(OWN);
      }
      expect(await s.facts(second.slug)).toEqual([OWN]);
    }, 60_000);

    for (const difference of ['the other page keeps it for its owner', 'the other page has it struck out']) test(`two pages hold the same numbered fact, but ${difference}: both stay as they are`, async () => {
      const item = make();
      const s = await start(item, managed);
      const first = await s.sync(() => item.say('zebracorn one'));
      const second = await s.sync(item.move), text = s.file(second.slug);
      await s.sync(item.move);
      if (!managed) writeFileSync(join(s.dir, `${second.slug}.md`), text);
      const [gone] = await engine.executeRaw<{ revision: string }>('SELECT knowledge_revision AS revision FROM pages WHERE id=$1', [second.id]);
      await s.add(false, 'restore_page', { slug: second.slug, expected_revision: gone!.revision });
      const own = TABLES.replace('Prefers the window seat', OWN);
      for (const [slug, table] of [[first.slug, own], [second.slug, difference.includes('owner') ? own.replace('| 1.0 | world |', '| 1.0 | private |') : own.replace(OWN, `~~${OWN}~~`)]] as const) {
        const read = JSON.parse(await s.call(false, 'get_page', { slug, include_content: true })) as { revision: string; content: string };
        await s.add(false, 'put_page', { slug, expected_revision: read.revision, content: `${read.content.trimEnd()}\n\n${table}\n` });
      }
      const rows = () => engine.executeRaw('SELECT source_markdown_slug, fact, visibility, expired_at IS NULL AS active FROM facts WHERE source_id=$1 ORDER BY source_markdown_slug', [s.id]);
      const before = await rows();
      expect(before).toHaveLength(2);
      await s.sync(item.move, async () => second);
      expect(await rows()).toEqual(before);
      expect(await engine.getPage(first.slug, { sourceId: s.id })).not.toBeNull();
    }, 60_000);
  });
});
