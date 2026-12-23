/**
 * #13375: on a PGLite brain with managed writing off, the first save claims its folder and `gbrain sync` must keep working.
 *
 * Protects: after a save, hand edits, adds, deletes and renames in the folder still reach the brain, again and again; a
 * save and a sync never run in the folder at once, so neither is lost; a save that a crash cut in half is finished before
 * sync reads the folder; a source inside the claimed folder syncs too; a mass delete is still withheld; automatic sync
 * does not skip the folder; a claim a person made still refuses, doctor names it, and the printed release works right
 * after a save; under a claim nothing explains, what sync deletes outlives the automatic purge.
 * Fails when: sync refuses the folder with writer_coordinator_required, imports while a save is publishing, or deletes or
 * reverts a saved page.
 * Seams: the brain is opened in-process with managed writing switched off, as an upgraded brain has it; the save is the
 * real put_page operation; the crash is a killed child process. PGLite only: a Postgres save never claims by itself, and
 * persistence-preactivation-claim.test.ts holds the Postgres refusal.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { AsyncLocalStorage } from 'node:async_hooks';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { checkClaimedFolderSync } from '../src/commands/doctor/checks/claimed-folder-sync.ts';
import { runSetPath } from '../src/commands/sources-set-path.ts';
import { performSync } from '../src/commands/sync.ts';
import { deleteConnectorPage, type ConnectorPublishCtx } from '../src/core/connectors/api-source.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { deletePageByRelPath, type GoogleSyncDeps, type GoogleSyncSummary } from '../src/core/google/sweep-shared.ts';
import { operations } from '../src/core/operations.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { writerAdminState } from '../src/core/persistence/admin-intent.ts';
import { runPersistenceAdministration } from '../src/core/persistence/administration.ts';
import { CLAIM_ORIGINS_KEY } from '../src/core/persistence/claim-origins.ts';
import { installFaultHook } from '../src/core/persistence/fault-points.ts';
import { tryAcquireNativeLock } from '../src/core/persistence/native-lock.ts';
import { acquireWorktree, getWorktreeBinding } from '../src/core/persistence/ownership.ts';
import { purgeDeletedPagesCoordinated } from '../src/core/persistence/purge-deleted.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { keepingDeletions, SYNC_DELETE_TOMBSTONE_OP } from '../src/core/persistence/sync-delete-tombstones.ts';
import { SOURCE_DELETE_TOMBSTONE_OP } from '../src/core/persistence/source-delete-hold.ts';
import { loadActivationPendingSourceIds } from '../src/core/sync-policy.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { withEnv } from './helpers/with-env.ts';

const TIMEOUT = 120_000;
const page = (title: string, body: string) => `---\ntype: note\ntitle: ${title}\n---\n\n# ${title}\n\n${body}\n`;

interface Brain { engine: BrainEngine; ctx: OperationContext; dir: string; home: string; git: (...args: string[]) => void }

const context = (engine: BrainEngine, sourceId = 'default'): OperationContext => ({ engine, sourceId, remote: false, dryRun: false,
  config: { engine: 'pglite', embedding_disabled: true }, logger: { info() {}, warn() {}, error() {} } } as unknown as OperationContext);
const put = async (engine: BrainEngine, slug: string, content: string, sourceId = 'default') => {
  const current = await engine.readPageSnapshot(slug, { sourceId });
  return await operations.find(op => op.name === 'put_page')!.handler(context(engine, sourceId), { slug, content, request_id: randomUUID(),
    ...(current ? { expected_revision: current.revision } : {}) }) as { state?: string; persistence?: { state?: string } };
};
const text = async (engine: BrainEngine, slug: string, sourceId = 'default') => (await engine.getPage(slug, { sourceId }))?.compiled_truth ?? null;

async function brain(opts: { git: boolean; databasePath?: boolean }, run: (brain: Brain) => Promise<void>): Promise<void> {
  const home = mkdtempSync(join(tmpdir(), 'gbrain-first-save-'));
  try {
    await withEnv({ GBRAIN_HOME: home, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
      const { engine, close } = await isolatedSharedSkillsEngine(undefined, opts.databasePath ? join(home, 'db') : undefined);
      try {
        const dir = join(home, 'notes'); mkdirSync(join(dir, 'people'), { recursive: true });
        for (const name of ['alice', 'bob', 'carol', 'dan']) writeFileSync(join(dir, 'people', `${name}-example.md`), page(`${name} Example`, `${name} notes.`));
        const git = (...args: string[]) => { if (opts.git) execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { stdio: 'pipe' }); };
        git('init', '-q', '-b', 'main'); git('add', '-A'); git('commit', '-qm', 'seed');
        await engine.executeRaw("UPDATE sources SET local_path=$1 WHERE id='default'", [dir]);
        await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
        await run({ engine, ctx: context(engine), dir, home, git });
      } finally { await disposePersistenceConsumer(engine); await close(); }
    });
  } finally { rmSync(home, { recursive: true, force: true }); }
}
const sync = (b: Pick<Brain, 'engine' | 'dir'>, extra: Record<string, unknown> = {}) =>
  performSync(b.engine, { sourceId: 'default', repoPath: b.dir, noPull: true, noEmbed: true, noExtract: true, ...extra });
const commit = (b: Brain) => { b.git('add', '-A', 'people'); b.git('commit', '-qm', 'edit'); };
const claimed = async (engine: BrainEngine) => await getWorktreeBinding(engine, 'default') !== null;

/** A brain whose process was killed after a save wrote its file and before it recorded the page. */
async function crashed(run: (crash: { engine: BrainEngine; dir: string; git: (...args: string[]) => void; open: () => Promise<unknown[]> }) => Promise<void>): Promise<void> {
  const home = mkdtempSync(join(tmpdir(), 'gbrain-first-save-crash-'));
  const src = resolve(import.meta.dir, '..', 'src');
  try {
    const dir = join(home, 'notes'), db = join(home, 'db'); mkdirSync(dir);
    writeFileSync(join(dir, 'kept.md'), page('Kept', 'Kept text.'));
    const git = (...args: string[]) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { stdio: 'pipe' });
    git('init', '-q', '-b', 'main'); git('add', '-A'); git('commit', '-qm', 'seed');
    const script = join(home, 'crash.ts');
    writeFileSync(script, `
      const { createEngine } = await import(${JSON.stringify(join(src, 'core/engine-factory.ts'))});
      const { operations } = await import(${JSON.stringify(join(src, 'core/operations.ts'))});
      const { performSync } = await import(${JSON.stringify(join(src, 'commands/sync.ts'))});
      const { installFaultHook } = await import(${JSON.stringify(join(src, 'core/persistence/fault-points.ts'))});
      const config = { engine: 'pglite', database_path: ${JSON.stringify(db)} }; const engine = await createEngine(config); await engine.connect(config); await engine.initSchema();
      await engine.executeRaw("UPDATE sources SET local_path=$1 WHERE id='default'", [${JSON.stringify(dir)}]);
      await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
      await performSync(engine, { sourceId: 'default', repoPath: ${JSON.stringify(dir)}, noPull: true, noEmbed: true, noExtract: true });
      const ctx = { engine, sourceId: 'default', remote: false, dryRun: false, config: { engine: 'pglite', embedding_disabled: true }, logger: { info() {}, warn() {}, error() {} } };
      const put = operations.find(op => op.name === 'put_page');
      await put.handler(ctx, { slug: 'saved', content: ${JSON.stringify(page('Saved', 'First text.'))}, request_id: crypto.randomUUID() });
      const revision = (await engine.readPageSnapshot('saved', { sourceId: 'default' })).revision;
      installFaultHook(async point => { if (point === 'publication:after_publication') process.kill(process.pid, 'SIGKILL'); });
      await put.handler(ctx, { slug: 'saved', content: ${JSON.stringify(page('Saved', 'Second text.'))}, expected_revision: revision, request_id: crypto.randomUUID() });
    `);
    const crashed = spawnSync('bun', ['run', script], { env: { ...process.env, GBRAIN_HOME: home, DATABASE_URL: '', GBRAIN_DATABASE_URL: '' }, encoding: 'utf8', timeout: 90_000 });
    expect(crashed.signal).toBe('SIGKILL');
    expect(readFileSync(join(dir, 'saved.md'), 'utf8')).toContain('Second text.');
    await withEnv({ GBRAIN_HOME: home, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
      const { engine, close } = await isolatedSharedSkillsEngine(undefined, db);
      try {
        const open = () => engine.executeRaw("SELECT id FROM persistence_requests WHERE recovery IS NOT NULL");
        expect(await open()).toHaveLength(1);
        await run({ engine, dir, git, open });
        } finally { await disposePersistenceConsumer(engine); await close(); }
      });
    } finally { rmSync(home, { recursive: true, force: true }); }
}
const claimByPerson = async (engine: BrainEngine, dir: string, sourceId = 'default') => runPersistenceAdministration(engine, 'writer_claim',
  { source_id: sourceId, path: dir, admin_intent: 'writer_claim', expected_state: await writerAdminState(engine) });
