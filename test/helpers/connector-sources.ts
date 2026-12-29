/**
 * One small source per connector but Google, against made-up providers: Slack (database-recorded and
 * Git-recorded), meetings, iMessage, Apple Contacts and GitHub. No network.
 */
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runAppleContactsSync } from '../../src/core/apple-contacts/apple-contacts-source.ts';
import { parseAppleContactsSourceConfig } from '../../src/core/apple-contacts/source-config.ts';
import { imessageHelper } from '../../src/core/apple/helper-client.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { parseGitHubSourceConfig, runGitHubSync } from '../../src/core/github-source.ts';
import { runIMessageSync } from '../../src/core/imessage/imessage-source.ts';
import { parseIMessageSourceConfig } from '../../src/core/imessage/source-config.ts';
import { runMeetingsSync } from '../../src/core/meetings/meetings-source.ts';
import { firefliesProvider } from '../../src/core/meetings/providers/fireflies.ts';
import { parseMeetingsSourceConfig } from '../../src/core/meetings/source-config.ts';
import { slackApi } from '../../src/core/slack/client.ts';
import { runSlackSync } from '../../src/core/slack/slack-source.ts';
import { parseSlackSourceConfig } from '../../src/core/slack/source-config.ts';
import { ContactsStub, STUB_TOKEN } from './apple-contacts-stub.ts';
import { issueFixture, json, options } from './connector-fixture.ts';
import { HELPER_TEST_TOKEN, helperFetch, type FakeHelper } from './imessage-helper-fixture.ts';
import { slackFetch, slackTestToken, slackTs, type FakeSlack } from './slack-fixture.ts';

const DAY = 86_400_000;
const NOW = Date.parse('2026-06-15T12:00:00Z');
const OWNER = 'owner@example.invalid';

/**
 * One connector source with one page (`slug` or `contact` when it saves others too). `say` changes what the provider's item says;
 * `rename` gives it another name, and `gone` deletes it or brings it back, where a connector renders those.
 */
export interface ConnectorSource { id: string; sync(full?: boolean): Promise<unknown>; say(text: string): void; root?: string; slug?: string; contact?: string; rename?(name: string): void; gone?(isGone: boolean): void }
/** `tag` goes behind the source's id, for a brain that keeps the sources of earlier cases. */
export type ConnectorSetup = (engine: BrainEngine, home: string, tag?: string) => Promise<ConnectorSource>;

const add = (engine: BrainEngine, id: string, config: Record<string, unknown>, dir: string | null = null) =>
  engine.executeRaw('INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,$2,$3::text::jsonb)', [id, dir, JSON.stringify(config)]);

export const git = (cwd: string, ...args: string[]) => {
  const done = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (done.status !== 0) throw new Error(done.stderr);
  return done.stdout;
};

export const slack = (recorded: 'database' | 'git'): ConnectorSetup => async (engine, home, tag = '') => {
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
  const id = `slack-${recorded}${tag}`;
  await add(engine, id, config);
  let now = NOW;
  return { id, ...(dir ? { root: dir } : {}),
    say: text => { fake.channels[0]!.messages[0]!.text = text; now += 60_000; },
    sync: (full = false) => runSlackSync(engine, id, parseSlackSourceConfig(config, ''), { ...options, full } as typeof options, { now: () => now,
      api: slackApi({ token: slackTestToken(), userAgent: 'gbrain-test', fetchImpl: slackFetch(fake), sleep: async () => {}, minDelayMs: 0, now: () => now }) }) };
};

const meetings: ConnectorSetup = async (engine, _home, tag = '') => {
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
  await add(engine, `meetings${tag}`, config);
  return { id: `meetings${tag}`, say: text => { overview = text; now += 60_000; },
    sync: (full = false) => runMeetingsSync(engine, `meetings${tag}`, parseMeetingsSourceConfig(config, ''), { ...options, full } as typeof options, { now: () => now,
      provider: firefliesProvider({ token: 'synthetic-fixture-key', userAgent: 'gbrain-test', now: () => now, fetchImpl, sleep: async () => {} }) }) };
};

