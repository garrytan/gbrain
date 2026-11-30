/**
 * The inputs of the evidence epoch (evidence-epoch.ts) that THIS build would record, in one place for the shadow child (which opens the
 * epoch with them) and for every process that only reads it (the status, the readiness check, the serving process).
 *
 * A manifest written by an older build names an older candidate. Until a child of the new build opens a new epoch, the manifest is still
 * on disk, and counting its evidence as current would credit the old build's samples to the new one. So a reader compares every input of
 * the manifest with the inputs computed here, and a manifest that differs in any of them (or whose inputs cannot be computed here at all)
 * is no evidence (evidence-epoch.ts `readEpochState`).
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { policyHash, READINESS_POLICY } from '../core/engine-swap/policy.ts';
import { gbrainPath } from '../core/config.ts';
import { addonFileIdentity, loadRustEngineAddonSync, type LoadedAddonFile, type RustAddon, type RustAddonLoaderDeps } from '../core/rust-engine/addon-loader.ts';
import { RUST_ENGINE_ABI } from '../core/rust-engine/addon-manifest.ts';
import { servedCapabilities } from '../core/rust-engine/store-capabilities.ts';
import type { RustEngineAddonLoad } from '../core/rust-engine/addon-loader.ts';
import { adapterIdentity, capabilitySetHash, type EpochInputs } from './evidence-epoch.ts';
import { SHADOW_COMPARATOR_VERSION } from './exactness.ts';
import { managedCompareRules, readManagedModeFile } from './managed-members.ts';
import { readSeedRecord } from './seed.ts';

/** The parts of the inputs a caller may replace (tests, and the child's own seams). */
export interface EpochInputDeps {
  /** SHA-256 of the loaded addon file, or null when it cannot be read; default hashes the file the load came from ({@link addonFileSha256}). */
  addonSha256?: (addon: RustAddon) => string | null;
  /** The capability names the Rust engine reports; default `servedCapabilities()`. */
  capabilities?: () => Iterable<string>;
  /** The approved readiness policy's hash; default `policyHash(READINESS_POLICY)`. */
  readinessPolicyHash?: () => string;
  /** The TS adapter version; default `SHADOW_ADAPTER_VERSION`. */
  adapterVersion?: number;
}

/**
 * SHA-256 of the addon file a load came from (`load.file`: the development override, else the cached build: addon-loader.ts), or null
 * when the bytes on disk may not be the code the process loaded: the load names no file (it was not the loader's, or the file changed
 * while it was loaded), or the file was replaced or removed since (its identity differs from the one at load time, before or after the read).
 */
export function addonFileSha256(file: LoadedAddonFile | null | undefined): string | null {
  if (!file) return null;
  try {
    if (addonFileIdentity(file.path) !== file.identity) return null;
    const sha = createHash('sha256').update(readFileSync(file.path)).digest('hex');
    return addonFileIdentity(file.path) === file.identity ? sha : null;
  } catch { return null; } // silent-read-ok: null is the typed marker; the epoch records `unreadable`, never a digest
}

/**
 * The epoch inputs of a build that loaded `load` for the seed `seedId`. The shadow child opens its epoch with exactly this, and a reader
 * compares the manifest with exactly this, so the two cannot drift apart. With no addon loaded the addon inputs are null: the evidence of
 * an unavailable addon is its own epoch.
 */
export function buildEpochInputs(seedId: string, load: RustEngineAddonLoad, deps: EpochInputDeps = {}): EpochInputs {
  return {
    seed_id: seedId,
    rust_addon_sha256: load.ok ? ((deps.addonSha256 ? deps.addonSha256(load.addon) : addonFileSha256(load.file)) ?? 'unreadable') : null,
    comparator_version: SHADOW_COMPARATOR_VERSION,
    adapter_version: adapterIdentity(RUST_ENGINE_ABI, load.ok ? String(load.addon.catalogVersion) : 'none', deps.adapterVersion),
    capability_set_hash: load.ok ? capabilitySetHash((deps.capabilities ?? servedCapabilities)()) : null,
    readiness_policy_hash: (deps.readinessPolicyHash ?? (() => policyHash(READINESS_POLICY)))(),
  };
}

