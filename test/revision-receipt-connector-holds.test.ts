/** A connector item that failed keeps its page from passing: gbrain knows the page still shows the text from before the failure. */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { saveCredential } from '../src/core/connectors/credentials.ts';
import { runConnectorSync } from '../src/core/connectors/sync.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { parseGitHubSourceConfig, runGitHubSync } from '../src/core/github-source.ts';
import { admitPageMutation, submitPageMutation } from '../src/core/persistence/page-mutations.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { drainProjections } from '../src/core/page-state/projections.ts';
import { buildRevisionReceipt } from '../src/core/receipts/sql-adapter.ts';
import { ARCHIVE_TIMEZONE_KEY, runTranscriptArchive, setArchiveEnabled, type ArchiveRunOpts } from '../src/core/transcripts/archive.ts';
import { createConnectorFixture, githubConfig, issueFixture, json, options, settleConnectorWrites } from './helpers/connector-fixture.ts';
import { managedBrain, settleManagedGitEffects } from './helpers/managed-brain.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { conversation, staticReader } from './helpers/transcript-archive.ts';
import { withEnv } from './helpers/with-env.ts';

const { engines, env, source, boundSource, setup, teardown } = createConnectorFixture();
beforeAll(setup, 180_000);
afterAll(teardown);

const issue = (n: number) => `gh/acme-example/app/${n}`;
const build = (engine: BrainEngine, source_id: string, paths?: string[]) =>
  buildRevisionReceipt(engine, { source_id, paths, embedding_enabled: false, caller: { principals: ['owner:local'], role: 'owner', remote: false } });
const receipt = async (engine: BrainEngine, source_id: string, paths?: string[]) => {
  const r = await build(engine, source_id, paths);
  return { verdict: r.verdict, paths: r.paths.map((p) => [p.path, p.status, p.reason_code]), holds: r.holds_and_skips.map((h) => [h.path, h.reason_code]) };
};

for (const backend of testBackends()) for (const bound of [false, true]) {
  test(`[${backend}] a page whose connector item failed or is held never passes, and the others do (${bound ? 'claimed' : 'unclaimed'} source)`, () =>
    withEnv(env, async () => {
      const engine = engines.find((e) => e.kind === backend)!;
      const config = { ...githubConfig, federated: false };
      const f = bound ? await boundSource(engine, config) : await source(engine, config);
      if (!bound) {
        mkdirSync(f.dir, { recursive: true });
        writeFileSync(join(f.dir, 'README.md'), 'A folder without Git.\n');
      }
      let changed = false;
      const item = (number: number) => ({ ...issueFixture, number, title: `Issue ${number}`, ...(changed && number === 1 ? { body: 'Changed upstream.', updated_at: '2026-02-02T00:00:00Z' } : {}) });
      const fetchImpl = async (url: string) => {
        const { pathname } = new URL(url);
        if (pathname.endsWith('/issues')) return json([item(1), item(2)]);
        if (pathname.endsWith('/pulls') || pathname.endsWith('/comments')) return json([]);
        const number = Number(/\/issues\/(\d+)$/.exec(pathname)?.[1]);
        if (number) return changed && number === 1 ? json({ message: 'gone' }, 410) : json(item(number));
        return json({ full_name: 'acme-example/app', private: true, default_branch: 'main' });
      };
      const run = async () => {
        await runGitHubSync(engine, f.id, parseGitHubSourceConfig(config, f.dir), options, fetchImpl as never);
        if (bound) await settleConnectorWrites(engine, f.id);
        await drainProjections(engine, {});
      };
      await run();
      // An unclaimed source keeps its pages in the brain only, so there is no file to prove them with.
      const settled = (n: number): Awaited<ReturnType<typeof receipt>> => ({ verdict: bound ? 'pass' : 'incomplete', paths: [[issue(n), 'indexed', bound ? null : 'file_not_in_folder']], holds: [] });
      expect(await receipt(engine, f.id, [issue(1)])).toEqual(settled(1));
      changed = true;
      for (let failures = 1; failures <= 4; failures++) {
        await run();
        for (const path of [issue(1), `${issue(1)}.md`]) {
          expect(await receipt(engine, f.id, [path])).toEqual({ verdict: 'incomplete', paths: [[path, 'held', 'http_4xx']], holds: [[path, 'http_4xx']] });
        }
      }
      expect(await receipt(engine, f.id, [issue(2)])).toEqual(settled(2));
      expect((await receipt(engine, f.id)).holds).toEqual([[`${issue(1)}.md`, 'http_4xx']]);
    }), 180_000);
}

