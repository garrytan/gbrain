/**
 * #13154: On a managed brain with a claimed worktree, editing, committing, or moving
 * one connector page file must never wedge the entire connector source.
 *
 * The owner's edited/committed/moved file is never overwritten; the single refused item
 * fails alone, counts toward an item hold across 3 runs, and is skipped on run 4 while
 * new and untouched items continue importing cleanly across all 5 connector families
 * (Gmail, meetings, Slack, GitHub, Google Contacts) plus the GitHub repository card.
 *
 * PGLite here; PostgreSQL 16 through test/e2e/connector-owner-file-refusal-13154-postgres.test.ts.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { readAllSourceHolds, requestHoldRetry } from '../src/core/connectors/item-holds-store.ts';
import { parseGitHubSourceConfig, runGitHubSync } from '../src/core/github-source.ts';
import { parseGoogleSourceConfig, runGoogleSync } from '../src/core/google/google-source.ts';
import { runMeetingsSync } from '../src/core/meetings/meetings-source.ts';
import { firefliesProvider } from '../src/core/meetings/providers/fireflies.ts';
import { parseMeetingsSourceConfig } from '../src/core/meetings/source-config.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { slackApi } from '../src/core/slack/client.ts';
import { runSlackSync } from '../src/core/slack/slack-source.ts';
import { parseSlackSourceConfig } from '../src/core/slack/source-config.ts';
import { contact, createConnectorFixture, googleConfig, json, options, settleConnectorWrites, withGoogleAccount } from './helpers/connector-fixture.ts';
import { slackFetch, slackTestToken, slackTs, type FakeSlack } from './helpers/slack-fixture.ts';
import { withEnv } from './helpers/with-env.ts';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
// Anchor to a UTC noon in the recent past so DAY_NOON - DAY and DAY_NOON are always distinct UTC days.
const DAY_NOON = Math.floor((Date.now() - 12 * HOUR) / DAY) * DAY + 12 * HOUR;
const OWNER_EMAIL = 'owner@example.invalid';
const OWNER_NOTE = '\n## Owner notes\n\nAlice Example asked for the Q4 memo before Friday.\n';
const SECOND_ITEM_MARKER = 'Second connector item arrived cleanly.';

const { engines, env, boundSource, setup, teardown } = createConnectorFixture();
beforeAll(setup, 180_000);
afterAll(teardown);

function runGit(dir: string, ...args: string[]): string {
  return execFileSync('git', ['-C', dir, '-c', 'user.name=Test Example', '-c', 'user.email=test@example.invalid', ...args], { encoding: 'utf8' });
}

interface ConnectorHarness {
  config: (dir: string) => Record<string, unknown>;
  sync: (engine: BrainEngine, sourceId: string, cfg: Record<string, unknown>, dir: string, runIndex: number, extra?: { full?: boolean }) => Promise<{ status: string }>;
  mutateFirstUpstream: () => void;
  addSecondUpstream: () => void;
  selectTargetPath: (pages: Array<{ slug: string; source_path: string }>) => string;
  expectsHold: boolean;
}

function makeMeetingsHarness(mutateUpstream: boolean): ConnectorHarness {
  const meetings = [{ id: 'mtg-alpha-1', at: DAY_NOON - DAY, overview: 'Initial planning notes.' }];
  const fetchImpl = async (_url: string, init: RequestInit) => {
    const { query, variables } = JSON.parse(String(init.body));
    if (query.includes('GbrainUser')) {
      return json({ data: { user: { user_id: 'u-owner', email: OWNER_EMAIL, name: 'Owner Example' } } });
    }
    if (query.includes('GbrainTranscripts')) {
      return json({
        data: {
          transcripts: Number(variables.skip) > 0
            ? []
            : meetings.map(m => ({ id: m.id, title: `Sync ${m.id}`, date: m.at })),
        },
      });
    }
    const found = meetings.find(m => m.id === variables.id)!;
    return json({
      data: {
        transcript: {
          id: found.id,
          title: `Sync ${found.id}`,
          date: found.at,
          duration: 30,
          organizer_email: OWNER_EMAIL,
          participants: [OWNER_EMAIL],
          meeting_attendees: [],
          summary: { overview: found.overview, action_items: [], keywords: [] },
        },
      },
    });
  };
  return {
    config: dir => ({ kind: 'meetings', m_provider: 'fireflies', m_record: 'git', m_dir: dir, federated: false }),
    mutateFirstUpstream: () => {
      if (mutateUpstream) meetings[0]!.overview = 'Updated planning notes from upstream.';
    },
    addSecondUpstream: () => {
      meetings.push({ id: 'mtg-beta-2', at: DAY_NOON - 2 * HOUR, overview: SECOND_ITEM_MARKER });
    },
    selectTargetPath: pages => pages[0]!.source_path,
    expectsHold: true,
    sync: (engine, sourceId, cfg, _dir, runIndex, extra) => {
      const now = () => DAY_NOON + runIndex * HOUR;
      return runMeetingsSync(engine, sourceId, parseMeetingsSourceConfig(cfg, ''), { ...options, ...extra }, {
        now,
        provider: firefliesProvider({ token: 'synthetic', userAgent: 'gbrain-test', fetchImpl: fetchImpl as never, sleep: async () => {}, now }),
      });
    },
  };
}

function makeSlackHarness(): ConnectorHarness {
  const msg = (at: number, text: string, seq = 1) => ({ ts: slackTs(at, seq), user: 'UALICE0001', text });
  const channel = { id: 'CGENERAL01', name: 'general', messages: [msg(DAY_NOON - DAY, 'Initial channel message.')] };
  const fake: FakeSlack = {
    teamId: 'TACME00001',
    users: { UALICE0001: { name: 'Alice Example' } },
    calls: [],
    channels: [channel],
  };
  return {
    config: dir => ({ kind: 'slack', s_channels: ['CGENERAL01'], s_record: 'git', s_dir: dir, federated: false }),
    mutateFirstUpstream: () => {
      channel.messages.push(msg(DAY_NOON - DAY + 2000, 'Follow-up message on the same day.', 2));
    },
    addSecondUpstream: () => {
      channel.messages.push(msg(DAY_NOON, SECOND_ITEM_MARKER, 1));
    },
    selectTargetPath: pages => pages[0]!.source_path,
    expectsHold: true,
    sync: (engine, sourceId, cfg, _dir, runIndex, extra) => {
      const now = () => DAY_NOON + runIndex * HOUR;
      return runSlackSync(engine, sourceId, parseSlackSourceConfig(cfg, ''), { ...options, ...extra }, {
        now,
        api: slackApi({ token: slackTestToken(), userAgent: 'gbrain-test', fetchImpl: slackFetch(fake) as never, sleep: async () => {}, now }),
      });
    },
  };
}

function makeGitHubHarness(target: 'issue' | 'repo_card'): ConnectorHarness {
  const makeIssue = (repo: string, number: number, body: string, at: number) => ({
    number,
    title: `Issue ${repo}#${number}`,
    state: 'open',
    body,
    created_at: '2026-01-01T00:00:00Z',
    updated_at: new Date(at).toISOString().slice(0, 19) + 'Z',
    labels: [],
    assignees: [],
    user: { login: 'alice-example' },
    html_url: `https://github.com/${repo}/issues/${number}`,
  });
  const repos = target === 'repo_card' ? ['acme-example/app', 'acme-example/second'] : ['acme-example/app'];
  const byRepo: Record<string, Array<ReturnType<typeof makeIssue>>> = {
    'acme-example/app': [makeIssue('acme-example/app', 1, 'Initial issue body.', DAY_NOON - DAY)],
    'acme-example/second': [],
  };
  const fetchImpl = async (url: string) => {
    const u = new URL(url);
    const since = u.searchParams.get('since');
    const match = /^\/repos\/([^/]+\/[^/]+)(.*)$/.exec(u.pathname);
    if (!match) throw new Error(`Unexpected GitHub route: ${u.pathname}`);
    const repo = match[1]!;
    const tail = match[2]!;
    const list = byRepo[repo] ?? [];
    if (tail === '/issues') return json(list.filter(item => !since || item.updated_at >= since));
    if (tail === '/pulls' || tail.endsWith('/comments')) return json([]);
    const itemNum = /^\/issues\/(\d+)$/.exec(tail)?.[1];
    if (itemNum) return json(list.find(item => item.number === Number(itemNum)));
    return json({ full_name: repo, private: true, default_branch: 'main' });
  };
  return {
    config: () => ({ kind: 'github', gh_scope: 'repos', gh_repos: repos.join(','), gh_token_env: 'CONNECTOR_TEST_TOKEN', federated: false }),
    mutateFirstUpstream: () => {
      if (target === 'issue') {
        byRepo['acme-example/app']![0] = makeIssue('acme-example/app', 1, 'Updated issue body upstream.', DAY_NOON);
      }
    },
    addSecondUpstream: () => {
      if (target === 'repo_card') {
        // Second item lives in the second repo listed AFTER the edited repo card, proving later repos are still read.
        byRepo['acme-example/second']!.push(makeIssue('acme-example/second', 1, SECOND_ITEM_MARKER, DAY_NOON + 1000));
      } else {
        byRepo['acme-example/app']!.push(makeIssue('acme-example/app', 2, SECOND_ITEM_MARKER, DAY_NOON + 1000));
      }
    },
    selectTargetPath: pages => {
      if (target === 'repo_card') {
        const card = pages.find(p => p.slug.endsWith('acme-example/app/repo') || p.source_path.endsWith('acme-example/app/repo.md') || !/\/\d+\.md$/.test(p.source_path));
        if (!card) throw new Error(`Could not locate GitHub repo card page among: ${JSON.stringify(pages)}`);
        return card.source_path;
      }
      const issue = pages.find(p => p.source_path.endsWith('/1.md'));
      if (!issue) throw new Error(`Could not locate GitHub issue #1 page among: ${JSON.stringify(pages)}`);
      return issue.source_path;
    },
    expectsHold: target === 'issue',
    sync: (engine, sourceId, cfg, dir, _runIndex, extra) =>
      runGitHubSync(engine, sourceId, parseGitHubSourceConfig(cfg, dir), { ...options, ...extra }, fetchImpl as never),
  };
}

function makeContactsHarness(): ConnectorHarness {
  const connections = [{ ...contact('first', 'First Example'), organizations: [{ name: 'Acme Example' }] }];
  let version = 1;
  const fetchImpl = async (url: string) => {
    if (url.includes('/settings/sendAs')) return json({ sendAs: [] });
    return json({ connections, nextSyncToken: `contacts-sync-${version}` });
  };
  return {
    config: () => ({ ...googleConfig, federated: false }),
    mutateFirstUpstream: () => {
      version++;
      connections[0] = { ...connections[0]!, organizations: [{ name: 'Beta Example' }] };
    },
    addSecondUpstream: () => {
      version++;
      connections.push({ ...contact('second', 'Second Example'), organizations: [{ name: SECOND_ITEM_MARKER }] });
    },
    selectTargetPath: pages => pages[0]!.source_path,
    expectsHold: true,
    sync: (engine, sourceId, cfg, dir, _runIndex, extra) =>
      runGoogleSync(engine, sourceId, parseGoogleSourceConfig(cfg, dir), { ...options, ...extra }, withGoogleAccount(fetchImpl as never)),
  };
}

function makeGmailHarness(): ConnectorHarness {
  const cfgBase = { ...googleConfig, g_services: 'gmail', g_history_days: 30, federated: false };
  const makeMail = (id: string, threadId: string, at: number, text: string) => ({
    id,
    threadId,
    labelIds: ['INBOX'],
    internalDate: String(at),
    payload: {
      mimeType: 'text/plain',
      body: { data: Buffer.from(text).toString('base64url') },
      headers: [
        { name: 'From', value: 'Alice Example <alice-example@example.invalid>' },
        { name: 'To', value: OWNER_EMAIL },
        { name: 'Subject', value: `Thread ${threadId}` },
      ],
    },
  });
  const THREAD_ONE = '17ee00000000a111';
  const THREAD_TWO = '17ee00000000a222';
  const mails = [makeMail('18ee00000000a111', THREAD_ONE, DAY_NOON - 3 * DAY, 'Initial thread body.')];
  const fetchImpl = async (url: string) => {
    const u = new URL(url);
    const q = u.searchParams.get('q') ?? '';
    const parseBound = (word: string, fallback: number) => Number(new RegExp(`${word}:(\\d+)`).exec(q)?.[1] ?? fallback) * 1000;
    if (u.pathname.endsWith('/settings/sendAs')) return json({ sendAs: [] });
    if (u.pathname.endsWith('/users/me/profile')) return json({ emailAddress: OWNER_EMAIL, historyId: String(7000 + mails.length) });
    if (u.pathname.endsWith('/users/me/messages')) {
      const after = parseBound('after', 0);
      const before = parseBound('before', Number.POSITIVE_INFINITY);
      return json({
        messages: mails
          .filter(m => Number(m.internalDate) >= after && Number(m.internalDate) < before)
          .map(m => ({ id: m.id, threadId: m.threadId })),
      });
    }
    if (u.pathname.endsWith('/users/me/history')) {
      const start = Number(u.searchParams.get('startHistoryId')) - 7000;
      return json({
        historyId: String(7000 + mails.length),
        history: mails.slice(start).map((m, idx) => ({
          id: String(7001 + idx),
          messagesAdded: [{ message: { id: m.id, threadId: m.threadId, labelIds: m.labelIds } }],
        })),
      });
    }
    const tid = /\/threads\/([^/]+)$/.exec(u.pathname)?.[1];
    if (!tid) throw new Error(`Unexpected Gmail route: ${u.pathname}`);
    return json({ id: tid, messages: mails.filter(m => m.threadId === tid) });
  };
  return {
    config: () => cfgBase,
    mutateFirstUpstream: () => {
      mails.push(makeMail('18ee00000000a112', THREAD_ONE, DAY_NOON - 2 * HOUR, 'Upstream reply on first thread.'));
    },
    addSecondUpstream: () => {
      mails.push(makeMail('18ee00000000a113', THREAD_TWO, DAY_NOON - HOUR, SECOND_ITEM_MARKER));
    },
    selectTargetPath: pages => pages[0]!.source_path,
    expectsHold: true,
    sync: (engine, sourceId, cfg, dir, _runIndex, extra) =>
      runGoogleSync(engine, sourceId, parseGoogleSourceConfig(cfg, dir), { ...options, ...extra }, withGoogleAccount(fetchImpl as never, OWNER_EMAIL)),
  };
}

type OwnerAction = {
  expectedHoldCode: 'file_database_drift' | 'canonical_file_missing' | null;
  apply: (filePath: string, dir: string) => string | null;
};

const OWNER_ACTIONS: Record<string, OwnerAction> = {
  'edited locally': {
    expectedHoldCode: 'file_database_drift',
    apply: filePath => {
      appendFileSync(filePath, OWNER_NOTE);
      return filePath;
    },
  },
  'edited and committed': {
    expectedHoldCode: 'file_database_drift',
    apply: (filePath, dir) => {
      appendFileSync(filePath, OWNER_NOTE);
      runGit(dir, 'add', '-A');
      runGit(dir, 'commit', '-q', '-m', 'owner notes');
      return filePath;
    },
  },
  'moved': {
    expectedHoldCode: 'canonical_file_missing',
    apply: (filePath, dir) => {
      appendFileSync(filePath, OWNER_NOTE);
      const movedPath = join(dir, 'owner-moved-note.md');
      renameSync(filePath, movedPath);
      return movedPath;
    },
  },
  'untouched (control)': {
    expectedHoldCode: null,
    apply: () => null,
  },
};

const CONNECTORS: Record<string, () => ConnectorHarness> = {
  'gmail': makeGmailHarness,
  'meetings': () => makeMeetingsHarness(true),
  'meetings (unchanged upstream in lookback)': () => makeMeetingsHarness(false),
  'slack': makeSlackHarness,
  'github issue': () => makeGitHubHarness('issue'),
  'github repo card': () => makeGitHubHarness('repo_card'),
  'google contacts': makeContactsHarness,
};

async function initGitBoundSource(engine: BrainEngine, buildConfig: (dir: string) => Record<string, unknown>) {
  // boundSource creates dir and claims worktree; initialize git in that worktree for commit checks.
  const f = await boundSource(engine, buildConfig('/tmp/placeholder'));
  const cfg = buildConfig(f.dir);
  await disposePersistenceConsumer(engine);
  await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
  await engine.executeRaw('UPDATE sources SET config=$2::text::jsonb WHERE id=$1', [f.id, JSON.stringify(cfg)]);
  await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
  runGit(f.dir, 'init', '-q', '-b', 'main');
  runGit(f.dir, 'config', 'user.name', 'Test Example');
  runGit(f.dir, 'config', 'user.email', 'test@example.invalid');
  runGit(f.dir, 'commit', '-q', '--allow-empty', '-m', 'init');
  return { id: f.id, dir: f.dir, cfg };
}

describe('managed connector per-page owner-file refusal holds and advances (#13154)', () => {
  for (const [connectorName, createHarness] of Object.entries(CONNECTORS)) {
    for (const [actionName, action] of Object.entries(OWNER_ACTIONS)) {
      test(`${connectorName}: file ${actionName} preserves owner text, holds refused item, and imports new items`, async () => withEnv(env, async () => {
        for (const engine of engines) {
          const harness = createHarness();
          const { id, dir, cfg } = await initGitBoundSource(engine, harness.config);
          await harness.sync(engine, id, cfg, dir, 0);
          await settleConnectorWrites(engine, id);

          const pages = await engine.executeRaw<{ slug: string; source_path: string }>(
            'SELECT slug, source_path FROM pages WHERE source_id=$1 AND deleted_at IS NULL ORDER BY id',
            [id],
          );
          const targetRel = harness.selectTargetPath(pages);
          const preservedPath = action.apply(join(dir, targetRel), dir);

          harness.mutateFirstUpstream();
          harness.addSecondUpstream();

          const statuses: string[] = [];
          for (let runIdx = 1; runIdx <= 4; runIdx++) {
            const res = await harness.sync(engine, id, cfg, dir, runIdx);
            statuses.push(res.status);
          }
          await settleConnectorWrites(engine, id);

          // Run 4 settles to up_to_date (held item skipped, or repo card preserved, or control unchanged).
          expect(statuses.at(-1)).toBe('up_to_date');

          // Owner's edited/committed/moved text must NEVER be overwritten or lost.
          if (preservedPath) {
            expect(readFileSync(preservedPath, 'utf8')).toContain('Q4 memo before Friday');
          }

          // New/second item MUST arrive in the database despite the single refused page.
          const secondPages = await engine.executeRaw<{ slug: string }>(
            `SELECT slug FROM pages WHERE source_id=$1 AND deleted_at IS NULL AND compiled_truth LIKE '%${SECOND_ITEM_MARKER}%'`,
            [id],
          );
          expect(secondPages).toHaveLength(1);

          // Hold state check: holdable connectors record exactly 1 content hold with the expected code.
          const holds = (await readAllSourceHolds(engine, { sourceIds: [id] }))[0]?.held ?? [];
          if (action.expectedHoldCode && harness.expectsHold) {
            expect(statuses.slice(0, 3)).toEqual(['partial', 'partial', 'partial']);
            expect(holds).toHaveLength(1);
            expect(holds[0]).toMatchObject({ code: action.expectedHoldCode, class: 'content', state: 'held' });
          } else {
            expect(holds).toHaveLength(0);
          }

          // For GitHub repo card, verify --full sync also leaves owner's edited/moved card untouched and keeps syncing.
          if (connectorName === 'github repo card' && preservedPath) {
            const fullRes = await harness.sync(engine, id, cfg, dir, 5, { full: true });
            await settleConnectorWrites(engine, id);
            expect(fullRes.status).not.toBe('partial');
            expect(readFileSync(preservedPath, 'utf8')).toContain('Q4 memo before Friday');
          }
        }
      }), 180_000);
    }
  }

  test('mass missing files (5+ at once) trips the outage breaker: nothing is held and restoring files lets updates land', async () => withEnv(env, async () => {
    for (const engine of engines) {
      const makeIssue = (number: number, body: string, at: number) => ({
        number,
        title: `Bulk issue #${number}`,
        state: 'open',
        body,
        created_at: '2026-01-01T00:00:00Z',
        updated_at: new Date(at).toISOString().slice(0, 19) + 'Z',
        labels: [],
        assignees: [],
        user: { login: 'alice-example' },
        html_url: `https://github.com/acme-example/app/issues/${number}`,
      });
      const issues = Array.from({ length: 5 }, (_, i) => makeIssue(i + 1, `Original bulk body ${i + 1}.`, DAY_NOON - DAY));
      const fetchImpl = async (url: string) => {
        const u = new URL(url);
        const since = u.searchParams.get('since');
        if (u.pathname.endsWith('/issues')) return json(issues.filter(i => !since || i.updated_at >= since));
        if (u.pathname.endsWith('/pulls') || u.pathname.endsWith('/comments')) return json([]);
        const num = /\/issues\/(\d+)$/.exec(u.pathname)?.[1];
        if (num) return json(issues.find(i => i.number === Number(num)));
        return json({ full_name: 'acme-example/app', private: true, default_branch: 'main' });
      };
      const cfgFn = () => ({ kind: 'github', gh_scope: 'repos', gh_repos: 'acme-example/app', gh_token_env: 'CONNECTOR_TEST_TOKEN', federated: false });
      const { id, dir, cfg } = await initGitBoundSource(engine, cfgFn);
      const parsed = parseGitHubSourceConfig(cfg, dir);
      await runGitHubSync(engine, id, parsed, options, fetchImpl as never);
      await settleConnectorWrites(engine, id);

      // Simulate 5 files disappearing at once (e.g. switched branch / unmounted folder), plus a 6th brand-new item.
      const saved = new Map<string, string>();
      for (let n = 1; n <= 5; n++) {
        const p = join(dir, `gh/acme-example/app/${n}.md`);
        saved.set(p, readFileSync(p, 'utf8'));
        renameSync(p, `${p}.parked`);
        issues[n - 1] = makeIssue(n, `Updated bulk body ${n}.`, DAY_NOON);
      }
      issues.push(makeIssue(6, SECOND_ITEM_MARKER, DAY_NOON + 1000));

      for (let runIdx = 0; runIdx < 3; runIdx++) {
        const res = await runGitHubSync(engine, id, parsed, options, fetchImpl as never);
        expect(res.status).toBe('partial');
      }
      await settleConnectorWrites(engine, id);

      // Outage breaker: zero items held, yet the 6th new item still arrived.
      expect((await readAllSourceHolds(engine, { sourceIds: [id] }))[0]?.held ?? []).toHaveLength(0);
      expect(await engine.executeRaw(
        `SELECT slug FROM pages WHERE source_id=$1 AND deleted_at IS NULL AND compiled_truth LIKE '%${SECOND_ITEM_MARKER}%'`,
        [id],
      )).toHaveLength(1);

      // Restore the 5 files: the next sync updates all 5 cleanly without needing retry-held.
      for (const [p, bytes] of saved.entries()) writeFileSync(p, bytes, 'utf8');
      const recovered = await runGitHubSync(engine, id, parsed, options, fetchImpl as never);
      await settleConnectorWrites(engine, id);
      expect(recovered.status).toBe('synced');
      const updated = await engine.executeRaw<{ n: number }>(
        `SELECT count(*)::int AS n FROM pages WHERE source_id=$1 AND deleted_at IS NULL AND compiled_truth LIKE '%Updated bulk body%'`,
        [id],
      );
      expect(updated[0]!.n).toBe(5);
    }
  }), 180_000);

  test('Slack keeps the coverage window open for an old refused day past lookbackDays while still importing newer days', async () => withEnv(env, async () => {
    for (const engine of engines) {
      const msg = (at: number, text: string, seq = 1) => ({ ts: slackTs(at, seq), user: 'UALICE0001', text });
      const channel = { id: 'CGENERAL01', name: 'general', messages: [msg(DAY_NOON - 15 * DAY, 'Old Slack day initial message.')] };
      const fake: FakeSlack = {
        teamId: 'TACME00001',
        users: { UALICE0001: { name: 'Alice Example' } },
        calls: [],
        channels: [channel],
      };
      const cfgFn = (dir: string) => ({ kind: 'slack', s_channels: ['CGENERAL01'], s_record: 'git', s_dir: dir, s_history_days: 30, s_lookback_days: 7, federated: false });
      const { id, dir, cfg } = await initGitBoundSource(engine, cfgFn);
      const parsed = parseSlackSourceConfig(cfg, '');
      const syncAt = (nowMs: number) => {
        const now = () => nowMs;
        return runSlackSync(engine, id, parsed, options, {
          now,
          api: slackApi({ token: slackTestToken(), userAgent: 'gbrain-test', fetchImpl: slackFetch(fake) as never, sleep: async () => {}, now }),
        });
      };

      // Initial sync 14 days ago commits committed_to = DAY_NOON - 14d.
      await syncAt(DAY_NOON - 14 * DAY);
      await settleConnectorWrites(engine, id);
      const [firstPage] = await engine.executeRaw<{ source_path: string }>('SELECT source_path FROM pages WHERE source_id=$1 AND deleted_at IS NULL', [id]);
      const fullPath = join(dir, firstPage!.source_path);
      const original = readFileSync(fullPath, 'utf8');
      writeFileSync(fullPath, original + OWNER_NOTE, 'utf8');

      // Day A (-15d) gets a follow-up message (older than 7d lookback from DAY_NOON) while Day B (-1d) arrives fresh.
      channel.messages.push(msg(DAY_NOON - 15 * DAY + 2000, 'Old Slack day follow-up after owner edit.', 2));
      channel.messages.push(msg(DAY_NOON - DAY, SECOND_ITEM_MARKER, 1));

      // Run 1 at DAY_NOON: Day A refuses (attempt 1), Day B imports, window stays open.
      const run1 = await syncAt(DAY_NOON);
      await settleConnectorWrites(engine, id);
      expect(run1.status).toBe('partial');
      expect(await engine.executeRaw(`SELECT slug FROM pages WHERE source_id=$1 AND deleted_at IS NULL AND compiled_truth LIKE '%${SECOND_ITEM_MARKER}%'`, [id])).toHaveLength(1);

      // Run 2 at DAY_NOON + 1d with a brand-new message arriving AFTER Run 1's window.to:
      // Day A retries (attempt 2) AND the newer day still imports immediately.
      const THIRD_MARKER = 'UNIQUE_THIRD_SLACK_MARKER_13154';
      channel.messages.push(msg(DAY_NOON + 12 * HOUR, THIRD_MARKER, 1));
      const run2 = await syncAt(DAY_NOON + DAY);
      await settleConnectorWrites(engine, id);
      expect(run2.status).toBe('partial');
      expect(await engine.executeRaw(`SELECT slug FROM pages WHERE source_id=$1 AND deleted_at IS NULL AND compiled_truth LIKE '%${THIRD_MARKER}%'`, [id])).toHaveLength(1);

      // Run 3 at DAY_NOON + 2d: Day A reaches 3 failures and becomes visibly HELD.
      const run3 = await syncAt(DAY_NOON + 2 * DAY);
      await settleConnectorWrites(engine, id);
      expect(run3.status).toBe('partial');
      const held = (await readAllSourceHolds(engine, { sourceIds: [id] }))[0]?.held ?? [];
      expect(held).toHaveLength(1);
      expect(held[0]!.code).toBe('file_database_drift');

      // Run 4 at DAY_NOON + 3d: Day A is skipped (held), a 4th day imports, and the coverage window closes cleanly.
      const FOURTH_MARKER = 'UNIQUE_FOURTH_SLACK_MARKER_13154';
      channel.messages.push(msg(DAY_NOON + 2 * DAY + 12 * HOUR, FOURTH_MARKER, 1));
      const run4 = await syncAt(DAY_NOON + 3 * DAY);
      await settleConnectorWrites(engine, id);
      expect(run4.status).toBe('synced');
      expect(await engine.executeRaw(`SELECT slug FROM pages WHERE source_id=$1 AND deleted_at IS NULL AND compiled_truth LIKE '%${FOURTH_MARKER}%'`, [id])).toHaveLength(1);
      expect(readFileSync(fullPath, 'utf8')).toContain(OWNER_NOTE);

      // Owner reconciles Day A and runs retry-held: the old day's follow-up message arrives with zero data loss.
      writeFileSync(fullPath, original, 'utf8');
      const [srcRow] = await engine.executeRaw<{ incarnation: string }>('SELECT incarnation FROM sources WHERE id=$1', [id]);
      await requestHoldRetry(engine, id, srcRow!.incarnation, [held[0]!.key]);
      const run5 = await syncAt(DAY_NOON + 4 * DAY);
      await settleConnectorWrites(engine, id);
      expect(run5.status).toBe('synced');
      expect((await readAllSourceHolds(engine, { sourceIds: [id] }))[0]?.held ?? []).toHaveLength(0);
      expect(await engine.executeRaw(
        `SELECT slug FROM pages WHERE source_id=$1 AND deleted_at IS NULL AND compiled_truth LIKE '%Old Slack day follow-up after owner edit%'`,
        [id],
      )).toHaveLength(1);
    }
  }), 180_000);

  test('Slack outage (5+ missing day files past lookbackDays) holds nothing, keeps importing new days, and recovers all 5 days after restore', async () => withEnv(env, async () => {
    for (const engine of engines) {
      const msg = (at: number, text: string, seq = 1) => ({ ts: slackTs(at, seq), user: 'UALICE0001', text });
      const channel = {
        id: 'CGENERAL01',
        name: 'general',
        messages: [15, 14, 13, 12, 11].map(daysAgo => msg(DAY_NOON - daysAgo * DAY, `Initial outage day -${daysAgo}.`, 1)),
      };
      const fake: FakeSlack = {
        teamId: 'TACME00001',
        users: { UALICE0001: { name: 'Alice Example' } },
        calls: [],
        channels: [channel],
      };
      const cfgFn = (dir: string) => ({ kind: 'slack', s_channels: ['CGENERAL01'], s_record: 'git', s_dir: dir, s_history_days: 30, s_lookback_days: 7, federated: false });
      const { id, dir, cfg } = await initGitBoundSource(engine, cfgFn);
      const parsed = parseSlackSourceConfig(cfg, '');
      const syncAt = (nowMs: number) => {
        const now = () => nowMs;
        return runSlackSync(engine, id, parsed, options, {
          now,
          api: slackApi({ token: slackTestToken(), userAgent: 'gbrain-test', fetchImpl: slackFetch(fake) as never, sleep: async () => {}, now }),
        });
      };

      await syncAt(DAY_NOON - 10 * DAY);
      await settleConnectorWrites(engine, id);
      const initialPages = await engine.executeRaw<{ source_path: string }>('SELECT source_path FROM pages WHERE source_id=$1 AND deleted_at IS NULL ORDER BY source_path', [id]);
      expect(initialPages).toHaveLength(5);

      const saved = new Map<string, string>();
      for (const row of initialPages) {
        const p = join(dir, row.source_path);
        saved.set(p, readFileSync(p, 'utf8'));
        renameSync(p, `${p}.parked`);
      }
      for (const daysAgo of [15, 14, 13, 12, 11]) {
        channel.messages.push(msg(DAY_NOON - daysAgo * DAY + 2000, `Updated outage day -${daysAgo}.`, 2));
      }
      channel.messages.push(msg(DAY_NOON - DAY, SECOND_ITEM_MARKER, 1));

      const run1 = await syncAt(DAY_NOON);
      await settleConnectorWrites(engine, id);
      expect(run1.status).toBe('partial');
      expect((await readAllSourceHolds(engine, { sourceIds: [id] }))[0]?.held ?? []).toHaveLength(0);
      expect(await engine.executeRaw(`SELECT slug FROM pages WHERE source_id=$1 AND deleted_at IS NULL AND compiled_truth LIKE '%${SECOND_ITEM_MARKER}%'`, [id])).toHaveLength(1);

      // Even 2 days later with a brand-new message past Run 1's window.to, new messages arrive and the 5 missing days stay open.
      const LATER_MARKER = 'UNIQUE_OUTAGE_LATER_SLACK_MARKER_13154';
      channel.messages.push(msg(DAY_NOON + DAY, LATER_MARKER, 1));
      const run2 = await syncAt(DAY_NOON + 2 * DAY);
      await settleConnectorWrites(engine, id);
      expect(run2.status).toBe('partial');
      expect((await readAllSourceHolds(engine, { sourceIds: [id] }))[0]?.held ?? []).toHaveLength(0);
      expect(await engine.executeRaw(`SELECT slug FROM pages WHERE source_id=$1 AND deleted_at IS NULL AND compiled_truth LIKE '%${LATER_MARKER}%'`, [id])).toHaveLength(1);

      // Restore all 5 files: the next sync updates all 5 old days cleanly without needing --full or retry-held.
      for (const [p, bytes] of saved.entries()) writeFileSync(p, bytes, 'utf8');
      const recovered = await syncAt(DAY_NOON + 3 * DAY);
      await settleConnectorWrites(engine, id);
      expect(recovered.status).toBe('synced');
      const updated = await engine.executeRaw<{ n: number }>(
        `SELECT count(*)::int AS n FROM pages WHERE source_id=$1 AND deleted_at IS NULL AND compiled_truth LIKE '%Updated outage day%'`,
        [id],
      );
      expect(updated[0]!.n).toBe(5);
    }
  }), 180_000);

  test('Slack retrying a failed old day never deletes an already-imported older day that aged out upstream', async () => withEnv(env, async () => {
    for (const engine of engines) {
      const msg = (at: number, text: string, seq = 1) => ({ ts: slackTs(at, seq), user: 'UALICE0001', text });
      const OLD_AGED_OUT = 'UNIQUE_AGED_OUT_SLACK_DAY_13154';
      const agedMsg = msg(DAY_NOON - 13 * DAY, OLD_AGED_OUT, 1);
      const channel = {
        id: 'CGENERAL01',
        name: 'general',
        messages: [agedMsg, msg(DAY_NOON - 10 * DAY, 'Refused day initial message.', 1)],
      };
      const fake: FakeSlack = {
        teamId: 'TACME00001',
        users: { UALICE0001: { name: 'Alice Example' } },
        calls: [],
        channels: [channel],
      };
      const cfgFn = (dir: string) => ({ kind: 'slack', s_channels: ['CGENERAL01'], s_record: 'git', s_dir: dir, s_history_days: 14, s_lookback_days: 7, federated: false });
      const { id, dir, cfg } = await initGitBoundSource(engine, cfgFn);
      const parsed = parseSlackSourceConfig(cfg, '');
      const syncAt = (nowMs: number) => {
        const now = () => nowMs;
        return runSlackSync(engine, id, parsed, options, {
          now,
          api: slackApi({ token: slackTestToken(), userAgent: 'gbrain-test', fetchImpl: slackFetch(fake) as never, sleep: async () => {}, now }),
        });
      };

      // Initial sync at DAY_NOON - 9d imports both -13d (aged-out candidate) and -10d (will be edited).
      await syncAt(DAY_NOON - 9 * DAY);
      await settleConnectorWrites(engine, id);
      const initialPages = await engine.executeRaw<{ source_path: string }>('SELECT source_path FROM pages WHERE source_id=$1 AND deleted_at IS NULL ORDER BY source_path', [id]);
      expect(initialPages).toHaveLength(2);
      // Edit the newer of the two (-10d) and update it upstream.
      const refusedPath = join(dir, initialPages[1]!.source_path);
      writeFileSync(refusedPath, readFileSync(refusedPath, 'utf8') + OWNER_NOTE, 'utf8');
      channel.messages.push(msg(DAY_NOON - 10 * DAY + 2000, 'Refused day follow-up.', 2));

      // Run 1 at DAY_NOON: -10d refuses (attempt 1); -13d is already imported.
      const run1 = await syncAt(DAY_NOON);
      await settleConnectorWrites(engine, id);
      expect(run1.status).toBe('partial');

      // Now -13d ages out under Slack retention (removed from upstream history!).
      channel.messages = channel.messages.filter(m => m !== agedMsg);

      // Run 2 and Run 3: -10d retries and becomes HELD, while -13d MUST NOT be deleted!
      const run2 = await syncAt(DAY_NOON + DAY);
      await settleConnectorWrites(engine, id);
      expect(run2.status).toBe('partial');
      expect(run2.deleted).toBe(0);
      expect(await engine.executeRaw(`SELECT slug FROM pages WHERE source_id=$1 AND deleted_at IS NULL AND compiled_truth LIKE '%${OLD_AGED_OUT}%'`, [id])).toHaveLength(1);

      const run3 = await syncAt(DAY_NOON + 2 * DAY);
      await settleConnectorWrites(engine, id);
      expect(run3.status).toBe('partial');
      expect(run3.deleted).toBe(0);
      expect((await readAllSourceHolds(engine, { sourceIds: [id] }))[0]?.held ?? []).toHaveLength(1);
      expect(await engine.executeRaw(`SELECT slug FROM pages WHERE source_id=$1 AND deleted_at IS NULL AND compiled_truth LIKE '%${OLD_AGED_OUT}%'`, [id])).toHaveLength(1);

      // Run 4: -10d is skipped (held), run returns up_to_date, and -13d is still preserved!
      const run4 = await syncAt(DAY_NOON + 3 * DAY);
      await settleConnectorWrites(engine, id);
      expect(run4.status).toBe('up_to_date');
      expect(run4.deleted).toBe(0);
      expect(await engine.executeRaw(`SELECT slug FROM pages WHERE source_id=$1 AND deleted_at IS NULL AND compiled_truth LIKE '%${OLD_AGED_OUT}%'`, [id])).toHaveLength(1);
    }
  }), 180_000);

  test('Slack retry-held and sync --full preserve a restored held day that aged out past lookbackDays', async () => withEnv(env, async () => {
    for (const mode of ['retry-held', 'full'] as const) {
      for (const engine of engines) {
        const msg = (at: number, text: string, seq = 1) => ({ ts: slackTs(at, seq), user: 'UALICE0001', text });
        const HELD_BODY = 'UNIQUE_HELD_AGED_OUT_SLACK_DAY_13154';
        const channel = {
          id: 'CGENERAL01',
          name: 'general',
          messages: [msg(DAY_NOON - 10 * DAY, HELD_BODY, 1)],
        };
        const fake: FakeSlack = {
          teamId: 'TACME00001',
          users: { UALICE0001: { name: 'Alice Example' } },
          calls: [],
          channels: [channel],
        };
        const cfgFn = (dir: string) => ({ kind: 'slack', s_channels: ['CGENERAL01'], s_record: 'git', s_dir: dir, s_history_days: 30, s_lookback_days: 7, federated: false });
        const { id, dir, cfg } = await initGitBoundSource(engine, cfgFn);
        const parsed = parseSlackSourceConfig(cfg, '');
        const syncAt = (nowMs: number, extra: { full?: boolean } = {}) => {
          const now = () => nowMs;
          return runSlackSync(engine, id, parsed, { ...options, ...extra }, {
            now,
            api: slackApi({ token: slackTestToken(), userAgent: 'gbrain-test', fetchImpl: slackFetch(fake) as never, sleep: async () => {}, now }),
          });
        };

        await syncAt(DAY_NOON - 9 * DAY);
        await settleConnectorWrites(engine, id);
        const [pageRow] = await engine.executeRaw<{ source_path: string }>('SELECT source_path FROM pages WHERE source_id=$1 AND deleted_at IS NULL', [id]);
        const fullPath = join(dir, pageRow!.source_path);
        const original = readFileSync(fullPath, 'utf8');
        writeFileSync(fullPath, original + OWNER_NOTE, 'utf8');
        channel.messages.push(msg(DAY_NOON - 10 * DAY + 2000, 'Upstream edit before retention drop.', 2));

        // 3 runs hold the day, 4th run skips it cleanly.
        for (let i = 0; i < 4; i++) {
          await syncAt(DAY_NOON + i * DAY);
          await settleConnectorWrites(engine, id);
        }
        const held = (await readAllSourceHolds(engine, { sourceIds: [id] }))[0]?.held ?? [];
        expect(held).toHaveLength(1);

        // Slack retention drops the -10d day upstream, and the owner restores the file later (+20d).
        channel.messages = [];
        writeFileSync(fullPath, original, 'utf8');
        if (mode === 'retry-held') {
          const [srcRow] = await engine.executeRaw<{ incarnation: string }>('SELECT incarnation FROM sources WHERE id=$1', [id]);
          await requestHoldRetry(engine, id, srcRow!.incarnation, [held[0]!.key]);
        }
        const res = await syncAt(DAY_NOON + 20 * DAY, mode === 'full' ? { full: true } : {});
        await settleConnectorWrites(engine, id);
        expect(res.deleted).toBe(0);
        expect(await engine.executeRaw(`SELECT slug FROM pages WHERE source_id=$1 AND deleted_at IS NULL AND compiled_truth LIKE '%${HELD_BODY}%'`, [id])).toHaveLength(1);
        expect(readFileSync(fullPath, 'utf8')).toContain(HELD_BODY);
      }
    }
  }), 180_000);

  test('Slack managed missing-file held day paused >lookbackDays is preserved after restore on wide and --full sync (#13208)', async () => withEnv(env, async () => {
    for (const mode of ['wide', 'full'] as const) {
      for (const engine of engines) {
      const msg = (at: number, text: string, seq = 1) => ({ ts: slackTs(at, seq), user: 'UALICE0001', text });
      const HELD_BODY = 'UNIQUE_MANAGED_SLACK_RESTORED_AFTER_PAUSE_13208';
      const channel = { id: 'CGENERAL01', name: 'general', messages: [msg(DAY_NOON - 1 * DAY, HELD_BODY, 1)] };
      const fake: FakeSlack = { teamId: 'TACME00001', channels: [channel], users: { UALICE0001: { name: 'Alice Example' } }, calls: [] };
      const cfgFn = (dir: string) => ({ kind: 'slack', s_channels: ['CGENERAL01'], s_record: 'git', s_dir: dir, s_history_days: 30, s_lookback_days: 3, federated: false });
      const { id, dir, cfg } = await initGitBoundSource(engine, cfgFn);
      const parsed = parseSlackSourceConfig(cfg, '');
      const syncAt = (nowMs: number, extra: { full?: boolean } = {}) => {
        const now = () => nowMs;
        return runSlackSync(engine, id, parsed, { ...options, ...extra }, {
          now,
          api: slackApi({ token: slackTestToken(), userAgent: 'gbrain-test', fetchImpl: slackFetch(fake) as never, sleep: async () => {}, now }),
        });
      };

      await syncAt(DAY_NOON);
      await settleConnectorWrites(engine, id);
      const [pageRow] = await engine.executeRaw<{ source_path: string }>('SELECT source_path FROM pages WHERE source_id=$1 AND deleted_at IS NULL', [id]);
      const fullPath = join(dir, pageRow!.source_path);
      const original = readFileSync(fullPath, 'utf8');

      // Owner deletes the file outside publication; 3 same-day runs hold it as canonical_file_missing while ch.days still tracks the day.
      rmSync(fullPath);
      channel.messages.push(msg(DAY_NOON - 1 * DAY + 2000, 'Upstream reply while file missing.', 2));
      for (let i = 1; i <= 3; i++) {
        await syncAt(DAY_NOON + i * 60_000);
        await settleConnectorWrites(engine, id);
      }
      const held = (await readAllSourceHolds(engine, { sourceIds: [id] }))[0]?.held ?? [];
      expect(held).toHaveLength(1);
      expect(held[0]!.code).toBe('canonical_file_missing');

      // Syncing pauses for 10 days (> lookbackDays=3), Slack retention drops the messages, and owner restores the file before wide or --full sync.
      channel.messages = [];
      writeFileSync(fullPath, original, 'utf8');
      const res = await syncAt(DAY_NOON + 10 * DAY, mode === 'full' ? { full: true } : {});
      await settleConnectorWrites(engine, id);
      expect(res.deleted).toBe(0);
      expect(existsSync(fullPath)).toBe(true);
      expect(readFileSync(fullPath, 'utf8')).toContain(HELD_BODY);
        expect(await engine.executeRaw(`SELECT slug FROM pages WHERE source_id=$1 AND deleted_at IS NULL AND compiled_truth LIKE '%${HELD_BODY}%'`, [id])).toHaveLength(1);
      }
    }
  }), 180_000);

  test('managed Git-recorded meetings: 5 of 6 locally edited files (file_database_drift) hold cleanly after 3 runs so newer meetings arrive while edits stay intact', async () => withEnv(env, async () => {
    for (const engine of engines) {
      const OWNER = 'owner@example.invalid';
      const DRIFT_NOTE = 'OWNER_MANAGED_MEETING_NOTES_KEPT';
      const meetings = Array.from({ length: 6 }, (_, i) => ({ id: `mtg-drift-${i + 1}`, at: DAY_NOON - DAY + i * 1_800_000 }));
      const fetchImpl = async (_url: string, init?: RequestInit) => {
        const { query, variables } = JSON.parse(String(init?.body ?? '{}')) as { query: string; variables: Record<string, unknown> };
        if (query.includes('GbrainUser')) return json({ data: { user: { user_id: 'u-drift', email: OWNER, name: 'Owner Example' } } });
        if (query.includes('GbrainTranscripts')) {
          return json({ data: { transcripts: Number(variables.skip ?? 0) > 0 ? [] : meetings.map(m => ({ id: m.id, title: `Review ${m.id}`, date: m.at })) } });
        }
        const m = meetings.find(x => x.id === variables.id);
        return json({
          data: {
            transcript: m ? {
              id: m.id, title: `Review ${m.id}`, date: m.at, duration: 30, organizer_email: OWNER, participants: [OWNER],
              meeting_attendees: [], summary: { overview: `Summary for ${m.id}.`, action_items: [], keywords: [] },
            } : null,
          },
        });
      };
      const cfgFn = (dir: string) => ({ kind: 'meetings', m_provider: 'fireflies', m_record: 'git', m_dir: dir, federated: false });
      const { id, dir, cfg } = await initGitBoundSource(engine, cfgFn);
      const parsed = parseMeetingsSourceConfig(cfg, '');
      const syncAt = (offsetHours: number) => {
        const now = () => DAY_NOON + offsetHours * 3_600_000;
        return runMeetingsSync(engine, id, parsed, options, {
          now,
          provider: firefliesProvider({ token: 'synthetic', userAgent: 'gbrain-test', fetchImpl: fetchImpl as never, sleep: async () => {}, now }),
        });
      };

      await syncAt(0);
      await settleConnectorWrites(engine, id);
      const rows = await engine.executeRaw<{ source_path: string }>(
        'SELECT source_path FROM pages WHERE source_id=$1 AND deleted_at IS NULL ORDER BY source_path',
        [id],
      );
      expect(rows).toHaveLength(6);
      const editedPaths = rows.slice(0, 5).map(r => join(dir, r.source_path));
      for (const filePath of editedPaths) {
        writeFileSync(filePath, `${readFileSync(filePath, 'utf8')}\n## Owner Notes\n\n${DRIFT_NOTE}\n`, 'utf8');
      }

      // Add a new meeting starting after Run 1's window ends.
      meetings.push({ id: 'mtg-drift-new', at: DAY_NOON + 1.5 * 3_600_000 });
      for (let hour = 1; hour <= 5; hour++) {
        await syncAt(hour);
        await settleConnectorWrites(engine, id);
      }

      const held = (await readAllSourceHolds(engine, { sourceIds: [id] }))[0]?.held ?? [];
      expect(held.map(h => h.code)).toEqual(Array(5).fill('file_database_drift'));
      const arrived = await engine.executeRaw(
        "SELECT 1 FROM pages WHERE source_id=$1 AND deleted_at IS NULL AND frontmatter->>'meeting_id'='mtg-drift-new'",
        [id],
      );
      expect(arrived).toHaveLength(1);
      for (const filePath of editedPaths) {
        expect(readFileSync(filePath, 'utf8')).toContain(DRIFT_NOTE);
      }
    }
  }), 180_000);
});
