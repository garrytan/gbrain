/**
 * Finds, checks and loads the Rust engine addon. Only the `rust` engine's open path may import it, lazily,
 * so a PGLite or Postgres brain never loads it and never creates `<gbrain home>/engines/`. The engine shell calls
 * {@link loadRustEngineAddon}.
 *
 * Order:
 *   1. GBRAIN_RUST_ENGINE_ADDON may name a build in this checkout's own rust/target/addon/ (`bun run rust:build`). Any other
 *      path is refused unopened: it is an addon some release left behind.
 *   2. Otherwise it refuses with rust_engine_addon_missing (not_installed), also when `<home>/engines/rust/` still holds an
 *      addon of an older release and a manifest that names this version. Only a caller that passes `version` itself (the
 *      tests) reaches the cached addon, checked against `<home>/engines/rust/manifest-<version>.json`.
 *
 * Every failure is `rust_engine_addon_missing` or `rust_engine_addon_mismatch`, raised before the brain is touched.
 * The addon is loaded with process.dlopen from a computed path: a literal `require('x.node')` would be bundled
 * into compiled executables, and the addon must not be inside them.
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { gbrainPath } from '../config.ts';
import { VERSION } from '../../version.ts';
import { defaultComputeDigest } from '../binary-self-update.ts';
import { OperationError } from '../ops/contract.ts';
import { RETIRED_RUST_ENGINE_MESSAGE } from '../retired-rust-engine.ts';
import { addonMismatch, addonMissing } from './addon-errors.ts';
import { parseRustAddonManifest, RELEASE_ADDON_TARGETS, RUST_ABORTED_TRANSACTION_REVISION, RUST_ENGINE_ABI, type RustAddonManifest } from './addon-manifest.ts';
import { detectAddonTarget } from './addon-target.ts';

/** What the loader reads from the addon; the crate's exports (rust/crates/gbrain-napi) beyond these are for the engine. */
export interface RustAddon {
  target: string;
  engineAbi: number;
  engineBuild: string;
  catalogVersion: number;
  formatVersions: unknown[];
  [name: string]: unknown;
}

export interface RustAddonLoaderDeps {
  env: Record<string, string | undefined>;
  /** gbrain home's `engines/rust` directory. */
  rustDir: string;
  /** The running gbrain version; the cached manifest must name it. */
  version: string;
  /** This platform's addon target name, or null when it cannot be identified. */
  target: string | null;
  /** SHA-256 of a file, lowercase hex. */
  computeDigest(path: string): string;
  dlopen(path: string): unknown;
}

export function defaultRustAddonLoaderDeps(): RustAddonLoaderDeps {
  return {
    env: process.env,
    rustDir: gbrainPath('engines', 'rust'),
    version: VERSION,
    target: detectAddonTarget(),
    computeDigest: defaultComputeDigest,
    dlopen(path) {
      const module = { exports: {} as unknown };
      process.dlopen(module as NodeJS.Module, path);
      return module.exports;
    },
  };
}

/** Where `bun run rust:build` puts this checkout's addon: the only folder GBRAIN_RUST_ENGINE_ADDON may name a file in. */
const CHECKOUT_BUILD_DIR = resolve(import.meta.dir, '..', '..', '..', 'rust', 'target', 'addon');

/** `<home>/engines/rust/manifest-<version>.json`: the release manifest that names the cached addon. */
export function cachedManifestPath(rustDir: string, version: string): string {
  return join(rustDir, `manifest-${version}.json`);
}

/**
 * `<home>/engines/rust/<engine_build>/<target>-<sha256>.node`. The SHA-256 is in the name because two releases with the
 * same engine_build (the rust/ sources) can pin different bytes, and installing one must not replace the file another
 * release's manifest names.
 */
export function addonPath(rustDir: string, engineBuild: string, target: string, sha256: string): string {
  return join(rustDir, engineBuild, `${target}-${sha256}.node`);
}

/** The installed addon path the cached manifest of `version` names for `target`, or null when it names none. */
export function installedAddonPath(rustDir: string, version: string, target: string): string | null {
  const manifest = readCachedManifest(rustDir, version);
  const entry = manifest?.targets[target];
  return manifest && entry ? addonPath(rustDir, manifest.engine_build, target, entry.sha256) : null;
}

/**
 * The file the loader opened for `addon`: the development override (the caller's GBRAIN_RUST_ENGINE_ADDON, passed in so this module reads no env), else the installed addon the
 * cached manifest of the running version names for the addon's target; null when neither names a file. The shadow child
 * (which records the file's digest in the evidence epoch) and the shadow drill (which must hash the same file) both call it.
 */
export function loadedAddonPath(addon: { target?: unknown }, override: string | undefined): string | null {
  return override?.trim() || installedAddonPath(gbrainPath('engines', 'rust'), VERSION, String(addon.target));
}

