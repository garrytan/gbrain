/**
 * #13995: a first `gbrain init` that was stopped (Ctrl-C on Postgres) or refused (a `--content-root` with files in it, or
 * #13857 a folder pinned to a source of another brain) left tables behind, so the next init took the empty brain for an
 * existing one, said "Brain ready" and never turned managed writes on. The real CLI runs here on PGLite and Postgres.
 * A brain in which something was saved, a `--db-only` brain and a brain another person can reach are left as they are.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import postgres from '#postgres';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { createEngine } from '../src/core/engine-factory.ts';
import { contentSetupKey, isNewContentDatabase, setupSharedBrainContent } from '../src/core/shared-skills/setup.ts';
import { assertSafeE2eDatabaseUrl } from './helpers/db-guard.ts';
import { encodedPostgres } from './helpers/persistence-postgres.ts';
import { testBackends, type TestBackend } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const cleanups: Array<() => unknown> = [];
afterEach(async () => { for (const clean of cleanups.splice(0).reverse()) await clean(); });

interface Fixture { home: string; notes: string; init(args?: string[], opts?: { cwd?: string; source?: string }): Promise<{ code: number; output: string; content: any }>; open<T>(run: (engine: BrainEngine) => Promise<T>): Promise<T> }

async function fixture(kind: TestBackend): Promise<Fixture> {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'gbrain-first-setup-')));
  cleanups.push(() => rmSync(home, { recursive: true, force: true }));
  const notes = join(home, 'notes');
  mkdirSync(notes);
  writeFileSync(join(notes, 'kites.md'), '# Kites\n');
  let url: string | undefined;
  if (kind === 'postgres') {
    assertSafeE2eDatabaseUrl(process.env.DATABASE_URL!);
    const empty = await encodedPostgres(process.env.DATABASE_URL!, 'UTF8');
    cleanups.push(empty.close);
    const [{ name }] = await empty.engine.executeRaw<{ name: string }>('SELECT current_database() AS name');
    const target = new URL(process.env.DATABASE_URL!);
    target.pathname = `/${name}`;
    url = target.toString();
  }
  return {
    home, notes,
    async init(args = [], opts = {}) {
      const env: Record<string, string | undefined> = { ...process.env, HOME: home, GBRAIN_HOME: home, GBRAIN_SKIP_STARTUP_HOOKS: '1', GBRAIN_SOURCE: opts.source };
      for (const key of ['DATABASE_URL', 'GBRAIN_DATABASE_URL', 'GBRAIN_BRAIN_ID', 'GBRAIN_IN_AGENT_SETUP', ...(opts.source ? [] : ['GBRAIN_SOURCE'])]) delete env[key];
      const child = Bun.spawn([process.execPath, join(import.meta.dir, '../src/cli.ts'), 'init', ...(url ? ['--url', url] : ['--pglite']), '--no-embedding', '--non-interactive', '--json', ...args],
        { cwd: opts.cwd ?? home, env, stdout: 'pipe', stderr: 'pipe' });
      const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
      const result = code ? undefined : stdout.split('\n').filter(line => line.startsWith('{')).map(line => JSON.parse(line)).find(row => row.status === 'success');
      return { code, output: stderr + stdout, content: result?.content };
    },
    async open(run) {
      return withEnv({ GBRAIN_HOME: home, HOME: home, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined, GBRAIN_SOURCE: undefined }, async () => {
        const engine = await createEngine({ engine: url ? 'postgres' : 'pglite' });
        try {
          mkdirSync(join(home, '.gbrain'), { recursive: true });
          await engine.connect(url ? { engine: 'postgres', database_url: url } : { engine: 'pglite', database_path: join(home, '.gbrain', 'brain.pglite') });
          return await run(engine);
        } finally { await engine.disconnect(); }
      });
    },
  };
}

const managed = (engine: BrainEngine) => engine.executeRaw<{ enabled: boolean }>('SELECT enabled FROM persistence_brain').then(rows => rows[0]?.enabled);
const context = (engine: BrainEngine) => ({ engine, config: { engine: engine.kind }, sourceId: 'default', remote: false, dryRun: false, logger: { info() {}, warn() {}, error() {} } }) as unknown as OperationContext;
/** What an init that took this empty brain for an existing one saved, before #13995 was fixed. */
const abandonedCheckpoint = async (engine: BrainEngine, over: Record<string, unknown> = {}) => {
  const [row] = await engine.executeRaw<{ brain_id: string; incarnation: string }>("SELECT b.brain_id, s.incarnation FROM persistence_brain b, sources s WHERE s.id='default'");
  await engine.setConfig(contentSetupKey('default', row!.incarnation), JSON.stringify({ version: 1, brain_id: row!.brain_id, source_id: 'default', source_incarnation: row!.incarnation,
    root: '/nowhere/default', repository_kind: 'content_directory', backup: 'not_verified', status: 'action_required', stage: 'root', pending_actions: [], owned_root: false, fresh_root_activation: false, ...over }));
};

