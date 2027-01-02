/**
 * Somebody's own page about a contact or a meeting, beside or instead of the one a sync made, for Apple Contacts and Meetings. Google's
 * are in google-purged-item-stays-gone.test.ts.
 *
 * 1. Protects: a page that somebody wrote stays as it is when the item it names changes, is listed again or goes, and the item's news goes
 *    to a page of its own, which goes with the item, also when its owner wrote on it or nobody noted who made it.
 * 2. Fails when: a sync writes on or deletes a page because of the id in its header, or the item's own page no longer gets its changes.
 * 3. Real seams: the syncs, put_page (also over a connection, which an owner-only source of contacts refuses) and its journal; managed writes on and off, PGLite and Postgres.
 * 4. Made-up data and stand-ins for both services on this machine.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SyncResult } from '../src/commands/sync.ts';
import { runAppleContactsSync } from '../src/core/apple-contacts/apple-contacts-source.ts';
import { parseAppleContactsSourceConfig } from '../src/core/apple-contacts/source-config.ts';
import { madeFor } from '../src/core/connectors/owner-labels.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { serializePageToMarkdown } from '../src/core/markdown.ts';
import { runMeetingsSync } from '../src/core/meetings/meetings-source.ts';
import { firefliesProvider } from '../src/core/meetings/providers/fireflies.ts';
import { parseMeetingsSourceConfig } from '../src/core/meetings/source-config.ts';
import { claimWorktree } from '../src/core/persistence/ownership.ts';
import { submitPageMutation } from '../src/core/persistence/page-mutations.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { ContactsStub, STUB_TOKEN } from './helpers/apple-contacts-stub.ts';
import { connectTemplateBrain } from './helpers/brain-template.ts';
import { json, options, settleConnectorWrites } from './helpers/connector-fixture.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const OWNER = 'owner@example.invalid', DAY = 86_400_000, NOW = Date.now();

/** A service with one item and, for the deletion floor, ten others. `mine`: the header of somebody's own page about the item, whose address the item never gets. */
interface Service {
  config: Record<string, unknown>; id: [key: string, value: string]; mine: { slug: string; header: string };
  say(text: string): void; rename(): void; gone(): void; sync(engine: BrainEngine, source: string, full?: boolean): Promise<SyncResult>; close?(): void;
}
const services: Record<string, (home: string, dir: string) => Service> = {
  'Apple Contacts': (home, dir) => {
    const stub = new ContactsStub().start(), token = join(home, 'contacts-token.json'), bob = { given_name: 'Bob', family_name: 'Example', organization: 'Acme Example', emails: [{ label: null, value: 'bob@example.invalid' }] };
    writeFileSync(token, JSON.stringify({ accessToken: STUB_TOKEN }), { mode: 0o600 });
    for (let i = 1; i <= 10; i++) stub.upsert(`other-${i}`, { given_name: `Other${i}`, family_name: 'Sample', emails: [{ label: null, value: `other${i}@example.invalid` }] });
    const config = { kind: 'apple-contacts', ac_helper_host: '127.0.0.1', ac_helper_port: stub.port, ac_token_file: token, ac_record: 'git', ac_dir: dir, owner_only: true, federated: false };
    return { config, id: ['apple_contact_id', 'bob'], mine: { slug: 'contacts/apple/bob-notes', header: 'title: Bob Notes\ntype: person' },
      say: text => { bob.organization = text; stub.upsert('bob', bob); }, rename: () => { bob.family_name = 'Sample'; stub.upsert('bob', bob); }, gone: () => stub.remove('bob'),
      sync: (engine, source, full = false) => runAppleContactsSync(engine, source, parseAppleContactsSourceConfig(config), { ...options, sourceId: source, full } as never, { log: () => {} }), close: () => stub.stop() };
  },
  Meetings: () => {
    const all = new Map([{ id: 'mtg-bob111', title: 'Bob planning', date: NOW - DAY, summary: 'First.' }, ...Array.from({ length: 10 }, (_, i) => ({ id: `mtg-other${i}`, title: `Other ${i}`, date: NOW - 2 * DAY, summary: 'Same.' }))].map(m => [m.id, m]));
    const fetchImpl = async (_url: string, init: RequestInit) => {
      const { query, variables } = JSON.parse(String(init.body)) as { query: string; variables: Record<string, unknown> };
      if (query.includes('GbrainUser')) return json({ data: { user: { user_id: 'u-1', email: OWNER, name: 'Owner Example' } } });
      if (query.includes('GbrainTranscripts')) return json({ data: { transcripts: Number(variables.skip) > 0 ? [] : [...all.values()].map(({ id, title, date }) => ({ id, title, date })) } });
      const m = all.get(String(variables.id));
      if (!m) return json({ data: { transcript: null }, errors: [{ message: 'Transcript not found', extensions: { code: 'object_not_found' } }] });
      return json({ data: { transcript: { ...m, duration: 30, organizer_email: OWNER, participants: [OWNER], meeting_attendees: [{ email: OWNER, displayName: 'Owner Example' }], summary: { overview: m.summary, action_items: [], keywords: [] } } } });
    };
    const config = { kind: 'meetings', m_provider: 'fireflies', m_record: 'database', federated: false }, bob = all.get('mtg-bob111')!;
    return { config, id: ['meeting_id', bob.id], mine: { slug: 'meetings/my-notes-on-bob', header: 'title: My notes on Bob\ntype: note' },
      say: text => { bob.summary = text; }, rename: () => { bob.title = 'Bob review'; }, gone: () => { all.delete(bob.id); },
      sync: (engine, source, full = false) => runMeetingsSync(engine, source, parseMeetingsSourceConfig(config, ''), { ...options, sourceId: source, full } as never, { provider: firefliesProvider({ token: 'synthetic-fixture-key', userAgent: 'gbrain-test', fetchImpl, sleep: async () => {} }) }) };
  },
};

