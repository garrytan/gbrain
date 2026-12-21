/**
 * Standalone CLI `gbrain lint` brain/mount resolution and connection helpers.
 * Extracted from src/commands/lint.ts to keep the lint module focused and
 * reuse shared thin-client, mount, and missing-brain guards cleanly.
 */
import { lstatSync, realpathSync } from 'node:fs';
import { dirname, relative, resolve, sep } from 'node:path';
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
  baseCfg: GBrainConfig | null;
  engineCfg: EngineConfig | null;
  isMount: boolean;
  explicitlySelected: boolean;
  envSelected: boolean;
  crossBrainSymlink: { lexicalId: string; realId: string } | null;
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

function lstatIsSymlink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch { // silent-read-ok: missing or unreadable path is treated as non-symlink
    return false;
  }
}

async function probeNaturalTargetBrainIds(
  targetPath: string,
  targetIsFile: boolean,
): Promise<{ lexicalId: string; realId: string }> {
  const { __testing } = await import('../core/brain-resolver.ts');
  const { HOST_BRAIN_ID, loadMounts } = await import('../core/brain-registry.ts');
  const { checkMountPathBoundary, isPathUnderMount, unsafeMountRoutingError } = await import('../core/mount-boundary-guard.ts');
  const { realpathOrResolve } = await import('../core/path-confine.ts');
  const mounts = loadMounts();
  const enabledMounts = mounts.filter(m => m.enabled !== false);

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

  // Pure lexical probe: never lets a directory symlink leaf (e.g. workRepo/link-to-host)
  // dereference out of its lexical mount prefix before comparing lexicalId vs realId.
  const probeLexical = (dir: string): string => {
    const dotfile = __testing.readDotfileWalk(dir);
    if (dotfile) return dotfile;
    let best: { mount: (typeof enabledMounts)[number]; pathLen: number } | null = null;
    for (const m of enabledMounts) {
      // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- comparing normalized lexical target dir against configured mount paths
      for (const candidate of [resolve(m.path), realpathOrResolve(m.path)]) {
        if (isPathUnderMount(dir, candidate)) {
          if (!best || candidate.length > best.pathLen) {
            best = { mount: m, pathLen: candidate.length };
          }
        }
      }
    }
    if (best) {
      const boundary = checkMountPathBoundary(best.mount.path);
      if (boundary.unsafe) throw unsafeMountRoutingError(best.mount, boundary);
      return best.mount.id;
    }
    // Fallback for OS-level parent aliases (e.g. macOS /var -> /private/var) when dir is not a symlink leaf.
    if (!lstatIsSymlink(dir)) {
      const matched = __testing.longestPathPrefixMount(mounts, dir);
      if (matched) {
        const boundary = checkMountPathBoundary(matched.path);
        if (boundary.unsafe) throw unsafeMountRoutingError(matched, boundary);
        return matched.id;
      }
    }
    return HOST_BRAIN_ID;
  };

  // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- probing target path against .gbrain-mount and mounts.json
  const probeDir = targetIsFile ? dirname(resolve(targetPath)) : resolve(targetPath);
  const lexicalId = probeLexical(probeDir);
  let realId = lexicalId;
  try {
    const realTarget = realpathSync.native(targetPath);
    const realProbeDir = targetIsFile ? dirname(realTarget) : realTarget;
    realId = probeReal(realProbeDir);
  } catch { // silent-read-ok: missing or unreadable target keeps lexical mount probe
    // keep lexical probe result
  }
  return { lexicalId, realId };
}

