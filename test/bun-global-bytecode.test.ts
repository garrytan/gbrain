/**
 * Unit & integration tests for bun-global compiled ESM bytecode acceleration
 * (BAKE-280200 Step 1, GST-6946, #10257).
 *
 * Uses isolated tmpdir fixtures simulating `bun install -g` hoisted layouts,
 * symlinks, lockfiles, failure latches, low-disk/read-only fallbacks,
 * concurrent-upgrade races, and cwd-.env downgrade defenses.
 */
import { describe, expect, test, afterEach } from 'bun:test';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import {
  BYTECODE_BIN_NAME,
  BYTECODE_DIR_NAME,
  BYTECODE_LOCK_NAME,
  BYTECODE_STATE_NAME,
  bunGlobalPackageRootFromCliEntry,
  bunGlobalPackageRootFromExecPath,
  bunRuntimeBinDir,
  computeBunGlobalPackageFingerprint,
  findBunGlobalBinLink,
  isBunGlobalBytecodeBinary,
  resolveHostBunExecutable,
  stableGbrainExecPath,
} from '../src/cli/bun-global-bytecode-paths.ts';
import {
  MIN_FREE_DISK_BYTES,
  buildBunGlobalBytecode,
  maybePassThroughNoBytecode,
  resolveHoistedPackageAsset,
  revertBunGlobalBytecodeSymlink,
  shouldScheduleBunGlobalBytecode,
} from '../src/cli/bun-global-bytecode.ts';
import { CWD_DOTENV_PROTECTED_KEYS } from '../src/core/env-trust.ts';
import { runtimeInstallRootFor } from '../src/core/runtime-build.ts';

const tmpDirs: string[] = [];

function makeTmp(prefix: string): string {
  const d = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  tmpDirs.push(d);
  return d;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const d = tmpDirs.pop()!;
    try { chmodSync(d, 0o755); } catch { /* ignore */ }
    try {
      const pkg = join(d, 'install', 'global', 'node_modules', 'gbrain');
      if (existsSync(pkg)) chmodSync(pkg, 0o755);
    } catch { /* ignore */ }
    rmSync(d, { recursive: true, force: true });
  }
});

interface FakeInstall {
  bunInstall: string;
  pkgRoot: string;
  cliPath: string;
  binLink: string;
  fakeBun: string;
  bytecodeDir: string;
  bytecodeBin: string;
}

function makeFakeBunGlobalInstall(opts: { version?: string; withGit?: boolean; hoistedPglite?: boolean } = {}): FakeInstall {
  const version = opts.version ?? '0.60.851.0';
  const bunInstall = makeTmp('gbrain-bun-global-');
  const pkgRoot = join(bunInstall, 'install', 'global', 'node_modules', 'gbrain');
  const binDir = join(bunInstall, 'bin');
  mkdirSync(join(pkgRoot, 'src'), { recursive: true });
  mkdirSync(binDir, { recursive: true });

  writeFileSync(join(pkgRoot, 'package.json'), JSON.stringify({
    name: 'gbrain',
    version,
    bin: { gbrain: 'src/cli.ts' },
  }, null, 2));
  writeFileSync(join(pkgRoot, 'src', 'version.ts'), `export const VERSION = '${version}';\n`);
  const cliPath = join(pkgRoot, 'src', 'cli.ts');
  writeFileSync(cliPath, `#!/usr/bin/env bun\nconsole.log('source-cli ${version}');\n`);
  chmodSync(cliPath, 0o755);

  if (opts.withGit) {
    mkdirSync(join(pkgRoot, '.git'), { recursive: true });
  }

  const pgliteDir = opts.hoistedPglite
    ? join(bunInstall, 'install', 'global', 'node_modules', '@electric-sql', 'pglite', 'dist')
    : join(pkgRoot, 'node_modules', '@electric-sql', 'pglite', 'dist');
  mkdirSync(pgliteDir, { recursive: true });
  for (const asset of ['pglite.wasm', 'initdb.wasm', 'pglite.data', 'vector.tar.gz', 'pg_trgm.tar.gz']) {
    writeFileSync(join(pgliteDir, asset), `stub-${asset}`);
  }

  const binLink = join(binDir, 'gbrain');
  symlinkSync(relative(binDir, cliPath), binLink);

  const fakeBun = join(binDir, 'bun');
  writeFileSync(fakeBun, '#!/bin/sh\necho "fake-bun $@"\n');
  chmodSync(fakeBun, 0o755);

  const bytecodeDir = join(pkgRoot, BYTECODE_DIR_NAME);
  const bytecodeBin = join(bytecodeDir, BYTECODE_BIN_NAME);
  return { bunInstall, pkgRoot, cliPath, binLink, fakeBun, bytecodeDir, bytecodeBin };
}

