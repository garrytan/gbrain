/**
 * Dual-engine regression suite for #13208 (Option A):
 * Slack sync never deletes an emptied day page automatically. Instead, it keeps
 * the page in the database for the brain owner, hides it from other readers as
 * visibility: private (removing any Git copy and retiring its extracted facts),
 * and prints `gbrain delete <slug> --source <id>` (plus `--brain <id>` when
 * running against a non-default brain).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { printSyncResult } from '../src/commands/sync/report.ts';
import { addMember, bindCredential } from '../src/core/access/members.ts';
import { enableBeliefLedger } from '../src/core/belief/coverage.ts';
import { getCliOptions, setCliOptions } from '../src/core/cli-options.ts';
import { connectorFactsSession } from '../src/core/facts/retire.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { GBrainOAuthProvider } from '../src/core/oauth-provider.ts';
import type { AuthInfo } from '../src/core/ops/contract.ts';
import { claimWorktree } from '../src/core/persistence/ownership.ts';
import { submitPageMutation } from '../src/core/persistence/page-mutations.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { operations } from '../src/core/operations.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
import { slackApi } from '../src/core/slack/client.ts';
import { slackPagePath } from '../src/core/slack/render.ts';
import { runSlackSync } from '../src/core/slack/slack-source.ts';
import { parseSlackSourceConfig } from '../src/core/slack/source-config.ts';
import { sqlQueryForEngine } from '../src/core/sql-query.ts';
import { slugifyPath } from '../src/core/sync.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { connectTemplateBrain } from './helpers/brain-template.ts';
import { options, settleConnectorWrites } from './helpers/connector-fixture.ts';
import { durableGitRepo } from './helpers/git-publication.ts';
import { settleManagedGitEffects } from './helpers/managed-brain.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { slackFetch, slackTestToken, slackTs, type FakeSlack } from './helpers/slack-fixture.ts';
import { testBackends, type TestBackend } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const DAY = 86_400_000;
const BASE = Date.parse('2026-06-20T12:00:00Z');
const at = (daysAgo: number, hour = 10) => BASE - daysAgo * DAY + (hour - 12) * 3_600_000;
const dayOf = (daysAgo: number) => new Date(BASE - daysAgo * DAY).toISOString().slice(0, 10);
const daySlug = (ch: string, daysAgo: number) => slugifyPath(slackPagePath(ch, dayOf(daysAgo)));

function initGitDir(dir: string): (...args: string[]) => string {
  mkdirSync(dir, { recursive: true });
  const git = (...args: string[]) => execFileSync('git', args, {
    cwd: dir,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.invalid',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.invalid',
    },
  });
  git('init', '-b', 'main');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.invalid');
  writeFileSync(join(dir, '.gitkeep'), '');
  git('add', '.gitkeep');
  git('commit', '-m', 'init');
  return git;
}

async function captureStderr<T>(fn: () => Promise<T>): Promise<{ value: T; stderr: string }> {
  let stderr = '';
  const orig = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: string | Uint8Array) => {
    stderr += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
    return true;
  }) as typeof process.stderr.write;
  try {
    return { value: await fn(), stderr };
  } finally {
    process.stderr.write = orig;
  }
}

function capturePrint(result: Parameters<typeof printSyncResult>[0]): string {
  let out = '';
  const sink = { write: (s: string) => { out += s; return true; } } as NodeJS.WriteStream;
  printSyncResult(result, sink);
  return out;
}

function registerSuite(backend: TestBackend) {
  describe(`Slack never auto-deletes emptied days (#13208 Option A) [${backend}]`, () => {
    let engine: BrainEngine;
    let closePg: (() => Promise<void>) | undefined;
    let home: string;
    let seq = 0;

    beforeAll(async () => {
      home = mkdtempSync(join(tmpdir(), `gbrain-slack-13208-${backend}-`));
      if (backend === 'postgres') {
        const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
        engine = pg.engine;
        closePg = pg.close;
      } else {
        engine = await connectTemplateBrain(join(home, 'database'));
      }
      await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
      __resetPrivateVisibilityCacheForTests();
      await addMember(engine, 'bob-example');
    }, 180_000);

    afterAll(async () => {
      await disposePersistenceConsumer(engine);
      await engine.disconnect();
      await closePg?.();
      rmSync(home, { recursive: true, force: true });
    });

    async function makeSource(
      fake: FakeSlack,
      extra: { lookbackDays?: number; historyDays?: number; dir?: string; managed?: boolean; privateOnly?: boolean } = {},
    ) {
      const id = `slack13208-${++seq}`;
      const managed = extra.managed ?? false;
      await disposePersistenceConsumer(engine);
      await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
      const cfgObj: Record<string, unknown> = {
        kind: 'slack',
        s_channels: fake.channels.map(c => c.id).join(','),
        s_record: extra.dir ? 'git' : 'database',
        ...(extra.dir ? { s_dir: extra.dir } : {}),
        ...(extra.lookbackDays ? { s_lookback_days: extra.lookbackDays } : {}),
        ...(extra.historyDays ? { s_history_days: extra.historyDays } : {}),
        ...(extra.privateOnly ? { s_private: true } : {}),
        federated: false,
      };
      await engine.executeRaw(
        'INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,$2,$3::text::jsonb)',
        [id, extra.dir ?? null, JSON.stringify(cfgObj)],
      );
      if (managed) await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
      const cfg = parseSlackSourceConfig(cfgObj, '');
      const sync = (nowMs: number, extraOpts: { full?: boolean; failOnce?: boolean } = {}) => {
        let shouldFail = extraOpts.failOnce ?? false;
        const baseFetch = slackFetch(fake);
        const fetchImpl = async (url: string, init?: RequestInit) => {
          if (shouldFail && url.includes('conversations.replies')) {
            shouldFail = false;
            return new Response(JSON.stringify({ ok: false, error: 'fatal_error' }), {
              status: 400, headers: { 'content-type': 'application/json' },
            });
          }
          return baseFetch(url, init ?? {});
        };
        const api = slackApi({ token: slackTestToken(), userAgent: 'gbrain-test', minDelayMs: 0, sleep: async () => {}, fetchImpl, now: () => nowMs });
        return runSlackSync(engine, id, cfg, { ...options, ...(extraOpts.full ? { full: true } : {}) }, { api, now: () => nowMs });
      };
      const addFact = (slug: string, fact: string) =>
        engine.executeRaw(`INSERT INTO facts (fact, source, source_id, source_session, visibility) VALUES ($1, 'sync:import', $2, $3, 'world')`,
          [fact, id, connectorFactsSession(id, slug)]);
      const activeFacts = async (slug?: string) => (await engine.executeRaw<{ fact: string }>(
        slug
          ? 'SELECT fact FROM facts WHERE source_id=$1 AND source_session=$2 AND expired_at IS NULL ORDER BY fact'
          : 'SELECT fact FROM facts WHERE source_id=$1 AND expired_at IS NULL ORDER BY fact',
        slug ? [id, connectorFactsSession(id, slug)] : [id],
      )).map(r => r.fact);
      const liveRows = () => engine.executeRaw<{ slug: string; visibility: string | null; body: string }>(
        `SELECT slug, frontmatter->>'visibility' AS visibility, compiled_truth AS body FROM pages WHERE source_id=$1 AND deleted_at IS NULL ORDER BY slug`, [id],
      );
      return { id, cfg, sync, addFact, activeFacts, liveRows };
    }

    async function makeSecondReader(sourceId: string) {
      const provider = new GBrainOAuthProvider({
        sql: sqlQueryForEngine(engine),
        transaction: fn => engine.transaction(tx => fn(sqlQueryForEngine(tx))),
      });
      const client = await provider.registerClientManual(`bob-${sourceId}-${randomUUID().slice(0, 8)}`, ['client_credentials'], 'read', [], sourceId);
      await bindCredential(engine, { kind: 'client', id: client.clientId }, { member: 'bob-example' });
      const token = (await provider.exchangeClientCredentials(client.clientId, client.clientSecret ?? '')).access_token;
      const auth = await provider.verifyAccessToken(token) as unknown as AuthInfo;
      const call = async (op: string, params: Record<string, unknown>) => {
        const res = await dispatchToolCall(engine, op, params, {
          remote: true, transport: 'http', auth, sourceId, takesHoldersAllowList: ['world'],
        });
        return { isError: res.isError === true, text: res.content.map(c => c.text).join('\n') };
      };
      return { call };
    }

    test('Condition 1 (second reader): emptied Slack day is never deleted, hidden from second reader (get_page/search/recall/get_versions), readable by owner, and restored if messages return', async () => {
      const SECRET_PHRASE = 'crimsonharborwidget9941';
      const FACT_TEXT = `Acme Example confirmed ${SECRET_PHRASE} for Q4.`;
      const fake: FakeSlack = {
        teamId: 'T01',
        users: { UALICE0001: { name: 'Alice Example' } },
        calls: [],
        channels: [{
          id: 'CGENERAL01',
          name: 'general',
          messages: [
            { ts: slackTs(at(2, 9)), user: 'UALICE0001', text: 'Anchor day message.' },
            { ts: slackTs(at(1, 10)), user: 'UALICE0001', text: `Deleted-later note: ${SECRET_PHRASE}.` },
          ],
        }],
      };
      const { id, sync, addFact, activeFacts, liveRows } = await makeSource(fake);
      await sync(BASE);
      const target = daySlug('CGENERAL01', 1);
      await addFact(target, FACT_TEXT);
      __resetPrivateVisibilityCacheForTests();

      const bob = await makeSecondReader(id);

      // Before emptying: second reader Bob CAN read the page, search it, and recall its fact.
      const beforeGet = await bob.call('get_page', { slug: target, source_id: id });
      expect(beforeGet.isError).toBe(false);
      expect(beforeGet.text).toContain(SECRET_PHRASE);
      const beforeSearch = await bob.call('search', { query: SECRET_PHRASE, source_id: id });
      expect(beforeSearch.isError).toBe(false);
      expect(beforeSearch.text).toContain(target);
      const beforeRecall = await bob.call('recall', { query: SECRET_PHRASE, source_id: id });
      expect(beforeRecall.isError).toBe(false);
      expect(beforeRecall.text).toContain(SECRET_PHRASE);

      // Empty day 1 in Slack (whether deleted or aged out) -> never auto-deleted, hidden as visibility: private, facts retired.
      fake.channels[0]!.messages = fake.channels[0]!.messages.slice(0, 1);
      const { value: res, stderr } = await captureStderr(() => sync(BASE + 3_600_000));
      expect(res.deleted).toBe(0);
      expect(await activeFacts(target)).toEqual([]);
      const rows = await liveRows();
      const hiddenRow = rows.find(r => r.slug === target);
      expect(hiddenRow).toBeDefined();
      expect(hiddenRow!.visibility).toBe('private');
      expect(hiddenRow!.body).toContain(SECRET_PHRASE);

      // Owner (trusted local CLI / direct read) STILL reads the full page intact.
      const ownerGet = await dispatchToolCall(engine, 'get_page', { slug: target, source_id: id }, { remote: false, sourceId: id });
      expect(ownerGet.isError).not.toBe(true);
      expect(ownerGet.content.map(c => c.text).join('\n')).toContain(SECRET_PHRASE);

      // Second reader Bob sees NOTHING on get_page, search, recall, or get_versions.
      __resetPrivateVisibilityCacheForTests();
      const afterGet = await bob.call('get_page', { slug: target, source_id: id });
      expect(afterGet.text).not.toContain(SECRET_PHRASE);
      expect(afterGet.isError || afterGet.text.includes('not_found') || afterGet.text.includes('not found')).toBe(true);
      const afterSearch = await bob.call('search', { query: SECRET_PHRASE, source_id: id });
      expect(afterSearch.text).not.toContain(SECRET_PHRASE);
      expect(afterSearch.text).not.toContain(target);
      const afterRecall = await bob.call('recall', { query: SECRET_PHRASE, source_id: id });
      expect(afterRecall.text).not.toContain(SECRET_PHRASE);
      const afterVersions = await bob.call('get_versions', { slug: target, source_id: id, include_body: true });
      expect(afterVersions.text).not.toContain(SECRET_PHRASE);

      // Printed notice names exact command without --brain on default host brain, with --expected-revision.
      const snap = await engine.readPageSnapshot(target, { sourceId: id });
      const expectedCmd = `gbrain delete ${target} --source ${id} --expected-revision ${snap!.revision}`;
      expect(res.slackKeptUnverified).toEqual([{ slug: target, channelId: 'CGENERAL01', day: dayOf(1), command: expectedCmd }]);
      expect(stderr).toContain(expectedCmd);
      expect(capturePrint(res)).toContain(expectedCmd);

      // Subsequent sync does not repeat the kept notice or delete the page.
      const next = await sync(BASE + 2 * 3_600_000);
      expect(next.deleted).toBe(0);
      expect(next.slackKeptUnverified).toBeUndefined();

      // If messages appear again on that day in Slack, sync restores public visibility on unmanaged brains,
      // while prior versions holding deleted text MUST stay hidden from Bob (N2 / RT-1).
      const beforeRestoreIso = new Date().toISOString();
      fake.channels[0]!.messages.push({ ts: slackTs(at(1, 11)), user: 'UALICE0001', text: 'Restored message after outage.' });
      const restored = await sync(BASE + 3 * 3_600_000);
      expect(restored.deleted).toBe(0);
      const restoredRow = (await liveRows()).find(r => r.slug === target);
      expect(restoredRow!.visibility).toBeNull();
      expect(restoredRow!.body).toContain('Restored message after outage.');
      __resetPrivateVisibilityCacheForTests();
      const bobRestored = await bob.call('get_page', { slug: target, source_id: id });
      expect(bobRestored.isError).toBe(false);
      expect(bobRestored.text).toContain('Restored message after outage.');
      const bobVersionsAfterRestore = await bob.call('get_versions', { slug: target, source_id: id, include_body: true });
      expect(bobVersionsAfterRestore.text).not.toContain(SECRET_PHRASE);
      const bobDatedAfterRestore = await bob.call('get_page', { slug: target, source_id: id, known_as_of: beforeRestoreIso });
      expect(bobDatedAfterRestore.text).not.toContain(SECRET_PHRASE);
    });

    test('Condition 2 (--brain): printed command omits --brain on default host brain and includes --brain <id> on non-default brain', async () => {
      const fake: FakeSlack = {
        teamId: 'T01',
        users: { UALICE0001: { name: 'Alice Example' } },
        calls: [],
        channels: [{
          id: 'CGENERAL01',
          name: 'general',
          messages: [{ ts: slackTs(at(1, 10)), user: 'UALICE0001', text: 'Work brain message.' }],
        }],
      };
      const { id, sync } = await makeSource(fake);
      await sync(BASE);
      fake.channels[0]!.messages = [];
      const target = daySlug('CGENERAL01', 1);

      // Non-default brain via GBRAIN_BRAIN_ID
      const prevCli = { ...getCliOptions() };
      try {
        setCliOptions({ ...prevCli, brain: 'work-brain' });
        const { value: res, stderr } = await captureStderr(() => sync(BASE + 3_600_000));
        const snap1 = await engine.readPageSnapshot(target, { sourceId: id });
        const expected = `gbrain delete ${target} --source ${id} --brain work-brain --expected-revision ${snap1!.revision}`;
        expect(res.slackKeptUnverified).toEqual([{ slug: target, channelId: 'CGENERAL01', day: dayOf(1), command: expected }]);
        expect(stderr).toContain(expected);
        expect(capturePrint(res)).toContain(expected);
      } finally {
        setCliOptions(prevCli);
      }

      // Also verify via GBRAIN_BRAIN_ID env when CLI --brain is unset
      const fake2: FakeSlack = {
        teamId: 'T01',
        users: { UALICE0001: { name: 'Alice Example' } },
        calls: [],
        channels: [{
          id: 'CGENERAL01',
          name: 'general',
          messages: [{ ts: slackTs(at(1, 10)), user: 'UALICE0001', text: 'Env brain message.' }],
        }],
      };
      const s2 = await makeSource(fake2);
      await s2.sync(BASE);
      fake2.channels[0]!.messages = [];
      await withEnv({ GBRAIN_BRAIN_ID: 'team-acme' }, async () => {
        const res2 = await s2.sync(BASE + 3_600_000);
        const snap2 = await engine.readPageSnapshot(target, { sourceId: s2.id });
        expect(res2.slackKeptUnverified?.[0]?.command).toBe(`gbrain delete ${target} --source ${s2.id} --brain team-acme --expected-revision ${snap2!.revision}`);
      });
    });

    test('Aged-out Slack Connect, custom retention, long pause, held day, and private channel days are never auto-deleted (and manual delete stays quiet)', async () => {
      // 1. Slack Connect / custom retention: partner's older message survives while our newer days age out
      const fakeConnect: FakeSlack = {
        teamId: 'T01',
        users: { UALICE0001: { name: 'Alice Example' }, UPARTNER01: { name: 'Partner Example' } },
        calls: [],
        channels: [{
          id: 'CCONNECT01',
          name: 'shared-partner',
          messages: [
            { ts: slackTs(at(6, 9)), user: 'UPARTNER01', text: 'Partner message with longer retention.' },
            { ts: slackTs(at(4, 10)), user: 'UALICE0001', text: 'Our org day 4 message.' },
            { ts: slackTs(at(3, 10)), user: 'UALICE0001', text: 'Our org day 3 message.' },
          ],
        }],
      };
      const sc = await makeSource(fakeConnect, { lookbackDays: 7, historyDays: 14 });
      await sc.sync(BASE);
      // Our org retention removes days 4 & 3 while partner's older day 6 survives
      fakeConnect.channels[0]!.messages = fakeConnect.channels[0]!.messages.slice(0, 1);
      const rConnect = await sc.sync(BASE + DAY);
      expect(rConnect.deleted).toBe(0);
      const connectRows = await sc.liveRows();
      expect(connectRows.map(r => r.slug)).toEqual([daySlug('CCONNECT01', 6), daySlug('CCONNECT01', 4), daySlug('CCONNECT01', 3)].sort());
      expect(connectRows.find(r => r.slug === daySlug('CCONNECT01', 4))!.visibility).toBe('private');
      expect(connectRows.find(r => r.slug === daySlug('CCONNECT01', 3))!.visibility).toBe('private');

      // 2. Content-held day emptied upstream -> never deleted, hold clears, hidden as private, facts retired
      const fakeHeld: FakeSlack = {
        teamId: 'T01',
        users: { UALICE0001: { name: 'Alice Example' } },
        calls: [],
        channels: [{
          id: 'CHELD00001',
          name: 'held-chan',
          messages: [
            { ts: slackTs(at(2, 9)), user: 'UALICE0001', text: 'Held day thread.', replies: [{ ts: slackTs(at(2, 10)), user: 'UALICE0001', text: 'Reply.' }] },
            { ts: slackTs(at(1, 9)), user: 'UALICE0001', text: 'Clean day.' },
          ],
        }],
      };
      const sh = await makeSource(fakeHeld, { lookbackDays: 7 });
      await sh.sync(BASE);
      const heldSlug = daySlug('CHELD00001', 2);
      await sh.addFact(heldSlug, 'Fact on held day.');
      // Trigger 3 content failures on day 2 so it becomes held
      fakeHeld.channels[0]!.messages[0]!.text = 'Edited held day thread.';
      for (let i = 1; i <= 3; i++) await sh.sync(BASE + i * 3_600_000, { failOnce: true });
      // Empty day 2 -> kept hidden as private, hold clears, facts retired
      fakeHeld.channels[0]!.messages = fakeHeld.channels[0]!.messages.slice(1);
      const afterHeld = await sh.sync(BASE + 4 * 3_600_000);
      expect(afterHeld.deleted).toBe(0);
      expect(afterHeld.connectorHolds?.held ?? 0).toBe(0);
      expect(await sh.activeFacts(heldSlug)).toEqual([]);
      expect((await sh.liveRows()).find(r => r.slug === heldSlug)?.visibility).toBe('private');

      // 3. Private channel day emptied upstream -> stays private, facts STILL retired, command printed; manual delete stays quiet
      const fakePriv: FakeSlack = {
        teamId: 'T01',
        users: { UALICE0001: { name: 'Alice Example' } },
        calls: [],
        channels: [{
          id: 'CPRIV00001',
          name: 'priv-chan',
          isPrivate: true,
          messages: [{ ts: slackTs(at(1, 9)), user: 'UALICE0001', text: 'Private note.' }],
        }],
      };
      const sp = await makeSource(fakePriv);
      await sp.sync(BASE);
      const privSlug = daySlug('CPRIV00001', 1);
      await sp.addFact(privSlug, 'Private channel fact.');
      fakePriv.channels[0]!.messages = [];
      const rPriv = await sp.sync(BASE + 3_600_000);
      expect(rPriv.deleted).toBe(0);
      expect(await sp.activeFacts(privSlug)).toEqual([]);
      expect((await sp.liveRows()).find(r => r.slug === privSlug)?.visibility).toBe('private');
      expect(rPriv.slackKeptUnverified?.[0]?.slug).toBe(privSlug);

      // User explicitly deletes the page -> next --full sync does not re-emit kept notice
      await engine.deletePages([privSlug], { sourceId: sp.id });
      const afterManual = await sp.sync(BASE + 2 * 3_600_000, { full: true });
      expect(afterManual.slackKeptUnverified).toBeUndefined();
    });

    test('Git-recorded (unmanaged) and managed sources hide emptied days cleanly: Git file leaves HEAD while DB row stays private', async () => {
      // Unmanaged Git-recorded source
      const repoDir = join(home, `git-repo-${++seq}`);
      const git = initGitDir(repoDir);
      const fakeGit: FakeSlack = {
        teamId: 'T01',
        users: { UALICE0001: { name: 'Alice Example' } },
        calls: [],
        channels: [{
          id: 'CGIT000001',
          name: 'git-chan',
          messages: [{ ts: slackTs(at(1, 9)), user: 'UALICE0001', text: 'Committed Slack day text.' }],
        }],
      };
      const sg = await makeSource(fakeGit, { dir: repoDir });
      await sg.sync(BASE);
      const relPath = slackPagePath('CGIT000001', dayOf(1));
      const slug = slugifyPath(relPath);
      expect(existsSync(join(repoDir, relPath))).toBe(true);
      expect(git('ls-tree', '-r', '--name-only', 'HEAD')).toContain(relPath);

      fakeGit.channels[0]!.messages = [];
      const rGit = await sg.sync(BASE + 3_600_000);
      expect(rGit.deleted).toBe(0);
      expect(existsSync(join(repoDir, relPath))).toBe(false);
      expect(git('ls-tree', '-r', '--name-only', 'HEAD')).not.toContain(relPath);
      const gitRow = (await sg.liveRows()).find(r => r.slug === slug);
      expect(gitRow?.visibility).toBe('private');
      expect(gitRow?.body).toContain('Committed Slack day text.');

      // Managed database-recorded source
      const fakeManaged: FakeSlack = {
        teamId: 'T01',
        users: { UALICE0001: { name: 'Alice Example' } },
        calls: [],
        channels: [{
          id: 'CMANAGED01',
          name: 'managed-chan',
          messages: [{ ts: slackTs(at(1, 9)), user: 'UALICE0001', text: 'Managed Slack day text.' }],
        }],
      };
      const sm = await makeSource(fakeManaged, { managed: true });
      await sm.sync(BASE);
      await settleConnectorWrites(engine, sm.id);
      const mSlug = daySlug('CMANAGED01', 1);
      // Managed fact retirement strikes fenced rows through the persistence coordinator.
      const entitySlug = 'companies/managed-acme';
      const entityMd = [
        '---',
        'type: company',
        'title: Managed Acme',
        '---',
        '',
        '# Managed Acme',
        '',
        '<!--- gbrain:facts:begin -->',
        '| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |',
        '|---|-------|------|------------|------------|------------|------------|-------------|--------|---------|',
        `| 1 | Managed Acme signed deal | fact | 0.9 | world | high | 2026-06-19 |  | sync:import | ${mSlug} |`,
        '<!--- gbrain:facts:end -->',
        '',
      ].join('\n');
      await submitPageMutation(
        { engine, config: { engine: engine.kind }, remote: false, dryRun: false, sourceId: sm.id, logger: { info: () => {}, warn: () => {}, error: () => {} } } as never,
        { operation: 'put_page', params: { slug: entitySlug, source_id: sm.id, content: entityMd } },
      );
      await settleConnectorWrites(engine, sm.id);
      const beforeManagedFacts = await engine.executeRaw<{ fact: string }>(
        'SELECT fact FROM facts WHERE source_id=$1 AND context=$2 AND expired_at IS NULL',
        [sm.id, mSlug],
      );
      expect(beforeManagedFacts.map(r => r.fact)).toEqual(['Managed Acme signed deal']);

      fakeManaged.channels[0]!.messages = [];
      const rManaged = await sm.sync(BASE + 3_600_000);
      await settleConnectorWrites(engine, sm.id);
      expect(rManaged.deleted).toBe(0);
      const afterManagedFacts = await engine.executeRaw<{ fact: string }>(
        'SELECT fact FROM facts WHERE source_id=$1 AND context=$2 AND expired_at IS NULL',
        [sm.id, mSlug],
      );
      expect(afterManagedFacts).toEqual([]);
      const entityAfter = await engine.getPage(entitySlug, { sourceId: sm.id });
      expect(entityAfter?.compiled_truth).toContain('retired: the Slack day has no messages upstream');
      const mRow = (await sm.liveRows()).find(r => r.slug === mSlug);
      expect(mRow?.visibility).toBe('private');
      expect(mRow?.body).toContain('Managed Slack day text.');
      await disposePersistenceConsumer(engine);
      await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
    });

    test('N1/RT-2: segmented Slack day page over 1 MiB is hidden as private on unmanaged and managed brains', async () => {
      const token = `seg-secret-${randomUUID().slice(0, 8)}`;
      const bigBody = `${token} ` + 'a'.repeat(1_250_000);
      const fakeBig: FakeSlack = {
        teamId: 'T01',
        users: { UALICE0001: { name: 'Alice Example' } },
        calls: [],
        channels: [{
          id: 'CSEG000001',
          name: 'big-chan',
          messages: [{ ts: slackTs(at(1, 9)), user: 'UALICE0001', text: bigBody }],
        }],
      };
      const su = await makeSource(fakeBig);
      await su.sync(BASE);
      const segSlug = daySlug('CSEG000001', 1);
      const [beforeRow] = await engine.executeRaw<{ body_storage: string; visibility: string | null }>(
        `SELECT body_storage, frontmatter->>'visibility' AS visibility FROM pages WHERE source_id=$1 AND slug=$2 AND deleted_at IS NULL`,
        [su.id, segSlug],
      );
      expect(beforeRow?.body_storage).toBe('segmented');
      expect(beforeRow?.visibility).toBeNull();

      fakeBig.channels[0]!.messages = [];
      const resU = await su.sync(BASE + 3_600_000);
      expect(resU.deleted).toBe(0);
      expect(resU.failedFiles ?? 0).toBe(0);
      expect(resU.slackKeptUnverified?.[0]?.slug).toBe(segSlug);
      const [afterRow] = await engine.executeRaw<{ visibility: string | null }>(
        `SELECT frontmatter->>'visibility' AS visibility FROM pages WHERE source_id=$1 AND slug=$2 AND deleted_at IS NULL`,
        [su.id, segSlug],
      );
      expect(afterRow?.visibility).toBe('private');
      const bobU = await makeSecondReader(su.id);
      const bobSegU = await bobU.call('get_page', { slug: segSlug });
      expect(bobSegU.isError).toBe(true);
      expect(bobSegU.text).not.toContain(token);
      const bobSegSearchU = await bobU.call('search', { query: token, match: 'keyword' });
      expect(bobSegSearchU.text).not.toContain(token);

      const fakeBigM: FakeSlack = {
        teamId: 'T01',
        users: { UALICE0001: { name: 'Alice Example' } },
        calls: [],
        channels: [{
          id: 'CSEG000002',
          name: 'big-managed',
          messages: [{ ts: slackTs(at(1, 9)), user: 'UALICE0001', text: bigBody }],
        }],
      };
      const sm = await makeSource(fakeBigM, { managed: true });
      await sm.sync(BASE);
      await settleConnectorWrites(engine, sm.id);
      const segSlugM = daySlug('CSEG000002', 1);
      const [beforeM] = await engine.executeRaw<{ body_storage: string }>(
        `SELECT body_storage FROM pages WHERE source_id=$1 AND slug=$2 AND deleted_at IS NULL`,
        [sm.id, segSlugM],
      );
      expect(beforeM?.body_storage).toBe('segmented');
      fakeBigM.channels[0]!.messages = [];
      const resM = await sm.sync(BASE + 3_600_000);
      await settleConnectorWrites(engine, sm.id);
      expect(resM.deleted).toBe(0);
      expect(resM.failedFiles ?? 0).toBe(0);
      expect(resM.slackKeptUnverified?.[0]?.slug).toBe(segSlugM);
      const [afterM] = await engine.executeRaw<{ visibility: string | null }>(
        `SELECT frontmatter->>'visibility' AS visibility FROM pages WHERE source_id=$1 AND slug=$2 AND deleted_at IS NULL`,
        [sm.id, segSlugM],
      );
      expect(afterM?.visibility).toBe('private');
      const bobM = await makeSecondReader(sm.id);
      const bobSegM = await bobM.call('get_page', { slug: segSlugM });
      expect(bobSegM.isError).toBe(true);
      expect(bobSegM.text).not.toContain(token);
      const bobSegSearchM = await bobM.call('search', { query: token, match: 'keyword' });
      expect(bobSegSearchM.text).not.toContain(token);
      await disposePersistenceConsumer(engine);
      await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
    });

    test('N3: managed Git-recorded Slack source without canonical:git removes file from worktree and HEAD when hidden', async () => {
      const repoDir = join(home, `managed-mixed-git-${++seq}`);
      mkdirSync(repoDir, { recursive: true });
      writeFileSync(join(repoDir, '.gitkeep'), '');
      durableGitRepo(repoDir, ['.gitkeep']);
      const git = (...args: string[]) => execFileSync('git', args, { cwd: repoDir, encoding: 'utf8' });
      const fakeMixed: FakeSlack = {
        teamId: 'T01',
        users: { UALICE0001: { name: 'Alice Example' } },
        calls: [],
        channels: [{
          id: 'CMIXED0001',
          name: 'mixed-git',
          messages: [{ ts: slackTs(at(1, 9)), user: 'UALICE0001', text: 'Mixed-mode secret Slack note.' }],
        }],
      };
      const sm = await makeSource(fakeMixed, { dir: repoDir, managed: true });
      await claimWorktree(engine, sm.id, repoDir);
      await sm.sync(BASE);
      await settleConnectorWrites(engine, sm.id);
      await settleManagedGitEffects(engine, sm.id);
      const relPath = slackPagePath('CMIXED0001', dayOf(1));
      const slug = slugifyPath(relPath);
      expect(existsSync(join(repoDir, relPath))).toBe(true);
      expect(git('ls-tree', '-r', '--name-only', 'HEAD')).toContain(relPath);

      fakeMixed.channels[0]!.messages = [];
      const rMixed = await sm.sync(BASE + 3_600_000);
      await settleConnectorWrites(engine, sm.id);
      await settleManagedGitEffects(engine, sm.id);
      expect(rMixed.deleted).toBe(0);
      expect(existsSync(join(repoDir, relPath))).toBe(false);
      expect(git('ls-tree', '-r', '--name-only', 'HEAD')).not.toContain(relPath);
      const row = (await sm.liveRows()).find(r => r.slug === slug);
      expect(row?.visibility).toBe('private');
      expect(row?.body).toContain('Mixed-mode secret Slack note.');
      const cmd = rMixed.slackKeptUnverified?.[0]?.command ?? '';
      const revMatch = /--expected-revision ([0-9a-f-]+)/.exec(cmd);
      expect(revMatch).not.toBeNull();
      const deleteOp = operations.find(o => o.name === 'delete_page')!;
      const delRes = await deleteOp.handler(
        { engine, config: { engine: engine.kind }, remote: false, dryRun: false, sourceId: sm.id, logger: { info: () => {}, warn: () => {}, error: () => {} } } as never,
        { slug, source_id: sm.id, expected_revision: revMatch![1] },
      );
      await settleConnectorWrites(engine, sm.id);
      expect(JSON.stringify(delRes)).not.toContain('source_changed');
      expect(await sm.liveRows()).toEqual([]);
      await disposePersistenceConsumer(engine);
      await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
    });

    test('N3 remainder + N4: already-private managed non-canonical Git Slack page removes lingering file on empty day and on message edit, and delete command succeeds', async () => {
      const repoDir = join(home, `managed-already-priv-${++seq}`);
      mkdirSync(repoDir, { recursive: true });
      writeFileSync(join(repoDir, '.gitkeep'), '');
      durableGitRepo(repoDir, ['.gitkeep']);
      const git = (...args: string[]) => execFileSync('git', args, { cwd: repoDir, encoding: 'utf8' });
      const fakePriv: FakeSlack = {
        teamId: 'T01',
        users: { UALICE0001: { name: 'Alice Example' } },
        calls: [],
        channels: [{
          id: 'CPRIVM0001',
          name: 'priv-mixed',
          isPrivate: true,
          messages: [
            { ts: slackTs(at(2, 9)), user: 'UALICE0001', text: 'Pre-upgrade private day one.' },
            { ts: slackTs(at(1, 9)), user: 'UALICE0001', text: 'Pre-upgrade private keep.' },
            { ts: slackTs(at(1, 10)), user: 'UALICE0001', text: 'Pre-upgrade private delete-me.' },
          ],
        }],
      };
      // Seed as unmanaged Git with an already-committed private file (emulating a pre-PR managed non-canonical import)
      const sm = await makeSource(fakePriv, { dir: repoDir, managed: true });
      await claimWorktree(engine, sm.id, repoDir);
      // First sync while public so managed Git commits files to disk & HEAD, then stamp DB private to emulate pre-PR lingering state
      fakePriv.channels[0]!.isPrivate = false;
      await sm.sync(BASE);
      await settleConnectorWrites(engine, sm.id);
      await settleManagedGitEffects(engine, sm.id);
      const rel1 = slackPagePath('CPRIVM0001', dayOf(2));
      const rel2 = slackPagePath('CPRIVM0001', dayOf(1));
      const slug1 = slugifyPath(rel1);
      const slug2 = slugifyPath(rel2);
      // Stamp both pages visibility: private in DB & on disk (matching pre-PR private channel import) while keeping source_path + Git file
      for (const rel of [rel1, rel2]) {
        const fp = join(repoDir, rel);
        const orig = await Bun.file(fp).text();
        const privMd = orig.replace(/^---\n/, '---\nvisibility: private\n');
        writeFileSync(fp, privMd);
      }
      git('add', rel1, rel2);
      git('commit', '-m', 'pre-PR private slack pages committed to git');
      await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
      await engine.executeRaw(
        `UPDATE pages SET frontmatter = COALESCE(frontmatter, '{}'::jsonb) || '{"visibility":"private"}'::jsonb WHERE source_id=$1 AND slug IN ($2, $3)`,
        [sm.id, slug1, slug2],
      );
      await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
      expect(existsSync(join(repoDir, rel1))).toBe(true);
      expect(existsSync(join(repoDir, rel2))).toBe(true);
      expect(git('ls-tree', '-r', '--name-only', 'HEAD')).toContain(rel1);
      expect(git('ls-tree', '-r', '--name-only', 'HEAD')).toContain(rel2);

      // Now channel is private: day 2 empties, day 1 loses one message
      fakePriv.channels[0]!.isPrivate = true;
      fakePriv.channels[0]!.messages = [{ ts: slackTs(at(1, 9)), user: 'UALICE0001', text: 'Pre-upgrade private keep.' }];
      const rPriv = await sm.sync(BASE + 3_600_000);
      await settleConnectorWrites(engine, sm.id);
      await settleManagedGitEffects(engine, sm.id);

      expect(rPriv.deleted).toBe(0);
      expect(existsSync(join(repoDir, rel1))).toBe(false);
      expect(existsSync(join(repoDir, rel2))).toBe(false);
      expect(git('ls-tree', '-r', '--name-only', 'HEAD')).not.toContain(rel1);
      expect(git('ls-tree', '-r', '--name-only', 'HEAD')).not.toContain(rel2);

      const cmd = rPriv.slackKeptUnverified?.[0]?.command ?? '';
      const revMatch = /--expected-revision ([0-9a-f-]+)/.exec(cmd);
      expect(revMatch).not.toBeNull();
      const deleteOp = operations.find(o => o.name === 'delete_page')!;
      const delRes = await deleteOp.handler(
        { engine, config: { engine: engine.kind }, remote: false, dryRun: false, sourceId: sm.id, logger: { info: () => {}, warn: () => {}, error: () => {} } } as never,
        { slug: slug1, source_id: sm.id, expected_revision: revMatch![1] },
      );
      await settleConnectorWrites(engine, sm.id);
      expect(JSON.stringify(delRes)).not.toContain('source_changed');
      expect((await sm.liveRows()).map(r => r.slug)).toEqual([slug2]);
      await disposePersistenceConsumer(engine);
      await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
    });

    test('RT-1 remainder: belief-ledger known_as_of get_page and get_versions never leak deleted Slack text to Bob after restore', async () => {
      const secret = `belief-secret-${randomUUID().slice(0, 8)}`;
      const chId = 'CBELIEF001';
      const fakeBelief: FakeSlack = {
        teamId: 'T01',
        users: { UALICE0001: { name: 'Alice Example' } },
        calls: [],
        channels: [{
          id: chId,
          name: 'belief-chan',
          messages: [{ ts: slackTs(at(0, 8)), user: 'UALICE0001', text: `Deleted message ${secret}` }],
        }],
      };
      const sb = await makeSource(fakeBelief);
      await enableBeliefLedger(engine, sb.id);
      await sb.sync(BASE);
      const slug = daySlug(chId, 0);
      await new Promise(r => setTimeout(r, 40));
      const pubInstant = new Date().toISOString();
      await new Promise(r => setTimeout(r, 40));

      const bobB = await makeSecondReader(sb.id);
      const beforeBob = await bobB.call('get_page', { slug, known_as_of: pubInstant });
      expect(beforeBob.isError).toBe(false);
      expect(beforeBob.text).toContain(secret);

      // Day empties -> hidden as private & page_versions marked private
      fakeBelief.channels[0]!.messages = [];
      await sb.sync(BASE + 3_600_000);

      // Later message arrives on same day -> page becomes public again
      fakeBelief.channels[0]!.messages = [{ ts: slackTs(at(0, 13)), user: 'UALICE0001', text: 'Unrelated later message.' }];
      await sb.sync(BASE + 7_200_000);
      await new Promise(r => setTimeout(r, 40));
      const afterInstant = new Date().toISOString();

      const afterPage = await bobB.call('get_page', { slug, known_as_of: pubInstant });
      expect(afterPage.isError).toBe(true);
      expect(afterPage.text).not.toContain(secret);

      const afterVersionsBody = await bobB.call('get_versions', { slug, known_as_of: pubInstant, include_body: true });
      expect(afterVersionsBody.isError).toBe(true);
      expect(afterVersionsBody.text).not.toContain(secret);

      const afterVersionsMeta = await bobB.call('get_versions', { slug, known_as_of: pubInstant, include_body: false });
      expect(afterVersionsMeta.isError).toBe(true);
      expect(afterVersionsMeta.text).not.toContain(secret);

      const afterVersionsDiff = await bobB.call('get_versions', { slug, known_as_of: afterInstant, diff: true });
      expect(afterVersionsDiff.text).not.toContain(secret);
    });

    test('Condition 2 execution: printed delete command includes --expected-revision and executes cleanly without --force', async () => {
      const fakeExec: FakeSlack = {
        teamId: 'T01',
        users: { UALICE0001: { name: 'Alice Example' } },
        calls: [],
        channels: [{
          id: 'CEXEC00001',
          name: 'exec-del',
          messages: [{ ts: slackTs(at(1, 9)), user: 'UALICE0001', text: 'To delete via printed command.' }],
        }],
      };
      const se = await makeSource(fakeExec);
      await se.sync(BASE);
      fakeExec.channels[0]!.messages = [];
      const res = await se.sync(BASE + 3_600_000);
      const cmd = res.slackKeptUnverified?.[0]?.command ?? '';
      const revMatch = /--expected-revision ([0-9a-f-]+)/.exec(cmd);
      expect(revMatch).not.toBeNull();
      const target = daySlug('CEXEC00001', 1);
      expect(cmd).toBe(`gbrain delete ${target} --source ${se.id} --expected-revision ${revMatch![1]}`);
      const deleteOp = operations.find(o => o.name === 'delete_page')!;
      const delRes = await deleteOp.handler(
        { engine, config: { engine: engine.kind }, remote: false, dryRun: false, sourceId: se.id, logger: { info: () => {}, warn: () => {}, error: () => {} } } as never,
        { slug: target, source_id: se.id, expected_revision: revMatch![1] },
      );
      expect(JSON.stringify(delRes)).not.toContain('revision_required');
      expect(await se.liveRows()).toEqual([]);
    });
  });
}

for (const backend of testBackends()) registerSuite(backend);