/**
 * Resolve which brain standalone `gbrain lint` targets, reusing the shared CLI
 * thin-client and mount-resolution semantics (src/cli/main.ts:607-648):
 * 1. Thin clients refuse explicit `--brain` and ignore ambient `GBRAIN_BRAIN_ID` / `.gbrain-mount`.
 * 2. When a target path is supplied and neither `--brain` nor `GBRAIN_BRAIN_ID` is set,
 *    resolve BOTH lexical and OS realpath target brains BEFORE `process.cwd()` so CWD inside
 *    mount A never hijacks host/mount B and symlinks crossing brain boundaries are detected.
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
  let crossBrainSymlink: { lexicalId: string; realId: string } | null = null;

  if (explicitlySelected || envSelected || !targetPath) {
    // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- normalizing caller target path for explicit/env brain resolution
    const probeDir = targetPath ? (targetIsFile ? dirname(resolve(targetPath)) : resolve(targetPath)) : undefined;
    brainId = resolveBrainId(cliBrain, probeDir);
  } else {
    const { lexicalId, realId } = await probeNaturalTargetBrainIds(targetPath, targetIsFile);
    brainId = realId;
    if (lexicalId !== realId) {
      crossBrainSymlink = { lexicalId, realId };
    }
  }

  if (brainId === HOST_BRAIN_ID) {
    const resolvedHost = strictHostConfig ? loadConfig() : hostCfg;
    const effectiveHost = resolvedHost && hostHasConfiguredEngine(resolvedHost)
      ? normalizeHostConfigForEngine(resolvedHost)
      : resolvedHost;
    const engineCfg = hostHasConfiguredEngine(effectiveHost) ? toEngineConfig(effectiveHost) : null;
    return {
      brainId,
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

export async function assertClassicSingleFileInSource(
  target: string,
  ownerId: string,
  findRealOwner: (realDir: string) => Promise<{ id: string } | null>,
): Promise<void> {
  let realDir: string | null = null;
  // silent-read-ok: target existence already verified; unreadable realpath fails closed below
  try { realDir = dirname(realpathSync.native(target)); } catch { realDir = null; }
  const realOwner = realDir ? await findRealOwner(realDir) : null;
  if (!realOwner || realOwner.id !== ownerId) {
    throw opError('source_changed', `Target "${target}" traverses a symbolic link outside source "${ownerId}".`, 'Lint the canonical file inside its owning source root.');
  }
}

export interface StandaloneOwnerResolution<T extends { id: string; root: string }> {
  owner: T | null;
  escapedSource: T | null;
}

/**
 * Resolve source ownership for standalone `gbrain lint` using OS realpath first
 * and also checking lexical ancestors. When a symlink or `symlink/..` inside a
 * registered source (classic or managed) escapes outside that source root, report
 * `escapedSource` so `--fix` refuses with `source_changed` rather than following
 * the symlink into another brain or unscoped disk location.
 */
export async function resolveStandaloneOwner<T extends { id: string; root: string }>(
  target: string,
  targetIsFile: boolean,
  targetProbeDir: string,
  findOwner: (dir: string) => Promise<T | null>,
): Promise<StandaloneOwnerResolution<T>> {
  let realOwner: T | null = null;
  try {
    const realTarget = realpathSync.native(target);
    const realDir = targetIsFile ? dirname(realTarget) : realTarget;
    realOwner = await findOwner(realDir);
  } catch { // silent-read-ok: broken or vanished target falls back to lexical check
    realOwner = null;
  }

  let lexicalOwner: T | null = null;
  // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- walking upward from caller targetProbeDir only to check registered source ownership
  let anc = resolve(targetProbeDir);
  for (;;) {
    const ancOwner = await findOwner(anc);
    if (ancOwner) {
      lexicalOwner = ancOwner;
      break;
    }
    const next = dirname(anc);
    if (next === anc) break;
    anc = next;
  }

  if (lexicalOwner && (!realOwner || realOwner.id !== lexicalOwner.id)) {
    return { owner: null, escapedSource: lexicalOwner };
  }
  return { owner: realOwner, escapedSource: null };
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
 * 1. Cross-brain symlinks (`lexicalId !== realId`).
 * 2. Directory targets enclosing a sibling/child registered source root or mounted brain
 *    without an intervening `.git` boundary — checked BOTH when `owner` is null and
 *    when `owner` is a parent registered source.
 * 3. Unowned targets under explicit `--brain`, ambient mount routing, or `GBRAIN_BRAIN_ID`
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

  if (owner) return;

  const { lexicalId, realId } = await probeNaturalTargetBrainIds(target, targetIsFile);

  // Explicit --brain, or any unowned target routed to a mounted brain (ambient mount or matching GBRAIN_BRAIN_ID)
  const unownedInMount = selectedBrain.isMount && (
    !selectedBrain.envSelected ||
    realId === selectedBrain.brainId ||
    lexicalId === selectedBrain.brainId
  );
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

  if (!selectedBrain.envSelected) return;

  const { HOST_BRAIN_ID } = await import('../core/brain-registry.ts');
  const mismatchMount = realId !== selectedBrain.brainId && realId !== HOST_BRAIN_ID
    ? realId
    : (lexicalId !== selectedBrain.brainId && lexicalId !== HOST_BRAIN_ID ? lexicalId : null);
  if (mismatchMount) {
    if (applyFixes) {
      throw opError(
        'source_changed',
        `Target "${target}" belongs to mounted brain "${mismatchMount}", but GBRAIN_BRAIN_ID selected "${selectedBrain.brainId}".`,
        `Re-run with --brain ${mismatchMount} or unset GBRAIN_BRAIN_ID.`,
      );
    }
    console.error(`[lint] warning: target belongs to mounted brain "${mismatchMount}" while GBRAIN_BRAIN_ID selected "${selectedBrain.brainId}"; running report-only without DB-backed sync scope.`);
    return;
  }

  if (realId === selectedBrain.brainId && lexicalId === selectedBrain.brainId) return;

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