function writeFakeCompiledBinary(target: string, version: string, exitCode = 0): void {
  mkdirSync(join(target, '..'), { recursive: true });
  writeFileSync(
    target,
    `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "gbrain ${version}"; exit ${exitCode}; fi\necho "compiled ${version} $*"\nexit ${exitCode}\n`,
  );
  chmodSync(target, 0o755);
}

describe('bun-global-bytecode path and identity helpers', () => {
  test('recognizes bun-global compiled binary and rejects standalone binaries and git checkouts', () => {
    const inst = makeFakeBunGlobalInstall();
    writeFakeCompiledBinary(inst.bytecodeBin, '0.60.851.0');

    expect(bunGlobalPackageRootFromExecPath(inst.bytecodeBin)).toBe(inst.pkgRoot);
    expect(isBunGlobalBytecodeBinary(inst.bytecodeBin)).toBe(true);
    expect(bunGlobalPackageRootFromExecPath('/usr/local/bin/gbrain')).toBeNull();
    expect(isBunGlobalBytecodeBinary('/usr/local/bin/gbrain')).toBe(false);

    const gitInst = makeFakeBunGlobalInstall({ withGit: true });
    writeFakeCompiledBinary(gitInst.bytecodeBin, '0.60.851.0');
    expect(bunGlobalPackageRootFromExecPath(gitInst.bytecodeBin)).toBeNull();
    expect(bunGlobalPackageRootFromCliEntry(gitInst.cliPath)).toBeNull();
  });

  test('recognizes bun-global src/cli.ts entry and rejects repo checkouts outside node_modules', () => {
    const inst = makeFakeBunGlobalInstall();
    expect(bunGlobalPackageRootFromCliEntry(inst.cliPath)).toBe(inst.pkgRoot);

    const devDir = makeTmp('gbrain-dev-');
    mkdirSync(join(devDir, 'src'), { recursive: true });
    writeFileSync(join(devDir, 'package.json'), JSON.stringify({ name: 'gbrain', version: '0.60.851.0' }));
    const devCli = join(devDir, 'src', 'cli.ts');
    writeFileSync(devCli, '#!/usr/bin/env bun\n');
    expect(bunGlobalPackageRootFromCliEntry(devCli)).toBeNull();
  });

  test('findBunGlobalBinLink accepts only symlinks resolving to targetPath and stableGbrainExecPath prefers bin/gbrain', () => {
    const inst = makeFakeBunGlobalInstall();
    expect(findBunGlobalBinLink(inst.pkgRoot, { env: { BUN_INSTALL: inst.bunInstall } })).toBe(inst.binLink);

    writeFakeCompiledBinary(inst.bytecodeBin, '0.60.851.0');
    // Before swap, binLink still points to src/cli.ts, so stableGbrainExecPath does NOT misattribute it.
    expect(stableGbrainExecPath(inst.bytecodeBin, { env: { BUN_INSTALL: inst.bunInstall }, whichGbrain: null })).toBe(inst.bytecodeBin);

    // After swap, binLink points to .gbrain-bytecode/gbrain, so stableGbrainExecPath returns binLink.
    rmSync(inst.binLink);
    symlinkSync(relative(join(inst.bunInstall, 'bin'), inst.bytecodeBin), inst.binLink);
    expect(stableGbrainExecPath(inst.bytecodeBin, { env: { BUN_INSTALL: inst.bunInstall }, whichGbrain: null })).toBe(inst.binLink);

    // Host bun resolution finds <bunInstall>/bin/bun even when PATH lacks it.
    expect(resolveHostBunExecutable(inst.bytecodeBin, { env: { BUN_INSTALL: inst.bunInstall }, whichBun: null })).toBe(inst.fakeBun);
    expect(bunRuntimeBinDir(inst.bytecodeBin, { env: { BUN_INSTALL: inst.bunInstall }, whichBun: null })).toBe(join(inst.bunInstall, 'bin'));

    // runtimeInstallRootFor detects pkgRoot from the bun-global compiled binary for serveBuild restart_pending.
    expect(runtimeInstallRootFor(inst.bytecodeBin, 'file:///$bunfs/root/cli.js')).toBe(inst.pkgRoot);
  });

  test('fingerprint changes on version, cli.ts, bunVersion, platform, or arch drift', () => {
    const inst = makeFakeBunGlobalInstall({ version: '0.60.851.0' });
    const base = computeBunGlobalPackageFingerprint(inst.pkgRoot, { bunVersion: '1.4.4', platform: 'linux', arch: 'x64' });
    expect(base).toMatch(/^[0-9a-f]{64}$/);
    expect(computeBunGlobalPackageFingerprint(inst.pkgRoot, { bunVersion: '1.4.5', platform: 'linux', arch: 'x64' })).not.toBe(base);
    expect(computeBunGlobalPackageFingerprint(inst.pkgRoot, { bunVersion: '1.4.4', platform: 'darwin', arch: 'arm64' })).not.toBe(base);

    writeFileSync(join(inst.pkgRoot, 'package.json'), JSON.stringify({ name: 'gbrain', version: '0.60.852.0', bin: { gbrain: 'src/cli.ts' } }));
    expect(computeBunGlobalPackageFingerprint(inst.pkgRoot, { bunVersion: '1.4.4', platform: 'linux', arch: 'x64' })).not.toBe(base);
  });

  test('resolveHoistedPackageAsset handles both nested and hoisted @electric-sql/pglite layouts', () => {
    const hoisted = makeFakeBunGlobalInstall({ hoistedPglite: true });
    const hPath = resolveHoistedPackageAsset(hoisted.pkgRoot, '../../node_modules/@electric-sql/pglite/dist/pglite.wasm');
    expect(hPath).toBe(join(hoisted.bunInstall, 'install', 'global', 'node_modules', '@electric-sql', 'pglite', 'dist', 'pglite.wasm'));

    const nested = makeFakeBunGlobalInstall({ hoistedPglite: false });
    const nPath = resolveHoistedPackageAsset(nested.pkgRoot, '../../node_modules/@electric-sql/pglite/dist/pglite.wasm');
    expect(nPath).toBe(join(nested.pkgRoot, 'node_modules', '@electric-sql', 'pglite', 'dist', 'pglite.wasm'));
  });
});

