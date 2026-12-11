/**
 * #8790 / #10138: `gbrain upgrade --channel alpha` must escape an upstream
 * `#stable` Bun global pin by reinstalling the newest published tag rather
 * than running `bun update` (which stays pinned on `#stable`), while leaving
 * `#latest-stable` (the moving alpha tag) on the standard `bun update` path (#6828).
 * Also verifies `readInstallTargetFloor('bun', 'alpha')` reads the alpha target's
 * package.json rather than `#stable`'s when pinned to `#stable`.
 */
import { describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { parseSemver } from '../src/core/semver.ts';
import { VERSION } from '../src/version.ts';

const REPO = resolve(import.meta.dir, '..');
const v = parseSemver(VERSION)!;
const NEWER = `${v[0]}.${v[1]}.${v[2] + 3}.0`;

async function runAlphaFromPin(opts: {
  spec: string;
  tagsOutput: string;
  gitExit?: number;
  extraArgs?: string[];
  reportedAfterAdd?: string;
}): Promise<{ home: string; exitCode: number; stdout: string; stderr: string; bunLog: string }> {
  const home = mkdtempSync(join(tmpdir(), 'gbrain-8790-'));
  const bin = join(home, 'bin');
  mkdirSync(bin);
  const verFile = join(home, 'installed-version');
  writeFileSync(verFile, VERSION);
  const bunLogPath = join(home, 'bun-calls.log');
  writeFileSync(
    join(bin, 'bun'),
    `#!/bin/sh
echo "$*" >> '${bunLogPath}'
if [ "$1" = "add" ] && [ -n "${opts.reportedAfterAdd ?? ''}" ]; then
  printf '%s' '${opts.reportedAfterAdd ?? ''}' > '${verFile}'
fi
exit 0
`,
  );
  writeFileSync(join(bin, 'gbrain'), `#!/bin/sh\necho "gbrain $(cat '${verFile}')"\n`);
  writeFileSync(
    join(bin, 'git'),
    `#!/bin/sh
case "$1" in
  ls-remote)
    printf '%s\n' '${opts.tagsOutput}'
    exit ${opts.gitExit ?? 0}
    ;;
esac
exit 1
`,
  );
  chmodSync(join(bin, 'bun'), 0o755);
  chmodSync(join(bin, 'gbrain'), 0o755);
  chmodSync(join(bin, 'git'), 0o755);

  const globalRoot = join(home, '.bun', 'install', 'global');
  const pkgDir = join(globalRoot, 'node_modules', 'gbrain');
  mkdirSync(pkgDir, { recursive: true });
  writeFileSync(join(globalRoot, 'package.json'), JSON.stringify({ dependencies: { gbrain: opts.spec } }));
  writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name: 'gbrain', repository: 'github:garrytan/gbrain' }));
  const driver = join(pkgDir, 'driver.ts');
  const argsJson = JSON.stringify(['--channel', 'alpha', '--swap-only', '--no-bun-floor-check', ...(opts.extraArgs ?? [])]);
  writeFileSync(driver, `import { runUpgrade } from '${REPO}/src/commands/upgrade.ts';\nawait runUpgrade(${argsJson});\n`);

  const env: Record<string, string | undefined> = {
    ...process.env,
    HOME: home,
    GBRAIN_HOME: home,
    GBRAIN_SWAP_RECEIPT: join(home, 'swap-receipt.json'),
    PATH: `${bin}:${process.env.PATH}`,
  };
  delete env.BUN_INSTALL;
  delete env.GBRAIN_RELEASE_CHANNEL;
  const proc = Bun.spawn([process.execPath, 'run', driver], { cwd: REPO, env, stdout: 'pipe', stderr: 'pipe' });
  const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  const exitCode = await proc.exited;
  const bunLog = existsSync(bunLogPath) ? readFileSync(bunLogPath, 'utf8') : '';
  return { home, exitCode, stdout, stderr, bunLog };
}

