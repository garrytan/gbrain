/**
 * #10780: iMessage first sync must skip unused last-message previews (include_last_message=false) and list every active
 * chat by message time (active_since + first_active_rowid cursor seek) while degrading cleanly on older helpers.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import type { ConnectorFetch } from '../src/core/connectors/client.ts';
import { IMESSAGE_THREADS_LIMIT, imessageHelper } from '../src/core/apple/helper-client.ts';
import { runIMessageSync } from '../src/core/imessage/imessage-source.ts';
import { parseIMessageSourceConfig } from '../src/core/imessage/source-config.ts';
import { connectTemplateBrain } from './helpers/brain-template.ts';
import { options } from './helpers/connector-fixture.ts';
import { HELPER_TEST_TOKEN, helperFetch, type FakeHelper } from './helpers/imessage-helper-fixture.ts';

const DAY = 86_400_000;
const NOW = Date.parse('2026-06-15T12:00:00Z');
const at = (daysAgo: number, hour: number) => Date.parse(new Date(NOW - daysAgo * DAY).toISOString().slice(0, 10) + `T${String(hour).padStart(2, '0')}:00:00Z`);

let home: string;
let engine: BrainEngine;
let seq = 0;

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), 'gbrain-imessage-active-'));
  engine = await connectTemplateBrain(join(home, 'database'));
  await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
}, 120_000);

afterAll(async () => {
  await engine.disconnect();
  rmSync(home, { recursive: true, force: true });
});

async function imessageSource(extra: Record<string, unknown> = {}) {
  const id = `imessage-active-${++seq}`;
  const config = { kind: 'imessage', federated: false, ...extra };
  await engine.executeRaw('INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,NULL,$2::text::jsonb)', [id, JSON.stringify(config)]);
  return { id, cfg: parseIMessageSourceConfig(config) };
}

const helper = (fake: FakeHelper) => imessageHelper({ sourceId: 'test', port: 47001, token: HELPER_TEST_TOKEN, fetchImpl: helperFetch(fake) });
const run = (id: string, cfg: ReturnType<typeof parseIMessageSourceConfig>, fake: FakeHelper, extra: { now?: number; full?: boolean } = {}) =>
  runIMessageSync(engine, id, cfg, { ...options, ...(extra.full ? { full: true } : {}) }, { helper: helper(fake), now: () => extra.now ?? NOW });

describe('imessage threads wire contract and active_since catalog (#10780)', () => {
  test('helper client requests include_last_message=false and active_since', async () => {
    const urls: string[] = [];
    const fetchImpl = (async (url: string) => {
      urls.push(String(url));
      return new Response(JSON.stringify({ data: [], meta: { count: 0, undecodable: 0, active_since: '2026-06-14T00:00:00.000Z', has_more: false } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as unknown as ConnectorFetch;
    const client = imessageHelper({ sourceId: 'test', port: 47001, token: 'tok', fetchImpl });
    const res = await (client.threads as (activeSince?: string) => Promise<unknown>)('2026-06-14T00:00:00.000Z');
    expect(urls).toHaveLength(1);
    const params = new URL(urls[0]!).searchParams;
    expect(params.get('include_last_message')).toBe('false');
    expect(params.get('active_since')).toBe('2026-06-14T00:00:00.000Z');
    expect(res).toEqual({ threads: [], complete: true });
  });

  test('syncs more than 200 active chats via active_since and seeks detail reads with first_active_rowid', async () => {
    const total = IMESSAGE_THREADS_LIMIT + 5;
    const chats = Array.from({ length: total }, (_, i) => ({
      threadId: `+1555555${String(1000 + i).padStart(4, '0')}`,
      displayName: `Contact ${i}`,
      participants: [`+1555555${String(1000 + i).padStart(4, '0')}`],
      messages: [
        { rowid: 100 + i * 10, at: at(60, 9), text: `Old message ${i}` },
        { rowid: 5000 + i * 10, at: at(0, 8), text: `Recent message ${i}` },
      ],
    }));
    const fake: FakeHelper = { token: HELPER_TEST_TOKEN, chats, calls: [], listQueries: [], detailQueries: [] };
    const { id, cfg } = await imessageSource({ i_history_days: 1 });
    const res = await run(id, cfg, fake);
    expect(res.added).toBe(total);
    expect(fake.listQueries!.length).toBe(2);
    expect(fake.listQueries![0]!.get('include_last_message')).toBe('false');
    expect(fake.listQueries![0]!.get('active_since')).toBe('2026-06-14T00:00:00.000Z');
    expect(typeof fake.listQueries![1]!.get('after_key')).toBe('string');
    // Every detail read passes since_rowid = first_active_rowid - 1 so SQLite seeks past history.
    expect(fake.detailQueries!.length).toBe(total);
    expect(fake.detailQueries!.every(q => Number(q.get('since_rowid')) >= 4999)).toBe(true);
  }, 60_000);

  test('legacy helper without active_since still skips previews and keeps capped-list deletion guard', async () => {
    const total = IMESSAGE_THREADS_LIMIT + 2;
    const chats = Array.from({ length: total }, (_, i) => ({
      threadId: `+1555556${String(1000 + i).padStart(4, '0')}`,
      displayName: `Legacy ${i}`,
      participants: [`+1555556${String(1000 + i).padStart(4, '0')}`],
      messages: [{ rowid: 200 + i, at: at(0, 9) - i * 1000, text: `Hello ${i}` }],
    }));
    const fake: FakeHelper = { token: HELPER_TEST_TOKEN, chats, calls: [], legacy: true, listQueries: [], detailQueries: [] };
    const { id, cfg } = await imessageSource({ i_history_days: 1 });
    const first = await run(id, cfg, fake);
    expect(first.added).toBe(IMESSAGE_THREADS_LIMIT);
    expect(fake.listQueries![0]!.get('include_last_message')).toBe('false');
    // Push the newest chat out of the top 200 by adding a newer chat; on a capped legacy list, unlisted chats are NOT deleted.
    chats.unshift({
      threadId: '+15555569999',
      displayName: 'Newest',
      participants: ['+15555569999'],
      messages: [{ rowid: 9999, at: at(0, 11), text: 'Brand new' }],
    });
    const second = await run(id, cfg, fake, { now: NOW + 60_000 });
    expect(second.deleted).toBe(0);
  }, 60_000);

  test('includes a sole message at exact midnight window.from (strict since_iso > compatibility)', async () => {
    const midnight = Date.parse('2026-06-14T00:00:00.000Z');
    const fake: FakeHelper = {
      token: HELPER_TEST_TOKEN,
      calls: [],
      chats: [{
        threadId: '+15555570001',
        displayName: 'Midnight',
        participants: ['+15555570001'],
        messages: [{ rowid: 77, at: midnight, text: 'Exact boundary message' }],
      }],
    };
    const { id, cfg } = await imessageSource({ i_history_days: 1 });
    const first = await run(id, cfg, fake);
    expect(first.added).toBe(1);
    const second = await run(id, cfg, fake, { now: NOW + 60_000 });
    expect(second.deleted).toBe(0);
  });

  test('legacy helper with lagging previewless last_message_at still reads listed chat and keeps valid day', async () => {
    const fake: FakeHelper = {
      token: HELPER_TEST_TOKEN,
      calls: [],
      legacy: true,
      threadRow: (row) => ({ ...row, last_message_at: '2026-06-01T00:00:00.000Z' }),
      chats: [{
        threadId: '+15555570002',
        displayName: 'Lagging Join Date',
        participants: ['+15555570002'],
        messages: [{ rowid: 88, at: at(0, 9), text: 'Recent message despite old join date' }],
      }],
    };
    const { id, cfg } = await imessageSource({ i_history_days: 1 });
    const first = await run(id, cfg, fake);
    expect(first.added).toBe(1);
    const second = await run(id, cfg, fake, { now: NOW + 60_000 });
    expect(second.deleted).toBe(0);
  });

  test('missing or non-boolean meta.has_more on active_since catalog fails closed as shape drift', async () => {
    for (const meta of [
      { count: 0, undecodable: 0, active_since: '2026-06-14T00:00:00.000Z' },
      { count: 0, undecodable: 0, active_since: '2026-06-14T00:00:00.000Z', has_more: null },
      { count: 0, undecodable: 0, active_since: '2026-06-14T00:00:00.000Z', has_more: 'false' },
    ]) {
      const fetchImpl = (async () => new Response(JSON.stringify({ data: [], meta }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })) as unknown as ConnectorFetch;
      const client = imessageHelper({ sourceId: 'test', port: 47001, token: 'tok', fetchImpl });
      await expect(client.threads('2026-06-14T00:00:00.000Z')).rejects.toMatchObject({ code: 'connector_shape_drift' });
    }
  });

  test('present-but-later or invalid meta.active_since rejects as shape drift instead of legacy fallback', async () => {
    for (const active_since of ['2026-06-15T00:00:00.000Z', 'not-a-date', 12345, null]) {
      const fetchImpl = (async () => new Response(JSON.stringify({ data: [], meta: { count: 0, undecodable: 0, active_since, has_more: false } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })) as unknown as ConnectorFetch;
      const client = imessageHelper({ sourceId: 'test', port: 47001, token: 'tok', fetchImpl });
      await expect(client.threads('2026-06-14T00:00:00.000Z')).rejects.toMatchObject({ code: 'connector_shape_drift' });
    }
  });

  test('opaque next_cursor accepts non-ASCII SQLite ordering (Ä -> à, aÉ -> aé) and rejects repeated cursors', async () => {
    const pages = [
      { data: [{ thread_id: 'Ä', display_name: 'A', participants: [], is_group: false, last_message_at: '2026-06-14T01:00:00.000Z', first_active_rowid: 1 }], meta: { count: 1, undecodable: 0, active_since: '2026-06-14T00:00:00.000Z', has_more: true, next_cursor: 'Ä' } },
      { data: [{ thread_id: 'à', display_name: 'B', participants: [], is_group: false, last_message_at: '2026-06-14T02:00:00.000Z', first_active_rowid: 2 }], meta: { count: 1, undecodable: 0, active_since: '2026-06-14T00:00:00.000Z', has_more: true, next_cursor: 'à' } },
      { data: [{ thread_id: 'aÉ', display_name: 'C', participants: [], is_group: false, last_message_at: '2026-06-14T03:00:00.000Z', first_active_rowid: 3 }], meta: { count: 1, undecodable: 0, active_since: '2026-06-14T00:00:00.000Z', has_more: true, next_cursor: 'aÉ' } },
      { data: [{ thread_id: 'aé', display_name: 'D', participants: [], is_group: false, last_message_at: '2026-06-14T04:00:00.000Z', first_active_rowid: 4 }], meta: { count: 1, undecodable: 0, active_since: '2026-06-14T00:00:00.000Z', has_more: false } },
    ];
    let idx = 0;
    const okClient = imessageHelper({
      sourceId: 'test', port: 47001, token: 'tok',
      fetchImpl: (async () => new Response(JSON.stringify(pages[idx++]), { status: 200, headers: { 'content-type': 'application/json' } })) as unknown as ConnectorFetch,
    });
    const res = await okClient.threads('2026-06-14T00:00:00.000Z');
    expect(res.complete).toBe(true);
    expect(res.threads.map(t => t.threadId)).toEqual(['Ä', 'à', 'aÉ', 'aé']);

    const repeatClient = imessageHelper({
      sourceId: 'test', port: 47001, token: 'tok',
      fetchImpl: (async () => new Response(JSON.stringify(pages[0]), { status: 200, headers: { 'content-type': 'application/json' } })) as unknown as ConnectorFetch,
    });
    await expect(repeatClient.threads('2026-06-14T00:00:00.000Z')).rejects.toMatchObject({ code: 'connector_shape_drift' });
  });
});
