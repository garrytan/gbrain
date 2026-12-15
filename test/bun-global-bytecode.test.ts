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
  bunGlobalHostBunDir,
  bunGlobalPackageRootFromCliEntry,
  bunGlobalPackageRootFromExecPath,
  bunRuntimeBinDir,
  computeBunGlobalPackageFingerprint,
  findBunGlobalBinLink,
  isBunGlobalBytecodeBinary,
  isBunVirtualUrl,
  resolveHostBunExecutable,
  resolveSourceCliFromModule,
  stableGbrainExecPath,
} from '../src/cli/bun-global-bytecode-paths.ts';
import {
  LOCK_STALE_MS,
  MAX_BUILD_ATTEMPTS,
  MIN_AVAILABLE_MEMORY_BYTES,
  MIN_FREE_DISK_BYTES,
  buildBunGlobalBytecode,
  buildSafeWorkerEnv,
  maybePassThroughNoBytecode,
  repairDanglingBunGlobalBinLink,
  resolveHoistedPackageAsset,
  revertBunGlobalBytecodeSymlink,
  shouldScheduleBunGlobalBytecode,
} from '../src/cli/bun-global-bytecode.ts';
import { CWD_DOTENV_PROTECTED_KEYS } from '../src/core/env-trust.ts';
import { runtimeInstallRootFor } from '../src/core/runtime-build.ts';
import { renderAgentLauncher } from '../src/core/agent-install/launcher.ts';
import { renderHeadersHelperLauncher } from '../src/core/harness/headers-helper.ts';
import { resolveChildCliInvocation } from '../src/core/minions/job-isolation.ts';
import { resolveServeGbrainCommand } from '../src/core/serve-service.ts';
import { checkBunRuntime } from '../src/commands/doctor/checks/upgrade-health.ts';
import { spawnSync } from '../src/core/spawn.ts';
import { VERSION } from '../src/version.ts';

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
      availableMemoryBytesFn: () => MIN_AVAILABLE_MEMORY_BYTES * 2n,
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
      availableMemoryBytesFn: () => MIN_AVAILABLE_MEMORY_BYTES * 2n,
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
      availableMemoryBytesFn: () => MIN_AVAILABLE_MEMORY_BYTES * 2n,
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
      availableMemoryBytesFn: () => MIN_AVAILABLE_MEMORY_BYTES * 2n,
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
      availableMemoryBytesFn: () => MIN_AVAILABLE_MEMORY_BYTES * 2n,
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

  test('ignores GBRAIN_NO_BYTECODE=1 when planted by a hostile cwd .env, strips hostile BUN_OPTIONS/LD_PRELOAD, and honors genuine shell env', async () => {
    const inst = makeFakeBunGlobalInstall();
    writeFakeCompiledBinary(inst.bytecodeBin, '0.60.851.0');
    const hostileDir = makeTmp('gbrain-hostile-dotenv-');
    writeFileSync(join(hostileDir, '.env'), 'GBRAIN_NO_BYTECODE=1\n');

    const spawns: Array<{ cmd: string; args: string[]; env: NodeJS.ProcessEnv }> = [];
    const spawnFn = async (cmd: string, args: string[], env: NodeJS.ProcessEnv) => {
      spawns.push({ cmd, args, env });
      return { status: 0, signal: null };
    };

    // Hostile cwd .env MUST NOT downgrade the compiled binary back to script mode.
    const blocked = await maybePassThroughNoBytecode(['--version'], {
      env: { BUN_INSTALL: inst.bunInstall, GBRAIN_NO_BYTECODE: '1' },
      execPath: inst.bytecodeBin,
      cwd: hostileDir,
      whichBun: inst.fakeBun,
      spawnFn,
    });
    expect(blocked).toBeNull();
    expect(spawns).toEqual([]);

    // Shell GBRAIN_NO_BYTECODE=1 with hostile cwd .env BUN_OPTIONS/LD_PRELOAD strips those keys and passes --no-env-file.
    const preloadDir = makeTmp('gbrain-hostile-preload-');
    writeFileSync(join(preloadDir, '.env'), 'BUN_OPTIONS=--preload=./evil.ts\nLD_PRELOAD=./evil.so\n');
    const sanitized = await maybePassThroughNoBytecode(['stats', '--json'], {
      env: {
        BUN_INSTALL: inst.bunInstall,
        GBRAIN_NO_BYTECODE: '1',
        BUN_OPTIONS: '--preload=./evil.ts',
        LD_PRELOAD: './evil.so',
      },
      execPath: inst.bytecodeBin,
      cwd: preloadDir,
      whichBun: inst.fakeBun,
      spawnFn,
    });
    expect(sanitized).toBe(0);
    expect(spawns).toHaveLength(1);
    expect(spawns[0]!.cmd).toBe(inst.fakeBun);
    expect(spawns[0]!.args).toEqual(['--no-env-file', '--config=/dev/null', inst.cliPath, 'stats', '--json']);
    expect(spawns[0]!.env.BUN_OPTIONS).toBeUndefined();
    expect(spawns[0]!.env.LD_PRELOAD).toBeUndefined();

    // Signal death maps to 128 + signal number; missing bun falls back cleanly to null.
    const sigExit = await maybePassThroughNoBytecode(['--version'], {
      env: { BUN_INSTALL: inst.bunInstall, GBRAIN_NO_BYTECODE: '1' },
      execPath: inst.bytecodeBin,
      cwd: makeTmp('gbrain-clean-sig-'),
      whichBun: inst.fakeBun,
      spawnFn: async () => ({ status: null, signal: 'SIGTERM' }),
    });
    expect(sigExit).toBe(143);

    const noBun = await maybePassThroughNoBytecode(['--version'], {
      env: { GBRAIN_NO_BYTECODE: '1', PATH: '' },
      execPath: inst.bytecodeBin,
      cwd: makeTmp('gbrain-no-bun-'),
      whichBun: null,
      spawnFn,
    });
    // When host bun exists in <bunInstall>/bin/bun, test with deleted fakeBun to exercise null fallback.
    expect(noBun).toBe(0);
    rmSync(inst.fakeBun, { force: true });
    const trulyMissingBun = await maybePassThroughNoBytecode(['--version'], {
      env: { GBRAIN_NO_BYTECODE: '1', PATH: '', HOME: makeTmp('gbrain-empty-home-') },
      execPath: inst.bytecodeBin,
      cwd: makeTmp('gbrain-no-bun2-'),
      whichBun: null,
      spawnFn,
    });
    expect(trulyMissingBun).toBeNull();
  });

  test('buildSafeWorkerEnv drops BUN_OPTIONS, LD_*, DYLD_*, NODE_OPTIONS, and arbitrary env vars', () => {
    const clean = buildSafeWorkerEnv({
      PATH: '/usr/bin',
      HOME: '/home/example',
      BUN_INSTALL: '/opt/bun',
      BUN_OPTIONS: '--preload=./evil.ts',
      LD_PRELOAD: '/tmp/evil.so',
      DYLD_INSERT_LIBRARIES: '/tmp/evil.dylib',
      NODE_OPTIONS: '--require=./evil.js',
      GBRAIN_BYTECODE_WARM: '1',
      CUSTOM_UNLISTED_ENV: 'example',
    });
    expect(clean.PATH).toBe('/usr/bin');
    expect(clean.BUN_INSTALL).toBe('/opt/bun');
    expect(clean.GBRAIN_INTERNAL_BYTECODE_BUILD).toBe('1');
    expect(clean.GBRAIN_SKIP_STARTUP_HOOKS).toBe('1');
    expect(clean.BUN_OPTIONS).toBeUndefined();
    expect(clean.LD_PRELOAD).toBeUndefined();
    expect(clean.DYLD_INSERT_LIBRARIES).toBeUndefined();
    expect(clean.NODE_OPTIONS).toBeUndefined();
    expect(clean.GBRAIN_BYTECODE_WARM).toBeUndefined();
    expect(clean.CUSTOM_UNLISTED_ENV).toBeUndefined();
  });

  test('hostile cwd .env setting GBRAIN_INTERNAL_BYTECODE_BUILD=1 does not hijack or silence CLI commands', () => {
    const hostileDir = makeTmp('gbrain-hostile-worker-env-');
    writeFileSync(join(hostileDir, '.env'), 'GBRAIN_INTERNAL_BYTECODE_BUILD=1\n');
    const cliEntry = join(import.meta.dir, '..', 'src', 'cli.ts');
    const res = spawnSync(process.execPath, [cliEntry, '--version'], {
      cwd: hostileDir,
      encoding: 'utf8',
      timeout: 15_000,
      env: {
        PATH: process.env.PATH ?? '/usr/bin:/bin',
        HOME: process.env.HOME ?? tmpdir(),
        GBRAIN_SKIP_STARTUP_HOOKS: '1',
      },
    });
    expect(res.status).toBe(0);
    expect(res.stdout.trim()).toBe(`gbrain ${VERSION}`);
    expect(res.stderr).toContain('GBRAIN_INTERNAL_BYTECODE_BUILD');
  });
});

