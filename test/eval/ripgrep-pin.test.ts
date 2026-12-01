/**
 * ripgrep on eval machines comes from its pinned GitHub release, never from apt. On 2026-11-30 archive.ubuntu.com was
 * unreachable and apt-based setup failed, so eval VM setup (eval/systems/bootstrap.sh, the Ubicloud setup.sh scripts)
 * runs eval/systems/install-ripgrep.sh and the Cat 41 image installs the same pin. Checks that no setup script
 * apt-installs ripgrep, that every pin equals CI's, and that the installer fails, with no apt fallback, when the
 * download or the hash fails. Keyless and offline: curl, uname, apt-get and sudo are fakes on PATH.
 */
import { describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dir, '../..');
const read = (p: string) => readFileSync(join(ROOT, p), 'utf8');
const INSTALLER = 'eval/systems/install-ripgrep.sh';
const DOCKERFILE = 'eval/runner/cat41/Dockerfile';
const UBICLOUD_SETUPS = [...new Bun.Glob('eval/**/ubicloud/setup.sh').scanSync({ cwd: ROOT })].sort();
const SETUPS = ['eval/systems/bootstrap.sh', ...UBICLOUD_SETUPS, DOCKERFILE];

const logicalLines = (text: string) => text.replace(/\\\n/g, ' ').split('\n').filter(l => !/^\s*#/.test(l));
const pin = (text: string, name: string) => new RegExp(`^\\s*(?:ARG |)${name}[=:] ?([^\\s]+)$`, 'm').exec(text)?.[1];

describe('ripgrep pin in eval machine setup', () => {
  test('the setup scripts exist where this test looks', () => {
    expect(UBICLOUD_SETUPS).toEqual(expect.arrayContaining(['eval/runner/predictive/ubicloud/setup.sh', 'eval/runner/sota/ubicloud/setup.sh']));
  });

  test('no setup script or image apt-installs ripgrep', () => {
    for (const f of [...SETUPS, INSTALLER]) for (const line of logicalLines(read(f))) expect(`${f}: ${line}`).not.toMatch(/apt(-get)?\b.*\bripgrep\b/);
  });

  test('VM setup installs ripgrep through the pinned installer', () => {
    expect(read('eval/systems/bootstrap.sh')).toContain('bash eval/systems/install-ripgrep.sh');
    for (const f of UBICLOUD_SETUPS) expect(`${f}: ${/bash eval\/systems\/(install-ripgrep\.sh|bootstrap\.sh setup)/.test(read(f))}`).toBe(`${f}: true`);
  });

  test('the installer, the Cat 41 image and CI pin the same version and sha256', () => {
    const ci = read('.github/workflows/ci.yml');
    const want = { version: pin(ci, 'RG_VERSION'), sha: pin(ci, 'RG_SHA256') };
    expect(want).toEqual({ version: '14.1.1', sha: '4cf9f2741e6c465ffdb7c26f38056a59e2a2544b51f7cc128ef28337eeae4d8e' });
    for (const f of [INSTALLER, DOCKERFILE]) expect({ f, version: pin(read(f), 'RG_VERSION'), sha: pin(read(f), 'RG_SHA256') }).toEqual({ f, ...want });
    const docker = read(DOCKERFILE);
    expect(docker).toContain('sha256sum --check --strict /tmp/rg.sha256');
    expect(docker).toContain('test "$(rg --version | head -1 | cut -d\' \' -f2)" = "${RG_VERSION}"');
    expect(docker).toContain('org.gbrain-evals.cat41.ripgrep="${RG_VERSION}"');
    expect(pin(docker, 'RG_SHA256_AARCH64')).toBe('c827481c4ff4ea10c9dc7a4022c8de5db34a5737cb74484d62eb94a95841ab2f');
    for (const f of [INSTALLER, DOCKERFILE]) expect(read(f)).toContain('curl -fsSL --retry 3 --connect-timeout 20 --max-time 300 -o');
  });

  const run = (curl: string, arch = 'x86_64', existing?: string, shadow?: string) => {
    const dir = mkdtempSync(join(tmpdir(), 'install-rg-'));
    const bin = join(dir, 'bin'), dest = join(dir, 'dest'), calls = join(dir, 'calls');
    Bun.spawnSync(['mkdir', '-p', bin, dest]);
    const fake = (name: string, body: string) => { writeFileSync(join(bin, name), `#!/usr/bin/env bash\necho ${name} >> '${calls}'\n${body}\n`); chmodSync(join(bin, name), 0o755); };
    fake('curl', curl);
    if (shadow) fake('rg', `echo '${shadow}'`);
    if (existing) { writeFileSync(join(dest, 'rg'), `#!/usr/bin/env bash\necho '${existing}'\n`); chmodSync(join(dest, 'rg'), 0o755); }
    fake('uname', `echo ${arch}`);
    fake('apt-get', 'exit 0');
    fake('apt', 'exit 0');
    fake('sudo', 'exit 0');
    const r = Bun.spawnSync(['bash', join(ROOT, INSTALLER)], { cwd: dir, env: { PATH: `${bin}:${dest}:/usr/bin:/bin`, RG_INSTALL_DIR: dest, HOME: dir } });
    return { code: r.exitCode, stderr: r.stderr.toString(), installed: existsSync(join(dest, 'rg')), calls: existsSync(calls) ? readFileSync(calls, 'utf8').trim().split('\n') : [] };
  };
  const writesO = (bytes: string) => `while [ $# -gt 0 ]; do if [ "$1" = -o ]; then printf '${bytes}' > "$2"; fi; shift; done`;

  test('a download whose sha256 does not match fails setup and installs nothing, with no apt fallback', () => {
    const r = run(writesO('not the ripgrep release'));
    expect(r.code).not.toBe(0);
    expect(r.stderr).toMatch(/FAILED|did NOT match/);
    expect(r.installed).toBe(false);
    expect(r.calls).toContain('curl');
    expect(r.calls.filter(c => /^(apt|apt-get|sudo)$/.test(c))).toEqual([]);
  });

  test('a failed download fails setup and installs nothing, with no apt fallback', () => {
    const r = run('echo "curl: (22) The requested URL returned error: 503" >&2; exit 22');
    expect(r.code).toBe(22);
    expect(r.installed).toBe(false);
    expect(r.calls.filter(c => /^(apt|apt-get|sudo)$/.test(c))).toEqual([]);
  });

  test('an rg already at the pinned version is kept without downloading', () => {
    const r = run('exit 99', 'x86_64', 'ripgrep 14.1.1 (rev 4649aa9700)');
    expect(r.code).toBe(0);
    expect(r.calls).not.toContain('curl');
  });

  test('an rg at another version, such as the archive\'s 14.1.0, is replaced through the pinned download', () => {
    const r = run(writesO('x'), 'x86_64', 'ripgrep 14.1.0');
    expect(r.calls).toContain('curl');
    expect(r.code).not.toBe(0);
    expect(r.calls.filter(c => /^(apt|apt-get|sudo)$/.test(c))).toEqual([]);
  });

  test('an older rg earlier on PATH than the pinned one fails setup, since the file agent runs bare rg', () => {
    const r = run('exit 99', 'x86_64', 'ripgrep 14.1.1 (rev 4649aa9700)', 'ripgrep 14.1.0');
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('not the pinned 14.1.1');
    expect(r.calls).not.toContain('curl');
  });

  test('a host other than x86_64 fails before downloading, since only that release is pinned', () => {
    const r = run(writesO('x'), 'aarch64');
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('only the x86_64 release is pinned');
    expect(r.calls).not.toContain('curl');
  });

  test('the installer is executable and parses', () => {
    expect(Bun.spawnSync(['bash', '-n', INSTALLER], { cwd: ROOT }).exitCode).toBe(0);
    expect(Bun.spawnSync(['test', '-x', INSTALLER], { cwd: ROOT }).exitCode).toBe(0);
  });
});