for (const backend of testBackends()) describe(`somebody's own pages [${backend}]`, () => {
  let engine: BrainEngine, home: string, close: () => Promise<void>, n = 0;
  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), 'gbrain-own-pages-'));
    if (backend === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { engine = await connectTemplateBrain(join(home, 'database')); close = () => engine.disconnect(); }
  }, 180_000);
  afterAll(async () => { await disposePersistenceConsumer(engine); await close(); rmSync(home, { recursive: true, force: true }); });

  for (const [name, make] of Object.entries(services)) for (const managed of [true, false]) describe(`${name}, managed writes ${managed ? 'on' : 'off'}`, () => {
    const on = (title: string, run: (s: Awaited<ReturnType<typeof start>>) => Promise<void>) => test(title, () => withEnv({ GBRAIN_HOME: home }, async () => {
      const s = await start();
      try { await run(s); } finally { s.at.close?.(); }
    }), 240_000);
    async function start() {
      const id = `own-pages-${++n}`, dir = join(home, id), at = make(home, dir), [key, value] = at.id;
      await disposePersistenceConsumer(engine);
      mkdirSync(dir);
      for (const args of [['init', '-q', '-b', 'main'], ['config', 'user.name', 'Test Example'], ['config', 'user.email', 'test@example.invalid'], ['commit', '-q', '--allow-empty', '-m', 'init']]) execFileSync('git', args, { cwd: dir, stdio: 'ignore' });
      await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
      await engine.executeRaw('INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,$3,$2::text::jsonb)', [id, JSON.stringify(at.config), name === 'Meetings' ? null : dir]);
      if (managed) {
        if (name !== 'Meetings') await claimWorktree(engine, id, dir);
        await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
      }
      const ctx = { engine, sourceId: id, config: { engine: engine.kind }, remote: false, dryRun: false, logger: { info() {}, warn() {}, error() {} } } as never;
      const settle = async () => { if (managed) await settleConnectorWrites(engine, id); };
      const put = async (slug: string, content: string, remote = false) => {
        const expected_revision = (await engine.readPageSnapshot(slug, { sourceId: id }))?.revision;
        await submitPageMutation(remote ? { ...ctx as object, remote: true } as never : ctx, { operation: 'put_page', params: { slug, content, ...(expected_revision ? { expected_revision } : {}) } } as never);
        await settle();
      };
      const edit = async (slug: string, change: (text: string) => string) => { const { page, tags } = (await engine.readPageSnapshot(slug, { sourceId: id }))!; await put(slug, change(serializePageToMarkdown(page, tags))); };
      /** The live pages that name the item. */
      const live = () => engine.executeRaw<{ slug: string; text: string }>("SELECT slug, title || ' ' || compiled_truth || ' ' || frontmatter::text AS text FROM pages WHERE source_id=$1 AND deleted_at IS NULL AND frontmatter->>$2 = $3 ORDER BY slug", [id, key, value]);
      const sync = async (change: () => void, full?: boolean) => {
        change();
        const result = await at.sync(engine, id, full);
        expect([result.status, result.failedFiles ?? 0]).toEqual([expect.stringMatching(/^(synced|up_to_date|first_sync)$/), 0] as never);
        await settle();
        return await live();
      };
      const mine = (named = true) => `---\n${at.mine.header}${named ? `\n${key}: ${value}` : ''}\n---\n\nMy own words.\n`;
      return { at, id, put, edit, live, sync, mine, slug: at.mine.slug, unrecorded: async () => {
        await engine.executeRaw('UPDATE page_versions SET write_origin=NULL WHERE page_id IN (SELECT id FROM pages WHERE source_id=$1)', [id]);
        await engine.executeRaw('UPDATE pages SET write_origin=NULL, content_author=NULL, content_author_hash=NULL WHERE source_id=$1', [id]);
      } };
    }

    for (const older of [true, false]) for (const recorded of [true, false]) on(`a page somebody wrote that is ${older ? 'older' : 'newer'} than the item's stays as it is${recorded ? '' : ', though nobody noted who wrote either'}`, async s => {
      if (older) await s.put(s.slug, s.mine(false));
      const [made] = await s.sync(() => s.at.say('zebracorn one'));
      await s.edit(made!.slug, text => `${text.trim()}\n\nAdded later.\n`);
      await s.put(s.slug, s.mine());
      if (!recorded) await s.unrecorded();
      const mine = (await s.live()).find(page => page.slug === s.slug)!;
      for (const [text, change, full] of [['zebracorn two', () => {}], ['zebracorn two', () => {}, true], ['zebracorn three', s.at.rename]] as const) {
        const after = await s.sync(() => { change(); s.at.say(text); }, full);
        expect(after.filter(page => page.slug === s.slug)).toEqual([mine]);
        expect(after.filter(page => page.slug !== s.slug).map(page => [page.text.includes(text), page.text.includes('Added later.')])).toEqual([[true, true]]);
      }
      for (let i = 0; i < 2; i++) expect(await s.sync(s.at.gone, i > 0)).toEqual([mine]);
    });

    for (const remote of name === 'Meetings' ? [false, true] : [false]) on(`a page ${remote ? 'an agent wrote over a connection' : 'somebody wrote'} before the first sync is not the item's, which gets its own`, async s => {
      await s.put(s.slug, s.mine(), remote);
      const mine = await s.live();
      const after = await s.sync(() => s.at.say('zebracorn one'));
      expect(after).toHaveLength(2);
      expect(after).toContainEqual(mine[0]!);
      expect((await s.sync(() => s.at.say('zebracorn two'))).map(page => page.slug)).toEqual(after.map(page => page.slug));
      expect(await s.sync(s.at.gone)).toEqual(mine);
    });

    for (const edited of [true, false]) on(`the item's own page from before gbrain noted who writes one${edited ? ', which its owner has written on,' : ''} goes on getting changes in its place, and goes with it`, async s => {
      const [made] = await s.sync(() => s.at.say('zebracorn one'));
      if (edited) await s.edit(made!.slug, text => `${text.trim()}\n\nAdded later.\n`);
      await s.unrecorded();
      expect((await s.sync(() => s.at.say('zebracorn two'))).map(page => [page.slug, page.text.includes('zebracorn two'), page.text.includes('Added later.')])).toEqual([[made!.slug, true, edited]]);
      expect(await s.sync(s.at.gone)).toEqual([]);
    });
  });
});

test('the page of a contact that came to the Rust engine with a gap in its history may be anybody\'s', () => {
  const line = 'Contact: bob@example.com. [Source: Google Contacts]\n', lead = `# Bob Example\n\n${line}\n## Open Threads\n`, at = '2026-12-01T00:00:00Z';
  for (const [channel, once, made] of [['connector:google', true, 'own'], [null, true, 'both'], [null, false, 'text'], ['put_page', true, null]] as const)
    expect([null, at].map(gap => madeFor('google_contact_id', { channel, header: ['aliases', 'emails'], lead }, once, gap))).toEqual([made, null]);
  expect(madeFor('google_contact_id', { channel: null, header: ['google_contact_id', 'title'], lead }, false, null)).toBeNull();
  for (const channel of ['connector:google', null]) expect(madeFor('google_contact_id', { channel, header: ['aliases', 'emails'], lead: `# Bob Example\n\nMy own words.\n\n${line}\n## Open Threads\n` }, false, null)).toBeNull();
});
