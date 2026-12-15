/**
 * Automatic compiled ESM bytecode acceleration for `bun install -g` installs
 * (BAKE-280200 Step 1, GST-6946, #10257).
 *
 * Bun 1.4.4 forbids `--bytecode --format=esm` without `--compile`, and gbrain
 * requires ESM (top-level await) and forbids package.json lifecycle scripts
 * (GST-2732). On POSIX `bun install -g` installs, the first source-mode CLI
 * invocation schedules a single-flight detached background compile of
 * `src/cli.ts` + `src/core/skills/resolver/hook-worker.ts` with
 * `autoloadBunfig: false`, verifies codesign (on macOS) and `--version` output,
 * and atomically swaps `<BUN_INSTALL>/bin/gbrain` to the compiled binary inside
 * `<pkgRoot>/.gbrain-bytecode/gbrain`.
 *
 * Reversibility & safety:
 *  - `GBRAIN_NO_BYTECODE=1` disables scheduling and transparently passes through
 *    compiled bun-global invocations to `bun --config=/dev/null <pkgRoot>/src/cli.ts`
 *    (ignoring values planted by an untrusted cwd `.env`).
 *  - Any error (read-only fs, <1 GiB free disk, compile error, codesign/smoke
 *    failure, concurrent upgrade) leaves `bin/gbrain -> src/cli.ts` untouched and
 *    latches the failure for the current fingerprint so it never retries in a loop.
 *  - `bun remove -g gbrain` deletes `node_modules/gbrain/.gbrain-bytecode/` cleanly.
 *  - `bun src/cli.ts`, `bun link` checkouts, and Windows are completely untouched.
 */
import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statfsSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseCwdDotenv } from '../core/env-trust.ts';
import { execFileSync, spawn, spawnSync } from '../core/spawn.ts';
import {
  BYTECODE_BIN_NAME,
  BYTECODE_DIR_NAME,
  BYTECODE_LOCK_NAME,
  BYTECODE_STATE_NAME,
  bunGlobalPackageRootFromCliEntry,
  bunGlobalPackageRootFromExecPath,
  computeBunGlobalPackageFingerprint,
  findBunGlobalBinLink,
  isBunRuntimeExec,
  isBunVirtualEntry,
  resolveHostBunExecutable,
} from './bun-global-bytecode-paths.ts';

export const MIN_FREE_DISK_BYTES = 1024n * 1024n * 1024n; // 1 GiB free required before compiling
export const LOCK_STALE_MS = 10 * 60 * 1000;

export interface BytecodeBuildState {
  status: 'ready' | 'failed';
  fingerprint: string;
  version: string;
  bunVersion: string;
  platform: string;
  arch: string;
  updatedAt: string;
  reason?: string;
  durationMs?: number;
}

export type BytecodeBuildOutcome =
  | { status: 'ready' | 'reused'; binPath: string; fingerprint: string; durationMs: number }
  | { status: 'locked' | 'read_only' | 'low_disk' | 'invalid_layout' | 'compile_failed' | 'codesign_failed' | 'smoke_failed' | 'stale_fingerprint' | 'swap_failed'; detail?: string };

interface LockPayload { pid: number; startedAt: number }

