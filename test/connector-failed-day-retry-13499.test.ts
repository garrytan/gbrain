/**
 * Dual-engine regression suite for #13499:
 * A Slack or iMessage day whose first import fails (5xx, timeout, oversize render)
 * is older than --lookback-days once the window closes. Each channel/chat now keeps
 * `retry_days` (only for days that failed, are not held, and have no existing page),
 * retrying them on later runs until imported or held after 3 failures, without ever
 * re-fetching or rewriting an old day that already has a page.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { imessageHelper } from '../src/core/apple/helper-client.ts';
import { connectorDbCursorKey, readConnectorDbCursor, writeConnectorDbCursor } from '../src/core/connectors/db-cursor.ts';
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

    async function makeSource(config: Record<string, unknown>): Promise<string> {
      const id = `failed13499-${++seq}`;
      await engine.executeRaw(
        'INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,NULL,$2::text::jsonb)',
        [id, JSON.stringify(config)],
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
    });
  });
}

for (const backend of testBackends()) registerSuite(backend);
