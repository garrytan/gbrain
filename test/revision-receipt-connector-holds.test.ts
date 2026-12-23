/** A connector item that failed keeps its page from passing: gbrain knows the page still shows the text from before the failure. */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { saveCredential } from '../src/core/connectors/credentials.ts';
import { runConnectorSync } from '../src/core/connectors/sync.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { parseGitHubSourceConfig, runGitHubSync } from '../src/core/github-source.ts';
import { installFaultHook } from '../src/core/persistence/fault-points.ts';
import { compactWriteReceipts } from '../src/core/persistence/journal.ts';
import { admitPageMutation, submitPageMutation } from '../src/core/persistence/page-mutations.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { drainProjections } from '../src/core/page-state/projections.ts';
import { buildRevisionReceipt } from '../src/core/receipts/sql-adapter.ts';
import { ARCHIVE_TIMEZONE_KEY, runTranscriptArchive, setArchiveEnabled, type ArchiveRunOpts } from '../src/core/transcripts/archive.ts';
import { createConnectorFixture, githubConfig, issueFixture, json, options, settleConnectorWrites, withPausedOwnerBudget } from './helpers/connector-fixture.ts';
import { managedBrain, settleManagedGitEffects } from './helpers/managed-brain.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { conversation, staticReader } from './helpers/transcript-archive.ts';
import { testWaitMs } from './helpers/wait-for.ts';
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
/** Waits for everything a write starts, since a receipt is right to say `incomplete` until its links and facts are done too. */
const settle = async (engine: BrainEngine, sourceId = 'default') => {
  const deadline = performance.now() + testWaitMs(60_000);
  for (;;) {
    await settleManagedGitEffects(engine, sourceId);
    const open = await engine.executeRaw<{ kind: string; state: string }>("SELECT kind, state FROM persistence_effects WHERE source_id = $1 AND state <> 'committed'", [sourceId]);
    if (open.length === 0) break;
    if (performance.now() > deadline) throw new Error(`effects still open after the wait: ${JSON.stringify(open)}`);
    await Bun.sleep(50);
  }
  await drainProjections(engine, {});
};
/** Changes the write journal as the writer does, which a statement of its own may not. */
const journal = (engine: BrainEngine, sql: string, params: unknown[]) => engine.transaction(async (tx) => {
  await tx.executeRaw("SELECT set_config('gbrain.persistence_protocol', '2', true)");
  await tx.executeRaw(sql, params);
});
/** Runs `during` while the writer is stopped before every write it takes on, then fails those writes. */
const failAfterAnswer = async (engine: BrainEngine, during: () => Promise<void>) => {
  let release!: () => void;
  const stopped = new Promise<void>((resolve) => { release = resolve; });
  installFaultHook(async (point) => {
    if (point !== 'consumer:preparing') return;
    await stopped;
    throw new Error('synthetic failure after the answer');
  });
  try {
    await during();
    release();
    const deadline = performance.now() + testWaitMs(60_000);
    while ((await engine.executeRaw(`SELECT 1 FROM persistence_requests WHERE state IN ('queued','running','recovering') LIMIT 1`)).length) {
      if (performance.now() > deadline) throw new Error('writes still open after the wait');
      await Bun.sleep(50);
    }
  } finally {
    release();
    installFaultHook(undefined);
  }
};
const slugsOf = async (engine: BrainEngine, like: string) => (await engine.executeRaw<{ slug: string }>('SELECT slug FROM pages WHERE slug LIKE $1 ORDER BY slug', [like])).map((row) => row.slug);
const T0 = 1_786_000_000;

