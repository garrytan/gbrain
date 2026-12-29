/**
 * #13111: removing, unhardening or moving a source left its repository's push hook and credential on, and gbrain said
 * nothing. Now it says so first, names what is on and who else uses it, and gives commands. It deletes no more than before.
 * Every printed command runs here in a real repository, also with a second source next to it.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import type { BackupStillOn } from '../src/core/backup-still-on.ts';
import { backupStillOn, installDurabilityCron, removeDurabilityCron, unhardenBrainRepo } from '../src/core/brain-repo-durability.ts';
import { removeSource } from '../src/core/sources-ops.ts';
import { runSources } from '../src/commands/sources.ts';
import { backupStillOnEntry } from '../src/commands/doctor/checks/backup-still-on.ts';
import type { DoctorContext } from '../src/commands/doctor/context.ts';
import type { Check } from '../src/commands/doctor.ts';
import { durabilityFixture } from './helpers/durability-fixture.ts';
import { withEnv } from './helpers/with-env.ts';

const fx = durabilityFixture('gbrain-13111-');
const { runGit, gitConfigAll, hardeningState, makeWorkspaceRepo, captureRun, waitForOrigin, withDurabilityEnv, registerSource, hardenLocal } = fx;
beforeAll(fx.start, 120_000);
afterAll(fx.stop, 60_000);

const T = 90_000;
const hookOf = (work: string) => join(work, '.git', 'hooks', 'post-commit');
const sh = (command: string) => execFileSync('sh', ['-c', command], { encoding: 'utf8', env: process.env });
const json = (out: string) => JSON.parse(out) as { backup_still_on: BackupStillOn | null };
const doctor = async (engine: BrainEngine) => (await backupStillOnEntry.run({ engine, progress: { heartbeat() {} } } as unknown as DoctorContext) as Check[])[0];

function commitIn(work: string, folder: string, text: string): string {
  writeFileSync(join(work, folder, 'note.md'), `# ${text}\n`);
  runGit(work, 'add', '.');
  runGit(work, 'commit', '-q', '-m', text);
  return runGit(work, 'rev-parse', 'HEAD');
}

/** Commits what hardening wrote and publishes it, as `sources harden` does, with the hook standing down. */
function publish(work: string): void {
  runGit(work, 'add', '.');
  execFileSync('git', ['-C', work, 'commit', '-q', '-m', 'scaffolding'], { env: { ...process.env, BRAIN_COMMIT_LOCK_HELD: '1' } });
  runGit(work, 'push', '-q', 'origin', 'main');
}

/** Well past the second or two a push takes in this file. */
async function notPushed(bare: string, sha: string): Promise<void> { expect(await waitForOrigin(bare, sha, 10_000)).toBe(false); }

async function onEachEngine(name: string, ids: string[], fn: (engine: BrainEngine, home: string) => Promise<void>): Promise<void> {
  expect(fx.engines.length).toBe(process.env.DATABASE_URL ? 2 : 1);
  for (const engine of fx.engines) {
    for (const id of ids) await engine.executeRaw('DELETE FROM sources WHERE id = $1', [id]);
    await withDurabilityEnv(name, home => fn(engine, home));
    for (const id of ids) await engine.executeRaw('DELETE FROM sources WHERE id = $1', [id]);
  }
}

