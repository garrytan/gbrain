/**
 * Standalone CLI `gbrain lint` brain/mount resolution and connection helpers.
 * Extracted from src/commands/lint.ts to keep the lint module focused and
 * reuse shared thin-client, mount, and missing-brain guards cleanly.
 */
import { lstatSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path';
import { gbrainPath, loadConfig, isThinClient, toEngineConfig, type GBrainConfig } from '../core/config.ts';
import { overlayMountConfig, tryLoadConfig } from '../cli/safe-config.ts';
import { redactConnectionInfo } from '../core/audit/redact-connection-info.ts';
import { redactUrlsInText } from '../core/url-redact.ts';
import type { BrainEngine } from '../core/engine.ts';
import type { EngineConfig } from '../core/types.ts';
import { opError, OperationError } from '../core/ops/contract.ts';
import { isManagedBrain } from '../core/cycle/phase-table.ts';
import { suppressConnectRootRefresh } from '../core/persistence/filesystem-guard.ts';

export interface SelectedLintBrain {
  brainId: string;
  naturalBrainId: string;
  baseCfg: GBrainConfig | null;
  engineCfg: EngineConfig | null;
  isMount: boolean;
  explicitlySelected: boolean;
  envSelected: boolean;
  crossBrainSymlink: { lexicalId: string; realId: string } | null;
}

export interface SymlinkHop {
  /** Real enclosing directory BEFORE dereferencing the symlink segment. */
  entryDir: string;
  /** Real destination directory AFTER dereferencing the symlink segment (null if dangling/unreadable). */
  destDir: string | null;
}

export function formatLintWarningReason(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  return redactConnectionInfo(redactUrlsInText(raw));
}

export function hostHasConfiguredEngine(cfg: GBrainConfig | null): cfg is GBrainConfig {
  if (!cfg) return false;
  if (cfg.database_url || cfg.database_path) return true;
  if (!cfg.engine) return false;
  switch (cfg.engine) {
    case 'pglite':
    case 'rust':
      return true;
    case 'postgres':
      return false;
    default: {
      const unreachable: never = cfg.engine;
      return unreachable;
    }
  }
}

function normalizeHostConfigForEngine(cfg: GBrainConfig): GBrainConfig {
  if (cfg.database_path !== undefined || cfg.database_url !== undefined || !cfg.engine) return cfg;
  switch (cfg.engine) {
    case 'pglite':
      return { ...cfg, database_path: gbrainPath('brain.pglite') };
    case 'rust':
    case 'postgres':
      return cfg;
    default: {
      const unreachable: never = cfg.engine;
      return unreachable;
    }
  }
}

function relativeStrictlyInside(rel: string): boolean {
  return rel !== '' && rel !== '.' && rel !== '..' && !rel.startsWith(`..${sep}`) && !rel.startsWith('../');
}

/**
 * Walk `targetPath` segment-by-segment in POSIX resolution order (WITHOUT
 * pre-collapsing `..`) and record every symlink hop's pre-dereference enclosing
 * directory and post-dereference destination directory.
 */
export function collectSymlinkHops(targetPath: string): SymlinkHop[] {
  const absRaw = isAbsolute(targetPath) ? targetPath : `${process.cwd()}${sep}${targetPath}`;
  const { root } = parse(absRaw);
  const segmentSplitRe = sep === '\\' ? /[\\/]+/ : /\/+/;
  const segments = absRaw.slice(root.length).split(segmentSplitRe).filter(s => s !== '' && s !== '.');
  const hops: SymlinkHop[] = [];
  let osCur = root;

  for (const seg of segments) {
    if (seg === '..') {
      osCur = dirname(osCur);
      continue;
    }
    // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- POSIX segment-by-segment symlink boundary walk on caller target path
    const next = join(osCur, seg);
    let st: ReturnType<typeof lstatSync> | null = null;
    try {
      st = lstatSync(next);
    } catch { // silent-read-ok: vanished or unreadable segment stops walk cleanly
      break;
    }
    if (st.isSymbolicLink()) {
      let dest: string | null = null;
      let destDir: string | null = null;
      try {
        dest = realpathSync.native(next);
        destDir = statSync(dest).isDirectory() ? dest : dirname(dest);
      } catch { // silent-read-ok: broken or vanished symlink records null destDir so callers fail closed
        dest = null;
        destDir = null;
      }
      hops.push({ entryDir: osCur, destDir });
      if (!dest) break;
      osCur = dest;
    } else {
      osCur = next;
    }
  }
  return hops;
}

async function probeTargetBrainBoundary(
  targetPath: string,
  targetIsFile: boolean,
): Promise<{ realId: string; crossBrainSymlink: { lexicalId: string; realId: string } | null }> {
  const { __testing } = await import('../core/brain-resolver.ts');
  const { HOST_BRAIN_ID, loadMounts } = await import('../core/brain-registry.ts');
  const { checkMountPathBoundary, unsafeMountRoutingError } = await import('../core/mount-boundary-guard.ts');
  const mounts = loadMounts();

  const probeReal = (dir: string): string => {
    const dotfile = __testing.readDotfileWalk(dir);
    if (dotfile) return dotfile;
    const matched = __testing.longestPathPrefixMount(mounts, dir);
    if (matched) {
      const boundary = checkMountPathBoundary(matched.path);
      if (boundary.unsafe) throw unsafeMountRoutingError(matched, boundary);
      return matched.id;
    }
    return HOST_BRAIN_ID;
  };

  let realTarget: string | null = null;
  try {
    realTarget = realpathSync.native(targetPath);
  } catch { // silent-read-ok: missing or unreadable target falls back to resolved lexical path
    realTarget = null;
  }
  // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- probing canonicalized target directory against .gbrain-mount and mounts.json
  const effectiveTarget = realTarget ?? resolve(targetPath);
  const realProbeDir = targetIsFile ? dirname(effectiveTarget) : effectiveTarget;
  // Probe outside realpathSync's try/catch so unsafeMountRoutingError / unsafeDotfileRoutingError always fail closed.
  const realId = probeReal(realProbeDir);

  let crossBrainSymlink: { lexicalId: string; realId: string } | null = null;
  for (const hop of collectSymlinkHops(targetPath)) {
    const entryBrain = probeReal(hop.entryDir);
    const destBrain = hop.destDir ? probeReal(hop.destDir) : realId;
    if (entryBrain !== destBrain) {
      crossBrainSymlink = { lexicalId: entryBrain, realId: destBrain };
      break;
    }
    // Catch a symlink inside a mount followed by '..' walking back out into another brain,
    // without false-positiving on OS root aliases like macOS /var -> /private/var (entryBrain === 'host').
    if (entryBrain !== HOST_BRAIN_ID && entryBrain !== realId) {
      crossBrainSymlink = { lexicalId: entryBrain, realId };
      break;
    }
  }

  return { realId, crossBrainSymlink };
}

/**
 * Resolve which brain standalone `gbrain lint` targets, reusing the shared CLI
 * thin-client and mount-resolution semantics (src/cli/main.ts:607-648):
 * 1. Thin clients refuse explicit `--brain` and ignore ambient `GBRAIN_BRAIN_ID` / `.gbrain-mount`.
 * 2. When a target path is supplied, always inspect every symlink hop along the
 *    target path against `.gbrain-mount` and `mounts.json` so cross-brain symlinks
 *    are detected regardless of `--brain` / `GBRAIN_BRAIN_ID` / CWD.
 * 3. Mount configs overlay caller settings via `overlayMountConfig` so host `database_path`
 *    never leaks into a mounted brain's config.
 */
export async function resolveLintBrainTarget(
  targetPath?: string,
  targetIsFile = false,
  explicitBrain?: string | null,
  strictHostConfig = false,
): Promise<SelectedLintBrain> {
  const hostCfg = tryLoadConfig();
  const { getCliOptions, THIN_CLIENT_BRAIN_FLAG_MESSAGE } = await import('../core/cli-options.ts');
  const cliBrain = explicitBrain ?? getCliOptions().brain;
  if (isThinClient(hostCfg)) {
    if (cliBrain) {
      throw opError('invalid_params', THIN_CLIENT_BRAIN_FLAG_MESSAGE, 'Remove --brain, or run from a machine with local mounts (`gbrain mounts list`).');
    }
    return {
      brainId: 'host',
      naturalBrainId: 'host',
      baseCfg: hostCfg,
      engineCfg: null,
      isMount: false,
      explicitlySelected: false,
      envSelected: false,
      crossBrainSymlink: null,
    };
  }

  const { resolveBrainId } = await import('../core/brain-resolver.ts');
  const { HOST_BRAIN_ID, loadMounts, mountToEngineConfig, UnknownBrainError } = await import('../core/brain-registry.ts');
  const explicitlySelected = Boolean(cliBrain);
  const envSelected = !explicitlySelected && Boolean(process.env.GBRAIN_BRAIN_ID);
  let brainId: string;
  let naturalBrainId: string;
  let crossBrainSymlink: { lexicalId: string; realId: string } | null = null;

  if (explicitlySelected || envSelected) {
    // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- normalizing caller target path for explicit/env brain resolution
    const probeDir = targetPath ? (targetIsFile ? dirname(resolve(targetPath)) : resolve(targetPath)) : undefined;
    brainId = resolveBrainId(cliBrain, probeDir);
    if (targetPath) {
      const boundary = await probeTargetBrainBoundary(targetPath, targetIsFile);
      naturalBrainId = boundary.realId;
      crossBrainSymlink = boundary.crossBrainSymlink;
    } else {
      naturalBrainId = brainId;
    }
  } else if (targetPath) {
    const boundary = await probeTargetBrainBoundary(targetPath, targetIsFile);
    brainId = boundary.realId;
    naturalBrainId = boundary.realId;
    crossBrainSymlink = boundary.crossBrainSymlink;
  } else {
    brainId = resolveBrainId(cliBrain, undefined);
    naturalBrainId = brainId;
  }

  if (brainId === HOST_BRAIN_ID) {
    const resolvedHost = strictHostConfig ? loadConfig() : hostCfg;
    const effectiveHost = resolvedHost && hostHasConfiguredEngine(resolvedHost)
      ? normalizeHostConfigForEngine(resolvedHost)
      : resolvedHost;
    const engineCfg = hostHasConfiguredEngine(effectiveHost) ? toEngineConfig(effectiveHost) : null;
    return {
      brainId,
      naturalBrainId,
      baseCfg: effectiveHost,
      engineCfg,
      isMount: false,
      explicitlySelected,
      envSelected,
      crossBrainSymlink,
    };
  }

  const enabled = loadMounts().filter(m => m.enabled !== false);
  const mount = enabled.find(m => m.id === brainId);
  if (!mount) {
    throw new UnknownBrainError(brainId, [HOST_BRAIN_ID, ...enabled.map(m => m.id).sort()]);
  }
  const engineCfg = mountToEngineConfig(mount);
  const baseCfg = overlayMountConfig(
    { engine: mount.engine, database_url: mount.database_url, database_path: mount.database_path },
    hostCfg,
  );
  return {
    brainId,
    naturalBrainId,
    baseCfg,
    engineCfg,
    isMount: true,
    explicitlySelected,
    envSelected,
    crossBrainSymlink,
  };
}

export async function selectStandaloneLintBrain(
  target: string,
  targetIsFile: boolean,
  explicitBrain: string | null,
  applyFixes: boolean,
): Promise<SelectedLintBrain> {
  try {
    const selected = await resolveLintBrainTarget(target, targetIsFile, explicitBrain, true);
    if (selected.crossBrainSymlink && applyFixes) {
      const { lexicalId, realId } = selected.crossBrainSymlink;
      throw opError(
        'source_changed',
        `Target "${target}" traverses a symbolic link across brains ("${lexicalId}" -> "${realId}").`,
        `Lint the canonical path directly inside brain "${realId}" instead of through a cross-brain symbolic link.`,
      );
    }
    return selected;
  } catch (err) {
    const reasonCode = (err as { reason?: string } | null)?.reason;
    const isExplicitOrBrainRefusal =
      (err instanceof OperationError && err.code === 'invalid_params') ||
      reasonCode === 'unknown_brain' ||
      reasonCode === 'invalid_brain_id';
    if (applyFixes || isExplicitOrBrainRefusal) throw err;
    console.error(`[lint] warning: could not load brain configuration (${formatLintWarningReason(err)}); running report-only without DB-backed sync scope.`);
    return {
      brainId: 'host',
      naturalBrainId: 'host',
      baseCfg: null,
      engineCfg: null,
      isMount: false,
      explicitlySelected: false,
      envSelected: false,
      crossBrainSymlink: null,
    };
  }
}

export async function openStandaloneLintEngine(
  selectedBrain: SelectedLintBrain,
  applyFixes: boolean,
): Promise<BrainEngine | undefined> {
  if (!selectedBrain.engineCfg) return undefined;
  let probed: BrainEngine | undefined;
  let releaseGuard: (() => void) | undefined;
  const noRetry = process.argv.includes('--no-retry-connect') || process.env.GBRAIN_NO_RETRY_CONNECT === '1';
  try {
    const { missingBrainRefusal, guardMissingBrainAtLock } = await import('./doctor/missing-brain.ts');
    const missing = missingBrainRefusal(selectedBrain.brainId);
    if (missing) throw missing;
    const { createEngine } = await import('../core/engine-factory.ts');
    // Managed Postgres coordinator publication needs poolLongHoldCapacity >= 1 (max >= 2);
    // read-only / dry-run runs keep a minimal single-connection isolated pool.
    const connectCfg = selectedBrain.engineCfg.database_url
      ? { ...selectedBrain.engineCfg, poolSize: applyFixes ? 2 : 1 } as EngineConfig & { poolSize: number }
      : selectedBrain.engineCfg;
    probed = await createEngine(connectCfg);
    if (!applyFixes) suppressConnectRootRefresh(probed);
    if (noRetry) {
      const { withPgliteClosingWaitCap } = await import('../core/pglite-lifecycle.ts');
      withPgliteClosingWaitCap(probed, 0);
    }
    releaseGuard = guardMissingBrainAtLock(selectedBrain.brainId);
    await probed.connect(connectCfg);
    return probed;
  } catch (err) {
    if (probed) {
      await probed.disconnect().catch(() => { /* best-effort cleanup */ });
    }
    if (applyFixes) throw err;
    console.error(`[lint] warning: could not open configured brain database (${formatLintWarningReason(err)}); running report-only without DB-backed sync scope.`);
    return undefined;
  } finally {
    if (probed && noRetry) {
      const { withPgliteClosingWaitCap } = await import('../core/pglite-lifecycle.ts');
      withPgliteClosingWaitCap(probed, undefined);
    }
    releaseGuard?.();
  }
}

export interface StandaloneOwnerResolution<T extends { id: string; root: string }> {
  owner: T | null;
  escapedSource: T | null;
}

/**
 * Resolve source ownership using OS realpath and inspect every symlink hop along
 * `target`. Whenever any symlink entered from inside a registered source jumps
 * outside that source (to an unregistered path or a sibling source, via file
 * symlink, dir symlink, or `symlink/..`), report `escapedSource` so `--fix`
 * refuses with `source_changed` rather than mutating outside the source root.
 */
export async function resolveStandaloneOwner<T extends { id: string; root: string }>(
  target: string,
  targetIsFile: boolean,
  _targetProbeDir: string,
  findOwner: (dir: string) => Promise<T | null>,
): Promise<StandaloneOwnerResolution<T>> {
  let realDir: string | null = null;
  try {
    const realTarget = realpathSync.native(target);
    realDir = targetIsFile ? dirname(realTarget) : realTarget;
  } catch { // silent-read-ok: broken or vanished target falls back to hop check
    realDir = null;
  }
  const realOwner: T | null = realDir ? await findOwner(realDir) : null;

  for (const hop of collectSymlinkHops(target)) {
    const entryOwner = await findOwner(hop.entryDir);
    if (!entryOwner) continue;
    const destOwner = hop.destDir ? await findOwner(hop.destDir) : null;
    if (
      !destOwner ||
      destOwner.id !== entryOwner.id ||
      !realOwner ||
      realOwner.id !== entryOwner.id
    ) {
      return { owner: null, escapedSource: entryOwner };
    }
  }

  return { owner: realOwner, escapedSource: null };
}

export async function resolveClassicLintOwnerOrThrow<T extends { id: string; root: string }>(
  target: string,
  targetIsFile: boolean,
  findOwner: (dir: string) => Promise<T | null>,
): Promise<T | null> {
  const { owner, escapedSource } = await resolveStandaloneOwner(
    target,
    targetIsFile,
    targetIsFile ? dirname(target) : target,
    findOwner,
  );
  if (escapedSource) {
    throw opError(
      'source_changed',
      `Target "${target}" traverses a symbolic link outside source "${escapedSource.id}".`,
      'Lint the canonical path inside its owning source root.',
    );
  }
  return owner;
}

export interface StandaloneGuardOpts {
  target: string;
  targetIsFile: boolean;
  targetProbeDir: string;
  applyFixes: boolean;
  selectedBrain: SelectedLintBrain;
  standaloneEngine?: BrainEngine;
  isManaged: boolean;
  owner: { id: string; root: string } | null;
  listSourceRoots: (engine: BrainEngine, managed: boolean) => Promise<Array<{ id: string; root: string }>>;
  findOwner: (engine: BrainEngine, dir: string, managed: boolean) => Promise<{ id: string; root: string } | null>;
  prefixCrossesGitBoundary: (root: string, prefix: string) => boolean;
}

function findEnclosedRoot(
  realTarget: string,
  roots: Array<{ id: string; root: string }>,
  prefixCrossesGitBoundary: (root: string, prefix: string) => boolean,
): { id: string; root: string } | null {
  for (const r of roots) {
    const rel = relative(realTarget, r.root);
    if (!relativeStrictlyInside(rel)) continue;
    if (prefixCrossesGitBoundary(realTarget, rel.split(sep).join('/'))) continue;
    return r;
  }
  return null;
}

/**
 * Guard standalone `gbrain lint` against:
 * 1. Cross-brain symlinks (`selectedBrain.crossBrainSymlink`).
 * 2. Directory targets enclosing a sibling/child registered source root or mounted brain
 *    without an intervening `.git` boundary — checked BOTH when `owner` is null and
 *    when `owner` is a parent registered source.
 * 3. Explicit `--brain` or `GBRAIN_BRAIN_ID` targeting a mounted brain's subtree even when
 *    a parent host source encloses the mount.
 * 4. Unowned targets under explicit `--brain`, ambient mount routing, or `GBRAIN_BRAIN_ID`
 *    mismatch (including checking `host` when `GBRAIN_BRAIN_ID` selects a mount).
 */
export async function checkStandaloneTargetGuards(opts: StandaloneGuardOpts): Promise<void> {
  const {
    target,
    targetIsFile,
    targetProbeDir,
    applyFixes,
    selectedBrain,
    standaloneEngine,
    isManaged,
    owner,
    listSourceRoots,
    findOwner,
    prefixCrossesGitBoundary,
  } = opts;

  if (isThinClient(selectedBrain.baseCfg)) return;

  if (selectedBrain.crossBrainSymlink) {
    const { lexicalId, realId } = selectedBrain.crossBrainSymlink;
    if (applyFixes) {
      throw opError(
        'source_changed',
        `Target "${target}" traverses a symbolic link across brains ("${lexicalId}" -> "${realId}").`,
        `Lint the canonical path directly inside brain "${realId}" instead of through a cross-brain symbolic link.`,
      );
    }
    console.error(`[lint] warning: target traverses a symbolic link across brains ("${lexicalId}" -> "${realId}"); running report-only.`);
  }

  let realTarget: string | null = null;
  try {
    realTarget = realpathSync.native(target);
  } catch { // silent-read-ok: target existence already verified; skip realpath enclosing check on race
    realTarget = null;
  }

  // Enclosing-directory check runs for EVERY directory target (even when owner !== null)
  // so linting a parent classic source cannot walk into an enclosed child source or mount.
  if (!targetIsFile && realTarget) {
    if (standaloneEngine) {
      const roots = (await listSourceRoots(standaloneEngine, isManaged))
        .filter(r => !owner || r.id !== owner.id);
      const enclosed = findEnclosedRoot(realTarget, roots, prefixCrossesGitBoundary);
      if (enclosed) {
        if (applyFixes) {
          throw opError(
            'source_changed',
            `Target directory "${target}" encloses registered source "${enclosed.id}" at "${enclosed.root}".`,
            `Run gbrain lint "${enclosed.root}" --fix directly against the registered source root.`,
          );
        }
        console.error(`[lint] warning: target directory encloses registered source "${enclosed.id}" at "${enclosed.root}"; run gbrain lint on the source root directly for DB-backed sync scope.`);
      }
    }

    const { loadMounts } = await import('../core/brain-registry.ts');
    const mountRoots: Array<{ id: string; root: string }> = [];
    for (const m of loadMounts()) {
      if (m.enabled === false) continue;
      let mountRoot: string;
      try {
        mountRoot = realpathSync.native(m.path);
      } catch { // silent-read-ok: fall back to lexical mount path when mount dir is absent
        // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- normalizing configured mount path
        mountRoot = resolve(m.path);
      }
      if (selectedBrain.isMount && m.id === selectedBrain.brainId && owner && mountRoot === owner.root) {
        continue;
      }
      mountRoots.push({ id: m.id, root: mountRoot });
    }
    const enclosedMount = findEnclosedRoot(realTarget, mountRoots, prefixCrossesGitBoundary);
    if (enclosedMount) {
      if (applyFixes) {
        throw opError(
          'source_changed',
          `Target directory "${target}" encloses mounted brain "${enclosedMount.id}" at "${enclosedMount.root}".`,
          `Run gbrain lint "${enclosedMount.root}" --fix directly against the mounted brain.`,
        );
      }
      console.error(`[lint] warning: target directory encloses mounted brain "${enclosedMount.id}" at "${enclosedMount.root}"; run gbrain lint on the mounted path directly for DB-backed sync scope.`);
    }
  }

  const { HOST_BRAIN_ID } = await import('../core/brain-registry.ts');
  const naturalId = selectedBrain.naturalBrainId;

  // Check mount mismatch BEFORE returning on `owner`: a parent host source enclosing
  // a mounted brain (e.g. mono enclosing mono/team-kb) must never let `--brain host`
  // or `GBRAIN_BRAIN_ID=host` overwrite files belonging to the enclosed mount.
  if (
    (selectedBrain.explicitlySelected || selectedBrain.envSelected) &&
    naturalId !== selectedBrain.brainId &&
    naturalId !== HOST_BRAIN_ID
  ) {
    const selector = selectedBrain.explicitlySelected ? '--brain' : 'GBRAIN_BRAIN_ID';
    if (applyFixes) {
      throw opError(
        'source_changed',
        `Target "${target}" belongs to mounted brain "${naturalId}", but ${selector} selected "${selectedBrain.brainId}".`,
        `Re-run with --brain ${naturalId} or unset GBRAIN_BRAIN_ID.`,
      );
    }
    console.error(`[lint] warning: target belongs to mounted brain "${naturalId}" while ${selector} selected "${selectedBrain.brainId}"; running report-only without DB-backed sync scope.`);
    return;
  }

  if (owner) return;

  // Explicit --brain, or any unowned target routed to a mounted brain (ambient mount or matching GBRAIN_BRAIN_ID)
  const unownedInMount = selectedBrain.isMount && (!selectedBrain.envSelected || naturalId === selectedBrain.brainId);
  if (selectedBrain.explicitlySelected || unownedInMount) {
    if (applyFixes) {
      throw opError(
        'source_changed',
        `Target "${target}" does not match any registered source in brain "${selectedBrain.brainId}".`,
        `Target a registered source path inside brain "${selectedBrain.brainId}", register the checkout, or pass --brain host if it belongs to the host brain.`,
      );
    }
    console.error(`[lint] warning: target does not match any registered source in brain "${selectedBrain.brainId}"; running report-only without DB-backed sync scope.`);
    return;
  }

  if (!selectedBrain.envSelected || naturalId === selectedBrain.brainId) return;

  // GBRAIN_BRAIN_ID forced a mounted brain while the target lies outside all mounts;
  // check whether the host brain owns or encloses this target before allowing unscoped writes.
  const hostTarget = await resolveLintBrainTarget(target, targetIsFile, HOST_BRAIN_ID, applyFixes);
  if (!hostTarget.engineCfg) return;
  const hostEngine = await openStandaloneLintEngine(hostTarget, applyFixes);
  if (!hostEngine) return;
  try {
    const hostManaged = await isManagedBrain(hostEngine);
    const { owner: hostOwner, escapedSource: hostEscaped } = await resolveStandaloneOwner(
      target,
      targetIsFile,
      targetProbeDir,
      (dir) => findOwner(hostEngine, dir, hostManaged),
    );
    const hostEnclosed = !hostOwner && !targetIsFile && realTarget
      ? findEnclosedRoot(realTarget, await listSourceRoots(hostEngine, hostManaged), prefixCrossesGitBoundary)
      : null;
    if (hostOwner || hostEscaped || hostEnclosed) {
      if (applyFixes) {
        throw opError(
          'source_changed',
          `Target "${target}" belongs to brain "${HOST_BRAIN_ID}", but GBRAIN_BRAIN_ID selected "${selectedBrain.brainId}".`,
          `Re-run with --brain ${HOST_BRAIN_ID} or unset GBRAIN_BRAIN_ID.`,
        );
      }
      console.error(`[lint] warning: target belongs to brain "${HOST_BRAIN_ID}" while GBRAIN_BRAIN_ID selected "${selectedBrain.brainId}"; running report-only without DB-backed sync scope.`);
    }
  } finally {
    await hostEngine.disconnect().catch(() => { /* best-effort cleanup */ });
  }
}
