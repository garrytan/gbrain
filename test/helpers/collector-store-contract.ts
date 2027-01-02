/** What every `CollectorStore` promises (`src/core/connectors/saving.ts`), run against each engine. */
import { describe, expect, test } from 'bun:test';
import { ConnectorAuthError, ConnectorRateLimitedError } from '../../src/core/connectors/client.ts';
import { CollectorAccountTakenError, type CollectorEnd, type CollectorPage, type CollectorSource, type CollectorStore } from '../../src/core/connectors/saving.ts';

export interface StoreUnderTest {
  /** `another: true`: a second process on the same brain. */
  store(opts?: { another?: boolean }): Promise<CollectorStore>;
  /** Slug to text, of the live pages of a source. */
  pages(source: CollectorSource): Promise<Record<string, string>>;
  removeForGood(source: CollectorSource, item: string, slug: string): Promise<void>;
  removeSource(source: CollectorSource): Promise<void>;
  loseLock(source: CollectorSource): Promise<void>;
  /** Somebody changes the text of a page. Without it, this store knows no page that somebody wrote on. */
  edit?(source: CollectorSource, slug: string, change: (text: string) => string): Promise<void>;
  /** False: this engine can't add text to a page yet, and says so. */
  addsText?: boolean;
}

let accounts = 0;
export const pageOf = (item: string, text: string, more: Partial<CollectorPage> = {}): CollectorPage =>
  ({ item, path: `posts/${item}.md`, markdown: `---\ntype: note\ntitle: Post ${item}\n---\n\n${text}\n`, private: true, ...more });

