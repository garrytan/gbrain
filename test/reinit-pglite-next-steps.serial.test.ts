/**
 * #13323: after `gbrain reinit-pglite` moved an unreadable brain aside: the folders and steps it names bring the notes back
 * without putting a brain or its config into Git, and the printed rollback restores the old brain. See reinit-pglite-unreadable.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { performSync } from '../src/commands/sync.ts';
import { cleanUp, repo, digest, openBrain, addSource, setDefault, emptied, noControlFile, oldBrain, approved, configCopy, contents, cli, words, type Damage } from './helpers/reinit-brains.ts';
import { withEnv } from './helpers/with-env.ts';

afterAll(cleanUp);

describe('reinit-pglite replaces a brain that cannot be read with an empty one', () => {
  const damagedPages: Damage = async brain => {
    const e = await openBrain(brain);
    await e.executeRaw("INSERT INTO pages(source_id,slug,type,title,compiled_truth,timeline) VALUES('default','x','note','x','x','')");
    await e.disconnect();
    await emptied('pages')(brain);
  };
  test('it lists the folders it could still find, warns about those not to add as they are, and its steps bring the notes back', async () => {
    const b = await oldBrain(async (old, home) => {
      await old.setConfig('sync.repo_path', repo(home, "my notes' folder", { 'widget-plan.md': 'Widget plan' }));
      await addSource(old, 'work', repo(home, 'work', { 'acme-plan.md': 'Acme plan' }));
      await addSource(old, 'docs', repo(home, 'docs', { 'plan.md': 'Plan' }));
      await old.executeRaw("UPDATE sources SET last_commit='0123456789012345678901234567890123456789' WHERE id='docs'");
      rmSync(join(home, 'docs', '.git'), { recursive: true });
      await addSource(old, 'gone', join(home, 'gone'));
      await addSource(old, 'old', join(home, 'work'), {}, true);
      await addSource(old, 'mail', join(home, 'work'), { kind: 'google' });
    }, damagedPages);
    const r = await approved(b);
    expect(r.json.folders_found).toEqual([
      { source_id: 'default', path: join(b.home, "my notes' folder") },
      { source_id: 'docs', path: join(b.home, 'docs'), warning: expect.stringContaining('files Git ignored') },
      { source_id: 'gone', path: join(b.home, 'gone'), warning: 'this folder no longer exists' },
      { source_id: 'work', path: join(b.home, 'work') },
    ]);
    expect(r.json.next).toHaveLength(3);
    expect(r.json.next.join('\n')).not.toMatch(/docs|gone/);
    for (const command of r.json.next) {
      const step = await cli(b, [...words(command), ...(command.includes('sync') ? ['--no-embed'] : [])]);
      if (step.exit !== 0) console.error(command, step.stdout, step.stderr);
      expect(step.exit).toBe(0);
    }
    expect((await withEnv(b.env, () => contents(b.brain))).pages).toEqual(['default:widget-plan', 'work:acme-plan']);
  }, 240_000);

  for (const [where, dir, linkConfig] of [['beside the notes', 'notes', false], ['in a folder named ..archive', 'notes/..archive', false], ['outside, with a linked config file in it', undefined, true]] as const) test(`a folder that holds the brain or the gbrain config is never in the steps, so following them puts neither into Git (${where})`, async () => {
    const b = await oldBrain(async (old, home) => {
      const notes = repo(home, 'notes', { 'widget-plan.md': 'Widget plan' });
      await setDefault(old, notes);
      if (linkConfig) {
        mkdirSync(join(notes, '.settings'));
        renameSync(join(home, '.gbrain', 'config.json'), join(notes, '.settings', 'gbrain-config'));
        symlinkSync(join(notes, '.settings', 'gbrain-config'), join(home, '.gbrain', 'config.json'));
      }
      mkdirSync(join(home, 'plain'));
      writeFileSync(join(home, 'plain', 'note.md'), '# Never synced\n');
      await addSource(old, 'plain', join(home, 'plain'));
      mkdirSync(join(home, 'gbrain-backups'));
      writeFileSync(join(home, 'gbrain-backups', 'old.gbrain-backup'), 'x');
      expect(spawnSync('git', ['-C', join(home, 'gbrain-backups'), 'init', '-q']).status).toBe(0);
      await addSource(old, 'backups', join(home, 'gbrain-backups'));
      await addSource(old, 'everything', home);
      await addSource(old, 'work', repo(home, 'work', { 'acme-plan.md': 'Acme plan' }));
    }, damagedPages, { dir });
    const r = await approved(b);
    const inside = expect.stringContaining('would copy them into Git');
    const noCommit = expect.stringContaining('has no Git commit yet');
    expect(r.json.folders_found).toEqual([{ source_id: 'backups', path: join(b.home, 'gbrain-backups'), warning: noCommit }, { source_id: 'default', path: join(b.home, 'notes'), warning: inside }, { source_id: 'everything', path: b.home, warning: inside },
      { source_id: 'plain', path: join(b.home, 'plain'), warning: noCommit }, { source_id: 'work', path: join(b.home, 'work') }]);
    expect(r.json.next).toEqual([expect.stringContaining('gbrain sources add work'), 'gbrain sync --all']);
    expect(r.json.warning).toContain('the first sync commits every file of a folder that has no Git commit yet');
    const commits = () => ['notes', 'work', 'gbrain-backups'].map(f => spawnSync('git', ['-C', join(b.home, f), 'rev-list', '--all']).stdout.toString()).join('\n');
    const before = commits();
    for (const command of r.json.next) expect((await cli(b, [...words(command), ...(command.includes('sync') ? ['--no-embed'] : [])])).exit).toBe(0);
    expect(commits()).toBe(before);
    for (const dir of ['plain', '.']) expect(existsSync(join(b.home, dir, '.git'))).toBe(false);
  }, 240_000);

  test('a gbrain backup is offered before anything else, and the warning comes before the import steps', async () => {
    const b = await oldBrain(async (old, home) => { await setDefault(old, repo(home, 'notes', { 'widget-plan.md': 'Widget plan' })); writeFileSync(join(home, 'brain.gbrain-backup'), 'x'); }, noControlFile);
    const archive = join(b.home, 'brain.gbrain-backup');
    const r = await approved(b, []);
    expect(r.consent.user_message).toContain(archive);
    expect(r.consent.risk).toContain('gbrain backup restore');
    const order = ['The new brain is empty', b.bak, 'gbrain backup restore', 'Pages you purged come back', 'gbrain sources set-path default'].map(s => r.errors.indexOf(s));
    expect(order.every(i => i >= 0)).toBe(true);
    expect([...order].sort((x, y) => x - y)).toEqual(order);
    expect(r.text).not.toContain('Reinit complete');
  }, 240_000);

  test('the real command prints one JSON document and exits 1', async () => {
    const b = await oldBrain(async () => {}, noControlFile);
    const asked = await cli(b, ['reinit-pglite', '--json']);
    expect(asked.exit).toBe(3);
    const done = await cli(b, ['reinit-pglite', '--json', '--yes', '--expect', JSON.parse(asked.stdout).plan_hash]);
    expect(done.exit).toBe(1);
    expect(JSON.parse(done.stdout)).toMatchObject({ status: 'error', reason: 'old_brain_unreadable', synced: false });
    expect(JSON.parse(done.stdout)).not.toHaveProperty('restore_first');
  }, 240_000);
});

describe('the way back from reinit-pglite', () => {
  test('the config copy is private, no import reads it, and an older copy beside the backup is left alone', async () => {
    const b = await oldBrain(async (old, home) => { mkdirSync(join(home, 'code', '.gbrain'), { recursive: true }); writeFileSync(join(home, 'code', 'app.ts'), 'export const widget = 1;\n'); await old.setConfig('x', 'y'); }, noControlFile, { dir: 'code' });
    chmodSync(b.config, 0o644);
    writeFileSync(`${b.bak}.config.json`, 'an older copy');
    await approved(b);
    expect(readFileSync(`${b.bak}.config.json`, 'utf8')).toBe('an older copy');
    rmSync(`${b.bak}.config.json`);
    expect(statSync(configCopy(b)).mode & 0o777).toBe(0o600);
    expect(readFileSync(configCopy(b), 'utf8')).toContain('synthetic-key-in-config');
    await withEnv(b.env, async () => {
      const e = await openBrain(b.brain);
      try {
        await e.setConfig('sync.include_hidden', 'true');
        await addSource(e, 'code', join(b.home, 'code'), { strategy: 'code' });
        await performSync(e, { sourceId: 'code', noPull: true, noEmbed: true, strategy: 'code' });
        const pages = await e.executeRaw<{ slug: string; compiled_truth: string }>("SELECT slug, compiled_truth FROM pages WHERE source_id='code'");
        expect(pages.length).toBeGreaterThan(0);
        expect(JSON.stringify(pages)).not.toContain('synthetic-key-in-config');
      } finally { await e.disconnect(); }
    });
  }, 240_000);

  test('the printed rollback puts the old brain and its config back', async () => {
    const b = await oldBrain(async () => {}, noControlFile);
    const config = readFileSync(b.config, 'utf8');
    const { json } = await approved(b);
    writeFileSync(b.config, '{"changed":true}');
    expect(spawnSync('sh', ['-c', json.rollback]).status).toBe(0);
    expect(digest(b.brain)).toBe(b.before);
    expect(readFileSync(b.config, 'utf8')).toBe(config);
    expect(existsSync(b.bak)).toBe(false);
    expect(readdirSync(b.brain).filter(f => f.startsWith('.gbrain-config-'))).toEqual([]);
  }, 240_000);

  for (const [what, breakIt] of [['the new brain cannot be moved', 'new'], ['the backup is gone', 'bak']] as const) test(`the rollback stops with an error and changes nothing when ${what}`, async () => {
    const b = await oldBrain(async () => {}, noControlFile);
    const { json } = await approved(b);
    const bin = join(b.home, 'bin'), config = readFileSync(b.config, 'utf8'), fresh = digest(b.brain);
    mkdirSync(bin);
    writeFileSync(join(bin, 'mv'), `#!/bin/sh\n[ "$1" = '${b.brain}' ] && exit 1\nexec /bin/mv "$@"\n`, { mode: 0o755 });
    if (breakIt === 'bak') renameSync(b.bak, `${b.bak}-elsewhere`);
    const run = spawnSync('sh', ['-c', json.rollback], { env: { PATH: breakIt === 'new' ? `${bin}:${process.env.PATH}` : process.env.PATH! } });
    expect(run.status).not.toBe(0);
    expect(digest(b.brain)).toBe(fresh);
    expect(digest(breakIt === 'bak' ? `${b.bak}-elsewhere` : b.bak)).toBe(b.before);
    expect(readFileSync(b.config, 'utf8')).toBe(config);
  }, 240_000);
});