for (const kind of testBackends()) {
  describe(`the next init finishes a first one that stopped (${kind})`, () => {
    test('a --content-root that holds files is refused before anything is created', async () => {
      const f = await fixture(kind);
      const refused = await f.init(['--content-root', f.notes]);
      expect(refused.code).toBe(1);
      expect(refused.output).toContain('run gbrain init without --content-root');
      expect(existsSync(join(f.home, '.gbrain', 'config.json'))).toBe(false);
      expect(await f.open(engine => engine.readFreshContentDatabase())).toBe(true);
      const next = await f.init();
      expect({ code: next.code, status: next.content?.status, output: next.code ? next.output : '' }).toEqual({ code: 0, status: 'ready', output: '' });
      expect(await f.open(managed)).toBe(true);
    }, 180_000);

    test('a brain whose init stopped after its tables existed is set up, also when a second init already passed over it', async () => {
      const f = await fixture(kind);
      await f.open(async engine => { await engine.initSchema(); await abandonedCheckpoint(engine); });
      const refused = await f.init(['--content-root', f.notes]);
      expect(refused.code).toBe(1);
      const next = await f.init();
      expect({ code: next.code, status: next.content?.status, output: next.code ? next.output : '' }).toEqual({ code: 0, status: 'ready', output: '' });
      expect(await f.open(managed)).toBe(true);
    }, 180_000);

    test('a first init in a folder pinned to another source works, and a later one follows the pin (#13857)', async () => {
      const f = await fixture(kind);
      const pinned = join(f.home, 'project');
      mkdirSync(pinned);
      writeFileSync(join(pinned, '.gbrain-source'), 'vault\n');
      const first = await f.init([], { cwd: pinned });
      expect({ code: first.code, status: first.content?.status, source: first.content?.source_id, output: first.code ? first.output : '' }).toEqual({ code: 0, status: 'ready', source: 'default', output: '' });
      const again = await f.init([], { source: 'vault' });
      expect(again.code).not.toBe(0);
      expect(again.output).toContain('unknown_source');
    }, 180_000);

    test('a page keeps the brain as it is, and init says that managed writes are off and how to turn them on', async () => {
      const f = await fixture(kind);
      await f.open(async engine => {
        await engine.initSchema();
        await engine.executeRaw("INSERT INTO sources (id, name, local_path) VALUES ('notes', 'notes', $1)", [f.notes]);
        await engine.putPage('ideas/kite', { type: 'note', title: 'Kite', compiled_truth: 'A kite idea.', timeline: '' }, { sourceId: 'notes' });
      });
      const next = await f.init();
      expect(next.code).toBe(0);
      expect(next.content.status).toBe('action_required');
      expect(next.content.pending_actions.join(' ')).toContain('gbrain sources writer activate --confirm-quiesced');
      expect(await f.open(managed)).toBe(false);
    }, 180_000);

    test('only a brain with nothing saved in it counts as new', async () => {
      const f = await fixture(kind);
      await f.open(async engine => {
        await engine.initSchema();
        const isNew = () => isNewContentDatabase(engine);
        /** Each change alone must keep the brain from being set up again; undone, the brain is new. */
        const saved: Array<[name: string, change: () => Promise<unknown>, undo: string]> = [
          ['a page', () => engine.putPage('ideas/kite', { type: 'note', title: 'Kite', compiled_truth: 'A kite idea.', timeline: '' }), 'DELETE FROM pages'],
          ['a fact', () => engine.executeRaw("INSERT INTO facts (source_id, fact, kind, source) VALUES ('default', 'Kites fly.', 'fact', 'test')"), 'DELETE FROM facts'],
          ['another source', () => engine.executeRaw("INSERT INTO sources (id, name) VALUES ('notes', 'notes')"), "DELETE FROM sources WHERE id='notes'"],
          ['a folder on the default source', () => engine.executeRaw("UPDATE sources SET local_path='/srv/notes'"), 'UPDATE sources SET local_path=NULL'],
          ['settings on the default source', () => engine.executeRaw(`UPDATE sources SET config='{"federated": true, "shared_skills": false}'::jsonb`), `UPDATE sources SET config='{"federated": true}'::jsonb`],
          ['a sync folder', () => engine.setConfig('sync.repo_path', '/srv/notes'), "DELETE FROM config WHERE key='sync.repo_path'"],
          ['a login for somebody else', () => engine.executeRaw("INSERT INTO access_tokens (name, token_hash) VALUES ('alice-example', 'hash')"), 'DELETE FROM access_tokens'],
          ['a --db-only choice', () => abandonedCheckpoint(engine, { repository_kind: 'db_only', root: null }), "DELETE FROM config WHERE key LIKE 'shared_skills.content.v1.%'"],
          ['a content folder being set up', () => abandonedCheckpoint(engine, { owned_root: true }), "DELETE FROM config WHERE key LIKE 'shared_skills.content.v1.%'"],
        ];
        expect(await isNew()).toBe(true);
        await engine.setConfig('search.mode', 'balanced');
        await engine.executeRaw("INSERT INTO ingest_log (source_type, source_ref, pages_updated, summary) VALUES ('test', 'test', '[]'::jsonb, '')");
        expect(await isNew()).toBe(true);
        for (const [name, change, undo] of saved) {
          await change();
          expect({ name, isNew: await isNew() }).toEqual({ name, isNew: false });
          await engine.executeRaw(undo);
          expect({ name, undone: await isNew() }).toEqual({ name, undone: true });
        }
      });
    }, 180_000);

    test('a --db-only brain stays one', async () => {
      const f = await fixture(kind);
      expect((await f.init(['--db-only'])).content.repository_kind).toBe('db_only');
      expect((await f.init()).content.repository_kind).toBe('db_only');
      expect(await f.open(managed)).toBe(false);
    }, 180_000);

    test('init works on a finished brain whose folder got another device or inode number, and still refuses that for an interrupted setup (#14148)', async () => {
      const f = await fixture(kind);
      await f.open(async engine => {
        await engine.initSchema();
        const ctx = context(engine);
        const done = await setupSharedBrainContent(ctx, { fresh: true });
        expect(done.stage).toBe('complete');
        renameSync(done.root!, `${done.root}.old`);
        mkdirSync(done.root!);
        expect(await setupSharedBrainContent(ctx, {})).toEqual(done);
        await engine.setConfig(contentSetupKey('default', done.source_incarnation!), JSON.stringify({ ...done, stage: 'owner', status: 'action_required' }));
        await expect(setupSharedBrainContent(ctx, {})).rejects.toMatchObject({ code: 'local_conflict' });
      });
    }, 180_000);
  });
}