export interface RunningInputsDeps extends EpochInputDeps {
  /** How the addon is loaded; default the offline loader, without the wait. With deps given, nothing is cached. */
  loadAddon?: () => RustEngineAddonLoad;
  /** Loader deps for the load this process keeps (tests); the cache key does not include them, so a test calls resetRunningInputsCache first. */
  loaderOverrides?: Partial<RustAddonLoaderDeps>;
}

/** How long a refusal to load (no addon installed, a mismatch) is remembered: a status call must not retry a failing load every time. */
const REFUSAL_REMEMBERED_MS = 5_000;
interface Loaded { key: string; load: RustEngineAddonLoad; sha: string | null; at: number }
let loaded: Loaded | null = null;

/**
 * The addon this process would load and the digest of its file, loaded once per process (keyed by what picks the file: the override and the
 * gbrain home). The digest is kept only while the file is the one loaded: once it is replaced or removed, the digest is null for the rest of
 * the process, because the code it runs is no longer the file a new process would load. A release manifest that changed or was removed
 * since the load is loaded again, so the inputs are those of the file (or the refusal) a new process would get.
 */
function loadedOnce(overrides: Partial<RustAddonLoaderDeps> = {}): Loaded {
  const key = `${process.env.GBRAIN_RUST_ENGINE_ADDON ?? ''}\0${gbrainPath('engines', 'rust')}`;
  const now = Date.now();
  const selection = loaded?.load.ok ? loaded.load.file?.selection : undefined; // a release manifest changed or removed since the load chooses another file (or none): load again
  if (loaded && loaded.key === key && (loaded.load.ok || now - loaded.at < REFUSAL_REMEMBERED_MS) && (!selection || addonFileIdentity(selection.path) === selection.identity)) {
    if (loaded.load.ok && loaded.sha !== null && addonFileIdentity(loaded.load.file?.path ?? '') !== loaded.load.file?.identity) loaded = { ...loaded, sha: null };
    return loaded;
  }
  let load: RustEngineAddonLoad;
  try { load = loadRustEngineAddonSync(overrides); } catch (error) { // silent-read-ok: not silent; a loader that throws leaves the epoch inputs uncomputable, and an uncomputable input is no evidence
    load = { ok: false, code: 'rust_engine_addon_missing', reason: `loader_error:${(error as { code?: unknown })?.code ?? 'unknown'}`, message: 'loader threw' };
  }
  loaded = { key, load, sha: load.ok ? addonFileSha256(load.file) : null, at: now };
  return loaded;
}

/** Forgets the loaded addon (tests). */
export function resetRunningInputsCache(): void { loaded = null; }

/**
 * The inputs of the running build for the shadow directory `dir`, or null when any of them cannot be computed here: no seed, no addon
 * that loads, an addon file that cannot be read, a managed-mode file that cannot be read. A null is never "current": the reader treats the
 * manifest as no evidence. A managed brain (the directory's managed-mode.json, as the child reads it) adds the managed compare rules, as the
 * child's epoch does (child.ts), so a managed brain's own epoch stays current.
 */
export function computeRunningInputs(dir: string, deps: RunningInputsDeps = {}): EpochInputs | null {
  const seed = readSeedRecord(dir);
  if (!seed) return null;
  let load: RustEngineAddonLoad;
  let sha: ((addon: RustAddon) => string | null) | undefined;
  if (deps.loadAddon) { load = deps.loadAddon(); sha = deps.addonSha256; } else { const once = loadedOnce(deps.loaderOverrides); load = once.load; sha = deps.addonSha256 ?? (() => once.sha); }
  if (!load.ok) return null;
  const managed = readManagedModeFile(dir);
  if (managed === null) return null; // an unknown mode: the child opens no epoch, and no manifest is this build's
  const inputs = buildEpochInputs(seed.seed_id, load, { ...deps, addonSha256: sha });
  if (inputs.rust_addon_sha256 === 'unreadable') return null;
  return managed ? { ...inputs, managed_compare_rules: managedCompareRules() } : inputs;
}

let override: ((dir: string) => EpochInputs | null) | null = null;

/** Replaces how the running build's inputs are computed (tests); null puts the real computation back. */
export function setRunningInputsForTests(resolver: ((dir: string) => EpochInputs | null) | null): void { override = resolver; }

/** The inputs of the running build for `dir` (see {@link computeRunningInputs}). */
export function runningEpochInputs(dir: string): EpochInputs | null {
  return override ? override(dir) : computeRunningInputs(dir);
}
