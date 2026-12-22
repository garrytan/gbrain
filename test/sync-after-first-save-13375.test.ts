/**
 * #13375: on a PGLite brain with managed writing off, the first save claims its folder and `gbrain sync` must keep working.
 *
 * Protects: after a save, hand edits, adds, deletes and renames in the folder still reach the brain, again and again; a
 * save and a sync never run in the folder at once, so neither is lost; a save that a crash cut in half is finished before
 * sync reads the folder; a source inside the claimed folder syncs too; a mass delete is still withheld; automatic sync
 * does not skip the folder; a claim a person made still refuses, doctor names it, and the printed release works right
 * after a save.
 * Fails when: sync refuses the folder with writer_coordinator_required, imports while a save is publishing, or deletes or
 * reverts a saved page.
 * Seams: the brain is opened in-process with managed writing switched off, as an upgraded brain has it; the save is the
 * real put_page operation; the crash is a killed child process. PGLite only: a Postgres save never claims by itself, and
 * persistence-preactivation-claim.test.ts holds the Postgres refusal.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { checkClaimedFolderSync } from '../src/commands/doctor/checks/claimed-folder-sync.ts';
import { performSync } from '../src/commands/sync.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { operations } from '../src/core/operations.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { writerAdminState } from '../src/core/persistence/admin-intent.ts';
import { runPersistenceAdministration } from '../src/core/persistence/administration.ts';
import { installFaultHook } from '../src/core/persistence/fault-points.ts';
import { acquireWorktree, getWorktreeBinding } from '../src/core/persistence/ownership.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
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

  test('a save cut in half by a crash is finished before sync reads the folder', async () => {
    const home = mkdtempSync(join(tmpdir(), 'gbrain-first-save-crash-'));
    const src = resolve(import.meta.dir, '..', 'src');
    try {
      const dir = join(home, 'notes'), db = join(home, 'db'); mkdirSync(dir);
      writeFileSync(join(dir, 'kept.md'), page('Kept', 'Kept text.'));
      const git = (...args: string[]) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { stdio: 'pipe' });
      git('init', '-q', '-b', 'main'); git('add', '-A'); git('commit', '-qm', 'seed');
      const script = join(home, 'crash.ts');
      writeFileSync(script, `
        const { PGLiteEngine } = await import(${JSON.stringify(join(src, 'core/pglite-engine.ts'))});
        const { operations } = await import(${JSON.stringify(join(src, 'core/operations.ts'))});
        const { performSync } = await import(${JSON.stringify(join(src, 'commands/sync.ts'))});
        const { installFaultHook } = await import(${JSON.stringify(join(src, 'core/persistence/fault-points.ts'))});
        const engine = new PGLiteEngine(); await engine.connect({ database_path: ${JSON.stringify(db)} }); await engine.initSchema();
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
        } finally { await disposePersistenceConsumer(engine); await close(); }
      });
    } finally { rmSync(home, { recursive: true, force: true }); }
  }, TIMEOUT);

  test('automatic sync and doctor treat a claim gbrain made as synced, and one a person made as refused until released', () => brain({ git: true }, async b => {
    const { engine, dir } = b;
    await sync(b);
    await put(engine, 'notes/saved', page('Saved', 'Saved by put.'));
    expect([...await loadActivationPendingSourceIds(engine)]).toEqual([]);
    expect((await checkClaimedFolderSync(engine)).status).toBe('ok');

    await runPersistenceAdministration(engine, 'writer_claim', { source_id: 'default', path: dir, admin_intent: 'writer_claim', expected_state: await writerAdminState(engine) });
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
    const released = await runPersistenceAdministration(engine, 'writer_deactivate',
      { admin_intent: argv[argv.indexOf('--admin-intent') + 1], expected_state: argv[argv.indexOf('--expected-state') + 1] }, context(engine).config);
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
