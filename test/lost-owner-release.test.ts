/**
 * #13854: a managed source publishes only through the computer that owns its folder, so a brain whose computer was lost,
 * or whose database was restored on a new one, accepted saves and never finished them.
 * `sources writer release --lost-owner <host-id>` is the user saying that computer is gone: its folders are let go, the
 * saves that waited are finished, and any computer can save. Each case runs on PGLite and, with DATABASE_URL, Postgres.
 */
import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import postgres from '#postgres';
import type { Check } from '../src/commands/doctor.ts';
import { runExport } from '../src/commands/export.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { runPersistenceAdministration } from '../src/core/persistence/administration.ts';
import { writerAdminState } from '../src/core/persistence/admin-intent.ts';
import { localHostId } from '../src/core/persistence/identity.ts';
import { claimWorktree } from '../src/core/persistence/ownership.ts';
import { submitPageMutation } from '../src/core/persistence/page-mutations.ts';
import { declarePersistenceProtocol } from '../src/core/persistence/protocol.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { runPersistenceEffects } from '../src/core/persistence/effects.ts';
import { runCli } from './helpers/cli-spawn.ts';
import { assertSafeE2eDatabaseUrl } from './helpers/db-guard.ts';
import { managedBrain, type ManagedBrain } from './helpers/managed-brain.ts';
import { testBackends } from './helpers/test-backends.ts';
import { waitFor } from './helpers/wait-for.ts';
import { put } from './helpers/wave-fixture.ts';

const DATABASE_URL = process.env.DATABASE_URL;
type Row = Record<string, any>;
const release = async (engine: BrainEngine, params: Record<string, unknown>) => runPersistenceAdministration(engine, 'writer_release',
  params.dry_run ? params : { admin_intent: 'writer_release', expected_state: await writerAdminState(engine), ...params }) as Promise<Row>;
const protocol = (engine: BrainEngine, sql: string, params: unknown[] = []) =>
  engine.transaction(async tx => { await declarePersistenceProtocol(tx); await tx.executeRaw(sql, params); });
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd, stdio: 'pipe' }).toString();
const body = async (engine: BrainEngine, slug: string) => (await engine.getPage(slug, { sourceId: 'default' }))?.compiled_truth;

const settled = (engine: BrainEngine) => waitFor(async () => {
  await runPersistenceEffects(engine, { engine: engine.kind }, { hostId: localHostId(), limit: 10 });
  return !(await engine.executeRaw("SELECT 1 FROM persistence_effects WHERE state IN ('queued','running')")).length;
}, { label: 'effects settled' });

/** The folder now belongs to a computer that is not this one. */
async function loseComputer({ engine }: ManagedBrain): Promise<string> {
  await disposePersistenceConsumer(engine);
  const lost = randomUUID();
  await protocol(engine, 'UPDATE persistence_worktrees SET owner_host_id=$1::uuid', [lost]);
  await protocol(engine, 'UPDATE persistence_host_bindings SET host_id=$1::uuid', [lost]);
  return lost;
}

