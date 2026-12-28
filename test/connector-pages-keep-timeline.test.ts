/**
 * A dated note somebody adds to a page a connector keeps stays when the connector writes the page again: a note added
 * by command, a dated one written by hand and an undated one, in the page and, where the source keeps files, in the
 * file. Every connector that renders its own pages: Slack (database-recorded and Git-recorded), meetings, iMessage,
 * Apple Contacts, Google (contacts and mail) and GitHub. PGLite, and PostgreSQL when DATABASE_URL is set. Synthetic data only, no network.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runAppleContactsSync } from '../src/core/apple-contacts/apple-contacts-source.ts';
import { parseAppleContactsSourceConfig } from '../src/core/apple-contacts/source-config.ts';
import { imessageHelper } from '../src/core/apple/helper-client.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { parseGoogleSourceConfig, runGoogleSync } from '../src/core/google/google-source.ts';
import { parseGitHubSourceConfig, runGitHubSync } from '../src/core/github-source.ts';
import { runIMessageSync } from '../src/core/imessage/imessage-source.ts';
import { parseIMessageSourceConfig } from '../src/core/imessage/source-config.ts';
import { serializePageToMarkdown } from '../src/core/markdown.ts';
import { runMeetingsSync } from '../src/core/meetings/meetings-source.ts';
import { firefliesProvider } from '../src/core/meetings/providers/fireflies.ts';
import { parseMeetingsSourceConfig } from '../src/core/meetings/source-config.ts';
import { operationsByName } from '../src/core/operations.ts';
import { slackApi } from '../src/core/slack/client.ts';
import { runSlackSync } from '../src/core/slack/slack-source.ts';
import { parseSlackSourceConfig } from '../src/core/slack/source-config.ts';
import { _resetWriteThroughCacheForTest } from '../src/core/write-through.ts';
import { ContactsStub, STUB_TOKEN } from './helpers/apple-contacts-stub.ts';
import { asOwnPages, contact, issueFixture, json, options, withGoogleAccount } from './helpers/connector-fixture.ts';
import { HELPER_TEST_TOKEN, helperFetch, type FakeHelper } from './helpers/imessage-helper-fixture.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { slackFetch, slackTestToken, slackTs, type FakeSlack } from './helpers/slack-fixture.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const DAY = 86_400_000;
const NOW = Date.parse('2026-06-15T12:00:00Z');
const OWNER = 'owner@example.invalid';
const COMMAND_NOTE = 'Agreed to send the draft on Friday';
const HAND_NOTE = '- **2026-06-02** | Phone call — Prefers mornings';
const LOOSE_NOTE = 'Ask about the harbor trip next time.';

/** One connector source with one page (`slug` when it saves others too): `change` alters what the provider says and `marker` is what that page must then hold. */
interface Source { id: string; sync(full?: boolean): Promise<unknown>; change(): void; marker: string; root?: string; slug?: string }
type Setup = (engine: BrainEngine, home: string) => Promise<Source>;

const add = (engine: BrainEngine, id: string, config: Record<string, unknown>, dir: string | null = null) =>
  engine.executeRaw('INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,$2,$3::text::jsonb)', [id, dir, JSON.stringify(config)]);

const git = (cwd: string, ...args: string[]) => {
  const done = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (done.status !== 0) throw new Error(done.stderr);
  return done.stdout;
};

const slack = (recorded: 'database' | 'git'): Setup => async (engine, home) => {
  const fake: FakeSlack = { teamId: 'TACME00001', users: { UALICE0001: { name: 'Alice Example' } }, calls: [], channels: [
    { id: 'CGENERAL01', name: 'general', messages: [{ ts: slackTs(NOW - DAY), user: 'UALICE0001', text: 'The launch review is at noon.' }] }] };
  const root = join(home, 'slack-brain');
  if (recorded === 'git') {
    mkdirSync(join(root, 'slack'), { recursive: true });
    git(root, 'init', '-q', '-b', 'main');
    git(root, 'config', 'user.email', 'test@example.invalid');
    git(root, 'config', 'user.name', 'Test Example');
    git(root, 'commit', '-q', '--allow-empty', '-m', 'init');
  }
  const dir = recorded === 'git' ? join(root, 'slack') : null;
  const config = { kind: 'slack', s_channels: 'CGENERAL01', s_record: recorded, ...(dir ? { s_dir: dir } : {}), federated: false };
  const id = `slack-${recorded}`;
  await add(engine, id, config);
  let now = NOW;
  return { id, marker: 'The launch review moved to three.', ...(dir ? { root: dir } : {}),
    change: () => { fake.channels[0]!.messages[0]!.text = 'The launch review moved to three.'; now += 60_000; },
    sync: (full = false) => runSlackSync(engine, id, parseSlackSourceConfig(config, ''), { ...options, full } as typeof options, { now: () => now,
      api: slackApi({ token: slackTestToken(), userAgent: 'gbrain-test', fetchImpl: slackFetch(fake), sleep: async () => {}, minDelayMs: 0, now: () => now }) }) };
};