/** Runs the printed `gbrain sources writer deactivate` with exactly its arguments. */
const release = (engine: BrainEngine, argv: string[]) => runPersistenceAdministration(engine, 'writer_deactivate',
  { admin_intent: argv[argv.indexOf('--admin-intent') + 1], expected_state: argv[argv.indexOf('--expected-state') + 1] }, context(engine).config);

afterEach(() => installFaultHook(undefined));

describe('sync after the first save on a brain with managed writing off (#13375)', () => {
  test('edits, adds, deletes and renames in a Git folder reach the brain after every save, and saves keep working', () => brain({ git: true }, async b => {
    const { engine, dir } = b;
    await sync(b);
    await put(engine, 'notes/saved', page('Saved', 'Saved by put.'));
    expect(await claimed(engine)).toBe(true);
    writeFileSync(join(dir, 'people', 'alice-example.md'), page('alice Example', 'Edited by hand.'));
    writeFileSync(join(dir, 'people', 'erin-example.md'), page('erin Example', 'Added by hand.'));
    rmSync(join(dir, 'people', 'bob-example.md'));
    renameSync(join(dir, 'people', 'carol-example.md'), join(dir, 'people', 'caroline-example.md'));
    commit(b);
    await sync(b);
    expect(await text(engine, 'people/alice-example')).toContain('Edited by hand.');
    expect(await text(engine, 'people/erin-example')).toContain('Added by hand.');
    expect(await text(engine, 'people/bob-example')).toBeNull();
    expect(await text(engine, 'people/carol-example')).toBeNull();
    expect(await text(engine, 'people/caroline-example')).toContain('carol notes.');

    await put(engine, 'people/alice-example', page('alice Example', 'Saved over the hand edit.'));
    expect(readFileSync(join(dir, 'people', 'alice-example.md'), 'utf8')).toContain('Saved over the hand edit.');
    writeFileSync(join(dir, 'people', 'dan-example.md'), page('dan Example', 'Edited later.'));
    commit(b);
    await sync(b);
    await sync(b, { full: true });
    expect(await text(engine, 'people/dan-example')).toContain('Edited later.');
    expect(await text(engine, 'people/alice-example')).toContain('Saved over the hand edit.');
    // The saved page was never committed to Git: a full sync keeps it, in the brain and on disk.
    expect(await text(engine, 'notes/saved')).toContain('Saved by put.');
    expect(readFileSync(join(dir, 'notes', 'saved.md'), 'utf8')).toContain('Saved by put.');
  }), TIMEOUT);

  test('a named folder without Git syncs after a save', () => brain({ git: false }, async b => {
    const { engine } = b, dir = join(b.home, 'plain'); mkdirSync(dir);
    writeFileSync(join(dir, 'alice-example.md'), page('alice Example', 'alice notes.'));
    await engine.executeRaw("INSERT INTO sources (id, name, local_path) VALUES ('mynotes', 'mynotes', $1)", [dir]);
    const syncNamed = () => performSync(engine, { sourceId: 'mynotes', noPull: true, noEmbed: true, noExtract: true });
    await syncNamed();
    await put(engine, 'saved', page('Saved', 'Saved by put.'), 'mynotes');
    expect(await getWorktreeBinding(engine, 'mynotes')).not.toBeNull();
    writeFileSync(join(dir, 'alice-example.md'), page('alice Example', 'Edited by hand.'));
    await syncNamed();
    expect(await text(engine, 'alice-example', 'mynotes')).toContain('Edited by hand.');
    expect(await text(engine, 'saved', 'mynotes')).toContain('Saved by put.');
    await put(engine, 'alice-example', page('alice Example', 'Saved over the hand edit.'), 'mynotes');
    await syncNamed();
    expect(await text(engine, 'alice-example', 'mynotes')).toContain('Saved over the hand edit.');
  }), TIMEOUT);

  test('sync waits for a save that is publishing, and keeps what it saved', () => brain({ git: true }, async b => {
    const { engine, dir } = b;
    await sync(b);
    await put(engine, 'notes/saved', page('Saved', 'First text.'));
    b.git('add', '-A'); writeFileSync(join(dir, 'people', 'dan-example.md'), page('dan Example', 'Edited by hand.')); commit(b);
    const reached = Promise.withResolvers<void>(), go = Promise.withResolvers<void>();
    installFaultHook(async point => { if (point === 'publication:prepared') { reached.resolve(); await go.promise; } });
    const saving = put(engine, 'notes/saved', page('Saved', 'Second text.'));
    await reached.promise;
    let done = false;
    const syncing = sync(b, { full: true }).finally(() => { done = true; });
    await Bun.sleep(1500);
    expect(done).toBe(false);
    expect(await text(engine, 'people/dan-example')).toContain('dan notes.');
    go.resolve();
    await Promise.all([saving, syncing]);
    expect(await text(engine, 'notes/saved')).toContain('Second text.');
    expect(readFileSync(join(dir, 'notes', 'saved.md'), 'utf8')).toContain('Second text.');
    expect(await text(engine, 'people/dan-example')).toContain('Edited by hand.');
  }), TIMEOUT);

  test('a save made while sync runs waits for it and is kept', () => brain({ git: true }, async b => {
    const { engine, dir } = b;
    await sync(b);
    await put(engine, 'notes/saved', page('Saved', 'First text.'));
    writeFileSync(join(dir, 'people', 'dan-example.md'), page('dan Example', 'Edited by hand.')); commit(b);
    let saving: Promise<unknown> | undefined, duringSync = '';
    const listRoots = engine.listSourceLocalPaths.bind(engine);
    engine.listSourceLocalPaths = async () => {
      if (!saving) {
        saving = put(engine, 'notes/saved', page('Saved', 'Second text.'));
        await Bun.sleep(1000);
        duringSync = readFileSync(join(dir, 'notes', 'saved.md'), 'utf8');
      }
      return listRoots();
    };
    await sync(b, { full: true });
    engine.listSourceLocalPaths = listRoots;
    expect(duringSync).toContain('First text.');
    await saving;
    expect(await text(engine, 'notes/saved')).toContain('Second text.');
    expect(readFileSync(join(dir, 'notes', 'saved.md'), 'utf8')).toContain('Second text.');
    expect(await text(engine, 'people/dan-example')).toContain('Edited by hand.');
  }), TIMEOUT);

  test('a folder another process keeps busy is not synced, and the next sync works', () => brain({ git: true }, async b => {
    await sync(b);
    await put(b.engine, 'notes/saved', page('Saved', 'Saved by put.'));
    await disposePersistenceConsumer(b.engine);
    writeFileSync(join(b.dir, 'people', 'dan-example.md'), page('dan Example', 'Edited by hand.')); commit(b);
    const held = await acquireWorktree((await getWorktreeBinding(b.engine, 'default'))!, 5000);
    try { await expect(sync(b)).rejects.toThrow('is still saving in'); } finally { await held!.release(); }
    expect(await text(b.engine, 'people/dan-example')).toContain('dan notes.');
    await sync(b);
    expect(await text(b.engine, 'people/dan-example')).toContain('Edited by hand.');
  }), TIMEOUT);

  test('a mass delete found after months without a sync is withheld while the edits are imported', () => brain({ git: true }, async b => {
    const { engine, dir } = b;
    for (let i = 0; i < 30; i++) writeFileSync(join(dir, 'people', `bulk-${i}.md`), page(`Bulk ${i}`, `Bulk note ${i}.`));
    commit(b);
    await sync(b);
    await put(engine, 'notes/saved', page('Saved', 'Saved by put.'));
    for (let i = 0; i < 25; i++) rmSync(join(dir, 'people', `bulk-${i}.md`));
    writeFileSync(join(dir, 'people', 'alice-example.md'), page('alice Example', 'Edited by hand.'));
    writeFileSync(join(dir, 'people', 'bulk-29.md'), page('Bulk 29', 'Edited in bulk.'));
    await sync(b, { workingTree: true });
    expect(await text(engine, 'people/alice-example')).toContain('Edited by hand.');
    expect(await text(engine, 'people/bulk-29')).toContain('Edited in bulk.');
    expect(await text(engine, 'people/bulk-0')).toContain('Bulk note 0.');
  }), TIMEOUT);

  test('a second source inside the claimed folder syncs', () => brain({ git: true }, async b => {
    const { engine, dir } = b;
    await sync(b);
    await put(engine, 'notes/saved', page('Saved', 'Saved by put.'));
    const inner = join(dir, 'work'); mkdirSync(inner);
    writeFileSync(join(inner, 'plan.md'), page('Plan', 'Inner plan.'));
    b.git('add', '-A', 'work'); b.git('commit', '-qm', 'work');
    await engine.executeRaw("INSERT INTO sources (id, name, local_path) VALUES ('work', 'work', $1)", [inner]);
    await performSync(engine, { sourceId: 'work', repoPath: inner, noPull: true, noEmbed: true, noExtract: true });
    const pages = await engine.listPages({ sourceId: 'work', limit: 10 });
    expect(pages.map(row => row.title)).toEqual(['Plan']);
  }), TIMEOUT);

  test('a save cut in half by a crash is finished before sync reads the folder', () => crashed(async ({ engine, dir, git, open }) => {
    writeFileSync(join(dir, 'kept.md'), page('Kept', 'Edited by hand.')); git('add', 'kept.md'); git('commit', '-qm', 'edit');
    await sync({ engine, dir }, { full: true });
    expect(await open()).toHaveLength(0);
    expect(await text(engine, 'kept')).toContain('Edited by hand.');
    // The page and its file agree whichever half the recovery kept, and the interrupted save still lands.
    const file = readFileSync(join(dir, 'saved.md'), 'utf8'), stored = await text(engine, 'saved');
    expect(['First text.', 'Second text.'].filter(line => file.includes(line))).toEqual(['First text.', 'Second text.'].filter(line => stored!.includes(line)));
    await put(engine, 'another', page('Another', 'Later save.'));
    for (let i = 0; i < 100 && !(await text(engine, 'saved'))!.includes('Second text.'); i++) await Bun.sleep(100);
    expect(await text(engine, 'saved')).toContain('Second text.');
    expect(readFileSync(join(dir, 'saved.md'), 'utf8')).toContain('Second text.');
  }), TIMEOUT);

  test('a half-finished save whose file changed since keeps sync out until the user chose a version', () => crashed(async ({ engine, dir, git, open }) => {
    const published = readFileSync(join(dir, 'saved.md'));
    writeFileSync(join(dir, 'saved.md'), page('Saved', 'Edited after the crash.'));
    writeFileSync(join(dir, 'kept.md'), page('Kept', 'Edited by hand.')); git('add', '-A'); git('commit', '-qm', 'edit');
    const refusal = await sync({ engine, dir }, { full: true }).then(() => null, error => error);
    expect(refusal).toMatchObject({ code: 'recovery_required', fix: { argv: ['gbrain', 'repair', 'stuck-recovery', '--source', 'default'] } });
    expect(await text(engine, 'saved')).toContain('First text.');
    expect(await text(engine, 'kept')).toContain('Kept text.');
    // Putting the file back is one of the two ways out; sync then finishes the save by itself and goes on.
    writeFileSync(join(dir, 'saved.md'), published);
    await sync({ engine, dir }, { full: true });
    expect(await open()).toHaveLength(0);
    expect(await text(engine, 'kept')).toContain('Edited by hand.');
  }), TIMEOUT);

  test('a half-finished save is not written into a different folder at the same path', () => crashed(async ({ engine, dir, open }) => {
    rmSync(dir, { recursive: true }); mkdirSync(dir);
    writeFileSync(join(dir, 'saved.md'), page('Saved', 'Second text.'));
    await expect(sync({ engine, dir }, { full: true })).rejects.toMatchObject({ code: 'writer_coordinator_required' });
    expect(readFileSync(join(dir, 'saved.md'), 'utf8')).toBe(page('Saved', 'Second text.'));
    expect(await open()).toHaveLength(1);
  }), TIMEOUT);

  test('a first save waits for a sync that started before the folder was claimed, and is kept', () => brain({ git: true }, async b => {
    const { engine, dir } = b;
    await sync(b);
    writeFileSync(join(dir, 'people', 'dan-example.md'), page('dan Example', 'Edited by hand.')); commit(b);
    const revision = (await engine.readPageSnapshot('people/dan-example', { sourceId: 'default' }))!.revision;
    let started = false, saving: Promise<unknown> | undefined, during = '';
    const outside = AsyncLocalStorage.snapshot();
    const getConfig = engine.getConfig;
    // The sync reads settings while it holds the folder: the save starts there.
    engine.getConfig = async function (this: BrainEngine, key) {
      if (this === engine && !started && (await engine.executeRaw("SELECT 1 FROM gbrain_cycle_locks WHERE id LIKE 'gbrain-fs:%'")).length && !started) {
        started = true;
        saving = outside(() => operations.find(op => op.name === 'put_page')!.handler(context(engine), { slug: 'people/dan-example', content: page('dan Example', 'Saved during the sync.'), expected_revision: revision, request_id: randomUUID() }) as Promise<unknown>);
        saving.catch(() => {});
        await Bun.sleep(1000);
        during = `${await claimed(engine)} ${readFileSync(join(dir, 'people', 'dan-example.md'), 'utf8')}`;
      }
      return getConfig.call(this, key);
    };
    await sync(b, { full: true });
    engine.getConfig = getConfig;
    expect(during).toStartWith('false ');
    expect(during).toContain('Edited by hand.');
    // The save named the text from before the hand edit, so it is refused as stale: neither side overwrote the other.
    await expect(saving).rejects.toMatchObject({ writeError: 'revision_conflict' });
    expect(await claimed(engine)).toBe(true);
    expect(await text(engine, 'people/dan-example')).toContain('Edited by hand.');
    expect(readFileSync(join(dir, 'people', 'dan-example.md'), 'utf8')).toContain('Edited by hand.');
    await put(engine, 'people/dan-example', page('dan Example', 'Saved after the sync.'));
    await sync(b, { full: true });
    expect(await text(engine, 'people/dan-example')).toContain('Saved after the sync.');
  }), TIMEOUT);

  test('a folder claimed while sync was starting is synced under its writer lock', () => brain({ git: true }, async b => {
    const { engine, dir } = b;
    await sync(b);
    writeFileSync(join(dir, 'people', 'dan-example.md'), page('dan Example', 'Edited by hand.')); commit(b);
    const listRoots = engine.listSourceLocalPaths.bind(engine);
    let started = false, busy: unknown;
    engine.listSourceLocalPaths = async () => {
      if (!started) { started = true; await put(engine, 'notes/saved', page('Saved', 'Saved by put.')); }
      return listRoots();
    };
    const getConfig = engine.getConfig;
    engine.getConfig = async function (this: BrainEngine, key) {
      const binding = this === engine && busy === undefined && started && await getWorktreeBinding(engine, 'default');
      if (binding && (await engine.executeRaw("SELECT 1 FROM gbrain_cycle_locks WHERE id LIKE 'gbrain-sync:%'")).length) {
        const lock = await tryAcquireNativeLock(binding.coordination_path!); busy = lock === null; await lock?.release();
      }
      return getConfig.call(this, key);
    };
    await sync(b, { full: true });
    Object.assign(engine, { listSourceLocalPaths: listRoots, getConfig });
    expect(busy).toBe(true);
    expect(await text(engine, 'notes/saved')).toContain('Saved by put.');
    expect(await text(engine, 'people/dan-example')).toContain('Edited by hand.');
  }), TIMEOUT);

  test('a different folder at the claimed path is refused by name, and the printed release makes it sync', () => brain({ git: true }, async b => {
    const { engine, dir } = b;
    await sync(b);
    await put(engine, 'notes/saved', page('Saved', 'Saved by put.'));
    for (let i = 0; i < 100 && (await engine.executeRaw("SELECT 1 FROM persistence_effects WHERE state<>'committed'")).length; i++) await Bun.sleep(100);
    await disposePersistenceConsumer(engine);
    rmSync(dir, { recursive: true }); mkdirSync(join(dir, 'people'), { recursive: true });
    writeFileSync(join(dir, 'people', 'alice-example.md'), page('alice Example', 'From another folder.'));
    b.git('init', '-q', '-b', 'main'); b.git('add', '-A'); b.git('commit', '-qm', 'other');
    const refusal = await sync(b).then(() => null, error => error);
    expect(refusal).toMatchObject({ code: 'writer_coordinator_required' });
    expect(await text(engine, 'people/alice-example')).toContain('alice notes.');
    expect([...await loadActivationPendingSourceIds(engine)]).toEqual(['default']);
    expect((await checkClaimedFolderSync(engine)).details).toMatchObject({ folders: [{ source_id: 'default', reason: 'folder_replaced' }] });
    await release(engine, refusal.fix.argv);
    await sync(b, { full: true });
    expect(await text(engine, 'people/alice-example')).toContain('From another folder.');
  }), TIMEOUT);

  test('a claim from before claims were recorded syncs when a save made it, and refuses when nothing shows who did', () => brain({ git: true }, async b => {
    const { engine, dir } = b;
    const edited = async (body: string) => { writeFileSync(join(dir, 'people', 'alice-example.md'), page('alice Example', body)); commit(b); };
    await sync(b);
    await claimByPerson(engine, dir);
    await engine.unsetConfig(CLAIM_ORIGINS_KEY);
    await edited('First edit.');
    const refusal = await sync(b).then(() => null, error => error);
    expect(refusal).toMatchObject({ code: 'writer_coordinator_required' });
    expect((await checkClaimedFolderSync(engine)).details).toMatchObject({ folders: [{ reason: 'claim_origin_unknown' }] });
    await release(engine, refusal.fix.argv);

    await put(engine, 'notes/saved', page('Saved', 'Saved by put.'));
    await engine.unsetConfig(CLAIM_ORIGINS_KEY);
    await sync(b);
    expect(await text(engine, 'people/alice-example')).toContain('First edit.');

    // A record that can't be read never opens a folder, and a later claim doesn't overwrite it.
    await engine.setConfig(CLAIM_ORIGINS_KEY, '{"broken');
    await claimByPerson(engine, dir);
    expect(await engine.getConfig(CLAIM_ORIGINS_KEY)).toBe('{"broken');
    await edited('Second edit.');
    await expect(sync(b)).rejects.toMatchObject({ code: 'writer_coordinator_required' });
  }), TIMEOUT);

  test('a person\'s claim from before claims were recorded keeps refusing when a save followed it in the same minute', () => brain({ git: true }, async b => {
    const { engine, dir } = b;
    await sync(b);
    await claimByPerson(engine, dir);
    await Bun.sleep(1_000); // The save is a new process, which has to start and open the brain first.
    await put(engine, 'notes/saved', page('Saved', 'Saved by put.'));
    await engine.unsetConfig(CLAIM_ORIGINS_KEY);
    writeFileSync(join(dir, 'people', 'alice-example.md'), page('alice Example', 'alice edited.')); commit(b);
    await expect(sync(b)).rejects.toMatchObject({ code: 'writer_coordinator_required' });
    expect(await text(engine, 'people/alice-example')).toContain('alice notes.');
    expect((await checkClaimedFolderSync(engine)).details).toMatchObject({ folders: [{ source_id: 'default', reason: 'claim_origin_unknown' }] });
  }), TIMEOUT);

  test('a save\'s claim of a folder does not speak for another source claimed in it before claims were recorded', () => brain({ git: true }, async b => {
    const { engine, dir } = b;
    const inner = join(dir, 'work'); mkdirSync(inner);
    writeFileSync(join(inner, 'plan.md'), page('Plan', 'Inner plan.')); b.git('add', '-A'); b.git('commit', '-qm', 'inner');
    await sync(b);
    const syncInner = () => performSync(engine, { sourceId: 'work', repoPath: inner, noPull: true, noEmbed: true, noExtract: true });
    await engine.executeRaw("INSERT INTO sources (id, name, local_path) VALUES ('work', 'work', $1)", [inner]);
    await syncInner();
    await put(engine, 'notes/saved', page('Saved', 'Saved by put.'));
    await claimByPerson(engine, inner, 'work');
    await engine.unsetConfig(CLAIM_ORIGINS_KEY);
    writeFileSync(join(inner, 'plan.md'), page('Plan', 'Edited plan.')); b.git('add', '-A'); b.git('commit', '-qm', 'edit');
    await expect(syncInner()).rejects.toMatchObject({ code: 'writer_coordinator_required' });
    expect(await text(engine, 'plan', 'work')).toContain('Inner plan.');
    expect((await checkClaimedFolderSync(engine)).details).toMatchObject({ folders: [{ source_id: 'work', reason: 'claim_origin_unknown' }] });
    await sync(b);
  }), TIMEOUT);

  const purgeAfter73Hours = async (engine: BrainEngine) => {
    await engine.executeRaw("UPDATE pages SET deleted_at = deleted_at - interval '73 hours' WHERE deleted_at IS NOT NULL");
    await engine.executeRaw(`UPDATE op_checkpoints c SET completed_keys = jsonb_set(c.completed_keys, '{0,deleted_at}', to_jsonb(p.deleted_at)) FROM pages p
      WHERE c.op IN ($1, $2) AND p.id::text = c.fingerprint AND p.deleted_at IS NOT NULL`, [SYNC_DELETE_TOMBSTONE_OP, SOURCE_DELETE_TOMBSTONE_OP]);
    return purgeDeletedPagesCoordinated(engine, 72, { automatic: true });
  };

  test('the automatic purge keeps what sync deleted under a claim no record explains, with its saved versions', () => brain({ git: true }, async b => {
    const { engine, dir } = b;
    await sync(b);
    const deleteFiles = async (...names: string[]) => { for (const name of names) rmSync(join(dir, 'people', `${name}-example.md`)); commit(b); await sync(b); };
    const purge = () => purgeAfter73Hours(engine);
    await put(engine, 'people/bob-example', page('bob Example', 'Text that was saved but never committed.'));
    await put(engine, 'people/bob-example', page('bob Example', 'Later text.'));
    // An older gbrain kept no trace of this claim: the save above had already claimed the folder.
    await claimByPerson(engine, dir);
    await engine.unsetConfig(CLAIM_ORIGINS_KEY);
    await deleteFiles('bob', 'carol');
    const kept = await purge();
    expect(kept.slugs).toEqual([]);
    expect(kept.blocked.map(row => [row.slug, row.code]).sort()).toEqual([['people/bob-example', 'sync_delete_unreviewed'], ['people/carol-example', 'sync_delete_unreviewed']]);
    await engine.restorePage('people/bob-example', { sourceId: 'default' });
    expect(await text(engine, 'people/bob-example')).toContain('Later text.');
    expect((await engine.getVersions('people/bob-example', { sourceId: 'default' })).some(version => version.compiled_truth.includes('never committed'))).toBe(true);

    // A claim recorded as a save's: the usual 72 hours apply again.
    await engine.setConfig(CLAIM_ORIGINS_KEY, JSON.stringify({ [(await getWorktreeBinding(engine, 'default'))!.source_incarnation]: 'save' }));
    await deleteFiles('dan');
    expect((await purge()).slugs).toEqual(['people/dan-example']);
  }), TIMEOUT);

  test('the automatic purge keeps what sync deleted under a claim no record explains when another page has the same text', () => brain({ git: true }, async b => {
    const { engine, dir } = b;
    await sync(b);
    await put(engine, 'people/bob-example', page('bob Example', 'Text that was saved but never committed.'));
    await put(engine, 'people/bob-example', page('bob Example', 'Later text.'));
    await claimByPerson(engine, dir);
    await engine.unsetConfig(CLAIM_ORIGINS_KEY);
    const file = (name: string) => join(dir, 'people', `${name}-example.md`);
    writeFileSync(file('robert'), readFileSync(file('bob'))); commit(b); await sync(b);
    rmSync(file('bob')); commit(b); await sync(b);
    const hashes = await engine.executeRaw<{ content_hash: string }>("SELECT DISTINCT content_hash FROM pages WHERE slug IN ('people/bob-example','people/robert-example')");
    expect(hashes).toHaveLength(1);
    const kept = await purgeAfter73Hours(engine);
    expect(kept.slugs).toEqual([]);
    expect(kept.blocked.map(row => [row.slug, row.code])).toEqual([['people/bob-example', 'sync_delete_unreviewed']]);
    expect((await engine.getVersions('people/bob-example', { sourceId: 'default' })).some(version => version.compiled_truth.includes('never committed'))).toBe(true);
  }), TIMEOUT);

  test('the automatic purge keeps what sync deleted under a claim no record explains after its folder is gone and the source points elsewhere', () => brain({ git: true }, async b => {
    const { engine, dir, home } = b;
    await sync(b);
    await put(engine, 'people/bob-example', page('bob Example', 'Saved text.'));
    await claimByPerson(engine, dir);
    await engine.unsetConfig(CLAIM_ORIGINS_KEY);
    await disposePersistenceConsumer(engine);
    const moved = join(home, 'moved');
    execFileSync('git', ['clone', '-q', dir, moved], { stdio: 'pipe' });
    rmSync(dir, { recursive: true });
    await runSetPath(engine, ['default', moved]);
    rmSync(join(moved, 'people', 'carol-example.md'));
    execFileSync('git', ['-C', moved, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qam', 'edit'], { stdio: 'pipe' });
    await sync({ engine, dir: moved });
    expect(await engine.getPage('people/carol-example', { sourceId: 'default' })).toBeNull();
    const kept = await purgeAfter73Hours(engine);
    expect(kept.slugs).toEqual([]);
    expect(kept.blocked.map(row => [row.slug, row.code])).toContainEqual(['people/carol-example', 'sync_delete_unreviewed']);
    await engine.restorePage('people/carol-example', { sourceId: 'default' });
    expect(await text(engine, 'people/carol-example')).toContain('carol notes.');
  }), TIMEOUT);

  test('the automatic purge keeps what sync deleted when a claimed folder no record explains inside the synced one is gone', () => brain({ git: true }, async b => {
    const { engine, dir } = b;
    await sync(b);
    const people = join(dir, 'people');
    execFileSync('git', ['init', '-q', '-b', 'main', people], { stdio: 'pipe' });
    await engine.executeRaw("INSERT INTO sources (id, name, local_path) VALUES ('people', 'people', $1)", [people]);
    await put(engine, 'saved', page('Saved', 'Saved text.'), 'people');
    await claimByPerson(engine, people, 'people');
    await engine.unsetConfig(CLAIM_ORIGINS_KEY);
    await disposePersistenceConsumer(engine);
    rmSync(people, { recursive: true });
    mkdirSync(join(dir, 'notes')); writeFileSync(join(dir, 'notes', 'kept.md'), page('Kept', 'Kept.'));
    b.git('add', '-A'); b.git('commit', '-qm', 'edit');
    await sync(b);
    expect(await engine.getPage('people/carol-example', { sourceId: 'default' })).toBeNull();
    expect((await purgeAfter73Hours(engine)).slugs).toEqual([]);
  }), TIMEOUT);

  test('a connector keeps what it deletes under a claim no record explains, and hides as before under a recorded one', () => brain({ git: true }, async b => {
    const { engine, home } = b;
    const dir = join(home, 'widgets'); mkdirSync(dir);
    await engine.executeRaw("INSERT INTO sources (id, name, local_path) VALUES ('widgets', 'widgets', $1)", [dir]);
    // Older versions let a save claim a connector's folder.
    for (const number of [1, 2]) await put(engine, `gh/acme-example/widgets/${number}`, page(`Widget ${number}`, `Saved text ${number}.`), 'widgets');
    await engine.executeRaw(`UPDATE sources SET config=$1::text::jsonb WHERE id='widgets'`,
      [JSON.stringify({ kind: 'github', gh_token_env: 'GH_TOKEN', gh_scope: 'repos', gh_repos: 'acme-example/widgets' })]);
    await claimByPerson(engine, dir, 'widgets');
    await engine.unsetConfig(CLAIM_ORIGINS_KEY);
    await disposePersistenceConsumer(engine);
    const gone = (number: number) => withEnv({ GH_TOKEN: 'test-token' }, () => performSync(engine, { sourceId: 'widgets', noEmbed: true, noExtract: true,
      githubItem: { repo: 'acme-example/widgets', number, kind: 'issue', deleted: true } }));
    expect((await gone(1)).deleted).toBe(1);
    expect(await engine.getPage('gh/acme-example/widgets/1', { sourceId: 'widgets' })).toBeNull();
    const kept = await purgeAfter73Hours(engine);
    expect(kept.slugs).toEqual([]);
    expect(kept.blocked.map(row => [row.slug, row.code])).toEqual([['gh/acme-example/widgets/1', 'sync_delete_unreviewed']]);
    await engine.restorePage('gh/acme-example/widgets/1', { sourceId: 'widgets' });
    expect(await text(engine, 'gh/acme-example/widgets/1', 'widgets')).toContain('Saved text 1.');

    await engine.setConfig(CLAIM_ORIGINS_KEY, JSON.stringify({ [(await getWorktreeBinding(engine, 'widgets'))!.source_incarnation]: 'save' }));
    expect((await gone(2)).deleted).toBe(1);
    // #13632: a page the user saved himself is hidden and held for that alone; nothing asks to review the sync.
    expect(await engine.getPage('gh/acme-example/widgets/2', { sourceId: 'widgets' })).toBeNull();
    const held = await purgeAfter73Hours(engine);
    expect([held.slugs, held.blocked]).toEqual([[], []]);
    expect(await engine.executeRaw("SELECT slug FROM pages WHERE source_id='widgets' AND deleted_at IS NOT NULL")).toEqual([{ slug: 'gh/acme-example/widgets/2' }]);
  }), TIMEOUT);

  test('every other connector delete keeps its pages the same way', () => brain({ git: true }, async b => {
    const { engine, home } = b;
    const slugs = ['calendar/event-one', 'meetings/meeting-one', 'contacts/contact-one'];
    for (const slug of slugs) {
      await put(engine, slug, page(slug, 'Saved text.'));
      await engine.executeRaw('UPDATE pages SET source_path=$1 WHERE slug=$2', [`${slug}.md`, slug]);
    }
    const ctx = { engine, sourceId: 'default', managed: null, summary: { factsRetired: 0, deleted: 0 }, label: 'Meetings', tag: 'meetings', record: 'database', dir: null } as unknown as ConnectorPublishCtx;
    await keepingDeletions(true, async () => {
      await deletePageByRelPath({ engine, sourceId: 'default', managed: null, cfg: { dir: home } } as unknown as GoogleSyncDeps, 'calendar/event-one.md', { deleted: 0 } as GoogleSyncSummary);
      await deleteConnectorPage(ctx, 'meetings/meeting-one.md', 'remove', 'gone');
      await deleteConnectorPage(ctx, 'contacts/contact-one.md', 'remove', 'gone');
    });
    const kept = await purgeAfter73Hours(engine);
    expect(kept.slugs).toEqual([]);
    expect(kept.blocked.map(row => row.slug).sort()).toEqual([...slugs].sort());
  }), TIMEOUT);

  test('a claimed folder that cannot be read does not stop another source', () => brain({ git: true }, async b => {
    const { engine, dir, home } = b;
    await sync(b);
    const other = join(home, 'volume', 'other'); mkdirSync(other, { recursive: true });
    await engine.executeRaw("INSERT INTO sources (id, name, local_path) VALUES ('other', 'other', $1)", [other]);
    await put(engine, 'saved', page('Saved', 'Saved text.'), 'other');
    await disposePersistenceConsumer(engine);
    rmSync(join(home, 'volume'), { recursive: true }); writeFileSync(join(home, 'volume'), 'a file');
    writeFileSync(join(dir, 'people', 'alice-example.md'), page('alice Example', 'Edited by hand.')); commit(b);
    await sync(b);
    expect(await text(engine, 'people/alice-example')).toContain('Edited by hand.');
  }), TIMEOUT);

  test('a release reviewed before a person claimed the folder does not undo that claim', () => brain({ git: true }, async b => {
    const { engine, dir } = b;
    await sync(b);
    await put(engine, 'notes/saved', page('Saved', 'Saved by put.'));
    const reviewed = await writerAdminState(engine);
    await claimByPerson(engine, dir);
    await expect(runPersistenceAdministration(engine, 'writer_deactivate', { admin_intent: 'writer_deactivate', expected_state: reviewed }, context(engine).config))
      .rejects.toMatchObject({ code: 'writer_admin_state_changed' });
    await expect(sync(b)).rejects.toMatchObject({ code: 'writer_coordinator_required' });
  }), TIMEOUT);

  test('automatic sync and doctor treat a claim gbrain made as synced, and one a person made as refused until released', () => brain({ git: true }, async b => {
    const { engine, dir } = b;
    await sync(b);
    await put(engine, 'notes/saved', page('Saved', 'Saved by put.'));
    expect([...await loadActivationPendingSourceIds(engine)]).toEqual([]);
    expect((await checkClaimedFolderSync(engine)).status).toBe('ok');

    await claimByPerson(engine, dir);
    expect([...await loadActivationPendingSourceIds(engine)]).toEqual(['default']);
    const refusal = await sync(b).then(() => null, error => error);
    expect(refusal).toMatchObject({ code: 'writer_coordinator_required' });
    const check = await checkClaimedFolderSync(engine);
    expect(check).toMatchObject({ status: 'warn', details: { refused: 1, folders: [{ source_id: 'default', reason: 'claimed_on_purpose' }] } });
    expect(check.message).toContain('default');

    // The printed command, run as printed right after a save that left work queued.
    await put(engine, 'notes/saved', page('Saved', 'Saved again.'));
    await disposePersistenceConsumer(engine);
    const argv = (refusal.fix.argv as string[]);
    expect((check.fix as { argv: string[] }).argv).toEqual(argv);
    await engine.executeRaw("UPDATE persistence_effects SET state='queued' WHERE id=(SELECT max(id) FROM persistence_effects)");
    expect(await engine.executeRaw("SELECT id FROM persistence_effects WHERE state='queued'")).not.toHaveLength(0);
    const released = await release(engine, argv);
    expect(released).toMatchObject({ mode: 'classic', blockers: [], pre_activation_claims: [{ source_id: 'default' }] });
    writeFileSync(join(dir, 'people', 'alice-example.md'), page('alice Example', 'Edited by hand.')); commit(b);
    await sync(b);
    expect(await text(engine, 'people/alice-example')).toContain('Edited by hand.');

    // A save claims the folder again, by itself this time, so it keeps syncing.
    await put(engine, 'notes/saved', page('Saved', 'Saved once more.'));
    expect(await claimed(engine)).toBe(true);
    writeFileSync(join(dir, 'people', 'alice-example.md'), page('alice Example', 'Edited twice.')); commit(b);
    await sync(b);
    expect(await text(engine, 'people/alice-example')).toContain('Edited twice.');
    expect(existsSync(join(dir, 'notes', 'saved.md'))).toBe(true);
  }), TIMEOUT);
});