for (const backend of testBackends()) {
  const databaseUrl = backend === 'postgres' ? DATABASE_URL : undefined;
  const brain = (name: string, run: (brain: ManagedBrain) => Promise<void>, setup?: (root: string) => void) =>
    test(name, () => managedBrain(run, { databaseUrl, ...setup ? { setup: ({ root }) => setup(root) } : {} }), 180_000);

  describe(`writer release --lost-owner (${backend})`, () => {
    brain('finishes the saves that waited for the lost computer and lets go of its folder', async lab => {
      const { engine, ctx, root } = lab;
      await put(ctx, 'notes/one', 'Body.');
      await settled(engine);
      await engine.setConfig('sync.repo_path', root);
      const lost = await loseComputer(lab);
      // It was cut off in the Git work of its last note, and in the middle of the next one.
      await protocol(engine, "UPDATE persistence_effects SET state='running', execution_token=gen_random_uuid(), claim_expires_at=now()-interval '1 minute' WHERE kind='git'");
      await expect(put({ ...ctx, writeWaitMs: 1 }, 'notes/cut', 'Saved while the computer was gone.')).rejects.toMatchObject({ code: 'write_pending' });
      await expect(put({ ...ctx, writeWaitMs: 1 }, 'notes/waits', 'Also saved.')).rejects.toMatchObject({ code: 'write_pending' });
      await protocol(engine, "UPDATE persistence_requests SET state='running', publication_started=true, execution_token=gen_random_uuid(), claim_expires_at=now()-interval '1 minute' WHERE slug='notes/cut'");

      const before = await writerAdminState(engine);
      const preview = await release(engine, { dry_run: true, lost_owner: lost });
      expect(preview).toMatchObject({ released: false, lost_owner: lost, sources: [{ id: 'default' }], saves: 2, imports: 0, uncommitted: 1, uncommitted_pages: ['default:notes/one'] });
      expect(preview.pages.sort()).toEqual(['default:notes/cut', 'default:notes/waits']);
      expect(preview.apply_command).toBe(`gbrain sources writer release --lost-owner ${lost} --admin-intent writer_release --expected-state ${before}`);
      expect(await writerAdminState(engine)).toBe(before);

      expect(await release(engine, { lost_owner: lost })).toMatchObject({ released: true, finished: 2, unfinished: [] });
      expect(await body(engine, 'notes/cut')).toContain('Saved while the computer was gone.');
      expect(await body(engine, 'notes/waits')).toContain('Also saved.');
      expect(await body(engine, 'notes/one')).toContain('Body.');
      expect(await engine.executeRaw("SELECT local_path FROM sources WHERE id='default'")).toEqual([{ local_path: null }]);
      expect(await engine.getConfig('sync.repo_path')).toBeNull();
      expect(await engine.executeRaw('SELECT enabled FROM persistence_brain')).toEqual([{ enabled: true }]);
      await put(ctx, 'notes/two', 'Written from the new computer.');
      expect(await body(engine, 'notes/two')).toContain('Written from the new computer.');
      await settled(engine);
      expect(await engine.executeRaw("SELECT key FROM persistence_counters WHERE outstanding_count<>0 OR intent_bytes<>0 OR recovery_bytes<>0")).toEqual([]);
      // Nothing is held for that computer any more.
      await expect(release(engine, { lost_owner: lost })).rejects.toMatchObject({ code: 'invalid_params' });
    });

    brain('refuses this computer, an unknown one, one that is running, and a state that was not reviewed', async lab => {
      const { engine, ctx } = lab;
      await put(ctx, 'notes/one', 'Body.');
      await settled(engine);
      await expect(release(engine, { dry_run: true })).rejects.toMatchObject({ code: 'invalid_params' });
      await expect(release(engine, { lost_owner: localHostId() })).rejects.toMatchObject({ code: 'invalid_params', message: expect.stringContaining('the computer you are on') });
      const lost = await loseComputer(lab);
      await expect(release(engine, { lost_owner: randomUUID() })).rejects.toMatchObject({ code: 'invalid_params' });
      await engine.executeRaw(`INSERT INTO persistence_consumers(host_id,pid,nonce,kind,mode,host_json_path,persistence_home,version) VALUES($1::uuid,1,'n','serve','full','/example/host.json','/example','0.0.0')`, [lost]);
      await expect(release(engine, { lost_owner: lost })).rejects.toMatchObject({ code: 'owner_unavailable', message: expect.stringContaining('is running gbrain now') });
      await engine.executeRaw('DELETE FROM persistence_consumers WHERE host_id=$1::uuid', [lost]);
      await protocol(engine, "UPDATE persistence_effects SET state='running', execution_token=gen_random_uuid(), claim_expires_at=now()+interval '1 minute' WHERE kind='git'");
      await expect(release(engine, { lost_owner: lost })).rejects.toMatchObject({ code: 'owner_unavailable' });
      await protocol(engine, "UPDATE persistence_effects SET state='committed', execution_token=NULL, claim_expires_at=NULL WHERE kind='git'");
      await expect(release(engine, { lost_owner: lost, expected_state: 'an-older-state' })).rejects.toThrow();
      expect(await engine.executeRaw('SELECT owner_host_id::text AS host FROM persistence_worktrees')).toEqual([{ host: lost }]);
    });

    brain('a page saved before its folder is connected can still be edited, and no save writes it into the folder', async lab => {
      const { engine, ctx, root } = lab;
      await put(ctx, 'notes/kept', 'Kept.');
      await put(ctx, 'notes/deleted', 'Its file goes in a commit.');
      await settled(engine);
      git(root, 'add', '-A');
      git(root, 'commit', '-q', '-m', 'the notes');
      const lost = await loseComputer(lab);
      await release(engine, { lost_owner: lost });
      for (const slug of ['notes/new', 'people/alice-example', 'notes/deleted']) await save(ctx, slug, `First text of ${slug}.`);
      // A brain from before files were recorded: the page names no file, and a commit removed the one it had.
      await protocol(engine, "UPDATE pages SET source_path=NULL WHERE slug='notes/deleted'");
      const folder = join(root, '..', 'restored');
      git(root, 'clone', '-q', root, folder);
      git(folder, 'rm', '-q', 'notes/deleted.md');
      git(folder, 'commit', '-q', '-m', 'remove one');
      await settled(engine);
      await claimWorktree(engine, 'default', folder, undefined, await writerAdminState(engine));

      for (const slug of ['notes/new', 'people/alice-example']) {
        for (const text of ['Second text.', 'Third text.']) await save(ctx, slug, text);
        expect(await body(engine, slug)).toContain('Third text.');
        expect(existsSync(join(folder, `${slug}.md`))).toBe(false); // it may be a page kept out of the folder on purpose
        expect(await engine.executeRaw('SELECT source_path FROM pages WHERE slug=$1', [slug])).toEqual([{ source_path: null }]);
      }
      await expect(save(ctx, 'notes/deleted', 'Second text.')).rejects.toMatchObject({ code: 'source_changed', message: expect.stringContaining('was removed outside') });
    }, root => { git(root, 'init', '-q'); });

    for (const exported of [false, true]) brain(`a folder without Git: such a page ${exported ? 'can be edited after gbrain export wrote the folder' : 'is refused in an old copy'}`, async lab => {
      const { engine, ctx, root } = lab;
      const lost = await loseComputer(lab);
      await release(engine, { lost_owner: lost });
      await save(ctx, 'notes/new', 'First text.');
      await settled(engine);
      const folder = join(root, '..', 'restored');
      const file = join(folder, 'notes/new.md');
      if (exported) await runExport(engine, ['--source', 'default', '--dir', folder]);
      else mkdirSync(folder);
      await claimWorktree(engine, 'default', folder, undefined, await writerAdminState(engine));
      if (exported) {
        await save(ctx, 'notes/new', 'Second text.');
        expect(await body(engine, 'notes/new')).toContain('Second text.');
        expect(readFileSync(file, 'utf8')).toContain('Second text.');
        return;
      }
      // Without Git nobody can say whether its file was removed, so the save does not go past that.
      await expect(save(ctx, 'notes/new', 'Second text.')).rejects.toMatchObject({ code: 'source_changed' });
      expect(await body(engine, 'notes/new')).toContain('First text.');
      expect(existsSync(file)).toBe(false);
    });
  });
}