for (const backend of testBackends()) for (const provider of ['chatgpt', 'claude'] as const) {
  test(`[${backend}] a ${provider} conversation whose newer messages could not be saved never passes, and the others do`, () =>
    managedBrain(async ({ engine, ctx }) => {
      saveCredential({ provider, strategy: 'browser-session', cookie: 'sessionKey=fixture', savedAt: new Date(0).toISOString() });
      const ids = ['c-1', 'c-2', 'c-never'];
      const newer = new Set<string>(), failing = new Set(['c-never']);
      const at = (id: string) => T0 + (newer.has(id) ? 500 : 60);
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
        if (id) return failing.has(id) ? json({ detail: 'gone' }, 404) : json(provider === 'chatgpt' ? chatgpt(id) : claude(id));
        if (pathname.endsWith('/conversations')) return json({ items: first ? ids.map((n) => ({ id: n, title: `Title ${n}`, create_time: T0, update_time: at(n) })) : [], total: ids.length, offset: 0, limit: 28 });
        if (pathname.endsWith('/chat_conversations')) return json(first ? ids.map((n) => ({ uuid: n, name: `Title ${n}`, created_at: iso(T0), updated_at: iso(at(n)) })) : []);
        return json([{ uuid: 'org-example', name: 'Example', capabilities: ['chat'] }]);
      };
      const run = async (writeWaitMs?: number) => {
        const result = await runConnectorSync(engine, { provider, sourceId: 'default', context: { ...ctx, writeWaitMs }, deps: { fetchImpl: fetchImpl as never, sleep: async () => {}, now: () => (T0 + 1000) * 1000 } });
        if (writeWaitMs === undefined) await settle(engine);
        return result;
      };
      await run();
      const [one, two] = await slugsOf(engine, 'conversations/%title-c-%');
      const held = (path: string) => ({ verdict: 'incomplete', paths: [[path, 'held', 'conversation_not_saved']], holds: [[path, 'conversation_not_saved']] });
      const passes = (path: string) => ({ verdict: 'pass', paths: [[path, 'indexed', null]], holds: [] });
      // A conversation that was never saved has no page, so it says nothing about the pages of the others.
      expect(await receipt(engine, 'default', [one!])).toEqual(passes(one!) as never);
      newer.add('c-1');
      failing.add('c-1');
      for (let failures = 1; failures <= 4; failures++) {
        expect((await run()).unresolved).toBe(2);
        for (const path of [one!, `${one}.md`]) expect(await receipt(engine, 'default', [path])).toEqual(held(path) as never);
      }
      expect(await receipt(engine, 'default', [two!])).toEqual(passes(two!) as never);
      // Nor does it hold a page that happens to have the name the receipt gives such a hold.
      await submitPageMutation(ctx, { operation: 'put_page', params: { slug: 'unbound-hold', content: '---\ntype: note\ntitle: Unbound\n---\n\nSaved text.\n', request_id: randomUUID() }, waitMs: 30_000 });
      await settle(engine);
      expect(await receipt(engine, 'default', ['unbound-hold'])).toEqual(passes('unbound-hold') as never);
      expect((await receipt(engine, 'default')).holds.sort()).toEqual([[`${one}.md`, 'conversation_not_saved'], ['unbound-hold', 'conversation_not_saved']]);
      await engine.setConfig(`connectors.${provider}.source.default.failed`, '{"c-1":');
      expect(await receipt(engine, 'default', [two!])).toMatchObject({ verdict: 'incomplete', holds: [['unbound-hold', 'connector_state_unreadable']] });
      await engine.setConfig(`connectors.${provider}.source.default.failed`, '{}');
      failing.delete('c-1');
      await run();
      expect(await receipt(engine, 'default', [one!])).toEqual(passes(one!) as never);
      // The sync is told that the write is accepted, so it records only what it waits for when the write ends without being saved.
      newer.add('c-2');
      await failAfterAnswer(engine, async () => {
        expect((await run(200)).pending).toEqual(['c-2']);
        expect(await receipt(engine, 'default', [two!])).toMatchObject({ verdict: 'incomplete', holds: [[two, 'write_not_published']] });
      });
      expect(Object.keys(JSON.parse((await engine.getConfig(`connectors.${provider}.source.default.failed`))!))).toEqual(['c-never']);
      expect(await receipt(engine, 'default', [two!])).toEqual({ verdict: 'incomplete', paths: [[two, 'held', 'import_not_saved']], holds: [[two, 'import_not_saved']] } as never);
      // Neither another write to the page nor a journal without that write says that the messages were saved.
      const tagged = await submitPageMutation(ctx, { operation: 'add_tag', params: { slug: two!, tag: 'example', request_id: `transcript-${'0'.repeat(40)}-0` }, waitMs: 30_000 });
      expect(tagged.state).toBe('committed');
      await settle(engine);
      expect(await receipt(engine, 'default', [two!])).toMatchObject({ verdict: 'incomplete', holds: [[two, 'import_not_saved']] });
      await journal(engine, "DELETE FROM persistence_requests WHERE source_id = $1 AND state = 'failed'", ['default']);
      expect(await receipt(engine, 'default', [two!])).toMatchObject({ verdict: 'incomplete', holds: [[two, 'import_not_saved']] });
      expect(await receipt(engine, 'default', [one!])).toEqual(passes(one!) as never);
      expect((await run()).pending).toEqual([]);
      expect(await receipt(engine, 'default', [two!])).toEqual(passes(two!) as never);
    }, brainOn(backend)), 180_000);
}