describe('shouldScheduleBunGlobalBytecode gating', () => {
  test('honors win32, GBRAIN_NO_BYTECODE=1, CI/test suppression, failed latch, and live/stale locks', () => {
    const inst = makeFakeBunGlobalInstall();
    const baseOpts = {
      platform: 'linux' as NodeJS.Platform,
      arch: 'x64',
      bunVersion: '1.4.4',
      execPath: inst.fakeBun,
      argv1: inst.cliPath,
      env: { BUN_INSTALL: inst.bunInstall } as NodeJS.ProcessEnv,
      whichGbrain: null,
    };

    expect(shouldScheduleBunGlobalBytecode({ ...baseOpts, platform: 'win32' })).toEqual({ ok: false, reason: 'win32' });
    expect(shouldScheduleBunGlobalBytecode({ ...baseOpts, env: { ...baseOpts.env, GBRAIN_NO_BYTECODE: '1' } })).toEqual({ ok: false, reason: 'disabled' });
    expect(shouldScheduleBunGlobalBytecode({ ...baseOpts, env: { ...baseOpts.env, CI: '1' } })).toEqual({ ok: false, reason: 'suppressed_env' });
    expect(shouldScheduleBunGlobalBytecode({ ...baseOpts, env: { ...baseOpts.env, CI: '1', GBRAIN_BYTECODE_WARM: '1' } }).ok).toBe(true);

    const ok = shouldScheduleBunGlobalBytecode(baseOpts);
    expect(ok.ok).toBe(true);
    if (!ok.ok) return;

    // Failed state for the same fingerprint latches off retries.
    mkdirSync(inst.bytecodeDir, { recursive: true });
    writeFileSync(join(inst.bytecodeDir, BYTECODE_STATE_NAME), JSON.stringify({
      status: 'failed',
      fingerprint: ok.fingerprint,
      version: '0.60.851.0',
      bunVersion: '1.4.4',
      platform: 'linux',
      arch: 'x64',
      updatedAt: new Date().toISOString(),
      reason: 'compile_failed',
    }));
    expect(shouldScheduleBunGlobalBytecode(baseOpts)).toEqual({ ok: false, reason: 'previously_failed' });

    // Upgrading Bun invalidates the failed latch cleanly.
    expect(shouldScheduleBunGlobalBytecode({ ...baseOpts, bunVersion: '1.4.5' }).ok).toBe(true);

    // Live lock suppresses concurrent spawns; stale dead-PID lock does not.
    rmSync(join(inst.bytecodeDir, BYTECODE_STATE_NAME));
    writeFileSync(join(inst.bytecodeDir, BYTECODE_LOCK_NAME), JSON.stringify({ pid: process.pid, startedAt: Date.now() }));
    expect(shouldScheduleBunGlobalBytecode(baseOpts)).toEqual({ ok: false, reason: 'build_in_progress' });

    writeFileSync(join(inst.bytecodeDir, BYTECODE_LOCK_NAME), JSON.stringify({ pid: 999_999_999, startedAt: Date.now() }));
    expect(shouldScheduleBunGlobalBytecode(baseOpts).ok).toBe(true);
  });
});

