/**
 * `gbrain upgrade` on a source clone that did not get to its end: `bun install` failed after Git moved it, or the
 * migrations did (#13327).
 *
 * 1. Protects: new source on the previous release's packages is a failed upgrade: non-zero, no post-upgrade, recorded with
 *    the command that finishes it. The next upgrade takes the whole way again with its own options, whatever is in
 *    node_modules; a refused channel still changes nothing, and doctor keeps naming it until an upgrade got to its end.
 * 2. Fails when: the clone's own version or its installed packages count as proof that the upgrade finished.
 * 3. Real seams: real Git against a local bare repository and the real upgrade in its own process; `bun install`, the new
 *    release's CLI, the stable record and `git ls-remote` are stand-ins, so nothing touches the network.
 */
import { afterAll, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { cloneRecovery } from '../src/commands/upgrade-clone.ts';
import { VERSION } from '../src/version.ts';

const REPO = resolve(import.meta.dir, '..');
const roots: string[] = [];
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=Alice Example', '-c', 'user.email=alice@example.com', '-c', 'commit.gpgsign=false', ...args],
  { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { PATH: process.env.PATH ?? '', HOME: cwd, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } });

const OLDER = '0.0.2';

/** A clone at 0.0.1 whose origin is at 99.0.0. `bun install` and `post-upgrade` exit with the codes in install-exit and post-exit. */
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'gbrain-clone-packages-'));
  roots.push(root);
  const seed = join(root, 'seed'), origin = join(root, 'garrytan', 'gbrain'), clone = join(root, "it's a clone"), bin = join(root, 'bin'), calls = join(root, 'calls.log');
  for (const d of [join(seed, 'src'), join(root, 'garrytan'), bin, join(root, '.gbrain')]) mkdirSync(d, { recursive: true });
  const release = (version: string) => writeFileSync(join(seed, 'package.json'), `${JSON.stringify({ name: 'gbrain', version })}\n`);
  release('0.0.1');
  writeFileSync(join(seed, '.gitignore'), 'node_modules\nsrc/driver.ts\n');
  writeFileSync(join(seed, 'src', 'cli.ts'), `import { appendFileSync, readFileSync } from 'node:fs';
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(calls)}, 'gbrain ' + args.join(' ') + '\\n');
if (args[0] === '--version') console.log('gbrain ' + JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version);
if (args[0] === 'post-upgrade') process.exit(Number(readFileSync(${JSON.stringify(join(root, 'post-exit'))}, 'utf8')));
`);
  git(seed, 'init', '-q'); git(seed, 'add', '-A'); git(seed, 'commit', '-qm', 'old');
  git(root, 'clone', '-q', '--bare', seed, origin);
  git(root, 'clone', '-q', origin, clone);
  release('99.0.0');
  git(seed, 'commit', '-qam', 'new'); git(seed, 'tag', 'v99.0.0'); git(seed, 'push', '-q', origin, 'HEAD', 'v99.0.0');
  const commit = git(seed, 'rev-parse', 'HEAD').trim();
  const second = join(root, 'second');
  git(root, 'clone', '-q', origin, second); git(second, 'reset', '-q', '--hard', 'HEAD~1');
  for (const dir of [clone, second]) {
    mkdirSync(join(dir, 'node_modules', 'example-dep'), { recursive: true });
    writeFileSync(join(dir, 'src', 'driver.ts'), `const stable = await Bun.file(${JSON.stringify(join(root, 'stable.json'))}).text();
globalThis.fetch = (async (url: unknown) => String(url).endsWith('/stable-record/stable.json') ? new Response(stable) : new Response('', { status: 404 })) as typeof fetch;
const { runUpgrade } = await import(${JSON.stringify(join(REPO, 'src/commands/upgrade.ts'))});
const { currentExitCode, _resetCliExitVerdictForTests } = await import(${JSON.stringify(join(REPO, 'src/core/cli-force-exit.ts'))});
_resetCliExitVerdictForTests();
await runUpgrade(process.argv.slice(2));
process.exit(currentExitCode());
`);
  }
  /** Every install leaves the new release's manifest behind, also one that fails before the package's files are there. */
  writeFileSync(join(bin, 'bun'), `#!/bin/sh\n[ "$1" = --version ] && { echo 1.4.9; exit 0; }\necho "bun $*" >> '${calls}'\necho '{"version":"2.0.0"}' > node_modules/example-dep/package.json\nexit "$(cat '${root}/install-exit')"\n`, { mode: 0o755 });
  writeFileSync(join(bin, 'git'), `#!/bin/sh\n[ "$1" = ls-remote ] && { cat '${root}/tags'; exit 0; }\nexec '${Bun.which('git')}' "$@"\n`, { mode: 0o755 });
  const env = { PATH: `${bin}:${process.env.PATH ?? ''}`, HOME: root, GBRAIN_HOME: root, GIT_CONFIG_NOSYSTEM: '1' };
  const exits = (install: number, post = 0) => { writeFileSync(join(root, 'install-exit'), String(install)); writeFileSync(join(root, 'post-exit'), String(post)); };
  /** What the stable record names; null: the channel has no usable release. */
  const stable = (version: string | null) => {
    writeFileSync(join(root, 'stable.json'), JSON.stringify({ schema: 1, channel: 'stable', version, commit, tree: 'f'.repeat(40), soak_run: 'https://github.com/garrytan/gbrain/actions/runs/123456', known_bad: [] }));
    writeFileSync(join(root, 'tags'), version ? `${commit}\trefs/tags/stable\n${commit}\trefs/tags/v${version}\n` : '');
  };
  exits(1); stable('99.0.0');
  const upgradeIn = (dir: string, ...args: string[]) => {
    writeFileSync(calls, '');
    const r = Bun.spawnSync([process.execPath, '--no-env-file', join(dir, 'src', 'driver.ts'), '--no-bun-floor-check', '--no-restart', ...args], { cwd: root, env, stdin: 'ignore' });
    return { code: r.exitCode, out: r.stdout.toString() + r.stderr.toString(), calls: readFileSync(calls, 'utf8').split('\n').filter(l => /^bun|post-upgrade/.test(l)) };
  };
  const errors = () => existsSync(join(root, '.gbrain', 'upgrade-errors.jsonl')) ? readFileSync(join(root, '.gbrain', 'upgrade-errors.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l)) : [];
  /** doctor's upgrade_errors as the clone at the release would say it: its root and version, a current schema. */
  const doctor = () => {
    const code = `const { checkUpgradeErrors } = await import(${JSON.stringify(join(REPO, 'src/commands/doctor/checks/upgrade-health.ts'))});
console.log(JSON.stringify(await checkUpgradeErrors({ getConfig: async () => '999999' }, ${JSON.stringify(clone)})));
process.exit(0);`;
    const r = Bun.spawnSync([process.execPath, '--no-env-file', '-e', code], { cwd: root, env, stdin: 'ignore' });
    return JSON.parse(r.stdout.toString() || JSON.stringify({ error: r.stderr.toString() }));
  };
  return { clone, exits, stable, upgrade: (...args: string[]) => upgradeIn(clone, ...args), upgradeSecond: () => upgradeIn(second), errors, doctor, at: () => JSON.parse(readFileSync(join(clone, 'package.json'), 'utf8')).version };
}

const ALL = ['bun install', 'gbrain post-upgrade'];

test.each(['alpha', 'stable'])('on %s a clone that moved without its packages is a failed upgrade that names and records the finishing step', channel => {
  const fx = fixture();
  const failed = fx.upgrade('--channel', channel);
  expect(fx.at()).toBe('99.0.0');
  expect(failed.code, failed.out).toBe(1);
  expect(failed.out).not.toContain('Upgrade complete');
  expect(failed.calls).toEqual(['bun install']);
  const step = cloneRecovery(fx.clone);
  expect(step).toBe(`cd '${fx.clone.replace("'", "'\\''")}' && bun install && gbrain upgrade`);
  expect(failed.out).toContain(step);
  expect(fx.errors()).toEqual([expect.objectContaining({ phase: 'clone-install', from_version: VERSION, to_version: '99.0.0', hint: step })]);

  fx.exits(0);
  const finished = fx.upgrade('--channel', channel);
  expect(finished.code, finished.out).toBe(0);
  expect(finished.out).toContain(`Finishing the upgrade of this clone from gbrain ${VERSION}`);
  expect(finished.out).toContain('Migrations: complete');
  expect(finished.calls).toEqual(ALL);
  expect(fx.upgrade('--channel', channel).out).not.toContain('Finishing the upgrade');
}, 60_000);

test('control: an install that works upgrades and runs post-upgrade', () => {
  const fx = fixture();
  fx.exits(0);
  const r = fx.upgrade();
  expect(r.code, r.out).toBe(0);
  expect(r.out).toContain('Upgrade complete. Now running: gbrain 99.0.0');
  expect(r.calls).toEqual(ALL);
  expect(fx.errors()).toEqual([]);
}, 60_000);

test.each([['at', VERSION], ['behind', OLDER]])('with the stable release %s the clone, the next upgrade retries until it got to its end, then there is nothing to do', (_, release) => {
  const fx = fixture();
  fx.upgrade();
  fx.stable(release);
  const preview = fx.upgrade('--dry-run', '--json');
  expect(JSON.parse(preview.out)).toMatchObject({ dry_run: true, action: 'finish_clone_upgrade' });
  expect(fx.upgrade('--dry-run').out).toContain(`Would finish the upgrade of this clone from gbrain ${VERSION}`);
  expect(preview.calls).toEqual([]);
  const again = fx.upgrade();
  expect(again.calls).toEqual(['bun install']);
  expect(again.code, again.out).toBe(1);

  fx.exits(0, 1);
  const migrations = fx.upgrade();
  expect(migrations.calls).toEqual(ALL);
  expect(migrations.code, migrations.out).toBe(1);
  expect(migrations.out).toContain('Migrations: failed');
  expect(fx.errors().at(-1)).toMatchObject({ phase: 'post-upgrade', from_version: VERSION, to_version: '99.0.0' });

  fx.exits(0);
  const done = fx.upgrade();
  expect(done.calls).toEqual(ALL);
  expect(done.code, done.out).toBe(0);
  expect(done.out).toContain('Migrations: complete');

  expect(JSON.parse(fx.upgrade('--dry-run', '--json').out)).toMatchObject({ action: 'none' });
  const none = fx.upgrade();
  expect(none.calls).toEqual([]);
  expect(none.code, none.out).toBe(0);
}, 60_000);

test('migrations another process is running finish the upgrade: exit 0, and the summary says they run', () => {
  const fx = fixture();
  fx.upgrade();
  fx.stable(VERSION);
  fx.exits(0, 75);
  const r = fx.upgrade();
  expect(r.code, r.out).toBe(0);
  expect(r.out).toContain('Migrations: running');
  expect(r.calls).toEqual(ALL);
  expect(fx.upgrade().calls).toEqual([]);
}, 60_000);

test('--swap-only finishes the install and leaves the migrations to the next start', () => {
  const fx = fixture();
  fx.upgrade();
  fx.stable(VERSION);
  fx.exits(0);
  const r = fx.upgrade('--swap-only');
  expect(r.code, r.out).toBe(0);
  expect(r.calls).toEqual(['bun install']);
  expect(fx.upgrade().calls).toEqual([]);
}, 60_000);

test('a refused channel installs nothing and runs no migrations, and the upgrade stays unfinished', () => {
  const fx = fixture();
  fx.upgrade();
  fx.exits(0);
  const invalid = fx.upgrade('--channel', 'nonsense');
  expect(invalid.code, invalid.out).toBe(2);
  expect(invalid.calls).toEqual([]);
  fx.stable(null);
  const unusable = fx.upgrade();
  expect(unusable.code, unusable.out).not.toBe(0);
  expect(unusable.calls).toEqual([]);
  fx.stable(VERSION);
  expect(fx.upgrade().calls).toEqual(ALL);
}, 60_000);

test('a clone with no unfinished upgrade is left alone when the stable release is at or behind it, whatever its packages look like', () => {
  const fx = fixture();
  fx.exits(0);
  for (const release of [VERSION, OLDER]) {
    fx.stable(release);
    const r = fx.upgrade();
    expect(r.code, r.out).toBe(0);
    expect(r.calls).toEqual([]);
  }
  expect(fx.at()).toBe('0.0.1');
}, 60_000);

test('a clone put back on its old commit has no unfinished upgrade', () => {
  const fx = fixture();
  const before = git(fx.clone, 'rev-parse', 'HEAD').trim();
  fx.upgrade();
  git(fx.clone, 'reset', '-q', '--hard', before);
  fx.stable(VERSION);
  expect(fx.upgrade().calls).toEqual([]);
}, 60_000);

test('a second clone on the same gbrain home that finishes its upgrade leaves the first one unfinished', () => {
  const fx = fixture();
  fx.upgrade();
  fx.exits(0);
  const second = fx.upgradeSecond();
  expect(second.calls).toEqual(ALL);
  expect(second.code, second.out).toBe(0);
  fx.stable(VERSION);
  expect(fx.doctor()).toMatchObject({ status: 'warn' });
  expect(fx.upgradeSecond().calls).toEqual([]);
  expect(fx.upgrade().calls).toEqual(ALL);
}, 60_000);

test('doctor names the unfinished upgrade, also with a current schema and version and complete-looking packages, until one got to its end', () => {
  const fx = fixture();
  fx.upgrade();
  // The version the ledger names is not newer than the running one: by version and schema alone it reads as resolved.
  const ledger = join(fx.clone, '..', '.gbrain', 'upgrade-errors.jsonl');
  const resolved = () => writeFileSync(ledger, readFileSync(ledger, 'utf8').replaceAll(`"from_version":"${VERSION}"`, `"from_version":"${OLDER}"`).replaceAll('"to_version":"99.0.0"', `"to_version":"${VERSION}"`));
  resolved();
  const warning = { status: 'warn', message: expect.stringContaining(cloneRecovery(fx.clone)) };
  expect(fx.doctor()).toMatchObject(warning);
  fx.exits(0, 1);
  fx.upgrade();
  resolved();
  expect(fx.errors().at(-1)).toMatchObject({ phase: 'post-upgrade' });
  expect(fx.doctor()).toMatchObject(warning);
  fx.exits(0);
  fx.upgrade();
  expect(fx.doctor()).toMatchObject({ status: 'ok' });
}, 60_000);