const meetings: Setup = async (engine) => {
  let overview = 'The plan was agreed.';
  let now = NOW;
  const fetchImpl = async (_url: string, init: RequestInit) => {
    const { query } = JSON.parse(String(init.body)) as { query: string };
    const base = { id: 'mtg-aaa111', title: 'Weekly planning', date: NOW - DAY };
    if (query.includes('GbrainUser')) return json({ data: { user: { user_id: 'u-1', email: OWNER, name: 'Owner Example' } } });
    if (query.includes('GbrainTranscripts')) return json({ data: { transcripts: [base] } });
    return json({ data: { transcript: { ...base, duration: 30, transcript_url: 'https://app.fireflies.example/view/a', organizer_email: OWNER,
      participants: [OWNER], meeting_attendees: [{ email: OWNER, displayName: 'Owner Example' }], summary: { overview, action_items: '- Send the follow-up', keywords: [] } } } });
  };
  const config = { kind: 'meetings', m_provider: 'fireflies', m_record: 'database', federated: false };
  await add(engine, 'meetings', config);
  return { id: 'meetings', marker: 'The plan was changed.', change: () => { overview = 'The plan was changed.'; now += 60_000; },
    sync: (full = false) => runMeetingsSync(engine, 'meetings', parseMeetingsSourceConfig(config, ''), { ...options, full } as typeof options, { now: () => now,
      provider: firefliesProvider({ token: 'synthetic-fixture-key', userAgent: 'gbrain-test', now: () => now, fetchImpl, sleep: async () => {} }) }) };
};

const imessage: Setup = async (engine) => {
  const alice = '+15555550100';
  const fake: FakeHelper = { token: HELPER_TEST_TOKEN, calls: [], chats: [
    { threadId: alice, displayName: 'Alice Example', participants: [alice], messages: [{ rowid: 10, at: NOW - DAY, text: 'Lunch at noon tomorrow?' }] }] };
  const config = { kind: 'imessage', federated: false };
  await add(engine, 'imessage', config);
  return { id: 'imessage', marker: 'Lunch at one tomorrow?', change: () => { fake.chats[0]!.messages[0] = { rowid: 10, at: NOW - DAY, text: 'Lunch at one tomorrow?', edited: true }; },
    sync: (full = false) => runIMessageSync(engine, 'imessage', parseIMessageSourceConfig(config), { ...options, full } as typeof options,
      { helper: imessageHelper({ sourceId: 'test', port: 47001, token: HELPER_TEST_TOKEN, fetchImpl: helperFetch(fake) }), now: () => NOW }) };
};

let stub: ContactsStub | undefined;
const appleContacts: Setup = async (engine, home) => {
  stub?.stop();
  const server = stub = new ContactsStub().start();
  const card = (organization: string) => server.upsert('c1', { given_name: 'Alice', family_name: 'Example', organization, emails: [{ label: null, value: 'alice@example.invalid' }] });
  card('Acme Example');
  const tokenFile = join(home, 'contacts-token.json');
  writeFileSync(tokenFile, JSON.stringify({ accessToken: STUB_TOKEN }), { mode: 0o600 });
  chmodSync(tokenFile, 0o600);
  const config = { kind: 'apple-contacts', ac_helper_host: '127.0.0.1', ac_helper_port: server.port, ac_token_file: tokenFile, owner_only: true, federated: false };
  await add(engine, 'apple-contacts', config);
  return { id: 'apple-contacts', marker: 'Harbor Example', change: () => card('Harbor Example'),
    sync: (full = false) => runAppleContactsSync(engine, 'apple-contacts', parseAppleContactsSourceConfig(config), { ...options, full } as never, { log: () => {} } as never) };
};

