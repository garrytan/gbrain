/**
 * `unread_conversations` hands the user's agent the saved conversations whose facts nobody has picked out yet, and
 * forgets none: a conversation that grew comes back, one that changed between listing and marking is not marked, and a
 * private page, another source or an ungranted one never shows. GBrain works out no fact itself on this path.
 *
 * Fails when: a mark survives new text, a fact saved on the page brings it back, the archive's day indexes or a
 * scheduled job's chat are listed, mail is listed without being asked for or not counted, or a client that lists only
 * the memory verbs does not see the tool. PGLite always, Postgres when DATABASE_URL is set.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { operations } from '../src/core/operations.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import { TERMINAL_AUDIT_SOURCE } from '../src/core/facts/audit-sources.ts';
import { savingRules } from '../src/core/saving-facts.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { advertisedOps, filterOpsForSurface } from '../src/mcp/surface.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

type Body = Record<string, any>;

for (const backend of testBackends()) {
  describe(`${backend}: unread_conversations`, () => {
    let engine: BrainEngine;
    const run = Date.now().toString(36);
    let n = 0;
    let folder = '';
    const call = async (params: Body = {}, remote = false) => {
      const res = await dispatchToolCall(engine, 'unread_conversations', params, remote ? { remote: true, takesHoldersAllowList: ['world'], sourceId: 'default' } : { remote: false, sourceId: 'default' });
      const body = JSON.parse(res.content[0]!.text!) as Body;
      if (res.isError) return { isError: true, body, slugs: [] as string[] };
      return { isError: false, body, slugs: (body.conversations as Body[]).map(c => c.slug.slice(folder.length + 1)) };
    };
    const put = async (name: string, over: Body = {}, sourceId = 'default') => {
      const page = await engine.putPage(`${folder}/${name}`, { type: 'conversation', title: name, compiled_truth: `alice-example: we moved ${name} to Friday.`, timeline: '', effective_date: new Date('2026-05-01'), ...over } as never, { sourceId });
      await engine.executeRaw(`UPDATE pages SET updated_at = now() - interval '1 day' WHERE id = $1`, [page.id]);
      return page;
    };
    const wipe = () => engine.executeRaw(`DELETE FROM pages WHERE slug LIKE $1`, [`unread-${run}/%`]);

    beforeAll(async () => {
      if (backend === 'postgres') {
        engine = new PostgresEngine();
        await engine.connect({ database_url: requirePostgresTestDatabase() });
      } else {
        engine = new PGLiteEngine();
        await engine.connect({});
      }
      await engine.initSchema();
      await engine.executeRaw(`DELETE FROM pages WHERE type IN ('conversation','meeting','slack','email','imessage','imessage-daily')`);
      await engine.executeRaw(`INSERT INTO sources (id, name) VALUES ('unread-other','unread-other') ON CONFLICT DO NOTHING`);
    }, 60_000);
    beforeEach(async () => { await wipe(); folder = `unread-${run}/${++n}`; });
    afterAll(async () => { await wipe(); await disposePersistenceConsumer(engine); await engine.disconnect(); });

    test('lists newest first, marks by id, and says what is left', async () => {
      await put('old', { effective_date: new Date('2026-04-01') });
      await put('new', { effective_date: new Date('2026-06-01') });
      await put('talk', { type: 'meeting' });
      const first = await call({ limit: 2 }, true);
      expect(first.slugs).toEqual(['new', 'talk']);
      expect(first.body).toMatchObject({ unread: 3, unread_mail: 0, still_active: 0 });
      expect(first.body.conversations[0]).toMatchObject({ source_id: 'default', title: 'new', type: 'conversation', date: '2026-06-01' });
      expect(first.body.conversations[0]).not.toHaveProperty('read_before');
      const next = await call({ read: first.body.conversations.map((c: Body) => c.id) }, true);
      expect(next.slugs).toEqual(['old']);
      expect(next.body).toMatchObject({ marked_read: 2, unread: 1 });
      expect(next.body).not.toHaveProperty('not_marked');
      expect((await call()).slugs).toEqual(['old']);
    });

    test('a conversation that grew comes back; one that grew after it was listed is not marked', async () => {
      await put('chat');
      const [listed] = (await call()).body.conversations;
      await put('chat', { compiled_truth: 'alice-example: we moved chat to Friday.\nbob-example: no, Monday.' });
      const late = await call({ read: [listed.id] });
      expect(late.body).toMatchObject({ marked_read: 0, not_marked: [{ id: listed.id, reason: 'changed' }], unread: 1 });
      expect((await call({ read: [late.body.conversations[0].id] })).slugs).toEqual([]);
      await put('chat', { compiled_truth: 'alice-example: we moved chat to Friday.\nbob-example: no, Monday.\nalice-example: fine.' });
      const again = await call();
      expect(again.slugs).toEqual(['chat']);
      expect(again.body.conversations[0].read_before).toBe(true);
    });

    test('a fact saved on the page, a tag or a new date does not bring it back', async () => {
      const page = await put('chat');
      await call({ read: [(await call()).body.conversations[0].id] });
      await put('chat', { title: 'renamed', compiled_truth: `${page.compiled_truth}\n\n## Facts\n\n<!--- gbrain:facts:begin -->\n| # | claim |\n|---|---|\n| 1 | Moved to Friday |\n<!--- gbrain:facts:end -->\n` });
      const [row] = await engine.executeRaw<{ moved: boolean }>(`SELECT s.covered_revision <> p.knowledge_revision::text AS moved FROM pages p JOIN page_extraction_state s ON s.page_id = p.id WHERE p.id = $1`, [page.id]);
      expect(row!.moved).toBe(true);
      const after = await call();
      expect(after.slugs).toEqual([]);
      expect(after.body.unread).toBe(0);
    });

    test('what gbrain\'s own step finished for this text counts as read, until the text changes or someone reopens it', async () => {
      const page = await put('chat');
      const [{ hash }] = await engine.executeRaw<{ hash: string }>('SELECT content_hash AS hash FROM pages WHERE id = $1', [page.id]) as [{ hash: string }];
      await engine.executeRaw(`INSERT INTO facts (source_id, entity_slug, fact, kind, source, source_session, source_markdown_slug, row_num, valid_from)
        VALUES ('default', $1, 'EXTRACTION_COMPLETE', 'fact', $2, $3, $1, 9001, now())`, [`${folder}/chat`, TERMINAL_AUDIT_SOURCE, `${TERMINAL_AUDIT_SOURCE}:x:page-${hash}-2026-05-01`]);
      expect((await call()).slugs).toEqual([]);
      const reopened = await call({ reopen: [`${folder}/chat`] }, true);
      expect(reopened.body.reopened).toEqual([`${folder}/chat`]);
      expect(reopened.slugs).toEqual(['chat']);
      expect((await call({ read: [reopened.body.conversations[0].id] })).slugs).toEqual([]);
      expect((await call({ reopen: [`${folder}/chat`] })).slugs).toEqual(['chat']);
    });

    test('leaves out day indexes, scheduled jobs, pages marked as no conversation and other pages; mail only on request', async () => {
      await put('days', { frontmatter: { transcript_archive_index: { day: '2026-05-01' } } });
      await put('job', { frontmatter: { transcript_archive: { harness: 'openclaw', cron_job: 'nightly' } } });
      await put('evidence', { frontmatter: { conversation_parseable: false } });
      await put('empty', { compiled_truth: ' ' });
      await put('note', { type: 'note' });
      await put('mail', { type: 'email' });
      await put('chat');
      const plain = await call();
      expect(plain.slugs).toEqual(['chat']);
      expect(plain.body).toMatchObject({ unread: 1, unread_mail: 1 });
      expect((await call({ mail: true })).slugs.sort()).toEqual(['chat', 'mail']);
    });

    test('a chat still going on waits, and is counted; an old one imported just now and a meeting do not', async () => {
      const today = { effective_date: new Date() };
      const ids = [await put('live', today), await put('imported'), await put('meeting', { ...today, type: 'meeting' })].map(page => page.id);
      await engine.executeRaw('UPDATE pages SET updated_at = now() WHERE id = ANY($1::int[])', [ids]);
      const list = await call();
      expect(list.slugs).toEqual(['meeting', 'imported']);
      expect(list.body).toMatchObject({ unread: 2, still_active: 1 });
    });

    test('a remote caller sees, marks and reopens only what it may read', async () => {
      const secret = await put('secret', { frontmatter: { visibility: 'private' } });
      await put('elsewhere', {}, 'unread-other');
      await put('chat');
      const local = await call({ source_id: '__all__' });
      expect(local.slugs.sort()).toEqual(['chat', 'elsewhere', 'secret']);
      const remote = await call({}, true);
      expect(remote.slugs).toEqual(['chat']);
      expect(remote.body.unread).toBe(1);
      const hidden = local.body.conversations.find((c: Body) => c.slug.endsWith('/secret')).id as string;
      const tried = await call({ read: [hidden], reopen: [`${folder}/secret`] }, true);
      expect(tried.body).toMatchObject({ marked_read: 0, not_marked: [{ id: hidden, reason: 'not_found' }], reopened: [] });
      expect(await engine.executeRaw('SELECT 1 FROM page_extraction_state WHERE page_id = $1', [secret.id])).toEqual([]);
    });

    test('a value that is no id from the list is refused before anything is marked', async () => {
      await put('chat');
      const [{ id }] = (await call()).body.conversations;
      const res = await call({ read: [id, `${folder}/chat`] }, true);
      expect(res.isError).toBe(true);
      expect(res.body.message).toContain('is not an id from this list');
      expect((await call()).slugs).toEqual(['chat']);
      expect((await call({ dry_run: true, read: [id] })).isError).toBe(true);
      expect((await call()).slugs).toEqual(['chat']);
    });
  });
}

describe('unread_conversations reaches the agent', () => {
  test('core, starter and full list it, and so does a connection that lists only the memory verbs', () => {
    for (const surface of ['core', 'starter', 'full'] as const) expect(filterOpsForSurface(operations, surface).map(o => o.name)).toContain('unread_conversations');
    expect(advertisedOps(filterOpsForSurface(operations, 'starter'), 'starter', 'verbs').map(o => o.name)).toContain('unread_conversations');
  });

  test('the saving rules say how to work through the list', () => {
    expect(savingRules().join('\n')).toContain('`unread_conversations`');
  });
});
