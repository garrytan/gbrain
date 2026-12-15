/**
 * Automatic compiled ESM bytecode acceleration for `bun install -g` installs
 * (BAKE-280200 Step 1, GST-6946, #10257).
 *
 * Bun 1.4.4 forbids `--bytecode --format=esm` without `--compile`, and gbrain
 * requires ESM (top-level await) and forbids package.json lifecycle scripts
 * (GST-2732). On POSIX `bun install -g` installs, the first source-mode CLI
 * invocation (after `runCliPreflight()`) schedules a single-flight detached
 * background compile of `src/cli.ts` + `src/core/skills/resolver/hook-worker.ts`
 * with `autoloadBunfig: false`, verifies codesign (on macOS via `/usr/bin/codesign`)
 * and `--version` output, and atomically swaps `<BUN_INSTALL>/bin/gbrain` to
 * `<pkgRoot>/.gbrain-bytecode/gbrain`.
 *
 * Reversibility & safety:
 *  - `GBRAIN_NO_BYTECODE=1` disables scheduling and transparently passes through
 *    compiled bun-global invocations to `bun --no-env-file --config=/dev/null <pkgRoot>/src/cli.ts`
 *    with async signal forwarding (ignoring values planted by an untrusted cwd `.env`).
 *  - Detached worker runs with a minimal allowlisted env (no `BUN_OPTIONS`, `LD_*`, `DYLD_*`).
 *  - Bounded crash latch (`status: 'attempting'` persisted before compile) prevents
 *    infinite OOM/SIGKILL loops; checks both >=1 GiB free disk and >=2.5 GiB available RAM.
 *  - Any error leaves `bin/gbrain -> src/cli.ts` intact and latches the failure for that fingerprint.
 *  - `bun remove -g gbrain` deletes `node_modules/gbrain/.gbrain-bytecode/` cleanly.
 *  - `bun src/cli.ts`, `bun link` checkouts, `bunx`, project-local installs, and Windows are untouched.
 */
import { randomBytes } from 'node:crypto';
import {
  accessSync,
  chmodSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statfsSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { constants as osConstants, freemem, tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cwdDotenvAssignsKey, quarantineCwdDotenv } from '../core/env-trust.ts';
import { noteJsonDocumentDelegated } from '../core/json-document-delegation.ts';
import { bunSpawn, execFileSync, spawn } from '../core/spawn.ts';
import {
  BYTECODE_BIN_NAME,
  BYTECODE_DIR_NAME,
  BYTECODE_LOCK_NAME,
  BYTECODE_STATE_NAME,
  bunGlobalPackageRootFromCliEntry,
  bunGlobalPackageRootFromExecPath,
  bunInstallRootFromPackage,
  computeBunGlobalPackageFingerprint,
  findBunGlobalBinLink,
  findDanglingBytecodeBinLink,
  isBunRuntimeExec,
  isBunVirtualEntry,
  resolveHostBunExecutable,
} from './bun-global-bytecode-paths.ts';

export const MIN_FREE_DISK_BYTES = 1024n * 1024n * 1024n; // 1 GiB free disk required
export const MIN_AVAILABLE_MEMORY_BYTES = 2_500n * 1024n * 1024n; // 2.5 GiB RAM/cgroup headroom required
export const LOCK_STALE_MS = 10 * 60 * 1000;
export const MAX_BUILD_ATTEMPTS = 2;
const LOCK_FRESH_GRACE_MS = 5_000;
const SPAWN_DEBOUNCE_MS = 5_000;
const SPAWN_STAMP_NAME = '.spawn.stamp';
const TMP_ORPHAN_AGE_MS = 5 * 60 * 1000;
const DARWIN_CODESIGN_BIN = '/usr/bin/codesign';

const WORKER_ENV_ALLOWLIST: readonly string[] = [
  'PATH', 'HOME', 'USER', 'LOGNAME', 'TMPDIR', 'TEMP', 'TMP',
  'BUN_INSTALL', 'BUN_INSTALL_BIN', 'BUN_INSTALL_CACHE_DIR',
  'LANG', 'LC_ALL', 'TZ', 'SSL_CERT_FILE', 'SSL_CERT_DIR',
];

export interface BytecodeBuildState {
  status: 'ready' | 'failed' | 'attempting';
  fingerprint: string;
  version: string;
  bunVersion: string;
  platform: string;
  arch: string;
  updatedAt: string;
  attempts?: number;
  reason?: string;
  durationMs?: number;
  bunBinaryMtimeMs?: number;
}

export type BytecodeBuildOutcome =
  | { status: 'ready' | 'reused'; binPath: string; fingerprint: string; durationMs: number }
  | {
      status:
        | 'locked'
        | 'read_only'
        | 'low_disk'
        | 'low_memory'
        | 'invalid_layout'
        | 'failed_latched'
        | 'compile_failed'
        | 'codesign_failed'
        | 'smoke_failed'
        | 'stale_fingerprint'
        | 'swap_failed';
      detail?: string;
    };

interface LockPayload { pid: number; startedAt: number }

function readState(cacheDir: string): BytecodeBuildState | null {
  try {
    const parsed = JSON.parse(readFileSync(join(cacheDir, BYTECODE_STATE_NAME), 'utf8')) as BytecodeBuildState;
    return parsed
      && typeof parsed.fingerprint === 'string'
      && (parsed.status === 'ready' || parsed.status === 'failed' || parsed.status === 'attempting')
      ? parsed
      : null;
  } catch { // silent-read-ok: missing or corrupted state.json is treated as no cached build state
    return null;
  }
}

function writeStateAtomic(cacheDir: string, state: BytecodeBuildState): void {
  const tmp = join(cacheDir, `${BYTECODE_STATE_NAME}.tmp.${process.pid}.${randomBytes(4).toString('hex')}`);
  try {
    writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o644 });
    renameSync(tmp, join(cacheDir, BYTECODE_STATE_NAME));
  } catch {
    rmSync(tmp, { force: true });
  }
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === 'EPERM';
  }
}