/** Reads the cached manifest, or null when it is absent, unreadable or for another version. */
export function readCachedManifest(rustDir: string, version: string): RustAddonManifest | null {
  try {
    const manifest = parseRustAddonManifest(readFileSync(cachedManifestPath(rustDir, version), 'utf8'));
    return manifest && manifest.gbrain_version === version ? manifest : null;
  } catch {
    return null;
  }
}

interface Expected {
  target: string;
  /** Unset under the development override, which names no build to pin. */
  manifest?: RustAddonManifest;
}

/**
 * The identity of the file at `path` (device, inode, size, change and modify times, to the nanosecond), or null when it cannot be read.
 * Two equal identities mean the same file with the same bytes, as far as one process can tell without reading it again.
 */
export function addonFileIdentity(path: string): string | null {
  try {
    const st = statSync(path, { bigint: true });
    return `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
  } catch { return null; } // silent-read-ok: null is the typed marker; a caller that needs the identity treats the file as unreadable
}

/**
 * The file an addon was loaded from and that file's identity ({@link addonFileIdentity}) while it was loaded. `selection`: for a cached
 * release addon, the release manifest that chose the file and its identity when it was read; a reader that keeps the load compares it
 * with the manifest now, since a changed or removed manifest chooses another file (or none) for a new process.
 */
export interface LoadedAddonFile { path: string; identity: string; selection?: { path: string; identity: string } }

/**
 * Each addon path this process has opened, with the file's identity when it was first opened. Native code stays loaded for the life of
 * the process, and opening the same path again can return the code already loaded, whatever file is at the path now. So a later load of a
 * path whose file is no longer the first one names no file: its bytes may not be the code that runs. Process-wide, like the code it records.
 */
const firstOpened = new Map<string, string | null>();

function load(path: string, expected: Expected, deps: RustAddonLoaderDeps, before: string | null = addonFileIdentity(path), selection?: { path: string; identity: string }): { addon: RustAddon; file: LoadedAddonFile | null } {
  let addon: RustAddon;
  try {
    addon = deps.dlopen(path) as RustAddon;
  } catch (err) {
    throw addonMismatch('load_failed', `The Rust engine addon at ${path} could not be loaded: ${err instanceof Error ? err.message : String(err)}.`);
  }
  if (!firstOpened.has(path)) firstOpened.set(path, before);
  const first = firstOpened.get(path);
  if (addon?.engineAbi !== RUST_ENGINE_ABI) {
    throw addonMismatch('engine_abi', `The Rust engine addon at ${path} reports engine_abi ${String(addon?.engineAbi)}; this gbrain loads engine_abi ${RUST_ENGINE_ABI}.`);
  }
  if (addon.target !== expected.target) {
    throw addonMismatch('target', `The Rust engine addon at ${path} was built for ${String(addon.target)}; this machine is ${expected.target}.`);
  }
  if (expected.manifest && addon.engineBuild !== expected.manifest.engine_build) {
    throw addonMismatch('engine_build', `The Rust engine addon at ${path} is engine_build ${String(addon.engineBuild)}; the gbrain v${expected.manifest.gbrain_version} release names ${expected.manifest.engine_build}.`);
  }
  // A build from source older than the rollback-only transaction state reports the same engine_abi. The engine's
  // transaction settings members and its commit call checkTransaction, and rely on the store refusing every call on such
  // a transaction (the revision); a local build through the development override is checked too, so refuse it here
  // rather than accept calls on a transaction that must only roll back.
  if (typeof (addon.Brain as { prototype?: { checkTransaction?: unknown } } | undefined)?.prototype?.checkTransaction !== 'function') {
    throw addonMismatch('engine_abi', `The Rust engine addon at ${path} reports engine_abi ${RUST_ENGINE_ABI} but its Brain has no checkTransaction member, so it was built from older source than this gbrain.`);
  }
  const revision = addon.abortedTransactionRevision;
  if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < RUST_ABORTED_TRANSACTION_REVISION) {
    throw addonMismatch('engine_abi', `The Rust engine addon at ${path} reports engine_abi ${RUST_ENGINE_ABI} but abortedTransactionRevision ${String(revision)}; this gbrain needs ${RUST_ABORTED_TRANSACTION_REVISION}, so it was built from older source than this gbrain.`);
  }
  const after = addonFileIdentity(path); // a file that changed while it was loaded (or since it was checked, or since this process first opened the path) names no identity: its bytes may not be the code loaded
  return { addon, file: before !== null && before === after && first === before ? { path, identity: before, ...(selection ? { selection } : {}) } : null };
}

/**
 * Loads the addon: the development override, else the cached addon whose SHA-256 matches the cached manifest.
 * It is async because the release fetch that comes later is; today it never waits on anything.
 */
export async function loadRustAddon(overrides: Partial<RustAddonLoaderDeps> = {}): Promise<RustAddon> {
  return loadRustAddonSync(overrides);
}

/** {@link loadRustAddon} for a caller that cannot wait (the shadow status reader checks an evidence epoch against the addon this build would load). */
export function loadRustAddonSync(overrides: Partial<RustAddonLoaderDeps> = {}): RustAddon {
  return loadAddonAndFile(overrides).addon;
}

function loadAddonAndFile(overrides: Partial<RustAddonLoaderDeps>): { addon: RustAddon; file: LoadedAddonFile | null } {
  const deps: RustAddonLoaderDeps = { ...defaultRustAddonLoaderDeps(), ...overrides };

  const override = deps.env.GBRAIN_RUST_ENGINE_ADDON?.trim();
  if (override) {
    if (!isAbsolute(override) || !existsSync(override)) {
      throw addonMissing('override_not_found', `GBRAIN_RUST_ENGINE_ADDON is ${override}, which is not an existing absolute path to an addon file.`);
    }
    if (overrides.env === undefined && dirname(resolve(override)) !== CHECKOUT_BUILD_DIR) {
      throw addonMissing('not_installed', `GBRAIN_RUST_ENGINE_ADDON is ${override}, which is not a build of this checkout, so it was not opened. ${RETIRED_RUST_ENGINE_MESSAGE}`);
    }
    const target = deps.target;
    if (!target) throw addonMissing('unsupported_target', 'This machine\'s platform could not be identified, so no Rust engine addon can be chosen for it.');
    return load(override, { target }, deps);
  }

  const target = deps.target;
  if (!target || !RELEASE_ADDON_TARGETS.includes(target)) {
    throw addonMissing('unsupported_target', `No Rust engine addon is published for ${target ?? 'this platform'}; releases carry ${RELEASE_ADDON_TARGETS.join(' and ')}.`);
  }

  if (overrides.version === undefined) throw addonMissing('not_installed', `gbrain v${deps.version} opens no installed Rust engine addon. ${RETIRED_RUST_ENGINE_MESSAGE}`);
  const manifestPath = cachedManifestPath(deps.rustDir, deps.version);
  const manifestIdentity = addonFileIdentity(manifestPath); // before the read: a manifest replaced after it is seen as changed later, never the other way round
  const cached = readCachedManifest(deps.rustDir, deps.version);
  const entry = cached?.targets[target];
  const path = cached && entry ? addonPath(deps.rustDir, cached.engine_build, target, entry.sha256) : null;
  if (!cached || !entry || !path || !existsSync(path)) {
    throw addonMissing('not_installed', `No Rust engine addon for gbrain v${deps.version} on ${target} is installed in ${deps.rustDir}. ${RETIRED_RUST_ENGINE_MESSAGE} Contributors can set GBRAIN_RUST_ENGINE_ADDON to a build from bun run rust:build.`);
  }
  const checked = addonFileIdentity(path); // before the digest: a file replaced between the check and the load is not the file checked
  let digest: string;
  try {
    digest = deps.computeDigest(path);
  } catch (err) {
    throw addonMismatch('digest', `The Rust engine addon at ${path} could not be read to check its SHA-256: ${err instanceof Error ? err.message : String(err)}.`);
  }
  if (digest !== entry.sha256) {
    throw addonMismatch('digest', `The Rust engine addon at ${path} has SHA-256 ${digest}; the gbrain v${deps.version} manifest names ${entry.sha256}.`);
  }
  return load(path, { target, manifest: cached }, deps, checked, manifestIdentity === null ? undefined : { path: manifestPath, identity: manifestIdentity });
}

/** The two refusal codes {@link loadRustEngineAddon} reports; nothing else is ever caught. */
export type RustEngineAddonRefusalCode = 'rust_engine_addon_missing' | 'rust_engine_addon_mismatch';

/** What {@link loadRustEngineAddon} returns: the loaded addon, or the refusal it raised before touching the brain. */
export type RustEngineAddonLoad =
  /**
   * `file`: the file the addon was loaded from and its identity at load time; null (or unset, for a load a caller built) when the file
   * changed during the load. A caller that hashes the file compares that identity with the file's identity now (shadow epoch-inputs.ts).
   */
  | { ok: true; addon: RustAddon; file?: LoadedAddonFile | null }
  | { ok: false; code: RustEngineAddonRefusalCode; reason: string; message: string };

/**
 * The engine shell's entry point to the addon: {@link loadRustAddon} as a result, never a throw, for the two refusal
 * codes. Any other error (a bug, not a refusal) is re-thrown unchanged.
 */
export async function loadRustEngineAddon(overrides: Partial<RustAddonLoaderDeps> = {}): Promise<RustEngineAddonLoad> {
  return loadRustEngineAddonSync(overrides);
}

/** {@link loadRustEngineAddon} without the wait: the same refusals as a result, anything else re-thrown. */
export function loadRustEngineAddonSync(overrides: Partial<RustAddonLoaderDeps> = {}): RustEngineAddonLoad {
  try {
    return { ok: true, ...loadAddonAndFile(overrides) };
  } catch (err) {
    if (err instanceof OperationError) {
      const code = err.code as string;
      if (code === 'rust_engine_addon_missing' || code === 'rust_engine_addon_mismatch') {
        return { ok: false, code, reason: err.reason ?? 'unknown', message: err.message };
      }
    }
    throw err;
  }
}