export function collectorStoreContract(name: string, make: () => StoreUnderTest): void {
  describe(`collector store: ${name}`, () => {
    const open = async (t: StoreUnderTest) => {
      const store = await t.store();
      const source = await store.openSource({ account: { service: 'x', id: `account-${++accounts}` }, ownerOnly: true });
      return { store, source };
    };

    test('one account has one source, which only the owner reads', async () => {
      const t = make();
      const { store, source } = await open(t);
      expect(source.ownerOnly).toBe(true);
      expect(await (await t.store({ another: true })).openSource({ account: source.account, ownerOnly: true })).toEqual(source);
      const other = await store.openSource({ account: { service: 'x', id: `account-${++accounts}` }, ownerOnly: true });
      expect(other.id).not.toBe(source.id);
      const error = await store.openSource({ account: source.account, ownerOnly: true, sourceId: 'a-second-one' }).catch(e => e);
      expect(error).toBeInstanceOf(CollectorAccountTakenError);
      expect((await store.sources('x')).map(s => s.id)).toEqual(expect.arrayContaining([source.id, other.id]));
    });

    test('pages are saved once, changed in place, and deleted only when told to', async () => {
      const t = make();
      const { store, source } = await open(t);
      const first = await store.withAccount(source, async run => {
        expect(run.position()).toBeNull();
        expect((await run.savePage(pageOf('1', 'One.'))).status).toBe('saved');
        expect((await run.savePage(pageOf('2', 'Two.'))).status).toBe('saved');
        await run.keep({ seen: 2 });
      });
      expect(first).toMatchObject({ saved: 2, unchanged: 0, deleted: 0, refused: 0, more: false, stopped: null });
      const second = await store.withAccount(source, async run => {
        expect(run.position<{ seen: number }>()).toEqual({ seen: 2 });
        expect((await run.savePage(pageOf('1', 'One.'))).status).toBe('unchanged');
        expect(await run.savePage(pageOf('2', 'Two, edited.', { path: 'elsewhere/two.md' }))).toMatchObject({ status: 'saved', slug: 'posts/2' });
        const items = [];
        for await (const item of run.items()) items.push(item.item);
        expect(items.sort()).toEqual(['1', '2']);
        expect((await run.deletePage('1', 'service_deleted')).status).toBe('deleted');
        expect((await run.deletePage('1', 'service_deleted')).status).toBe('absent');
      });
      expect(second).toMatchObject({ saved: 1, unchanged: 1, deleted: 1 });
      const pages = await t.pages(source);
      expect(Object.keys(pages)).toEqual(['posts/2']);
      expect(pages['posts/2']).toContain('Two, edited.');
    });

    test('a run that breaks off goes on from the position kept last, and its pages are not doubled', async () => {
      const t = make();
      const { store, source } = await open(t);
      await expect(store.withAccount(source, async run => {
        await run.savePage(pageOf('1', 'One.'));
        await run.keep({ seen: 1 });
        await run.savePage(pageOf('2', 'Two.'));
        throw new Error('the computer went off');
      })).rejects.toThrow('the computer went off');
      expect((await store.status(source)).lastRun?.stopped).toMatchObject({ reason: 'failing', message: 'the computer went off' });
      const again = await t.store({ another: true });
      await again.withAccount(source, async run => {
        expect(run.position<{ seen: number }>()).toEqual({ seen: 1 });
        expect((await run.savePage(pageOf('2', 'Two.'))).status).toBe('unchanged');
        await run.keep({ seen: 2 });
      });
      expect(Object.keys(await t.pages(source)).sort()).toEqual(['posts/1', 'posts/2']);
    });

    test('a stored page can be read and added to', async () => {
      const t = make();
      const { store, source } = await open(t);
      const long = Array.from({ length: 3_000 }, (_, n) => `Line ${n} of a long day.`).join('\n\n');
      await store.withAccount(source, async run => {
        expect(await run.page('1')).toBeNull();
        await run.savePage(pageOf('1', long, { part: 'chat-a' }));
      });
      const result = await store.withAccount(source, async run => {
        const before = (await run.page('1'))!;
        expect(before).toContain(long);
        expect((await run.savePage(pageOf('1', '', { markdown: before, part: 'chat-a' }))).status).toBe('unchanged');
        expect((await run.savePage(pageOf('1', '', { markdown: `${before.trimEnd()}\n\nThe evening.\n`, part: 'chat-a' }))).status).toBe('saved');
        expect(await run.page('1')).toContain('The evening.');
        await run.deletePage('1', 'service_deleted');
        expect(await run.page('1')).toBeNull();
      });
      expect(result).toMatchObject({ saved: 1, unchanged: 1, deleted: 1, refused: 0 });
    });

    test('a page that somebody wrote on stays for that when its item is deleted, and can be read as it stands', async () => {
      const t = make();
      if (!t.edit) return;
      const { store, source } = await open(t);
      await store.withAccount(source, async run => { for (const item of ['1', '2']) await run.savePage(pageOf(item, `Secret ${item}.\n\nPlan ${item}.`, { part: 'chat-a' })); });
      await t.edit(source, 'posts/1', text => `${text.replace('Plan 1.', '').trimEnd()}\n\nAsk Bob.`);
      const result = await store.withAccount(source, async run => {
        expect(await run.page('1')).toContain('Plan 1.');
        expect(await run.page('1')).not.toContain('Ask Bob.');
        expect(await run.page('1', true)).not.toContain('Plan 1.');
        expect(await run.page('1', true)).toContain('Ask Bob.');
        expect((await run.deletePage('1', 'service_deleted')).status).toBe('kept');
        expect((await run.deletePage('1', 'service_deleted')).status).toBe('kept');
        expect((await run.deletePage('2', 'service_deleted')).status).toBe('deleted');
        const items = [];
        for await (const item of run.items('chat-a')) items.push(item.item);
        expect(items).toEqual(['1']);
      });
      expect(result).toMatchObject({ saved: 1, unchanged: 1, deleted: 1, refused: 0 });
      const left = await t.pages(source);
      expect(Object.keys(left)).toEqual(['posts/1']);
      expect(left['posts/1']).not.toMatch(/Secret|Plan/);
      await store.withAccount(source, async run => { expect((await run.savePage(pageOf('1', 'Back again.', { part: 'chat-a' }))).status).toBe('saved'); });
      const back = (await t.pages(source))['posts/1']!;
      for (const text of ['Back again.', 'Ask Bob.']) expect(back.split(text)).toHaveLength(2);
    });

    test('each part has its own position', async () => {
      const t = make();
      const { store, source } = await open(t);
      await store.withAccount(source, async run => {
        await run.keep('a1', 'chat-a');
        await run.keep('b1', 'chat-b');
        await run.keep('all');
        await run.savePage(pageOf('a/1', 'A.', { part: 'chat-a' }));
        await run.savePage(pageOf('b/1', 'B.', { part: 'chat-b' }));
      });
      await store.withAccount(source, async run => {
        expect([run.position('chat-a'), run.position('chat-b'), run.position(), run.position('chat-c')]).toEqual(['a1', 'b1', 'all', null] as never);
        await run.keep(null, 'chat-a');
        expect(run.position('chat-a')).toBeNull();
        const items = [];
        for await (const item of run.items('chat-b')) items.push(item);
        expect(items).toEqual([{ item: 'b/1', slug: 'posts/b/1', part: 'chat-b' }]);
      });
    });

    test('other settings keep the pages and the position', async () => {
      const t = make();
      const { store, source } = await open(t);
      expect(source.settings).toEqual({});
      await store.withAccount(source, async run => { await run.savePage(pageOf('1', 'One.')); await run.keep(1); });
      expect((await store.configure(source, { timezone: 'UTC', leaveOut: ['a', 'b'] })).settings).toEqual({ timezone: 'UTC', leaveOut: ['a', 'b'] });
      const again = await (await t.store({ another: true })).openSource({ account: source.account, ownerOnly: true });
      expect(again.settings).toEqual({ timezone: 'UTC', leaveOut: ['a', 'b'] });
      await store.withAccount(again, async run => {
        expect(run.source.settings.timezone).toBe('UTC');
        expect(run.position<number>()).toBe(1);
      });
      expect(Object.keys(await t.pages(again))).toEqual(['posts/1']);
    });

    test('a refused item is set aside, the run goes on, and saving it later takes it off', async () => {
      const t = make();
      const { store, source } = await open(t);
      const result = await store.withAccount(source, async run => {
        expect(await run.savePage(pageOf('bad', 'Bad.', { path: '../outside.md' }))).toMatchObject({ status: 'refused', code: 'invalid_path' });
        await run.setAside({ item: 'unread' }, new Error('the service answered 500'));
        expect((await run.savePage(pageOf('good', 'Good.'))).status).toBe('saved');
        await run.keep({ seen: 2 });
        expect(run.aside()).toEqual([]);
      });
      expect(result).toMatchObject({ saved: 1, refused: 1, aside: 2, stopped: null });
      const later = await store.withAccount(source, async run => {
        expect((await run.savePage(pageOf('bad', 'Bad.'))).status).toBe('saved');
      });
      expect(later).toMatchObject({ saved: 1, aside: 1 });
      expect(Object.keys(await t.pages(source)).sort()).toEqual(['posts/bad', 'posts/good']);
    });

    test('only one run reads an account, in any process', async () => {
      const t = make();
      const { store, source } = await open(t);
      const another = await t.store({ another: true });
      let called = false;
      await store.withAccount(source, async () => {
        const second = await another.withAccount(source, async () => { called = true; });
        expect(second.stopped?.reason).toBe('busy');
      });
      expect(called).toBe(false);
      expect((await another.withAccount(source, async () => { called = true; })).stopped).toBeNull();
      expect(called).toBe(true);
    });

    test('a run whose lock is lost writes nothing more', async () => {
      const t = make();
      const { store, source } = await open(t);
      const result = await store.withAccount(source, async run => {
        await run.savePage(pageOf('1', 'One.'));
        await t.loseLock(source);
        await run.savePage(pageOf('2', 'Two.'));
        await run.keep({ seen: 2 });
      });
      expect(result.stopped?.reason).toBe('lock_lost');
      expect(Object.keys(await t.pages(source))).toEqual(['posts/1']);
      await store.withAccount(source, async run => { expect(run.position()).toBeNull(); });
    });

    test('a refused key, a limit and a cancelled run say so and keep what they have', async () => {
      const t = make();
      const { store, source } = await open(t);
      await store.withAccount(source, async run => { await run.savePage(pageOf('1', 'One.')); await run.keep(1); });
      const good = (await store.status(source)).lastGoodAt;
      expect(good).not.toBeNull();
      const signedOut = await store.withAccount(source, async () => { throw new ConnectorAuthError('the key was refused'); });
      expect(signedOut.stopped).toEqual({ reason: 'signed_out', message: 'the key was refused' });
      const limited = await store.withAccount(source, async () => { throw new ConnectorRateLimitedError('too many requests', 1_900_000_000_000); });
      expect(limited.stopped).toMatchObject({ reason: 'rate_limited', retryAt: 1_900_000_000_000 });
      const controller = new AbortController();
      const cancelled = await store.withAccount(source, async run => { controller.abort(); await run.keep(2); await run.savePage(pageOf('2', 'Two.')); }, { signal: controller.signal });
      expect(cancelled.stopped?.reason).toBe('cancelled');
      expect(await store.status(source)).toMatchObject({ lastGoodAt: good, lastRun: { stopped: { reason: 'cancelled' } } });
      expect(Object.keys(await t.pages(source))).toEqual(['posts/1']);
      await store.withAccount(source, async run => { expect(run.position<number>()).toBe(2); });
    });

    test('a run that only left older history is a good one, and the status says whether history is still read', async () => {
      const t = make();
      const { store, source } = await open(t);
      const run = (end: CollectorEnd) => store.withAccount(source, async () => end);
      const limited = { reason: 'rate_limited' as const, message: 'too many requests' };
      expect((await store.status(source)).olderItems).toBeNull();
      await run({ stopped: limited });
      expect(await store.status(source)).toMatchObject({ lastGoodAt: null, olderItems: null });
      await run({ stopped: limited, more: true });
      expect(await store.status(source)).toMatchObject({ lastGoodAt: null, olderItems: 'loading' });
      const upToDate = await run({ stopped: limited, more: true, upToDate: true });
      expect(upToDate.stopped?.reason).toBe('rate_limited');
      expect(await store.status(source)).toMatchObject({ lastGoodAt: upToDate.finishedAt, olderItems: 'loading', lastRun: { stopped: { reason: 'rate_limited' } } });
      for (const end of [{ stopped: { reason: 'failing' as const, message: 'broken' }, more: true, upToDate: true }, { stopped: limited }]) {
        await run(end);
        expect(await store.status(source)).toMatchObject({ lastGoodAt: upToDate.finishedAt, olderItems: 'loading' });
      }
      await run({});
      expect((await store.status(source)).olderItems).toBe('done');
      await run({ stopped: limited, more: true });
      expect((await store.status(source)).olderItems).toBe('done');
    });

    test('text is added once for each request ID', async () => {
      const t = make();
      const { store, source } = await open(t);
      const id = (n: number) => `00000000-0000-4000-8000-${String(accounts).padStart(6, '0')}${String(n).padStart(6, '0')}`;
      const add = (text: string, n: number) => ({ item: 'chat/2026-06-14', path: 'chat/2026-06-14.md', private: true, head: '---\ntype: note\ntitle: A chat\n---\n\n', text, requestId: id(n) });
      if (t.addsText === false) {
        await expect(store.withAccount(source, async run => { await run.addText(add('first line\n', 1)); })).rejects.toThrow('not there yet');
        return;
      }
      await store.withAccount(source, async run => {
        expect(await run.outcome(id(1))).toBe('none');
        expect((await run.addText(add('first line\n', 1))).status).toBe('saved');
        expect((await run.addText(add('second line\n', 2))).status).toBe('saved');
        expect((await run.addText(add('second line\n', 2))).status).toBe('unchanged');
        expect(await run.outcome(id(2))).toBe('committed');
      });
      const text = (await t.pages(source))['chat/2026-06-14']!;
      expect(text.split('first line')).toHaveLength(2);
      expect(text.split('second line')).toHaveLength(2);
      await store.withAccount(source, async run => { await run.deletePage('chat/2026-06-14', 'read_empty'); });
      await store.withAccount(source, async run => {
        expect(await run.addText(add('third line\n', 3))).toEqual({ status: 'deleted', slug: 'chat/2026-06-14' });
        expect((await run.addText(add('second line\n', 2))).status).toBe('unchanged');
        expect((await run.addText({ ...add('third line\n', 3), item: 'chat/2026-06-14/2', path: 'chat/2026-06-14-2.md' })).status).toBe('saved');
      });
      expect(Object.keys(await t.pages(source))).toEqual(['chat/2026-06-14-2']);
    });

    test('a page the owner removed for good stays away, and a removed source leaves no position', async () => {
      const t = make();
      const { store, source } = await open(t);
      await store.withAccount(source, async run => { await run.savePage(pageOf('1', 'One.')); await run.keep(1); });
      await t.removeForGood(source, '1', 'posts/1');
      await store.withAccount(source, async run => { expect(await run.savePage(pageOf('1', 'One, edited.'))).toEqual({ status: 'removed_by_owner' }); });
      expect(await t.pages(source)).toEqual({});
      await t.removeSource(source);
      const fresh = await store.openSource({ account: source.account, ownerOnly: true });
      await store.withAccount(fresh, async run => { expect(run.position()).toBeNull(); });
    });
  });
}
