/**
 * #13202: writing a crontab replaces the whole table, so `gbrain sources harden` writes it only after reading it, changes
 * only its own line, and holds one lock so that two of them cannot drop each other's line.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { installDurabilityCron, removeDurabilityCron } from '../src/core/brain-repo-durability.ts';
import { fakeAccountHome } from './helpers/fake-account.ts';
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
    '  [ -n "${CRON_HANG:-}" ] && { echo "no crontab for alice-example" >&2; trap "kill \\$!; exit 1" TERM; sleep 60 >/dev/null 2>&1 & wait; }',
    '  cat "' + table + '"; sleep "${CRON_SLEEP:-0}"; exit 0',
    'fi',
    'cat > "' + table + '"', '',
  ].join('\n'), { mode: 0o755 });
  fakeAccountHome(join(root, 'bin'), root);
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
    });
  }

  test('writes nothing when crontab -l is stopped after 15 seconds, even if it printed "no crontab"', async () => {
    writeFileSync(table, mine);
    const result = await withEnv(env({ CRON_HANG: '1' }), async () => install());
    expect(readFileSync(table, 'utf8')).toBe(mine);
    expect(result.status).toBe('needs_attention');
    expect(result.detail).toContain('crontab was left unchanged');
  }, 60_000);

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
      const latin1 = Buffer.from('0 2 * * * /usr/local/bin/caf\u00e9.sh\n', 'latin1');
      writeFileSync(table, latin1);
      expect(install().detail).toContain('not UTF-8');
      expect(readFileSync(table).equals(latin1)).toBe(true);
    });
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

  const readOnly = join(root, 'read-only-home');
  const one = { HOME: root, GBRAIN_HOME: root }, second = join(root, 'second-brain');
  for (const [name, other] of Object.entries({
    'two repositories': one,
    'two brains': { HOME: root, GBRAIN_HOME: second },
    'two brains with different HOME values': { HOME: second, GBRAIN_HOME: second },
    'two brains, one without HOME': { HOME: undefined, GBRAIN_HOME: second },
    'two brains under a HOME that cannot be written': { HOME: readOnly, GBRAIN_HOME: second },
  })) {
    test(name + ' hardened at the same moment both keep their line', async () => {
      mkdirSync(readOnly, { recursive: true, mode: 0o500 });
      writeFileSync(table, mine);
      const mod = join(import.meta.dir, '..', 'src', 'core', 'brain-repo-durability.ts');
      const first = other.HOME === readOnly ? { ...one, HOME: readOnly } : one;
      const installIn = (id: string, homes: Record<string, string | undefined>) => Bun.spawn([process.execPath, '-e', 'const m = await import(' + JSON.stringify(mod) + '); console.log(m.installDurabilityCron(' + JSON.stringify(id) + ', ' + JSON.stringify(repo) + ", 'main', 1800, false, 'linux').status)"],
        { env: { ...process.env, CRON_SLEEP: '2', ...homes }, stdout: 'pipe', stderr: 'inherit' });
      await withEnv(env(), async () => {
        for (const p of [installIn('notes', first), installIn('blog', other)]) expect((await new Response(p.stdout).text()).trim()).toBe('fixed');
      });
      const lines = readFileSync(table, 'utf8').trim().split('\n');
      expect(lines).toContain(mine.trim());
      expect(lines.filter((l) => /# com\.gbrain\.brain-pull\.(notes|blog)$/.test(l))).toHaveLength(2);
    }, 60_000);
  }

  const unwritable = join(repo, 'a-file', 'long-'.repeat(40));
  for (const [name, account, why] of [
    ['cannot be written', unwritable, "its lock file can't be opened, " + join(unwritable, '.gbrain', 'crontab.lock')],
    ['is unknown', '', 'names no home folder to lock it in'],
  ] as const) {
    test('writes nothing when the home folder in the account record ' + name, async () => {
      writeFileSync(join(repo, 'a-file'), '');
      mkdirSync(join(root, 'other-account'), { recursive: true });
      fakeAccountHome(join(root, 'other-account'), account);
      writeFileSync(table, mine);
      const result = await withEnv(env({ PATH: join(root, 'other-account') + ':' + join(root, 'bin') + ':' + process.env.PATH }), async () => install());
      expect(result.status).toBe('needs_attention');
      expect(result.detail).toContain('the crontab was left unchanged: ');
      expect(result.detail).toContain(why);
      expect(readFileSync(table, 'utf8')).toBe(mine);
    });
  }

  test('finds its own line again: harden twice, or after an older gbrain, leaves one line, and removal takes it out', async () => {
    for (const older of ['', '*/30 * * * * ' + wrapper + ' # com.gbrain.brain-pull.notes\n', "*/15 * * * * '" + wrapper + "' # com.gbrain.brain-pull.notes\n"]) {
      writeFileSync(table, mine + older);
      await withEnv(env(), async () => {
        expect(install().status).toBe('fixed');
        expect(install().status).toBe('fixed');
        expect(readFileSync(table, 'utf8')).toBe(mine + "*/30 * * * * '" + wrapper + "' # com.gbrain.brain-pull.notes\n");
        expect(uninstall()).toBe(true);
      });
      expect(readFileSync(table, 'utf8')).toBe(mine);
      expect(existsSync(wrapper)).toBe(false);
    }
  });

  const line = "*/30 * * * * '" + wrapper + "' # com.gbrain.brain-pull.notes";
  for (const [name, edited] of Object.entries({
    'runs their own command first': line.replace("* '", "* /usr/local/bin/backup.sh && '"),
    'runs their own command last': line.replace("' #", "'; /usr/local/bin/backup.sh #"),
    'runs at another time': line.replace('*/30 *', '0 6'),
    'is switched off': '#' + line,
    'lost its comment': line.replace(/ # .*/, ''),
    'has more in its comment': line + ' keep',
    'starts a script in another folder': line.replace(root, '/home/bob-example'),
    'kept only its comment': '0 6 * * * /usr/local/bin/pull-all # com.gbrain.brain-pull.notes',
  })) {
    test('leaves a line that the user edited, names it and adds no second schedule: it ' + name, async () => {
      for (const before of [mine + edited + '\n', mine + edited + '\n' + line + '\n']) {
        writeFileSync(table, before);
        const result = await withEnv(env(), async () => install());
        expect(result.status).toBe('needs_attention');
        expect(result.detail).toContain('nothing was scheduled');
        expect(result.detail).toContain("line 2 of it already names this source's pull");
        expect(result.detail).toContain('crontab -e');
        expect(result.detail).toContain('The pull script ' + wrapper + ' now pulls ' + repo);
        expect(result.detail).not.toContain('backup.sh');
        expect(readFileSync(table, 'utf8')).toBe(before);
      }
    });
  }

  test('two brains with the same source id: the second is told that it got no schedule, and the first keeps its own', async () => {
    writeFileSync(table, mine);
    const second = join(root, 'second-brain');
    const harden = (home: string) => withEnv(env({ GBRAIN_HOME: home }), async () => install());
    expect((await harden(root)).status).toBe('fixed');
    const first = readFileSync(table, 'utf8');
    const result = await harden(second);
    expect(result.status).toBe('needs_attention');
    expect(result.detail).toContain('If it belongs to another brain that has a source with the same id, keep it');
    expect(readFileSync(table, 'utf8')).toBe(first);
    expect(result.detail).toContain('add this source under another id if you want both pulled');
    expect((await harden(root)).status).toBe('fixed');
    expect(readFileSync(table, 'utf8')).toBe(first);
    rmSync(second, { recursive: true, force: true });
  });

  test('hardening keeps its schedule when another repository with the same id is removed at that moment', async () => {
    const other = join(root, 'other-notes');
    writeFileSync(table, mine);
    const mod = join(import.meta.dir, '..', 'src', 'core', 'brain-repo-durability.ts');
    await withEnv(env(), async () => {
      install();
      const read = join(root, 'read');
      mkdirSync(join(root, 'slow'));
      writeFileSync(join(root, 'slow', 'crontab'), '#!/bin/sh\n"' + join(root, 'bin', 'crontab') + '" "$@" || exit 1\n[ "$1" = -l ] && { touch "' + read + '"; sleep 2; }\nexit 0\n', { mode: 0o755 });
      const hardening = Bun.spawn([process.execPath, '-e', 'const m = await import(' + JSON.stringify(mod) + "); console.log(m.installDurabilityCron('notes', " + JSON.stringify(other) + ", 'main', 1800, false, 'linux').status)"],
        { env: { ...process.env, PATH: join(root, 'slow') + ':' + process.env.PATH }, stdout: 'pipe', stderr: 'inherit' });
      while (!existsSync(read)) await Bun.sleep(10);
      expect(uninstall()).toBe(false);
      expect((await new Response(hardening.stdout).text()).trim()).toBe('fixed');
    });
    expect(readFileSync(wrapper, 'utf8')).toContain(other);
    expect(readFileSync(table, 'utf8')).toContain(line);
  }, 60_000);

  test("replaces its line next to another source's line whose id starts the same", async () => {
    const sibling = line.replaceAll('notes', 'notes-archive');
    writeFileSync(table, sibling + '\n');
    await withEnv(env(), async () => { expect(install().status).toBe('fixed'); });
    expect(readFileSync(table, 'utf8')).toBe(sibling + '\n' + line + '\n');
  });
});
