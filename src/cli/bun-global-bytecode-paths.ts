/**
 * Path, layout, and fingerprint helpers for `bun install -g` compiled ESM
 * bytecode binaries (BAKE-280200 Step 1, GST-6946, #10257).
 *
 * Kept dependency-light (node built-ins only) so `src/cli.ts` and low-level
 * core modules can import it with zero startup overhead and no import cycles.
 */
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, readlinkSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const BYTECODE_DIR_NAME = '.gbrain-bytecode';
export const BYTECODE_BIN_NAME = 'gbrain';
export const BYTECODE_STATE_NAME = 'state.json';
export const BYTECODE_LOCK_NAME = 'build.lock';

const VIRTUAL_ENTRY_RE = /^(\/\$bunfs\/|[A-Za-z]:[\\/]~BUN[\\/])/;
const VIRTUAL_URL_RE = /^file:\/\/\/(?:\$bunfs\/|[A-Za-z]:\/~BUN\/)|[\\/](\$bunfs|~BUN)[\\/]/i;
const BUN_RUNTIME_RE = /[/\\]bun(\.exe)?$/i;
const BUN_GLOBAL_PKG_SUFFIX = '/install/global/node_modules/gbrain';
const FINGERPRINT_FORMAT_TAG = 'v1-esm-bytecode';

export function isBunVirtualEntry(entry: string | undefined): boolean {
  return Boolean(entry && VIRTUAL_ENTRY_RE.test(entry));
}

export function isBunVirtualUrl(metaUrl: string | undefined): boolean {
  return Boolean(metaUrl && VIRTUAL_URL_RE.test(metaUrl));
}

/**
 * Resolve `src/cli.ts` relative to a module's `import.meta.url`, returning
 * `undefined` for compiled Bun binaries BEFORE traversing `../` segments.
 * In a compiled binary `import.meta.url` is `file:///$bunfs/root/gbrain`, so
 * `new URL('../../cli.ts', import.meta.url)` would otherwise escape `$bunfs`
 * to `/cli.ts` and bypass naive `.includes('$bunfs')` checks.
 */
export function resolveSourceCliFromModule(metaUrl: string, relativeCli = '../../cli.ts'): string | undefined {
  if (isBunVirtualUrl(metaUrl)) return undefined;
  try {
    const resolved = fileURLToPath(new URL(relativeCli, metaUrl));
    return isBunVirtualEntry(resolved) || resolved.includes('$bunfs') ? undefined : resolved;
  } catch { // silent-read-ok: non-file module URL cannot point at a source cli.ts
    return undefined;
  }
}

export function isBunRuntimeExec(execPath: string | undefined): boolean {
  return Boolean(execPath && BUN_RUNTIME_RE.test(execPath));
}

function safeRealpath(path: string): string | null {
  try {
    return realpathSync(path);
  } catch { // silent-read-ok: missing or broken path simply does not match any real install root
    return null;
  }
}

function isVerifiedBunGlobalPackageRoot(pkgRoot: string): boolean {
  const norm = pkgRoot.replace(/\\/g, '/').replace(/\/+$/, '');
  if (!norm.endsWith(BUN_GLOBAL_PKG_SUFFIX)) return false;
  if (existsSync(join(pkgRoot, '.git'))) return false;
  if (!existsSync(join(pkgRoot, 'src', 'cli.ts'))) return false;
  try {
    const pkg = JSON.parse(readFileSync(join(pkgRoot, 'package.json'), 'utf8')) as { name?: unknown };
    return pkg.name === 'gbrain';
  } catch { // silent-read-ok: unreadable or malformed package.json fails closed as not a verified gbrain package
    return false;
  }
}

/**
 * If `execPath` is a bun-global compiled binary (`<pkgRoot>/.gbrain-bytecode/gbrain`),
 * return its verified `<pkgRoot>` (`.../install/global/node_modules/gbrain`); otherwise null.
 */
export function bunGlobalPackageRootFromExecPath(execPath: string = process.execPath ?? ''): string | null {
  if (!execPath) return null;
  const resolved = safeRealpath(execPath) ?? resolve(execPath);
  if (basename(resolved) !== BYTECODE_BIN_NAME) return null;
  const cacheDir = dirname(resolved);
  if (basename(cacheDir) !== BYTECODE_DIR_NAME) return null;
  const pkgRoot = dirname(cacheDir);
  return isVerifiedBunGlobalPackageRoot(pkgRoot) ? pkgRoot : null;
}

export function isBunGlobalBytecodeBinary(execPath: string = process.execPath ?? ''): boolean {
  return bunGlobalPackageRootFromExecPath(execPath) !== null;
}

/**
 * If `entry` is the `src/cli.ts` of a `bun install -g` package (under
 * `install/global/node_modules/gbrain` with no `.git` directory), return its
 * verified `<pkgRoot>`; otherwise null. Excludes `bunx`, project-local
 * `node_modules/gbrain`, and npm/pnpm/yarn installs.
 */
