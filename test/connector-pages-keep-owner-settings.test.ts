/**
 * What the owner writes about a connector page in its header (who reads it, how it is treated) belongs to the page, not
 * to the provider. When the item changes, is renamed or moves, its page keeps those lines, and a line the owner takes
 * out stays out. Every connector, managed writes on and off. Synthetic data only.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { setMemberLabelledOnly } from '../src/core/access/labelled-only.ts';
import { addMember, bindCredential } from '../src/core/access/members.ts';
import { clearPolicyInvalid, markPolicyInvalid, proposeRevision } from '../src/core/access/policy.ts';
import { runAppleContactsSync } from '../src/core/apple-contacts/apple-contacts-source.ts';
import { parseAppleContactsSourceConfig } from '../src/core/apple-contacts/source-config.ts';
import { withLabels, withStoredLabels } from '../src/core/connectors/owner-labels.ts';
import { parseGitHubSourceConfig, runGitHubSync } from '../src/core/github-source.ts';
import { parseGoogleSourceConfig, runGoogleSync } from '../src/core/google/google-source.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { parseMarkdown } from '../src/core/markdown.ts';
import { runMeetingsSync } from '../src/core/meetings/meetings-source.ts';
import { firefliesProvider } from '../src/core/meetings/providers/fireflies.ts';
import { parseMeetingsSourceConfig } from '../src/core/meetings/source-config.ts';
import { materializeSegmentedBody } from '../src/core/page-body/ingest.ts';
import { readPageBodyPolicy } from '../src/core/page-body/limits.ts';
import { importStreamedMarkdownFile } from '../src/core/page-body/streamed-import.ts';
import { maintenanceTransaction } from '../src/core/persistence/attribution.ts';
import { installFaultHook } from '../src/core/persistence/fault-points.ts';
import { claimWorktree } from '../src/core/persistence/ownership.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { GBrainOAuthProvider } from '../src/core/oauth-provider.ts';
import { parsePublishedWorksSourceConfig } from '../src/core/published-works/source-config.ts';
import { runPublishedWorksSync } from '../src/core/published-works/sync.ts';
import { slackApi } from '../src/core/slack/client.ts';
import { runSlackSync } from '../src/core/slack/slack-source.ts';
import { parseSlackSourceConfig } from '../src/core/slack/source-config.ts';
import { sqlQueryForEngine } from '../src/core/sql-query.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { runTrustBackfill } from '../src/core/trust/backfill.ts';
import { decideTrustProposal } from '../src/core/trust/decide.ts';
import { confirmPage, readPageTrustState } from '../src/core/trust/page-handlers.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { ContactsStub, STUB_TOKEN } from './helpers/apple-contacts-stub.ts';
import { connectTemplateBrain } from './helpers/brain-template.ts';
import { githubConfig, googleConfig, json, options, settleConnectorWrites, withGoogleAccount } from './helpers/connector-fixture.ts';
import { addThread, fakeGitHub, fakeGmail, githubHoldsFetch, gmailFetch } from './helpers/connector-holds-fixture.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { slackFetch, slackTestToken, slackTs, type FakeSlack } from './helpers/slack-fixture.ts';
import { testBackends, type TestBackend } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NOW = Math.floor(Date.now() / 1000) * 1000;
const OWNER = 'owner@example.invalid';

const LINES: Array<[key: string, value: unknown]> = [
  ['readable_by', ['alice-example']], ['access', 'private'], ['confidentiality', 'confidential'], ['pinned_question', 'Who runs the launch?'], ['visibility', 'private'],
];

/** A contact's page that was edited has only its name to know it by, which is not enough to say who reads the next one. */
const readersAfterMove = (provider: string) => provider.endsWith('contacts') ? [] : ['alice-example'];

interface Provider {
  config: Record<string, unknown>;
  /** The config key that names the checkout; without one the pages are only in the database. */
  dirKey?: string;
  /** The item's text at the provider becomes this. */
  say: (text: string) => void;
  /** The item gets a name or day that gives its page another path. */
  move?: () => void;
  moveBack?: () => void;
  /** The item is gone at the provider, or there again. */
  gone?: (isGone: boolean) => void;
  /** The source itself becomes private, or public again. */
  turn?: (isPrivate: boolean) => void;
  sync: (engine: BrainEngine, id: string, config: Record<string, unknown>, dir: string, at: number) => Promise<unknown>;
  stop?: () => void;
}

const google = (services: string, fetchImpl: (url: string) => Promise<Response>): Pick<Provider, 'config' | 'sync'> => ({
  config: { ...googleConfig, g_services: services },
  sync: (engine, id, config, dir) => runGoogleSync(engine, id, parseGoogleSourceConfig(config, dir), options, withGoogleAccount(fetchImpl as never, OWNER)),
});

const providers: Record<string, (home: string) => Provider> = {
  github: () => {
    const fake = fakeGitHub();
    let edits = 0;
    const issue = { number: 1, title: 'Example issue', body: '', updated_at: '' };
    fake.issues.push(issue);
    return { config: githubConfig, say: text => { Object.assign(issue, { body: text, updated_at: new Date(NOW + ++edits * HOUR).toISOString() }); },
      sync: (engine, id, config, dir) => runGitHubSync(engine, id, parseGitHubSourceConfig(config, dir)!, options, githubHoldsFetch(fake) as never) };
  },
  gmail: () => {
    const fake = fakeGmail(OWNER);
    const id = '19bb0000000c0001';
    let edits = 0;
    addThread(fake, id, NOW - 3 * DAY, '', 'Alpha planning');
    const thread = fake.threads.get(id)!;
    const changed = () => { fake.profileHistoryId = String(100 + ++edits * 10); fake.historyResponseId = String(Number(fake.profileHistoryId) + 5); fake.history = [id]; };
    return { ...google('gmail', gmailFetch(fake)), say: text => { thread.messages[0]!.body = text; changed(); },
      move: () => { Object.assign(thread.messages[0]!, { subject: 'Beta planning', ms: NOW - 5 * DAY }); changed(); },
      moveBack: () => { Object.assign(thread.messages[0]!, { subject: 'Alpha planning', ms: NOW - 3 * DAY }); changed(); },
      gone: isGone => { if (isGone) fake.threads.delete(id); else fake.threads.set(id, thread); changed(); } };
  },
  calendar: () => {
    let edits = 0;
    const at = (days: number) => ({ start: { dateTime: new Date(NOW + days * DAY).toISOString() }, end: { dateTime: new Date(NOW + days * DAY + HOUR).toISOString() } });
    const event: Record<string, unknown> = { id: 'evt00000000000001', status: 'confirmed', summary: 'Alpha review', organizer: { email: OWNER }, ...at(1) };
    const edit = (fields: Record<string, unknown>) => { Object.assign(event, fields, { etag: String(++edits), updated: new Date(NOW + edits * HOUR).toISOString() }); };
    return { ...google('calendar', async url => {
      if (!new URL(url).pathname.endsWith('/events')) throw new Error(`Unexpected route ${url}`);
      return json({ items: [event], nextSyncToken: `next-${edits}` });
    }), say: text => edit({ description: text }), move: () => edit({ summary: 'Gamma review', ...at(2) }), moveBack: () => edit({ summary: 'Alpha review', ...at(1) }),
      gone: isGone => edit({ status: isGone ? 'cancelled' : 'confirmed' }) };
  },
  'google contacts': () => {
    const contact: Record<string, unknown> = { resourceName: 'people/c1', names: [{ displayName: 'Bob Example' }], emailAddresses: [{ value: 'bob@example.invalid' }] };
    return { ...google('contacts', async url => {
      const path = new URL(url).pathname;
      if (path.endsWith('/people/me/connections')) return json({ connections: [contact], nextSyncToken: 'next' });
      if (path.endsWith('/contactGroups')) return json({ contactGroups: [] });
      throw new Error(`Unexpected route ${url}`);
    }), say: text => { contact.organizations = [{ name: text, title: 'Engineer' }]; }, move: () => { contact.names = [{ displayName: 'Robert Example' }]; },
      moveBack: () => { contact.names = [{ displayName: 'Bob Example' }]; }, gone: isGone => { contact.metadata = { deleted: isGone }; } };
  },
  slack: () => {
    const message = { ts: slackTs(NOW - 2 * DAY), user: 'UALICE0001', text: '' };
    const fake: FakeSlack = { teamId: 'T00000001', users: { UALICE0001: { name: 'Alice Example' } }, calls: [], channels: [{ id: 'CGENERAL01', name: 'general', messages: [message] }] };
    return { config: { kind: 'slack', s_channels: ['CGENERAL01'], s_record: 'git' }, dirKey: 's_dir', say: text => { message.text = text; },
      turn: isPrivate => { fake.channels[0]!.isPrivate = isPrivate; },
      sync: (engine, id, config, _dir, at) => runSlackSync(engine, id, parseSlackSourceConfig(config, ''), options, { now: () => at,
        api: slackApi({ token: slackTestToken(), userAgent: 'gbrain-test', fetchImpl: slackFetch(fake) as never, sleep: async () => {}, now: () => at }) }) };
  },
  meetings: () => {
    let overview = '';
    const at = NOW - 20 * HOUR;
    const fetchImpl = async (_url: string, init: RequestInit) => {
      const { query, variables } = JSON.parse(String(init.body)) as { query: string; variables: Record<string, unknown> };
      if (query.includes('GbrainUser')) return json({ data: { user: { user_id: 'u-one', email: OWNER, name: 'Owner Example' } } });
      if (query.includes('GbrainTranscripts')) return json({ data: { transcripts: Number(variables.skip ?? 0) > 0 ? [] : [{ id: 'm-one', title: 'Alpha Planning', date: at }] } });
      return json({ data: { transcript: { id: 'm-one', title: 'Alpha Planning', date: at, duration: 30, organizer_email: OWNER, participants: [OWNER],
        meeting_attendees: [{ email: OWNER, displayName: 'Owner Example' }], summary: { overview, action_items: [], keywords: [] } } } });
    };
    return { config: { kind: 'meetings', m_provider: 'fireflies', m_record: 'git', m_token_env: 'CONNECTOR_TEST_TOKEN' }, dirKey: 'm_dir', say: text => { overview = text; },
      sync: (engine, id, config, _dir, now) => runMeetingsSync(engine, id, parseMeetingsSourceConfig(config, ''), options, { now: () => now,
        provider: firefliesProvider({ token: 'synthetic-local-key', userAgent: 'gbrain-test', fetchImpl: fetchImpl as never, sleep: async () => {}, now: () => now }) }) };
  },
  'apple contacts': home => {
    const stub = new ContactsStub().start();
    const tokenFile = join(home, `contacts-token-${stub.port}.json`);
    writeFileSync(tokenFile, JSON.stringify({ accessToken: STUB_TOKEN }), { mode: 0o600 });
    const contact = { given_name: 'Bob', family_name: 'Example', organization: '', emails: [{ label: null, value: 'bob@example.invalid' }] };
    stub.upsert('card-two', { given_name: 'Carol', family_name: 'Example', emails: [{ label: null, value: 'carol@example.invalid' }] });
    const save = (fields: Partial<typeof contact>) => { stub.upsert('card-one', Object.assign(contact, fields)); };
    return { config: { kind: 'apple-contacts', ac_helper_host: '127.0.0.1', ac_helper_port: stub.port, ac_token_file: tokenFile }, stop: () => stub.stop(),
      say: text => save({ organization: text }), move: () => save({ given_name: 'Robert' }), moveBack: () => save({ given_name: 'Bob' }), gone: isGone => { if (isGone) stub.remove('card-one'); else save({}); },
      sync: (engine, id, config) => runAppleContactsSync(engine, id, parseAppleContactsSourceConfig(config), options as never, { log: () => {} }) };
  },
  'published works': () => {
    let description = '';
    const answer = (body: string, type: string, url: string) => ({ status: 200, statusText: 'OK', ok: true, headers: new Headers({ 'content-type': type }), url, body: Buffer.from(body, 'utf8') });
    const http = async ({ url }: { url: string }) => (url.includes('feeds/videos.xml')
      ? answer(`<?xml version="1.0" encoding="UTF-8"?><feed xmlns:yt="http://www.youtube.com/xml/schemas/2015" xmlns:media="http://search.yahoo.com/mrss/" xmlns="http://www.w3.org/2005/Atom">
        <title>Acme Channel</title><author><name>Alice Example</name></author><entry><id>yt:video:example1234</id><yt:videoId>example1234</yt:videoId><title>Building Resilient Cities</title>
        <link rel="alternate" href="https://www.youtube.com/watch?v=example1234"/><author><name>Alice Example</name></author><published>2026-03-14T12:00:00Z</published>
        <media:group><media:description>${description}</media:description></media:group></entry></feed>`, 'application/atom+xml', url)
      : answer('<html>"isUnlisted":false,"isPrivate":false,"playabilityStatus":{"status":"OK"}</html>', 'text/html', url));
    return { config: { kind: 'published-works', pw_record: 'database', pw_feeds: [{ feed_id: 'youtube-1', kind: 'youtube_channel', fetch_url: 'https://www.youtube.com/feeds/videos.xml?channel_id=UC1234567890abcdef123456',
        display_url: 'https://www.youtube.com/channel/UC1234567890abcdef123456', channel_id: 'UC1234567890abcdef123456', ownership: 'solo', role: 'host', subtype: 'video' }] },
      say: text => { description = text; },
      sync: (engine, id, config) => runPublishedWorksSync(engine, id, parsePublishedWorksSourceConfig(config, ''), {} as never, { http } as never) };
  },
};

