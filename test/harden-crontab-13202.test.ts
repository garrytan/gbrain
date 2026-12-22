/**
 * #13202: writing a crontab replaces the whole table, so `gbrain sources harden` and teardown write it only after reading
 * it, and one lock keeps two gbrain processes from dropping each other's line.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { installDurabilityCron, removeDurabilityCron, renderCronWrapper, teardownDeletedSourceDurability, unhardenBrainRepo } from '../src/core/brain-repo-durability.ts';
import { withEnv } from './helpers/with-env.ts';

const root = mkdtempSync(join(tmpdir(), 'gbrain-crontab-13202-'));
const table = join(root, 'table');
const repo = join(root, 'notes');
const wrapper = join(root, '.gbrain', 'brain-pull-notes.sh');
const mine = '0 2 * * * /usr/local/bin/backup.sh\n';

beforeAll(() => {
  mkdirSync(join(root, 'bin'), { recursive: true });
  mkdirSync(repo);
  writeFileSync(join(root, 'bin', 'crontab'), [
    '#!/bin/sh',
    'if [ "$1" = -l ]; then',
    '  [ -n "${CRON_OUT:-}" ] && echo "$CRON_OUT"',
    '  [ -n "${CRON_EXIT:-}" ] && { echo "$CRON_ERR" >&2; exit "$CRON_EXIT"; }',
    '  cat "' + table + '"; sleep "${CRON_SLEEP:-0}"; exit 0',
    'fi',
    'cat > "' + table + '"', '',
  ].join('\n'), { mode: 0o755 });
});
beforeEach(() => rmSync(join(root, '.gbrain'), { recursive: true, force: true }));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const env = (extra: Record<string, string | undefined> = {}) => ({
  HOME: root, GBRAIN_HOME: root, PATH: join(root, 'bin') + ':' + process.env.PATH, CRON_EXIT: undefined, CRON_ERR: undefined, CRON_OUT: undefined, ...extra,
});
const install = () => installDurabilityCron('notes', repo, 'main', 1800, false, 'linux');
const uninstall = () => removeDurabilityCron('notes', false, repo, 'linux');

describe('#13202 gbrain sources harden and the crontab', () => {
  for (const [name, failure] of Object.entries({
    'permission denied': { CRON_EXIT: '1', CRON_ERR: 'crontab: Permission denied' },
    'a missing cron.deny': { CRON_EXIT: '1', CRON_ERR: 'crontab: /etc/cron.deny: No such file or directory' },
    'a partly printed table': { CRON_EXIT: '1', CRON_ERR: 'no crontab for alice-example', CRON_OUT: '0 2 * * * /usr/local/bin/backup.sh' },
    'an empty line before "no crontab"': { CRON_EXIT: '1', CRON_ERR: 'no crontab for alice-example', CRON_OUT: ' ' },
    'an error after part of the table, but a normal exit': { CRON_EXIT: '0', CRON_ERR: 'crontab: read error', CRON_OUT: 'MAILTO=""' },
    'no message at all': { CRON_EXIT: '143', CRON_ERR: '' },
  })) {
    test('writes nothing when crontab -l fails with ' + name, async () => {
      writeFileSync(table, mine);
      const result = await withEnv(env(failure), async () => install());
      expect(readFileSync(table, 'utf8')).toBe(mine);
      expect(result.status).toBe('needs_attention');
      expect(result.detail).toContain('crontab was left unchanged');
      expect(existsSync(wrapper)).toBe(false);

      await withEnv(env(), async () => install());
      const installed = readFileSync(table, 'utf8');
      await withEnv(env(failure), async () => { expect(uninstall).toThrow(/crontab was left unchanged.*The pull script is deleted/); });
      expect(readFileSync(table, 'utf8')).toBe(installed);
      expect(existsSync(wrapper)).toBe(false);
      await withEnv(env(), async () => { expect(uninstall()).toBe(true); });
      expect(readFileSync(table, 'utf8')).toBe(mine);
    });
  }

  for (const message of ['no crontab for alice-example', 'crontab: no crontab for alice-example', "crontab: can't open 'alice-example': No such file or directory"]) {
    test('installs its line for a user without a crontab: ' + message, async () => {
      const result = await withEnv(env({ CRON_EXIT: '1', CRON_ERR: message }), async () => install());
      expect(result.status).toBe('fixed');
      expect(readFileSync(table, 'utf8').trim().split('\n')).toHaveLength(1);
      await withEnv(env(), async () => { expect(uninstall()).toBe(true); });
    });
  }

  test('keeps blank lines and comments, and leaves a table alone that is not UTF-8', async () => {
    const theirs = 'MAILTO=""\n\n# nightly\n\n' + mine;
    writeFileSync(table, theirs);
    await withEnv(env(), async () => {
      expect(install().status).toBe('fixed');
      expect(readFileSync(table, 'utf8').startsWith(theirs)).toBe(true);
      expect(uninstall()).toBe(true);
      expect(readFileSync(table, 'utf8')).toBe(theirs);

      const latin1 = Buffer.from('0 2 * * * /usr/local/bin/caf\u00e9.sh\n', 'latin1');
      writeFileSync(table, latin1);
      expect(install().detail).toContain('not UTF-8');
      expect(readFileSync(table).equals(latin1)).toBe(true);
    });
  });

  test('a removal on a machine that lost its crontab command deletes the script and says the crontab was not changed', async () => {
    writeFileSync(table, mine);
    await withEnv(env(), async () => install());
    const installed = readFileSync(table, 'utf8');
    const empty = join(root, 'empty-bin');
    mkdirSync(empty);
    await withEnv(env({ PATH: empty }), async () => { expect(uninstall).toThrow('crontab was left unchanged'); });
    expect(readFileSync(table, 'utf8')).toBe(installed);
    expect(existsSync(wrapper)).toBe(false);
    await withEnv(env({ PATH: empty }), async () => { expect(uninstall()).toBe(false); });
  });

  test('the scheduled pull uses no database, so a database address set above its line in the crontab cannot send it to another brain', async () => {
    const git = (dir: string, ...args: string[]) => execFileSync('git', ['-C', dir, '-c', 'user.name=Alice Example', '-c', 'user.email=alice-example@example.invalid', ...args], { encoding: 'utf8' }).trim();
    const [bare, work, other] = ['remote.git', 'pulled', 'other'].map((name) => join(root, name)) as [string, string, string];
    execFileSync('git', ['init', '-q', '--bare', '-b', 'main', bare]);
    git(root, 'clone', '-q', bare, other);
    git(other, 'checkout', '-q', '-B', 'main');
    git(other, 'commit', '-q', '--allow-empty', '-m', 'first');
    git(other, 'push', '-q', 'origin', 'main');
    git(root, 'clone', '-q', bare, work);
    git(other, 'commit', '-q', '--allow-empty', '-m', 'second');
    git(other, 'push', '-q', 'origin', 'main');

    writeFileSync(join(root, 'bin', 'gbrain'), '#!/bin/sh\nexec "' + process.execPath + '" "' + join(import.meta.dir, '..', 'src', 'cli.ts') + '" "$@"\n', { mode: 0o755 });
    let connections = 0;
    const database = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { open(s) { connections++; s.end(); }, data() {} } });
    const url = 'postgres://alice-example@127.0.0.1:' + database.port + '/other';
    try {
      writeFileSync(table, 'GBRAIN_DATABASE_URL=' + url + '\n');
      await withEnv(env({ GBRAIN_CLI_PATH: undefined }), async () => { expect(installDurabilityCron('pulled', work, 'main', 1800, false, 'linux').status).toBe('fixed'); });
      const job = env({ GBRAIN_DATABASE_URL: url, DATABASE_URL: url, GBRAIN_BRAIN_ID: 'other', GBRAIN_GIT_ALLOW_FILE_TRANSPORT: '1' });
      expect(await withEnv(job, () => Bun.spawn(['bash', join(root, '.gbrain', 'brain-pull-pulled.sh')], { env: { ...process.env }, stdout: 'ignore', stderr: 'inherit' }).exited)).toBe(0);
      expect(git(work, 'log', '-1', '--format=%s')).toBe('second');
      expect(connections).toBe(0);
    } finally { database.stop(true); }
  }, 60_000);

  test('two repositories hardened at the same moment both keep their line', async () => {
    writeFileSync(table, mine);
    const mod = join(import.meta.dir, '..', 'src', 'core', 'brain-repo-durability.ts');
    const installIn = (id: string) => Bun.spawn([process.execPath, '-e', 'const m = await import(' + JSON.stringify(mod) + '); console.log(m.installDurabilityCron(' + JSON.stringify(id) + ', ' + JSON.stringify(repo) + ", 'main', 1800, false, 'linux').status)"],
      { env: { ...process.env, CRON_SLEEP: '2' }, stdout: 'pipe', stderr: 'inherit' });
    await withEnv(env(), async () => {
      const both = ['notes', 'blog'].map(installIn);
      for (const p of both) expect((await new Response(p.stdout).text()).trim()).toBe('fixed');
    });
    const lines = readFileSync(table, 'utf8').trim().split('\n');
    expect(lines).toContain(mine.trim());
    expect(lines.filter((l) => /# com\.gbrain\.brain-pull\.(notes|blog)$/.test(l))).toHaveLength(2);
  }, 60_000);

  test('without a sign of a schedule, an unreadable crontab is a note and not a failure', async () => {
    writeFileSync(table, mine);
    await withEnv(env({ CRON_EXIT: '1', CRON_ERR: 'crontab: Permission denied' }), async () => {
      const [cron] = await unhardenBrainRepo({ repoPath: repo, sourceId: 'never-installed' });
      expect(cron).toMatchObject({ step: 'cron', status: 'skipped' });
      expect(cron!.detail).toContain('could not be checked');
      expect(cron!.detail).toContain('# com.gbrain.brain-pull.never-installed');
    });
    expect(readFileSync(table, 'utf8')).toBe(mine);
  });

  test('a removal repeated after its first try deleted the script says that the crontab could not be checked', async () => {
    const denied = env({ CRON_EXIT: '1', CRON_ERR: 'crontab: Permission denied' });
    writeFileSync(table, mine);
    await withEnv(env(), async () => install());
    await withEnv(denied, async () => {
      await expect(unhardenBrainRepo({ repoPath: repo, sourceId: 'notes' })).rejects.toThrow('crontab was left unchanged');
      expect((await unhardenBrainRepo({ repoPath: repo, sourceId: 'notes' }))[0]!.detail).toContain('could not be checked');
    });
    await withEnv(env(), async () => { expect((await unhardenBrainRepo({ repoPath: repo, sourceId: 'notes' }))[0]!.status).toBe('fixed'); });
    expect(readFileSync(table, 'utf8')).toBe(mine);
  });

  const other = join(root, 'other-notes');
  const theirs: Record<string, [(script: string) => string, string]> = {
    'the user changed': [(s) => s.replace('exec ', '/usr/local/bin/backup.sh\nexec '), 'not what gbrain writes'],
    'the user added a command to the last line of': [(s) => s.trimEnd() + '; /usr/local/bin/backup.sh\n', 'not what gbrain writes'],
    'gbrain wrote for another source': [(s) => s.replace('(notes)', '(blog)'), 'not what gbrain writes'],
    'gbrain wrote for another folder': [(s) => s.replaceAll(repo, other), 'it pulls ' + other],
  };
  for (const [name, [edit, why]] of Object.entries(theirs)) {
    test('leaves and names a script that ' + name, async () => {
      writeFileSync(table, mine);
      await withEnv(env(), async () => {
        install();
        const [script, installed] = [edit(readFileSync(wrapper, 'utf8')), readFileSync(table, 'utf8')];
        writeFileSync(wrapper, script);
        for (const verifyCronOwnership of [true, false]) {
          const [cron] = await unhardenBrainRepo({ repoPath: repo, sourceId: 'notes', verifyCronOwnership });
          expect(cron!.status).toBe('skipped');
          expect(cron!.detail).toContain(wrapper);
          expect(cron!.detail).toContain(why);
        }
        expect(readFileSync(wrapper, 'utf8')).toBe(script);
        expect(readFileSync(table, 'utf8')).toBe(installed);
      });
    });
  }

  test("deletes every form of the script that gbrain has written, also for a folder with a quote in its name", async () => {
    const quoted = join(root, "alice's notes");
    const q = (s: string) => s.replace(/'/g, "'\\''");
    const now = renderCronWrapper('notes', quoted, 'main', '/usr/bin/gbrain', join(root, 'push.log'));
    const echo = (why: string) => '  echo "$(date -u +%FT%TZ) [cron] ' + why + ', skipping: ' + q(quoted) + '" >> "' + join(root, 'push.log') + '" 2>/dev/null || true';
    const v0_45 = now.replace(/^ {2}printf [^]*?true$/m, () => echo('not a git work tree'));
    const v0_42 = v0_45.replace(/^if ! git .*$/m, () => "if [ ! -d '" + q(quoted) + "/.git' ]; then").replace(/^ {2}echo .*$/m, () => echo('path gone'));
    expect(new Set([now, v0_45, v0_42]).size).toBe(3);
    writeFileSync(table, mine);
    await withEnv(env(), async () => {
      for (const script of [now, v0_45, v0_42]) {
        mkdirSync(join(root, '.gbrain'), { recursive: true });
        writeFileSync(wrapper, script);
        expect(removeDurabilityCron('notes', false, quoted, 'linux')).toBe(true);
        expect(existsSync(wrapper)).toBe(false);
      }
    });
  });

  test('deleting a source keeps the schedule that another repository installs under the same id at that moment', async () => {
    writeFileSync(table, mine);
    const mod = join(import.meta.dir, '..', 'src', 'core', 'brain-repo-durability.ts');
    await withEnv(env(), async () => {
      install();
      const reading = join(root, 'reading');
      writeFileSync(join(root, 'bin', 'slow-crontab'), '#!/bin/sh\n[ "$1" = -l ] && { touch "' + reading + '"; sleep 2; }\nexec "' + join(root, 'bin', 'crontab') + '" "$@"\n', { mode: 0o755 });
      mkdirSync(join(root, 'slow'));
      execFileSync('ln', ['-s', join(root, 'bin', 'slow-crontab'), join(root, 'slow', 'crontab')]);
      const installing = Bun.spawn([process.execPath, '-e', 'const m = await import(' + JSON.stringify(mod) + "); console.log(m.installDurabilityCron('notes', " + JSON.stringify(other) + ", 'main', 1800, false, 'linux').status)"],
        { env: { ...process.env, PATH: join(root, 'slow') + ':' + process.env.PATH }, stdout: 'pipe', stderr: 'inherit' });
      while (!existsSync(reading)) await Bun.sleep(10);
      expect(readFileSync(wrapper, 'utf8')).toContain(repo);
      await teardownDeletedSourceDurability('notes', repo);
      expect((await new Response(installing.stdout).text()).trim()).toBe('fixed');
    });
    expect(readFileSync(wrapper, 'utf8')).toContain(other);
    expect(readFileSync(table, 'utf8')).toContain('# com.gbrain.brain-pull.notes');
  }, 60_000);
});