describe('#8790: gbrain upgrade --channel alpha escapes #stable pins without intercepting #latest-stable', () => {
  test('replaces github:garrytan/gbrain#stable with the newest published alpha tag', async () => {
    const r = await runAlphaFromPin({
      spec: 'github:garrytan/gbrain#stable',
      tagsOutput: `aaa\trefs/tags/v${VERSION}\nbbb\trefs/tags/v${NEWER}`,
      reportedAfterAdd: NEWER,
    });
    try {
      expect(r.exitCode).toBe(0);
      expect(r.bunLog).toContain('remove -g gbrain');
      expect(r.bunLog).toContain(`add -g --backend=copyfile github:garrytan/gbrain#v${NEWER}`);
      expect(r.bunLog).not.toContain('update --backend=copyfile gbrain');
    } finally {
      rmSync(r.home, { recursive: true, force: true });
    }
  }, 60_000);

  test('does not reinstall github:garrytan/gbrain#stable when already on newest tag and records not_installed swap receipt', async () => {
    const r = await runAlphaFromPin({
      spec: 'github:garrytan/gbrain#stable',
      tagsOutput: `aaa\trefs/tags/v${VERSION}`,
    });
    try {
      expect(r.exitCode).toBe(0);
      expect(r.bunLog).toBe('');
      expect(r.stdout).toContain('No newer published release');
      const receipt = JSON.parse(readFileSync(join(r.home, 'swap-receipt.json'), 'utf8')) as { outcome: string; from: string; installed: string };
      expect(receipt).toMatchObject({ outcome: 'not_installed', from: VERSION, installed: VERSION });
    } finally {
      rmSync(r.home, { recursive: true, force: true });
    }
  }, 60_000);

  test('keeps github:garrytan/gbrain#latest-stable (moving alpha tag) on the standard bun update path', async () => {
    const r = await runAlphaFromPin({
      spec: 'github:garrytan/gbrain#latest-stable',
      tagsOutput: `aaa\trefs/tags/v${VERSION}`,
    });
    try {
      expect(r.exitCode).toBe(0);
      expect(r.bunLog).toContain('update --backend=copyfile gbrain');
      expect(r.bunLog).not.toContain('remove -g gbrain');
    } finally {
      rmSync(r.home, { recursive: true, force: true });
    }
  }, 60_000);

  test('fails cleanly before removing gbrain if git ls-remote fails on a channel pin', async () => {
    const r = await runAlphaFromPin({
      spec: 'github:garrytan/gbrain#stable',
      tagsOutput: '',
      gitExit: 128,
    });
    try {
      expect(r.exitCode).toBe(1);
      expect(r.bunLog).toBe('');
    } finally {
      rmSync(r.home, { recursive: true, force: true });
    }
  }, 60_000);

  test('readInstallTargetFloor on alpha resolves the latest alpha tag instead of #stable when pinned to #stable', async () => {
    const home = mkdtempSync(join(tmpdir(), 'gbrain-8790-floor-'));
    const bin = join(home, 'bin');
    mkdirSync(bin);
    writeFileSync(
      join(bin, 'git'),
      `#!/bin/sh
case "$1" in
  ls-remote)
    printf 'bbb\trefs/tags/v${NEWER}\n'
    exit 0
    ;;
esac
exit 1
`,
    );
    chmodSync(join(bin, 'git'), 0o755);
    const globalRoot = join(home, '.bun', 'install', 'global');
    mkdirSync(globalRoot, { recursive: true });
    writeFileSync(join(globalRoot, 'package.json'), JSON.stringify({ dependencies: { gbrain: 'github:garrytan/gbrain#stable' } }));
    const driver = join(home, 'floor-driver.ts');
    writeFileSync(
      driver,
      `const seen: string[] = [];
globalThis.fetch = (async (url: string | URL) => {
  seen.push(String(url));
  return new Response(JSON.stringify({ engines: { bun: '>=1.4.4' } }), { status: 200 });
}) as unknown as typeof fetch;
const { readInstallTargetFloor } = await import('${REPO}/src/commands/upgrade.ts');
const res = await readInstallTargetFloor('bun', 'alpha');
console.log(JSON.stringify({ seen, res }));
`,
    );
    const env: Record<string, string | undefined> = { ...process.env, HOME: home, GBRAIN_HOME: home, PATH: `${bin}:${process.env.PATH}` };
    delete env.BUN_INSTALL;
    const proc = Bun.spawn([process.execPath, 'run', driver], { cwd: REPO, env, stdout: 'pipe', stderr: 'pipe' });
    const stdout = await new Response(proc.stdout).text();
    const exitCode = await proc.exited;
    try {
      expect(exitCode).toBe(0);
      const parsed = JSON.parse(stdout) as { seen: string[]; res: { ok: boolean } };
      expect(parsed.res.ok).toBe(true);
      expect(parsed.seen.some((u) => u.includes(`/v${NEWER}/package.json`))).toBe(true);
      expect(parsed.seen.some((u) => u.includes('/stable/package.json'))).toBe(false);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }, 60_000);

  test('leaves non-upstream fork #stable specs on the normal bun update path', async () => {
    const r = await runAlphaFromPin({
      spec: 'github:example-fork/gbrain#stable',
      tagsOutput: `bbb\trefs/tags/v${NEWER}`,
    });
    try {
      expect(r.exitCode).toBe(0);
      expect(r.bunLog).toContain('update --backend=copyfile gbrain');
      expect(r.bunLog).not.toContain('remove -g gbrain');
    } finally {
      rmSync(r.home, { recursive: true, force: true });
    }
  }, 60_000);
});
