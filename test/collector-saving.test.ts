import { describe, expect, test } from 'bun:test';
import { MemoryCollectorStore } from '../src/core/connectors/saving-memory.ts';
import { asideUntil, type CollectorRun } from '../src/core/connectors/saving.ts';
import { slackApi } from '../src/core/slack/client.ts';
import { readSlackAsPerson, type SlackShelf } from '../src/core/slack/person.ts';
import { SLACK_CHAT_KINDS } from '../src/core/slack/types.ts';
import { slackFetch, slackTs } from './helpers/slack-fixture.ts';
import { collectorStoreContract, pageOf } from './helpers/collector-store-contract.ts';

collectorStoreContract('memory', () => {
  const store = new MemoryCollectorStore();
  return {
    store: async () => store,
    pages: async source => Object.fromEntries(store.pages(source).map(p => [p.slug, p.markdown])),
    removeForGood: async (source, item) => store.removeForGood(source, item),
    removeSource: async source => store.removeSource(source),
    loseLock: async source => store.loseLock(source),
  };
});

const account = { service: 'x', id: '1' };

describe('the store in memory', () => {
  test('a position waits for the pages accepted before it', async () => {
    const store = new MemoryCollectorStore();
    const source = await store.openSource({ account, ownerOnly: true });
    store.holdSaves();
    await store.withAccount(source, async run => {
      expect((await run.savePage(pageOf('1', 'One.'))).status).toBe('pending');
      await run.keep(1);
      expect(run.position<number>()).toBe(1);
    });
    await store.withAccount(source, async run => { expect(run.position()).toBeNull(); });
    expect(store.pages(source)).toEqual([]);
    store.settle();
    expect(store.pages(source)).toHaveLength(1);
    await store.withAccount(source, async run => { expect(run.position<number>()).toBe(1); });
  });

  test('an older copy brings back its own position, so what came after is read again', async () => {
    const store = new MemoryCollectorStore();
    const source = await store.openSource({ account, ownerOnly: true });
    await store.withAccount(source, async run => { await run.savePage(pageOf('1', 'One.')); await run.keep(1); });
    const older = store.backup();
    await store.withAccount(source, async run => { await run.savePage(pageOf('2', 'Two.')); await run.keep(2); });
    store.restore(older);
    await store.withAccount(source, async run => { expect(run.position<number>()).toBe(1); });
  });

  test('an item set aside comes back when its time is there', async () => {
    let now = 1_000;
    const store = new MemoryCollectorStore(() => now);
    const source = await store.openSource({ account, ownerOnly: true });
    store.refuse('1', { code: 'too_large', message: 'The page is too large.' });
    await store.withAccount(source, async run => { await run.savePage(pageOf('1', 'One.')); });
    now = asideUntil(1, 1_000);
    store.refuse('1', null);
    const result = await store.withAccount(source, async run => {
      expect(run.aside()).toMatchObject([{ item: '1', code: 'too_large', failures: 1, since: 1_000 }]);
      for (const { item } of run.aside()) await run.savePage(pageOf(item, 'One.'));
    });
    expect(result.aside).toBe(0);
  });
});

test('Slack read as the person saves through it', async () => {
  const now = Date.parse('2026-06-15T12:00:00Z');
  const store = new MemoryCollectorStore(() => now);
  const source = await store.openSource({ account: { service: 'slack', id: 'TACME00001/UOWNER0001' }, ownerOnly: true });
  const shelf = (run: CollectorRun): SlackShelf => ({
    assertOwnerOnly: async () => { if (!run.source.ownerOnly) throw new Error('others can read this source'); },
    position: async () => run.position(),
    savePosition: position => run.keep(position),
    savePage: async page => {
      const saved = await run.savePage({ item: `${page.chat}/${page.day}`, path: page.path, markdown: page.markdown, private: true });
      if (saved.status === 'refused') throw Object.assign(new Error(saved.message), { code: saved.code });
      return saved.status === 'saved' || saved.status === 'pending';
    },
    page: path => run.page(path.replace(/^slack\/|\.md$/g, '')),
    removePage: async path => { await run.deletePage(path.replace(/^slack\/|\.md$/g, ''), 'read_empty'); },
  });
  const messages = [{ ts: slackTs(now - 86_400_000), user: 'UALICE0001', text: 'Lunch on Friday?' }];
  const fake = { teamId: 'TACME00001', person: 'UOWNER0001', calls: [], users: { UOWNER0001: { name: 'Olive Example' }, UALICE0001: { name: 'Alice Example' } },
    channels: [{ id: 'DALICE0001', name: '', with: 'UALICE0001', messages }] };
  const read = () => store.withAccount(source, async run => {
    const api = slackApi({ token: ['xoxp', 'synthetic'].join('-'), userAgent: 'gbrain-test', fetchImpl: slackFetch(fake), sleep: async () => {}, minDelayMs: 0, messagesPerRequest: 999, now: () => now });
    const result = await readSlackAsPerson(api, shelf(run), { timezone: 'UTC', start: null, kinds: SLACK_CHAT_KINDS, leaveOut: [], skip: [] }, { now: () => now, signal: run.signal });
    return { stopped: result.stopped, more: result.moreHistory };
  });
  expect(await read()).toMatchObject({ saved: 1, stopped: null, more: false });
  expect(store.pages(source)).toMatchObject([{ slug: 'slack/dalice0001/2026-06-14', item: 'DALICE0001/2026-06-14' }]);
  messages.length = 0;
  await read();
  expect(store.pages(source).length).toBeLessThanOrEqual(1);
});