for (const backend of testBackends()) for (const bound of [false, true]) {
  test(`[${backend}] a connector whose record of failed items is gone never passes, although no sync of it ever finished (${bound ? 'claimed' : 'unclaimed'} source)`, () =>
    withEnv(env, async () => {
      const engine = engines.find((e) => e.kind === backend)!;
      const config = { ...githubConfig, federated: false };
      const f = bound ? await boundSource(engine, config) : await source(engine, config);
      let changed = false;
      const item = (number: number) => ({ ...issueFixture, number, title: `Issue ${number}`, ...(changed && number === 1 ? { body: 'Changed upstream.', updated_at: '2026-02-02T00:00:00Z' } : {}) });
      const fetchImpl = async (url: string) => {
        const { pathname } = new URL(url);
        if (pathname.endsWith('/issues')) return json([item(1), item(2)]);
        if (pathname.endsWith('/pulls') || pathname.endsWith('/comments')) return json([]);
        const number = Number(/\/issues\/(\d+)$/.exec(pathname)?.[1]);
        if (number) return number === 2 || changed ? json({ message: 'gone' }, 410) : json(item(number));
        return json({ full_name: 'acme-example/app', private: true, default_branch: 'main' });
      };
      const run = async () => {
        await runGitHubSync(engine, f.id, parseGitHubSourceConfig(config, f.dir), options, fetchImpl as never);
        if (bound) await settleConnectorWrites(engine, f.id);
        await drainProjections(engine, {});
      };
      await run();
      changed = true;
      await run();
      expect(await engine.executeRaw(`SELECT last_sync_at FROM sources WHERE id = $1`, [f.id])).toEqual([{ last_sync_at: null }]);
      const path = `${issue(1)}.md`;
      expect(await receipt(engine, f.id, [path])).toEqual({ verdict: 'incomplete', paths: [[path, 'held', 'http_4xx']], holds: [[path, 'http_4xx']] });
      await engine.executeRaw(`UPDATE sources SET config = config || '{"gh_repos":"acme-example/app,acme-example/other"}'::jsonb WHERE id = $1`, [f.id]);
      const lost = await receipt(engine, f.id, [path]);
      expect([lost.verdict, lost.holds.map(([, reason]) => reason)]).toEqual(['incomplete', ['connector_state_not_found']]);
      for (const paths of [[path], undefined]) {
        const { git, worktree, index } = (await build(engine, f.id, paths)).effects;
        expect([git.state, worktree.state, index.state]).not.toContain('complete');
      }
    }), 180_000);
}

const brainOn = (backend: string) => ({ databaseUrl: backend === 'postgres' ? requirePostgresTestDatabase() : undefined });
const settle = async (engine: BrainEngine) => {
  await settleManagedGitEffects(engine);
  await drainProjections(engine, {});
};
/** Changes the write journal as the writer does, which a statement of its own may not. */
const journal = (engine: BrainEngine, sql: string, params: unknown[]) => engine.transaction(async (tx) => {
  await tx.executeRaw("SELECT set_config('gbrain.persistence_protocol', '2', true)");
  await tx.executeRaw(sql, params);
});
const slugsOf = async (engine: BrainEngine, like: string) => (await engine.executeRaw<{ slug: string }>('SELECT slug FROM pages WHERE slug LIKE $1 ORDER BY slug', [like])).map((row) => row.slug);
const T0 = 1_786_000_000;