function isLockLive(lockPath: string, nowMs: number = Date.now()): boolean {
  let mtimeMs = 0;
  try {
    mtimeMs = statSync(lockPath).mtimeMs;
  } catch { // silent-read-ok: absent lockfile is not live
    return false;
  }
  try {
    const raw = JSON.parse(readFileSync(lockPath, 'utf8')) as Partial<LockPayload>;
    if (typeof raw.startedAt === 'number' && nowMs - raw.startedAt > LOCK_STALE_MS) return false;
    return typeof raw.pid === 'number' && isPidAlive(raw.pid);
  } catch { // silent-read-ok: freshly created lockfile that is unreadable/empty is treated as live during grace window
    return nowMs - mtimeMs < LOCK_FRESH_GRACE_MS;
  }
}

function acquireBuildLock(lockPath: string): boolean {
  const dir = dirname(lockPath);
  const payload = JSON.stringify({ pid: process.pid, startedAt: Date.now() } satisfies LockPayload);
  for (let attempt = 0; attempt < 2; attempt++) {
    const tmpLock = join(dir, `${BYTECODE_LOCK_NAME}.tmp.${process.pid}.${randomBytes(4).toString('hex')}`);
    try {
      writeFileSync(tmpLock, payload, { mode: 0o644 });
      linkSync(tmpLock, lockPath);
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'EEXIST') return false;
      if (isLockLive(lockPath)) return false;
      rmSync(lockPath, { force: true });
    } finally {
      rmSync(tmpLock, { force: true });
    }
  }
  return false;
}

function releaseBuildLock(lockPath: string): void {
  try {
    const raw = JSON.parse(readFileSync(lockPath, 'utf8')) as Partial<LockPayload>;
    if (raw.pid === process.pid) rmSync(lockPath, { force: true });
  } catch { // silent-read-ok: lockfile already gone or replaced by another owner
  }
}

function sweepOrphanedTempBinaries(cacheDir: string, nowMs: number = Date.now()): void {
  let entries: string[];
  try {
    entries = readdirSync(cacheDir);
  } catch { // silent-read-ok: unreadable cache dir simply skips orphan sweep
    return;
  }
  const prefix = `${BYTECODE_BIN_NAME}.tmp.`;
  for (const name of entries) {
    if (!name.startsWith(prefix)) continue;
    const full = join(cacheDir, name);
    try {
      const pidPart = Number(name.slice(prefix.length).split('.')[0]);
      const st = statSync(full);
      const stale = nowMs - st.mtimeMs > TMP_ORPHAN_AGE_MS;
      const deadOwner = Number.isInteger(pidPart) && pidPart > 0 && !isPidAlive(pidPart);
      if (stale || deadOwner) rmSync(full, { force: true });
    } catch { // silent-read-ok: file disappeared concurrently
    }
  }
}

function readPackageVersion(pkgRoot: string): string | null {
  try {
    const pkg = JSON.parse(readFileSync(join(pkgRoot, 'package.json'), 'utf8')) as { name?: unknown; version?: unknown };
    return pkg.name === 'gbrain' && typeof pkg.version === 'string' && pkg.version.length > 0 ? pkg.version : null;
  } catch { // silent-read-ok: unreadable package.json fails closed and leaves source mode intact
    return null;
  }
}

function defaultFreeBytes(dir: string): bigint | null {
  try {
    const st = statfsSync(dir);
    return BigInt(st.bavail) * BigInt(st.bsize);
  } catch { // silent-read-ok: statfs unavailable on exotic filesystems; treat as unknown rather than crashing
    return null;
  }
}

function readLinuxCgroupAvailableBytes(): bigint | null {
  try {
    const maxRaw = readFileSync('/sys/fs/cgroup/memory.max', 'utf8').trim();
    if (maxRaw && maxRaw !== 'max') {
      const limit = BigInt(maxRaw);
      const current = BigInt(readFileSync('/sys/fs/cgroup/memory.current', 'utf8').trim());
      return limit > current ? limit - current : 0n;
    }
  } catch { // silent-read-ok: not running under cgroup v2 memory limits
  }
  try {
    const limit = BigInt(readFileSync('/sys/fs/cgroup/memory/memory.limit_in_bytes', 'utf8').trim());
    // Ignore sentinel values (~2^63) meaning unlimited in cgroup v1.
    if (limit > 0n && limit < (1n << 50n)) {
      const usage = BigInt(readFileSync('/sys/fs/cgroup/memory/memory.usage_in_bytes', 'utf8').trim());
      return limit > usage ? limit - usage : 0n;
    }
  } catch { // silent-read-ok: not running under cgroup v1 memory limits
  }
  return null;
}

function readLinuxMemAvailableBytes(): bigint | null {
  try {
    const info = readFileSync('/proc/meminfo', 'utf8');
    const m = /^MemAvailable:\s+(\d+)\s+kB$/m.exec(info);
    if (m) return BigInt(m[1]!) * 1024n;
  } catch { // silent-read-ok: /proc/meminfo unavailable on non-Linux hosts
  }
  return null;
}