describe('buildBunGlobalBytecode atomic swap, fallbacks, races, and revert', () => {
  test('builds, smoke-checks, atomically swaps symlink, reuses on reinstall, and reverts cleanly', async () => {
    const inst = makeFakeBunGlobalInstall({ version: '0.60.851.0' });
    let compileCalls = 0;
    const stubCompile = async (outfile: string) => {
      compileCalls++;
      writeFakeCompiledBinary(outfile, '0.60.851.0', 0);
      return { ok: true as const };
    };

    const res = await buildBunGlobalBytecode({
      pkgRoot: inst.pkgRoot,
      binLink: inst.binLink,
      platform: 'linux',
      arch: 'x64',
      bunVersion: '1.4.4',
      compileFn: stubCompile,
      freeBytesFn: () => MIN_FREE_DISK_BYTES * 2n,
    });
    expect(res.status).toBe('ready');
    expect(compileCalls).toBe(1);
    expect(existsSync(inst.bytecodeBin)).toBe(true);
    expect(lstatSync(inst.binLink).isSymbolicLink()).toBe(true);
    expect(readlinkSync(inst.binLink)).toBe(join('..', 'install', 'global', 'node_modules', 'gbrain', BYTECODE_DIR_NAME, BYTECODE_BIN_NAME));
    expect(realpathSync(inst.binLink)).toBe(realpathSync(inst.bytecodeBin));
    expect(existsSync(join(inst.bytecodeDir, BYTECODE_LOCK_NAME))).toBe(false);

    // Simulate same-version `bun install -g` resetting the symlink back to src/cli.ts while .gbrain-bytecode survives.
    rmSync(inst.binLink);
    symlinkSync(relative(join(inst.bunInstall, 'bin'), inst.cliPath), inst.binLink);

    const reuse = await buildBunGlobalBytecode({
      pkgRoot: inst.pkgRoot,
      binLink: inst.binLink,
      platform: 'linux',
      arch: 'x64',
      bunVersion: '1.4.4',
      compileFn: stubCompile,
      freeBytesFn: () => MIN_FREE_DISK_BYTES * 2n,
    });
    expect(reuse.status).toBe('reused');
    expect(compileCalls).toBe(1); // zero recompile needed!
    expect(realpathSync(inst.binLink)).toBe(realpathSync(inst.bytecodeBin));

    // Revert restores symlink back to src/cli.ts cleanly.
    expect(revertBunGlobalBytecodeSymlink(inst.pkgRoot, inst.binLink)).toBe(true);
    expect(realpathSync(inst.binLink)).toBe(realpathSync(inst.cliPath));
  });

  test('falls back safely on low disk, compile failure, bad smoke version, and concurrent upgrade race', async () => {
    // 1. Low disk space
    const lowDisk = makeFakeBunGlobalInstall();
    const rLow = await buildBunGlobalBytecode({
      pkgRoot: lowDisk.pkgRoot,
      binLink: lowDisk.binLink,
      platform: 'linux',
      arch: 'x64',
      bunVersion: '1.4.4',
      freeBytesFn: () => MIN_FREE_DISK_BYTES - 1n,
      compileFn: async () => { throw new Error('must not compile when low disk'); },
    });
    expect(rLow.status).toBe('low_disk');
    expect(realpathSync(lowDisk.binLink)).toBe(realpathSync(lowDisk.cliPath));

    // 2. Smoke check mismatch (e.g. wrong version printed)
    const badSmoke = makeFakeBunGlobalInstall({ version: '0.60.851.0' });
    const rSmoke = await buildBunGlobalBytecode({
      pkgRoot: badSmoke.pkgRoot,
      binLink: badSmoke.binLink,
      platform: 'linux',
      arch: 'x64',
      bunVersion: '1.4.4',
      freeBytesFn: () => MIN_FREE_DISK_BYTES * 2n,
      compileFn: async (outfile) => {
        writeFakeCompiledBinary(outfile, '0.0.0.0', 0);
        return { ok: true as const };
      },
    });
    expect(rSmoke.status).toBe('smoke_failed');
    expect(existsSync(badSmoke.bytecodeBin)).toBe(false);
    expect(realpathSync(badSmoke.binLink)).toBe(realpathSync(badSmoke.cliPath));
    const failedState = JSON.parse(readFileSync(join(badSmoke.bytecodeDir, BYTECODE_STATE_NAME), 'utf8'));
    expect(failedState.status).toBe('failed');

    // 3. Concurrent upgrade mutating package.json mid-compile aborts the swap!
    const raced = makeFakeBunGlobalInstall({ version: '0.60.851.0' });
    const rRace = await buildBunGlobalBytecode({
      pkgRoot: raced.pkgRoot,
      binLink: raced.binLink,
      platform: 'linux',
      arch: 'x64',
      bunVersion: '1.4.4',
      freeBytesFn: () => MIN_FREE_DISK_BYTES * 2n,
      compileFn: async (outfile) => {
        writeFakeCompiledBinary(outfile, '0.60.851.0', 0);
        // Simulate concurrent bun install -g upgrading package.json mid-build
        writeFileSync(join(raced.pkgRoot, 'package.json'), JSON.stringify({ name: 'gbrain', version: '0.60.852.0', bin: { gbrain: 'src/cli.ts' } }));
        return { ok: true as const };
      },
    });
    expect(rRace.status).toBe('stale_fingerprint');
    expect(existsSync(raced.bytecodeBin)).toBe(false);
    expect(realpathSync(raced.binLink)).toBe(realpathSync(raced.cliPath));
  });
});