/** An edit of the page as it is now, or a first save. */
async function save(ctx: ManagedBrain['ctx'], slug: string, text: string): Promise<unknown> {
  const now = await ctx.engine.readPageSnapshot(slug, { sourceId: 'default' });
  return submitPageMutation({ ...ctx, admissionOrigin: 'interactive' }, { operation: 'put_page', params: { slug, request_id: randomUUID(),
    ...now ? { expected_revision: now.revision } : {}, content: `---\ntype: note\ntitle: ${slug}\n---\n\n${text}\n` } });
}

interface Computers { root: string; url: string; cli: (home: string, args: string[]) => ReturnType<typeof runCli>; ok: (home: string, args: string[]) => Promise<string> }
const page = (text: string) => ['--content', `---\ntype: note\ntitle: Note\n---\n\n${text}`];

/** Two computers, each with its own home, on one Postgres brain that the laptop created. */
async function onTwoComputers(run: (computers: Computers) => Promise<void>): Promise<void> {
  assertSafeE2eDatabaseUrl(DATABASE_URL!);
  const database = `gbrain_test_lost_owner_${randomUUID().replace(/-/g, '')}`;
  const admin = postgres(DATABASE_URL!, { max: 1, prepare: false });
  await admin.unsafe(`CREATE DATABASE ${database}`);
  const root = mkdtempSync(join(tmpdir(), 'gbrain-lost-owner-'));
  chmodSync(root, 0o700);
  const url = new URL(DATABASE_URL!);
  url.pathname = `/${database}`;
  const cli = (home: string, args: string[]) => runCli(args, { home: join(root, home), timeoutMs: 120_000 });
  const ok = async (home: string, args: string[]) => {
    const r = await cli(home, args);
    expect({ args, exit: r.exitCode, output: r.exitCode ? r.stdout + r.stderr : '' }).toEqual({ args, exit: 0, output: '' });
    return r.stdout;
  };
  try {
    for (const home of ['laptop', 'new']) mkdirSync(join(root, home));
    await ok('laptop', ['init', '--url', url.toString(), '--no-embedding']);
    await run({ root, url: url.toString(), cli, ok });
  } finally {
    rmSync(root, { recursive: true, force: true });
    await admin.unsafe(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
    await admin.end();
  }
}

test.skipIf(!testBackends().includes('postgres'))('a new computer on the same Postgres brain works again, and the lost one changes nothing when it comes back', () => onTwoComputers(async ({ root, url, cli, ok }) => {
  await ok('laptop', ['put', 'notes/one', ...page('From the laptop.')]);
  renameSync(join(root, 'laptop'), join(root, 'away'));

  const opened = await cli('new', ['init', '--url', url, '--no-embedding']);
  expect({ exit: opened.exitCode, names: (opened.stdout + opened.stderr).includes('sources writer release --lost-owner') }).toEqual({ exit: 0, names: true });
  expect((await cli('new', ['put', 'notes/two', ...page('Sent while nobody could save it.')])).exitCode).toBe(10);

  const lost = JSON.parse(await ok('new', ['sources', 'writer', 'status', '--json'])).worktrees[0].owner_host_id;
  const preview = JSON.parse(await ok('new', ['sources', 'writer', 'release', '--dry-run', '--lost-owner', lost, '--json']));
  expect(preview).toMatchObject({ saves: 1, pages: ['default:notes/two'] });
  expect(JSON.parse(await ok('new', [...preview.apply_command.split(' ').slice(1), '--json']))).toMatchObject({ released: true, finished: 1, unfinished: [] });
  expect(await ok('new', ['get', 'notes/two'])).toContain('Sent while nobody could save it.');
  await ok('new', ['put', 'notes/three', ...page('From the new computer.')]);
  await ok('new', ['remember', 'alice-example has a boat', '--provenance', 'call']);

  renameSync(join(root, 'away'), join(root, 'laptop'));
  await cli('laptop', ['sync', '--source', 'default', '--no-embed', '--no-pull']);
  await ok('laptop', ['put', 'notes/four', ...page('From the laptop again.')]);
  for (const [slug, text] of [['one', 'From the laptop.'], ['two', 'Sent while'], ['three', 'From the new computer.'], ['four', 'From the laptop again.']]) {
    expect(await ok('new', ['get', `notes/${slug}`])).toContain(text!);
  }
}), 300_000);

test.skipIf(!testBackends().includes('postgres'))('a computer that comes back after its release says that its folder is not connected, until it is', () => onTwoComputers(async ({ root, url, cli, ok }) => {
  const folder = join(root, 'laptop-notes');
  mkdirSync(folder);
  writeFileSync(join(folder, 'boat.md'), '# Boat\n\nIt is blue.\n');
  await ok('laptop', ['sources', 'add', 'notes', '--path', folder]);
  await ok('laptop', ['sync', '--source', 'notes', '--no-embed', '--no-pull']);
  await ok('new', ['init', '--url', url, '--no-embedding']);
  const lost = JSON.parse(await ok('new', ['sources', 'writer', 'status', '--json'])).worktrees[0].owner_host_id;
  const preview = JSON.parse(await ok('new', ['sources', 'writer', 'release', '--dry-run', '--lost-owner', lost, '--json']));
  await ok('new', preview.apply_command.split(' ').slice(1));

  writeFileSync(join(folder, 'boat.md'), '# Boat\n\nIt is green.\n');
  const check = async (home: string) => (JSON.parse((await cli(home, ['doctor', '--json'])).stdout) as { checks: Check[] }).checks.find(row => row.name === 'owner_host_stale')!;
  const told = ['This computer was reported lost on 20', `${folder} (source notes)`, 'Files changed there do not reach the brain.'];
  for (const args of [['sync', '--source', 'notes'], ['sync', '--all']]) {
    const { stderr } = await cli('laptop', [...args, '--no-embed', '--no-pull']);
    expect({ args, told: told.filter(line => stderr.includes(line)) }).toEqual({ args, told });
  }
  const warned = await check('laptop');
  expect(warned).toMatchObject({ status: 'warn', details: { released: { folders: [{ source_id: 'default' }, { source_id: 'notes', path: folder }] } } });
  expect(told.filter(line => warned.message.includes(line))).toEqual(told);
  expect((await check('new')).status).toBe('ok');

  // The preview it names works, and connecting the folders ends the warning and brings the change in.
  await ok('laptop', warned.fix!.argv!.slice(1));
  for (const { source_id, path } of (warned.details as { released: { folders: Array<{ source_id: string; path: string }> } }).released.folders) {
    const state = JSON.parse(await ok('laptop', ['sources', 'writer', 'status', source_id, '--json'])).admin_state;
    await ok('laptop', ['sources', 'writer', 'claim', source_id, '--path', path, '--admin-intent', 'writer_claim', '--expected-state', state]);
  }
  const again = await cli('laptop', ['sync', '--source', 'notes', '--no-embed', '--no-pull']);
  expect({ exit: again.exitCode, told: again.stderr.includes('reported lost') }).toEqual({ exit: 0, told: false });
  expect(await ok('new', ['get', 'boat', '--source', 'notes'])).toContain('It is green.');
  expect((await check('laptop')).status).toBe('ok');
}), 300_000);