for (const backend of testBackends()) {
  test(`[${backend}] an archived day whose newer messages are held never passes until it is written, and the others do`, () =>
    managedBrain(async ({ engine, ctx }) => {
      await engine.setConfig(ARCHIVE_TIMEZONE_KEY, 'UTC');
      await setArchiveEnabled(engine, true);
      let later = 0;
      const talk = (key: string) => conversation('codex', key, [
        ['user', '2026-10-01T10:00:00.000Z', `question ${key}`],
        ['assistant', '2026-10-01T10:01:00.000Z', `answer ${key}`],
        ...(key === 'rollout-one' ? Array.from({ length: later }, (_, i) => ['user', `2026-10-01T1${i + 1}:00:00.000Z`, `later question ${i}`] as ['user', string, string]) : []),
      ]);
      const run = async (redact?: ArchiveRunOpts['redact'], writeWaitMs?: number) => {
        const result = await runTranscriptArchive(engine, { mode: 'backfill', from: '2026-10-01', to: '2026-10-02', sourceId: 'default', readers: [staticReader('codex', () => ['rollout-one', 'rollout-two'].map(talk))], context: { ...ctx, writeWaitMs }, now: new Date('2026-10-10T00:00:00Z'), ...(redact ? { redact } : {}) });
        if (writeWaitMs === undefined) await settle(engine);
        return result;
      };
      // A day that was never written has no page, and the ledger still says that it is missing from the source.
      installFaultHook((point) => { if (point === 'consumer:preparing') throw new Error('synthetic'); });
      const first = await run().finally(() => installFaultHook(undefined));
      expect(first.days.filter((day) => day.status === 'error')).toHaveLength(2);
      await journal(engine, "DELETE FROM persistence_requests WHERE source_id = $1 AND state = 'failed'", ['default']);
      expect((await receipt(engine, 'default')).holds).toEqual([['unbound-hold', first.days.find((day) => day.status === 'error')!.code]] as never);
      expect((await run()).errors).toEqual([]);
      const pages = await engine.executeRaw<{ slug: string; body: string }>("SELECT slug, compiled_truth AS body FROM pages WHERE slug LIKE 'conversations/codex/%'");
      const [one, two] = ['rollout-one', 'rollout-two'].map((key) => pages.find((page) => page.body.includes(`question ${key}`))!.slug);
      const passes = (path: string) => ({ verdict: 'pass', paths: [[path, 'indexed', null]], holds: [] });
      expect(await receipt(engine, 'default', [one!])).toEqual(passes(one!) as never);
      later = 1;
      expect((await run(() => { throw new Error('synthetic'); })).held).toBe(1);
      expect(await receipt(engine, 'default', [one!])).toEqual({ verdict: 'incomplete', paths: [[one!, 'held', 'archive_redaction_failed']], holds: [[one!, 'archive_redaction_failed']] } as never);
      expect(await receipt(engine, 'default', [two!])).toEqual(passes(two!) as never);
      expect((await run()).written).toBe(1);
      expect(await receipt(engine, 'default', [one!])).toEqual(passes(one!) as never);
      // The run is told that the write is accepted, so nothing records that it ended without being saved.
      later = 2;
      await failAfterAnswer(engine, async () => {
        expect(await run(undefined, 200)).toMatchObject({ accepted: 1, errors: [] });
        expect(await receipt(engine, 'default', [one!])).toMatchObject({ verdict: 'incomplete', holds: [[one, 'write_not_published']] });
      });
      expect(await receipt(engine, 'default', [one!])).toEqual({ verdict: 'incomplete', paths: [[one, 'held', 'import_not_saved']], holds: [[one, 'import_not_saved']] } as never);
      await journal(engine, "DELETE FROM persistence_requests WHERE source_id = $1 AND state = 'failed'", ['default']);
      expect(await receipt(engine, 'default', [one!])).toMatchObject({ verdict: 'incomplete', holds: [[one, 'import_not_saved']] });
      expect(await receipt(engine, 'default', [two!])).toEqual(passes(two!) as never);
      expect((await run()).written).toBe(1);
      expect(await receipt(engine, 'default', [one!])).toEqual(passes(one!) as never);
      // A write that fails before the run ends is recorded in the ledger, with or without a write request.
      later = 3;
      installFaultHook((point) => { if (point === 'consumer:preparing') throw new Error('synthetic'); });
      const failed = await run().finally(() => installFaultHook(undefined));
      expect(failed.days.filter((day) => day.status === 'error')).toHaveLength(1);
      await journal(engine, "DELETE FROM persistence_requests WHERE source_id = $1 AND state = 'failed'", ['default']);
      const { code } = failed.days.find((day) => day.status === 'error')!;
      expect(await receipt(engine, 'default', [one!])).toEqual({ verdict: 'incomplete', paths: [[one, 'held', code]], holds: [[one, code]] } as never);
      expect((await run()).written).toBe(1);
      expect(await receipt(engine, 'default', [one!])).toEqual(passes(one!) as never);
      for (const unreadable of ['{"held":', '{bad}', '[]']) {
        await engine.setConfig('transcripts.archive.ledger.default.codex.0123456789abcdef.2026-10-01', unreadable);
        expect(await receipt(engine, 'default', [two!])).toMatchObject({ verdict: 'incomplete', holds: [['unbound-hold', 'archive_state_unreadable']] });
      }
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
        for (const state of ['deferred', 'queued', 'running', 'recovering']) {
          await journal(engine, 'DELETE FROM persistence_requests WHERE id = $1::uuid', [row]);
          await journal(engine,
            `INSERT INTO persistence_requests (id, principal_kind, principal_id, request_id, operation, source_id, source_incarnation, page_id, slug, digest, authority, state, intent_bytes, terminal_reservation)
             VALUES ($1::uuid, 'local_cli', 'owner', $1::uuid, 'put_page', 'default', $2::uuid, $3, $4, 'digest', '{"version":1}'::jsonb, $5, 10, 0)`,
            [row, incarnation, page, slug, state],
          );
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

for (const backend of testBackends()) {
  test(`[${backend}] a page whose connector write failed after its sync had moved on never passes until it is saved`, () =>
    withEnv(env, async () => {
      const engine = engines.find((e) => e.kind === backend)!;
      const config = { ...githubConfig, federated: false };
      const f = await boundSource(engine, config);
      let changed = false;
      const item = (number: number) => ({ ...issueFixture, number, title: `Issue ${number}`, ...(changed && number === 1 ? { body: 'Changed upstream.', updated_at: '2026-02-02T00:00:00Z' } : {}) });
      const fetchImpl = async (url: string) => {
        const { pathname } = new URL(url);
        if (pathname.endsWith('/issues')) return json([item(1), item(2)]);
        if (pathname.endsWith('/pulls') || pathname.endsWith('/comments')) return json([]);
        const number = Number(/\/issues\/(\d+)$/.exec(pathname)?.[1]);
        if (number) return json(item(number));
        return json({ full_name: 'acme-example/app', private: true, default_branch: 'main' });
      };
      const run = () => runGitHubSync(engine, f.id, parseGitHubSourceConfig(config, f.dir), options, fetchImpl as never);
      const passes = (n: number) => ({ verdict: 'pass', paths: [[issue(n), 'indexed', null]], holds: [] });
      await run();
      await settleConnectorWrites(engine, f.id);
      await drainProjections(engine, {});
      expect(await receipt(engine, f.id, [issue(1)])).toEqual(passes(1) as never);
      changed = true;
      await failAfterAnswer(engine, async () => {
        await withPausedOwnerBudget(run).catch(() => undefined);
        expect(await receipt(engine, f.id, [issue(1)])).toMatchObject({ verdict: 'incomplete', holds: [[issue(1), 'write_not_published']] });
      });
      const unsaved = { verdict: 'incomplete', paths: [[issue(1), 'held', 'import_not_saved']], holds: [[issue(1), 'import_not_saved']] };
      expect(await receipt(engine, f.id, [issue(1)])).toEqual(unsaved as never);
      // Without the connector's own list the journal still says so, for an item to delete and in the format of another version too, and a later job of another kind changes nothing.
      const [state] = await engine.executeRaw<{ fingerprint: string; keys: string }>("SELECT fingerprint, completed_keys::text AS keys FROM op_checkpoints WHERE op = 'managed-connector-state' AND completed_keys::text LIKE '%' || $1 || '%'", [issue(1)]);
      const list = (keys: string) => engine.executeRaw("UPDATE op_checkpoints SET completed_keys = $2::text::jsonb WHERE op = 'managed-connector-state' AND fingerprint = $1", [state!.fingerprint, keys]);
      const saved = JSON.parse(state!.keys) as [Record<string, unknown>];
      expect(saved[0].pending).toHaveLength(1);
      await list(JSON.stringify([{ ...saved[0], pending: [] }]));
      const other = randomUUID();
      await journal(engine,
        `INSERT INTO persistence_requests (id, principal_kind, principal_id, request_id, operation, source_id, source_incarnation, page_id, slug, digest, authority, state, intent, compacted, intent_bytes, terminal_reservation, completed_at)
         SELECT $1::uuid, principal_kind, principal_id, $1::uuid, 'submit_job', source_id, source_incarnation, page_id, slug, 'digest', authority, 'committed', NULL, true, 0, 0, now()
         FROM persistence_requests WHERE source_id = $2 AND state = 'failed'`, [other, f.id]);
      for (const kind of ['managed_connector_import', 'managed_connector_delete', 'connector_v3_import', 'connector_v2_delete', 'connector_v2_import']) {
        await journal(engine, "UPDATE persistence_requests SET intent = jsonb_set(intent, '{kind}', to_jsonb($2::text)) WHERE source_id = $1 AND state = 'failed'", [f.id, kind]);
        expect(await receipt(engine, f.id, [issue(1)])).toEqual(unsaved as never);
      }
      // Compaction takes out what kind of job it was, and with an empty list nothing says that it was not an import.
      await journal(engine, "UPDATE persistence_requests SET completed_at = now() - interval '40 days' WHERE source_id = $1 AND state = 'failed'", [f.id]);
      await compactWriteReceipts(engine);
      expect(await engine.executeRaw("SELECT intent, compacted FROM persistence_requests WHERE source_id = $1 AND state = 'failed'", [f.id])).toEqual([{ intent: null, compacted: true }]);
      expect(await receipt(engine, f.id, [issue(1)])).toEqual({ verdict: 'incomplete', paths: [[issue(1), 'held', 'failed_write_not_identified']], holds: [[issue(1), 'failed_write_not_identified']] } as never);
      await list(state!.keys);
      // The list holds the page on its own as well.
      const failedRow = (slug: string) => journal(engine, "UPDATE persistence_requests SET slug = $2, page_id = (SELECT id FROM pages WHERE source_id = $1 AND slug = $2) WHERE source_id = $1 AND state = 'failed'", [f.id, slug]);
      await failedRow(issue(9));
      expect(await receipt(engine, f.id, [issue(1)])).toEqual(unsaved as never);
      await failedRow(issue(1));
      expect(await receipt(engine, f.id, [issue(2)])).toEqual(passes(2) as never);
      await run();
      await settle(engine, f.id);
      expect(await receipt(engine, f.id, [issue(1)])).toEqual(passes(1) as never);
      // The saved import still counts once it is compacted itself.
      await journal(engine, "UPDATE persistence_requests SET completed_at = now() - interval '40 days' WHERE source_id = $1", [f.id]);
      await compactWriteReceipts(engine);
      expect(await engine.executeRaw("SELECT count(*)::int AS n FROM persistence_requests WHERE source_id = $1 AND slug = $2 AND intent IS NOT NULL", [f.id, issue(1)])).toEqual([{ n: 0 }]);
      expect(await receipt(engine, f.id, [issue(1)])).toEqual(passes(1) as never);
    }), 180_000);
}