export function bunGlobalPackageRootFromCliEntry(entry: string | undefined = process.argv[1]): string | null {
  if (!entry || isBunVirtualEntry(entry)) return null;
  const resolved = safeRealpath(entry);
  if (!resolved) return null;
  if (basename(resolved) !== 'cli.ts') return null;
  const srcDir = dirname(resolved);
  if (basename(srcDir) !== 'src') return null;
  const pkgRoot = dirname(srcDir);
  return isVerifiedBunGlobalPackageRoot(pkgRoot) ? pkgRoot : null;
}

/** Derive `<BUN_INSTALL>` from `<BUN_INSTALL>/install/global/node_modules/gbrain`, or null. */
export function bunInstallRootFromPackage(pkgRoot: string): string | null {
  const norm = pkgRoot.replace(/\\/g, '/').replace(/\/+$/, '');
  if (!norm.endsWith(BUN_GLOBAL_PKG_SUFFIX)) return null;
  const prefix = norm.slice(0, -BUN_GLOBAL_PKG_SUFFIX.length);
  return prefix || null;
}

export interface FindBinLinkOpts {
  /** Symlink target path that the link must resolve to (defaults to `<pkgRoot>/src/cli.ts`). */
  targetPath?: string;
  env?: NodeJS.ProcessEnv;
  whichGbrain?: string | null;
}

function candidateBinLinksForPackage(pkgRoot: string, opts: { env?: NodeJS.ProcessEnv; whichGbrain?: string | null } = {}): string[] {
  const env = opts.env ?? process.env;
  const candidates: string[] = [];
  const derivedInstall = bunInstallRootFromPackage(pkgRoot);
  if (derivedInstall) candidates.push(join(derivedInstall, 'bin', 'gbrain'));
  if (env.BUN_INSTALL_BIN) candidates.push(join(env.BUN_INSTALL_BIN, 'gbrain'));
  if (env.BUN_INSTALL) candidates.push(join(env.BUN_INSTALL, 'bin', 'gbrain'));
  candidates.push(join(homedir(), '.bun', 'bin', 'gbrain'));
  const onPath = opts.whichGbrain !== undefined
    ? opts.whichGbrain
    : (typeof Bun !== 'undefined' ? Bun.which('gbrain', { PATH: env.PATH ?? '' }) : null);
  if (onPath && !onPath.replace(/\\/g, '/').includes('/node_modules/.bin/')) {
    candidates.push(onPath);
  }
  return [...new Set(candidates.filter(Boolean))];
}

/**
 * Find the global `bin/gbrain` symlink that resolves to `targetPath` (default `<pkgRoot>/src/cli.ts`).
 * Fail-closed: only returns a path that is a symbolic link whose realpath equals `targetPath`.
 */
export function findBunGlobalBinLink(pkgRoot: string, opts: FindBinLinkOpts = {}): string | null {
  const targetReal = safeRealpath(opts.targetPath ?? join(pkgRoot, 'src', 'cli.ts'));
  if (!targetReal) return null;
  for (const cand of candidateBinLinksForPackage(pkgRoot, opts)) {
    try {
      if (!lstatSync(cand).isSymbolicLink()) continue;
      if (realpathSync(cand) === targetReal) return cand;
    } catch { // silent-read-ok: missing candidate link is skipped while probing known Bun bin locations
      continue;
    }
  }
  return null;
}

/**
 * Locate a global `bin/gbrain` symlink whose raw target points into
 * `<pkgRoot>/.gbrain-bytecode/gbrain`, even if that target was just deleted
 * by `bun update` and the symlink is currently dangling.
 */
export function findDanglingBytecodeBinLink(
  pkgRoot: string,
  opts: { env?: NodeJS.ProcessEnv; whichGbrain?: string | null } = {},
): string | null {
  const expectedNorm = join(safeRealpath(pkgRoot) ?? resolve(pkgRoot), BYTECODE_DIR_NAME, BYTECODE_BIN_NAME).replace(/\\/g, '/');
  for (const cand of candidateBinLinksForPackage(pkgRoot, opts)) {
    try {
      if (!lstatSync(cand).isSymbolicLink()) continue;
      const rawTarget = readlinkSync(cand);
      const linkDirReal = safeRealpath(dirname(cand)) ?? dirname(cand);
      const resolvedTarget = resolve(linkDirReal, rawTarget).replace(/\\/g, '/');
      if (resolvedTarget === expectedNorm || rawTarget.replace(/\\/g, '/').endsWith(`/${BYTECODE_DIR_NAME}/${BYTECODE_BIN_NAME}`)) {
        return cand;
      }
    } catch { // silent-read-ok: missing or unreadable candidate symlink is skipped
      continue;
    }
  }
  return null;
}