function readState(cacheDir: string): BytecodeBuildState | null {
  try {
    const parsed = JSON.parse(readFileSync(join(cacheDir, BYTECODE_STATE_NAME), 'utf8')) as BytecodeBuildState;
    return parsed && typeof parsed.fingerprint === 'string' && (parsed.status === 'ready' || parsed.status === 'failed')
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
  try {
    const raw = JSON.parse(readFileSync(lockPath, 'utf8')) as Partial<LockPayload>;
    if (typeof raw.startedAt === 'number' && nowMs - raw.startedAt > LOCK_STALE_MS) return false;
    return typeof raw.pid === 'number' && isPidAlive(raw.pid);
  } catch { // silent-read-ok: missing or unreadable lockfile is treated as not actively held
    return false;
  }
}

function acquireBuildLock(lockPath: string): boolean {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(lockPath, 'wx', 0o644);
      try {
        writeFileSync(fd, JSON.stringify({ pid: process.pid, startedAt: Date.now() }));
      } finally {
        closeSync(fd);
      }
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'EEXIST') return false;
      if (isLockLive(lockPath)) return false;
      rmSync(lockPath, { force: true });
    }
  }
  return false;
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
    execFileSync('codesign', ['--verify', '--strict', binPath], { stdio: 'ignore', timeout: 10_000 });
    return true;
  } catch {
    try {
      execFileSync('codesign', ['--force', '--sign', '-', binPath], { stdio: 'ignore', timeout: 15_000 });
      execFileSync('codesign', ['--verify', '--strict', binPath], { stdio: 'ignore', timeout: 10_000 });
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

function atomicSwapSymlink(binLink: string, targetPath: string): boolean {
  const linkDir = dirname(binLink);
  const relTarget = relative(linkDir, targetPath);
  const tmpLink = join(linkDir, `.gbrain-link.tmp.${process.pid}.${randomBytes(4).toString('hex')}`);
  try {
    symlinkSync(relTarget, tmpLink);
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
  compileFn?: (outfile: string) => Promise<{ ok: true } | { ok: false; detail: string }>;
  freeBytesFn?: (dir: string) => bigint | null;
  smokeFn?: (binPath: string, expectedVersion: string) => boolean;
  codesignFn?: (binPath: string, platform: NodeJS.Platform) => boolean;
}

/**
 * Compile (or verify and reuse) the ESM bytecode binary for a POSIX `bun install -g`
 * package and atomically swing `binLink` to it. Never throws; every failure mode
 * leaves `binLink -> src/cli.ts` intact.
 */
export async function buildBunGlobalBytecode(opts: BuildBytecodeOptions): Promise<BytecodeBuildOutcome> {
  const started = Date.now();
  const platform = opts.platform ?? process.platform;
  const arch = opts.arch ?? process.arch;
  const bunVersion = opts.bunVersion ?? (typeof Bun !== 'undefined' ? Bun.version : 'unknown');
  const cliPath = join(opts.pkgRoot, 'src', 'cli.ts');
  const version = readPackageVersion(opts.pkgRoot);
  const fingerprint = computeBunGlobalPackageFingerprint(opts.pkgRoot, { bunVersion, platform, arch });
  if (!version || !fingerprint || !verifyLinkStillTargets(opts.binLink, cliPath)) {
    return { status: 'invalid_layout' };
  }

  const cacheDir = join(opts.pkgRoot, BYTECODE_DIR_NAME);
  try {
    mkdirSync(cacheDir, { recursive: true, mode: 0o755 });
  } catch (err) {
    return { status: 'read_only', detail: err instanceof Error ? err.message : String(err) };
  }

  const lockPath = join(cacheDir, BYTECODE_LOCK_NAME);
  if (!acquireBuildLock(lockPath)) return { status: 'locked' };

  const finalBin = join(cacheDir, BYTECODE_BIN_NAME);
  const tmpBin = join(cacheDir, `${BYTECODE_BIN_NAME}.tmp.${process.pid}.${randomBytes(4).toString('hex')}`);
  const smoke = opts.smokeFn ?? smokeCheckBinary;
  const codesign = opts.codesignFn ?? verifyDarwinCodesign;
  const recordFail = (reason: string) => writeStateAtomic(cacheDir, {
    status: 'failed', fingerprint, version, bunVersion, platform, arch, updatedAt: new Date().toISOString(), reason,
  });

  try {
    const prior = readState(cacheDir);
    if (prior?.status === 'ready' && prior.fingerprint === fingerprint && existsSync(finalBin)) {
      if (codesign(finalBin, platform) && smoke(finalBin, version)) {
        if (!verifyLinkStillTargets(opts.binLink, cliPath)) return { status: 'stale_fingerprint' };
        if (!atomicSwapSymlink(opts.binLink, finalBin)) return { status: 'swap_failed' };
        return { status: 'reused', binPath: finalBin, fingerprint, durationMs: Date.now() - started };
      }
    }

    const freeBytes = (opts.freeBytesFn ?? defaultFreeBytes)(cacheDir);
    if (freeBytes !== null && freeBytes < MIN_FREE_DISK_BYTES) {
      recordFail('low_disk');
      return { status: 'low_disk' };
    }

    const compile = opts.compileFn ?? ((outfile: string) => defaultCompileBunGlobal(opts.pkgRoot, outfile));
    const compiled = await compile(tmpBin);
    if (!compiled.ok) {
      recordFail('compile_failed');
      return { status: 'compile_failed', detail: compiled.detail };
    }
    chmodSync(tmpBin, 0o755);

    if (!codesign(tmpBin, platform)) {
      recordFail('codesign_failed');
      return { status: 'codesign_failed' };
    }
    if (!smoke(tmpBin, version)) {
      recordFail('smoke_failed');
      return { status: 'smoke_failed' };
    }

    const currentFp = computeBunGlobalPackageFingerprint(opts.pkgRoot, { bunVersion, platform, arch });
    if (currentFp !== fingerprint || !verifyLinkStillTargets(opts.binLink, cliPath)) {
      return { status: 'stale_fingerprint' };
    }

    renameSync(tmpBin, finalBin);
    if (!atomicSwapSymlink(opts.binLink, finalBin)) {
      recordFail('swap_failed');
      return { status: 'swap_failed' };
    }
    const durationMs = Date.now() - started;
    writeStateAtomic(cacheDir, {
      status: 'ready', fingerprint, version, bunVersion, platform, arch, updatedAt: new Date().toISOString(), durationMs,
    });
    return { status: 'ready', binPath: finalBin, fingerprint, durationMs };
  } finally {
    rmSync(tmpBin, { force: true });
    rmSync(lockPath, { force: true });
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

export interface ScheduleCheckOptions {
  platform?: NodeJS.Platform;
  arch?: string;
  bunVersion?: string;
  execPath?: string;
  argv1?: string;
  env?: NodeJS.ProcessEnv;
  whichGbrain?: string | null;
}

export type ScheduleDecision =
  | { ok: true; pkgRoot: string; binLink: string; cliPath: string; fingerprint: string }
  | { ok: false; reason: string };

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
  const fingerprint = computeBunGlobalPackageFingerprint(pkgRoot, {
    bunVersion: opts.bunVersion,
    platform,
    arch: opts.arch,
  });
  if (!fingerprint) return { ok: false, reason: 'fingerprint_unreadable' };

  const cacheDir = join(pkgRoot, BYTECODE_DIR_NAME);
  const state = readState(cacheDir);
  if (state && state.fingerprint === fingerprint && state.status === 'failed') {
    return { ok: false, reason: 'previously_failed' };
  }
  if (isLockLive(join(cacheDir, BYTECODE_LOCK_NAME))) {
    return { ok: false, reason: 'build_in_progress' };
  }
  return { ok: true, pkgRoot, binLink, cliPath: join(pkgRoot, 'src', 'cli.ts'), fingerprint };
}

/**
 * Best-effort, zero-latency trigger: spawns a detached background worker to compile
 * the current `bun install -g` package when eligible. Never throws or blocks.
 */
export function maybeScheduleBunGlobalBytecode(opts?: ScheduleCheckOptions): boolean {
  try {
    const decision = shouldScheduleBunGlobalBytecode(opts);
    if (!decision.ok) return false;
    const child = spawn(
      opts?.execPath ?? process.execPath,
      ['--no-env-file', '--config=/dev/null', decision.cliPath],
      {
        cwd: decision.pkgRoot,
        detached: true,
        stdio: 'ignore',
        env: {
          ...(opts?.env ?? process.env),
          GBRAIN_INTERNAL_BYTECODE_BUILD: '1',
          GBRAIN_SKIP_STARTUP_HOOKS: '1',
        },
      },
    );
    child.on('error', () => {});
    child.unref();
    return true;
  } catch {
    return false;
  }
}

export interface PassThroughOptions {
  env?: NodeJS.ProcessEnv;
  execPath?: string;
  cwd?: string;
  whichBun?: string | null;
  spawnFn?: (cmd: string, args: string[], env: NodeJS.ProcessEnv) => { status: number | null; signal: NodeJS.Signals | null };
}

function cwdDotenvAssignsKey(cwd: string, key: string): boolean {
  try {
    return parseCwdDotenv(cwd).some(([k]) => k === key);
  } catch { // silent-read-ok: unreadable cwd means no .env assignment can be confirmed
    return false;
  }
}

/**
 * Reversible kill switch: when `GBRAIN_NO_BYTECODE=1` is genuinely exported in the
 * caller's environment (never planted by a cwd `.env` file) and this process is a
 * bun-global compiled binary, execute `bun --config=/dev/null <pkgRoot>/src/cli.ts`
 * and return its exit code; otherwise return null to continue normally.
 */
export function maybePassThroughNoBytecode(
  argv: string[] = process.argv.slice(2),
  opts: PassThroughOptions = {},
): number | null {
  const env = opts.env ?? process.env;
  if (env.GBRAIN_NO_BYTECODE !== '1') return null;
  const execPath = opts.execPath ?? process.execPath ?? '';
  const pkgRoot = bunGlobalPackageRootFromExecPath(execPath);
  if (!pkgRoot) return null;
  const cwd = opts.cwd ?? process.cwd();
  if (cwdDotenvAssignsKey(cwd, 'GBRAIN_NO_BYTECODE')) return null;

  const cliPath = join(pkgRoot, 'src', 'cli.ts');
  if (!existsSync(cliPath)) return null;
  const bunBin = resolveHostBunExecutable(execPath, { env, whichBun: opts.whichBun });
  if (!bunBin) {
    process.stderr.write('[gbrain] GBRAIN_NO_BYTECODE=1 requested source mode, but `bun` was not found; continuing with compiled binary.\n');
    return null;
  }
  const run = opts.spawnFn ?? ((cmd: string, args: string[], childEnv: NodeJS.ProcessEnv) =>
    spawnSync(cmd, args, { stdio: ['inherit', 'inherit', 'inherit'], env: childEnv }));
  const res = run(bunBin, ['--config=/dev/null', cliPath, ...argv], env);
  if (typeof res.status === 'number') return res.status;
  return 1;
}

/**
 * Internal detached worker entrypoint (invoked via `GBRAIN_INTERNAL_BYTECODE_BUILD=1`).
 * Derives `pkgRoot` and `binLink` strictly from its own module path — never from
 * environment variables — so an untrusted environment cannot steer compilation.
 */
export async function runBunGlobalBytecodeBuildFromEnv(): Promise<number> {
  if (cwdDotenvAssignsKey(process.cwd(), 'GBRAIN_INTERNAL_BYTECODE_BUILD')) return 0;
  if (process.env.GBRAIN_NO_BYTECODE === '1' || process.platform === 'win32') return 0;
  let selfCli: string;
  try {
    selfCli = fileURLToPath(new URL('../cli.ts', import.meta.url));
  } catch { // silent-read-ok: compiled binary URL is not a filesystem path and never runs the source-mode builder
    return 0;
  }
  const pkgRoot = bunGlobalPackageRootFromCliEntry(selfCli);
  if (!pkgRoot) return 0;
  const binLink = findBunGlobalBinLink(pkgRoot);
  if (!binLink) return 0;
  await buildBunGlobalBytecode({ pkgRoot, binLink });
  return 0;
}