const googleContacts: Setup = async (engine, home) => {
  let company = 'Acme Example';
  const dir = join(home, 'google-contacts');
  const config = { kind: 'google', g_account: OWNER, g_services: 'contacts', g_access: 'env', g_token_env: 'CONNECTOR_TEST_TOKEN' };
  await add(engine, 'google-contacts', config, dir);
  const fetch = withGoogleAccount(async (url: string) => {
    if (new URL(url).pathname !== '/v1/people/me/connections') throw new Error(`Unexpected Google fixture route: ${url}`);
    return json({ connections: [{ ...contact('c1', 'Alice Example'), organizations: [{ name: company }] }], nextSyncToken: company });
  }, OWNER);
  return { id: 'google-contacts', root: dir, marker: 'Harbor Example', change: () => { company = 'Harbor Example'; },
    sync: (full = false) => runGoogleSync(engine, 'google-contacts', parseGoogleSourceConfig(config, dir), { ...options, sourceId: 'google-contacts', full } as never, fetch) };
};

const gmail: Setup = async (engine, home) => {
  const at = Math.floor(Date.now() / 1000) * 1000 - 2 * DAY;
  const messages = [{ id: '18c2f4a9b3d20001', at, body: 'The draft is attached.' }];
  const thread = '17aa00000000a001';
  const dir = join(home, 'gmail');
  const config = { kind: 'google', g_account: OWNER, g_services: 'gmail', g_history_days: 30, g_access: 'env', g_token_env: 'CONNECTOR_TEST_TOKEN' };
  await add(engine, 'gmail', config, dir);
  const history = () => String(1000 + messages.length);
  const fetch = withGoogleAccount(async (url: string) => {
    const { pathname, searchParams } = new URL(url);
    if (pathname.endsWith('/settings/sendAs')) return json({ sendAs: [] });
    if (pathname.endsWith('/users/me/profile')) return json({ emailAddress: OWNER, historyId: history() });
    if (pathname.endsWith('/users/me/messages')) return json({ messages: messages.map(m => ({ id: m.id, threadId: thread })) });
    if (pathname.endsWith('/users/me/history')) return json({ historyId: history(), history: searchParams.get('startHistoryId') === history() ? [] : [{ messages: [{ threadId: thread }] }] });
    if (pathname.endsWith(`/users/me/threads/${thread}`)) return json({ id: thread, messages: messages.map(m => ({ id: m.id, threadId: thread, labelIds: [], internalDate: String(m.at),
      payload: { mimeType: 'text/plain', headers: [{ name: 'From', value: 'Alice Example <alice@example.invalid>' }, { name: 'To', value: OWNER }, { name: 'Subject', value: 'Draft' }],
        body: { data: Buffer.from(m.body).toString('base64url') } } })) });
    throw new Error(`Unexpected Google fixture route: ${url}`);
  }, OWNER);
  return { id: 'gmail', root: dir, marker: 'A second draft follows.', change: () => { messages.push({ id: '18c2f4a9b3d20002', at: at + DAY, body: 'A second draft follows.' }); },
    sync: (full = false) => runGoogleSync(engine, 'gmail', parseGoogleSourceConfig(config, dir), { ...options, sourceId: 'gmail', full } as never, fetch) };
};

const github: Setup = async (engine, home) => {
  const repo = 'acme/app';
  const issue = { ...issueFixture, number: 1, title: 'Synthetic issue', body: 'The first description.', updated_at: '2026-02-01T00:00:00Z', html_url: `https://github.com/${repo}/issues/1` };
  const dir = join(home, 'github');
  mkdirSync(dir);
  const config = { kind: 'github', gh_token_env: 'CONNECTOR_TEST_TOKEN', gh_scope: 'repos', gh_repos: repo };
  await add(engine, 'github', config, dir);
  const fetch = async (url: string) => {
    const { pathname } = new URL(url);
    if (pathname === `/repos/${repo}/issues`) return json([issue]);
    if (pathname === `/repos/${repo}/issues/1`) return json(issue);
    if (pathname === `/repos/${repo}`) return json({ full_name: repo, private: true, archived: false, default_branch: 'main', description: null });
    return json([]);
  };
  return { id: 'github', slug: 'gh/acme/app/1', root: dir, marker: 'The second description.', change: () => { issue.body = 'The second description.'; issue.updated_at = '2026-03-01T00:00:00Z'; },
    sync: (full = false) => runGitHubSync(engine, 'github', parseGitHubSourceConfig(config, dir), { sourceId: 'github', noExtract: true, noEmbed: true, full } as never, fetch) };
};

const SETUPS: Record<string, Setup> = { 'Slack, database-recorded': slack('database'), 'Slack, Git-recorded': slack('git'), meetings, iMessage: imessage,
  'Apple Contacts': appleContacts, 'Google Contacts': googleContacts, Gmail: gmail, GitHub: github };

