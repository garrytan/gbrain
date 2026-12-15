/**
 * C1 carry, LW-1 (EMBER-c1-080 item 2): a CLI write that the store refuses leaves nothing behind, not even the local
 * writer registration the write would have used.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: a refused write prints "written=nothing", so the brain it ran on holds no new row. Today the CLI write
 *    path registers its local writer (persistence/page-mutations.ts initializeLocalPersistence, then
 *    persistence/identity.ts ensureRegistrationRow inserting through insertLocalWriterRow) before the admission reads
 *    that refuse, and outside any transaction, so a refused `put` leaves a live writer row. On a Rust brain the next
 *    backup then names `archived_authority (1, local writers <id>)` and restore refuses.
 *  - Rust arm: the real CLI (`gbrain init --rust`, `gbrain put`, `gbrain backup create`) on a fresh home; `put` still
 *    refuses on the Rust store (executeRaw at the admission identity read). The writer count is read with the served
 *    typed member listLocalWriters.
 *  - PGLite and Postgres arms: the registration path is shared, so the same put through the real put_page operation,
 *    on a brain whose admission identity read this test file makes refuse (test-only refusing store, a Proxy over the
 *    engine; no product code is changed), must leave no writer either.
 *
 * Gated like test/rust-remote-mcp-access.test.ts: the Rust arm skips without the built addon; any addon-requiring flag
 * with no addon fails the run.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import type { OperationContext } from '../src/core/operations.ts';
import { operationsByName } from '../src/core/operations.ts';
import type { OperationError } from '../src/core/ops/contract.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { createEngine } from '../src/core/engine-factory.ts';
import { capabilityMissing } from '../src/core/rust-engine/errors.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { detectAddonTarget } from '../src/core/rust-engine/addon-target.ts';
import { withEnv } from './helpers/with-env.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { randomUUID } from 'node:crypto';
import { joinBrain } from '../src/core/shared-skills/membership.ts';
import { readLocalWriter, verifyLocalWriter, withVerifiedLocalRegistration, type LocalRegistration } from '../src/core/persistence/identity.ts';
import { runPersistenceAdministration } from '../src/core/persistence/administration.ts';
import { startDelegatedSync } from '../src/core/serve-sync-runner.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { authorizeReconcileGrant } from '../src/core/persistence/reconcile.ts';
import { runManagedSourceLifecycle } from '../src/core/persistence/source-lifecycle.ts';
import { managedSyncAuthority } from '../src/core/persistence/sync-authority.ts';
import { maintenanceAttribution } from '../src/core/persistence/attribution.ts';
import { runImport } from '../src/commands/import.ts';
import { leaveBrain, syncBrain } from '../src/core/shared-skills/membership.ts';
import { embedStaleFacts } from '../src/core/embed-facts.ts';
import { inspectCompanyBrain } from '../src/core/company-brain/inspection.ts';
import { previewCompanyBrain } from '../src/core/company-brain/admission.ts';
import { makeGitFixture } from './helpers/git-fixture.ts';
import { execFileSync } from 'node:child_process';

const TARGET = detectAddonTarget();
const BUILT = process.env.GBRAIN_TEST_RUST_ENGINE_ADDON
  ?? join(import.meta.dir, '..', 'rust', 'target', 'addon', `gbrain_engine.${TARGET ?? 'unsupported'}.node`);
const HAVE_ADDON = TARGET !== null && existsSync(BUILT);
if (!HAVE_ADDON && (process.env.GBRAIN_TEST_REQUIRE_RUST_ADDON === '1'
  || process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1'
  || process.env.GBRAIN_TEST_RUST_ARM === '1')) {
  throw new Error(`an addon-requiring arm was set (GBRAIN_TEST_REQUIRE_RUST_ADDON, GBRAIN_TEST_RUST_ADDON_REQUIRED or GBRAIN_TEST_RUST_ARM) but ${BUILT} does not exist; run bun run rust:build`);
}
const withAddon = test.skipIf(!HAVE_ADDON);

const CLI = resolve(import.meta.dir, '../src/cli.ts');
const PAGE = '---\ntype: note\ntitle: Refused note\n---\nThis write is refused.\n';
/** The admission identity read a CLI put makes first (persistence/journal.ts assertPageRequestIdentity). */
const IDENTITY_READ = 'FROM persistence_topology_changes';