describe.skipIf(!testBackends().includes('postgres'))('the schema replay beside the one a killed init left running (#12511)', () => {
  test('it runs again when the other one commits the same extension first', async () => {
    const empty = await encodedPostgres(process.env.DATABASE_URL!, 'UTF8');
    const [{ name }] = await empty.engine.executeRaw<{ name: string }>('SELECT current_database() AS name');
    const url = new URL(process.env.DATABASE_URL!);
    url.pathname = `/${name}`;
    const left = postgres(url.toString(), { max: 1, onnotice: () => {} });
    const watcher = postgres(url.toString(), { max: 1, onnotice: () => {} });
    try {
      let replay: Promise<unknown> | undefined;
      await left.begin(async sql => {
        await sql`CREATE EXTENSION IF NOT EXISTS pg_trgm`;
        replay = empty.engine.initSchema().then(() => 'ok', (error: { code?: string; message?: string }) => `${error.code ?? ''} ${error.message ?? error}`);
        let waiting = 0;
        for (let i = 0; i < 1200 && !waiting; i++) {
          [{ n: waiting }] = await watcher<{ n: number }[]>`SELECT count(*)::int AS n FROM pg_locks WHERE NOT granted AND locktype = 'transactionid'`;
          if (!waiting) await Bun.sleep(25);
        }
        expect(waiting).toBe(1);
      });
      expect(await replay).toBe('ok');
      expect(await isNewContentDatabase(empty.engine)).toBe(true);
    } finally { await left.end(); await watcher.end(); await empty.close(); }
  }, 180_000);
});
