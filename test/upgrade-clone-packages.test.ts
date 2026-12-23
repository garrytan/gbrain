/**
 * `gbrain upgrade` on a source clone whose `bun install` fails after Git moved it (#13327).
 *
 * 1. Protects: new source on the previous release's packages is a failed upgrade: non-zero, no post-upgrade, recorded with
 *    the command that finishes it; the next upgrade finishes it, and doctor keeps naming it until then.
 * 2. Fails when: the clone's own version counts as proof that its packages are installed.
 * 3. Real seams: real Git against a local bare repository and the real upgrade; `bun` is a stand-in that writes the package
 *    it "installs", so nothing touches the network.
 */
import { afterAll, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { cloneRecovery, finishCloneUpgrade, outdatedClonePackages } from '../src/commands/upgrade-clone.ts';
import { currentExitCode, _resetCliExitVerdictForTests } from '../src/core/cli-force-exit.ts';

const REPO = resolve(import.meta.dir, '..');
const roots: string[] = [];
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=Alice Example', '-c', 'user.email=alice@example.com', '-c', 'commit.gpgsign=false', ...args],
  { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { PATH: process.env.PATH ?? '', HOME: cwd, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } });

/** A clone at 0.0.1 whose origin is at 99.0.0 with a newer example-dep. `bun install` exits with the code in install-exit. */
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'gbrain-clone-packages-'));
  roots.push(root);
  const seed = join(root, 'seed'), origin = join(root, 'garrytan', 'gbrain'), clone = join(root, "it's a clone"), bin = join(root, 'bin'), calls = join(root, 'calls.log');
  for (const d of [join(seed, 'src'), join(root, 'garrytan'), bin, join(root, '.gbrain')]) mkdirSync(d, { recursive: true });
  const release = (version: string, dep: string) => {
    writeFileSync(join(seed, 'package.json'), `${JSON.stringify({ name: 'gbrain', version, dependencies: { 'example-dep': `^${dep}`, 'git-dep': 'github:example/git-dep' } })}\n`);
    writeFileSync(join(seed, 'bun.lock'), `{\n  "packages": {\n    "example-dep": ["example-dep@${dep}", "", {}, "sha512-x"],\n\n    "git-dep": ["git-dep@github:example/git-dep#abc", {}, "abc"],\n  }\n}\n`);
  };
  release('0.0.1', '1.0.0');
  writeFileSync(join(seed, '.gitignore'), 'node_modules\nsrc/driver.ts\n');
  writeFileSync(join(seed, 'src', 'cli.ts'), `import { appendFileSync, readFileSync } from 'node:fs';\nconst args = process.argv.slice(2);\nappendFileSync(${JSON.stringify(calls)}, 'gbrain ' + args.join(' ') + '\\n');\nif (args[0] === '--version') console.log('gbrain ' + JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version);\n`);
  git(seed, 'init', '-q'); git(seed, 'add', '-A'); git(seed, 'commit', '-qm', 'old');
  git(root, 'clone', '-q', '--bare', seed, origin);
  git(root, 'clone', '-q', origin, clone);
  release('99.0.0', '2.0.0');
  git(seed, 'commit', '-qam', 'new'); git(seed, 'push', '-q', origin, 'HEAD');
  const installed = join(clone, 'node_modules', 'example-dep', 'package.json');
  mkdirSync(join(installed, '..'), { recursive: true });
  writeFileSync(installed, '{"version":"1.0.0"}');
  writeFileSync(join(clone, 'src', 'driver.ts'), `const { runUpgrade } = await import(${JSON.stringify(join(REPO, 'src/commands/upgrade.ts'))});\nconst { currentExitCode } = await import(${JSON.stringify(join(REPO, 'src/core/cli-force-exit.ts'))});\nawait runUpgrade(process.argv.slice(2));\nprocess.exit(currentExitCode());\n`);
  writeFileSync(join(root, 'install-exit'), '1');
  writeFileSync(join(bin, 'bun'), `#!/bin/sh\n[ "$1" = --version ] && { echo 1.4.9; exit 0; }\necho "bun $*" >> '${calls}'\ncode=$(cat '${root}/install-exit')\n[ "$code" = 0 ] && echo '{"version":"2.0.0"}' > node_modules/example-dep/package.json\nexit "$code"\n`, { mode: 0o755 });
  const env = { PATH: `${bin}:${process.env.PATH ?? ''}`, HOME: root, GBRAIN_HOME: root, GBRAIN_RELEASE_CHANNEL: 'alpha', GIT_CONFIG_NOSYSTEM: '1' };
  const upgrade = () => {
    writeFileSync(calls, '');
    const r = Bun.spawnSync([process.execPath, '--no-env-file', join(clone, 'src', 'driver.ts'), '--no-restart', '--no-bun-floor-check'], { cwd: root, env, stdin: 'ignore' });
    return { code: r.exitCode, out: r.stdout.toString() + r.stderr.toString(), calls: readFileSync(calls, 'utf8') };
  };
  const errors = () => existsSync(join(root, '.gbrain', 'upgrade-errors.jsonl')) ? readFileSync(join(root, '.gbrain', 'upgrade-errors.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l)) : [];
  return { root, clone, env, calls, upgrade, errors, installs: (code: 0 | 1) => writeFileSync(join(root, 'install-exit'), String(code)) };
}

test('a clone that moved without its packages is a failed upgrade that names, records and accepts the finishing step', () => {
  const fx = fixture();
  const failed = fx.upgrade();
  expect(git(fx.clone, 'show', 'HEAD:package.json')).toContain('99.0.0');
  expect(failed.code, failed.out).toBe(1);
  expect(failed.out).not.toContain('Upgrade complete');
  expect(failed.calls).not.toContain('post-upgrade');
  const step = cloneRecovery(fx.clone);
  expect(step).toBe(`cd '${fx.clone.replace("'", "'\\''")}' && bun install && gbrain post-upgrade`);
  expect(failed.out).toContain(step);
  expect(fx.errors()).toEqual([expect.objectContaining({ phase: 'clone-install', to_version: '99.0.0', hint: step })]);
  expect(outdatedClonePackages(fx.clone)).toEqual(['example-dep']);

  fx.installs(0);
  const finished = fx.upgrade();
  expect(finished.code, finished.out).toBe(0);
  expect(finished.calls).toContain('bun install');
  expect(finished.calls).toContain('gbrain post-upgrade');
  expect(outdatedClonePackages(fx.clone)).toEqual([]);
});

test('control: an install that works upgrades and runs post-upgrade', () => {
  const fx = fixture();
  fx.installs(0);
  const r = fx.upgrade();
  expect(r.code, r.out).toBe(0);
  expect(r.out).toContain('Upgrade complete. Now running: gbrain 99.0.0');
  expect(r.calls).toContain('gbrain post-upgrade');
  expect(fx.errors()).toEqual([]);
});

test('on the stable channel, where the clone already is at the release, the next upgrade installs the missing packages and runs post-upgrade', () => {
  const fx = fixture();
  fx.upgrade();
  const run = () => {
    writeFileSync(fx.calls, '');
    _resetCliExitVerdictForTests();
    const did = finishCloneUpgrade(fx.clone, [process.execPath, join(fx.clone, 'src', 'cli.ts')], { env: fx.env, record: () => {} });
    const code = currentExitCode();
    _resetCliExitVerdictForTests();
    process.exitCode = 0;
    return { did, code, calls: readFileSync(fx.calls, 'utf8') };
  };
  expect(run()).toMatchObject({ did: true, code: 1, calls: 'bun install\n' });
  fx.installs(0);
  expect(run()).toMatchObject({ did: true, code: 0, calls: 'bun install\ngbrain post-upgrade\n' });
  expect(run()).toMatchObject({ did: false, calls: '' });
});