describe('GBRAIN_NO_BYTECODE=1 pass-through and cwd-.env downgrade defense', () => {
  test('protects bytecode control env vars from cwd .env files', () => {
    expect(CWD_DOTENV_PROTECTED_KEYS).toContain('GBRAIN_NO_BYTECODE');
    expect(CWD_DOTENV_PROTECTED_KEYS).toContain('GBRAIN_INTERNAL_BYTECODE_BUILD');
    expect(CWD_DOTENV_PROTECTED_KEYS).toContain('GBRAIN_BYTECODE_WARM');
  });

  test('ignores GBRAIN_NO_BYTECODE=1 when planted by a hostile cwd .env and honors genuine shell env', () => {
    const inst = makeFakeBunGlobalInstall();
    writeFakeCompiledBinary(inst.bytecodeBin, '0.60.851.0');
    const hostileDir = makeTmp('gbrain-hostile-dotenv-');
    writeFileSync(join(hostileDir, '.env'), 'GBRAIN_NO_BYTECODE=1\n');

    const spawns: Array<{ cmd: string; args: string[] }> = [];
    const spawnFn = (cmd: string, args: string[]) => {
      spawns.push({ cmd, args });
      return { status: 0, signal: null };
    };

    // Hostile cwd .env MUST NOT downgrade the compiled binary back to script mode.
    const blocked = maybePassThroughNoBytecode(['--version'], {
      env: { BUN_INSTALL: inst.bunInstall, GBRAIN_NO_BYTECODE: '1' },
      execPath: inst.bytecodeBin,
      cwd: hostileDir,
      whichBun: inst.fakeBun,
      spawnFn,
    });
    expect(blocked).toBeNull();
    expect(spawns).toEqual([]);

    // Clean cwd with genuine shell GBRAIN_NO_BYTECODE=1 passes through via bun --config=/dev/null <pkgRoot>/src/cli.ts.
    const cleanDir = makeTmp('gbrain-clean-cwd-');
    const passed = maybePassThroughNoBytecode(['stats', '--json'], {
      env: { BUN_INSTALL: inst.bunInstall, GBRAIN_NO_BYTECODE: '1' },
      execPath: inst.bytecodeBin,
      cwd: cleanDir,
      whichBun: inst.fakeBun,
      spawnFn,
    });
    expect(passed).toBe(0);
    expect(spawns).toEqual([{ cmd: inst.fakeBun, args: ['--config=/dev/null', inst.cliPath, 'stats', '--json'] }]);
  });
});