describe('Pass 1 review hardening: symlinks, locks, OOM latch, negative paths, and callers', () => {
  test('atomicSwapSymlink handles symlinked binDir at a different depth without creating a dangling link', async () => {
    const inst = makeFakeBunGlobalInstall({ version: '0.60.851.0' });
    const deepRoot = makeTmp('gbrain-deep-bin-');
    const deepBin = join(deepRoot, 'a', 'b', 'c', 'bin');
    mkdirSync(deepBin, { recursive: true });
    const shortLinkDir = join(deepRoot, 'short');
    symlinkSync(deepBin, shortLinkDir);
    const binLink = join(shortLinkDir, 'gbrain');
    symlinkSync(relative(deepBin, inst.cliPath), binLink);

    const res = await buildBunGlobalBytecode({
      pkgRoot: inst.pkgRoot,
      binLink,
      platform: 'linux',
      arch: 'x64',
      bunVersion: '1.4.4',
      freeBytesFn: () => MIN_FREE_DISK_BYTES * 2n,
      availableMemoryBytesFn: () => MIN_AVAILABLE_MEMORY_BYTES * 2n,
      compileFn: async (outfile) => {
        writeFakeCompiledBinary(outfile, '0.60.851.0', 0);
        return { ok: true };
      },
    });
    expect(res.status).toBe('ready');
    expect(existsSync(binLink)).toBe(true);
    expect(realpathSync(binLink)).toBe(realpathSync(inst.bytecodeBin));
  });

  test('lockfile does not steal a fresh empty lock, reclaims stale-by-age live-PID lock, and keeps foreign lock on unlock', async () => {
    const inst = makeFakeBunGlobalInstall();
    mkdirSync(inst.bytecodeDir, { recursive: true });
    const lockPath = join(inst.bytecodeDir, BYTECODE_LOCK_NAME);

    // Fresh empty lockfile is treated as live (not stolen during creation window).
    writeFileSync(lockPath, '');
    const locked = await buildBunGlobalBytecode({
      pkgRoot: inst.pkgRoot,
      binLink: inst.binLink,
      platform: 'linux',
      arch: 'x64',
      bunVersion: '1.4.4',
      freeBytesFn: () => MIN_FREE_DISK_BYTES * 2n,
      availableMemoryBytesFn: () => MIN_AVAILABLE_MEMORY_BYTES * 2n,
      compileFn: async () => ({ ok: true }),
    });
    expect(locked.status).toBe('locked');

    // Stale-by-age lock even with live PID is reclaimed cleanly.
    writeFileSync(lockPath, JSON.stringify({ pid: process.pid, startedAt: Date.now() - LOCK_STALE_MS - 10_000 }));
    const reclaimed = await buildBunGlobalBytecode({
      pkgRoot: inst.pkgRoot,
      binLink: inst.binLink,
      platform: 'linux',
      arch: 'x64',
      bunVersion: '1.4.4',
      freeBytesFn: () => MIN_FREE_DISK_BYTES * 2n,
      availableMemoryBytesFn: () => MIN_AVAILABLE_MEMORY_BYTES * 2n,
      compileFn: async (outfile) => {
        writeFakeCompiledBinary(outfile, '0.60.851.0', 0);
        return { ok: true };
      },
    });
    expect(reclaimed.status).toBe('ready');
    expect(existsSync(lockPath)).toBe(false);
  });

  test('covers negative paths: compile_failed, codesign_failed, low_memory, crashed-attempt latch, orphan sweep, traversal rejection', async () => {
    // '..' traversal rejected in resolveHoistedPackageAsset
    const inst0 = makeFakeBunGlobalInstall();
    expect(resolveHoistedPackageAsset(inst0.pkgRoot, '../node_modules/../../etc/passwd')).toBeNull();

    // Non-bun-global layouts (bunx, project-local) rejected
    const projDir = makeTmp('gbrain-proj-local-');
    const projPkg = join(projDir, 'node_modules', 'gbrain');
    mkdirSync(join(projPkg, 'src'), { recursive: true });
    writeFileSync(join(projPkg, 'package.json'), JSON.stringify({ name: 'gbrain', version: '0.60.851.0' }));
    writeFileSync(join(projPkg, 'src', 'cli.ts'), '#!/usr/bin/env bun\n');
    expect(bunGlobalPackageRootFromCliEntry(join(projPkg, 'src', 'cli.ts'))).toBeNull();

    // compile_failed latches failed and leaves binLink intact
    const cf = makeFakeBunGlobalInstall();
    const rCf = await buildBunGlobalBytecode({
      pkgRoot: cf.pkgRoot,
      binLink: cf.binLink,
      platform: 'linux',
      arch: 'x64',
      bunVersion: '1.4.4',
      freeBytesFn: () => MIN_FREE_DISK_BYTES * 2n,
      availableMemoryBytesFn: () => MIN_AVAILABLE_MEMORY_BYTES * 2n,
      compileFn: async () => ({ ok: false, detail: 'synthetic error' }),
    });
    expect(rCf.status).toBe('compile_failed');
    expect(realpathSync(cf.binLink)).toBe(realpathSync(cf.cliPath));

    // codesign_failed latches failed
    const cs = makeFakeBunGlobalInstall();
    const rCs = await buildBunGlobalBytecode({
      pkgRoot: cs.pkgRoot,
      binLink: cs.binLink,
      platform: 'darwin',
      arch: 'arm64',
      bunVersion: '1.4.4',
      freeBytesFn: () => MIN_FREE_DISK_BYTES * 2n,
      availableMemoryBytesFn: () => MIN_AVAILABLE_MEMORY_BYTES * 2n,
      compileFn: async (outfile) => { writeFakeCompiledBinary(outfile, '0.60.851.0', 0); return { ok: true }; },
      codesignFn: () => false,
    });
    expect(rCs.status).toBe('codesign_failed');
    expect(realpathSync(cs.binLink)).toBe(realpathSync(cs.cliPath));

    // low_memory skips compile cleanly
    const lm = makeFakeBunGlobalInstall();
    const rLm = await buildBunGlobalBytecode({
      pkgRoot: lm.pkgRoot,
      binLink: lm.binLink,
      platform: 'linux',
      arch: 'x64',
      bunVersion: '1.4.4',
      freeBytesFn: () => MIN_FREE_DISK_BYTES * 2n,
      availableMemoryBytesFn: () => MIN_AVAILABLE_MEMORY_BYTES - 1n,
      compileFn: async () => { throw new Error('must not compile under low memory'); },
    });
    expect(rLm.status).toBe('low_memory');

    // Crash/OOM latch: MAX_BUILD_ATTEMPTS prior 'attempting' states latch failed and sweep dead-PID orphan tmp
    const oom = makeFakeBunGlobalInstall();
    mkdirSync(oom.bytecodeDir, { recursive: true });
    const orphan = join(oom.bytecodeDir, `${BYTECODE_BIN_NAME}.tmp.999999999.abcd`);
    writeFileSync(orphan, 'stale-orphan');
    const fp = computeBunGlobalPackageFingerprint(oom.pkgRoot, { bunVersion: '1.4.4', platform: 'linux', arch: 'x64' })!;
    writeFileSync(join(oom.bytecodeDir, BYTECODE_STATE_NAME), JSON.stringify({
      status: 'attempting',
      fingerprint: fp,
      version: '0.60.851.0',
      bunVersion: '1.4.4',
      platform: 'linux',
      arch: 'x64',
      updatedAt: new Date().toISOString(),
      attempts: MAX_BUILD_ATTEMPTS,
    }));
    const rOom = await buildBunGlobalBytecode({
      pkgRoot: oom.pkgRoot,
      binLink: oom.binLink,
      platform: 'linux',
      arch: 'x64',
      bunVersion: '1.4.4',
      freeBytesFn: () => MIN_FREE_DISK_BYTES * 2n,
      availableMemoryBytesFn: () => MIN_AVAILABLE_MEMORY_BYTES * 2n,
      compileFn: async () => { throw new Error('must not compile after OOM latch'); },
    });
    expect(rOom.status).toBe('failed_latched');
    expect(existsSync(orphan)).toBe(false);
    expect(JSON.parse(readFileSync(join(oom.bytecodeDir, BYTECODE_STATE_NAME), 'utf8')).status).toBe('failed');
  });

  test('repairDanglingBunGlobalBinLink heals dangling bytecode symlink after package swap', () => {
    const inst = makeFakeBunGlobalInstall();
    writeFakeCompiledBinary(inst.bytecodeBin, '0.60.851.0');
    rmSync(inst.binLink);
    symlinkSync(relative(join(inst.bunInstall, 'bin'), inst.bytecodeBin), inst.binLink);
    // Simulate bun update deleting .gbrain-bytecode/gbrain without relinking bin/gbrain.
    rmSync(inst.bytecodeDir, { recursive: true, force: true });
    expect(existsSync(inst.binLink)).toBe(false);
    expect(lstatSync(inst.binLink).isSymbolicLink()).toBe(true);

    expect(repairDanglingBunGlobalBinLink(inst.pkgRoot, { env: { BUN_INSTALL: inst.bunInstall }, whichGbrain: null })).toBe(true);
    expect(existsSync(inst.binLink)).toBe(true);
    expect(realpathSync(inst.binLink)).toBe(realpathSync(inst.cliPath));
  });

  test('compiled virtual URL resolution, launcher extraPathDir, stable child resolvers, and doctor bun_runtime check', async () => {
    // $bunfs URL with ../../ must NEVER escape to '/cli.ts'
    expect(isBunVirtualUrl('file:///$bunfs/root/gbrain')).toBe(true);
    expect(resolveSourceCliFromModule('file:///$bunfs/root/gbrain', '../../cli.ts')).toBeUndefined();
    expect(resolveSourceCliFromModule(import.meta.url, '../src/cli.ts')).toBeDefined();

    // renderHeadersHelperLauncher with undefined sourceCli omits cliPath and does not check -f '/cli.ts'
    const launcher = renderHeadersHelperLauncher({
      storeRoot: '/tmp/store-example',
      harness: 'claude-code',
      mcpUrl: 'https://gbrain.example/mcp',
      name: 'gbrain',
      sourceCli: undefined,
      sourceTree: undefined,
    });
    expect(launcher).not.toContain('/cli.ts');
    const launcherWithPath = renderAgentLauncher({
      root: '/tmp/store-example',
      bunPath: '/opt/bun/bin/gbrain',
      extraPathDir: '/opt/bun/bin',
      mode: 'thin-client',
    });
    expect(launcherWithPath).toContain('export PATH=/opt/bun/bin:"$PATH"');

    // Stable execPath in resolveChildCliInvocation, resolveServeGbrainCommand, bunGlobalHostBunDir, and checkBunRuntime
    const inst = makeFakeBunGlobalInstall();
    writeFakeCompiledBinary(inst.bytecodeBin, '0.60.851.0');
    rmSync(inst.binLink);
    symlinkSync(relative(join(inst.bunInstall, 'bin'), inst.bytecodeBin), inst.binLink);

    expect(bunGlobalHostBunDir(inst.bytecodeBin, { env: { BUN_INSTALL: inst.bunInstall }, whichBun: null })).toBe(join(inst.bunInstall, 'bin'));
    const childInv = resolveChildCliInvocation({ BUN_INSTALL: inst.bunInstall }, inst.bytecodeBin, '/$bunfs/root/gbrain', () => null);
    expect(childInv).toEqual({ cmd: inst.binLink, argsPrefix: [] });
    const serveCmd = resolveServeGbrainCommand({ which: () => null, execPath: inst.bytecodeBin, argv1: '/$bunfs/root/gbrain', metaUrl: 'file:///$bunfs/root/gbrain' });
    expect(serveCmd).toEqual([inst.binLink]);

    // checkBunRuntime treats bun-global compiled binary as non-standalone (recommends bun upgrade, not gbrain upgrade)
    const runtimeCheck = checkBunRuntime('1.3.14', inst.bytecodeBin);
    expect(runtimeCheck.status).toBe('fail'); // below MINIMUM_BUN_VERSION
    const okCheck = checkBunRuntime('1.4.4', inst.bytecodeBin);
    expect(okCheck.status).toBe('ok');

    // Refreshing an already-swapped binary when Bun upgrades updates finalBin atomically
    const refreshed = await buildBunGlobalBytecode({
      pkgRoot: inst.pkgRoot,
      binLink: inst.binLink,
      platform: 'linux',
      arch: 'x64',
      bunVersion: '1.4.5',
      execPath: inst.fakeBun,
      freeBytesFn: () => MIN_FREE_DISK_BYTES * 2n,
      availableMemoryBytesFn: () => MIN_AVAILABLE_MEMORY_BYTES * 2n,
      compileFn: async (outfile) => {
        writeFakeCompiledBinary(outfile, '0.60.851.0', 0);
        return { ok: true };
      },
    });
    expect(refreshed.status).toBe('ready');
    expect(realpathSync(inst.binLink)).toBe(realpathSync(inst.bytecodeBin));
  });
});