for (const backend of testBackends()) for (const provider of ['chatgpt', 'claude'] as const) {
  test(`[${backend}] a ${provider} conversation whose newer messages could not be saved never passes, and the others do`, () =>
    managedBrain(async ({ engine, ctx }) => {
      saveCredential({ provider, strategy: 'browser-session', cookie: 'sessionKey=fixture', savedAt: new Date(0).toISOString() });
      const ids = ['c-1', 'c-2', 'c-never'];
      let failing = false;
      const at = (id: string) => T0 + (failing && id === 'c-1' ? 500 : 60);
      const iso = (seconds: number) => new Date(seconds * 1000).toISOString();
      const text = (id: string) => [`question ${id}`, `answer ${id}${at(id) === T0 + 60 ? '' : ' and a later one'}`];
      const chatgpt = (id: string) => ({
        title: `Title ${id}`, create_time: T0, update_time: at(id), conversation_id: id, current_node: 'n1',
        mapping: {
          root: { id: 'root', parent: null, children: ['n0'], message: null },
          ...Object.fromEntries(text(id).map((part, i) => [`n${i}`, { id: `n${i}`, parent: i ? 'n0' : 'root', children: i ? [] : ['n1'], message: { author: { role: i ? 'assistant' : 'user' }, create_time: T0 + i, content: { content_type: 'text', parts: [part] } } }])),
        },
      });
      const claude = (id: string) => ({
        uuid: id, name: `Title ${id}`, created_at: iso(T0), updated_at: iso(at(id)),
        chat_messages: text(id).map((part, i) => ({ uuid: `${id}-${i}`, sender: i ? 'assistant' : 'human', text: part, content: [{ type: 'text', text: part }], created_at: iso(T0 + i) })),
      });
      const fetchImpl = async (url: string) => {
        const { pathname, searchParams } = new URL(url);
        const first = Number(searchParams.get('offset') ?? 0) === 0;
        const id = /\/(?:conversation|chat_conversations)\/([^/]+)$/.exec(pathname)?.[1];
        if (id) return id === 'c-never' || (failing && id === 'c-1') ? json({ detail: 'gone' }, 404) : json(provider === 'chatgpt' ? chatgpt(id) : claude(id));
        if (pathname.endsWith('/conversations')) return json({ items: first ? ids.map((n) => ({ id: n, title: `Title ${n}`, create_time: T0, update_time: at(n) })) : [], total: ids.length, offset: 0, limit: 28 });
        if (pathname.endsWith('/chat_conversations')) return json(first ? ids.map((n) => ({ uuid: n, name: `Title ${n}`, created_at: iso(T0), updated_at: iso(at(n)) })) : []);
        return json([{ uuid: 'org-example', name: 'Example', capabilities: ['chat'] }]);
      };
      const run = async (full = false) => {
        const result = await runConnectorSync(engine, { provider, sourceId: 'default', full, context: ctx, deps: { fetchImpl: fetchImpl as never, sleep: async () => {}, now: () => (T0 + 1000) * 1000 } });
        await settle(engine);
        return result;
      };
      await run();
      const [one, two] = await slugsOf(engine, 'conversations/%title-c-%');
      const held = (path: string) => ({ verdict: 'incomplete', paths: [[path, 'held', 'conversation_not_saved']], holds: [[path, 'conversation_not_saved']] });
      const passes = (path: string) => ({ verdict: 'pass', paths: [[path, 'indexed', null]], holds: [] });
      // A conversation that was never saved has no page, so it says nothing about the pages of the others.
      expect(await receipt(engine, 'default', [one!])).toEqual(passes(one!) as never);
      failing = true;
      for (let failures = 1; failures <= 4; failures++) {
        expect((await run()).unresolved).toBe(2);
        for (const path of [one!, `${one}.md`]) expect(await receipt(engine, 'default', [path])).toEqual(held(path) as never);
      }
      expect(await receipt(engine, 'default', [two!])).toEqual(passes(two!) as never);
      expect((await receipt(engine, 'default')).holds.sort()).toEqual([[`${one}.md`, 'conversation_not_saved'], ['unbound-hold', 'conversation_not_saved']]);
      await engine.setConfig(`connectors.${provider}.source.default.failed`, '{"c-1":');
      expect(await receipt(engine, 'default', [two!])).toMatchObject({ verdict: 'incomplete', holds: [['unbound-hold', 'connector_state_unreadable']] });
      await engine.setConfig(`connectors.${provider}.source.default.failed`, '{}');
      expect(await receipt(engine, 'default', [one!])).toEqual(passes(one!) as never);
    }, brainOn(backend)), 180_000);
}