/**
 * Stable user-facing executable path for launchers, hook configs, and permissions:
 * for a bun-global compiled binary (`.../.gbrain-bytecode/gbrain`), returns its
 * global `bin/gbrain` symlink (which survives upgrades and reverts to `src/cli.ts`),
 * falling back to `execPath` when no matching symlink exists.
 */
export function stableGbrainExecPath(
  execPath: string = process.execPath ?? '',
  opts: { env?: NodeJS.ProcessEnv; whichGbrain?: string | null } = {},
): string {
  const pkgRoot = bunGlobalPackageRootFromExecPath(execPath);
  if (!pkgRoot) return execPath;
  return findBunGlobalBinLink(pkgRoot, { targetPath: execPath, ...opts }) ?? execPath;
}

/**
 * Locate the host `bun` executable for post-swap smoke checks, hook launchers,
 * and `GBRAIN_NO_BYTECODE=1` pass-through when the current process is a compiled binary.
 */
export function resolveHostBunExecutable(
  execPath: string = process.execPath ?? '',
  opts: { env?: NodeJS.ProcessEnv; whichBun?: string | null } = {},
): string | null {
  if (isBunRuntimeExec(execPath)) return execPath;
  const env = opts.env ?? process.env;
  const onPath = opts.whichBun !== undefined
    ? opts.whichBun
    : (typeof Bun !== 'undefined' ? Bun.which('bun', { PATH: env.PATH ?? '' }) : null);
  if (onPath) return onPath;

  const pkgRoot = bunGlobalPackageRootFromExecPath(execPath);
  const derivedInstall = pkgRoot ? bunInstallRootFromPackage(pkgRoot) : null;
  const binName = process.platform === 'win32' ? 'bun.exe' : 'bun';
  const fallbacks = [
    derivedInstall ? join(derivedInstall, 'bin', binName) : null,
    env.BUN_INSTALL_BIN ? join(env.BUN_INSTALL_BIN, binName) : null,
    env.BUN_INSTALL ? join(env.BUN_INSTALL, 'bin', binName) : null,
    join(homedir(), '.bun', 'bin', binName),
  ];
  for (const cand of fallbacks) {
    if (cand && existsSync(cand)) return cand;
  }
  return null;
}

/**
 * Directory holding the host `bun` runtime for service/cron/hook PATH prefixes.
 * For a bun-global compiled binary, resolves the host `bun` directory rather than
 * `.gbrain-bytecode/` so wrappers survive upgrades that reset `bin/gbrain` to `src/cli.ts`.
 */
export function bunRuntimeBinDir(
  execPath: string = process.execPath ?? '',
  opts: { env?: NodeJS.ProcessEnv; whichBun?: string | null } = {},
): string {
  if (isBunGlobalBytecodeBinary(execPath)) {
    const bun = resolveHostBunExecutable(execPath, opts);
    if (bun) return dirname(bun);
  }
  return execPath ? dirname(execPath) : '';
}

/**
 * For a bun-global compiled binary only, returns the directory containing the
 * host `bun` executable so generated wrapper scripts can prepend it to PATH
 * (surviving a future upgrade that resets `bin/gbrain` back to `src/cli.ts`).
 */
export function bunGlobalHostBunDir(
  execPath: string = process.execPath ?? '',
  opts: { env?: NodeJS.ProcessEnv; whichBun?: string | null } = {},
): string | undefined {
  if (!isBunGlobalBytecodeBinary(execPath)) return undefined;
  const bun = resolveHostBunExecutable(execPath, opts);
  return bun ? dirname(bun) : undefined;
}

export interface FingerprintRuntime {
  bunVersion?: string;
  platform?: NodeJS.Platform;
  arch?: string;
}

/**
 * Deterministic SHA-256 fingerprint of an installed gbrain package + Bun runtime +
 * target platform/arch. Any upgrade to gbrain or Bun invalidates prior builds.
 */
export function computeBunGlobalPackageFingerprint(pkgRoot: string, runtime: FingerprintRuntime = {}): string | null {
  try {
    const pkgBytes = readFileSync(join(pkgRoot, 'package.json'));
    const versionBytes = readFileSync(join(pkgRoot, 'src', 'version.ts'));
    const cliBytes = readFileSync(join(pkgRoot, 'src', 'cli.ts'));
    const bunVer = runtime.bunVersion ?? (typeof Bun !== 'undefined' ? Bun.version : 'unknown');
    const plat = runtime.platform ?? process.platform;
    const arch = runtime.arch ?? process.arch;
    const h = createHash('sha256');
    h.update(FINGERPRINT_FORMAT_TAG).update('\0');
    h.update(bunVer).update('\0').update(plat).update('\0').update(arch).update('\0');
    h.update(pkgBytes).update('\0').update(versionBytes).update('\0').update(cliBytes);
    return h.digest('hex');
  } catch { // silent-read-ok: missing package files prevent fingerprinting and cleanly skip bytecode acceleration
    return null;
  }
}