for (const backend of testBackends()) describe(`a connector page keeps the notes somebody added (${backend})`, () => {
  let home: string;
  let engine: BrainEngine;
  let close: () => Promise<void>;
  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), 'gbrain-connector-timeline-'));
    ({ engine, close } = await isolatedSharedSkillsEngine(backend === 'postgres' ? requirePostgresTestDatabase() : undefined));
    await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
  }, 180_000);
  afterAll(async () => { stub?.stop(); await close(); rmSync(home, { recursive: true, force: true }); });

  for (const [name, setup] of Object.entries(SETUPS)) test(name, async () => withEnv({ GBRAIN_HOME: home, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined, CONNECTOR_TEST_TOKEN: 'synthetic' }, async () => {
    _resetWriteThroughCacheForTest();
    const source = await setup(engine, home);
    const first = await source.sync() as { failedFiles?: number };
    expect(first.failedFiles ?? 0).toBe(0);
    const pages = await engine.executeRaw<{ slug: string; source_path: string }>('SELECT slug, source_path FROM pages WHERE source_id=$1 AND deleted_at IS NULL AND slug=COALESCE($2,slug)', [source.id, source.slug ?? null]);
    expect(pages).toHaveLength(1);
    const { slug, source_path: path } = pages[0]!;
    const page = async () => (await engine.getPage(slug, { sourceId: source.id }))!;
    const ctx = { engine, config: { engine: engine.kind }, remote: false, dryRun: false, sourceId: source.id, logger: { info() {}, warn() {}, error() {} } } as never;

    const before = await page();
    await operationsByName.put_page!.handler(ctx, { slug, expected_revision: (await engine.readPageSnapshot(slug, { sourceId: source.id }))!.revision,
      content: serializePageToMarkdown({ ...before, timeline: `${HAND_NOTE}\n\n${LOOSE_NOTE}` }, await engine.getTags(slug, { sourceId: source.id })) });
    await operationsByName.add_timeline_entry!.handler(ctx, { slug, date: '2026-06-03', summary: COMMAND_NOTE, source: 'owner note' });
    const noted = await page();
    for (const note of [COMMAND_NOTE, HAND_NOTE, LOOSE_NOTE]) expect(noted.timeline).toContain(note);

    const remembered = name === 'GitHub' ? 'Alice asked for this issue' : null;
    if (remembered) await asOwnPages(engine, source.id, () => operationsByName.remember!.handler(ctx, { fact: remembered, entity: slug, source_id: source.id, provenance: 'owner note', content_origin: 'user_said', infer_entity: false }));

    source.change();
    const result = await source.sync() as { failedFiles?: number };
    expect(result.failedFiles ?? 0).toBe(0);
    const after = await page();
    expect(after.compiled_truth).toContain(source.marker);
    if (remembered) expect(after.compiled_truth).toContain(remembered);
    expect(after.timeline).toBe(noted.timeline);
    if (source.root) for (const text of [source.marker, COMMAND_NOTE, HAND_NOTE, LOOSE_NOTE]) expect(readFileSync(join(source.root, path), 'utf8')).toContain(text);
    if (name === 'Slack, Git-recorded') expect(git(source.root!, 'status', '--porcelain')).toBe('');
    const entries = await engine.getTimeline(slug, { sourceId: source.id });
    expect(entries.map(entry => entry.summary).sort()).toEqual([COMMAND_NOTE, 'Prefers mornings'].sort());

    await source.sync();
    expect((await page()).content_hash).toBe(after.content_hash);

    // A note an earlier release dropped is still in the page's history: revert brings it back, and the next sync keeps it.
    const revision = async () => (await engine.readPageSnapshot(slug, { sourceId: source.id }))!.revision;
    await operationsByName.put_page!.handler(ctx, { slug, expected_revision: await revision(), content: serializePageToMarkdown({ ...after, timeline: '' }, await engine.getTags(slug, { sourceId: source.id })) });
    expect((await page()).timeline).not.toContain(LOOSE_NOTE);
    const versions = await operationsByName.get_versions!.handler(ctx, { slug, include_body: true }) as Array<{ id: number; timeline?: string }>;
    const saved = versions.find(version => version.timeline?.includes(LOOSE_NOTE))!;
    await operationsByName.revert_version!.handler(ctx, { slug, version_id: saved.id, expected_revision: await revision() });
    expect((await page()).timeline).toBe(noted.timeline);
    await source.sync(true);
    expect((await page()).timeline).toBe(noted.timeline);
    expect((await page()).compiled_truth).toContain(source.marker);
  }), 180_000);
});