const imessage: ConnectorSetup = async (engine, _home, tag = '') => {
  const alice = '+15555550100';
  const fake: FakeHelper = { token: HELPER_TEST_TOKEN, calls: [], chats: [
    { threadId: alice, displayName: 'Alice Example', participants: [alice], messages: [{ rowid: 10, at: NOW - DAY, text: 'Lunch at noon tomorrow?' }] }] };
  const config = { kind: 'imessage', federated: false };
  await add(engine, `imessage${tag}`, config);
  return { id: `imessage${tag}`, say: text => { fake.chats[0]!.messages[0] = { rowid: 10, at: NOW - DAY, text, edited: true }; },
    sync: (full = false) => runIMessageSync(engine, `imessage${tag}`, parseIMessageSourceConfig(config), { ...options, full } as typeof options,
      { helper: imessageHelper({ sourceId: 'test', port: 47001, token: HELPER_TEST_TOKEN, fetchImpl: helperFetch(fake) }), now: () => NOW }) };
};

let stub: ContactsStub | undefined;
export const stopContactsStub = () => stub?.stop();
export const appleContacts: ConnectorSetup = async (engine, home, tag = '') => {
  stub?.stop();
  const server = stub = new ContactsStub().start();
  let organization = 'Acme Example', family_name = 'Example';
  const card = () => server.upsert('c1', { given_name: 'Alice', family_name, organization, emails: [{ label: null, value: 'alice@example.invalid' }] });
  card();
  for (const n of [2, 3, 4, 5, 6, 7]) server.upsert(`c${n}`, { given_name: `Bob ${n}`, family_name: 'Example', emails: [{ label: null, value: `bob${n}@example.invalid` }] });
  const tokenFile = join(home, 'contacts-token.json');
  writeFileSync(tokenFile, JSON.stringify({ accessToken: STUB_TOKEN }), { mode: 0o600 });
  chmodSync(tokenFile, 0o600);
  const config = { kind: 'apple-contacts', ac_helper_host: '127.0.0.1', ac_helper_port: server.port, ac_token_file: tokenFile, owner_only: true, federated: false };
  await add(engine, `apple-contacts${tag}`, config);
  return { id: `apple-contacts${tag}`, contact: 'c1', say: text => { organization = text; card(); }, rename: name => { family_name = name; card(); },
    gone: isGone => { if (isGone) server.remove('c1'); else card(); },
    sync: (full = false) => runAppleContactsSync(engine, `apple-contacts${tag}`, parseAppleContactsSourceConfig(config), { ...options, full } as never, { log: () => {} } as never) };
};

export const github: ConnectorSetup = async (engine, home, tag = '') => {
  const repo = 'acme/app';
  const issue = { ...issueFixture, number: 1, title: 'Synthetic issue', body: 'The first description.', updated_at: '2026-02-01T00:00:00Z', html_url: `https://github.com/${repo}/issues/1` };
  const dir = join(home, 'github');
  mkdirSync(dir);
  let day = 0;
  const config = { kind: 'github', gh_token_env: 'CONNECTOR_TEST_TOKEN', gh_scope: 'repos', gh_repos: repo };
  await add(engine, `github${tag}`, config, dir);
  const fetch = async (url: string) => {
    const { pathname } = new URL(url);
    if (pathname === `/repos/${repo}/issues`) return json([issue]);
    if (pathname === `/repos/${repo}/issues/1`) return json(issue);
    if (pathname === `/repos/${repo}`) return json({ full_name: repo, private: true, archived: false, default_branch: 'main', description: null });
    return json([]);
  };
  return { id: `github${tag}`, slug: 'gh/acme/app/1', root: dir, say: text => { issue.body = text; issue.updated_at = `2026-03-${String(++day).padStart(2, '0')}T00:00:00Z`; },
    sync: (full = false) => runGitHubSync(engine, `github${tag}`, parseGitHubSourceConfig(config, dir), { sourceId: `github${tag}`, noExtract: true, noEmbed: true, full } as never, fetch) };
};

export const CONNECTOR_SETUPS: Record<string, ConnectorSetup> = { 'Slack, database-recorded': slack('database'), 'Slack, Git-recorded': slack('git'), meetings, iMessage: imessage,
  'Apple Contacts': appleContacts, GitHub: github };