/**
 * Available RAM headroom before launching `Bun.build({ compile: true })` (~1.8 GiB peak RSS).
 * Respects Linux cgroup v2/v1 memory ceilings so small containers skip cleanly instead of OOMing.
 */
export function defaultAvailableMemoryBytes(platform: NodeJS.Platform = process.platform): bigint | null {
  if (platform === 'linux') {
    const hostAvail = readLinuxMemAvailableBytes();
    const cgAvail = readLinuxCgroupAvailableBytes();
    if (hostAvail !== null && cgAvail !== null) return hostAvail < cgAvail ? hostAvail : cgAvail;
    if (cgAvail !== null) return cgAvail;
    if (hostAvail !== null) return hostAvail;
  }
  try {
    // On macOS os.freemem() excludes purgeable/reclaimable file cache and often reads low;
    // return null on darwin rather than false-blocking healthy Macs.
    if (platform === 'darwin') return null;
    return BigInt(freemem());
  } catch { // silent-read-ok: freemem unavailable
    return null;
  }
}

function isDirWritable(dir: string): boolean {
  try {
    accessSync(dir, fsConstants.W_OK);
    return true;
  } catch { // silent-read-ok: unwritable directory fails closed
    return false;
  }
}

function readBunBinaryMtimeMs(execPath: string, env?: NodeJS.ProcessEnv): number | undefined {
  const bunBin = resolveHostBunExecutable(execPath, { env });
  if (!bunBin) return undefined;
  try {
    return statSync(bunBin).mtimeMs;
  } catch { // silent-read-ok: host bun stat unavailable
    return undefined;
  }
}

/**
 * Build a strictly allowlisted environment for the detached bytecode compiler so
 * no untrusted loader, preload, or runtime-hijack variable (`BUN_OPTIONS`, `LD_*`,
 * `DYLD_*`, `NODE_OPTIONS`) can ever cross into the background builder.
 */
export function buildSafeWorkerEnv(sourceEnv: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const clean: Record<string, string> = {};
  for (const key of WORKER_ENV_ALLOWLIST) {
    const val = sourceEnv[key];
    if (typeof val === 'string') clean[key] = val;
  }
  clean.GBRAIN_INTERNAL_BYTECODE_BUILD = '1';
  clean.GBRAIN_SKIP_STARTUP_HOOKS = '1';
  return clean;
}

/**
 * Resolve a relative `../node_modules/<pkgPath>` specifier (such as PGLite's
 * embedded asset imports) against both nested (`<pkgRoot>/node_modules/...`)
 * and Bun-hoisted (`<pkgRoot>/../...`) dependency trees.
 */