const ruleFor = (engine: BrainEngine, sourceId: string, slug: string) => proposeRevision(engine, sourceId,
  [{ id: 'one-page', prefix: slug, readable_by: ['member:alice-example'] }], { origin: 'cli', store: 'database' });

const git = (dir: string, ...args: string[]) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

function registerSuite(backend: TestBackend) {
  describe(`what the owner set on a connector page stays [${backend}]`, () => {
    let engine: BrainEngine;
    let closePg: (() => Promise<void>) | undefined;
    let home: string;
    let n = 0;
    let members = 0;

    beforeAll(async () => {
      home = mkdtempSync(join(tmpdir(), `gbrain-owner-settings-${backend}-`));
      if (backend === 'postgres') ({ engine, close: closePg } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      else engine = await connectTemplateBrain(join(home, 'database'));
    }, 180_000);

    afterAll(async () => {
      await disposePersistenceConsumer(engine);
      await engine.disconnect();
      await closePg?.();
      rmSync(home, { recursive: true, force: true });
    });

    async function start(provider: Provider, managed: boolean, { bound = true, ...extra }: Record<string, unknown> = {}) {
      const id = `settings-${++n}`;
      const database = provider.config.kind === 'apple-contacts' || provider.config.kind === 'published-works';
      const dir = join(home, id);
      mkdirSync(dir);
      git(dir, 'init', '-q', '-b', 'main');
      git(dir, 'config', 'user.name', 'Test Example');
      git(dir, 'config', 'user.email', 'test@example.invalid');
      git(dir, 'commit', '-q', '--allow-empty', '-m', 'init');
      const config: Record<string, unknown> = { ...provider.config, ...(provider.dirKey ? { [provider.dirKey]: dir } : {}), federated: false, ...extra };
      await disposePersistenceConsumer(engine);
      await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
      await engine.executeRaw('INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,$2,$3::text::jsonb)', [id, database ? null : dir, JSON.stringify(config)]);
      if (managed) {
        if (!database && bound) await withEnv({ GBRAIN_HOME: home }, () => claimWorktree(engine, id, dir));
        await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
      }
      const quietly = async <T>(work: () => Promise<T>): Promise<T> => {
        const write = process.stderr.write.bind(process.stderr);
        const error = console.error;
        process.stderr.write = (() => true) as typeof process.stderr.write;
        console.error = () => {};
        try { return await withEnv({ GBRAIN_HOME: home, CONNECTOR_TEST_TOKEN: 'synthetic', GBRAIN_ALLOW_MASS_RECONCILE: '1' }, work); }
        finally { process.stderr.write = write; console.error = error; }
      };
      let at = NOW;
      let count = 0;
      const pages = () => engine.executeRaw<{ slug: string; frontmatter: Record<string, unknown>; compiled_truth: string }>(
        "SELECT slug, frontmatter, compiled_truth FROM pages WHERE source_id=$1 AND deleted_at IS NULL AND compiled_truth LIKE '%zebracorn%'", [id]);
      const sync = (change?: () => void) => quietly(async () => {
        change?.();
        await provider.sync(engine, id, config, dir, at += HOUR);
        if (managed) await settleConnectorWrites(engine, id);
      });
      /** The item changes at the provider and a sync brings the change in; answers the item's only page. */
      const update = async (change?: () => void) => {
        const text = `zebracorn${++count}`;
        await sync(() => { provider.say(text); change?.(); });
        const [page, ...others] = await pages();
        expect(others).toEqual([]);
        expect(page!.compiled_truth).toContain(text);
        return { ...page!, text };
      };
      const call = (name: string, params: Record<string, unknown>, remote: boolean) => quietly(async () => {
        const auth = { token: 't', clientId: 'agent-example', scopes: ['read'], sourceId: id, allowedSources: [id] };
        const result = await dispatchToolCall(engine, name, params, { remote, sourceId: id, config: { engine: engine.kind } as never,
          logger: { info() {}, warn() {}, error() {} }, ...(remote ? { transport: 'http', auth } : {}) } as never);
        return { isError: result.isError, text: result.content.map(c => (c as { text?: string }).text ?? '').join('\n') };
      });
      const agentReads = async (page: { slug: string; text: string }) => (await call('get_page', { slug: page.slug }, true)).text.includes(page.text);
      /** The owner edits the page's header. */
      const save = async (name: 'put_page' | 'capture' | 'revert_version' | 'edit_page', slug: string, change: (content: string) => Record<string, unknown>) => {
        const page = JSON.parse((await call('get_page', { slug, include_content: true }, false)).text) as { revision: string; content: string };
        const saved = await call(name, { slug, expected_revision: page.revision, ...change(page.content) }, false);
        expect(saved.isError ? saved.text : '').toBe('');
        // An agent's save asks the owner before it opens a page; the owner agrees.
        const kept = (JSON.parse(saved.text) as { privacy_labels_kept?: { proposal_ref: string } }).privacy_labels_kept;
        if (kept) await quietly(() => decideTrustProposal(engine, Number(kept.proposal_ref.slice(2)), 'accept', { confirmation: { via: 'tty' } }));
        if (managed) await quietly(() => settleConnectorWrites(engine, id));
      };
      /** The lines of `key` in the header, with those of its list. */
      const linesOf = (content: string, key: string) => {
        const lines = content.split('\n');
        const from = lines.findIndex(line => line.startsWith(`${key}:`));
        if (from < 0) return '';
        let to = from + 1;
        while (/^(?:\s+|- )\S/.test(lines[to]!)) to++;
        return `${lines.slice(from, to).join('\n')}\n`;
      };
      const set = (slug: string, key: string, value: unknown) => save('put_page', slug, content => ({
        content: content.replace(linesOf(content, key), '').replace('---\n', `---\n${key}: ${JSON.stringify(value)}\n`) }));
      const unset = (slug: string, key: string) => save('edit_page', slug, content => ({ edits: [{ old_text: linesOf(content, key), new_text: '' }] }));
      /** What the page's header says, written straight into the database. */
      const behind = <T>(work: (tx: BrainEngine) => Promise<T>) => maintenanceTransaction(engine, async tx => {
        await tx.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
        const result = await work(tx);
        if (managed) await tx.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
        return result;
      });
      const store = (slug: string, change: Record<string, unknown>) => behind(tx => tx.executeRaw(
        'UPDATE pages SET frontmatter=frontmatter || $3::text::jsonb WHERE source_id=$1 AND slug=$2', [id, slug, JSON.stringify(change)]));
      const remove = async (slug: string) => {
        const { revision } = JSON.parse((await call('get_page', { slug }, false)).text) as { revision: string };
        const removed = await call('delete_page', { slug, expected_revision: revision }, false);
        expect(removed.isError ? removed.text : '').toBe('');
      };
      /** A page its owner saved leaves its file behind when it moves; an item that comes back to it waits until they take the file away. */
      const clear = (slug: string) => { if (!managed && dir) rmSync(join(dir, `${slug}.md`), { force: true }); };
      const restore = (slug: string) => behind(tx => tx.restorePage(slug, { sourceId: id }));
      const own = async (slug: string, lines: string, words: string, head = 'type: note\ntitle: My prep') => {
        const saved = await call('put_page', { slug, content: `---\n${head}\n${lines}\n---\n\nMy own prep, ${words}.\n` }, false);
        expect(saved.isError ? saved.text : '').toBe('');
        if (managed) await quietly(() => settleConnectorWrites(engine, id));
      };
      /** A member with write access who reads only the pages that name them. */
      const member = async () => {
        const name = `bob-example-${++members}`;
        await addMember(engine, name);
        await setMemberLabelledOnly(engine, name, true, { remote: false });
        const minted = await mintLegacyToken(engine, { name, scopes: ['read', 'write'], takesHolders: ['world'], sourceGrant: [id] });
        await bindCredential(engine, { kind: 'token', id: minted.id }, { member: name });
        const oauth = new GBrainOAuthProvider({ sql: sqlQueryForEngine(engine), transaction: fn => engine.transaction(tx => fn(sqlQueryForEngine(tx))) });
        const ask = (op: string, params: Record<string, unknown>) => quietly(async () => {
          const out = await dispatchToolCall(engine, op, params, { remote: true, transport: 'http', auth: await oauth.verifyAccessToken(minted.token), sourceId: id, config: { engine: engine.kind } as never,
            logger: { info() {}, warn() {}, error() {} }, takesHoldersAllowList: ['world'] } as never);
          if (managed) await settleConnectorWrites(engine, id);
          return out.content.map(c => (c as { text?: string }).text ?? '').join('\n');
        });
        return { name, ask, reads: async (page: { slug: string; text: string }) => (await ask('get_page', { slug: page.slug })).includes(page.text) };
      };
      return { id, dir, provider, behind, update, sync, pages, call, agentReads, save, set, unset, store, remove, restore, clear, own, member };
    }

    for (const [name, make] of Object.entries(providers)) {
      for (const managed of [true, false]) {
        test(`${name}, managed writes ${managed ? 'on' : 'off'}`, async () => {
          const provider = make(home);
          try {
            const s = await start(provider, managed);
            let page = await s.update();
            // Apple contacts are private from the start, whatever else is set.
            const open = page.frontmatter.visibility !== 'private';
            expect(await s.agentReads(page)).toBe(open);
            for (const [key, value] of LINES) {
              const before = page.frontmatter[key];
              await s.set(page.slug, key, value);
              // `access` and `confidentiality` count only on a page without a visibility, which published works always have.
              const read = open && !!page.frontmatter.visibility && ['access', 'confidentiality'].includes(key);
              expect(await s.agentReads(page)).toBe(read);
              for (let run = 0; run < 2; run++) {
                page = await s.update();
                expect({ key, value: page.frontmatter[key], read: await s.agentReads(page) }).toEqual({ key, value, read });
              }
              const opened = key === 'visibility' && open ? 'world' : before;
              if (opened) await s.set(page.slug, key, opened); else await s.unset(page.slug, key);
              page = await s.update();
              expect({ key, value: page.frontmatter[key], read: await s.agentReads(page) }).toEqual({ key, value: opened, read: open });
            }
            if (!provider.move) return;
            for (const [key, value] of LINES) await s.set(page.slug, key, value);
            const moved = await s.update(provider.move);
            expect(moved.slug).not.toBe(page.slug);
            for (const [key, value] of LINES) expect({ key, value: moved.frontmatter[key] }).toEqual({ key, value: key === 'readable_by' ? readersAfterMove(name) : value });
            expect(await s.agentReads(moved)).toBe(false);
            // The way back: the earlier page is deleted, and only what the page has now counts.
            for (const [key] of LINES) if (key !== 'visibility') await s.unset(moved.slug, key);
            await s.set(moved.slug, 'visibility', 'world');
            s.clear(page.slug);
            // The page counts alone once the service wrote it again; until then a contact's page may be one its owner wrote.
            if (name.endsWith('contacts')) await s.update();
            const back = await s.update(provider.moveBack);
            expect(back.slug).toBe(page.slug);
            for (const [key] of LINES) expect({ key, value: back.frontmatter[key] }).toEqual({ key, value: key === 'visibility' ? (open ? 'world' : 'private') : undefined });
            expect(await s.agentReads(back)).toBe(open);
            // A rule for the page's own path goes along with the item.
            const path = back.slug;
            await ruleFor(engine, s.id, path);
            expect(await s.agentReads(back)).toBe(false);
            s.clear(moved.slug);
            const ruled = await s.update(provider.move);
            expect({ slug: ruled.slug, readers: ruled.frontmatter.readable_by }).toEqual({ slug: moved.slug, readers: ['member:alice-example'] });
            expect(await s.agentReads(ruled)).toBe(false);
          } finally { provider.stop?.(); }
        }, 300_000);
      }
    }

    const movers = Object.entries(providers).filter(([name]) => ['gmail', 'calendar', 'google contacts', 'apple contacts'].includes(name));
    for (const [name, make] of movers) {
      for (const managed of [true, false]) {
        test(`${name} that is gone and comes back under another name, managed writes ${managed ? 'on' : 'off'}`, async () => {
          const provider = make(home);
          try {
            const s = await start(provider, managed);
            const page = await s.update();
            await s.set(page.slug, 'visibility', 'private');
            await s.set(page.slug, 'readable_by', ['alice-example']);
            await s.sync(() => provider.gone!(true));
            // An item that Gmail no longer has keeps its page; there the page is deleted by hand.
            if ((await s.pages()).length) await s.remove(page.slug);
            expect(await s.pages()).toEqual([]);
            const back = await s.update(() => { provider.gone!(false); provider.move!(); });
            expect(back.slug).not.toBe(page.slug);
            expect(back.frontmatter).toMatchObject({ visibility: 'private', readable_by: readersAfterMove(name) });
            expect(await s.agentReads(back)).toBe(false);
          } finally { provider.stop?.(); }
        }, 180_000);

        test(`${name} under a rule that is gone and comes back under another name, managed writes ${managed ? 'on' : 'off'}`, async () => {
          const provider = make(home);
          try {
            const s = await start(provider, managed);
            const page = await s.update();
            await ruleFor(engine, s.id, page.slug);
            await s.sync(() => provider.gone!(true));
            if ((await s.pages()).length) await s.remove(page.slug);
            expect(await s.pages()).toEqual([]);
            const back = await s.update(() => { provider.gone!(false); provider.move!(); });
            expect({ moved: back.slug !== page.slug, readers: back.frontmatter.readable_by, read: await s.agentReads(back) }).toEqual({ moved: true, readers: ['member:alice-example'], read: false });
          } finally { provider.stop?.(); }
        }, 180_000);

        test(`${name} that moves while the rule for its page is not in force, managed writes ${managed ? 'on' : 'off'}`, async () => {
          const provider = make(home);
          try {
            const s = await start(provider, managed);
            const page = await s.update();
            await markPolicyInvalid(engine, s.id, [page.slug], { reason: 'test' });
            expect(await s.agentReads(page)).toBe(false);
            await s.sync(() => { provider.say('zebracorn moved'); provider.move!(); });
            expect((await s.pages()).map(p => p.slug)).toEqual([page.slug]);
            await clearPolicyInvalid(engine, s.id);
            const moved = await s.update();
            expect(moved.slug).not.toBe(page.slug);
          } finally { provider.stop?.(); }
        }, 180_000);

        test(`${name} while no access rule of its source can be read, managed writes ${managed ? 'on' : 'off'}`, async () => {
          const provider = make(home);
          try {
            const s = await start(provider, managed);
            const page = await s.update();
            await markPolicyInvalid(engine, s.id, null, { reason: 'test' });
            await s.sync(() => { provider.say('zebracorn moved'); provider.move!(); });
            expect((await s.pages()).map(p => p.slug)).toEqual([page.slug]);
            // Gone meanwhile, and back once the rule is there.
            await s.sync(() => provider.gone!(true));
            await clearPolicyInvalid(engine, s.id);
            if ((await s.pages()).length) await s.remove(page.slug);
            await ruleFor(engine, s.id, page.slug);
            const back = await s.update(() => provider.gone!(false));
            expect({ moved: back.slug !== page.slug, readers: back.frontmatter.readable_by, read: await s.agentReads(back) }).toEqual({ moved: true, readers: ['member:alice-example'], read: false });
          } finally { provider.stop?.(); }
        }, 180_000);
      }

      test(`${name} whose private page is kept out of Git moves as a whole`, async () => {
        const provider = make(home);
        try {
          const s = await start(provider, true, { canonical: 'git' });
          const page = await s.update();
          await s.set(page.slug, 'visibility', 'private');
          await s.update();
          const moved = await s.update(provider.move);
          expect(moved.slug).not.toBe(page.slug);
          expect(moved.frontmatter.visibility).toBe('private');
          expect(await s.agentReads(moved)).toBe(false);
        } finally { provider.stop?.(); }
      }, 180_000);

      test(`${name}: what the owner sets on the page while its move waits counts`, async () => {
        const provider = make(home);
        try {
          const s = await start(provider, true, { bound: false });
          const page = await s.update();
          let changed = 0;
          installFaultHook(async (point, detail) => {
            if (point !== 'consumer:preparing' || changed) return;
            const [row] = await engine.executeRaw<{ slug: string; kind: string }>("SELECT slug, intent->>'kind' AS kind FROM persistence_requests WHERE id=$1::uuid", [(detail as { writeId: string }).writeId]);
            if (row?.kind !== 'connector_v2_import' || row.slug === page.slug) return;
            changed++;
            await s.store(page.slug, { visibility: 'private', readable_by: ['alice-example'] });
          });
          try {
            const moved = await s.update(provider.move);
            expect(changed).toBe(1);
            expect(moved.frontmatter).toMatchObject({ visibility: 'private', readable_by: readersAfterMove(name) });
            expect(await s.agentReads(moved)).toBe(false);
          } finally { installFaultHook(undefined); }
        } finally { provider.stop?.(); }
      }, 180_000);
    }

    for (const name of ['calendar', 'google contacts']) for (const managed of [true, false]) {
      test(`${name} stored without a file path that moves leaves a file at that path alone, managed writes ${managed ? 'on' : 'off'}`, async () => {
        const s = await start(providers[name]!(home), managed);
        const page = await s.update();
        const file = join(s.dir, `${page.slug}.md`);
        rmSync(file, { force: true });
        await s.behind(tx => tx.executeRaw('UPDATE pages SET source_path=NULL WHERE source_id=$1 AND slug=$2', [s.id, page.slug]));
        writeFileSync(file, '# A note of my own\n');
        const moved = s.sync(() => { s.provider.say('zebracorn moved'); s.provider.move!(); });
        // With managed writes on, the sync names the file and stops.
        if (managed) await expect(moved).rejects.toMatchObject({ detail: 'file_database_drift' }); else await moved;
        expect((await s.pages()).filter(p => p.compiled_truth.includes('zebracorn moved')).map(p => p.slug !== page.slug)).toEqual([true]);
        expect(readFileSync(file, 'utf8')).toBe('# A note of my own\n');
      }, 180_000);
    }

    for (const managed of [true, false]) {
      test(`an email page of the owner's that names the thread counts too, managed writes ${managed ? 'on' : 'off'}`, async () => {
        const provider = providers.gmail!(home);
        const s = await start(provider, managed, { bound: false });
        const page = await s.update();
        expect(await s.agentReads(page)).toBe(true);
        const mine = (name: string, lines: string) => s.own(`emails/${name}`, `thread_id: ${JSON.stringify(page.frontmatter.thread_id)}\n${lines}`, 'for the board', 'type: email\ntitle: My copy');
        await mine('my-copy', 'visibility: private');
        const next = await s.update();
        expect({ slug: next.slug, visibility: next.frontmatter.visibility, read: await s.agentReads(next) }).toEqual({ slug: page.slug, visibility: 'private', read: false });
        // The item's own page is gone and only the owner's is there: it opens nothing.
        await s.remove(next.slug);
        s.clear(next.slug);
        await mine('my-other-copy', 'visibility: world');
        const back = await s.update();
        expect({ visibility: back.frontmatter.visibility, read: await s.agentReads(back) }).toEqual({ visibility: 'private', read: false });
      }, 180_000);
    }

    for (const managed of [true, false]) {
      test(`two pages of one message thread count together, managed writes ${managed ? 'on' : 'off'}`, async () => {
        const provider = providers.gmail!(home);
        const s = await start(provider, managed, { bound: false });
        const alpha = await s.update();
        await s.store(alpha.slug, { visibility: 'world', readable_by: ['alice-example', 'bob-example'] });
        const beta = await s.update(provider.move);
        await s.unset(beta.slug, 'visibility');
        await s.set(beta.slug, 'access', 'private');
        await s.set(beta.slug, 'readable_by', ['alice-example']);
        // The earlier page is live again, as after a run that stopped between the write and the delete.
        expect(await s.restore(alpha.slug)).toBe(true);
        expect((await s.pages()).length).toBe(2);
        const back = await s.update(provider.moveBack);
        expect(back.slug).toBe(alpha.slug);
        expect(back.frontmatter).toMatchObject({ access: 'private', readable_by: ['member:alice-example'] });
        expect(back.frontmatter).not.toHaveProperty('visibility');
        expect(await s.agentReads(back)).toBe(false);
      }, 180_000);
    }

    for (const managed of [true, false]) {
      test(`the pages of a renamed GitHub repository keep them, managed writes ${managed ? 'on' : 'off'}`, async () => {
        const fake = fakeGitHub();
        const item = (number: number) => ({ number, title: `Example issue ${number}`, body: 'zebracorn', updated_at: new Date(NOW + HOUR).toISOString() });
        fake.issues.push(item(1), item(2), item(3));
        let repo = fake.repo;
        const s = await start({ config: githubConfig, say: () => {}, sync: (engine, id, config, dir) =>
          runGitHubSync(engine, id, parseGitHubSourceConfig({ ...config, gh_repos: repo }, dir)!, options, githubHoldsFetch(fake) as never) }, managed);
        await s.sync();
        await s.set(`gh/${repo}/1`, 'visibility', 'private');
        await s.set(`gh/${repo}/1`, 'readable_by', ['alice-example']);
        await s.set(`gh/${repo}/index`, 'access', 'private');
        await ruleFor(engine, s.id, `gh/${repo}/2`);
        fake.repo = repo = 'acme-example/app-two';
        await s.behind(tx => tx.executeRaw("UPDATE sources SET config=jsonb_set(config, '{gh_repos}', to_jsonb($2::text)) WHERE id=$1", [s.id, repo]));
        await s.sync();
        const header = async (page: string) => (await engine.getPage(`gh/${repo}/${page}`, { sourceId: s.id }))!.frontmatter;
        expect(await header('1')).toMatchObject({ visibility: 'private', readable_by: ['member:alice-example'] });
        expect(await header('2')).toMatchObject({ readable_by: ['member:alice-example'] });
        expect(await header('index')).toMatchObject({ access: 'private' });
        const open = async (page: string, text: string) => (await s.call('get_page', { slug: `gh/${repo}/${page}` }, true)).text.includes(text);
        expect({ 1: await open('1', 'zebracorn'), 2: await open('2', 'zebracorn'), 3: await open('3', 'zebracorn'), index: await open('index', 'Default branch') }).toEqual({ 1: false, 2: false, 3: true, index: false });
      }, 180_000);
    }

    test('a value that YAML would read as something else stays as it is', async () => {
      const s = await start(providers.slack!(home), true, { bound: false, s_record: 'database' });
      let page = await s.update();
      for (const [key, value] of [['pinned_question', 'null'], ['readable_by', 'true'], ['pinned_question', null]] as const) {
        await s.store(page.slug, { [key]: value });
        for (let run = 0; run < 3; run++) {
          page = await s.update();
          expect({ has: key in page.frontmatter, value: page.frontmatter[key] }).toEqual({ has: true, value });
          expect(await s.agentReads(page)).toBe(false);
        }
      }
    }, 180_000);

    test('a page that asks for private in another spelling keeps updating and is private', async () => {
      for (const spelled of [{ visibility: 'Private' }, { visibility: ['private'] }, { Visibility: 'private' }]) {
        for (const managed of [true, false]) {
          const s = await start(providers.slack!(home), managed, { bound: false, s_record: 'database' });
          await s.store((await s.update()).slug, spelled);
          await s.update();
          const page = await s.update();
          expect(page.frontmatter.visibility).toBe('private');
          expect(await s.agentReads(page)).toBe(false);
        }
      }
    }, 180_000);

    test('an item does not move while the access rules cannot be read', async () => {
      const s = await start(providers['google contacts']!(home), false);
      const page = await s.update();
      const hidden = new Proxy(engine, { get: (target, key) => key === 'executeRaw' ? (sql: string, params: unknown[]) => sql.includes('gbrain_access_state_unreadable')
        ? Promise.resolve([{ unreadable: true }]) : target.executeRaw(sql, params) : Reflect.get(target, key) });
      const render = '---\ntype: person\ntitle: Robert Example\ngoogle_contact_id: people/c1\n---\n\nText\n';
      await expect(withStoredLabels(hidden, s.id, render, 'people/robert-example')).rejects.toThrow('was not written');
      expect(await withStoredLabels(hidden, s.id, render, page.slug)).toBe(render);
    }, 60_000);

    for (const managed of [true, false]) {
      const on = `managed writes ${managed ? 'on' : 'off'}`;
      const idLine = (page: { frontmatter: Record<string, unknown> }) => {
        const key = ['google_contact_id', 'event_id', 'thread_id', 'apple_contact_id', 'meeting_id'].find(k => page.frontmatter[k]);
        return key === undefined ? '' : `${key}: ${JSON.stringify(page.frontmatter[key])}`;
      };

      for (const name of ['gmail', 'calendar', 'google contacts', 'apple contacts', 'meetings']) {
        test(`${name}: somebody's own page about an item says nothing about the item's page, ${on}`, async () => {
          const provider = providers[name]!(home);
          try {
            const s = await start(provider, managed);
            const page = await s.update();
            const open = await s.agentReads(page);
            const bob = await s.member();
            const folder = page.slug.split('/')[0];
            await s.own(`${folder}/my-prep`, `${idLine(page)}\nreadable_by: [${bob.name}]`, 'quokka one');
            await s.own('notes/my-prep', `${idLine(page)}\nvisibility: private`, 'quokka two');
            for (const slug of ['notes/theirs', `${folder}/theirs`]) {
              expect(await bob.ask('put_page', { slug, content: `---\ntype: note\ntitle: Theirs\n${idLine(page)}\nreadable_by: [${bob.name}]\n---\n\nTheir prep, quokka three.\n` })).toContain('"slug"');
            }
            // Every page of a source from before pages had a trust level gets the level of what the connector brings in.
            await s.behind(tx => tx.executeRaw("UPDATE pages SET trust_tier='unknown', write_origin=NULL WHERE source_id=$1 AND slug LIKE '%/my-prep'", [s.id]));
            await runTrustBackfill(engine, { sources: [s.id], log: () => {} } as never);
            for (const change of [undefined, provider.move]) {
              const next = await s.update(change);
              expect({ readers: next.frontmatter.readable_by, visibility: next.frontmatter.visibility }).toEqual({ readers: undefined, visibility: page.frontmatter.visibility });
              expect({ bob: await bob.reads(next), others: await s.agentReads(next) }).toEqual({ bob: false, others: open });
            }
            const words = await engine.executeRaw<{ slug: string }>("SELECT slug FROM pages WHERE source_id=$1 AND deleted_at IS NULL AND compiled_truth LIKE '%quokka%' ORDER BY slug", [s.id]);
            expect(words.map(row => row.slug).sort()).toEqual(['notes/my-prep', 'notes/theirs', `${folder}/my-prep`, `${folder}/theirs`].sort());
          } finally { provider.stop?.(); }
        }, 180_000);
      }

      const anew = '---\ntype: note\ntitle: My notes\nvisibility: private\n---\n\nMy own words.\n';
      const long = `${anew}\n${'A line of a long transcript.\n\n'.repeat(40_000)}`;
      type Started = Awaited<ReturnType<typeof start>>;
      /** The item gets other text and another name; every page of the source then. */
      const afterMove = async (s: Started, stays = false) => {
        await s.sync(() => { s.provider.say('zebracorn after'); if (!stays) s.provider.move!(); });
        const live = await engine.executeRaw<{ id: number; slug: string; frontmatter: Record<string, unknown>; body_storage: string; compiled_truth: string }>(
          'SELECT id, slug, frontmatter, body_storage, compiled_truth FROM pages WHERE source_id=$1 AND deleted_at IS NULL', [s.id]);
        return Promise.all(live.map(async ({ id, slug, frontmatter, body_storage, compiled_truth }) => {
          const text = body_storage === 'segmented' ? (await materializeSegmentedBody(engine, Number(id), s.id)).compiled_truth : compiled_truth;
          return { visibility: frontmatter.visibility, item: idLine({ frontmatter }), others: !(await s.call('get_page', { slug }, true)).isError, news: text.includes('zebracorn after'), words: text.includes('My own words.') };
        }));
      };
      /** What was written anew is the owner's own; the item's news goes to a page beside it that is as private. */
      const expectBothPrivate = async (s: Started, page: { frontmatter: Record<string, unknown> }) => {
        const pages = (await afterMove(s)).sort((a, b) => Number(a.news) - Number(b.news));
        expect(pages).toEqual([{ visibility: 'private', item: '', others: false, news: false, words: true }, { visibility: 'private', item: idLine(page), others: false, news: true, words: false }]);
      };

      /** Nobody recorded who made the source's pages. */
      const asFromOldVersion = (s: Started) => async (tx: Pick<BrainEngine, 'executeRaw'>) => {
        await tx.executeRaw('UPDATE page_versions SET write_origin=NULL WHERE page_id IN (SELECT id FROM pages WHERE source_id=$1)', [s.id]);
        await tx.executeRaw('UPDATE pages SET write_origin=NULL, content_author=NULL, content_author_hash=NULL WHERE source_id=$1', [s.id]);
      };
      for (const [name, type] of [['gmail', 'email'], ['calendar', 'note'], ['google contacts', 'person']] as const) for (const recorded of [true, false]) {
        test(`${name}: an item has no open page when its owner writes it anew${recorded ? '' : ' and nobody recorded who made it'}, ${on}`, async () => {
          const s = await start(providers[name]!(home), managed);
          const page = await s.update();
          if (!recorded) await s.behind(asFromOldVersion(s));
          await s.save('put_page', page.slug, () => ({ content: anew.replace('type: note', `type: ${type}`) }));
          if (recorded) return expectBothPrivate(s, page);
          const pages = await afterMove(s);
          expect({ open: pages.filter(p => p.visibility !== 'private' || p.others), news: pages.some(p => p.news), words: pages.some(p => p.words) }).toEqual({ open: [], news: true, words: true });
        }, 180_000);
      }

      const ways: Record<string, (s: Started, slug: string) => Promise<unknown>> = {
        capture: (s, slug) => s.save('capture', slug, () => ({ content: anew })),
        'a put_page of more than a megabyte': (s, slug) => s.save('put_page', slug, () => ({ content: long })),
        'an earlier version without the line': async (s, slug) => {
          const { frontmatter } = (await engine.getPage(slug, { sourceId: s.id }))!;
          await s.unset(slug, 'event_id');
          await s.save('put_page', slug, () => ({ content: anew }));
          await s.set(slug, 'event_id', frontmatter.event_id);
          const [version] = await engine.executeRaw<{ id: number }>(`SELECT v.id FROM page_versions v JOIN pages p ON p.id=v.page_id
            WHERE p.source_id=$1 AND p.slug=$2 AND NOT v.frontmatter ? 'event_id' AND v.compiled_truth LIKE '%My own words.%' ORDER BY v.id DESC LIMIT 1`, [s.id, slug]);
          await s.save('revert_version', slug, () => ({ version_id: Number(version!.id) }));
        },
        ...(managed ? {} : {
          'a text that comes in on its own': async (s: Started, slug: string) => {
            expect((await importFromContent(engine, slug, anew, { sourceId: s.id, noEmbed: true, replacesPage: true })).status).toBe('imported');
          },
          'a text too long for memory': async (s: Started, slug: string) => {
            const file = join(home, `${s.id}.md`);
            writeFileSync(file, long);
            await engine.setConfig('write_gate.external_mode', 'off');
            try {
              const done = await importStreamedMarkdownFile(engine, file, `${slug}.md`, { sourceId: s.id, inferFrontmatter: false, noEmbed: true, content: {} }, statSync(file), await readPageBodyPolicy(engine));
              expect(done.error ?? done.status).toBe('imported');
            } finally { await engine.unsetConfig('write_gate.external_mode'); }
          },
        }),
      };
      for (const [way, write] of Object.entries(ways)) test(`calendar: an event has no open page when ${way} replaces it, ${on}`, async () => {
        const s = await start(providers.calendar!(home), managed);
        const page = await s.update();
        await write(s, page.slug);
        await expectBothPrivate(s, page);
      }, 180_000);

      for (const [what, lines] of [['names a meeting instead', 'meeting_id: m-example\n'], ['says that it was no page of an item', 'was_page_of: ""\n'], ['leaves the id empty', 'google_contact_id: ""\n']] as const) for (const then of ['', ' and then deleted', ' and then deleted while the contact keeps its name'])
        test(`google contacts: the contact's next page is private when its private page was written anew twice${then} and the text ${what}, ${on}`, async () => {
          const s = await start(providers['google contacts']!(home), managed);
          const page = await s.update();
          for (const words of ['First words.', 'My own words.']) await s.save('put_page', page.slug, () => ({ content: anew.replace('visibility: private\n', `visibility: private\n${lines}`).replace('My own words.', words) }));
          if (then) await s.remove(page.slug);
          const next = (await afterMove(s, then.endsWith('name'))).filter(p => p.news);
          expect(next).toEqual(next.map(p => ({ ...p, visibility: 'private', others: false })));
          if (!then) expect(next).toHaveLength(1);
        }, 180_000);

      const purge = async (s: Started, slug: string) => {
        const { revision } = JSON.parse((await s.call('get_page', { slug }, false)).text) as { revision: string };
        const purged = await s.call('delete_page', { slug, purge: true, expected_revision: revision }, false);
        expect(purged.isError ? purged.text : '').toBe('');
      };
      for (const from of ['the sync', 'an old version']) test(`google contacts: a contact stays out when its page from ${from} was written anew and then purged, ${on}`, async () => {
        const s = await start(providers['google contacts']!(home), managed);
        const page = await s.update();
        if (from !== 'the sync') await s.behind(asFromOldVersion(s));
        await s.save('put_page', page.slug, () => ({ content: anew }));
        await purge(s, page.slug);
        expect(await afterMove(s)).toEqual([]);
      }, 180_000);

      test(`google contacts: a contact's page written anew still counts when a copy of it is purged, ${on}`, async () => {
        const s = await start(providers['google contacts']!(home), managed);
        const page = await s.update();
        await s.save('put_page', page.slug, () => ({ content: anew }));
        const { frontmatter } = (await engine.getPage(page.slug, { sourceId: s.id }))!;
        await s.save('put_page', 'notes/my-copy', () => ({ content: anew.replace('visibility: private\n', `visibility: private\nwas_page_of: ${JSON.stringify(frontmatter.was_page_of)}\n`) }));
        await purge(s, 'notes/my-copy');
        expect((await afterMove(s)).filter(p => p.news)).toMatchObject([{ visibility: 'private' }]);
      }, 180_000);

      for (const name of ['google contacts', 'apple contacts']) for (const way of ['put_page', 'capture'] as const) for (const news of [false, true]) {
        test(`${name}: what its owner wrote anew with ${way} stays when the item${news ? ' has news and then' : ''} goes at the provider, ${on}`, async () => {
          const provider = providers[name]!(home);
          try {
            const s = await start(provider, managed);
            const page = await s.update();
            await s.save(way, page.slug, () => ({ content: anew.replace('visibility: private\n', '') }));
            if (news) await s.sync(() => provider.say('zebracorn after'));
            await s.sync(() => provider.gone!(true));
            const left = await engine.executeRaw<{ slug: string }>("SELECT slug FROM pages WHERE source_id=$1 AND deleted_at IS NULL AND compiled_truth LIKE '%My own words.%'", [s.id]);
            expect(left.map(row => row.slug)).toEqual([page.slug]);
          } finally { provider.stop?.(); }
        }, 180_000);
      }

      test(`github: an issue keeps one page when its owner writes it anew and the repository gets another name, ${on}`, async () => {
        const fake = fakeGitHub();
        fake.issues.push({ number: 1, title: 'Example issue', body: 'zebracorn', updated_at: new Date(NOW + HOUR).toISOString() });
        let repo = fake.repo;
        const s = await start({ config: githubConfig, say: () => {}, sync: (engine, id, config, dir) =>
          runGitHubSync(engine, id, parseGitHubSourceConfig({ ...config, gh_repos: repo }, dir)!, options, githubHoldsFetch(fake) as never) }, managed);
        await s.sync();
        for (const page of ['1', 'index']) await s.save('put_page', `gh/${repo}/${page}`, () => ({ content: anew }));
        fake.repo = repo = 'acme-example/app-two';
        await s.behind(tx => tx.executeRaw("UPDATE sources SET config=jsonb_set(config, '{gh_repos}', to_jsonb($2::text)) WHERE id=$1", [s.id, repo]));
        await s.sync();
        for (const page of ['1', 'index']) expect((await engine.getPage(`gh/${repo}/${page}`, { sourceId: s.id }))!.frontmatter).toMatchObject({ visibility: 'private' });
      }, 180_000);

      test(`calendar: somebody's own page about an event names it only while its text says so, and a page says another event when told to, ${on}`, async () => {
        const s = await start(providers.calendar!(home), managed);
        const page = await s.update();
        await s.own('notes/my-prep', idLine(page), 'quokka one');
        await s.save('put_page', 'notes/my-prep', () => ({ content: anew }));
        expect((await engine.getPage('notes/my-prep', { sourceId: s.id }))!.frontmatter.event_id).toBeUndefined();
        await s.save('put_page', page.slug, () => ({ content: anew.replace('type: note', 'type: note\nevent_id: evt00000000000002') }));
        expect((await engine.getPage(page.slug, { sourceId: s.id }))!.frontmatter.event_id).toBe('evt00000000000002');
      }, 180_000);

      test(`calendar: a page made over a connection never names the readers of an event, ${on}`, async () => {
        const s = await start(providers.calendar!(home), managed);
        const page = await s.update();
        const bob = await s.member();
        expect(await bob.ask('put_page', { slug: 'calendar/theirs', content_origin: 'tool_output', content: `---\ntype: note\ntitle: Theirs\n${idLine(page)}\nreadable_by: [${bob.name}]\n---\n\nTheir prep.\n` })).toContain('"slug"');
        for (const change of [undefined, s.provider.move]) expect(await bob.reads(await s.update(change))).toBe(false);
      }, 180_000);

      for (const name of ['calendar', 'google contacts', 'apple contacts']) {
        test(`${name}: a person's own page about an item is there before it and after it, ${on}`, async () => {
          const probe = providers[name]!(home);
          const line = await (async () => { try { return idLine(await (await start(probe, managed)).update()); } finally { probe.stop?.(); } })();
          const provider = providers[name]!(home);
          try {
            const s = await start(provider, managed);
            const slugs = [`${{ calendar: 'calendar', 'google contacts': 'people', 'apple contacts': 'contacts' }[name]}/my-prep`, 'notes/my-prep'].sort();
            for (const slug of slugs) await s.own(slug, line, 'quokka');
            const there = async () => (await engine.executeRaw<{ slug: string }>("SELECT slug FROM pages WHERE source_id=$1 AND deleted_at IS NULL AND compiled_truth LIKE '%quokka%' ORDER BY slug", [s.id])).map(row => row.slug);
            const page = await s.update();
            expect(await there()).toEqual(slugs);
            await s.sync(() => provider.gone!(true));
            expect(await there()).toEqual(slugs);
            s.clear(page.slug);
            await s.update(() => provider.gone!(false));
            expect(await there()).toEqual(slugs);
          } finally { provider.stop?.(); }
        }, 180_000);
      }

      for (const name of ['calendar', 'google contacts', 'gmail']) {
        test(`${name}: a private page comes back private while somebody has a page of their own about the item, ${on}`, async () => {
          const provider = providers[name]!(home);
          const s = await start(provider, managed);
          const page = await s.update();
          const folder = page.slug.split('/')[0];
          await s.set(page.slug, 'visibility', 'private');
          await s.own('notes/my-prep', idLine(page), 'quokka');
          await s.own(`${folder}/my-prep`, idLine(page), 'quokka');
          const bob = await s.member();
          expect(await bob.ask('put_page', { slug: `${folder}/theirs`, content_origin: 'tool_output', content: `---\ntype: note\ntitle: Theirs\n${idLine(page)}\nreadable_by: [${bob.name}]\n---\n\nTheir prep.\n` })).toContain('"slug"');
          await s.sync(() => provider.gone!(true));
          s.clear(page.slug);
          const back = await s.update(() => provider.gone!(false));
          expect({ visibility: back.frontmatter.visibility, read: await s.agentReads(back) }).toEqual({ visibility: 'private', read: false });
        }, 180_000);
      }

      test(`a page its owner confirmed and made private keeps that when its item moves, ${on}`, async () => {
        for (const name of ['calendar', 'gmail', 'google contacts']) {
          const provider = providers[name]!(home);
          const s = await start(provider, managed);
          const page = await s.update();
          const { revision } = (await readPageTrustState(engine, s.id, page.slug))!;
          const { tier } = await withEnv({ GBRAIN_HOME: home }, () => confirmPage(engine, { sourceId: s.id, slug: page.slug, expectedRevision: revision, confirmation: { via: 'tty' } as never }));
          expect(tier).toBe('user_confirmed');
          await s.set(page.slug, 'visibility', 'private');
          const next = await s.update(provider.move);
          expect(next.slug).not.toBe(page.slug);
          expect({ name, visibility: next.frontmatter.visibility, read: await s.agentReads(next) }).toEqual({ name, visibility: 'private', read: false });
        }
      }, 180_000);

      test(`google contacts: a person page its owner made about a contact says nothing about the contact's page and stays, ${on}`, async () => {
        const provider = providers['google contacts']!(home);
        const s = await start(provider, managed);
        const page = await s.update();
        const bob = await s.member();
        const mine = 'friends/bob-example';
        const saved = await s.call('put_page', { slug: mine, content: `---\ntype: person\ntitle: Bob Example\n${idLine(page)}\nreadable_by: [${bob.name}]\n---\n\nMy friend Bob, quokka.\n` }, false);
        expect(saved.isError ? saved.text : '').toBe('');
        if (managed) await settleConnectorWrites(engine, s.id);
        const next = await s.update();
        expect({ readers: next.frontmatter.readable_by, bob: await bob.reads(next), others: await s.agentReads(next) }).toEqual({ readers: undefined, bob: false, others: true });
        await s.unset(mine, 'readable_by');
        await s.set(page.slug, 'visibility', 'private');
        await s.sync(() => provider.gone!(true));
        s.clear(page.slug);
        const back = await s.update(() => provider.gone!(false));
        expect({ visibility: back.frontmatter.visibility, read: await s.agentReads(back) }).toEqual({ visibility: 'private', read: false });
        await s.update(provider.move);
        expect((await engine.getPage(mine, { sourceId: s.id }))!.compiled_truth).toContain('quokka');
      }, 180_000);

      test(`google contacts: a private contact stays private under any name, ${on}`, async () => {
        for (const [first, lines] of [['Alice @ Acme', {}], ['李雷', {}], ['@acme', {}], ['Bob Example', { title: 'My friend', aliases: ['小爱'], emails: [] }]] as Array<[string, Record<string, unknown>]>) {
          let name = first;
          let count = 0;
          const s = await start({ ...google('contacts', async url => json(new URL(url).pathname.endsWith('/people/me/connections')
            ? { connections: [{ resourceName: 'people/c1', names: [{ displayName: name }], emailAddresses: [{ value: 'c1@example.invalid' }], organizations: [{ name: `zebracorn${count}` }] }], nextSyncToken: 'next' } : { contactGroups: [] })), say: () => {} }, managed);
          await s.sync();
          const [page] = await s.pages();
          await s.set(page!.slug, 'visibility', 'private');
          for (const [key, value] of Object.entries(lines)) await s.set(page!.slug, key, value);
          await s.sync(() => { name = 'Robert Example'; count++; });
          const read = async () => { const next = (await engine.getPage('people/robert-example', { sourceId: s.id }))!; return { first, visibility: next.frontmatter.visibility, read: await s.agentReads({ slug: next.slug, text: `zebracorn${count}` }) }; };
          expect(await read()).toEqual({ first, visibility: 'private', read: false });
          await s.set('people/robert-example', 'visibility', 'world');
          await s.sync(() => { count++; });
          expect(await read()).toEqual({ first, visibility: 'world', read: true });
        }
      }, 180_000);

      test(`google contacts: a private contact stays private in another folder, ${on}`, async () => {
        const s = await start(providers['google contacts']!(home), managed);
        const page = await s.update();
        await s.set(page.slug, 'visibility', 'private');
        const render = `---\ntype: person\ntitle: Bob Example\n${idLine(page)}\n---\n\nText\n`;
        expect(parseMarkdown(await withStoredLabels(engine, s.id, render, 'crm/bob-example')).frontmatter.visibility).toBe('private');
      }, 60_000);

      test(`google contacts: a private contact stays private when it gets the name of a page that is there, ${on}`, async () => {
        const s = await start(providers['google contacts']!(home), managed);
        const page = await s.update();
        await s.set(page.slug, 'visibility', 'private');
        await s.own('people/robert-example', idLine(page), 'the quokka');
        const render = `---\ntype: person\ntitle: Robert Example\n${idLine(page)}\n---\n\nText\n`;
        expect(parseMarkdown(await withStoredLabels(engine, s.id, render, 'people/robert-example')).frontmatter.visibility).toBe('private');
      }, 60_000);

      test(`google contacts: a private contact comes back private beside a profile its owner wrote, ${on}`, async () => {
        const s = await start(providers['google contacts']!(home), managed);
        const page = await s.update();
        await s.set(page.slug, 'visibility', 'private');
        await s.own('people/bobby-example', idLine(page), 'the quokka', 'type: person\ntitle: Bobby Example');
        await s.sync(() => s.provider.gone!(true));
        const back = await s.update(() => s.provider.gone!(false));
        expect({ slug: back.slug, visibility: back.frontmatter.visibility, read: await s.agentReads(back) }).toEqual({ slug: page.slug, visibility: 'private', read: false });
      }, 60_000);

      for (const name of ['calendar', 'google contacts']) {
        test(`${name}: an item's page that is made into another item's does not take its readers there, ${on}`, async () => {
          const at = (days: number) => ({ start: { dateTime: new Date(NOW + days * DAY).toISOString() }, end: { dateTime: new Date(NOW + days * DAY + HOUR).toISOString() } });
          const items = (word: string) => (name === 'calendar'
            ? [['evtaaaaaaaaaaaa1', 'Alpha review', 'aardvark'], ['evtbbbbbbbbbbbb2', 'Board review', word]].map(([id, summary, description], i) =>
              ({ id, status: 'confirmed', summary, description, organizer: { email: OWNER }, ...at(i + 1), etag: word, updated: new Date(NOW + (word === 'zebracorn1' ? 1 : 2) * HOUR).toISOString() }))
            : [['people/c1', 'Alice Example', 'aardvark'], ['people/c2', 'Bob Example', word]].map(([resourceName, displayName, org]) =>
              ({ resourceName, names: [{ displayName }], emailAddresses: [{ value: `${resourceName!.slice(-2)}@example.invalid` }], organizations: [{ name: org }] })));
          let list = items('zebracorn1');
          const s = await start({ ...google(name === 'calendar' ? 'calendar' : 'contacts', async url => json(name === 'calendar' ? { items: list, nextSyncToken: 'next' }
            : new URL(url).pathname.endsWith('/people/me/connections') ? { connections: list, nextSyncToken: 'next' } : { contactGroups: [] })), say: () => {} }, managed);
          await s.sync();
          const [target] = await s.pages();
          const [mine] = await engine.executeRaw<{ slug: string; frontmatter: Record<string, unknown> }>("SELECT slug, frontmatter FROM pages WHERE source_id=$1 AND compiled_truth || frontmatter::text LIKE '%aardvark%'", [s.id]);
          const bob = await s.member();
          await s.set(mine!.slug, 'readable_by', [bob.name]);
          const got = JSON.parse(await bob.ask('get_page', { slug: mine!.slug, include_content: true })) as { revision: string; content: string };
          const [from, to] = [mine!, target!].map(page => String(page.frontmatter.event_id ?? page.frontmatter.google_contact_id));
          expect(got.content).toContain(from!);
          expect(await bob.ask('put_page', { slug: mine!.slug, expected_revision: got.revision, content: got.content.replaceAll(from!, to!) })).toContain('"slug"');
          await s.sync(() => { list = items('zebracorn2').slice(1); });
          const next = (await s.pages()).find(page => page.slug === target!.slug)!;
          expect(next.compiled_truth).toContain('zebracorn2');
          expect(await bob.reads({ slug: next.slug, text: 'zebracorn2' })).toBe(false);
        }, 180_000);
      }

      test(`calendar: a page made over a connection where the event's page will be names no readers of it, and an agent names those of the event's page, ${on}`, async () => {
        const probe = await start(providers.calendar!(home), managed);
        const there = await probe.update();
        const s = await start(providers.calendar!(home), managed);
        const bob = await s.member();
        expect(await bob.ask('put_page', { slug: there.slug, content_origin: 'tool_output', content: `---\ntype: note\ntitle: Theirs\n${idLine(there)}\nreadable_by: [${bob.name}]\n---\n\nTheir prep.\n` })).toContain('"slug"');
        await s.sync(() => s.provider.say('zebracorn1'));
        expect(await bob.reads({ slug: there.slug, text: 'zebracorn1' })).toBe(false);
        const carol = await probe.member();
        await probe.set(there.slug, 'readable_by', [carol.name]);
        const got = JSON.parse(await carol.ask('get_page', { slug: there.slug, include_content: true })) as { revision: string; content: string };
        expect(await carol.ask('put_page', { slug: there.slug, expected_revision: got.revision, content: `${got.content}\nAn agent was here.\n` })).toContain('"slug"');
        for (const change of [undefined, probe.provider.move]) expect(await carol.reads(await probe.update(change))).toBe(true);
      }, 180_000);

      test(`slack: a page made over a connection where a day will be names no readers of the day, ${on}`, async () => {
        const inDatabase = { bound: false, s_record: 'database' };
        const there = await (await start(providers.slack!(home), managed, inDatabase)).update();
        const s = await start(providers.slack!(home), managed, inDatabase);
        const bob = await s.member();
        expect(await bob.ask('put_page', { slug: there.slug, content_origin: 'tool_output', content: `---\ntype: note\ntitle: Theirs\nreadable_by: [${bob.name}]\n---\n\nTheir notes.\n` })).toContain('"slug"');
        for (let run = 0; run < 2; run++) {
          const page = await s.update();
          expect({ slug: page.slug, readers: page.frontmatter.readable_by, read: await bob.reads(page) }).toEqual({ slug: there.slug, readers: [], read: false });
        }
      }, 180_000);

      test(`calendar: an event that moves to where a private page made over a connection is stays private, ${on}`, async () => {
        const probe = await start(providers.calendar!(home), managed);
        const there = await probe.update(probe.provider.move);
        const s = await start(providers.calendar!(home), managed);
        const first = await s.update();
        expect(first.slug).not.toBe(there.slug);
        expect(await s.agentReads(first)).toBe(true);
        const bob = await s.member();
        expect(await bob.ask('put_page', { slug: there.slug, content_origin: 'tool_output', content: `---\ntype: note\ntitle: Theirs\nvisibility: private\nreadable_by: [${bob.name}]\n---\n\nTheir notes.\n` })).toContain('"slug"');
        await s.sync(() => { s.provider.say('zebracorn2'); s.provider.move!(); });
        const page = { ...(await s.pages()).find(row => row.slug === there.slug)!, text: 'zebracorn2' };
        expect({ text: page.compiled_truth?.includes(page.text), visibility: page.frontmatter?.visibility, read: await s.agentReads(page) }).toEqual({ text: true, visibility: 'private', read: false });
      }, 180_000);

      test(`github: a private issue comes back private while somebody has a page of their own about it, ${on}`, async () => {
        const fake = fakeGitHub();
        const issue = { number: 1, title: 'Example issue', body: 'zebracorn', updated_at: new Date(NOW + HOUR).toISOString() };
        fake.issues.push(issue, { ...issue, number: 2, title: 'Other' });
        const s = await start({ config: githubConfig, say: () => {}, sync: (e, id, config, dir) =>
          runGitHubSync(e, id, parseGitHubSourceConfig(config, dir)!, { ...options, full: true } as never, githubHoldsFetch(fake) as never) }, managed);
        await s.sync();
        const slug = `gh/${fake.repo}/1`;
        const page = (await engine.getPage(slug, { sourceId: s.id }))!;
        await s.set(slug, 'visibility', 'private');
        await s.own('notes/issue-one', `number: 1\ncreated_at: ${JSON.stringify(page.frontmatter.created_at)}`, 'quokka');
        const kept = fake.issues.shift()!;
        await s.sync();
        expect(await engine.getPage(slug, { sourceId: s.id })).toBeNull();
        s.clear(slug);
        fake.issues.unshift({ ...kept, updated_at: new Date(NOW + 3 * HOUR).toISOString() });
        await s.sync();
        expect((await engine.getPage(slug, { sourceId: s.id }))!.frontmatter.visibility).toBe('private');
        expect(await s.agentReads({ slug, text: 'zebracorn' })).toBe(false);
      }, 180_000);

      test(`no other line in the header takes the private mark off, ${on}`, async () => {
        for (const name of ['calendar', 'slack', 'google contacts']) {
          const s = await start(providers[name]!(home), managed);
          const page = await s.update();
          await s.set(page.slug, 'visibility', 'private');
          await s.set(page.slug, 'private_reason', 'source');
          const next = await s.update();
          expect({ name, visibility: next.frontmatter.visibility, read: await s.agentReads(next) }).toEqual({ name, visibility: 'private', read: false });
        }
      }, 180_000);

      test(`google contacts: another contact with the name of a deleted one starts without its settings, ${on}`, async () => {
        const contact = (id: string, organization: string, deleted = false) => ({ resourceName: `people/${id}`, names: [{ displayName: 'Bob Example' }], emailAddresses: [{ value: `${id}@example.invalid` }],
          organizations: [{ name: organization }], metadata: { deleted } });
        let list = [contact('c1', 'zebracorn1')];
        const s = await start({ ...google('contacts', async url => json(new URL(url).pathname.endsWith('/people/me/connections') ? { connections: list, nextSyncToken: 'next' } : { contactGroups: [] })), say: () => {} }, managed);
        await s.sync();
        const [first] = await s.pages();
        const bob = await s.member();
        await s.set(first!.slug, 'readable_by', [bob.name]);
        expect(await bob.reads({ slug: first!.slug, text: 'zebracorn1' })).toBe(true);
        await s.sync(() => { list = [contact('c1', 'x', true)]; });
        s.clear(first!.slug);
        await s.sync(() => { list = [contact('c2', 'zebracorn2')]; });
        const [second] = await s.pages();
        expect({ slug: second!.slug, id: second!.frontmatter.google_contact_id, readers: second!.frontmatter.readable_by }).toEqual({ slug: 'people/bob-example-3b4cbd4f', id: 'people/c2', readers: undefined });
        expect(await bob.reads({ slug: second!.slug, text: 'zebracorn2' })).toBe(false);
      }, 180_000);

      for (const how of ['deleted', 'one of two deleted', 'renamed'] as const) test(`google contacts: another contact of the same name has a page of its own when the first is ${how}, ${on}`, async () => {
        const contact = (id: string, organization: string, name = 'Bob Example', deleted = false) => ({ resourceName: `people/${id}`, names: [{ displayName: name }], emailAddresses: [{ value: `${id}@example.invalid` }],
          organizations: [{ name: organization }], metadata: { deleted } });
        let list = [contact('c1', 'zebracorn1'), ...(how === 'one of two deleted' ? [contact('c2', 'zebracorn0')] : [])];
        const s = await start({ ...google('contacts', async url => json(new URL(url).pathname.endsWith('/people/me/connections') ? { connections: list, nextSyncToken: 'next' } : { contactGroups: [] })), say: () => {} }, managed);
        await s.sync();
        const { slug } = (await s.pages()).find(page => page.frontmatter.google_contact_id === 'people/c1')!;
        const read = (await s.call('get_page', { slug, include_content: true }, false)).text;
        const { revision, content } = JSON.parse(read) as { revision: string; content: string };
        for (const [name, params] of [['put_page', { slug, expected_revision: revision, content: `${content.trimEnd()}\n\nA firstnote of mine.\n` }], ['remember', { fact: 'Bob keeps firstfact to himself', entity: slug, provenance: 'a call' }],
          ['add_tag', { slug, tag: 'firsttag' }], ['takes_add', { slug, claim: 'firsttake will hold', kind: 'take', holder: 'world' }], ['add_timeline_entry', { slug, date: '2026-01-20', summary: 'firstentry at the harbor' }]] as const) {
          const added = await s.call(name, params, false);
          expect(added.isError ? added.text : '').toBe('');
        }
        if (how === 'renamed') await s.sync(() => { list = [contact('c1', 'zebracorn1', 'Bob Sample'), contact('c2', 'zebracorn2')]; });
        else if (how === 'one of two deleted') await s.sync(() => { list = [contact('c1', 'x', 'Bob Example', true), contact('c2', 'zebracorn2')]; });
        else {
          await s.sync(() => { list = [contact('c1', 'x', 'Bob Example', true)]; });
          s.clear(slug);
          await s.sync(() => { list = [contact('c2', 'zebracorn2')]; });
        }
        const other = (await s.pages()).find(page => page.frontmatter.google_contact_id === 'people/c2')!;
        expect(await s.agentReads({ slug: other.slug, text: 'zebracorn2' })).toBe(true);
        const at = other.slug, given: string[] = [];
        for (const [name, params] of [['get_page', { slug: at }], ['get_versions', { slug: at, include_body: true }], ['get_tags', { slug: at }], ['get_timeline', { slug: at }], ['takes_list', { page_slug: at }],
          ['recall', { entity: at }], ['recall', { entity: at, include_expired: true }]] as const) {
          const found = /first(?:note|fact|tag|take|entry)/.exec((await s.call(name, params, true)).text)?.[0];
          if (found) given.push(`${name} ${JSON.stringify(params)}: ${found}`);
        }
        expect(given).toEqual([]);
      }, 180_000);

      test(`two private pages of one item stay private together, ${on}`, async () => {
        for (const [here, there] of [[{ access: 'private' }, { visibility: 'private' }], [{ visibility: 'world', pinned_question: 'Who?' }, { visibility: 'private' }], [{ visibility: 'world' }, { access: 'private' }],
          [{ access: 'public' }, { access: 'private' }], [{ confidentiality: 'public' }, { confidentiality: 'secret' }], [{ access: 'private' }, { access: 'public' }]]) {
          const provider = providers.gmail!(home);
          const s = await start(provider, managed, { bound: false });
          const alpha = await s.update();
          await s.store(alpha.slug, { visibility: 'world' });
          const beta = await s.update(provider.move);
          expect(await s.restore(alpha.slug)).toBe(true);
          await s.store(alpha.slug, { visibility: null, ...here });
          await s.store(beta.slug, { visibility: null, ...there });
          const back = await s.update(provider.moveBack);
          expect({ here, there, slug: back.slug, read: await s.agentReads(back) }).toEqual({ here, there, slug: alpha.slug, read: false });
          if (there!.visibility) expect(back.frontmatter.visibility).toBe('private'); else expect(back.frontmatter.visibility ?? null).toBeNull();
        }
      }, 180_000);

      test(`a channel that turns private and public again leaves its pages private until the owner opens them, ${on}`, async () => {
        const provider = providers.slack!(home);
        const s = await start(provider, managed);
        let page = await s.update();
        for (const isPrivate of [true, false, false]) {
          page = await s.update(() => provider.turn!(isPrivate));
          expect({ isPrivate, read: await s.agentReads(page) }).toEqual({ isPrivate, read: false });
        }
        await s.set(page.slug, 'visibility', 'world');
        expect(await s.agentReads(await s.update())).toBe(true);
      }, 180_000);
    }

    test('published works in Git: what the owner sets on a page while the sync reads other works counts', async () => {
      const answer = (body: string, type: string, url: string) => ({ status: 200, statusText: 'OK', ok: true, headers: new Headers({ 'content-type': type }), url, body: Buffer.from(body, 'utf8') });
      const entry = (id: string, text: string) => `<entry><id>yt:video:${id}</id><yt:videoId>${id}</yt:videoId><title>Work ${id}</title><link rel="alternate" href="https://www.youtube.com/watch?v=${id}"/>
        <author><name>Alice Example</name></author><published>2026-03-1${id.at(-1)}T12:00:00Z</published><media:group><media:description>${text}</media:description></media:group></entry>`;
      let text = 'zebracorn1';
      let during: (() => Promise<void>) | undefined;
      let second = 'example1232';
      const http = async ({ url }: { url: string }) => {
        if (url.includes('feeds/videos.xml')) return answer(`<?xml version="1.0" encoding="UTF-8"?><feed xmlns:yt="http://www.youtube.com/xml/schemas/2015" xmlns:media="http://search.yahoo.com/mrss/" xmlns="http://www.w3.org/2005/Atom">
          <title>Acme Channel</title><author><name>Alice Example</name></author>${entry('example1231', text)}${entry(second, 'other')}</feed>`, 'application/atom+xml', url);
        if (during && url.includes(second)) { const go = during; during = undefined; await go(); }
        return answer('<html>"isUnlisted":false,"isPrivate":false,"playabilityStatus":{"status":"OK"}</html>', 'text/html', url);
      };
      const s = await start({ dirKey: 'pw_dir', config: { kind: 'published-works', pw_record: 'git', pw_feeds: [{ feed_id: 'youtube-1', kind: 'youtube_channel', fetch_url: 'https://www.youtube.com/feeds/videos.xml?channel_id=UC1234567890abcdef123456',
        display_url: 'https://www.youtube.com/channel/UC1234567890abcdef123456', channel_id: 'UC1234567890abcdef123456', ownership: 'solo', role: 'host', subtype: 'video' }] }, say: () => {},
        sync: (e, id, config) => runPublishedWorksSync(e, id, parsePublishedWorksSourceConfig(config, ''), {} as never, { http } as never) }, false);
      await s.sync();
      const [page] = await s.pages();
      let set = 0;
      during = async () => { set++; await s.set(page!.slug, 'visibility', 'private'); };
      await s.sync(() => { text = 'zebracorn2'; second = 'example1233'; }).catch(error => expect(error).toMatchObject({ code: 'revision_conflict' }));
      expect(set).toBe(1);
      const private_ = async () => { expect({ visibility: (await s.pages())[0]!.frontmatter.visibility, read: await s.agentReads({ slug: page!.slug, text: 'zebracorn' }) }).toEqual({ visibility: 'private', read: false }); };
      await private_();
      expect(git(s.dir, 'log', '-p', '--all')).not.toContain('zebracorn2');
      await s.sync();
      await private_();
      expect((await s.pages())[0]!.compiled_truth).toContain('zebracorn2');
    }, 180_000);

    test('published works in Git: what the owner sets on a page while the sync brings its commit in counts', async () => {
      const answer = (body: string, type: string, url: string) => ({ status: 200, statusText: 'OK', ok: true, headers: new Headers({ 'content-type': type }), url, body: Buffer.from(body, 'utf8') });
      let text = 'zebracorn1';
      const http = async ({ url }: { url: string }) => (url.includes('feeds/videos.xml') ? answer(`<?xml version="1.0" encoding="UTF-8"?><feed xmlns:yt="http://www.youtube.com/xml/schemas/2015" xmlns:media="http://search.yahoo.com/mrss/" xmlns="http://www.w3.org/2005/Atom">
        <title>Acme Channel</title><author><name>Alice Example</name></author>${['example1231', 'example1232'].map(id => `<entry><id>yt:video:${id}</id><yt:videoId>${id}</yt:videoId><title>Work ${id}</title><link rel="alternate" href="https://www.youtube.com/watch?v=${id}"/>
        <author><name>Alice Example</name></author><published>2026-03-1${id.at(-1)}T12:00:00Z</published><media:group><media:description>${text}</media:description></media:group></entry>`).join('')}</feed>`, 'application/atom+xml', url)
        : answer('<html>"isUnlisted":false,"isPrivate":false,"playabilityStatus":{"status":"OK"}</html>', 'text/html', url));
      const s = await start({ dirKey: 'pw_dir', config: { kind: 'published-works', pw_record: 'git', pw_feeds: [{ feed_id: 'youtube-1', kind: 'youtube_channel', fetch_url: 'https://www.youtube.com/feeds/videos.xml?channel_id=UC1234567890abcdef123456',
        display_url: 'https://www.youtube.com/channel/UC1234567890abcdef123456', channel_id: 'UC1234567890abcdef123456', ownership: 'solo', role: 'host', subtype: 'video' }] }, say: () => {},
        sync: (e, id, config) => runPublishedWorksSync(e, id, parsePublishedWorksSourceConfig(config, ''), {} as never, { http } as never) }, false);
      await s.sync();
      const head = () => git(s.dir, 'rev-parse', 'HEAD');
      const before = head();
      const transaction = engine.transaction;
      let closed: string | undefined;
      Object.assign(engine, { transaction: async function (this: BrainEngine, ...args: unknown[]) {
        if (closed === undefined && head() !== before) {
          closed = '';
          closed = (await s.pages()).filter(page => page.compiled_truth.includes('zebracorn1')).at(-1)!.slug;
          await s.set(closed, 'visibility', 'private');
        }
        return Reflect.apply(transaction, this, args);
      } });
      try { await s.sync(() => { text = 'zebracorn2'; }).catch(error => expect(error).toMatchObject({ code: 'revision_conflict' })); } finally { Object.assign(engine, { transaction }); }
      expect(closed).toBeTruthy();
      const page = async () => (await s.pages()).find(({ slug }) => slug === closed)!;
      const private_ = async () => { expect({ visibility: (await page()).frontmatter.visibility, read: await s.agentReads({ slug: closed!, text: 'zebracorn' }) }).toEqual({ visibility: 'private', read: false }); };
      await private_();
      await s.sync();
      await private_();
      expect((await page()).compiled_truth).toContain('zebracorn2');
      for (const other of (await s.pages()).filter(({ slug }) => slug !== closed)) expect(await s.agentReads({ slug: other.slug, text: 'zebracorn2' })).toBe(true);
    }, 180_000);
  });
}

for (const backend of testBackends()) registerSuite(backend);

test('only the lines the page has differ from what the connector wrote', () => {
  const render = '---\ntype: note\ntitle: "A: b"\nvisibility: world\nreadable_by:\n  - bob-example\n\ntags:\n  - one\n---\n\nText\n---\nmore\n';
  expect(withLabels(render, {})).toBe(render);
  expect(withLabels(render, { visibility: 'world', readable_by: ['bob-example'] })).toBe(render);
  const kept = withLabels(render, { visibility: 'private', readable_by: ['alice-example'], title: 'Mine' });
  expect(kept).toContain('---\ntype: note\ntitle: "A: b"\n');
  expect(kept.slice(kept.indexOf('\n---\n'))).toBe('\n---\n\nText\n---\nmore\n');
  expect(parseMarkdown(kept).frontmatter).toMatchObject({ visibility: 'private', readable_by: ['alice-example'] });
  expect(parseMarkdown(withLabels(render, { access: 'private' })).frontmatter).not.toHaveProperty('visibility');
  expect(parseMarkdown(withLabels('Only text.\n', { visibility: 'private' }))).toMatchObject({ compiled_truth: 'Only text.', frontmatter: { visibility: 'private' } });
});

test('a header the edit by lines does not understand is written anew, or not at all', () => {
  const labels = { visibility: 'private', readable_by: ['alice-example'] };
  const cases: Record<string, string> = {
    'Windows line ends': '---\r\ntype: note\r\ntitle: "Hello"\r\n---\r\n\r\nBody\r\nmore\r\n',
    'a byte order mark': '\uFEFF---\ntype: note\ntitle: "Hello"\n---\n\nBody\n',
    'Windows line ends without a type': '---\r\ntitle: "Hello"\r\n---\r\n\r\nBody\r\nmore\r\n',
    'a byte order mark without a type': '\uFEFF---\ntitle: "Hello"\n---\n\nBody\n',
    'an empty header and a line in the text': '---\n---\n\nBody\n---\nmore\n',
    'a comment inside a list': '---\ntype: note\nreadable_by:\n  - alice-example\n# note\n  - bob-example\ntitle: Hello\n---\nBody\n',
    'a space before the colon': '---\ntype: note\nvisibility : world\n---\nBody\n',
    'a quoted key': '---\ntype: note\n"visibility": world\n---\nBody\n',
    'a value over several lines': '---\ntype: note\ntitle: "hello\nvisibility: fake\n  world"\n---\nBody\n',
  };
  for (const [name, text] of Object.entries(cases)) {
    const { frontmatter, ...rest } = parseMarkdown(text);
    expect({ name, ...parseMarkdown(withLabels(text, labels)) }).toEqual({ name, ...rest, frontmatter: { ...frontmatter, ...labels } });
  }
  expect(() => withLabels('---\ntype: note\ntitle: [\n---\nBody\n', labels)).toThrow('could not be read');
});
