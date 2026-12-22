/**
 * Dual-engine regression suite for #13499:
 * A Slack or iMessage day whose first import fails (5xx, timeout, oversize render)
 * is older than --lookback-days once the window closes. Each channel/chat now keeps
 * `retry_days` (only for days that failed, are not held, and have no existing page),
 * retrying them on later runs until imported or held after 3 failures, without ever
 * re-fetching or rewriting an old day that already has a page.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { imessageHelper } from '../src/core/apple/helper-client.ts';
import { connectorDbCursorKey, readConnectorDbCursor, writeConnectorDbCursor } from '../src/core/connectors/db-cursor.ts';
import { connectorFactsSession } from '../src/core/facts/retire.ts';
import { commitPathsLocked, notePending, readPendingWriteThrough } from '../src/core/git/commit-push.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { imessageChatKey, imessagePagePath } from '../src/core/imessage/render.ts';
import { runIMessageSync, type IMessageState } from '../src/core/imessage/imessage-source.ts';
import { parseIMessageSourceConfig } from '../src/core/imessage/source-config.ts';
import { connectorIdentity } from '../src/core/persistence/connector-identity.ts';
import { slackApi } from '../src/core/slack/client.ts';
import { slackPagePath } from '../src/core/slack/render.ts';
import { runSlackSync, type SlackState } from '../src/core/slack/slack-source.ts';
import { parseSlackSourceConfig } from '../src/core/slack/source-config.ts';
import { slugifyPath } from '../src/core/sync.ts';
import { connectTemplateBrain } from './helpers/brain-template.ts';
import { json, options } from './helpers/connector-fixture.ts';
import { HELPER_TEST_TOKEN, helperFetch, type FakeHelper } from './helpers/imessage-helper-fixture.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { slackFetch, slackTestToken, slackTs, type FakeSlack, type FakeSlackMessage } from './helpers/slack-fixture.ts';
import { testBackends, type TestBackend } from './helpers/test-backends.ts';

const DAY = 86_400_000;
const NOW = Date.parse('2026-06-15T12:00:00Z');
const at = (daysAgo: number, hour: number) => NOW - daysAgo * DAY + (hour - 12) * 3_600_000;
const dayOf = (daysAgo: number) => new Date(NOW - daysAgo * DAY).toISOString().slice(0, 10);

function registerSuite(backend: TestBackend) {
  describe(`Connector failed-day retry (#13499) [${backend}]`, () => {
    let engine: BrainEngine;
    let closePg: (() => Promise<void>) | undefined;
    let home: string;
    let seq = 0;

    beforeAll(async () => {
      home = mkdtempSync(join(tmpdir(), `gbrain-failed-day-13499-${backend}-`));
      if (backend === 'postgres') {
        const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
        engine = pg.engine;
        closePg = pg.close;
      } else {
        engine = await connectTemplateBrain(join(home, 'database'));
      }
      await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
    }, 180_000);

    afterAll(async () => {
      await engine.disconnect();
      await closePg?.();
      rmSync(home, { recursive: true, force: true });
    });

    async function makeSource(config: Record<string, unknown>, localPath: string | null = null): Promise<string> {
      const id = `failed13499-${++seq}`;
      await engine.executeRaw(
        'INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,$2,$3::text::jsonb)',
        [id, localPath, JSON.stringify(config)],
      );
      return id;
    }

    async function liveSlugs(sourceId: string): Promise<string[]> {
      return (await engine.executeRaw<{ slug: string }>(
        'SELECT slug FROM pages WHERE source_id=$1 AND deleted_at IS NULL ORDER BY slug',
        [sourceId],
      )).map(r => r.slug);
    }

    async function readCursor<T>(sourceId: string, kind: 'slack' | 'imessage'): Promise<T | null> {
      const [src] = await engine.executeRaw<{ incarnation: string; local_path: string | null; config: Record<string, unknown> }>(
        'SELECT incarnation::text AS incarnation,local_path,config FROM sources WHERE id=$1',
        [sourceId],
      );
      const key = connectorDbCursorKey(sourceId, src!.incarnation, connectorIdentity(kind, src!.config, src!.local_path));
      return (await readConnectorDbCursor(engine, key)).state as T | null;
    }

    async function writeCursor(sourceId: string, kind: 'slack' | 'imessage', state: Record<string, unknown>): Promise<void> {
      const [src] = await engine.executeRaw<{ incarnation: string; local_path: string | null; config: Record<string, unknown> }>(
        'SELECT incarnation::text AS incarnation,local_path,config FROM sources WHERE id=$1',
        [sourceId],
      );
      const key = connectorDbCursorKey(sourceId, src!.incarnation, connectorIdentity(kind, src!.config, src!.local_path));
      await writeConnectorDbCursor(engine, key, state);
    }

    describe('Slack', () => {
      const CHANNEL = 'CGENERAL01';
      const plain = (daysAgo: number): FakeSlackMessage => ({
        ts: slackTs(at(daysAgo, 9)),
        user: 'UALICE0001',
        text: `Daily update for ${dayOf(daysAgo)}.`,
      });
      const threaded = (daysAgo: number): FakeSlackMessage => ({
        ...plain(daysAgo),
        replies: [{ ts: slackTs(at(daysAgo, 10)), user: 'UALICE0001', text: 'Follow-up reply.' }],
      });
      const slug = (daysAgo: number) => slugifyPath(slackPagePath(CHANNEL, dayOf(daysAgo)));

      async function makeSlack(messages: FakeSlackMessage[], extraChannels: FakeSlack['channels'] = []) {
        const channels: FakeSlack['channels'] = [{ id: CHANNEL, name: 'general', messages }, ...extraChannels];
        const fake: FakeSlack = {
          teamId: 'TACME00001',
          users: { UALICE0001: { name: 'Alice Example' } },
          calls: [],
          channels,
        };
        const config = { kind: 'slack', s_channels: channels.map(c => c.id).join(','), s_record: 'database', federated: false };
        const id = await makeSource(config);
        const baseFetch = slackFetch(fake);
        const state = { down: false, replyCalls: 0 };
        const sync = (nowMs: number, extra: { full?: boolean; maxRequests?: number } = {}) => {
          const api = slackApi({
            token: slackTestToken(),
            userAgent: 'gbrain-test',
            minDelayMs: 0,
            sleep: async () => {},
            now: () => nowMs,
            ...(extra.maxRequests !== undefined ? { maxRequests: extra.maxRequests } : {}),
            fetchImpl: async (url, init) => {
              if (!String(url).includes('conversations.replies')) return baseFetch(url, init);
              state.replyCalls++;
              return state.down ? json({ ok: false, error: 'internal_error' }, 503) : baseFetch(url, init);
            },
          });
          return runSlackSync(
            engine,
            id,
            parseSlackSourceConfig(config, ''),
            { ...options, ...(extra.full ? { full: true } : {}) },
            { now: () => nowMs, api },
          );
        };
        return { id, state, sync };
      }

      test('12-day-old day that fails once is imported on the next run, then left alone', async () => {
        const { id, state, sync } = await makeSlack([threaded(12), plain(10), plain(1)]);
        state.down = true;
        expect((await sync(NOW)).status).toBe('partial');
        expect(await liveSlugs(id)).toEqual([slug(10), slug(1)].sort());
        expect((await readCursor<SlackState>(id, 'slack'))?.channels[CHANNEL]?.retry_days).toEqual([dayOf(12)]);

        state.down = false;
        expect((await sync(NOW + DAY)).status).toBe('synced');
        expect(await liveSlugs(id)).toEqual([slug(12), slug(10), slug(1)].sort());
        expect((await readCursor<SlackState>(id, 'slack'))?.channels[CHANNEL]?.retry_days).toBeUndefined();

        state.replyCalls = 0;
        const third = await sync(NOW + 2 * DAY);
        expect({ status: third.status, replyCalls: state.replyCalls }).toEqual({ status: 'up_to_date', replyCalls: 0 });
      });

      test('outage failing 6 old days across 2 runs still imports all 6 once Slack recovers', async () => {
        const days = [13, 12, 11, 10, 9, 8];
        const { id, state, sync } = await makeSlack(days.map(threaded));
        state.down = true;
        await sync(NOW);
        await sync(NOW + 3_600_000);
        expect(await liveSlugs(id)).toEqual([]);
        expect((await readCursor<SlackState>(id, 'slack'))?.channels[CHANNEL]?.retry_days).toEqual(days.map(dayOf).sort());

        state.down = false;
        await sync(NOW + 2 * DAY);
        expect(await liveSlugs(id)).toEqual(days.map(slug).sort());
        expect((await readCursor<SlackState>(id, 'slack'))?.channels[CHANNEL]?.retry_days).toBeUndefined();
      });

      test('persistent failure holds after 3 runs, clears retry_days immediately on run 3, and stops retrying on run 4', async () => {
        const { id, state, sync } = await makeSlack([threaded(12), plain(1)]);
        state.down = true;
        const heldCounts: Array<number | undefined> = [];
        for (let r = 0; r < 3; r++) heldCounts.push((await sync(NOW + r * DAY)).connectorHolds?.held);
        expect(heldCounts).toEqual([undefined, undefined, 1]);
        // Once held on run 3, retry_days is immediately pruned so it does not linger in state.
        expect((await readCursor<SlackState>(id, 'slack'))?.channels[CHANNEL]?.retry_days).toBeUndefined();

        state.replyCalls = 0;
        await sync(NOW + 3 * DAY);
        expect(state.replyCalls).toBe(0);
      });

      test('control: an old day that already has a page is never queued in retry_days after a failed --full run', async () => {
        const { id, state, sync } = await makeSlack([threaded(12), plain(1)]);
        await sync(NOW);
        expect(await liveSlugs(id)).toEqual([slug(12), slug(1)].sort());

        state.down = true;
        expect((await sync(NOW + DAY, { full: true })).status).toBe('partial');
        expect((await readCursor<SlackState>(id, 'slack'))?.channels[CHANNEL]?.retry_days).toBeUndefined();

        state.down = false;
        state.replyCalls = 0;
        await sync(NOW + 2 * DAY);
        expect(state.replyCalls).toBe(0);
        expect(await liveSlugs(id)).toEqual([slug(12), slug(1)].sort());
      });

      test('legacy #13165 cursor with an existing page in retry_days skips it without deleting or rewriting even if messages aged out', async () => {
        const fake: FakeSlack = {
          teamId: 'TACME00001',
          users: { UALICE0001: { name: 'Alice Example' } },
          calls: [],
          channels: [{ id: CHANNEL, name: 'general', messages: [plain(12), plain(1)] }],
        };
        const config = { kind: 'slack', s_channels: CHANNEL, s_record: 'database', federated: false };
        const id = await makeSource(config);
        const runAt = (nowMs: number) => runSlackSync(
          engine,
          id,
          parseSlackSourceConfig(config, ''),
          options,
          { now: () => nowMs, api: slackApi({ token: slackTestToken(), userAgent: 'gbrain-test', minDelayMs: 0, sleep: async () => {}, now: () => nowMs, fetchImpl: slackFetch(fake) }) },
        );
        await runAt(NOW);
        expect(await liveSlugs(id)).toEqual([slug(12), slug(1)].sort());

        // Simulate a legacy #13165 cursor naming the already-published day in retry_days while Slack no longer returns day 12.
        const cursor = (await readCursor<SlackState>(id, 'slack'))!;
        cursor.channels[CHANNEL]!.retry_days = [dayOf(12)];
        await writeCursor(id, 'slack', cursor);
        fake.channels[0]!.messages = [plain(1)];

        const res = await runAt(NOW + DAY);
        expect(res.deleted).toBe(0);
        expect(await liveSlugs(id)).toEqual([slug(12), slug(1)].sort());
        expect((await readCursor<SlackState>(id, 'slack'))?.channels[CHANNEL]?.retry_days).toBeUndefined();
      });
    });

    describe('iMessage', () => {
      const CHAT = 'chat000000000000000001';
      const chatKey = imessageChatKey(CHAT);
      const slug = (daysAgo: number) => slugifyPath(imessagePagePath(chatKey, dayOf(daysAgo)));

      test('20-day-old day that fails once is imported on the next run without touching older pages', async () => {
        const old = { rowid: 1, at: at(25, 9), text: 'Oldest retained note.', from: 'Alice Example' };
        const oversized = { rowid: 2, at: at(20, 9), text: 'x'.repeat(2_200_000), from: 'Alice Example' };
        const recent = { rowid: 3, at: at(1, 9), text: 'Recent note.', from: 'Alice Example' };
        const mac: FakeHelper = {
          token: HELPER_TEST_TOKEN,
          calls: [],
          chats: [{ threadId: CHAT, displayName: 'Harbor Team', participants: ['alice@example.invalid'], isGroup: true, messages: [old, oversized, recent] }],
        };
        const config = { kind: 'imessage', federated: false };
        const id = await makeSource(config);
        const sync = (nowMs: number, full = false) => runIMessageSync(
          engine,
          id,
          parseIMessageSourceConfig(config),
          { ...options, ...(full ? { full: true } : {}) },
          { now: () => nowMs, helper: imessageHelper({ sourceId: 'test', port: 47001, token: HELPER_TEST_TOKEN, fetchImpl: helperFetch(mac) }) },
        );

        expect((await sync(NOW)).status).toBe('partial');
        expect(await liveSlugs(id)).toEqual([slug(25), slug(1)].sort());
        expect((await readCursor<IMessageState>(id, 'imessage'))?.chats[chatKey]?.retry_days).toEqual([dayOf(20)]);

        // Older day left the Mac; failing day is now renderable.
        mac.chats[0]!.messages = [{ ...oversized, text: 'Now within size limit.' }, recent];
        const second = await sync(NOW + DAY);
        expect(second.deleted).toBe(0);
        expect(await liveSlugs(id)).toEqual([slug(25), slug(20), slug(1)].sort());
        expect((await readCursor<IMessageState>(id, 'imessage'))?.chats[chatKey]?.retry_days).toBeUndefined();
      });

      test('persistent iMessage failure holds after 3 runs, clears retry_days immediately, and existing page fails on --full without retry_days', async () => {
        const oversized = { rowid: 2, at: at(20, 9), text: 'x'.repeat(2_200_000), from: 'Alice Example' };
        const recent = { rowid: 3, at: at(1, 9), text: 'Recent note.', from: 'Alice Example' };
        const mac: FakeHelper = {
          token: HELPER_TEST_TOKEN,
          calls: [],
          chats: [{ threadId: CHAT, displayName: 'Harbor Team', participants: ['alice@example.invalid'], isGroup: true, messages: [oversized, recent] }],
        };
        const config = { kind: 'imessage', federated: false };
        const id = await makeSource(config);
        const sync = (nowMs: number, full = false) => runIMessageSync(
          engine,
          id,
          parseIMessageSourceConfig(config),
          { ...options, ...(full ? { full: true } : {}) },
          { now: () => nowMs, helper: imessageHelper({ sourceId: 'test', port: 47001, token: HELPER_TEST_TOKEN, fetchImpl: helperFetch(mac) }) },
        );

        const heldCounts: Array<number | undefined> = [];
        for (let r = 0; r < 3; r++) heldCounts.push((await sync(NOW + r * DAY)).connectorHolds?.held);
        expect(heldCounts).toEqual([undefined, undefined, 1]);
        expect((await readCursor<IMessageState>(id, 'imessage'))?.chats[chatKey]?.retry_days).toBeUndefined();

        // Control: existing page fails during --full -> not added to retry_days
        const mac2: FakeHelper = {
          token: HELPER_TEST_TOKEN,
          calls: [],
          chats: [{ threadId: CHAT, displayName: 'Harbor Team', participants: ['alice@example.invalid'], isGroup: true, messages: [
            { rowid: 1, at: at(20, 9), text: 'Valid initial note.', from: 'Alice Example' },
            recent,
          ] }],
        };
        const id2 = await makeSource(config);
        const sync2 = (nowMs: number, full = false) => runIMessageSync(
          engine,
          id2,
          parseIMessageSourceConfig(config),
          { ...options, ...(full ? { full: true } : {}) },
          { now: () => nowMs, helper: imessageHelper({ sourceId: 'test', port: 47001, token: HELPER_TEST_TOKEN, fetchImpl: helperFetch(mac2) }) },
        );
        await sync2(NOW);
        expect(await liveSlugs(id2)).toEqual([slug(20), slug(1)].sort());
        mac2.chats[0]!.messages[0]!.text = 'x'.repeat(2_200_000);
        expect((await sync2(NOW + DAY, true)).status).toBe('partial');
        expect((await readCursor<IMessageState>(id2, 'imessage'))?.chats[chatKey]?.retry_days).toBeUndefined();

        // Legacy #13165 cursor with an existing page in retry_days never deletes or rewrites it even if messages aged off the Mac.
        const c2 = (await readCursor<IMessageState>(id2, 'imessage'))!;
        c2.chats[chatKey]!.retry_days = [dayOf(20)];
        await writeCursor(id2, 'imessage', c2);
        mac2.chats[0]!.messages = [recent];
        const afterLegacy = await sync2(NOW + 2 * DAY);
        expect(afterLegacy.deleted).toBe(0);
        expect(await liveSlugs(id2)).toEqual([slug(20), slug(1)].sort());
        expect((await readCursor<IMessageState>(id2, 'imessage'))?.chats[chatKey]?.retry_days).toBeUndefined();
      });

      test('RT-2 (iMessage): held out-of-window day never deletes a restored page whose messages aged off the Mac', async () => {
        const CHAT = 'chat000000000000000099';
        const chatKey = imessageChatKey(CHAT);
        const slug20 = slugifyPath(imessagePagePath(chatKey, dayOf(20)));
        const oldMsg = { rowid: 2, at: at(20, 9), text: 'Restored note.', from: 'Alice Example' };
        const recent = { rowid: 3, at: at(1, 9), text: 'Recent.', from: 'Alice Example' };
        const mac: FakeHelper = {
          token: HELPER_TEST_TOKEN,
          calls: [],
          chats: [{ threadId: CHAT, displayName: 'Harbor Hold', participants: ['alice@example.invalid'], isGroup: true, messages: [oldMsg, recent] }],
        };
        const config = { kind: 'imessage', federated: false };
        const id = await makeSource(config);
        const sync = (nowMs: number, full = false) => runIMessageSync(
          engine,
          id,
          parseIMessageSourceConfig(config),
          { ...options, ...(full ? { full: true } : {}) },
          { now: () => nowMs, helper: imessageHelper({ sourceId: 'test', port: 47001, token: HELPER_TEST_TOKEN, fetchImpl: helperFetch(mac) }) },
        );
        await sync(NOW);
        expect(await liveSlugs(id)).toContain(slug20);
        await engine.executeRaw('UPDATE pages SET deleted_at=now() WHERE source_id=$1 AND slug=$2', [id, slug20]);
        mac.chats[0]!.messages = [{ ...oldMsg, text: 'x'.repeat(2_200_000) }, recent];
        await sync(NOW + DAY, true);
        await sync(NOW + DAY + 1000);
        const r3 = await sync(NOW + DAY + 2000);
        expect(r3.connectorHolds?.held ?? 0).toBeGreaterThanOrEqual(1);
        // User restores the page while upstream messages aged off the Mac.
        await engine.executeRaw('UPDATE pages SET deleted_at=NULL WHERE source_id=$1 AND slug=$2', [id, slug20]);
        mac.chats[0]!.messages = [recent];
        const r4 = await sync(NOW + 2 * DAY, true);
        expect(r4.deleted).toBe(0);
        expect(await liveSlugs(id)).toContain(slug20);
      });

      test('iMessage tolerates malformed retry_days in cursor and preserves retry_days when helper listing is incomplete', async () => {
        const CHAT = 'chat000000000000000088';
        const chatKey = imessageChatKey(CHAT);
        const recent = { rowid: 3, at: at(1, 9), text: 'Recent.', from: 'Alice Example' };
        const mac: FakeHelper = {
          token: HELPER_TEST_TOKEN,
          calls: [],
          chats: [{ threadId: CHAT, displayName: 'Partial', participants: ['alice@example.invalid'], isGroup: true, messages: [recent] }],
        };
        const config = { kind: 'imessage', federated: false };
        const id = await makeSource(config);
        const sync = (nowMs: number, fetchImpl = helperFetch(mac)) => runIMessageSync(
          engine,
          id,
          parseIMessageSourceConfig(config),
          { ...options },
          { now: () => nowMs, helper: imessageHelper({ sourceId: 'test', port: 47001, token: HELPER_TEST_TOKEN, fetchImpl }) },
        );
        await sync(NOW);
        const c = (await readCursor<IMessageState>(id, 'imessage'))!;
        c.chats[chatKey]!.retry_days = ['9999-99-99', 'not-a-date', dayOf(20)];
        await writeCursor(id, 'imessage', c);
        // Simulate legacy helper returning active_since_applied: false (complete: false) without listing CHAT
        const incompleteFetch = async (url: string, init?: RequestInit) => {
          if (url.includes('/threads')) return json({ data: [], active_since_applied: false });
          return helperFetch(mac)(url, init ?? {});
        };
        const r = await sync(NOW + DAY, incompleteFetch);
        expect(r.failedFiles ?? 0).toBe(0);
        expect((await readCursor<IMessageState>(id, 'imessage'))?.chats[chatKey]?.retry_days).toEqual([dayOf(20)]);
      });
    });

    describe('B1/RT-1 & RT-2 safety guards (Slack)', () => {
      const CH = 'CGITSAFE01';
      const initRepo = (dir: string) => {
        mkdirSync(dir, { recursive: true });
        for (const args of [['init', '-q'], ['config', 'user.email', 'test@example.invalid'], ['config', 'user.name', 'Test'], ['commit', '-q', '--allow-empty', '-m', 'init']]) {
          const res = spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
          if (res.status !== 0) throw new Error(res.stderr);
        }
      };

      for (const isPrivate of [false, true]) {
        test(`B1/RT-1: unmanaged Git retry never overwrites or deletes uncommitted local file (private=${isPrivate})`, async () => {
          const dir = join(home, `git-safe-${isPrivate ? 'priv' : 'pub'}-${++seq}`);
          initRepo(dir);
          const fake: FakeSlack = {
            teamId: 'TACME00001',
            users: { UALICE0001: { name: 'Alice Example' } },
            calls: [],
            channels: [{
              id: CH,
              name: isPrivate ? 'priv-safe' : 'pub-safe',
              isPrivate,
              messages: [
                { ts: slackTs(at(12, 9)), user: 'UALICE0001', text: 'Old day.', replies: [{ ts: slackTs(at(12, 10)), user: 'UALICE0001', text: 'r' }] },
                { ts: slackTs(at(1, 9)), user: 'UALICE0001', text: 'Recent day.' },
              ],
            }],
          };
          const config = { kind: 'slack', s_channels: CH, s_record: 'git', s_dir: dir, federated: false };
          const id = await makeSource(config, dir);
          let down = true;
          const baseFetch = slackFetch(fake);
          const sync = (nowMs: number) => runSlackSync(
            engine,
            id,
            parseSlackSourceConfig(config, ''),
            { ...options },
            {
              now: () => nowMs,
              api: slackApi({
                token: slackTestToken(),
                userAgent: 'gbrain-test',
                minDelayMs: 0,
                sleep: async () => {},
                now: () => nowMs,
                fetchImpl: async (url, init) => (String(url).includes('conversations.replies') && down ? json({ ok: false }, 503) : baseFetch(url, init ?? {})),
              }),
            },
          );
          await sync(NOW);
          const relPath = slackPagePath(CH, dayOf(12));
          const filePath = join(dir, relPath);
          mkdirSync(dirname(filePath), { recursive: true });
          writeFileSync(filePath, 'MY UNCOMMITTED LOCAL NOTES\n');

          down = false;
          const r2 = await sync(NOW + DAY);
          expect(r2.status).toBe('partial');
          expect(existsSync(filePath)).toBe(true);
          expect(readFileSync(filePath, 'utf8')).toBe('MY UNCOMMITTED LOCAL NOTES\n');
        });
      }

      test('B1/RT-1 control: unmanaged Git retry succeeds when working-tree file is connector-own HEAD commit without DB row', async () => {
        const dir = join(home, `git-safe-ctrl-${++seq}`);
        initRepo(dir);
        const fake: FakeSlack = {
          teamId: 'TACME00001',
          users: { UALICE0001: { name: 'Alice Example' } },
          calls: [],
          channels: [{
            id: CH,
            name: 'ctrl-safe',
            messages: [
              { ts: slackTs(at(12, 9)), user: 'UALICE0001', text: 'Old day.', replies: [{ ts: slackTs(at(12, 10)), user: 'UALICE0001', text: 'r' }] },
              { ts: slackTs(at(1, 9)), user: 'UALICE0001', text: 'Recent day.' },
            ],
          }],
        };
        const config = { kind: 'slack', s_channels: CH, s_record: 'git', s_dir: dir, federated: false };
        const id = await makeSource(config, dir);
        let down = true;
        const baseFetch = slackFetch(fake);
        const sync = (nowMs: number) => runSlackSync(
          engine,
          id,
          parseSlackSourceConfig(config, ''),
          { ...options },
          {
            now: () => nowMs,
            api: slackApi({
              token: slackTestToken(),
              userAgent: 'gbrain-test',
              minDelayMs: 0,
              sleep: async () => {},
              now: () => nowMs,
              fetchImpl: async (url, init) => (String(url).includes('conversations.replies') && down ? json({ ok: false }, 503) : baseFetch(url, init ?? {})),
            }),
          },
        );
        await sync(NOW);
        // Emulate a prior connector commit that landed before DB import crashed (committed blob with slack(<id>): prefix).
        const relPath = slackPagePath(CH, dayOf(12));
        const filePath = join(dir, relPath);
        mkdirSync(dirname(filePath), { recursive: true });
        writeFileSync(filePath, '# Connector prior render\n');
        spawnSync('git', ['add', relPath], { cwd: dir, encoding: 'utf8' });
        spawnSync('git', ['commit', '-q', '-m', `slack(${id}): ${CH} ${dayOf(12)}`], { cwd: dir, encoding: 'utf8' });

        down = false;
        const r2 = await sync(NOW + DAY);
        expect(r2.status).toBe('synced');
        expect(await liveSlugs(id)).toContain(slugifyPath(relPath));
      });

      test('RT-2 (Slack): held out-of-window day never deletes a restored page whose messages aged out upstream', async () => {
        const fake: FakeSlack = {
          teamId: 'TACME00001',
          users: { UALICE0001: { name: 'Alice Example' } },
          calls: [],
          channels: [{
            id: CH,
            name: 'general',
            messages: [
              { ts: slackTs(at(12, 9)), user: 'UALICE0001', text: 'Old.', replies: [{ ts: slackTs(at(12, 10)), user: 'UALICE0001', text: 'r' }] },
              { ts: slackTs(at(1, 9)), user: 'UALICE0001', text: 'Recent.' },
            ],
          }],
        };
        const config = { kind: 'slack', s_channels: CH, s_record: 'database', federated: false };
        const id = await makeSource(config);
        const slug12 = slugifyPath(slackPagePath(CH, dayOf(12)));
        let down = false;
        const baseFetch = slackFetch(fake);
        const sync = (nowMs: number, full = false) => runSlackSync(
          engine,
          id,
          parseSlackSourceConfig(config, ''),
          { ...options, ...(full ? { full: true } : {}) },
          {
            now: () => nowMs,
            api: slackApi({
              token: slackTestToken(),
              userAgent: 'gbrain-test',
              minDelayMs: 0,
              sleep: async () => {},
              now: () => nowMs,
              fetchImpl: async (url, init) => (String(url).includes('conversations.replies') && down ? json({ ok: false }, 503) : baseFetch(url, init ?? {})),
            }),
          },
        );
        await sync(NOW);
        expect(await liveSlugs(id)).toContain(slug12);
        await engine.executeRaw('UPDATE pages SET deleted_at=now() WHERE source_id=$1 AND slug=$2', [id, slug12]);
        down = true;
        await sync(NOW + DAY, true);
        await sync(NOW + DAY + 1000);
        const r3 = await sync(NOW + DAY + 2000);
        expect(r3.connectorHolds?.held ?? 0).toBeGreaterThanOrEqual(1);
        await engine.executeRaw('UPDATE pages SET deleted_at=NULL WHERE source_id=$1 AND slug=$2', [id, slug12]);
        fake.channels[0]!.messages = fake.channels[0]!.messages.slice(1);
        down = false;
        await engine.executeRaw(
          `UPDATE op_checkpoints SET completed_keys=regexp_replace(completed_keys::text,'"next_attempt_at": "[^"]*"','"next_attempt_at": "2020-01-01T00:00:00.000Z"','g')::jsonb WHERE completed_keys::text LIKE '%next_attempt_at%' AND completed_keys::text LIKE $1`,
          [`%${CH}/${dayOf(12)}%`],
        );
        const r4 = await sync(NOW + 2 * DAY);
        expect(r4.deleted).toBe(0);
        expect(await liveSlugs(id)).toContain(slug12);
      });

      for (const committed of [false, true]) {
        test(`B2/RT-3: Slack channel turning private hides page, retires facts, removes file from HEAD, and preserves user's local edits (committed=${committed})`, async () => {
          const dir = join(home, `git-priv-turn-${committed ? 'comm' : 'uncomm'}-${++seq}`);
          initRepo(dir);
          const fake: FakeSlack = {
            teamId: 'TACME00001',
            users: { UALICE0001: { name: 'Alice Example' } },
            calls: [],
            channels: [{
              id: CH,
              name: 'turning-priv',
              isPrivate: false,
              messages: [{ ts: slackTs(at(1, 9)), user: 'UALICE0001', text: 'Public message before channel turned private.' }],
            }],
          };
          const config = { kind: 'slack', s_channels: CH, s_record: 'git', s_dir: dir, federated: false };
          const id = await makeSource(config, dir);
          const sync = (nowMs: number) => runSlackSync(
            engine,
            id,
            parseSlackSourceConfig(config, ''),
            { ...options },
            { now: () => nowMs, api: slackApi({ token: slackTestToken(), userAgent: 'gbrain-test', minDelayMs: 0, sleep: async () => {}, now: () => nowMs, fetchImpl: slackFetch(fake) }) },
          );
          await sync(NOW);
          const relPath = slackPagePath(CH, dayOf(1));
          const slug = slugifyPath(relPath);
          const filePath = join(dir, relPath);
          await engine.executeRaw(
            `INSERT INTO facts (fact, source, source_id, source_session, visibility) VALUES ($1, 'sync:import', $2, $3, 'world')`,
            ['Public channel fact', id, connectorFactsSession(id, slug)],
          );
          const edited = readFileSync(filePath, 'utf8') + '\nUSER LOCAL NOTE TO PRESERVE\n';
          writeFileSync(filePath, edited);
          if (committed) {
            spawnSync('git', ['add', relPath], { cwd: dir, encoding: 'utf8' });
            spawnSync('git', ['commit', '-q', '-m', 'user local note commit'], { cwd: dir, encoding: 'utf8' });
          }

          fake.channels[0]!.isPrivate = true;
          const r2 = await sync(NOW + 3_600_000);
          expect(r2.failedFiles ?? 0).toBe(0);
          const [row] = await engine.executeRaw<{ visibility: string | null }>(
            `SELECT frontmatter->>'visibility' AS visibility FROM pages WHERE source_id=$1 AND slug=$2 AND deleted_at IS NULL`,
            [id, slug],
          );
          expect(row?.visibility).toBe('private');
          const activeFacts = await engine.executeRaw<{ fact: string }>(
            'SELECT fact FROM facts WHERE source_id=$1 AND source_session=$2 AND expired_at IS NULL',
            [id, connectorFactsSession(id, slug)],
          );
          expect(activeFacts).toEqual([]);
          const headTree = spawnSync('git', ['ls-tree', '-r', '--name-only', 'HEAD'], { cwd: dir, encoding: 'utf8' }).stdout;
          expect(headTree).not.toContain(relPath);
          expect(existsSync(filePath)).toBe(true);
          expect(readFileSync(filePath, 'utf8')).toContain('USER LOCAL NOTE TO PRESERVE');
        });
      }

      test('W-3: failed Git commit restores prior working-tree file so a later message does not stall the day', async () => {
        const dir = join(home, `git-hook-fail-${++seq}`);
        initRepo(dir);
        const fake: FakeSlack = {
          teamId: 'TACME00001',
          users: { UALICE0001: { name: 'Alice Example' } },
          calls: [],
          channels: [{
            id: CH,
            name: 'hook-chan',
            messages: [{ ts: slackTs(at(1, 9)), user: 'UALICE0001', text: 'First message.' }],
          }],
        };
        const config = { kind: 'slack', s_channels: CH, s_record: 'git', s_dir: dir, federated: false };
        const id = await makeSource(config, dir);
        const sync = (nowMs: number) => runSlackSync(
          engine,
          id,
          parseSlackSourceConfig(config, ''),
          { ...options },
          { now: () => nowMs, api: slackApi({ token: slackTestToken(), userAgent: 'gbrain-test', minDelayMs: 0, sleep: async () => {}, now: () => nowMs, fetchImpl: slackFetch(fake) }) },
        );
        await sync(NOW);
        // Install a failing pre-commit hook for one run while a second message arrives
        const hook = join(dir, '.git', 'hooks', 'pre-commit');
        writeFileSync(hook, '#!/bin/sh\nexit 1\n');
        chmodSync(hook, 0o755);
        fake.channels[0]!.messages.push({ ts: slackTs(at(1, 10)), user: 'UALICE0001', text: 'Second message.' });
        const rFail = await sync(NOW + 3_600_000);
        expect(rFail.status).toBe('partial');

        // Remove hook and add a third message: next sync must recover instead of stalling on revision_conflict
        rmSync(hook);
        fake.channels[0]!.messages.push({ ts: slackTs(at(1, 11)), user: 'UALICE0001', text: 'Third message.' });
        const rOk = await sync(NOW + 7_200_000);
        expect(rOk.status).toBe('synced');
        expect(rOk.failedFiles ?? 0).toBe(0);
        const page = await engine.getPage(slugifyPath(slackPagePath(CH, dayOf(1))), { sourceId: id });
        expect(page?.compiled_truth).toContain('Third message.');
      });

      test('B2-R/RT-3: Slack channel turning private with local edit and failing commit still hides DB page and retires facts on run 1, keeps edit, and untracks from HEAD once hook is fixed', async () => {
        const dir = join(home, `git-priv-fail-${++seq}`);
        initRepo(dir);
        const fake: FakeSlack = {
          teamId: 'TACME00001',
          users: { UALICE0001: { name: 'Alice Example' } },
          calls: [],
          channels: [{
            id: CH,
            name: 'priv-fail',
            isPrivate: false,
            messages: [{ ts: slackTs(at(1, 9)), user: 'UALICE0001', text: 'Sensitive message.' }],
          }],
        };
        const config = { kind: 'slack', s_channels: CH, s_record: 'git', s_dir: dir, federated: false };
        const id = await makeSource(config, dir);
        const sync = (nowMs: number) => runSlackSync(
          engine,
          id,
          parseSlackSourceConfig(config, ''),
          { ...options },
          { now: () => nowMs, api: slackApi({ token: slackTestToken(), userAgent: 'gbrain-test', minDelayMs: 0, sleep: async () => {}, now: () => nowMs, fetchImpl: slackFetch(fake) }) },
        );
        await sync(NOW);
        const relPath = slackPagePath(CH, dayOf(1));
        const slug = slugifyPath(relPath);
        const filePath = join(dir, relPath);
        await engine.executeRaw(
          `INSERT INTO facts (fact, source, source_id, source_session, visibility) VALUES ($1, 'sync:import', $2, $3, 'world')`,
          ['Fact before private', id, connectorFactsSession(id, slug)],
        );
        writeFileSync(filePath, readFileSync(filePath, 'utf8') + '\nLOCAL NOTE DURING FAILING HOOK\n');
        const hook = join(dir, '.git', 'hooks', 'pre-commit');
        writeFileSync(hook, '#!/bin/sh\nexit 1\n');
        chmodSync(hook, 0o755);

        fake.channels[0]!.isPrivate = true;
        const rFail = await sync(NOW + 3_600_000);
        expect(rFail.status).toBe('partial');
        const [row] = await engine.executeRaw<{ visibility: string | null }>(
          `SELECT frontmatter->>'visibility' AS visibility FROM pages WHERE source_id=$1 AND slug=$2 AND deleted_at IS NULL`,
          [id, slug],
        );
        expect(row?.visibility).toBe('private');
        const activeFacts = await engine.executeRaw<{ fact: string }>(
          'SELECT fact FROM facts WHERE source_id=$1 AND source_session=$2 AND expired_at IS NULL',
          [id, connectorFactsSession(id, slug)],
        );
        expect(activeFacts).toEqual([]);
        expect(readFileSync(filePath, 'utf8')).toContain('LOCAL NOTE DURING FAILING HOOK');

        // Once the hook is removed, the next sync untracks the file from HEAD while preserving the local file.
        rmSync(hook);
        const rFix = await sync(NOW + 7_200_000);
        expect(rFix.failedFiles ?? 0).toBe(0);
        const headTree = spawnSync('git', ['ls-tree', '-r', '--name-only', 'HEAD'], { cwd: dir, encoding: 'utf8' }).stdout;
        expect(headTree).not.toContain(relPath);
        expect(readFileSync(filePath, 'utf8')).toContain('LOCAL NOTE DURING FAILING HOOK');
      });

      for (const existedBefore of [true, false]) {
        test(`B3: concurrent edit written during a failing Git commit is preserved (existedBefore=${existedBefore})`, async () => {
          const dir = join(home, `git-b3-${existedBefore ? 'exist' : 'new'}-${++seq}`);
          initRepo(dir);
          const fake: FakeSlack = {
            teamId: 'TACME00001',
            users: { UALICE0001: { name: 'Alice Example' } },
            calls: [],
            channels: [{
              id: CH,
              name: 'b3-chan',
              messages: [{ ts: slackTs(at(1, 9)), user: 'UALICE0001', text: 'Initial message.' }],
            }],
          };
          const config = { kind: 'slack', s_channels: CH, s_record: 'git', s_dir: dir, federated: false };
          const id = await makeSource(config, dir);
          const sync = (nowMs: number) => runSlackSync(
            engine,
            id,
            parseSlackSourceConfig(config, ''),
            { ...options },
            { now: () => nowMs, api: slackApi({ token: slackTestToken(), userAgent: 'gbrain-test', minDelayMs: 0, sleep: async () => {}, now: () => nowMs, fetchImpl: slackFetch(fake) }) },
          );
          if (existedBefore) {
            await sync(NOW);
            fake.channels[0]!.messages.push({ ts: slackTs(at(1, 10)), user: 'UALICE0001', text: 'Second message.' });
          }
          const relPath = slackPagePath(CH, dayOf(1));
          const filePath = join(dir, relPath);
          const hook = join(dir, '.git', 'hooks', 'pre-commit');
          writeFileSync(hook, `#!/bin/sh\nprintf '\\nCONCURRENT EDITOR SAVE\\n' >> "${filePath}"\nexit 1\n`);
          chmodSync(hook, 0o755);

          const rFail = await sync(NOW + 3_600_000);
          expect(rFail.status).toBe('partial');
          expect(existsSync(filePath)).toBe(true);
          expect(readFileSync(filePath, 'utf8')).toContain('CONCURRENT EDITOR SAVE');
        });
      }

      test('B4/RT-4: untracking a private channel file drops any prior pending-commit ledger entry so later public commits never re-commit it', async () => {
        const dir = join(home, `git-b4-pending-${++seq}`);
        initRepo(dir);
        const CH2 = 'CPUBOTH001';
        const fake: FakeSlack = {
          teamId: 'TACME00001',
          users: { UALICE0001: { name: 'Alice Example' } },
          calls: [],
          channels: [
            { id: CH, name: 'chan-priv-soon', isPrivate: false, messages: [{ ts: slackTs(at(1, 9)), user: 'UALICE0001', text: 'Initial public.' }] },
            { id: CH2, name: 'chan-other-pub', isPrivate: false, messages: [{ ts: slackTs(at(1, 9)), user: 'UALICE0001', text: 'Other channel initial.' }] },
          ],
        };
        const config = { kind: 'slack', s_channels: `${CH},${CH2}`, s_record: 'git', s_dir: dir, federated: false };
        const id = await makeSource(config, dir);
        const sync = (nowMs: number) => runSlackSync(
          engine,
          id,
          parseSlackSourceConfig(config, ''),
          { ...options },
          { now: () => nowMs, api: slackApi({ token: slackTestToken(), userAgent: 'gbrain-test', minDelayMs: 0, sleep: async () => {}, now: () => nowMs, fetchImpl: slackFetch(fake) }) },
        );
        await sync(NOW);
        const relPath = slackPagePath(CH, dayOf(1));
        const filePath = join(dir, relPath);
        // Step 1: a public commit fails once -> path enters brain-writethrough-pending.log
        const hook = join(dir, '.git', 'hooks', 'pre-commit');
        writeFileSync(hook, '#!/bin/sh\nexit 1\n');
        chmodSync(hook, 0o755);
        fake.channels[0]!.messages.push({ ts: slackTs(at(1, 10)), user: 'UALICE0001', text: 'Second public msg.' });
        expect((await sync(NOW + 1_800_000)).status).toBe('partial');
        rmSync(hook);

        // Step 2: user adds an uncommitted note to that day file
        writeFileSync(filePath, readFileSync(filePath, 'utf8') + '\nUSER SECRET UNCOMMITTED NOTE\n');
        // Step 3: channel becomes private and syncs -> file leaves HEAD
        fake.channels[0]!.isPrivate = true;
        await sync(NOW + 3_600_000);
        expect(spawnSync('git', ['ls-tree', '-r', '--name-only', 'HEAD'], { cwd: dir, encoding: 'utf8' }).stdout).not.toContain(relPath);
        // Step 4: user adds another line to the untracked file; another public channel syncs and commits
        writeFileSync(filePath, readFileSync(filePath, 'utf8') + '\nLATER PRIVATE NOTE NEVER FOR GIT\n');
        fake.channels[1]!.messages.push({ ts: slackTs(at(1, 11)), user: 'UALICE0001', text: 'Other channel update.' });
        const rAfter = await sync(NOW + 5_400_000);
        expect(rAfter.failedFiles ?? 0).toBe(0);
        const headTree = spawnSync('git', ['ls-tree', '-r', '--name-only', 'HEAD'], { cwd: dir, encoding: 'utf8' }).stdout;
        expect(headTree).not.toContain(relPath);
        const gitLog = spawnSync('git', ['log', '-p', '--', relPath], { cwd: dir, encoding: 'utf8' }).stdout;
        expect(gitLog).not.toContain('LATER PRIVATE NOTE NEVER FOR GIT');
        expect(gitLog).not.toContain('USER SECRET UNCOMMITTED NOTE');
        expect(readFileSync(filePath, 'utf8')).toContain('LATER PRIVATE NOTE NEVER FOR GIT');
      });

      test('RT-3b: old day outside lookback whose untrack commit failed once still leaves HEAD on the next sync once Git works again', async () => {
        const dir = join(home, `git-rt3b-old-${++seq}`);
        initRepo(dir);
        const fake: FakeSlack = {
          teamId: 'TACME00001',
          users: { UALICE0001: { name: 'Alice Example' } },
          calls: [],
          channels: [{
            id: CH,
            name: 'old-priv-turn',
            isPrivate: false,
            messages: [
              { ts: slackTs(at(12, 9)), user: 'UALICE0001', text: 'Old day message.' },
              { ts: slackTs(at(1, 9)), user: 'UALICE0001', text: 'Recent day message.' },
            ],
          }],
        };
        const config = { kind: 'slack', s_channels: CH, s_record: 'git', s_dir: dir, federated: false };
        const id = await makeSource(config, dir);
        const sync = (nowMs: number) => runSlackSync(
          engine,
          id,
          parseSlackSourceConfig(config, ''),
          { ...options },
          { now: () => nowMs, api: slackApi({ token: slackTestToken(), userAgent: 'gbrain-test', minDelayMs: 0, sleep: async () => {}, now: () => nowMs, fetchImpl: slackFetch(fake) }) },
        );
        await sync(NOW);
        const rel12 = slackPagePath(CH, dayOf(12));
        const file12 = join(dir, rel12);
        writeFileSync(file12, readFileSync(file12, 'utf8') + '\nOLD DAY LOCAL EDIT\n');
        const hook = join(dir, '.git', 'hooks', 'pre-commit');
        writeFileSync(hook, '#!/bin/sh\nexit 1\n');
        chmodSync(hook, 0o755);

        fake.channels[0]!.isPrivate = true;
        const rFail = await sync(NOW + DAY);
        expect(rFail.status).toBe('partial');
        expect(spawnSync('git', ['ls-tree', '-r', '--name-only', 'HEAD'], { cwd: dir, encoding: 'utf8' }).stdout).toContain(rel12);

        rmSync(hook);
        const rRecovered = await sync(NOW + 2 * DAY);
        expect(rRecovered.failedFiles ?? 0).toBe(0);
        expect(spawnSync('git', ['ls-tree', '-r', '--name-only', 'HEAD'], { cwd: dir, encoding: 'utf8' }).stdout).not.toContain(rel12);
        expect(readFileSync(file12, 'utf8')).toContain('OLD DAY LOCAL EDIT');
      });

      test('RT-4 residual: failed untrack drops prior pending-commit ledger entry immediately so another channel committing first never commits the private file or note', async () => {
        const dir = join(home, `git-rt4-fail-${++seq}`);
        initRepo(dir);
        const CH_FIRST = 'CAAA000001';
        const CH_PRIV = 'CZZZ000002';
        const fake: FakeSlack = {
          teamId: 'TACME00001',
          users: { UALICE0001: { name: 'Alice Example' } },
          calls: [],
          channels: [
            { id: CH_FIRST, name: 'aaa-pub', isPrivate: false, messages: [{ ts: slackTs(at(1, 9)), user: 'UALICE0001', text: 'A initial.' }] },
            { id: CH_PRIV, name: 'zzz-priv-soon', isPrivate: false, messages: [{ ts: slackTs(at(1, 9)), user: 'UALICE0001', text: 'Z initial.' }] },
          ],
        };
        const config = { kind: 'slack', s_channels: `${CH_FIRST},${CH_PRIV}`, s_record: 'git', s_dir: dir, federated: false };
        const id = await makeSource(config, dir);
        const sync = (nowMs: number) => runSlackSync(
          engine,
          id,
          parseSlackSourceConfig(config, ''),
          { ...options },
          { now: () => nowMs, api: slackApi({ token: slackTestToken(), userAgent: 'gbrain-test', minDelayMs: 0, sleep: async () => {}, now: () => nowMs, fetchImpl: slackFetch(fake) }) },
        );
        await sync(NOW);
        const relPriv = slackPagePath(CH_PRIV, dayOf(1));
        const filePriv = join(dir, relPriv);

        // Step 1: outage starts (failing hook) and public commit on CH_PRIV fails -> enters pending ledger
        const hook = join(dir, '.git', 'hooks', 'pre-commit');
        writeFileSync(hook, '#!/bin/sh\nexit 1\n');
        chmodSync(hook, 0o755);
        fake.channels[1]!.messages.push({ ts: slackTs(at(1, 10)), user: 'UALICE0001', text: 'Z second public.' });
        expect((await sync(NOW + 1_800_000)).status).toBe('partial');

        // Step 2: user adds uncommitted note to CH_PRIV's file
        writeFileSync(filePriv, readFileSync(filePriv, 'utf8') + '\nUNCOMMITTED NOTE DURING OUTAGE\n');

        // Step 3: CH_PRIV becomes private while hook STILL fails -> untrack fails too
        fake.channels[1]!.isPrivate = true;
        expect((await sync(NOW + 3_600_000)).status).toBe('partial');

        // Step 4: hook recovers; CH_FIRST (earlier in channel order) gets a new message and commits FIRST
        rmSync(hook);
        fake.channels[0]!.messages.push({ ts: slackTs(at(1, 11)), user: 'UALICE0001', text: 'A new message.' });
        const r4 = await sync(NOW + 5_400_000);
        expect(r4.failedFiles ?? 0).toBe(0);
        const headTree = spawnSync('git', ['ls-tree', '-r', '--name-only', 'HEAD'], { cwd: dir, encoding: 'utf8' }).stdout;
        expect(headTree).not.toContain(relPriv);
        const gitLog = spawnSync('git', ['log', '-p', '--', relPriv], { cwd: dir, encoding: 'utf8' }).stdout;
        expect(gitLog).not.toContain('UNCOMMITTED NOTE DURING OUTAGE');
        expect(readFileSync(filePriv, 'utf8')).toContain('UNCOMMITTED NOTE DURING OUTAGE');
      });

      test('RT-4 lock/merge: untrack drops pending-commit entry even when merge-in-progress or busy commit lock blocks untrack before acquiring lock', async () => {
        const dir = join(home, `git-rt4-merge-${++seq}`);
        initRepo(dir);
        const CH_FIRST = 'CAAA000003';
        const CH_PRIV = 'CZZZ000004';
        const fake: FakeSlack = {
          teamId: 'TACME00001',
          users: { UALICE0001: { name: 'Alice Example' } },
          calls: [],
          channels: [
            { id: CH_FIRST, name: 'aaa-pub2', isPrivate: false, messages: [{ ts: slackTs(at(1, 9)), user: 'UALICE0001', text: 'A initial.' }] },
            { id: CH_PRIV, name: 'zzz-priv2', isPrivate: false, messages: [{ ts: slackTs(at(1, 9)), user: 'UALICE0001', text: 'Z initial.' }] },
          ],
        };
        const config = { kind: 'slack', s_channels: `${CH_FIRST},${CH_PRIV}`, s_record: 'git', s_dir: dir, federated: false };
        const id = await makeSource(config, dir);
        const sync = (nowMs: number) => runSlackSync(
          engine,
          id,
          parseSlackSourceConfig(config, ''),
          { ...options },
          { now: () => nowMs, api: slackApi({ token: slackTestToken(), userAgent: 'gbrain-test', minDelayMs: 0, sleep: async () => {}, now: () => nowMs, fetchImpl: slackFetch(fake) }) },
        );
        await sync(NOW);
        const relPriv = slackPagePath(CH_PRIV, dayOf(1));
        const filePriv = join(dir, relPriv);

        // Public commit fails once -> enters pending ledger
        const hook = join(dir, '.git', 'hooks', 'pre-commit');
        writeFileSync(hook, '#!/bin/sh\nexit 1\n');
        chmodSync(hook, 0o755);
        fake.channels[1]!.messages.push({ ts: slackTs(at(1, 10)), user: 'UALICE0001', text: 'Z second.' });
        expect((await sync(NOW + 1_800_000)).status).toBe('partial');
        rmSync(hook);

        // User adds uncommitted note; merge is in progress when channel turns private
        writeFileSync(filePriv, readFileSync(filePriv, 'utf8') + '\nSECRET NOTE DURING MERGE\n');
        const mergeHead = join(dir, '.git', 'MERGE_HEAD');
        writeFileSync(mergeHead, spawnSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).stdout);
        fake.channels[1]!.isPrivate = true;
        expect((await sync(NOW + 3_600_000)).status).toBe('partial');

        // Merge ends; CH_FIRST commits first -> must never sweep CH_PRIV's file or note into Git
        rmSync(mergeHead);
        fake.channels[0]!.messages.push({ ts: slackTs(at(1, 11)), user: 'UALICE0001', text: 'A next.' });
        const r4 = await sync(NOW + 5_400_000);
        expect(r4.failedFiles ?? 0).toBe(0);
        const headTree = spawnSync('git', ['ls-tree', '-r', '--name-only', 'HEAD'], { cwd: dir, encoding: 'utf8' }).stdout;
        expect(headTree).not.toContain(relPriv);
        const gitLog = spawnSync('git', ['log', '-p', '--', relPriv], { cwd: dir, encoding: 'utf8' }).stdout;
        expect(gitLog).not.toContain('SECRET NOTE DURING MERGE');
        expect(readFileSync(filePriv, 'utf8')).toContain('SECRET NOTE DURING MERGE');

        // Busy-lock direct unit proof: pending entry is dropped even when acquireCommitLock times out
        notePending(dir, [relPriv]);
        expect(readPendingWriteThrough(dir).map(e => e.path)).toContain(relPriv);
        const locker = spawn('flock', ['-x', join(dir, '.git', 'brain-commit.lock'), 'sleep', '30'], { stdio: 'ignore', detached: true });
        await new Promise(r => setTimeout(r, 250));
        try {
          expect(() => commitPathsLocked(dir, [relPriv], 'untrack busy test', { lockWaitMs: 100, untrack: true })).toThrow();
        } finally {
          try { process.kill(-locker.pid!, 'SIGKILL'); } catch { /* exited */ }
        }
        expect(readPendingWriteThrough(dir).map(e => e.path)).not.toContain(relPriv);
      });

      test('B5/RT-5: pending-ledger drop tombstones and failed connector commits never queue the private file for an older gbrain parser', async () => {
        const parseOldPending = (repoDir: string): string[] => {
          const out = new Map<string, string>();
          for (const name of ['brain-writethrough-pending.log', 'brain-writethrough-pending.log.settle']) {
            const p = join(repoDir, '.git', name);
            if (!existsSync(p)) continue;
            for (const line of readFileSync(p, 'utf8').split('\n')) {
              const tab = line.indexOf('\t');
              if (tab === -1) continue;
              let val: unknown;
              try { val = JSON.parse(line.slice(tab + 1)); } catch { continue; }
              const since = line.slice(0, tab);
              if (typeof val === 'string' && val && (!out.has(val) || since < out.get(val)!)) out.set(val, since);
            }
          }
          return [...out.keys()];
        };

        for (const priorFailedPublicCommit of [false, true]) {
          const dir = join(home, `git-rt5-${priorFailedPublicCommit ? 'prior' : 'clean'}-${++seq}`);
          initRepo(dir);
          const fake: FakeSlack = {
            teamId: 'TACME00001',
            users: { UALICE0001: { name: 'Alice Example' } },
            calls: [],
            channels: [{ id: CH, name: 'rt5-chan', isPrivate: false, messages: [{ ts: slackTs(at(1, 9)), user: 'UALICE0001', text: 'Initial.' }] }],
          };
          const config = { kind: 'slack', s_channels: CH, s_record: 'git', s_dir: dir, federated: false };
          const id = await makeSource(config, dir);
          const sync = (nowMs: number) => runSlackSync(
            engine,
            id,
            parseSlackSourceConfig(config, ''),
            { ...options },
            { now: () => nowMs, api: slackApi({ token: slackTestToken(), userAgent: 'gbrain-test', minDelayMs: 0, sleep: async () => {}, now: () => nowMs, fetchImpl: slackFetch(fake) }) },
          );
          await sync(NOW);
          const relPath = slackPagePath(CH, dayOf(1));
          const filePath = join(dir, relPath);
          if (priorFailedPublicCommit) {
            const hook = join(dir, '.git', 'hooks', 'pre-commit');
            writeFileSync(hook, '#!/bin/sh\nexit 1\n');
            chmodSync(hook, 0o755);
            fake.channels[0]!.messages.push({ ts: slackTs(at(1, 10)), user: 'UALICE0001', text: 'Second.' });
            expect((await sync(NOW + 1_800_000)).status).toBe('partial');
            rmSync(hook);
          }
          writeFileSync(filePath, readFileSync(filePath, 'utf8') + '\nLOCAL NOTE NEVER FOR OLD PARSER\n');
          const mergeHead = join(dir, '.git', 'MERGE_HEAD');
          writeFileSync(mergeHead, spawnSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).stdout);
          fake.channels[0]!.isPrivate = true;
          expect((await sync(NOW + 3_600_000)).status).toBe('partial');
          rmSync(mergeHead);

          // Older gbrain parser must NOT queue relPath from the pending log.
          expect(parseOldPending(dir)).not.toContain(relPath);
          // Every drop line in the pending log must parse to a non-string JSON value.
          const logPath = join(dir, '.git', 'brain-writethrough-pending.log');
          if (existsSync(logPath)) {
            for (const line of readFileSync(logPath, 'utf8').split('\n').filter(Boolean)) {
              const tab = line.indexOf('\t');
              if (tab !== -1 && line.slice(0, tab) === 'drop') {
                expect(typeof JSON.parse(line.slice(tab + 1))).not.toBe('string');
              }
            }
          }
          // New parser also sees no pending entry.
          expect(readPendingWriteThrough(dir).map(e => e.path)).not.toContain(relPath);
        }
      });
    });
  });
}

for (const backend of testBackends()) registerSuite(backend);