describe('#13111 backup that stays on', () => {
  test('sources remove says first that a subfolder still pushes, and the printed commands turn it off', () => onEachEngine('remove', ['wiki-13111'], async (engine) => {
    const { work, bare } = makeWorkspaceRepo('remove', ['wiki']);
    await registerSource(engine, 'wiki-13111', join(work, 'wiki'));
    await hardenLocal(join(work, 'wiki'), 'wiki-13111');
    publish(work);
    runGit(work, 'config', '--local', '--add', 'credential.helper', 'cache --timeout=4321');
    const before = readFileSync(hookOf(work), 'utf8');

    const run = await captureRun(() => runSources(engine, ['remove', 'wiki-13111', '--yes']));
    expect(run.exit).toBeNull();
    expect(run.out.split('\n')[0]).toStartWith(`Backup is still on: commits in ${work} are still pushed.`);
    for (const part of [hookOf(work), 'credential.helper = store --file ', `Folder: ${join(work, 'wiki')}.`, 'gbrain knows no other source', 'Next: ask_user', 'Removed source "wiki-13111"']) expect(run.out).toContain(part);
    expect(readFileSync(hookOf(work), 'utf8')).toBe(before);
    expect(hardeningState(work).managedCredential).toBe(true);
    const pushed = commitIn(work, 'wiki', 'after the removal');
    expect(await waitForOrigin(bare, pushed)).toBe(true);

    const warning = await doctor(engine);
    expect(warning?.status).toBe('warn');
    expect(warning?.message).toContain(`commits in ${work} are still pushed`);
    const backup = (warning!.details as { backups: BackupStillOn[] }).backups[0]!;
    expect(backup.fix.next).toBe('ask_user');
    expect(backup.fix.argv).toEqual(['sh', '-c', backup.commands.map(c => c.command).join(' && ')]);
    expect(backup.commands).toHaveLength(2);
    for (const c of backup.commands) { expect(run.out).toContain(c.command); expect(run.out).toContain(c.effect); sh(c.command); }

    expect(existsSync(hookOf(work))).toBe(false);
    expect(readFileSync(`${hookOf(work)}.gbrain-off`, 'utf8')).toBe(before);
    expect(gitConfigAll(work, 'credential.helper')).toEqual(['cache --timeout=4321']);
    expect(hardeningState(work).managedCredential).toBe(false);
    await notPushed(bare, commitIn(work, 'wiki', 'after the commands'));
    expect((await doctor(engine))?.status).toBe('ok');
  }), T * 2);

  test('with a second source in the repository the printed command stops only the removed one', () => onEachEngine('second', ['wiki-13111', 'notes-13111'], async (engine) => {
    for (const older of [false, true]) {
      const { work, bare } = makeWorkspaceRepo('second', ['wiki', 'notes']);
      for (const [id, dir] of [['wiki-13111', 'wiki'], ['notes-13111', 'notes']] as const) {
        await engine.executeRaw('DELETE FROM sources WHERE id = $1', [id]);
        await registerSource(engine, id, join(work, dir));
        await hardenLocal(join(work, dir), id);
      }
      publish(work);
      // An install from before push roots were recorded pushes the whole repository.
      if (older) runGit(work, 'config', '--local', '--unset-all', 'gbrain.sourceRoot');

      const run = await captureRun(() => runSources(engine, ['remove', 'wiki-13111', '--yes', '--json']));
      const backup = json(run.out).backup_still_on!;
      expect(backup.also_used_by).toEqual([{ source: 'notes-13111', folder: join(work, 'notes') }]);
      expect(backup.message).toContain(`Also used by: source "notes-13111" (${join(work, 'notes')}).`);
      expect(backup.commands).toHaveLength(1);
      expect(backup.commands[0]!.effect).toContain('Keeps pushing notes and stops pushing wiki.');
      expect(hardeningState(work)).toMatchObject({ hook: true, managedCredential: true });
      sh(backup.commands[0]!.command);

      expect(gitConfigAll(work, 'gbrain.sourceRoot')).toEqual(['notes']);
      expect(hardeningState(work)).toMatchObject({ hook: true, managedCredential: true });
      expect(await waitForOrigin(bare, commitIn(work, 'notes', 'the other source'))).toBe(true);
      await notPushed(bare, commitIn(work, 'wiki', 'the removed source'));
      expect((await doctor(engine))?.status).toBe('ok');

      // Once the second one goes too, nobody is left and the commands turn everything off.
      const last = json((await captureRun(() => runSources(engine, ['remove', 'notes-13111', '--yes', '--json']))).out).backup_still_on!;
      expect(last.also_used_by).toEqual([]);
      sh(last.fix.argv!.at(-1)!);
      expect(hardeningState(work)).toMatchObject({ hook: false, managedCredential: false, credHelper: '' });
      expect((await doctor(engine))?.status).toBe('ok');
    }
  }), T * 4);

  test('the credential stays while a source the hook does not push uses it', () => onEachEngine('credential', ['wiki-13111', 'notes-13111'], async (engine) => {
    const { work } = makeWorkspaceRepo('credential', ['wiki', 'notes']);
    await registerSource(engine, 'wiki-13111', join(work, 'wiki'));
    await registerSource(engine, 'notes-13111', join(work, 'notes'));
    await hardenLocal(join(work, 'wiki'), 'wiki-13111');
    expect(gitConfigAll(work, 'gbrain.sourceRoot')).toEqual(['wiki']);
    runGit(work, 'config', '--local', '--add', 'gbrain.sourceRoot', 'wiki');

    const run = await captureRun(() => runSources(engine, ['remove', 'wiki-13111', '--yes', '--json']));
    const backup = json(run.out).backup_still_on!;
    expect(backup.message).toContain('It stays, because source "notes-13111" uses it.');
    expect(backup.commands.map(c => c.command)).toEqual([expect.stringContaining('mv -n ')]);
    sh(backup.commands[0]!.command);
    expect(hardeningState(work)).toMatchObject({ hook: false, managedCredential: true });
    expect((await doctor(engine))?.status).toBe('ok');
  }), T * 2);

  test('removing a source at the top of the repository keeps the credential another folder uses', () => withDurabilityEnv('top', async () => {
    const { work } = makeWorkspaceRepo('top', ['notes']);
    await hardenLocal(work, 'top-13111');
    const run = (knownSources: Array<{ id: string; local_path: string }>) => unhardenBrainRepo({ repoPath: work, sourceId: 'top-13111', knownSources });
    rmSync(hookOf(work));
    runGit(work, 'config', '--local', '--add', 'gbrain.sourceRoot', 'wiki');
    const steps = await run([{ id: 'top-13111', local_path: work }, { id: 'notes-13111', local_path: join(work, 'notes') }]);
    expect(hardeningState(work)).toMatchObject({ hook: false, managedCredential: true });
    expect(steps.find(s => s.step === 'credential')?.detail).toContain('notes-13111');
    runGit(work, 'config', '--local', '--unset-all', 'gbrain.sourceRoot');
    await run([{ id: 'top-13111', local_path: work }]);
    expect(hardeningState(work).managedCredential).toBe(false);
  }), T);

  test('set-path --clear of a connector source says the folder still pushes', () => onEachEngine('clear', ['wiki-13111'], async (engine) => {
    const { work } = makeWorkspaceRepo('clear', ['wiki']);
    await registerSource(engine, 'wiki-13111', join(work, 'wiki'));
    await engine.executeRaw(`UPDATE sources SET config = config || '{"kind":"github"}' WHERE id = 'wiki-13111'`);
    await hardenLocal(join(work, 'wiki'), 'wiki-13111');
    const run = await captureRun(() => runSources(engine, ['set-path', 'wiki-13111', '--clear']));
    expect(run.out.split('\n')[0]).toStartWith(`Backup is still on: commits in ${work} are still pushed.`);
    expect(hardeningState(work).hook).toBe(true);
    expect((await doctor(engine))?.message).toContain(work);
  }), T * 2);

  test('set-path says the old folder still pushes and deletes nothing', () => onEachEngine('setpath', ['wiki-13111'], async (engine) => {
    for (const sub of ['wiki', '']) {
      await engine.executeRaw('DELETE FROM sources WHERE id = $1', ['wiki-13111']);
      const { work } = makeWorkspaceRepo('old', ['wiki']);
      const { work: next } = makeWorkspaceRepo('new', ['wiki']);
      await registerSource(engine, 'wiki-13111', join(work, sub));
      await hardenLocal(join(work, sub), 'wiki-13111');
      // The new folder is backed up already, by another brain on this machine.
      await hardenLocal(join(next, sub), 'wiki-13111');
      const [was, wasNext] = [hardeningState(work), hardeningState(next)];
      const table = fx.readCronTable();

      const run = await captureRun(() => runSources(engine, ['set-path', 'wiki-13111', join(next, sub)]));
      expect(run.out.split('\n')[0]).toStartWith(`Backup is still on: commits in ${work} are still pushed.`);
      expect([hardeningState(work), hardeningState(next)]).toEqual([was, wasNext]);
      expect(fx.readCronTable()).toBe(table);
      expect((await doctor(engine))?.message).toContain(work);
      const back = json((await captureRun(() => runSources(engine, ['set-path', 'wiki-13111', join(work, sub), '--json']))).out);
      expect(back.backup_still_on?.repository).toBe(next);
    }
  }), T * 2);

  test('a source that is the whole repository and used by nobody else is turned off as before', () => onEachEngine('alone', ['wiki-13111'], async (engine) => {
    const { work } = makeWorkspaceRepo('alone');
    await registerSource(engine, 'wiki-13111', work);
    await hardenLocal(work, 'wiki-13111');
    const run = await captureRun(() => runSources(engine, ['remove', 'wiki-13111', '--yes', '--json']));
    expect(json(run.out).backup_still_on).toBeNull();
    expect(hardeningState(work)).toMatchObject({ hook: false, hookFile: false, managedCredential: false, credHelper: '' });
    expect(await doctor(engine)).toBeUndefined();
  }), T);

  test('a whole-repository source leaves the hook alone while another source, repository or push root uses it', () => onEachEngine('shared', ['wiki-13111', 'notes-13111'], async (engine) => {
    const top = makeWorkspaceRepo('top', ['notes']).work;
    await registerSource(engine, 'wiki-13111', top);
    await registerSource(engine, 'notes-13111', join(top, 'notes'));
    await hardenLocal(top, 'wiki-13111');
    let backup = json((await captureRun(() => runSources(engine, ['unharden', 'wiki-13111', '--json']))).out).backup_still_on!;
    expect(backup.also_used_by[0]?.source).toBe('notes-13111');
    expect(hardeningState(top)).toMatchObject({ hook: true, managedCredential: true });

    // Another repository runs this one's hooks.
    const other = makeWorkspaceRepo('other').work;
    runGit(other, 'config', 'core.hooksPath', join(top, '.git', 'hooks'));
    await engine.executeRaw('UPDATE sources SET local_path = $1 WHERE id = $2', [other, 'notes-13111']);
    backup = json((await captureRun(() => runSources(engine, ['unharden', 'wiki-13111', '--json']))).out).backup_still_on!;
    expect(backup).toMatchObject({ also_used_by: [{ source: 'notes-13111', folder: other }], commands: [] });
    expect(hardeningState(top).hook).toBe(true);
    // And from the other side, where the folder is not even its own.
    backup = json((await captureRun(() => runSources(engine, ['remove', 'notes-13111', '--yes', '--json']))).out).backup_still_on!;
    expect(backup).toMatchObject({ still_pushing: true, commands: [] });
    expect(hardeningState(top).hook).toBe(true);

    // A push root no source of this brain explains, such as another brain's.
    runGit(top, 'config', '--local', '--add', 'gbrain.sourceRoot', '.');
    runGit(top, 'config', '--local', '--add', 'gbrain.sourceRoot', 'elsewhere');
    backup = json((await captureRun(() => runSources(engine, ['unharden', 'wiki-13111', '--json']))).out).backup_still_on!;
    expect(backup.also_used_by).toEqual([{ source: null, folder: join(top, 'elsewhere') }]);
    expect(hardeningState(top).hook).toBe(true);
  }), T * 2);

  test('it never says "no hook" while the repository still pushes', () => withDurabilityEnv('truth', async () => {
    const setup = async (name: string) => {
      const { work } = makeWorkspaceRepo(name, ['wiki']);
      await hardenLocal(join(work, 'wiki'), 'wiki-13111');
      return { work, folder: join(work, 'wiki') };
    };
    const off = async (folder: string, id = 'wiki-13111') => {
      let backup: BackupStillOn | null = null;
      const steps = await unhardenBrainRepo({ repoPath: folder, sourceId: id, onBackup: (b) => { backup = b; } });
      return { backup: backup as BackupStillOn | null, hook: steps.find(s => s.step === 'hook')! };
    };

    let at = await setup('renamed-id');
    expect((await off(at.folder, 'new-id')).backup?.still_pushing).toBe(true);

    at = await setup('gone');
    rmSync(at.folder, { recursive: true });
    expect((await off(at.folder)).backup?.still_pushing).toBe(true);

    at = await setup('replaced');
    renameSync(at.folder, join(at.work, 'old'));
    symlinkSync(join(at.work, 'old'), at.folder);
    expect((await off(at.folder)).backup?.still_pushing).toBe(true);

    const { work } = makeWorkspaceRepo('link', ['real']);
    symlinkSync(join(work, 'real'), join(work, 'link'));
    await hardenLocal(join(work, 'link'), 'wiki-13111');
    rmSync(join(work, 'link'));
    expect((await off(join(work, 'link'))).backup?.still_pushing).toBe(true);

    at = await setup('stripped');
    writeFileSync(hookOf(at.work), readFileSync(hookOf(at.work), 'utf8').split('\n').filter(l => !l.startsWith('# ')).join('\n'));
    let got = await off(at.folder);
    expect(got.backup).toMatchObject({ code: 'backup_state_unknown', still_pushing: null, commands: [] });
    expect(got.backup?.message).toStartWith("Couldn't tell whether backup is still on");
    expect(got.hook).toMatchObject({ status: 'needs_attention' });

    at = await setup('broken');
    writeFileSync(join(at.work, '.git', 'config'), '[broken\n');
    got = await off(at.folder);
    expect(got.backup?.code).toBe('backup_state_unknown');

    // The user's own saved hook is a copy of the push hook: removal puts it back, so it is still on.
    const top = makeWorkspaceRepo('copy').work;
    await hardenLocal(top, 'wiki-13111');
    copyFileSync(hookOf(top), `${hookOf(top)}.bak`);
    chmodSync(`${hookOf(top)}.bak`, 0o755);
    expect((await off(top)).backup?.still_pushing).toBe(true);

    // Hooks in a tracked folder: the copy goes into .git, so nobody commits it by accident.
    const tracked = makeWorkspaceRepo('tracked', ['wiki']).work;
    runGit(tracked, 'config', 'core.hooksPath', '.githooks');
    await hardenLocal(join(tracked, 'wiki'), 'wiki-13111');
    sh((await off(join(tracked, 'wiki'))).backup!.commands[0]!.command);
    expect([existsSync(join(tracked, '.githooks', 'post-commit')), existsSync(join(tracked, '.git', 'post-commit.gbrain-off'))]).toEqual([false, true]);
  }), T * 2);

  test('a source that was never backed up, and one another source backs up, are not reported', () => withDurabilityEnv('quiet', async () => {
    const { work } = makeWorkspaceRepo('quiet', ['wiki', 'notes']);
    const known = [{ id: 'wiki-13111', local_path: join(work, 'wiki') }, { id: 'notes-13111', local_path: join(work, 'notes') }];
    const steps = await unhardenBrainRepo({ repoPath: join(work, 'wiki'), sourceId: 'wiki-13111', knownSources: known });
    expect(steps.map(s => s.status)).toEqual(['skipped', 'skipped', 'skipped']);
    await hardenLocal(join(work, 'notes'), 'notes-13111');
    expect(backupStillOn(join(work, 'wiki'), 'wiki-13111', { knownSources: known })).toBeNull();
    expect(backupStillOn(join(fx.tmpRoot, 'no-repository'), 'wiki-13111', { knownSources: known })).toBeNull();
  }), T);

  test('a remote caller learns that backup is on, but not who else is on the machine', () => onEachEngine('remote', ['wiki-13111', 'notes-13111'], async (engine) => {
    const { work } = makeWorkspaceRepo('remote', ['wiki', 'notes']);
    for (const [id, dir] of [['wiki-13111', 'wiki'], ['notes-13111', 'notes']] as const) {
      await registerSource(engine, id, join(work, dir));
      await hardenLocal(join(work, dir), id);
    }
    const result = await removeSource(engine, { id: 'wiki-13111', confirmDestructive: true, remote: true });
    expect(result.backup_still_on).toMatchObject({ code: 'backup_still_on', still_pushing: true, fix: { next: 'ask_user' } });
    expect(JSON.stringify(result.backup_still_on)).not.toMatch(/notes|post-commit|store --file/);
    expect(hardeningState(work)).toMatchObject({ hook: true, managedCredential: true });
    expect((await doctor(engine))?.message).toContain(work);

    const local = await removeSource(engine, { id: 'notes-13111', confirmDestructive: true, remote: false });
    expect((local.backup_still_on as BackupStillOn).commands.length).toBeGreaterThan(0);
  }), T * 2);

  test('a push root in a wider Git config still covers the folder, so no command claims to stop it', () => onEachEngine('wider', ['wiki-13111', 'notes-13111'], async (engine, home) => {
    const { work } = makeWorkspaceRepo('wider', ['wiki', 'notes']);
    for (const [id, dir] of [['wiki-13111', 'wiki'], ['notes-13111', 'notes']] as const) {
      await registerSource(engine, id, join(work, dir));
      await hardenLocal(join(work, dir), id);
    }
    const config = join(home, 'gitconfig');
    writeFileSync(config, '[gbrain]\n\tsourceRoot = .\n');
    await withEnv({ GIT_CONFIG_GLOBAL: config }, async () => {
      const backup = json((await captureRun(() => runSources(engine, ['remove', 'wiki-13111', '--yes', '--json']))).out).backup_still_on!;
      expect(backup).toMatchObject({ still_pushing: true, commands: [] });
      expect((await doctor(engine))?.status).toBe('warn');
    });
  }), T);

  test("the commands and the removal take out gbrain's credential, never a store file of the user", () => withDurabilityEnv('stores', async (home) => {
    const mine = 'store --file /tmp/alice-example-credentials';
    const ours = `store --file ${join(home, '.gbrain', 'git-credentials')}`;
    for (const sub of ['wiki', '']) {
      const { work } = makeWorkspaceRepo('stores', ['wiki']);
      const folder = join(work, sub);
      await hardenLocal(folder, 'wiki-13111');
      runGit(work, 'config', '--local', '--replace-all', 'credential.helper', mine);
      runGit(work, 'config', '--local', '--add', 'credential.helper', ours);
      let backup: BackupStillOn | null = null;
      await unhardenBrainRepo({ repoPath: folder, sourceId: 'wiki-13111', onBackup: (b) => { backup = b; } });
      if (sub) sh((backup as BackupStillOn | null)!.fix.argv!.at(-1)!);
      expect(gitConfigAll(work, 'credential.helper')).toEqual([mine]);
      expect(hardeningState(work)).toMatchObject({ hook: false, managedCredential: false });
      expect(backupStillOn(folder, 'wiki-13111')).toBeNull();
    }
  }), T);

  test('a linked worktree with hooks of its own keeps the credential both share', () => withDurabilityEnv('worktree', async () => {
    const { work } = makeWorkspaceRepo('worktree', ['wiki']);
    runGit(work, 'config', 'core.hooksPath', '.hooks');
    const side = `${work}-side`;
    runGit(work, 'worktree', 'add', '-q', '-b', 'side', side);
    runGit(side, 'push', '-q', '-u', 'origin', 'side');
    for (const top of [work, side]) await hardenLocal(join(top, 'wiki'), top === work ? 'wiki-13111' : 'side-13111');
    const known = [{ id: 'wiki-13111', local_path: join(work, 'wiki') }, { id: 'side-13111', local_path: join(side, 'wiki') }];
    const backup = backupStillOn(join(work, 'wiki'), 'wiki-13111', { knownSources: known });
    expect(backup).toMatchObject({ still_pushing: true, also_used_by: [{ source: 'side-13111', folder: join(side, 'wiki') }], commands: [] });
  }), T);

  test('a linked worktree with a push root of its own keeps its backup after the printed command', () => withDurabilityEnv('own-root', async () => {
    const { work, bare } = makeWorkspaceRepo('own-root', ['wiki', 'notes']);
    const side = `${work}-side`;
    await hardenLocal(join(work, 'wiki'), 'wiki-13111');
    publish(work);
    runGit(work, 'config', 'extensions.worktreeConfig', 'true');
    runGit(work, 'worktree', 'add', '-q', '-b', 'side', side);
    runGit(side, 'push', '-q', '-u', 'origin', 'side');
    runGit(side, 'config', '--worktree', '--add', 'gbrain.sourceRoot', 'notes');
    const known = [{ id: 'wiki-13111', local_path: join(work, 'wiki') }, { id: 'side-13111', local_path: join(side, 'notes') }];
    const backup = backupStillOn(join(work, 'wiki'), 'wiki-13111', { knownSources: known });
    expect(backup).toMatchObject({ still_pushing: true, also_used_by: [{ source: 'side-13111', folder: join(side, 'notes') }] });
    for (const { command } of backup!.commands) execFileSync('sh', ['-c', command]);
    // The worktrees share these settings, so a command for one of them could start pushing a folder of the other.
    await notPushed(bare, commitIn(work, 'notes', 'never pushed from here'));
    expect(hardeningState(work)).toMatchObject({ hook: true, managedCredential: true });
    const pushed = commitIn(side, 'notes', 'after the printed command');
    expect(await waitForOrigin(bare, pushed, 30_000, 'side')).toBe(true);
    expect(backup!.commands).toEqual([]);
    expect(backup!.message).toContain('No command turns it off for this folder alone while they use it.');
  }), T);

  test('a folder replaced by a link out of the repository, and a repository that moved, are still reported', () => onEachEngine('moved', ['wiki-13111'], async (engine) => {
    const linked = makeWorkspaceRepo('linked', ['wiki']).work;
    await hardenLocal(join(linked, 'wiki'), 'wiki-13111');
    renameSync(join(linked, 'wiki'), `${linked}-outside`);
    symlinkSync(`${linked}-outside`, join(linked, 'wiki'));
    expect(backupStillOn(join(linked, 'wiki'), 'wiki-13111')).toMatchObject({ still_pushing: true, repository: linked });

    const { work } = makeWorkspaceRepo('before', ['wiki']);
    await registerSource(engine, 'wiki-13111', join(work, 'wiki'));
    await hardenLocal(join(work, 'wiki'), 'wiki-13111');
    renameSync(work, `${work}-after`);
    const run = await captureRun(() => runSources(engine, ['set-path', 'wiki-13111', join(`${work}-after`, 'wiki')]));
    expect(run.out.split('\n')[0]).toStartWith(`Backup is still on: commits in ${work}-after are still pushed.`);
    expect(run.out).toContain('This is the folder the source uses now');
    expect(await doctor(engine)).toBeUndefined();
  }), T);

  test('hardening the folder again clears the warning', () => onEachEngine('again', ['wiki-13111'], async (engine, home) => {
    const { work } = makeWorkspaceRepo('again', ['wiki']);
    await registerSource(engine, 'wiki-13111', join(work, 'wiki'));
    await hardenLocal(join(work, 'wiki'), 'wiki-13111');
    await captureRun(() => runSources(engine, ['unharden', 'wiki-13111']));
    expect((await doctor(engine))?.status).toBe('warn');
    // Files in that folder which gbrain did not write are left alone.
    const notes = join(home, '.gbrain', 'backup-still-on', 'notes.json');
    writeFileSync(notes, JSON.stringify({ folder: join(work, 'wiki'), note: 'mine' }));
    await hardenLocal(join(work, 'wiki'), 'wiki-13111');
    expect(await doctor(engine)).toBeUndefined();
    expect(existsSync(notes)).toBe(true);
  }), T);

  test('only a note gbrain wrote itself, unchanged, is ever deleted', () => onEachEngine('mine', ['wiki-13111'], async (engine, home) => {
    const { work } = makeWorkspaceRepo('mine', ['wiki']);
    const folder = join(work, 'wiki');
    await registerSource(engine, 'wiki-13111', folder);
    await hardenLocal(folder, 'wiki-13111');
    await captureRun(() => runSources(engine, ['unharden', 'wiki-13111']));
    const dir = join(home, '.gbrain', 'backup-still-on');
    const [own] = readdirSync(dir);
    const mine: Record<string, string> = {
      '0123456789abcdef01234567.json': JSON.stringify({ folder, note: 'mine' }),
      '0123456789abcdef01234568.json': JSON.stringify({ source_id: 'wiki-13111', folder }),
      '0123456789abcdef01234569.json': 'null',
    };
    const annotated = JSON.stringify({ source_id: 'wiki-13111', folder, note: 'added by me' });
    const files = () => Object.fromEntries(readdirSync(dir).sort().map(name => [name, readFileSync(join(dir, name), 'utf-8')]));
    for (const [name, text] of Object.entries({ ...mine, [own!]: annotated })) writeFileSync(join(dir, name), text);
    expect((await doctor(engine))?.status).toBe('warn');
    await captureRun(() => runSources(engine, ['unharden', 'wiki-13111']));
    expect(files()).toEqual({ ...mine, [own!]: annotated });
    await hardenLocal(folder, 'wiki-13111');
    expect(await doctor(engine)).toBeUndefined();
    expect(files()).toEqual({ ...mine, [`${own}.removed`]: annotated });

    writeFileSync(join(dir, own!), 'not a note');
    await captureRun(() => runSources(engine, ['unharden', 'wiki-13111']));
    expect((await doctor(engine))?.status).toBe('warn');
    expect(files()[`${own}.removed-2`]).toBe('not a note');
  }), T);

  test('bootstrap uninstall still turns off a workspace whose brain folder was hardened too', () => withDurabilityEnv('uninstall', async () => {
    const { work } = makeWorkspaceRepo('uninstall', ['brain']);
    await hardenLocal(work, 'workspace');
    await hardenLocal(join(work, 'brain'), 'workspace');
    const steps = await unhardenBrainRepo({ repoPath: work, sourceId: 'workspace', ownFolders: [join(work, 'brain')] });
    expect(steps.filter(s => s.status === 'fixed').map(s => s.step)).toEqual(['hook', 'credential']);
    expect(hardeningState(work).hook).toBe(false);
  }), T);

  test('a pull script or macOS job the user changed is moved aside, not deleted', () => withDurabilityEnv('edited', async (home) => {
    const { work } = makeWorkspaceRepo('edited');
    const script = join(home, '.gbrain', 'brain-pull-wiki-13111.sh');
    const plist = join(home, 'Library', 'LaunchAgents', 'com.gbrain.brain-pull.wiki-13111.plist');
    for (const platform of ['linux', 'darwin'] as const) {
      installDurabilityCron('wiki-13111', work, 'main', 1800, false, platform);
      const files = platform === 'darwin' ? [script, plist] : [script];
      expect(removeDurabilityCron('wiki-13111', false, work, platform)).toBe(true);
      for (const f of files) expect([existsSync(f), existsSync(`${f}.removed`)]).toEqual([false, false]);

      installDurabilityCron('wiki-13111', work, 'main', 1800, false, platform);
      const edited = files.map((f) => { const body = readFileSync(f, 'utf8').replace('<array>', '<array><string>/usr/local/bin/backup</string>').replace("exec '", "/usr/local/bin/mine\nexec '"); writeFileSync(f, body); return body; });
      expect(removeDurabilityCron('wiki-13111', false, work, platform)).toBe(true);
      files.forEach((f, n) => { expect(existsSync(f)).toBe(false); expect(readFileSync(`${f}.removed`, 'utf8')).toBe(edited[n]!); rmSync(`${f}.removed`); });
    }
  }), T);
});