describe('LW-1: a refused CLI write leaves no local writer behind', () => {
  describe('Rust brain, real CLI', () => {
    let home: string;
    const env = () => ({ PATH: process.env.PATH!, HOME: home, GBRAIN_HOME: '', TMPDIR: '/var/tmp',
      GBRAIN_RUST_ENGINE_ADDON: BUILT, GBRAIN_INIT_SKIP_FIRST_RUN: '1', GBRAIN_NO_ONBOARD_NUDGE: '1', GBRAIN_NO_BANNER: '1' });
    async function cli(args: string[], stdin?: string) {
      const child = Bun.spawn(['bun', '--no-env-file', CLI, ...args], {
        cwd: home, env: env(), stdin: stdin === undefined ? 'ignore' : new Blob([stdin]), stdout: 'pipe', stderr: 'pipe',
      });
      const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
      return { code, stdout, stderr };
    }
    /** The JSON object a `--json` command printed (an update notice can share stdout). */
    const json = (out: string) => JSON.parse(out.slice(out.indexOf('{')));
    async function localWriterIds(): Promise<string[]> {
      const config = JSON.parse(readFileSync(join(home, '.gbrain/config.json'), 'utf8'));
      const engine = await withEnv({ GBRAIN_RUST_ENGINE_ADDON: BUILT }, () => createEngine(config)) as BrainEngine;
      await engine.connect(config);
      try { return (await engine.listLocalWriters({ before: null, limit: 100 })).map(row => row.id); }
      finally { await engine.disconnect(); }
    }
    async function restoreBlockers(name: string): Promise<string[]> {
      const backup = await cli(['backup', 'create', '--output', join(home, name), '--json']);
      expect({ code: backup.code, err: backup.code === 0 ? '' : backup.stderr }).toEqual({ code: 0, err: '' });
      return json(backup.stdout).restore_blockers as string[];
    }

    beforeAll(async () => {
      if (!HAVE_ADDON) return;
      home = mkdtempSync(join(tmpdir(), 'gbrain-c1-lw1-'));
      const init = await cli(['init', '--rust', '--non-interactive', '--json']);
      expect({ code: init.code, err: init.code === 0 ? '' : init.stderr }).toEqual({ code: 0, err: '' });
      expect(json(init.stdout)).toMatchObject({ status: 'success', engine: 'rust' });
    }, 120_000);
    afterAll(() => { if (home) rmSync(home, { recursive: true, force: true }); });

    withAddon('a fresh brain holds no writer and its backup has no restore blocker', async () => {
      expect(await localWriterIds()).toEqual([]);
      expect(await restoreBlockers('before')).toEqual([]);
    }, 120_000);

    withAddon('a refused put leaves zero local writers and the next backup names no archived_authority', async () => {
      writeFileSync(join(home, 'n.md'), PAGE);
      const put = await cli(['put', 'notes/refused'], PAGE);
      // Precondition, not the claim: the store still refuses this write on carry, and says nothing was written.
      expect({ code: put.code, refused: put.stderr.includes('engine_capability_missing') })
        .toEqual({ code: 1, refused: true });
      expect(await localWriterIds()).toEqual([]);
      const blockers = await restoreBlockers('after');
      expect(blockers.filter(b => b.includes('archived_authority'))).toEqual([]);
    }, 120_000);

    // EMBER-c1-083 B: list and revoke run on the served typed members (listLocalWriters, revokeLocalWriterRow).
    withAddon('auth local-writer list and revoke run on the Rust brain, and a revoked writer is never replaced', async () => {
      // A fresh brain: the refused put above leaves a credential file with no row, which a new process refuses (1a below).
      const own = mkdtempSync(join(tmpdir(), 'gbrain-c1-lw1-list-'));
      const saved = home;
      home = own;
      try {
        const init = await cli(['init', '--rust', '--non-interactive', '--json']);
        expect({ code: init.code, err: init.code === 0 ? '' : init.stderr }).toEqual({ code: 0, err: '' });
        const list = async () => {
          const out = await cli(['auth', 'local-writer', 'list', '--json']);
          expect({ code: out.code, err: out.code === 0 ? '' : out.stderr }).toEqual({ code: 0, err: '' });
          return json(out.stdout) as { writers: Array<{ id: string; lane: string; revoked_at: string | null }>; next: string | null };
        };
        expect(await list()).toEqual({ writers: [], next: null });
        const register = await cli(['auth', 'local-writer', 'register', 'cli', '--json']);
        expect({ code: register.code, err: register.code === 0 ? '' : register.stderr }).toEqual({ code: 0, err: '' });
        const { id } = json(register.stdout) as { id: string };
        const listed = await list();
        expect(listed.writers.map(w => ({ id: w.id, lane: w.lane, revoked: w.revoked_at !== null }))).toEqual([{ id, lane: 'cli', revoked: false }]);
        expect(listed.next).toBeNull();
        const revoke = await cli(['auth', 'local-writer', 'revoke', id, '--json']);
        expect({ code: revoke.code, err: revoke.code === 0 ? '' : revoke.stderr }).toEqual({ code: 0, err: '' });
        expect(json(revoke.stdout)).toEqual({ id, revoked: true });
        const again = await cli(['auth', 'local-writer', 'register', 'cli', '--json']);
        expect({ code: again.code, denied: again.stderr.includes('permission_denied') }).toEqual({ code: 1, denied: true });
        expect((await list()).writers.map(w => ({ id: w.id, revoked: w.revoked_at !== null }))).toEqual([{ id, revoked: true }]);
      } finally { home = saved; rmSync(own, { recursive: true, force: true }); }
    }, 120_000);

    // EMBER-c1-085 1a: the refused put above left a credential file and no row. A new process reads that as master reads a
    // restored brain whose row is gone: plain register refuses permission_denied with master's text and stores nothing.
    // EMBER-c1-091 D-a: --replace, master's recovery for that state, now runs on Rust (rotateLocalWriterRow): with no old
    // row to lock or revoke it stores exactly one live writer, the one the credential file now names.
    withAddon('after a refused put, a new process refuses plain register as master refuses a deleted row, and stores nothing', async () => {
      const plain = await cli(['auth', 'local-writer', 'register', 'cli', '--json']);
      expect({ code: plain.code, denied: plain.stderr.includes('Error [permission_denied]: Local writer registration is unavailable or revoked.') }).toEqual({ code: 1, denied: true });
      expect(await localWriterIds()).toEqual([]);
      const replace = await cli(['auth', 'local-writer', 'register', 'cli', '--replace', '--json']);
      expect({ code: replace.code, err: replace.code === 0 ? '' : replace.stderr }).toEqual({ code: 0, err: '' });
      const brain = readdirSync(join(home, '.gbrain', 'persistence')).find(f => f.endsWith('.cli.json'))!;
      const file = JSON.parse(readFileSync(join(home, '.gbrain', 'persistence', brain), 'utf8')) as { id: string };
      expect(await localWriterIds()).toEqual([file.id]);
    }, 120_000);

    // Review round 2: the Rust transaction clone must find the pending registration its engine recorded. join_brain still
    // stops later on Rust (readSharedSkillPolicy needs raw SQL); the claim is that the writer step passes and the refusal
    // leaves no writer, where a lost pending registration refused writer_registration_required.
    withAddon('a first local join_brain on a fresh Rust brain passes the writer step and its refusal registers no writer', async () => {
      const own = mkdtempSync(join(tmpdir(), 'gbrain-c1-lw1-rjoin-'));
      const saved = home;
      home = own;
      try {
        const init = await cli(['init', '--rust', '--non-interactive', '--json']);
        expect({ code: init.code, err: init.code === 0 ? '' : init.stderr }).toEqual({ code: 0, err: '' });
        const config = JSON.parse(readFileSync(join(own, '.gbrain/config.json'), 'utf8'));
        await withEnv({ HOME: own, GBRAIN_HOME: undefined, GBRAIN_RUST_ENGINE_ADDON: BUILT, GBRAIN_BRAIN_ID: 'host', GBRAIN_SOURCE: undefined, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
          const engine = await createEngine(config) as BrainEngine;
          await engine.connect(config);
          try {
            const joined = joinBrain({ ...sqlCtx(engine), config: { ...config, mcp: { publish_skills: true } } } as OperationContext,
              { adapter: 'generic', follow_policy: { approved: true } });
            await expect(joined).rejects.toMatchObject({ code: 'engine_capability_missing', detail: expect.stringContaining('member=executeRaw') });
            expect(await engine.listLocalWriters({ before: null, limit: 100 })).toEqual([]);
          } finally { await disposePersistenceConsumer(engine); await engine.disconnect(); }
        });
      } finally { home = saved; rmSync(own, { recursive: true, force: true }); }
    }, 120_000);
  });

  // The registration path is shared: the same refused put on PGLite, and on Postgres when DATABASE_URL names one.
  const SQL_ARMS = ['PGLite', ...(process.env.DATABASE_URL ? ['Postgres'] : [])];
  for (const arm of SQL_ARMS) describe(`${arm} brain, test-only refusing store (shared registration path)`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    let dir: string;
    // Opens a brain on this arm: the block's shared brain, and each test's fresh one. afterAll closes any brain a test
    // left open (a throw before its own close), so no engine outlives the file.
    let open: () => Promise<{ engine: BrainEngine; close: () => Promise<void> }>;
    const left = new Set<{ engine: BrainEngine; close: () => Promise<void> }>();
    beforeAll(async () => {
      open = async () => {
        const made = arm === 'PGLite'
          ? await (async () => { const e = new PGLiteEngine(); await e.connect({}); await e.initSchema(); return { engine: e as BrainEngine, close: () => e.disconnect() }; })()
          : await isolatedPersistencePostgres(process.env.DATABASE_URL!);
        const brain = { engine: made.engine as BrainEngine, close: async () => { left.delete(brain); await made.close(); } };
        left.add(brain);
        return brain;
      };
      ({ engine, close } = await open());
      dir = mkdtempSync(join(tmpdir(), 'gbrain-c1-lw1-sql-'));
    }, 120_000);
    afterAll(async () => {
      await disposePersistenceConsumer(engine); await close();
      for (const brain of [...left]) { await disposePersistenceConsumer(brain.engine); await brain.close(); }
      rmSync(dir, { recursive: true, force: true });
    });

    test('a put that the store refuses at admission leaves zero local writers', () => withEnv(
      { GBRAIN_HOME: dir, GBRAIN_BRAIN_ID: 'host', GBRAIN_SOURCE: undefined, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined },
      async () => {
        expect(await engine.listLocalWriters({ before: null, limit: 100 })).toEqual([]);
        const refusing = new Proxy(engine, { get(target, key) {
          if (key === 'executeRaw') return (sql: string, params?: unknown[]) => sql.includes(IDENTITY_READ)
            ? Promise.reject(capabilityMissing('raw_sql', 'executeRaw'))
            : target.executeRaw(sql, params);
          const value = Reflect.get(target, key); return typeof value === 'function' ? value.bind(target) : value;
        } }) as unknown as BrainEngine;
        const ctx = { engine: refusing, config: {}, logger: { info() {}, warn() {}, error() {} }, dryRun: false, remote: false,
          sourceId: 'default' } as unknown as OperationContext;
        await expect(operationsByName['put_page']!.handler(ctx, { slug: 'notes/refused', content: PAGE }))
          .rejects.toMatchObject({ code: 'engine_capability_missing' });
        expect(await engine.listLocalWriters({ before: null, limit: 100 })).toEqual([]);
        expect(await engine.getPage('notes/refused', { sourceId: 'default' })).toBeNull();
      }), 60_000);

    // The admission transaction inserts the first registration; a refusal later in that transaction rolls it back.
    for (const [write, call, code] of WRITES) test(`a ${write} that the store refuses inside its admission transaction leaves zero local writers`, () => withEnv(
      { GBRAIN_HOME: dir, GBRAIN_BRAIN_ID: 'host', GBRAIN_SOURCE: undefined, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined },
      async () => {
        expect(await engine.listLocalWriters({ before: null, limit: 100 })).toEqual([]);
        await expect(call(sqlCtx(refusingStore(engine, sql => sql.includes(REQUEST_INSERT))))).rejects.toMatchObject({ code, message: expect.stringContaining('raw_sql capability') });
        expect(await engine.listLocalWriters({ before: null, limit: 100 })).toEqual([]);
        expect(await engine.executeRaw('SELECT count(*)::int AS n FROM persistence_requests')).toEqual([{ n: 0 }]);
      }), 60_000);

    test('two first writes at once register exactly one writer and both pages land', () => withEnv(
      { GBRAIN_HOME: dir, GBRAIN_BRAIN_ID: 'host', GBRAIN_SOURCE: undefined, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined },
      async () => {
        expect(await engine.listLocalWriters({ before: null, limit: 100 })).toEqual([]);
        const settled = await Promise.allSettled(['notes/first-a', 'notes/first-b'].map(slug =>
          operationsByName['put_page']!.handler(sqlCtx(engine), { slug, content: PAGE.replace('Refused note', slug) })));
        expect(settled.map(result => result.status === 'fulfilled' ? 'fulfilled' : (result.reason as { code?: string }).code)).toEqual(['fulfilled', 'fulfilled']);
        const writers = await engine.listLocalWriters({ before: null, limit: 100 });
        expect(writers.map(row => ({ lane: row.lane, revoked: row.revoked_at !== null }))).toEqual([{ lane: 'cli', revoked: false }]);
        for (const slug of ['notes/first-a', 'notes/first-b']) expect((await engine.getPage(slug, { sourceId: 'default' }))?.slug).toBe(slug);
      }), 120_000);

    test('a revoked writer is never silently replaced by the next write', () => withEnv(
      { GBRAIN_HOME: dir, GBRAIN_BRAIN_ID: 'host', GBRAIN_SOURCE: undefined, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined },
      async () => {
        const [writer] = await engine.listLocalWriters({ before: null, limit: 100 });
        expect(await engine.revokeLocalWriterRow(writer!.id)).toBe(true);
        await expect(operationsByName['put_page']!.handler(sqlCtx(engine), { slug: 'notes/after-revoke', content: PAGE }))
          .rejects.toMatchObject({ code: 'permission_denied' });
        const after = await engine.listLocalWriters({ before: null, limit: 100 });
        expect(after.map(row => ({ id: row.id, revoked: row.revoked_at !== null }))).toEqual([{ id: writer!.id, revoked: true }]);
        expect(await engine.getPage('notes/after-revoke', { sourceId: 'default' })).toBeNull();
      }), 60_000);

    test('a first local join_brain registers exactly one writer, and a refusal inside it registers none', async () => {
      const fresh = await open();
      const freshDir = mkdtempSync(join(tmpdir(), 'gbrain-c1-lw1-join-'));
      try {
        await withEnv({ GBRAIN_HOME: freshDir, GBRAIN_BRAIN_ID: 'host', GBRAIN_SOURCE: undefined, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
          const joinFrom = (e: BrainEngine) => joinBrain({ ...sqlCtx(e), config: { engine: 'pglite', mcp: { publish_skills: true } } } as OperationContext,
            { adapter: 'generic', follow_policy: { approved: true } });
          await expect(joinFrom(refusingStore(fresh.engine, () => false, ['enrollSharedSkillMember']))).rejects.toMatchObject({ code: 'engine_capability_missing' });
          expect(await fresh.engine.listLocalWriters({ before: null, limit: 100 })).toEqual([]);
          expect((await joinFrom(fresh.engine)).status).toBe('catalog_visible');
          expect((await fresh.engine.listLocalWriters({ before: null, limit: 100 })).map(w => w.lane)).toEqual(['cli']);
        });
      } finally { await disposePersistenceConsumer(fresh.engine); await fresh.close(); rmSync(freshDir, { recursive: true, force: true }); }
    }, 120_000);

    test('a pending credential of one brain verifies on no other brain, nor over owner IPC before its row exists', async () => {
      const [a, b] = [await open(), await open()];
      const home = mkdtempSync(join(tmpdir(), 'gbrain-c1-lw1-two-'));
      try {
        await withEnv({ GBRAIN_HOME: home, GBRAIN_BRAIN_ID: 'host', GBRAIN_SOURCE: undefined, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
          await expect(operationsByName['put_page']!.handler(sqlCtx(refusingStore(a.engine, sql => sql.includes(REQUEST_INSERT))), { slug: 'notes/a', content: PAGE }))
            .rejects.toMatchObject({ code: 'engine_capability_missing' });
          const local = JSON.parse(readFileSync(join(home, '.gbrain', 'persistence', `${await a.engine.readPersistenceBrainId()}.cli.json`), 'utf8')) as LocalRegistration;
          await expect(verifyLocalWriter(b.engine, local)).rejects.toMatchObject({ code: 'permission_denied' });
          await expect(withVerifiedLocalRegistration(a.engine, local, async () => 'ran', { persisted: true })).rejects.toMatchObject({ code: 'permission_denied' });
          // Serve-delegated sync takes a registration from another process: a pending-only credential is refused there too.
          const start = await startDelegatedSync(a.engine, { sourceId: 'default', noPull: true, timeoutSeconds: 60 }, randomUUID(), { registration: local });
          expect({ ok: start.ok, error: start.error }).toEqual({ ok: false, error: 'permission_denied' });
          expect(await b.engine.listLocalWriters({ before: null, limit: 100 })).toEqual([]);
        });
      } finally {
        for (const brain of [a, b]) { await disposePersistenceConsumer(brain.engine); await brain.close(); }
        rmSync(home, { recursive: true, force: true });
      }
    }, 120_000);

    test('after a refused first write, explicit registration in the same process registers the writer', async () => {
      const fresh = await open();
      const home = mkdtempSync(join(tmpdir(), 'gbrain-c1-lw1-reg-'));
      try {
        await withEnv({ GBRAIN_HOME: home, GBRAIN_BRAIN_ID: 'host', GBRAIN_SOURCE: undefined, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
          await expect(operationsByName['put_page']!.handler(sqlCtx(refusingStore(fresh.engine, sql => sql.includes(REQUEST_INSERT))), { slug: 'notes/r', content: PAGE }))
            .rejects.toMatchObject({ code: 'engine_capability_missing' });
          const registered = await runPersistenceAdministration(fresh.engine, 'local_writer_register', { lane: 'cli' });
          expect(registered).toMatchObject({ registered: true, lane: 'cli' });
          expect((await fresh.engine.listLocalWriters({ before: null, limit: 100 })).map(w => w.id)).toEqual([registered.id as string]);
          await operationsByName['put_page']!.handler(sqlCtx(fresh.engine), { slug: 'notes/r', content: PAGE });
          expect((await fresh.engine.listLocalWriters({ before: null, limit: 100 })).map(w => w.id)).toEqual([registered.id as string]);
        });
      } finally { await disposePersistenceConsumer(fresh.engine); await fresh.close(); rmSync(home, { recursive: true, force: true }); }
    }, 120_000);

    // EMBER-c1-085 1b: after a refused first write, the two readers that read the writer row directly (authorizeSkillRead,
    // authorizeReconcileGrant) answer as master answers a brain whose row is stored, and register nothing.
    const afterFirstWrite = async <T,>(refused: boolean, lane: 'cli' | 'stdio', read: (engine: BrainEngine) => Promise<T>) => {
      const fresh = await open();
      const own = mkdtempSync(join(tmpdir(), 'gbrain-c1-lw1-1b-'));
      try {
        return await withEnv({ GBRAIN_HOME: own, GBRAIN_BRAIN_ID: 'host', GBRAIN_SOURCE: undefined, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
          const engine = refused ? refusingStore(fresh.engine, sql => sql.includes(REQUEST_INSERT)) : fresh.engine;
          if (lane === 'stdio') {
            const put = await dispatchToolCall(engine, 'put_page', { slug: 'notes/first', content: PAGE }, { remote: true, transport: 'stdio', sourceId: 'default' });
            expect(put.isError ? JSON.parse(put.content[0]!.text).code : 'ok').toBe(refused ? 'engine_capability_missing' : 'ok');
          } else if (refused) {
            await expect(operationsByName['put_page']!.handler(sqlCtx(engine), { slug: 'notes/first', content: PAGE })).rejects.toMatchObject({ code: 'engine_capability_missing' });
          } else await operationsByName['put_page']!.handler(sqlCtx(engine), { slug: 'notes/first', content: PAGE });
          const result = await read(fresh.engine);
          const writers = (await fresh.engine.listLocalWriters({ before: null, limit: 100 })).map(w => w.lane);
          const [{ incarnation }] = await fresh.engine.executeRaw<{ incarnation: string }>('SELECT incarnation FROM sources WHERE id=$1', ['default']);
          return { result, writers, incarnation };
        });
      } finally { await disposePersistenceConsumer(fresh.engine); await fresh.close(); rmSync(own, { recursive: true, force: true }); }
    };

    test('after a refused first stdio write, a stdio skill read answers as it does with the writer row stored', async () => {
      const listSkills = async (engine: BrainEngine) => {
        await engine.setConfig('mcp.publish_skills', 'true');
        const out = await dispatchToolCall(engine, 'list_skills', { schema_version: 2 }, { remote: true, transport: 'stdio', sourceId: 'default' });
        // The version 2 catalog reads through authorizeSkillRead (shared-skills/catalog.ts catalogRead); brain id and view token differ per brain.
        const body = JSON.parse(out.content[0]!.text);
        return { isError: out.isError === true, body: { ...body, ...(out.isError ? {} : { brain_id: typeof body.brain_id, view_token: typeof body.view_token }) } };
      };
      const stored = await afterFirstWrite(false, 'stdio', listSkills);
      expect({ isError: stored.result.isError, writers: stored.writers }).toEqual({ isError: false, writers: ['stdio'] });
      const refused = await afterFirstWrite(true, 'stdio', listSkills);
      expect(refused.writers).toEqual([]);
      expect(refused.result).toEqual(stored.result);
    }, 120_000);

    test('after a refused first CLI write, the reconcile grant check answers as it does with the writer row stored', async () => {
      const grant = async (engine: BrainEngine) => withVerifiedLocalRegistration(engine, await readLocalWriter(engine, 'cli'),
        () => authorizeReconcileGrant(engine, 'default', 'notes/first'));
      const stored = await afterFirstWrite(false, 'cli', grant);
      expect(stored.writers).toEqual(['cli']);
      expect(stored.result).toEqual({ sourceId: 'default', slug: 'notes/first', incarnation: stored.incarnation });
      const refused = await afterFirstWrite(true, 'cli', grant);
      expect(refused.writers).toEqual([]);
      expect(refused.result).toEqual({ sourceId: 'default', slug: 'notes/first', incarnation: refused.incarnation });
    }, 120_000);

    // EMBER-c1-086 must-fix 1: after a refused first write the writer is pending, not stored. Register compares its grant
    // against the pending one, so a different grant refuses with master's writer_regrant_required and the same grant
    // registers as master's idempotent register does.
    test('after a refused first CLI write, register answers as it does with the writer row stored (different and same grant)', async () => {
      const register = (params: Record<string, unknown>) => async (engine: BrainEngine) => {
        try {
          const out = await runPersistenceAdministration(engine, 'local_writer_register', { lane: 'cli', ...params });
          return { ...out, id: typeof out.id };
        } catch (error) {
          const e = error as OperationError;
          return { code: e.code, message: e.message, suggestion: e.suggestion };
        }
      };
      const regrant = register({ scopes: ['read'] });
      const stored = await afterFirstWrite(false, 'cli', regrant);
      expect({ code: (stored.result as { code?: string }).code, writers: stored.writers }).toEqual({ code: 'writer_regrant_required', writers: ['cli'] });
      const refused = await afterFirstWrite(true, 'cli', regrant);
      expect({ result: refused.result, writers: refused.writers }).toEqual({ result: stored.result, writers: [] });
      const same = register({});
      const storedSame = await afterFirstWrite(false, 'cli', same);
      expect({ registered: (storedSame.result as { registered?: boolean }).registered, writers: storedSame.writers }).toEqual({ registered: true, writers: ['cli'] });
      const refusedSame = await afterFirstWrite(true, 'cli', same);
      expect({ result: refusedSame.result, writers: refusedSame.writers }).toEqual({ result: storedSame.result, writers: ['cli'] });
    }, 120_000);

    // EMBER-c1-086 must-fix 2: the company-brain connect preview reports how many broad read grants already exist. A
    // pending stdio writer with a wildcard read grant can read in this process, so it counts as master counted its row.
    test('after a refused first stdio write, the company-brain preview counts that writer as a broad grant, as with the row stored', async () => {
      const preview = async (engine: BrainEngine) => {
        // The preview refuses a brain that holds pages under another schema; the stored control's page is removed first.
        await engine.executeRaw('DELETE FROM pages');
        const root = mkdtempSync(join(tmpdir(), 'gbrain-c1-lw1-company-'));
        await makeGitFixture(root);
        mkdirSync(join(root, 'customers'));
        writeFileSync(join(root, 'customers/account.md'), '---\ntype: customer\ntitle: Example Account\naudience: internal\n---\n# Example Account\nA synthetic account.\n');
        execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', '-C', root, 'add', '.']);
        execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', '-C', root, 'commit', '-qm', 'Synthetic source fixture']);
        const plan = await inspectCompanyBrain({ path: root, profile: 'company-brain' });
        try {
          return (await previewCompanyBrain(engine, { brainId: 'company-example', sourceId: 'company-lw1', path: root, plan, remote: false })).policy;
        } finally { rmSync(root, { recursive: true, force: true }); }
      };
      const stored = await afterFirstWrite(false, 'stdio', preview);
      expect({ policy: stored.result, writers: stored.writers }).toMatchObject({ policy: { existingBroadGrants: 1 }, writers: ['stdio'] });
      const refused = await afterFirstWrite(true, 'stdio', preview);
      expect({ policy: refused.result, writers: refused.writers }).toEqual({ policy: stored.result, writers: [] });
    }, 120_000);

    // EMBER-c1-086 (iii a): fact backfill reads the verified writer's row to check its slug prefixes. After a refused first
    // write that writer is pending; its pending grant is read, as master read the stored row, instead of refusing.
    test('after a refused first CLI write, a fact backfill preview under that verified writer answers as with the row stored', async () => {
      const preview = async (engine: BrainEngine) => {
        try {
          return await withVerifiedLocalRegistration(engine, await readLocalWriter(engine, 'cli'), () => embedStaleFacts(engine, { sourceId: 'default' }));
        } catch (error) { return { code: (error as OperationError).code, message: (error as OperationError).message }; }
      };
      const stored = await afterFirstWrite(false, 'cli', preview);
      expect({ dryRun: (stored.result as { dryRun?: boolean }).dryRun, writers: stored.writers }).toEqual({ dryRun: true, writers: ['cli'] });
      const refused = await afterFirstWrite(true, 'cli', preview);
      expect({ result: refused.result, writers: refused.writers }).toEqual({ result: stored.result, writers: [] });
    }, 120_000);

    // EMBER-c1-086 (iii a): leave_brain and sync_brain_skills read the CLI writer's member grant FOR SHARE. After a refused
    // first write that writer is pending; they answer as master answers with the row stored (no enrollment of that writer).
    test('after a refused first CLI write, leave_brain and sync_brain_skills answer as with the writer row stored', async () => {
      const member = async (engine: BrainEngine) => {
        const answer = async (call: () => Promise<unknown>) => {
          try { return { ok: await call() }; } catch (error) { return { code: (error as OperationError).code, message: (error as OperationError).message }; }
        };
        const params = { installation_id: '00000000-0000-4000-8000-000000000001', enrollment_epoch: 1 };
        return { epoch: typeof (await engine.executeRaw('SELECT serving_epoch FROM shared_skill_state WHERE singleton=1'))[0],
          leave: await answer(() => leaveBrain(sqlCtx(engine), params)), sync: await answer(() => syncBrain(sqlCtx(engine), params)) };
      };
      const stored = await afterFirstWrite(false, 'cli', member);
      const refused = await afterFirstWrite(true, 'cli', member);
      expect({ result: refused.result, writers: refused.writers }).toEqual({ result: stored.result, writers: [] });
    }, 120_000);

    // EMBER-c1-085 1c: lockTopologyPrincipal reads the administering writer FOR SHARE. After a refused first write that
    // writer is pending; the lifecycle transaction stores it first, as master found it stored, instead of reading it as revoked.
    test('after a refused first CLI write, a source lifecycle change commits and stores the writer, as with the row stored', async () => {
      const add = (engine: BrainEngine) => runManagedSourceLifecycle(engine, { operation: 'add', sourceId: 'lw1-probe', path: mkdtempSync(join(tmpdir(), 'gbrain-c1-lw1-src-')) });
      for (const refused of [false, true]) {
        const out = await afterFirstWrite(refused, 'cli', add);
        expect({ refused, state: (out.result as { state?: string }).state, writers: out.writers }).toEqual({ refused, state: 'committed', writers: ['cli'] });
      }
    }, 120_000);

    // EMBER-c1-085 1c: the first managed-sync cursor commits in its own transaction before any entry admission
    // (sync-run.ts saveCursor), so the writer it names is stored when its authority is taken, as master found it stored.
    test('after a refused first CLI write, managed-sync authority under that verified writer stores it, as with the row stored', async () => {
      const authority = async (engine: BrainEngine) => {
        const [{ incarnation }] = await engine.executeRaw<{ incarnation: string }>('SELECT incarnation FROM sources WHERE id=$1', ['default']);
        const local = await readLocalWriter(engine, 'cli');
        const { writer } = await withVerifiedLocalRegistration(engine, local, () => managedSyncAuthority(engine, 'default', incarnation, '/var/tmp'));
        return writer.principal.id === local.id;
      };
      for (const refused of [false, true]) {
        const out = await afterFirstWrite(refused, 'cli', authority);
        expect({ refused, namesLocal: out.result, writers: out.writers }).toEqual({ refused, namesLocal: true, writers: ['cli'] });
      }
    }, 120_000);

    // EMBER-c1-085 1c: maintenance attribution in the same process names the pending CLI writer, as master names the stored one.
    test('after a refused first CLI write, maintenance attribution in the same process names the CLI writer, as with the row stored', async () => {
      const attribution = async (engine: BrainEngine) => {
        const { id } = await readLocalWriter(engine, 'cli');
        return JSON.parse(JSON.stringify(await maintenanceAttribution(engine)).replaceAll(id, '<writer>'));
      };
      const stored = await afterFirstWrite(false, 'cli', attribution);
      expect(JSON.stringify(stored.result)).toContain('<writer>');
      const refused = await afterFirstWrite(true, 'cli', attribution);
      expect({ result: refused.result, writers: refused.writers }).toEqual({ result: stored.result, writers: [] });
    }, 120_000);

    // EMBER-c1-085 1d (3153dbf484 = A): import commits each file on its own, as master does on every engine. A store refusal
    // on the second file is reported, the page already written stays, no writer is registered, and a rerun completes.
    test('a store refusal mid-import is reported, keeps the page already written, registers no writer, and a rerun completes', async () => {
      const fresh = await open();
      const own = mkdtempSync(join(tmpdir(), 'gbrain-c1-lw1-import-'));
      try {
        await withEnv({ GBRAIN_HOME: own, GBRAIN_BRAIN_ID: 'host', GBRAIN_SOURCE: undefined, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
          const input = join(own, 'in'); mkdirSync(input);
          for (const n of ['a', 'b', 'c']) writeFileSync(join(input, `${n}.md`), PAGE.replace('Refused note', `Import ${n}`));
          let puts = 0;
          const refusing = new Proxy(fresh.engine, { get(target, key) {
            if (key === 'putPage') return (...args: unknown[]) => ++puts === 2 ? Promise.reject(capabilityMissing('raw_sql', 'putPage'))
              : (target.putPage as (...a: unknown[]) => Promise<unknown>)(...args);
            if (key === 'transaction') return (fn: (tx: BrainEngine) => Promise<unknown>, ...rest: unknown[]) =>
              (target.transaction as (...a: unknown[]) => Promise<unknown>)((tx: BrainEngine) => fn(new Proxy(tx, { get(t, k) {
                if (k === 'putPage') return (...args: unknown[]) => ++puts === 2 ? Promise.reject(capabilityMissing('raw_sql', 'putPage'))
                  : (t.putPage as (...a: unknown[]) => Promise<unknown>)(...args);
                const value = Reflect.get(t, k); return typeof value === 'function' ? value.bind(t) : value;
              } })), ...rest);
            const value = Reflect.get(target, key); return typeof value === 'function' ? value.bind(target) : value;
          } }) as unknown as BrainEngine;
          const pages = async () => (await fresh.engine.executeRaw<{ slug: string }>('SELECT slug FROM pages WHERE deleted_at IS NULL ORDER BY slug')).map(r => r.slug);
          await expect(runImport(refusing, [input, '--no-embed', '--workers', '1'], { sourceId: 'default' })).rejects.toMatchObject({ code: 'engine_capability_missing' });
          expect({ puts, pages: (await pages()).length }).toEqual({ puts: 2, pages: 1 });
          expect(await fresh.engine.listLocalWriters({ before: null, limit: 100 })).toEqual([]);
          expect(await runImport(fresh.engine, [input, '--no-embed', '--workers', '1'], { sourceId: 'default' })).toMatchObject({ imported: 2, skipped: 1, errors: 0 });
          expect(await pages()).toEqual(['a', 'b', 'c']);
          expect(await fresh.engine.listLocalWriters({ before: null, limit: 100 })).toEqual([]);
        });
      } finally { await disposePersistenceConsumer(fresh.engine); await fresh.close(); rmSync(own, { recursive: true, force: true }); }
    }, 120_000);

    test('read-only operations on a fresh brain register nothing', async () => {
      const fresh = await open();
      const freshDir = mkdtempSync(join(tmpdir(), 'gbrain-c1-lw1-ro-'));
      try {
        await withEnv({ GBRAIN_HOME: freshDir, GBRAIN_BRAIN_ID: 'host', GBRAIN_SOURCE: undefined, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
          const ctx = sqlCtx(fresh.engine);
          await expect(operationsByName['get_page']!.handler(ctx, { slug: 'notes/missing' })).rejects.toMatchObject({ code: 'page_not_found' });
          await operationsByName['list_pages']!.handler(ctx, {});
          await operationsByName['search']!.handler(ctx, { query: 'anything' });
          await operationsByName['get_timeline']!.handler(ctx, { slug: 'notes/missing' }).catch(() => undefined);
          expect(await fresh.engine.listLocalWriters({ before: null, limit: 100 })).toEqual([]);
        });
      } finally { await disposePersistenceConsumer(fresh.engine); await fresh.close(); rmSync(freshDir, { recursive: true, force: true }); }
    }, 120_000);
  });

  // EMBER-c1-085 1a: a credential file with no row and nothing pending in this process is master's refusal, word for word:
  // the restore case (a row deleted after it was stored), and a refused first write read by a new process.
  const REOPEN_ARMS = ['PGLite', ...(process.env.DATABASE_URL ? ['Postgres'] : [])];
  const MASTER_DENIAL = (id: string) => ({ code: 'permission_denied', message: 'Local writer registration is unavailable or revoked.',
    suggestion: `Local cli writer registration ${id} is missing from this brain's database, revoked, or holds a different credential, so this caller is not authorized and nothing ran. Review it with the command in fix; replacing a revoked registration (gbrain auth local-writer register cli --replace with the complete intended grant) is the user's decision.` });
  const denial = async (run: () => Promise<unknown>) => {
    const error = await run().then(() => undefined, (e: { code?: string; message?: string; suggestion?: string; fix?: unknown }) => e);
    return error && { code: error.code, message: error.message, suggestion: error.suggestion, fix: error.fix };
  };
  for (const arm of REOPEN_ARMS) describe(`${arm} brain, a credential file with no writer row (EMBER-c1-085 1a)`, () => {
    type Reopenable = { engine: BrainEngine; reopen: () => Promise<BrainEngine>; close: () => Promise<void> };
    // Per test: a brain, and a reopen that reads the same database through a new engine (a new process's view).
    // afterAll closes every engine a test left open (a throw before its own close).
    let open: () => Promise<Reopenable>;
    const left = new Set<Reopenable>();
    beforeAll(() => {
      open = async () => {
        const opened: BrainEngine[] = [];
        let made: Reopenable;
        if (arm === 'PGLite') {
          const path = join(mkdtempSync(join(tmpdir(), 'gbrain-c1-lw1-file-')), 'brain.pglite');
          const make = async () => { const e = new PGLiteEngine(); await e.connect({ database_path: path }); await e.initSchema(); opened.push(e); return e as BrainEngine; };
          const engine = await make();
          made = { engine, reopen: async () => { await disposePersistenceConsumer(engine); await engine.disconnect(); return make(); },
            close: async () => { for (const e of opened) { await disposePersistenceConsumer(e); await e.disconnect(); } rmSync(join(path, '..'), { recursive: true, force: true }); } };
        } else {
          const iso = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
          made = { engine: iso.engine as BrainEngine, reopen: async () => {
            const { PostgresEngine } = await import('../src/core/postgres-engine.ts');
            const e = new PostgresEngine(); await e.connect({ database_url: iso.databaseUrl, poolSize: 2 }); opened.push(e); return e as BrainEngine;
          }, close: async () => { for (const e of opened) { await disposePersistenceConsumer(e); await e.disconnect(); } await disposePersistenceConsumer(iso.engine); await iso.close(); } };
        }
        const brain: Reopenable = { ...made, close: async () => { left.delete(brain); await made.close(); } };
        left.add(brain);
        return brain;
      };
    });
    afterAll(async () => { for (const brain of [...left]) await brain.close(); });
    for (const [name, firstWrite] of [
      ['a stored row deleted afterwards (the restore case)', async (engine: BrainEngine) => {
        await operationsByName['put_page']!.handler(sqlCtx(engine), { slug: 'notes/stored', content: PAGE });
        await engine.executeRaw('DELETE FROM persistence_local_writers');
      }],
      ['a refused first write', async (engine: BrainEngine) => {
        await expect(operationsByName['put_page']!.handler(sqlCtx(refusingStore(engine, sql => sql.includes(REQUEST_INSERT))), { slug: 'notes/refused', content: PAGE }))
          .rejects.toMatchObject({ code: 'engine_capability_missing' });
      }],
    ] as Array<[string, (engine: BrainEngine) => Promise<void>]>) test(`${name}, read by a new process, refuses with master's permission_denied`, async () => {
      const brain = await open();
      const home = mkdtempSync(join(tmpdir(), 'gbrain-c1-lw1-1a-'));
      try {
        await withEnv({ GBRAIN_HOME: home, GBRAIN_BRAIN_ID: 'host', GBRAIN_SOURCE: undefined, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
          await firstWrite(brain.engine);
          const local = JSON.parse(readFileSync(join(home, '.gbrain', 'persistence', `${await brain.engine.readPersistenceBrainId()}.cli.json`), 'utf8')) as LocalRegistration;
          const next = await brain.reopen();
          expect(await next.listLocalWriters({ before: null, limit: 100 })).toEqual([]);
          const stored = await denial(() => verifyLocalWriter(next, local, false, true));
          expect(stored).toMatchObject(MASTER_DENIAL(local.id));
          expect(await denial(() => readLocalWriter(next, 'cli'))).toEqual(stored);
          expect(await next.listLocalWriters({ before: null, limit: 100 })).toEqual([]);
        });
      } finally { await brain.close(); rmSync(home, { recursive: true, force: true }); }
    }, 120_000);
  });
});

