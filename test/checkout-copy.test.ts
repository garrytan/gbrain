/**
 * #7671: a brain whose folder was copied, restored, moved or cloned again. Before, every such folder refused all writes
 * (`recovery_required`), and a save handed in then was gone; a home at a new path opened a new, empty database instead.
 *
 * Protects:
 * - the next write works by itself when the folder agrees with the database and no other computer can be writing: a copy
 *   at the same path, a fresh clone, a renamed folder, a home at a new path, for a local caller and for a remote token;
 * - the harm the ownership records exist for: on a shared Postgres a copied home on another computer still writes nothing,
 *   and an older, unrelated or foreign-stamped folder is never adopted by itself on either engine;
 * - each refusal says that nothing was saved and names one command, which puts it right without losing a page.
 * Seams: an activated brain with one plain or Git source; the folder is replaced on disk between two writes. PGLite
 * always, Postgres when DATABASE_URL is set.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import type { AuthInfo } from '../src/core/ops/contract.ts';
import { loadConfig } from '../src/core/config.ts';
import { GBrainOAuthProvider } from '../src/core/oauth-provider.ts';
import { performManagedSync } from '../src/core/persistence/sync-run.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { claimWorktree, getWorktreeBinding } from '../src/core/persistence/ownership.ts';
import { PHYSICAL_ROOT_MARKER, physicalRootReservationPath } from '../src/core/persistence/physical-root-record.ts';
import { registerLocalWriter } from '../src/core/persistence/identity.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { runManagedSourceLifecycle } from '../src/core/persistence/source-lifecycle.ts';
import { sqlQueryForEngine } from '../src/core/sql-query.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { parseRescopeTokenArgs, rescopeLegacyToken } from '../src/core/grants/legacy-token.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { withEnv } from './helpers/with-env.ts';
import { testBackends } from './helpers/test-backends.ts';

const readJson = (path: string) => JSON.parse(readFileSync(path, 'utf8'));
const writeJson = (path: string, value: unknown) => writeFileSync(path, JSON.stringify(value), { mode: 0o600 });
const page = (body: string) => `---\ntype: note\ntitle: Example\n---\n\n${body}\n`;
const git = (root: string, ...args: string[]) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();
const inode = (path: string) => statSync(path, { bigint: true }).ino.toString();

for (const kind of testBackends()) describe(`saving after a brain's folder was copied, restored, moved or cloned (${kind})`, () => {
  const directory = realpathSync.native(mkdtempSync(join(tmpdir(), 'gbrain-checkout-copy-')));
  let engine: BrainEngine, close: (() => Promise<void>) | undefined;
  beforeAll(async () => {
    if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); }
  }, 120_000);
  afterAll(async () => {
    await withEnv({ GBRAIN_HOME: directory }, () => disposePersistenceConsumer(engine));
    if (close) await close(); else await engine.disconnect();
    rmSync(directory, { recursive: true, force: true });
  });

  interface Fixture { home: string; root: string; source: string; auth: AuthInfo }
  async function fixture(run: (f: Fixture) => Promise<void>, opts: { git?: boolean } = {}): Promise<void> {
    const home = join(directory, randomUUID()), root = join(home, 'notes'), source = `copy-${randomUUID().slice(0, 8)}`;
    mkdirSync(root, { recursive: true });
    if (opts.git) {
      writeFileSync(join(root, 'readme.md'), page('Readme.'));
      git(root, 'init', '-q', '-b', 'main'); git(root, 'config', 'user.name', 'Example'); git(root, 'config', 'user.email', 'example@example.invalid');
      git(root, 'config', 'commit.gpgsign', 'false'); git(root, 'add', '-A'); git(root, 'commit', '-qm', 'init');
    }
    await withEnv({ GBRAIN_HOME: home, GBRAIN_BRAIN_ID: 'host', GBRAIN_SOURCE: undefined, OPENAI_API_KEY: undefined, ANTHROPIC_API_KEY: undefined }, async () => {
      await disposePersistenceConsumer(engine);
      await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
      await engine.executeRaw('INSERT INTO sources(id,name,local_path) VALUES($1,$1,$2)', [source, root]);
      await claimWorktree(engine, source, root);
      await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
      await registerLocalWriter(engine, 'cli');
      const minted = await mintLegacyToken(engine, { name: `bot-${source}`, scopes: ['read', 'write'], takesHolders: ['world'] });
      await rescopeLegacyToken(engine, parseRescopeTokenArgs([`bot-${source}`, '--sources', source, '--private-pages', 'granted-sources']));
      const provider = new GBrainOAuthProvider({ sql: sqlQueryForEngine(engine), transaction: fn => engine.transaction(tx => fn(sqlQueryForEngine(tx))) });
      const auth = await provider.verifyAccessToken(minted.token) as unknown as AuthInfo;
      try { await run({ home, root, source, auth }); } finally { await disposePersistenceConsumer(engine); }
    });
  }
  /** One write as an agent over HTTP sends it: `remote: true`, a token of this source only. */
  async function call(f: Fixture, op: string, args: Record<string, unknown>) {
    const out = await dispatchToolCall(engine, op, args, { remote: true, transport: 'http', sourceId: f.source, auth: f.auth });
    const text = (out.content[0] as { text: string }).text;
    return { isError: out.isError === true, text, body: JSON.parse(text) as Record<string, any> };
  }
  const revisionOf = async (f: Fixture, slug: string) => (await call(f, 'get_page', { slug })).body.revision as string;
  const save = (f: Fixture, slug: string, body = `${slug} body.`) => call(f, 'put_page', { slug, content: page(body) });
  async function expectSaved(f: Fixture, slug: string, root = f.root): Promise<void> {
    const out = await save(f, slug);
    expect({ slug, error: out.body.error ?? null, state: out.body.state }).toEqual({ slug, error: null, state: 'committed' });
    expect(readFileSync(join(root, `${slug}.md`), 'utf8')).toContain(`${slug} body.`);
    expect((await call(f, 'get_page', { slug })).body.compiled_truth).toContain(`${slug} body.`);
  }
  /** Nothing in the folder or the database, the reason, and the one command. */
  async function expectRefused(f: Fixture, slug: string): Promise<void> {
    const out = await save(f, slug);
    expect({ isError: out.isError, code: out.body.code, detail: out.body.detail }).toEqual({ isError: true, code: 'recovery_required', detail: 'physical_root_directory_changed' });
    expect(out.body.suggestion).toStartWith('Nothing was saved.');
    expect(out.body.fix).toMatchObject({ argv: ['gbrain', 'sources', 'set-path', f.source], next: 'tell_user_to_run', actor: 'user' });
    expect(out.text).not.toContain(f.root);
    expect(existsSync(join(f.root, `${slug}.md`))).toBe(false);
    expect((await call(f, 'get_page', { slug })).body.error).toBe('page_not_found');
  }
  const confirm = (f: Fixture, path?: string) => runManagedSourceLifecycle(engine, { operation: 'rebind', sourceId: f.source, ...(path ? { path } : {}) });
  /** The folder is deleted and a copy of `from` put in its place. */
  async function replaceFolder(f: Fixture, from = f.root): Promise<void> {
    await disposePersistenceConsumer(engine);
    const next = `${f.root}.next`;
    cpSync(from, next, { recursive: true });
    const before = inode(f.root);
    rmSync(f.root, { recursive: true }); renameSync(next, f.root);
    expect(inode(f.root)).not.toBe(before);
  }

  test('a copy at the same path: the next save works and the records name the new folder', () => fixture(async f => {
    await expectSaved(f, 'notes/before');
    await replaceFolder(f);
    await expectSaved(f, 'notes/after');
    expect(readJson(join(f.root, PHYSICAL_ROOT_MARKER)).inode).toBe(inode(f.root));
    expect(readJson(physicalRootReservationPath(f.root)).initialInode).toBe(inode(f.root));
    const remembered = await call(f, 'remember', { fact: 'The example uses the blue plan.', provenance: 'example, 2026-01-01', entity: 'notes/before' });
    expect({ error: remembered.body.error ?? null }).toEqual({ error: null });
  }), 60_000);

  test('a fresh clone at the same path: the next save works without the ownership stamp', () => fixture(async f => {
    await performManagedSync(engine, { sourceId: f.source, noPull: true, noEmbed: true, noExtract: true });
    await disposePersistenceConsumer(engine);
    const next = `${f.root}.next`;
    git(f.home, 'clone', '-q', f.root, next);
    rmSync(f.root, { recursive: true }); renameSync(next, f.root);
    expect(existsSync(join(f.root, PHYSICAL_ROOT_MARKER))).toBe(false);
    await expectSaved(f, 'notes/after');
    expect(readJson(join(f.root, PHYSICAL_ROOT_MARKER)).inode).toBe(inode(f.root));
  }, { git: true }), 60_000);

  test('a renamed folder: the next save goes to its new place and nothing appears at the old one', () => fixture(async f => {
    await expectSaved(f, 'notes/before');
    const moved = join(f.home, 'renamed'), worktree = (await getWorktreeBinding(engine, f.source))!.worktree_id;
    await disposePersistenceConsumer(engine);
    renameSync(f.root, moved);
    await expectSaved(f, 'notes/after', moved);
    expect(existsSync(f.root)).toBe(false);
    expect(await getWorktreeBinding(engine, f.source)).toMatchObject({ worktree_id: worktree, local_path: moved });
  }), 60_000);

  test('two copies of a renamed folder: which one is right is a question, so nothing is written until set-path answers it', () => fixture(async f => {
    await expectSaved(f, 'notes/before');
    const moved = join(f.home, 'renamed'), other = join(f.home, 'other');
    await disposePersistenceConsumer(engine);
    renameSync(f.root, moved); cpSync(moved, other, { recursive: true });
    const out = await save(f, 'notes/after');
    expect({ isError: out.isError, code: out.body.code, detail: out.body.detail }).toEqual({ isError: true, code: 'recovery_required', detail: 'source_checkout_missing' });
    expect(out.body.fix.argv).toEqual(['gbrain', 'sources', 'set-path', f.source, '<folder>']);
    for (const folder of [f.root, moved, other]) expect(existsSync(join(folder, 'notes/after.md'))).toBe(false);
    expect(await confirm(f, moved)).toMatchObject({ local_path: moved, folder_check: { agrees: true } });
    await expectSaved(f, 'notes/after', moved);
    expect(existsSync(join(other, 'notes/after.md'))).toBe(false);
  }), 60_000);

  test('a home at a new path: the next save goes to the folder that moved with it', () => fixture(async f => {
    await expectSaved(f, 'notes/before');
    await disposePersistenceConsumer(engine);
    const home = `${f.home}-new`;
    renameSync(f.home, home);
    await withEnv({ GBRAIN_HOME: home }, async () => {
      await expectSaved(f, 'notes/after', join(home, 'notes'));
      const binding = (await getWorktreeBinding(engine, f.source))!;
      expect(binding.local_path).toBe(join(home, 'notes'));
      expect(binding.coordination_path!.startsWith(join(home, '.gbrain'))).toBe(true);
      await disposePersistenceConsumer(engine);
    });
    expect(existsSync(f.home)).toBe(false);
  }), 60_000);

  test('a copied home on another computer: a shared Postgres is never written by itself, a PGLite copy is its own brain', () => fixture(async f => {
    await expectSaved(f, 'notes/before');
    await replaceFolder(f);
    const identity = join(f.home, '.gbrain', 'persistence', 'host.json'), minted = readJson(identity);
    for (const machine_id of ['0'.repeat(32), null]) {
      writeJson(identity, { ...minted, minted_under: { ...minted.minted_under, machine_id } });
      if (kind === 'pglite') continue;
      await expectRefused(f, 'notes/other-computer');
      expect(readJson(join(f.root, PHYSICAL_ROOT_MARKER)).inode).not.toBe(inode(f.root));
    }
    if (kind === 'postgres') expect(await confirm(f)).toMatchObject({ folder_check: { agrees: true } });
    await expectSaved(f, 'notes/after');
  }), 60_000);

  test('another live process of this host id under another boot: a shared Postgres is not adopted', () => fixture(async f => {
    if (kind === 'pglite') return;
    await expectSaved(f, 'notes/before');
    await replaceFolder(f);
    const host = readJson(join(f.home, '.gbrain', 'persistence', 'host.json')).id as string;
    await engine.executeRaw(`INSERT INTO persistence_consumers(host_id,pid,nonce,kind,mode,host_json_path,persistence_home,version,boot_id)
      VALUES($1::uuid,4242,'other-computer','serve','full','/example/host.json','/example','0.0.0.0','another-boot')`, [host]);
    await expectRefused(f, 'notes/two-computers');
    await engine.executeRaw("DELETE FROM persistence_consumers WHERE nonce='other-computer'");
    await expectSaved(f, 'notes/after');
  }), 60_000);

  test('an older folder under a newer database: refused, and the one command loses no page, plain and full sync included', () => fixture(async f => {
    await expectSaved(f, 'notes/kept');
    const old = join(f.home, 'backup');
    cpSync(f.root, old, { recursive: true });
    await expectSaved(f, 'notes/newer');
    await replaceFolder(f, old);
    await expectRefused(f, 'notes/refused');
    const refused = await call(f, 'remember', { fact: 'The example uses the red plan.', provenance: 'example, 2026-01-02', entity: 'notes/kept' });
    expect(refused).toMatchObject({ isError: true, body: { code: 'unavailable', detail: 'physical_root_directory_changed', fix: { argv: ['gbrain', 'sources', 'set-path', f.source] } } });
    expect(refused.body.suggestion).toStartWith('Nothing was saved.');
    expect(readFileSync(join(f.root, 'notes/kept.md'), 'utf8')).toBe(readFileSync(join(old, 'notes/kept.md'), 'utf8'));

    expect(await confirm(f)).toMatchObject({ local_path: f.root, folder_check: { agrees: false, first_difference: 'the file of page notes/newer is missing from it' } });
    await expectSaved(f, 'notes/after');
    for (const full of [false, true]) await performManagedSync(engine, { sourceId: f.source, noPull: true, noEmbed: true, noExtract: true, full }).catch(() => undefined);
    for (const slug of ['notes/kept', 'notes/newer', 'notes/after']) expect((await call(f, 'get_page', { slug })).body.compiled_truth).toContain(`${slug} body.`);
  }), 90_000);

  test('an older text of the page saved last is not adopted, even when many pages carry a newer date', () => fixture(async f => {
    await expectSaved(f, 'notes/changed');
    const old = join(f.home, 'backup');
    cpSync(f.root, old, { recursive: true });
    const changed = await call(f, 'put_page', { slug: 'notes/changed', content: page('The newer text.'), expected_revision: await revisionOf(f, 'notes/changed') });
    expect(changed.body.error ?? null).toBeNull();
    await disposePersistenceConsumer(engine);
    await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
    await engine.executeRaw(`INSERT INTO pages(source_id,slug,type,title,compiled_truth,updated_at) SELECT $1,'dated/'||n,'note','Dated','Dated.',now()+interval '1 day' FROM generate_series(1,120) n`, [f.source]);
    await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
    await replaceFolder(f, old);
    await expectRefused(f, 'notes/refused');
    expect(await confirm(f)).toMatchObject({ folder_check: { agrees: false } });
    expect((await call(f, 'get_page', { slug: 'notes/changed' })).body.compiled_truth).toContain('The newer text.');
  }), 60_000);

  test('a folder that brings a deleted page back is not adopted', () => fixture(async f => {
    await expectSaved(f, 'notes/kept'); await expectSaved(f, 'notes/deleted');
    const old = join(f.home, 'backup');
    cpSync(f.root, old, { recursive: true });
    expect((await call(f, 'delete_page', { slug: 'notes/deleted', expected_revision: await revisionOf(f, 'notes/deleted') })).body.error ?? null).toBeNull();
    await replaceFolder(f, old);
    await expectRefused(f, 'notes/refused');
  }), 60_000);

  test('a stamp another computer wrote into this folder (a synced folder) is never replaced by itself', () => fixture(async f => {
    await expectSaved(f, 'notes/before');
    await disposePersistenceConsumer(engine);
    const marker = join(f.root, PHYSICAL_ROOT_MARKER), stamp = readJson(marker);
    const foreign = { ...stamp, inode: (BigInt(stamp.inode) + 7n).toString(), birth: (BigInt(stamp.birth) + 5_000_000_000n).toString() };
    writeJson(marker, foreign);
    await expectRefused(f, 'notes/refused');
    expect(readJson(marker)).toEqual(foreign);
  }), 60_000);

  test('an unrelated folder without ownership records and with nothing to compare is not adopted', () => fixture(async f => {
    await disposePersistenceConsumer(engine);
    rmSync(f.root, { recursive: true }); mkdirSync(join(f.home, 'decoy')); mkdirSync(f.root);
    writeFileSync(join(f.root, 'unrelated.md'), 'Another project.\n');
    await expectRefused(f, 'notes/refused');
    expect(existsSync(join(f.root, PHYSICAL_ROOT_MARKER))).toBe(false);
  }), 60_000);
});

describe('a brain home copied to another path', () => {
  test('the config that still names the old database path opens the database beside it, never a new empty one', async () => {
    const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'gbrain-config-moved-')));
    try {
      const config = join(home, '.gbrain', 'config.json'), beside = join(home, '.gbrain', 'brain.pglite'), gone = join(home, 'old-home', '.gbrain', 'brain.pglite');
      mkdirSync(beside, { recursive: true });
      await withEnv({ GBRAIN_HOME: home, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, () => {
        const opened = (recorded: string) => { writeJson(config, { engine: 'pglite', database_path: recorded }); return loadConfig()?.database_path; };
        expect(opened(gone)).toBe(beside);
        mkdirSync(gone, { recursive: true });
        expect(opened(gone)).toBe(gone);
        const elsewhere = join(home, 'elsewhere', 'other.pglite');
        expect(opened(elsewhere)).toBe(elsewhere);
        expect(dirname(beside)).toBe(join(home, '.gbrain'));
      });
    } finally { rmSync(home, { recursive: true, force: true }); }
  });
});