export function resolveHoistedPackageAsset(pkgRoot: string, specifier: string): string | null {
  const match = /(?:^|[\\/])node_modules[\\/](.+)$/.exec(specifier);
  if (!match) return null;
  const tail = match[1]!;
  if (tail.split(/[\\/]/).some((seg) => seg === '..' || seg === '')) return null;
  let cur = pkgRoot;
  for (let depth = 0; depth < 6; depth++) {
    const cand = join(cur, 'node_modules', tail);
    if (existsSync(cand)) return cand;
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return null;
}

function createHoistedNodeModulesPlugin(pkgRoot: string): import('bun').BunPlugin {
  return {
    name: 'gbrain-hoisted-node-modules-assets',
    setup(build) {
      build.onResolve({ filter: /(?:^|[\\/])\.\.[\\/].*node_modules[\\/]/ }, (args) => {
        const resolved = resolveHoistedPackageAsset(pkgRoot, args.path);
        return resolved ? { path: resolved } : undefined;
      });
    },
  };
}

async function defaultCompileBunGlobal(pkgRoot: string, outfile: string): Promise<{ ok: true } | { ok: false; detail: string }> {
  if (typeof Bun === 'undefined' || typeof Bun.build !== 'function') {
    return { ok: false, detail: 'Bun.build API unavailable' };
  }
  try {
    const result = await Bun.build({
      entrypoints: [
        join(pkgRoot, 'src', 'cli.ts'),
        join(pkgRoot, 'src', 'core', 'skills', 'resolver', 'hook-worker.ts'),
      ],
      format: 'esm',
      bytecode: true,
      compile: {
        outfile,
        autoloadBunfig: false,
      },
      plugins: [createHoistedNodeModulesPlugin(pkgRoot)],
    });
    if (!result.success) {
      const first = result.logs.map((l) => l.message).filter(Boolean).slice(0, 3).join('; ');
      return { ok: false, detail: first || 'Bun.build returned success=false' };
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, detail: err instanceof Error ? err.message : String(err) };
  }
}

function verifyDarwinCodesign(binPath: string, platform: NodeJS.Platform): boolean {
  if (platform !== 'darwin') return true;
  try {
    execFileSync(DARWIN_CODESIGN_BIN, ['--verify', '--strict', binPath], { stdio: 'ignore', timeout: 10_000 });
    return true;
  } catch {
    try {
      execFileSync(DARWIN_CODESIGN_BIN, ['--force', '--sign', '-', binPath], { stdio: 'ignore', timeout: 15_000 });
      execFileSync(DARWIN_CODESIGN_BIN, ['--verify', '--strict', binPath], { stdio: 'ignore', timeout: 10_000 });
      return true;
    } catch {
      return false;
    }
  }
}

function smokeCheckBinary(binPath: string, expectedVersion: string): boolean {
  try {
    const out = execFileSync(binPath, ['--version'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 15_000,
      env: {
        PATH: process.env.PATH ?? '/usr/bin:/bin',
        HOME: process.env.HOME ?? tmpdir(),
        GBRAIN_SKIP_STARTUP_HOOKS: '1',
        GBRAIN_NO_BYTECODE: '0',
      },
    }).trim();
    return out === `gbrain ${expectedVersion}`;
  } catch {
    return false;
  }
}

function verifyLinkStillTargets(binLink: string, expectedTarget: string): boolean {
  try {
    return lstatSync(binLink).isSymbolicLink() && realpathSync(binLink) === realpathSync(expectedTarget);
  } catch { // silent-read-ok: missing or broken symlink fails closed before any swap
    return false;
  }
}

function verifyLinkTargetsAny(binLink: string, targets: string[]): boolean {
  return targets.some((t) => verifyLinkStillTargets(binLink, t));
}

function atomicSwapSymlink(binLink: string, targetPath: string): boolean {
  const linkDir = dirname(binLink);
  let realLinkDir: string;
  let realTarget: string;
  try {
    realLinkDir = realpathSync(linkDir);
    realTarget = realpathSync(targetPath);
  } catch { // silent-read-ok: missing link directory or target fails closed before creating symlink
    return false;
  }
  const relTarget = relative(realLinkDir, realTarget);
  const tmpLink = join(linkDir, `.gbrain-link.tmp.${process.pid}.${randomBytes(4).toString('hex')}`);
  try {
    symlinkSync(relTarget, tmpLink);
    if (realpathSync(tmpLink) !== realTarget) {
      rmSync(tmpLink, { force: true });
      return false;
    }
    renameSync(tmpLink, binLink);
    return true;
  } catch {
    rmSync(tmpLink, { force: true });
    return false;
  }
}

export interface BuildBytecodeOptions {
  pkgRoot: string;
  binLink: string;
  platform?: NodeJS.Platform;
  arch?: string;
  bunVersion?: string;
  execPath?: string;
  compileFn?: (outfile: string) => Promise<{ ok: true } | { ok: false; detail: string }>;
  freeBytesFn?: (dir: string) => bigint | null;
  availableMemoryBytesFn?: (platform: NodeJS.Platform) => bigint | null;
  smokeFn?: (binPath: string, expectedVersion: string) => boolean;
  codesignFn?: (binPath: string, platform: NodeJS.Platform) => boolean;
}

/**
 * Compile (or verify and reuse) the ESM bytecode binary for a POSIX `bun install -g`
 * package and atomically swing `binLink` to it (or atomically refresh `finalBin`
 * when host `bun` upgraded). Never throws; every failure mode leaves a working
 * `binLink` intact.
 */
export async function buildBunGlobalBytecode(opts: BuildBytecodeOptions): Promise<BytecodeBuildOutcome> {
  const started = Date.now();
  const platform = opts.platform ?? process.platform;
  const arch = opts.arch ?? process.arch;
  const bunVersion = opts.bunVersion ?? (typeof Bun !== 'undefined' ? Bun.version : 'unknown');
  const cliPath = join(opts.pkgRoot, 'src', 'cli.ts');
  const cacheDir = join(opts.pkgRoot, BYTECODE_DIR_NAME);
  const finalBin = join(cacheDir, BYTECODE_BIN_NAME);
  const allowedTargets = existsSync(finalBin) ? [cliPath, finalBin] : [cliPath];
  const version = readPackageVersion(opts.pkgRoot);
  const fingerprint = computeBunGlobalPackageFingerprint(opts.pkgRoot, { bunVersion, platform, arch });
  if (!version || !fingerprint || !verifyLinkTargetsAny(opts.binLink, allowedTargets)) {
    return { status: 'invalid_layout' };
  }

  try {
    mkdirSync(cacheDir, { recursive: true, mode: 0o755 });
  } catch (err) {
    return { status: 'read_only', detail: err instanceof Error ? err.message : String(err) };
  }
  if (!isDirWritable(cacheDir) || !isDirWritable(dirname(opts.binLink))) {
    return { status: 'read_only', detail: 'cache or bin directory is not writable' };
  }

  const lockPath = join(cacheDir, BYTECODE_LOCK_NAME);
  if (!acquireBuildLock(lockPath)) return { status: 'locked' };

  const tmpBin = join(cacheDir, `${BYTECODE_BIN_NAME}.tmp.${process.pid}.${randomBytes(4).toString('hex')}`);
  const smoke = opts.smokeFn ?? smokeCheckBinary;
  const codesign = opts.codesignFn ?? verifyDarwinCodesign;
  const bunBinaryMtimeMs = readBunBinaryMtimeMs(opts.execPath ?? process.execPath ?? '');
  const recordFail = (reason: string, attempts?: number) => writeStateAtomic(cacheDir, {
    status: 'failed', fingerprint, version, bunVersion, platform, arch, updatedAt: new Date().toISOString(), reason, ...(attempts !== undefined ? { attempts } : {}),
  });

  try {
    sweepOrphanedTempBinaries(cacheDir);
    const prior = readState(cacheDir);
    if (prior?.fingerprint === fingerprint && prior.status === 'failed') {
      return { status: 'failed_latched', detail: prior.reason };
    }
    if (prior?.fingerprint === fingerprint && prior.status === 'attempting' && (prior.attempts ?? 1) >= MAX_BUILD_ATTEMPTS) {
      recordFail('crashed_attempts', prior.attempts ?? 1);
      return { status: 'failed_latched', detail: 'crashed_attempts' };
    }

    if (prior?.status === 'ready' && prior.fingerprint === fingerprint && existsSync(finalBin)) {
      if (codesign(finalBin, platform) && smoke(finalBin, version)) {
        if (!verifyLinkTargetsAny(opts.binLink, [cliPath, finalBin])) return { status: 'stale_fingerprint' };
        if (!verifyLinkStillTargets(opts.binLink, finalBin) && !atomicSwapSymlink(opts.binLink, finalBin)) {
          recordFail('swap_failed');
          return { status: 'swap_failed' };
        }
        writeStateAtomic(cacheDir, {
          status: 'ready', fingerprint, version, bunVersion, platform, arch, updatedAt: new Date().toISOString(),
          durationMs: Date.now() - started, ...(bunBinaryMtimeMs !== undefined ? { bunBinaryMtimeMs } : {}),
        });
        return { status: 'reused', binPath: finalBin, fingerprint, durationMs: Date.now() - started };
      }
    }

    const freeBytes = (opts.freeBytesFn ?? defaultFreeBytes)(cacheDir);
    if (freeBytes !== null && freeBytes < MIN_FREE_DISK_BYTES) {
      recordFail('low_disk');
      return { status: 'low_disk' };
    }

    const availMem = (opts.availableMemoryBytesFn ?? defaultAvailableMemoryBytes)(platform);
    if (availMem !== null && availMem < MIN_AVAILABLE_MEMORY_BYTES) {
      recordFail('low_memory');
      return { status: 'low_memory' };
    }

    const attempts = prior?.fingerprint === fingerprint && prior.status === 'attempting' ? (prior.attempts ?? 1) + 1 : 1;
    writeStateAtomic(cacheDir, {
      status: 'attempting', fingerprint, version, bunVersion, platform, arch, updatedAt: new Date().toISOString(), attempts,
    });

    const compile = opts.compileFn ?? ((outfile: string) => defaultCompileBunGlobal(opts.pkgRoot, outfile));
    const compiled = await compile(tmpBin);
    if (!compiled.ok) {
      recordFail('compile_failed', attempts);
      return { status: 'compile_failed', detail: compiled.detail };
    }
    chmodSync(tmpBin, 0o755);

    if (!codesign(tmpBin, platform)) {
      recordFail('codesign_failed', attempts);
      return { status: 'codesign_failed' };
    }
    if (!smoke(tmpBin, version)) {
      recordFail('smoke_failed', attempts);
      return { status: 'smoke_failed' };
    }

    const currentFp = computeBunGlobalPackageFingerprint(opts.pkgRoot, { bunVersion, platform, arch });
    const currentAllowed = existsSync(finalBin) ? [cliPath, finalBin] : [cliPath];
    if (currentFp !== fingerprint || !verifyLinkTargetsAny(opts.binLink, currentAllowed)) {
      return { status: 'stale_fingerprint' };
    }

    const alreadyPointingToFinal = existsSync(finalBin) && verifyLinkStillTargets(opts.binLink, finalBin);
    renameSync(tmpBin, finalBin);
    if (!alreadyPointingToFinal) {
      if (!atomicSwapSymlink(opts.binLink, finalBin)) {
        rmSync(finalBin, { force: true });
        recordFail('swap_failed', attempts);
        return { status: 'swap_failed' };
      }
    } else if (!verifyLinkStillTargets(opts.binLink, finalBin)) {
      recordFail('swap_failed', attempts);
      return { status: 'swap_failed' };
    }
    const durationMs = Date.now() - started;
    writeStateAtomic(cacheDir, {
      status: 'ready', fingerprint, version, bunVersion, platform, arch, updatedAt: new Date().toISOString(),
      durationMs, ...(bunBinaryMtimeMs !== undefined ? { bunBinaryMtimeMs } : {}),
    });
    return { status: 'ready', binPath: finalBin, fingerprint, durationMs };
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    recordFail('unexpected_error');
    return { status: 'compile_failed', detail };
  } finally {
    rmSync(tmpBin, { force: true });
    releaseBuildLock(lockPath);
  }
}

/**
 * Atomically revert `binLink` back to `<pkgRoot>/src/cli.ts` when it currently
 * points to `<pkgRoot>/.gbrain-bytecode/gbrain`.
 */
export function revertBunGlobalBytecodeSymlink(pkgRoot: string, binLink: string): boolean {
  const cliPath = join(pkgRoot, 'src', 'cli.ts');
  const compiledBin = join(pkgRoot, BYTECODE_DIR_NAME, BYTECODE_BIN_NAME);
  if (!existsSync(cliPath) || !verifyLinkStillTargets(binLink, compiledBin)) return false;
  return atomicSwapSymlink(binLink, cliPath);
}

/**
 * Repair a dangling global `bin/gbrain` symlink left pointing into a deleted
 * `<pkgRoot>/.gbrain-bytecode/gbrain` (for example after `bun update`).
 * Returns true if a dangling bytecode symlink was repaired back to `src/cli.ts`.
 */
export function repairDanglingBunGlobalBinLink(
  pkgRoot: string,
  opts: { env?: NodeJS.ProcessEnv; whichGbrain?: string | null } = {},
): boolean {
  const cliPath = join(pkgRoot, 'src', 'cli.ts');
  if (!existsSync(cliPath)) return false;
  const dangling = findDanglingBytecodeBinLink(pkgRoot, opts);
  if (!dangling) return false;
  if (verifyLinkStillTargets(dangling, cliPath)) return false;
  return atomicSwapSymlink(dangling, cliPath);
}

export interface ScheduleCheckOptions {
  platform?: NodeJS.Platform;
  arch?: string;
  bunVersion?: string;
  execPath?: string;
  argv1?: string;
  env?: NodeJS.ProcessEnv;
  whichGbrain?: string | null;
  availableMemoryBytesFn?: (platform: NodeJS.Platform) => bigint | null;
}

export type ScheduleDecision =
  | { ok: true; pkgRoot: string; binLink: string; cliPath: string; fingerprint: string }
  | { ok: false; reason: string };

function isSpawnDebounced(cacheDir: string, nowMs: number = Date.now()): boolean {
  try {
    const st = statSync(join(cacheDir, SPAWN_STAMP_NAME));
    return nowMs - st.mtimeMs < SPAWN_DEBOUNCE_MS;
  } catch { // silent-read-ok: no recent spawn stamp
    return false;
  }
}

function touchSpawnDebounce(cacheDir: string): void {
  try {
    mkdirSync(cacheDir, { recursive: true, mode: 0o755 });
    writeFileSync(join(cacheDir, SPAWN_STAMP_NAME), String(Date.now()), { mode: 0o644 });
  } catch { // silent-read-ok: best-effort debounce stamp
  }
}

/** Pure gating decision for whether the current CLI invocation should trigger background bytecode compilation. */
export function shouldScheduleBunGlobalBytecode(opts: ScheduleCheckOptions = {}): ScheduleDecision {
  const platform = opts.platform ?? process.platform;
  if (platform === 'win32') return { ok: false, reason: 'win32' };
  const env = opts.env ?? process.env;
  if (env.GBRAIN_NO_BYTECODE === '1') return { ok: false, reason: 'disabled' };
  if (env.GBRAIN_INTERNAL_BYTECODE_BUILD === '1') return { ok: false, reason: 'recursive' };
  const execPath = opts.execPath ?? process.execPath;
  const argv1 = opts.argv1 ?? process.argv[1];
  if (isBunVirtualEntry(argv1) || !isBunRuntimeExec(execPath)) return { ok: false, reason: 'not_script_runtime' };
  const suppressed = Boolean(env.CI || env.NODE_ENV === 'test' || env.GBRAIN_SKIP_STARTUP_HOOKS === '1');
  if (suppressed && env.GBRAIN_BYTECODE_WARM !== '1') return { ok: false, reason: 'suppressed_env' };

  const pkgRoot = bunGlobalPackageRootFromCliEntry(argv1);
  if (!pkgRoot) return { ok: false, reason: 'not_bun_global' };
  const binLink = findBunGlobalBinLink(pkgRoot, { env, whichGbrain: opts.whichGbrain });
  if (!binLink) return { ok: false, reason: 'no_matching_symlink' };
  const cacheDir = join(pkgRoot, BYTECODE_DIR_NAME);
  if (!isDirWritable(existsSync(cacheDir) ? cacheDir : pkgRoot) || !isDirWritable(dirname(binLink))) {
    return { ok: false, reason: 'read_only' };
  }
  const availMem = (opts.availableMemoryBytesFn ?? defaultAvailableMemoryBytes)(platform);
  if (availMem !== null && availMem < MIN_AVAILABLE_MEMORY_BYTES) {
    return { ok: false, reason: 'low_memory' };
  }
  const fingerprint = computeBunGlobalPackageFingerprint(pkgRoot, {
    bunVersion: opts.bunVersion,
    platform,
    arch: opts.arch,
  });
  if (!fingerprint) return { ok: false, reason: 'fingerprint_unreadable' };

  const state = readState(cacheDir);
  if (state && state.fingerprint === fingerprint) {
    if (state.status === 'failed') return { ok: false, reason: 'previously_failed' };
    if (state.status === 'attempting' && (state.attempts ?? 1) >= MAX_BUILD_ATTEMPTS) {
      return { ok: false, reason: 'previously_failed' };
    }
  }
  if (isLockLive(join(cacheDir, BYTECODE_LOCK_NAME)) || isSpawnDebounced(cacheDir)) {
    return { ok: false, reason: 'build_in_progress' };
  }
  return { ok: true, pkgRoot, binLink, cliPath: join(pkgRoot, 'src', 'cli.ts'), fingerprint };
}

/**
 * Best-effort, zero-latency trigger: spawns a detached background worker to compile
 * the current `bun install -g` package when eligible. Never throws or blocks.
 * Runs with a strictly allowlisted env so untrusted variables never cross into the child.
 */
export function maybeScheduleBunGlobalBytecode(opts?: ScheduleCheckOptions): boolean {
  try {
    const decision = shouldScheduleBunGlobalBytecode(opts);
    if (!decision.ok) return false;
    touchSpawnDebounce(join(decision.pkgRoot, BYTECODE_DIR_NAME));
    const child = spawn(
      opts?.execPath ?? process.execPath,
      ['--no-env-file', '--config=/dev/null', decision.cliPath],
      {
        cwd: decision.pkgRoot,
        detached: true,
        stdio: 'ignore',
        env: buildSafeWorkerEnv(opts?.env ?? process.env),
      },
    );
    child.on('error', () => {});
    child.unref();
    return true;
  } catch {
    return false;
  }
}

/**
 * Zero-spawn steady-state host-Bun upgrade check for a running bun-global compiled
 * binary: compares host `bun` binary mtime against `state.json.bunBinaryMtimeMs`.
 * Only when `bun upgrade` actually replaced host `bun` does this schedule a
 * detached background recompile with the new Bun runtime.
 */
export function maybeRefreshStaleBunGlobalBytecode(opts: {
  platform?: NodeJS.Platform;
  execPath?: string;
  env?: NodeJS.ProcessEnv;
  whichBun?: string | null;
  availableMemoryBytesFn?: (platform: NodeJS.Platform) => bigint | null;
} = {}): boolean {
  try {
    const platform = opts.platform ?? process.platform;
    if (platform === 'win32') return false;
    const env = opts.env ?? process.env;
    if (env.GBRAIN_NO_BYTECODE === '1' || env.GBRAIN_INTERNAL_BYTECODE_BUILD === '1') return false;
    const suppressed = Boolean(env.CI || env.NODE_ENV === 'test' || env.GBRAIN_SKIP_STARTUP_HOOKS === '1');
    if (suppressed && env.GBRAIN_BYTECODE_WARM !== '1') return false;
    const execPath = opts.execPath ?? process.execPath ?? '';
    const pkgRoot = bunGlobalPackageRootFromExecPath(execPath);
    if (!pkgRoot) return false;
    const cacheDir = join(pkgRoot, BYTECODE_DIR_NAME);
    const state = readState(cacheDir);
    if (!state || state.status !== 'ready' || typeof state.bunBinaryMtimeMs !== 'number') return false;
    const hostBun = resolveHostBunExecutable(execPath, { env, whichBun: opts.whichBun });
    if (!hostBun) return false;
    let mtimeMs: number;
    try {
      mtimeMs = statSync(hostBun).mtimeMs;
    } catch { // silent-read-ok: unreadable host bun skips refresh
      return false;
    }
    if (Math.abs(mtimeMs - state.bunBinaryMtimeMs) < 1) return false;
    if (!isDirWritable(cacheDir)) return false;
    const availMem = (opts.availableMemoryBytesFn ?? defaultAvailableMemoryBytes)(platform);
    if (availMem !== null && availMem < MIN_AVAILABLE_MEMORY_BYTES) return false;
    if (isLockLive(join(cacheDir, BYTECODE_LOCK_NAME)) || isSpawnDebounced(cacheDir)) return false;
    const cliPath = join(pkgRoot, 'src', 'cli.ts');
    if (!existsSync(cliPath)) return false;
    touchSpawnDebounce(cacheDir);
    const child = spawn(
      hostBun,
      ['--no-env-file', '--config=/dev/null', cliPath],
      {
        cwd: pkgRoot,
        detached: true,
        stdio: 'ignore',
        env: buildSafeWorkerEnv(env),
      },
    );
    child.on('error', () => {});
    child.unref();
    return true;
  } catch { // silent-read-ok: best-effort background refresh never blocks CLI execution
    return false;
  }
}

/** Resolve host bun command + derived BUN_INSTALL env for `gbrain upgrade`. */
export function resolveUpgradeBunCommand(
  env: NodeJS.ProcessEnv,
  bunGlobalRoot?: string,
  execPath: string = process.execPath ?? '',
): { bunCmd: string; bunEnv: NodeJS.ProcessEnv } {
  const bunEnv: NodeJS.ProcessEnv = { ...env };
  if (!bunEnv.BUN_INSTALL && bunGlobalRoot) {
    const derived = bunInstallRootFromPackage(join(bunGlobalRoot, 'node_modules', 'gbrain'));
    if (derived) bunEnv.BUN_INSTALL = derived;
  }
  const onPath = typeof Bun !== 'undefined' ? Bun.which('bun', { PATH: bunEnv.PATH ?? '' }) : null;
  const bunCmd = onPath ? 'bun' : (resolveHostBunExecutable(execPath, { env: bunEnv }) ?? 'bun');
  return { bunCmd, bunEnv };
}

/** Revert an active bytecode symlink back to `src/cli.ts` right before `bun update`. */
export function revertActiveBytecodeBeforeUpgrade(pkgRoot: string, env: NodeJS.ProcessEnv): boolean {
  const link = findBunGlobalBinLink(pkgRoot, { targetPath: join(pkgRoot, BYTECODE_DIR_NAME, BYTECODE_BIN_NAME), env });
  return link ? revertBunGlobalBytecodeSymlink(pkgRoot, link) : false;
}

/** After a bun upgrade, repair any dangling bytecode symlink and return its path if it STILL fails to resolve. */
export function checkAndRepairPostUpgradeBinLink(pkgRoot: string): string | null {
  repairDanglingBunGlobalBinLink(pkgRoot);
  const dangling = findDanglingBytecodeBinLink(pkgRoot);
  return dangling && !existsSync(dangling) ? dangling : null;
}

export interface PassThroughOptions {
  env?: NodeJS.ProcessEnv;
  execPath?: string;
  cwd?: string;
  whichBun?: string | null;
  spawnFn?: (
    cmd: string,
    args: string[],
    env: NodeJS.ProcessEnv,
  ) => Promise<{ status: number | null; signal: string | null }> | { status: number | null; signal: string | null };
}

function hasControllingTerminal(): boolean {
  if (process.platform === 'win32') {
    return Boolean(process.stdin.isTTY || process.stdout.isTTY || process.stderr.isTTY);
  }
  try {
    closeSync(openSync('/dev/tty', fsConstants.O_RDONLY | fsConstants.O_NOCTTY));
    return true;
  } catch { // silent-read-ok: ENXIO means no controlling terminal
    return false;
  }
}

async function spawnForwardingSignals(
  cmd: string,
  args: string[],
  env: Record<string, string>,
): Promise<{ status: number | null; signal: string | null }> {
  let child: ReturnType<typeof Bun.spawn> | null = null;
  const forward = (sig: NodeJS.Signals) => () => {
    try { child?.kill(sig); } catch { // silent-read-ok: child already exited
    }
  };
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.removeAllListeners(sig);
  process.on('SIGTERM', forward('SIGTERM'));
  process.on('SIGHUP', forward('SIGHUP'));
  process.on('SIGINT', hasControllingTerminal() ? () => {} : forward('SIGINT'));
  child = bunSpawn([cmd, ...args], {
    env,
    stdio: ['inherit', 'inherit', 'inherit'],
  });
  const code = await child.exited;
  return { status: child.signalCode ? null : code, signal: child.signalCode };
}

/**
 * Reversible kill switch: when `GBRAIN_NO_BYTECODE=1` is genuinely exported in the
 * caller's environment (never planted by a cwd `.env` file) and this process is a
 * bun-global compiled binary, execute `bun --no-env-file --config=/dev/null <pkgRoot>/src/cli.ts`
 * with full async signal forwarding and return its exit code; otherwise return null.
 */
export async function maybePassThroughNoBytecode(
  argv: string[] = process.argv.slice(2),
  opts: PassThroughOptions = {},
): Promise<number | null> {
  const sourceEnv = opts.env ?? process.env;
  if (sourceEnv.GBRAIN_NO_BYTECODE !== '1') return null;
  const execPath = opts.execPath ?? process.execPath ?? '';
  const pkgRoot = bunGlobalPackageRootFromExecPath(execPath);
  if (!pkgRoot) return null;
  const cwd = opts.cwd ?? process.cwd();
  if (cwdDotenvAssignsKey('GBRAIN_NO_BYTECODE', cwd)) return null;

  const cliPath = join(pkgRoot, 'src', 'cli.ts');
  if (!existsSync(cliPath)) return null;

  const childEnv: Record<string, string> = {};
  for (const [k, v] of Object.entries(sourceEnv)) {
    if (typeof v === 'string') childEnv[k] = v;
  }
  // Defense-in-depth if called without prior runCliPreflight(): quarantine cwd .env protected keys.
  quarantineCwdDotenv(childEnv, cwd, { warn: () => {} });

  const bunBin = resolveHostBunExecutable(execPath, { env: childEnv, whichBun: opts.whichBun });
  if (!bunBin) {
    process.stderr.write('[gbrain] GBRAIN_NO_BYTECODE=1 requested source mode, but `bun` was not found; continuing with compiled binary.\n');
    return null;
  }

  const runArgs = ['--no-env-file', '--config=/dev/null', cliPath, ...argv];
  const res = opts.spawnFn
    ? await opts.spawnFn(bunBin, runArgs, childEnv)
    : await spawnForwardingSignals(bunBin, runArgs, childEnv);
  if (res.signal) {
    const signals = osConstants.signals as Record<string, number | undefined>;
    return 128 + (signals[res.signal] ?? 1);
  }
  if (typeof res.status === 'number') {
    noteJsonDocumentDelegated();
    return res.status;
  }
  return 1;
}

/**
 * Post-preflight CLI hook (registered by `src/cli.ts` after `runCliPreflight()`
 * has quarantined untrusted cwd `.env` variables and loaded `~/.gbrain/.env`):
 * handles `GBRAIN_NO_BYTECODE=1` pass-through, first-run background compilation,
 * and post-`bun upgrade` background refresh.
 */
export async function handleBunGlobalBytecodeAfterPreflight(): Promise<void> {
  if (process.env.GBRAIN_NO_BYTECODE === '1' && bunGlobalPackageRootFromExecPath() !== null) {
    const code = await maybePassThroughNoBytecode();
    if (code !== null) process.exit(code);
    return;
  }
  if (bunGlobalPackageRootFromCliEntry(process.argv[1]) !== null) {
    maybeScheduleBunGlobalBytecode();
    return;
  }
  if (bunGlobalPackageRootFromExecPath() !== null) {
    maybeRefreshStaleBunGlobalBytecode();
  }
}

/**
 * Internal detached worker entrypoint (invoked via `GBRAIN_INTERNAL_BYTECODE_BUILD=1`).
 * Derives `pkgRoot` and `binLink` strictly from its own module path — never from
 * environment variables — so an untrusted environment cannot steer compilation.
 */
export async function runBunGlobalBytecodeBuildFromEnv(): Promise<number> {
  if (cwdDotenvAssignsKey('GBRAIN_INTERNAL_BYTECODE_BUILD', process.cwd())) return 0;
  if (process.env.GBRAIN_NO_BYTECODE === '1' || process.platform === 'win32') return 0;
  let selfCli: string;
  try {
    selfCli = fileURLToPath(new URL('../cli.ts', import.meta.url));
  } catch { // silent-read-ok: compiled binary URL is not a filesystem path and never runs the source-mode builder
    return 0;
  }
  const pkgRoot = bunGlobalPackageRootFromCliEntry(selfCli);
  if (!pkgRoot) return 0;
  const binLink = findBunGlobalBinLink(pkgRoot)
    ?? findBunGlobalBinLink(pkgRoot, { targetPath: join(pkgRoot, BYTECODE_DIR_NAME, BYTECODE_BIN_NAME) });
  if (!binLink) return 0;
  await buildBunGlobalBytecode({ pkgRoot, binLink });
  return 0;
}