/** The statement that records an admitted request (persistence/journal.ts), inside the admission transaction. */
const REQUEST_INSERT = 'INSERT INTO persistence_requests';
/** The write paths that call initializeLocalPersistence and admit through the journal, as the operation handlers run them. */
/** The refusal code each surface reports (memory verbs report a store refusal as `unavailable`, persistence/verb-errors.ts). */
const WRITES: Array<[string, (ctx: OperationContext) => Promise<unknown>, string]> = [
  ['put_page', ctx => operationsByName['put_page']!.handler(ctx, { slug: 'notes/refused-in-tx', content: PAGE }), 'engine_capability_missing'],
  ['put_pages', ctx => operationsByName['put_pages']!.handler(ctx, { request_id: randomUUID(), pages: [{ slug: 'notes/batch-a', content: PAGE }, { slug: 'notes/batch-b', content: PAGE }] }), 'engine_capability_missing'],
  ['remember', ctx => operationsByName['remember']!.handler(ctx, { fact: 'Alice example prefers tea', provenance: 'notes', entity: 'people/alice-example', source_id: 'default', request_id: randomUUID() }), 'unavailable'],
];
function sqlCtx(engine: BrainEngine): OperationContext {
  return { engine, config: {}, logger: { info() {}, warn() {}, error() {} }, dryRun: false, remote: false, sourceId: 'default' } as unknown as OperationContext;
}
/**
 * Test-only refusing store: a Proxy whose executeRaw refuses the statements `refuse` matches, as a Rust brain refuses a
 * raw statement it does not serve. Transactions opened through it hand their callback the same Proxy over the
 * transaction handle, so a refusal can land inside the admission transaction. No product code is changed.
 */
function refusingStore(engine: BrainEngine, refuse: (sql: string) => boolean, methods: string[] = []): BrainEngine {
  return new Proxy(engine, { get(target, key) {
    if (typeof key === 'string' && methods.includes(key)) return () => Promise.reject(capabilityMissing('raw_sql', key));
    if (key === 'executeRaw') return (sql: string, params?: unknown[]) => refuse(sql)
      ? Promise.reject(capabilityMissing('raw_sql', 'executeRaw'))
      : target.executeRaw(sql, params);
    if (key === 'transaction') return (fn: (tx: BrainEngine) => Promise<unknown>, ...rest: unknown[]) =>
      (target.transaction as (...a: unknown[]) => Promise<unknown>)((tx: BrainEngine) => fn(refusingStore(tx, refuse, methods)), ...rest);
    const value = Reflect.get(target, key); return typeof value === 'function' ? value.bind(target) : value;
  } }) as unknown as BrainEngine;
}