for (const backend of testBackends()) {
  test(`[${backend}] an archived day whose newer messages are held never passes until it is written, and the others do`, () =>
    managedBrain(async ({ engine, ctx }) => {
      await engine.setConfig(ARCHIVE_TIMEZONE_KEY, 'UTC');
      await setArchiveEnabled(engine, true);
      let later = false;
      const talk = (key: string) => conversation('codex', key, [
        ['user', '2026-10-01T10:00:00.000Z', `question ${key}`],
        ['assistant', '2026-10-01T10:01:00.000Z', `answer ${key}`],
        ...(later && key === 'rollout-one' ? [['user', '2026-10-01T11:00:00.000Z', 'a later question'] as ['user', string, string]] : []),
      ]);
      const run = async (redact?: ArchiveRunOpts['redact']) => {
        const result = await runTranscriptArchive(engine, { mode: 'backfill', from: '2026-10-01', to: '2026-10-02', sourceId: 'default', readers: [staticReader('codex', () => ['rollout-one', 'rollout-two'].map(talk))], context: ctx, now: new Date('2026-10-10T00:00:00Z'), ...(redact ? { redact } : {}) });
        await settle(engine);
        return result;
      };
      expect((await run()).errors).toEqual([]);
      const pages = await engine.executeRaw<{ slug: string; body: string }>("SELECT slug, compiled_truth AS body FROM pages WHERE slug LIKE 'conversations/codex/%'");
      const [one, two] = ['rollout-one', 'rollout-two'].map((key) => pages.find((page) => page.body.includes(`question ${key}`))!.slug);
      const passes = (path: string) => ({ verdict: 'pass', paths: [[path, 'indexed', null]], holds: [] });
      expect(await receipt(engine, 'default', [one!])).toEqual(passes(one!) as never);
      later = true;
      expect((await run(() => { throw new Error('synthetic'); })).held).toBe(1);
      expect(await receipt(engine, 'default', [one!])).toEqual({ verdict: 'incomplete', paths: [[one!, 'held', 'archive_redaction_failed']], holds: [[one!, 'archive_redaction_failed']] } as never);
      expect(await receipt(engine, 'default', [two!])).toEqual(passes(two!) as never);
      expect((await run()).written).toBe(1);
      expect(await receipt(engine, 'default', [one!])).toEqual(passes(one!) as never);
      await engine.setConfig('transcripts.archive.ledger.default.codex.0123456789abcdef.2026-10-01', '{"held":');
      expect(await receipt(engine, 'default', [two!])).toMatchObject({ verdict: 'incomplete', holds: [['unbound-hold', 'archive_state_unreadable']] });
    }, brainOn(backend)), 180_000);

  test(`[${backend}] a page with a write that was accepted and is not published yet never passes`, () =>
    managedBrain(async ({ engine, ctx }) => {
      const change = (slug: string, text: string, expected_revision?: string) => ({ operation: 'put_page' as const, params: { slug, content: `---\ntype: note\ntitle: ${slug}\n---\n\n${text}\n`, request_id: randomUUID(), expected_revision }, waitMs: 30_000 });
      const put = (slug: string, text: string) => submitPageMutation(ctx, change(slug, text));
      for (const slug of ['notes/alice-example', 'notes/bob-example']) await put(slug, 'Saved text.');
      await settle(engine);
      const [{ incarnation, id }] = await engine.executeRaw<{ incarnation: string; id: number }>("SELECT s.incarnation::text AS incarnation, p.id FROM sources s JOIN pages p ON p.source_id = s.id WHERE p.slug = 'notes/alice-example'") as [{ incarnation: string; id: number }];
      const passes = (path: string) => ({ verdict: 'pass', paths: [[path, 'indexed', null]], holds: [] });
      const row = randomUUID();
      expect(await receipt(engine, 'default', ['notes/alice-example'])).toEqual(passes('notes/alice-example') as never);
      await disposePersistenceConsumer(engine);
      await admitPageMutation(ctx, change('notes/alice-example', 'Newer text.', (await engine.readPageSnapshot('notes/alice-example', { sourceId: 'default' }))!.revision));
      expect(await receipt(engine, 'default', ['notes/alice-example'])).toEqual({ verdict: 'incomplete', paths: [['notes/alice-example', 'held', 'write_not_published']], holds: [['notes/alice-example', 'write_not_published']] } as never);
      await put('notes/carol-example', 'Saved text.');
      await settle(engine);
      expect(await receipt(engine, 'default', ['notes/alice-example'])).toEqual(passes('notes/alice-example') as never);
      await disposePersistenceConsumer(engine);
      // The second row names the page by its id under the slug it had before.
      for (const [slug, page] of [['notes/alice-example', null], ['notes/old-name', id]] as const) {
        await journal(engine,
          `INSERT INTO persistence_requests (id, principal_kind, principal_id, request_id, operation, source_id, source_incarnation, page_id, slug, digest, authority, state, intent_bytes, terminal_reservation)
           VALUES ($1::uuid, 'local_cli', 'owner', $1::uuid, 'put_page', 'default', $2::uuid, $3, $4, 'digest', '{"version":1}'::jsonb, 'queued', 10, 0)`,
          [row, incarnation, page, slug],
        );
        for (const state of ['queued', 'running', 'recovering']) {
          await journal(engine, 'UPDATE persistence_requests SET state = $2 WHERE id = $1::uuid', [row, state]);
          for (const path of ['notes/alice-example', 'notes/alice-example.md']) {
            expect(await receipt(engine, 'default', [path])).toEqual({ verdict: 'incomplete', paths: [[path, 'held', 'write_not_published']], holds: [[path, 'write_not_published']] } as never);
          }
          expect(await receipt(engine, 'default', ['notes/bob-example'])).toEqual(passes('notes/bob-example') as never);
        }
        await journal(engine, 'DELETE FROM persistence_requests WHERE id = $1::uuid', [row]);
        expect(await receipt(engine, 'default', ['notes/alice-example'])).toEqual(passes('notes/alice-example') as never);
      }
    }, brainOn(backend)), 180_000);
}
