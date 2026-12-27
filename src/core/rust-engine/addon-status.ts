/**
 * What `gbrain engine status` reports about the Rust engine addon in the gbrain home (`<home>/engines/rust/`): read from
 * disk only, with no network call and no load.
 */
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, relative } from 'node:path';
import { relativeEscapesRoot } from '../path-confine.ts';
import { gbrainPath } from '../config.ts';
import { VERSION } from '../../version.ts';
import { defaultComputeDigest } from '../binary-self-update.ts';
import { addonPath, readCachedManifest } from './addon-loader.ts';
import { RELEASE_ADDON_TARGETS } from './addon-manifest.ts';
import { detectAddonTarget } from './addon-target.ts';

export interface RustAddonStatusDeps {
  /** gbrain home's `engines/rust` directory. */
  rustDir: string;
  /** The running gbrain version, whose cached manifest is read. */
  version: string;
  /** This platform's addon target name, or null when it cannot be identified. */
  target: string | null;
  computeDigest(path: string): string;
}

/** A path with the user's home directory written as `~`, so reports do not carry the user name. */
export function homeRelative(path: string): string {
  const rel = relative(homedir(), path);
  return rel && !relativeEscapesRoot(rel) ? join('~', rel) : path;
}

/** What `gbrain engine status` reports about the addon: read from disk only, with no network call and no load. */
export interface RustAddonStatus {
  target: string | null;
  /** True when releases up to the last Rust engine release publish an addon for this target. */
  preview_target: boolean;
  /** GBRAIN_RUST_ENGINE_ADDON is set, so the loader uses that file and none of the fields below. */
  override: boolean;
  installed: boolean;
  path: string | null;
  sha256: string | null;
  /** The SHA-256 this release's cached manifest pins for this target. */
  pinned_sha256: string | null;
  engine_build: string | null;
}

/** `env` is the caller's environment; only GBRAIN_RUST_ENGINE_ADDON is read from it. */
export function rustAddonStatus(env: Record<string, string | undefined>, overrides: Partial<RustAddonStatusDeps> = {}): RustAddonStatus {
  const deps: RustAddonStatusDeps = {
    rustDir: gbrainPath('engines', 'rust'), version: VERSION, target: detectAddonTarget(), computeDigest: defaultComputeDigest, ...overrides,
  };
  const target = deps.target;
  const status: RustAddonStatus = {
    target,
    preview_target: !!target && RELEASE_ADDON_TARGETS.includes(target),
    override: !!env.GBRAIN_RUST_ENGINE_ADDON?.trim(),
    installed: false, path: null, sha256: null, pinned_sha256: null, engine_build: null,
  };
  const manifest = readCachedManifest(deps.rustDir, deps.version);
  const entry = target ? manifest?.targets[target] : undefined;
  if (!manifest || !entry || !target) return status;
  const path = addonPath(deps.rustDir, manifest.engine_build, target, entry.sha256);
  status.pinned_sha256 = entry.sha256;
  status.engine_build = manifest.engine_build;
  if (!existsSync(path)) return status;
  status.path = homeRelative(path);
  try {
    status.sha256 = deps.computeDigest(path);
  } catch {
    return status; // silent-read-ok: sha256 stays null and installed false, which is what the report shows
  }
  status.installed = status.sha256 === entry.sha256;
  return status;
}
